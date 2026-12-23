import express from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import nodemailer from "nodemailer";
import dotenv from "dotenv";

dotenv.config();

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "256kb" }));

// Global baseline HTTP security headers (avoid X-Frame-Options on HTML routes so iframe preview works)
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  if (req.path.startsWith("/api/")) {
    res.setHeader("X-Frame-Options", "DENY");
  }
  next();
});

// Read Firebase project ID and primary Firestore database ID from local config if available
let CONFIGURED_FIREBASE_PROJECT_ID = "";
let CONFIGURED_PRIMARY_DATABASE_ID = "";
try {
  const cfgPath = path.join(process.cwd(), "firebase-applet-config.json");
  if (fs.existsSync(cfgPath)) {
    const parsedCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    if (typeof parsedCfg?.projectId === "string") {
      CONFIGURED_FIREBASE_PROJECT_ID = parsedCfg.projectId.trim();
    }
    if (typeof parsedCfg?.firestoreDatabaseId === "string") {
      CONFIGURED_PRIMARY_DATABASE_ID = parsedCfg.firestoreDatabaseId.trim();
    }
  }
} catch {
  // Ignore config read errors; environment variables still apply
}

const RESOLVED_FIREBASE_PROJECT_ID =
  CONFIGURED_FIREBASE_PROJECT_ID ||
  process.env.GOOGLE_CLOUD_PROJECT ||
  process.env.GCP_PROJECT ||
  "gen-lang-client-0828267581";

const RESOLVED_PRIMARY_DATABASE_ID =
  CONFIGURED_PRIMARY_DATABASE_ID ||
  process.env.FIREBASE_PRIMARY_DATABASE_ID ||
  "ai-studio-b2bfdb1e-aa58-49dc-9f6b-b89e10ce3dd7";

// Cache Google X.509 certificates for verifying Firebase Auth ID tokens
let cachedFirebaseCerts: { certs: Record<string, string>; expiresAt: number } | null = null;

async function getFirebasePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedFirebaseCerts && now < cachedFirebaseCerts.expiresAt) {
    return cachedFirebaseCerts.certs;
  }
  const resp = await fetch(
    "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com",
  );
  if (!resp.ok) {
    throw new Error(`Failed to fetch Google X.509 certs: ${resp.status}`);
  }
  const certs = (await resp.json()) as Record<string, string>;
  const cacheControl = resp.headers.get("cache-control") || "";
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeMs = maxAgeMatch ? Math.max(60, parseInt(maxAgeMatch[1], 10)) * 1000 : 3600_000;
  cachedFirebaseCerts = { certs, expiresAt: now + maxAgeMs };
  return certs;
}

function decodeBase64UrlJson(segment: string): any {
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return JSON.parse(Buffer.from(normalized + pad, "base64").toString("utf8"));
}

async function verifyFirebaseIdToken(
  req: express.Request,
): Promise<{ uid: string; email?: string; claims: Record<string, any> } | null> {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  try {
    const header = decodeBase64UrlJson(parts[0]);
    const payload = decodeBase64UrlJson(parts[1]);
    if (header?.alg !== "RS256" || typeof header?.kid !== "string" || !header.kid) {
      return null;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload?.exp !== "number" || payload.exp <= nowSec) return null;
    if (typeof payload?.iat !== "number" || payload.iat > nowSec + 300) return null;
    if (payload?.aud !== RESOLVED_FIREBASE_PROJECT_ID) return null;
    if (payload?.iss !== `https://securetoken.google.com/${RESOLVED_FIREBASE_PROJECT_ID}`) return null;
    if (typeof payload?.sub !== "string" || !payload.sub || payload.sub.length > 128) return null;

    let certs = await getFirebasePublicCerts();
    let pem = certs[header.kid];
    if (!pem) {
      // Key rotation fallback: force refresh once
      cachedFirebaseCerts = null;
      certs = await getFirebasePublicCerts();
      pem = certs[header.kid];
    }
    if (!pem) return null;

    const verifier = crypto.createVerify("RSA-SHA256");
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    const signatureNormalized = parts[2].replace(/-/g, "+").replace(/_/g, "/");
    const sigPad =
      signatureNormalized.length % 4 === 0
        ? ""
        : "=".repeat(4 - (signatureNormalized.length % 4));
    const isValidSig = verifier.verify(pem, Buffer.from(signatureNormalized + sigPad, "base64"));
    if (!isValidSig) return null;

    return {
      uid: payload.sub,
      email: typeof payload.email === "string" ? payload.email : undefined,
      claims: payload,
    };
  } catch {
    return null;
  }
}

async function requireFirebaseAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  const verified = await verifyFirebaseIdToken(req);
  if (!verified) {
    return res.status(401).json({
      success: false,
      error: "Autentificare Firebase necesară sau sesiune expirată.",
    });
  }
  (req as any).firebaseUser = verified;
  return next();
}

function requireClinicStaffEmail(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  const user = (req as any).firebaseUser;
  const email = typeof user?.email === "string" ? user.email.toLowerCase().trim() : "";
  const isVerified = user?.claims?.email_verified === true;
  if (email !== "alibabamosu@gmail.com" || !isVerified) {
    return res.status(403).json({
      success: false,
      error: "Acces interzis: această acțiune este permisă exclusiv contului autorizat al clinicii.",
    });
  }
  return next();
}

// Escape dynamic user-supplied strings before embedding in HTML emails
function escapeHtml(val: unknown): string {
  if (val === null || val === undefined) return "";
  return String(val)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeHeaderValue(val: unknown): string {
  if (val === null || val === undefined) return "";
  return String(val).replace(/[\r\n]+/g, " ").trim();
}

function isValidEmailAddress(email: unknown): email is string {
  return (
    typeof email === "string" &&
    email.length <= 200 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
  );
}

// Simple in-memory rate limiting per client IP & endpoint
const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();
function createRateLimiter(maxRequests: number, windowMs: number) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const key = `${req.path}:${ip}`;
    const now = Date.now();
    if (rateLimitBuckets.size > 500) {
      for (const [k, b] of rateLimitBuckets.entries()) {
        if (now > b.resetAt) {
          rateLimitBuckets.delete(k);
        }
      }
    }
    const bucket = rateLimitBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      rateLimitBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    bucket.count += 1;
    if (bucket.count > maxRequests) {
      return res.status(429).json({
        success: false,
        error: "Prea multe cereri într-un interval scurt. Vă rugăm să încercați din nou peste câteva momente.",
      });
    }
    return next();
  };
}

// Verify request originates from this clinic application (same-origin + custom header)
function requireClinicOriginAndHeader(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  const clinicHeader = req.headers["x-clinic-app"];
  if (clinicHeader !== "1") {
    return res.status(403).json({
      success: false,
      error: "Acces neautorizat la ruta internă.",
    });
  }

  const rawHost = String(req.headers.host || "").split(",")[0].trim();
  const forwardedHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const trustedForwardedHost =
    forwardedHost &&
    forwardedHost !== "localhost" &&
    !forwardedHost.startsWith("localhost:") &&
    !forwardedHost.startsWith("127.0.0.1")
      ? forwardedHost
      : "";
  const originHeader = (req.headers.origin || req.headers.referer || "") as string;
  if (originHeader) {
    try {
      const originHost = new URL(originHeader).host;
      const appUrlHost =
        process.env.APP_URL && process.env.APP_URL !== "MY_APP_URL"
          ? new URL(process.env.APP_URL).host
          : "";
      const allowedHosts = new Set(
        appUrlHost
          ? [appUrlHost, rawHost].filter(Boolean)
          : [rawHost, trustedForwardedHost].filter(Boolean),
      );
      if (allowedHosts.size > 0 && !allowedHosts.has(originHost)) {
        return res.status(403).json({
          success: false,
          error: "Origine neautorizată.",
        });
      }
    } catch {
      return res.status(403).json({
        success: false,
        error: "Origine invalidă.",
      });
    }
  } else {
    const secFetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
    if (secFetchSite !== "same-origin" && secFetchSite !== "same-site") {
      return res.status(403).json({
        success: false,
        error: "Origine lipsă sau neautorizată.",
      });
    }
  }

  return next();
}

// Allowlist SMS Gateway host to prevent SSRF or Basic Auth credential forwarding
function resolveAllowedSmsGateHost(rawServer: string): string | null {
  const cleaned = rawServer
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/:443$/, "");
  if (!cleaned || cleaned.includes("@") || /\s/.test(cleaned)) {
    return null;
  }
  const hostname = cleaned.split(":")[0].toLowerCase();
  if (hostname === "api.sms-gate.app" || hostname.endsWith(".sms-gate.app")) {
    return hostname;
  }
  return null;
}

// Normalize URLs in case Vercel rewrites strip the /api prefix for API routes only
const KNOWN_API_ENDPOINTS = [
  "/notify-login",
  "/notify-booking",
  "/recaptcha-config",
  "/verify-recaptcha",
  "/send-sms",
  "/sms-status",
  "/staff-login-guard",
  "/invoice/health",
  "/invoice/write-test",
  "/invoice/companies-config",
  "/invoice/simulate",
  "/invoice/simulations",
  "/invoice/monitoring",
  "/invoice/archive-download",
  "/invoice/workspace",
  "/invoice/issue",
  "/invoice/payment-status",
  "/invoice/drafts",
  "/invoice/products",
  "/invoice/anaf-cui-lookup",
  "/anaf/auth",
  "/anaf/callback",
  "/anaf/status",
  "/anaf/revoke",
  "/anaf/environment",
  "/anaf/test-oauth",
  "/anaf/verify-cui",
  "/anaf/upload-test",
  "/anaf/stare-mesaj",
  "/anaf/lista-mesaje",
  "/anaf/descarcare",
  "/anaf/queue/retry",
  "/anaf/operations",
  "/contabil/login",
  "/contabil/spv-data",
];

app.use((req, _res, next) => {
  const rawUrl = req.url || "";
  const qIndex = rawUrl.indexOf("?");
  const pathname = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  const search = qIndex === -1 ? "" : rawUrl.slice(qIndex + 1);
  const params = new URLSearchParams(search);
  const vercelApiPath = params.get("__api_path");

  if (vercelApiPath) {
    params.delete("__api_path");
    const cleanSubPath = vercelApiPath.replace(/^\/+/, "");
    const remainingSearch = params.toString();
    req.url = `/api/${cleanSubPath}${remainingSearch ? `?${remainingSearch}` : ""}`;
  } else if (pathname && !pathname.startsWith("/api")) {
    const isApiEndpoint = KNOWN_API_ENDPOINTS.some((ep) => pathname.startsWith(ep));
    if (isApiEndpoint) {
      req.url =
        "/api" +
        (pathname.startsWith("/") ? pathname : "/" + pathname) +
        (search ? `?${search}` : "");
    }
  }
  next();
});

// Nodemailer setup
const getMailTransporter = () => {
  const host = process.env.SMTP_HOST || "smtp.gmail.com";
  const port = parseInt(process.env.SMTP_PORT || "587", 10);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;

  if (user && pass) {
    return nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: {
        user,
        pass,
      },
    });
  }
  return null;
};

async function sendLoginEmail(details: {
  googleEmail: string;
  timestamp: string;
  userName: string;
  userRole: string;
}) {
  const { googleEmail, timestamp, userName, userRole } = details;
  const targetEmail = (process.env.ALERT_EMAIL || "alibabamosu@gmail.com").trim();

  if (!targetEmail) {
    return {
      success: true,
      skipped: true,
      info: "ALERT_EMAIL nu este configurată în variabilele de mediu.",
    };
  }

  let displayedRole = userRole;
  if (userRole === "admin") {
    displayedRole = "Administrator";
  } else if (userRole.startsWith("doctor")) {
    displayedRole = `Medic (${userName})`;
  } else if (userRole === "frontdesk") {
    displayedRole = "Recepționist / Vanzator";
  } else if (userRole === "patient") {
    displayedRole = "Portal Pacienți";
  } else if (userRole === "contabil") {
    displayedRole = "Contabil (Portal Facturare)";
  }

  const parsedTs = new Date(timestamp);
  const formattedDate = isNaN(parsedTs.getTime())
    ? String(timestamp)
    : parsedTs.toLocaleString("ro-RO", {
        timeZone: "Europe/Bucharest",
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });

  const safeEmail = escapeHtml(googleEmail);
  const safeUserName = escapeHtml(userName);
  const safeDisplayedRole = escapeHtml(displayedRole);
  const safeFormattedDate = escapeHtml(formattedDate);

  const emailSubject =
    userRole === "patient"
      ? `🔵 Alertă Conectare Portal Pacienți: ${sanitizeHeaderValue(userName)} (${sanitizeHeaderValue(googleEmail)})`
      : `🟢 Alertă Conectare Portal: ${sanitizeHeaderValue(userName)} (${sanitizeHeaderValue(googleEmail)})`;

  const emailHtml = `
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff;">
      <div style="text-align: center; border-bottom: 2px solid #3b82f6; padding-bottom: 15px; margin-bottom: 20px;">
        <h2 style="color: #1e3a8a; margin: 0; font-size: 22px;">Clinica Oftalmologică Negreanu</h2>
        <p style="color: #64748b; margin: 5px 0 0 0; font-size: 14px;">Notificare de Securitate - Conectare Portal</p>
      </div>
      
      <p style="font-size: 16px; color: #334155; line-height: 1.5;">
        A fost înregistrată o conectare nouă în platformă prin intermediul Google:
      </p>
      
      <table style="width: 100%; border-collapse: collapse; margin: 20px 0;">
        <tr style="background-color: #f8fafc;">
          <td style="padding: 10px; border: 1px solid #e2e8f0; font-weight: bold; width: 35%; color: #475569;">Email Google:</td>
          <td style="padding: 10px; border: 1px solid #e2e8f0; font-family: monospace; font-size: 14px; color: #0f172a;">${safeEmail}</td>
        </tr>
        <tr>
          <td style="padding: 10px; border: 1px solid #e2e8f0; font-weight: bold; color: #475569;">Data și Ora:</td>
          <td style="padding: 10px; border: 1px solid #e2e8f0; color: #0f172a;">${safeFormattedDate}</td>
        </tr>
        <tr style="background-color: #f8fafc;">
          <td style="padding: 10px; border: 1px solid #e2e8f0; font-weight: bold; color: #475569;">Panou accesat:</td>
          <td style="padding: 10px; border: 1px solid #e2e8f0; font-weight: bold; color: #3b82f6;">${safeDisplayedRole}</td>
        </tr>
        <tr>
          <td style="padding: 10px; border: 1px solid #e2e8f0; font-weight: bold; color: #475569;">Cont Utilizator:</td>
          <td style="padding: 10px; border: 1px solid #e2e8f0; color: #0f172a;">${safeUserName}</td>
        </tr>
      </table>
      
      <div style="margin-top: 25px; padding: 12px; background-color: #eff6ff; border-left: 4px solid #3b82f6; border-radius: 4px;">
        <p style="margin: 0; font-size: 12px; color: #1e40af; line-height: 1.4;">
          <strong>Info:</strong> Acest email este trimis automat la conectarea pe bază de cont Google în Clinica Oftalmologică Negreanu.
        </p>
      </div>
    </div>
  `;

  const transporter = getMailTransporter();
  if (transporter) {
    try {
      const info = await transporter.sendMail({
        from: `"Gestiune Clinica" <${process.env.SMTP_USER}>`,
        to: targetEmail,
        subject: emailSubject,
        html: emailHtml,
      });
      console.log(`[Email Alert] Successfully sent. MessageId: ${info.messageId}`);
      return { success: true, messageId: info.messageId };
    } catch (err: any) {
      let friendlyError = err.message;
      if (err.message.includes("535") || err.message.toLowerCase().includes("invalid login")) {
        friendlyError = `Eroare SMTP 535: Autentificare eșuată. Dacă folosiți Gmail (smtp.gmail.com), trebuie să generați o 'Parolă de aplicație' (App Password) din Contul dvs. Google deoarece parola normală nu este acceptată pentru conexiuni SMTP externe nesecurizate. Detalii eroare: ${err.message}`;
        console.error(`\n[SMTP CONFIG HELP] 💡 ${friendlyError}\n`);
      } else {
        console.error(`[Email Alert] Error sending email via SMTP:`, err.message);
      }
      return { success: false, error: friendlyError };
    }
  } else {
    return {
      success: false,
      mocked: true,
      error: "SMTP neconfigurat: variabilele SMTP_USER sau SMTP_PASS lipsesc din Environment Variables.",
    };
  }
}

async function sendBookingConfirmationEmail(details: {
  patientName: string;
  patientEmail: string;
  patientPhone: string;
  startTime: string;
  doctorName: string;
  bookingStatus?: "pending" | "validated";
}) {
  const {
    patientName,
    patientEmail,
    patientPhone,
    startTime,
    doctorName,
    bookingStatus = "pending",
  } = details;

  const parsedStart = new Date(startTime);
  const formattedDate = isNaN(parsedStart.getTime())
    ? String(startTime)
    : parsedStart.toLocaleString("ro-RO", {
        timeZone: "Europe/Bucharest",
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });

  const safePatientName = escapeHtml(patientName);
  const safeDoctorName = escapeHtml(doctorName);
  const safePatientPhone = escapeHtml(patientPhone);
  const safeFormattedDate = escapeHtml(formattedDate);
  const isValidated = bookingStatus === "validated";

  const CLINIC_PHONE = "0248223162";
  const CLINIC_ADDRESS = "Pitești, str. Mihai Eminescu, bl. 30, sc. A, ap. 2";
  const CLINIC_MAPS_URL = "https://maps.app.goo.gl/tMP3rEFGjVSHfYh86";
  const CLINIC_APPLE_MAPS_URL =
    "https://maps.apple.com/?q=Clinica+Oftalmologica+Negreanu&address=Strada+Mihai+Eminescu+30,+Pitesti,+Romania";

  const candidateMapPaths = [
    path.join(process.cwd(), "public", "clinic-mini-map.jpg"),
    path.join(process.cwd(), "dist", "clinic-mini-map.jpg"),
    path.join(process.cwd(), "src", "assets", "images", "clinic_mini_map_1797160767104.jpg"),
  ];
  const mapImagePath = candidateMapPaths.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });

  const emailSubject = isValidated
    ? `✅ Programare Validată: ${sanitizeHeaderValue(patientName)} — ${sanitizeHeaderValue(formattedDate)}`
    : `Solicitare Programare Înregistrată: ${sanitizeHeaderValue(patientName)}`;

  const phoneRowHtml = safePatientPhone
    ? `
          <tr>
            <td style="padding: 6px 0; font-size: 14px; color: #475569; font-weight: bold;">Telefon pacient:</td>
            <td style="padding: 6px 0; font-size: 14px; color: #0f172a; font-family: monospace;">${safePatientPhone}</td>
          </tr>`
    : "";

  const clinicLocationSectionHtml = `
      <div style="background-color: #f8fafc; border: 1px solid #cbd5e1; border-radius: 12px; padding: 16px; margin: 20px 0;">
        <h4 style="margin: 0 0 10px 0; color: #0f172a; font-size: 15px;">📍 Date Contact & Locație Clinica Oftalmologică Negreanu</h4>
        <p style="margin: 0 0 6px 0; font-size: 14px; color: #334155;">
          <strong>Telefon clinică:</strong>
          <a href="tel:${CLINIC_PHONE}" style="color: #0284c7; font-weight: bold; text-decoration: none;">${CLINIC_PHONE}</a>
        </p>
        <p style="margin: 0 0 12px 0; font-size: 14px; color: #334155;">
          <strong>Adresă clinică:</strong> ${escapeHtml(CLINIC_ADDRESS)}
        </p>
        ${
          mapImagePath
            ? `
        <a href="${CLINIC_MAPS_URL}" target="_blank" rel="noopener noreferrer" style="display: block; text-decoration: none;">
          <img src="cid:clinic-location-map" alt="Hartă locație Clinica Oftalmologică Negreanu — ${escapeHtml(CLINIC_ADDRESS)}" style="width: 100%; max-width: 520px; height: auto; border-radius: 10px; border: 1px solid #cbd5e1; display: block; margin: 0 auto 10px auto;" />
        </a>`
            : ""
        }
        <div style="text-align: center; margin-top: 8px;">
          <a href="${CLINIC_MAPS_URL}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #2563eb; color: #ffffff; font-size: 13px; font-weight: bold; text-decoration: none; padding: 10px 16px; border-radius: 8px; margin: 4px 6px;">
            🗺️ Google Maps
          </a>
          <a href="${CLINIC_APPLE_MAPS_URL}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #0f172a; color: #ffffff; font-size: 13px; font-weight: bold; text-decoration: none; padding: 10px 16px; border-radius: 8px; margin: 4px 6px;">
            🍎 Apple Maps
          </a>
          <p style="margin: 6px 0 0 0; font-size: 11px; color: #64748b;">
            Apăsați pe poză sau pe unul dintre butoane pentru a deschide traseul în Google Maps sau Apple Maps.
          </p>
        </div>
      </div>
  `;

  const emailHtml = isValidated
    ? `
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #d1fae5; border-radius: 14px; background-color: #ffffff;">
      <div style="text-align: center; border-bottom: 2px solid #059669; padding-bottom: 16px; margin-bottom: 22px;">
        <h2 style="color: #065f46; margin: 0; font-size: 22px;">Clinica Oftalmologică Negreanu</h2>
        <p style="color: #059669; margin: 6px 0 0 0; font-size: 13px; font-weight: bold; text-transform: uppercase; letter-spacing: 0.8px;">Programare Validată și Confirmată</p>
      </div>

      <p style="font-size: 16px; color: #1e293b; line-height: 1.6;">
        Stimate/Stimată <strong>${safePatientName}</strong>,
      </p>
      <p style="font-size: 15px; color: #334155; line-height: 1.6;">
        Vă mulțumim că ați ales serviciile noastre! Ne face plăcere să vă confirmăm că programarea dumneavoastră la <strong>Clinica Oftalmologică Negreanu</strong> a fost <strong>validată și confirmată</strong> în calendarul clinicii.
      </p>

      <div style="background-color: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 10px; padding: 18px; margin: 22px 0;">
        <h4 style="margin: 0 0 12px 0; color: #065f46; font-size: 15px;">Detaliile Programării Dumneavoastră:</h4>
        <table style="width: 100%; border-collapse: collapse;">
          <tr>
            <td style="padding: 6px 0; font-size: 14px; color: #475569; font-weight: bold; width: 38%;">Medic:</td>
            <td style="padding: 6px 0; font-size: 14px; color: #0f172a; font-weight: bold;">${safeDoctorName}</td>
          </tr>
          <tr>
            <td style="padding: 6px 0; font-size: 14px; color: #475569; font-weight: bold;">Dată și Oră:</td>
            <td style="padding: 6px 0; font-size: 15px; font-weight: bold; color: #059669;">${safeFormattedDate}</td>
          </tr>${phoneRowHtml}
          <tr>
            <td style="padding: 6px 0; font-size: 14px; color: #475569; font-weight: bold;">Status:</td>
            <td style="padding: 6px 0; color: #059669; font-weight: bold; text-transform: uppercase; font-size: 12px; letter-spacing: 0.8px;">Programare Validată</td>
          </tr>
        </table>
      </div>

      ${clinicLocationSectionHtml}

      <div style="background-color: #f8fafc; border-left: 4px solid #059669; border-radius: 6px; padding: 12px 14px; margin: 18px 0;">
        <p style="margin: 0; font-size: 13px; color: #475569; line-height: 1.5;">
          Vă rugăm să vă prezentați cu aproximativ <strong>10 minute înainte</strong> de ora programată. Dacă purtați ochelari sau aveți documente medicale oftalmologice anterioare, vă recomandăm să le aveți la dumneavoastră.
        </p>
      </div>

      <p style="font-size: 14px; color: #475569; line-height: 1.6;">
        În cazul în care intervine o situație neprevăzută și nu mai puteți ajunge, vă rugăm să ne contactați din timp la <a href="tel:${CLINIC_PHONE}" style="color: #0284c7; font-weight: bold;">${CLINIC_PHONE}</a> pentru a putea reprograma consultația.
      </p>

      <p style="font-size: 14px; color: #334155; line-height: 1.6; margin-top: 22px;">
        Vă așteptăm cu drag!<br>
        <strong>Echipa Clinicii Oftalmologice Negreanu</strong><br>
        <span style="font-size: 12px; color: #94a3b8;">Acesta este un email automat, vă rugăm să nu răspundeți direct la el.</span>
      </p>
    </div>
  `
    : `
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff;">
      <div style="text-align: center; border-bottom: 2px solid #2563eb; padding-bottom: 15px; margin-bottom: 20px;">
        <h2 style="color: #1e3a8a; margin: 0; font-size: 22px;">Clinica Oftalmologică Negreanu</h2>
        <p style="color: #2563eb; margin: 5px 0 0 0; font-size: 13px; font-weight: bold; text-transform: uppercase; letter-spacing: 0.6px;">Solicitare Programare Înregistrată</p>
      </div>
      
      <p style="font-size: 16px; color: #334155; line-height: 1.5;">
        Stimate/Stimată <strong>${safePatientName}</strong>,
      </p>
      <p style="font-size: 15px; color: #334155; line-height: 1.5;">
        Vă mulțumim pentru utilizarea portalului nostru de programări online. Solicitarea dumneavoastră a fost înregistrată cu succes!
      </p>

      <div style="background-color: #eff6ff; border-left: 4px solid #2563eb; border-radius: 6px; padding: 12px 14px; margin: 16px 0;">
        <p style="margin: 0; font-size: 14px; color: #1e40af; font-weight: bold; line-height: 1.5;">
          📞 Un reprezentant al clinicii vă va suna pentru validarea programării.
        </p>
      </div>
      
      <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 15px; margin: 20px 0;">
        <h4 style="margin: 0 0 10px 0; color: #166534; font-size: 16px;">Detaliile Programării:</h4>
        <table style="width: 100%; border-collapse: collapse;">
          <tr>
            <td style="padding: 5px 0; font-size: 14px; color: #475569; font-weight: bold; width: 40%;">Medic:</td>
            <td style="padding: 5px 0; font-size: 14px; color: #0f172a; font-weight: bold;">${safeDoctorName}</td>
          </tr>
          <tr>
            <td style="padding: 5px 0; font-size: 14px; color: #475569; font-weight: bold;">Dată și Oră:</td>
            <td style="padding: 5px 0; font-size: 14px; font-weight: bold; color: #059669;">${safeFormattedDate}</td>
          </tr>${phoneRowHtml}
          <tr>
            <td style="padding: 5px 0; font-size: 14px; color: #475569; font-weight: bold;">Stare:</td>
            <td style="padding: 5px 0; color: #1d4ed8; font-weight: bold; font-size: 13px;">Solicitare înregistrată (confirmare telefonică)</td>
          </tr>
        </table>
      </div>

      ${clinicLocationSectionHtml}
      
      <p style="font-size: 14px; color: #475569; line-height: 1.5; margin-top: 20px;">
        Cu stimă,<br>
        <strong>Echipa Clinicii Oftalmologice Negreanu</strong><br>
        <span style="font-size: 12px; color: #94a3b8;">Acesta este un email automat, vă rugăm să nu răspundeți direct la el.</span>
      </p>
    </div>
  `;

  const transporter = getMailTransporter();
  if (transporter) {
    try {
      const info = await transporter.sendMail({
        from: `"Gestiune Clinica" <${process.env.SMTP_USER}>`,
        to: patientEmail.trim(),
        subject: emailSubject,
        html: emailHtml,
        attachments: mapImagePath
          ? [
              {
                filename: "locatie-clinica-negreanu.jpg",
                path: mapImagePath,
                cid: "clinic-location-map",
                contentDisposition: "inline",
              },
            ]
          : [],
      });
      console.log(`[Booking Email] Successfully sent (${bookingStatus}). MessageId: ${info.messageId}`);
      return { success: true, messageId: info.messageId };
    } catch (err: any) {
      console.error(`[Booking Email] Error sending email via SMTP:`, err.message);
      return { success: false, error: err.message };
    }
  } else {
    return { success: true, mocked: true };
  }
}

const patientLoginAlertCooldown = new Map<string, number>();

// API routes
app.post(
  "/api/notify-login",
  requireClinicOriginAndHeader,
  requireFirebaseAuth,
  createRateLimiter(20, 60_000),
  async (req, res) => {
    try {
      const fbUser = (req as any).firebaseUser;
      const verifiedEmail =
        typeof fbUser?.email === "string" ? fbUser.email.trim() : "";
      const isEmailVerified = fbUser?.claims?.email_verified === true;
      if (!verifiedEmail || !isEmailVerified) {
        return res.status(403).json({
          success: false,
          error: "Contul Google trebuie să aibă o adresă de email verificată.",
        });
      }

      const { timestamp, userName, userRole } = req.body || {};
      const isClinicStaff =
        verifiedEmail.toLowerCase() === "alibabamosu@gmail.com";
      const isAccountant =
        verifiedEmail.toLowerCase() === "p.mary57@yahoo.com";

      const effectiveRole = isClinicStaff
        ? typeof userRole === "string" && userRole.trim()
          ? userRole.trim().slice(0, 60)
          : "unknown"
        : isAccountant && userRole === "contabil"
          ? "contabil"
          : "patient";

      if (effectiveRole === "patient") {
        const now = Date.now();
        if (patientLoginAlertCooldown.size > 500) {
          for (const [uidKey, expiresAt] of patientLoginAlertCooldown.entries()) {
            if (now >= expiresAt) {
              patientLoginAlertCooldown.delete(uidKey);
            }
          }
        }
        const cooldownKey = `${fbUser.uid || verifiedEmail.toLowerCase()}:patient`;
        const nextAllowedAt = patientLoginAlertCooldown.get(cooldownKey) || 0;
        if (now < nextAllowedAt) {
          return res.json({
            success: true,
            skipped: true,
            info: "Notificare deja trimisă recent pentru această sesiune.",
          });
        }
        patientLoginAlertCooldown.set(cooldownKey, now + 60_000);
      }

      const tokenDisplayName =
        typeof fbUser?.claims?.name === "string" && fbUser.claims.name.trim()
          ? fbUser.claims.name.trim()
          : "";
      const effectiveUserName =
        effectiveRole === "patient"
          ? (tokenDisplayName ||
              (typeof userName === "string" && userName.trim()
                ? userName.trim()
                : verifiedEmail)
            ).slice(0, 120)
          : typeof userName === "string" && userName.trim()
            ? userName.trim().slice(0, 120)
            : "Utilizator";

      const result = await sendLoginEmail({
        googleEmail: verifiedEmail.slice(0, 200),
        timestamp: typeof timestamp === "string" ? timestamp : new Date().toISOString(),
        userName: effectiveUserName,
        userRole: effectiveRole,
      });

      res.json(result);
    } catch (err: any) {
      console.error("Error in notify-login route:", err);
      res.status(500).json({ error: err.message });
    }
  },
);

app.post(
  "/api/notify-booking",
  requireClinicOriginAndHeader,
  requireFirebaseAuth,
  createRateLimiter(20, 60_000),
  async (req, res) => {
    try {
      const firebaseUser = (req as any).firebaseUser;
      const callerEmail = typeof firebaseUser?.email === "string" ? firebaseUser.email.toLowerCase().trim() : "";
      const isEmailVerified = firebaseUser?.claims?.email_verified === true;
      if (!isEmailVerified && callerEmail !== "alibabamosu@gmail.com") {
        return res.status(403).json({
          success: false,
          error: "Contul Google trebuie să aibă adresa de email verificată pentru confirmarea programării.",
        });
      }

      const { patientName, patientEmail, patientPhone, startTime, doctorName, bookingStatus } = req.body || {};
      if (!isValidEmailAddress(patientEmail)) {
        return res.status(400).json({ error: "Invalid or missing patientEmail" });
      }
      const requestedRecipient = patientEmail.toLowerCase().trim();
      const isStaffCaller = callerEmail === "alibabamosu@gmail.com" && isEmailVerified;
      if (!isStaffCaller && requestedRecipient !== callerEmail) {
        return res.status(403).json({
          success: false,
          error: "Notificarea de programare poate fi trimisă exclusiv către adresa de email a contului autentificat.",
        });
      }

      const effectiveBookingStatus: "pending" | "validated" =
        isStaffCaller && bookingStatus === "validated" ? "validated" : "pending";

      const result = await sendBookingConfirmationEmail({
        patientName: typeof patientName === "string" && patientName.trim() ? patientName.slice(0, 200) : "Pacient",
        patientEmail: isStaffCaller ? patientEmail.trim() : callerEmail,
        patientPhone: typeof patientPhone === "string" ? patientPhone.slice(0, 40) : "",
        startTime: typeof startTime === "string" && startTime.trim() ? startTime : new Date().toISOString(),
        doctorName: typeof doctorName === "string" && doctorName.trim() ? doctorName.slice(0, 120) : "Medic Specialist",
        bookingStatus: effectiveBookingStatus,
      });

      res.json(result);
    } catch (err: any) {
      console.error("Error in notify-booking route:", err);
      res.status(500).json({ error: err.message });
    }
  },
);

app.get("/api/recaptcha-config", (_req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  const rawSiteKey = String(process.env.VITE_RECAPTCHA_ENTERPRISE_KEY || "")
    .trim()
    .replace(/^["']|["']$/g, "");
  res.json({ siteKey: rawSiteKey });
});

app.post(
  "/api/verify-recaptcha",
  requireClinicOriginAndHeader,
  createRateLimiter(60, 60_000),
  async (req, res) => {
    const apiKey = process.env.RECAPTCHA_API_KEY;
    const rawHostOnly = String(req.headers.host || "").split(",")[0].trim().split(":")[0].toLowerCase();
    const appUrlHostname = (() => {
      try {
        return process.env.APP_URL && process.env.APP_URL !== "MY_APP_URL"
          ? new URL(process.env.APP_URL).hostname.toLowerCase()
          : "";
      } catch {
        return "";
      }
    })();
    const effectiveHost = appUrlHostname || rawHostOnly;
    const isPreviewEnvironment =
      effectiveHost === "localhost" ||
      effectiveHost === "127.0.0.1" ||
      effectiveHost.startsWith("ais-dev-") ||
      effectiveHost.startsWith("ais-pre-");

    try {
      const { token, expectedAction } = req.body || {};
      if (!token || typeof token !== "string") {
        return res.status(400).json({ success: false, valid: false, error: "Missing reCAPTCHA token" });
      }

      // 1. If no dedicated RECAPTCHA_API_KEY is configured on server, allow preview bypass gracefully
      if (!apiKey) {
        return res.json({
          success: true,
          score: 1.0,
          valid: true,
          action: expectedAction || "bypass",
          reasons: ["api_key_not_configured"],
          bypass: true,
        });
      }

      // 2. When RECAPTCHA_API_KEY IS configured, reject simulated/bypass tokens on production,
      // while allowing AI Studio preview / localhost environments to test cleanly.
      if (
        token.startsWith("mock_recaptcha_enterprise_token_") ||
        token === "recaptcha_bypass_success_token_fallback"
      ) {
        if (isPreviewEnvironment) {
          return res.json({
            success: true,
            score: 1.0,
            valid: true,
            action: expectedAction || "preview_bypass",
            reasons: ["preview_host_bypass"],
            bypass: true,
          });
        }
        return res.status(400).json({
          success: false,
          valid: false,
          score: 0.0,
          action: expectedAction || "",
          reasons: ["mock_token_rejected"],
          error: "Token reCAPTCHA simulat respins în mediul securizat.",
        });
      }

      // 3. Prepare reCAPTCHA assessment request payload
      const siteKey =
        process.env.VITE_RECAPTCHA_ENTERPRISE_KEY ||
        "6LfdM_osAAAAACYD8TKknkLxm1mFJ2pHxqjZsPTS";
      const projectId =
        process.env.RECAPTCHA_PROJECT_ID ||
        process.env.GOOGLE_CLOUD_PROJECT ||
        process.env.GCP_PROJECT ||
        CONFIGURED_FIREBASE_PROJECT_ID;

      if (!projectId) {
        return res.status(503).json({
          success: false,
          score: 0.0,
          valid: false,
          reasons: ["project_id_not_configured"],
          error: "RECAPTCHA_PROJECT_ID lipsește din configurarea serverului.",
        });
      }

      const requestUrl = `https://recaptchaenterprise.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/assessments?key=${encodeURIComponent(apiKey)}`;
      const payload = {
        event: {
          token: token,
          expectedAction: typeof expectedAction === "string" ? expectedAction : "",
          siteKey: siteKey,
        },
      };

      const response = await fetch(requestUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const errorText = await response.text();
        let simpleErrorMessage = "Unknown Google Cloud API error";
        try {
          const errObj = JSON.parse(errorText);
          if (errObj?.error?.message) {
            simpleErrorMessage = errObj.error.message;
          }
        } catch {
          simpleErrorMessage = errorText.substring(0, 250);
        }

        if (isPreviewEnvironment) {
          return res.json({
            success: true,
            score: 1.0,
            valid: true,
            action: expectedAction || "preview_bypass",
            reasons: ["preview_api_fallback", simpleErrorMessage],
            bypass: true,
          });
        }

        return res.status(502).json({
          success: false,
          score: 0.0,
          valid: false,
          action: expectedAction || "",
          reasons: ["google_api_error"],
          error: `reCAPTCHA Enterprise verification failed: ${simpleErrorMessage}`,
        });
      }

      const assessment = await response.json();

      if (assessment.error) {
        const simpleErrorMessage = assessment.error.message || "Unknown internal API error";
        if (isPreviewEnvironment) {
          return res.json({
            success: true,
            score: 1.0,
            valid: true,
            action: expectedAction || "preview_bypass",
            reasons: ["preview_payload_fallback", simpleErrorMessage],
            bypass: true,
          });
        }
        return res.status(502).json({
          success: false,
          score: 0.0,
          valid: false,
          action: expectedAction || "",
          reasons: ["google_api_error_payload"],
          error: `reCAPTCHA Enterprise error payload: ${simpleErrorMessage}`,
        });
      }

      const tokenProperties = assessment.tokenProperties || {};
      const riskAnalysis = assessment.riskAnalysis || {};

      const isValid = !!tokenProperties.valid;
      const score = typeof riskAnalysis.score === "number" ? riskAnalysis.score : 0.0;
      const returnedAction = tokenProperties.action || "";
      const isActionValid = !expectedAction || !returnedAction || returnedAction === expectedAction;
      const reasons = riskAnalysis.reasons || [];

      const assessmentOk = isValid && isActionValid && score >= 0.5;
      if (!assessmentOk && isPreviewEnvironment) {
        return res.json({
          success: true,
          score: 1.0,
          valid: true,
          action: returnedAction || expectedAction || "preview_bypass",
          reasons: ["preview_assessment_bypass", tokenProperties.invalidReason || "low_score"],
          bypass: true,
        });
      }

      let failureError: string | undefined;
      if (!assessmentOk) {
        if (!isValid) {
          const invalidReason = tokenProperties.invalidReason || "TOKEN_INVALID";
          failureError = `Verificarea reCAPTCHA Enterprise a eșuat (${invalidReason}). Verificați domeniul autorizat și cheia reCAPTCHA.`;
        } else if (!isActionValid) {
          failureError = "Verificarea reCAPTCHA Enterprise a eșuat (acțiune invalidă). Reîncărcați pagina.";
        } else {
          failureError = `Verificarea reCAPTCHA Enterprise a detectat un scor prea mic (${score.toFixed(2)}). Încercați din nou.`;
        }
      }

      res.json({
        success: assessmentOk,
        score,
        valid: isValid && isActionValid,
        action: returnedAction,
        reasons,
        name: assessment.name,
        ...(failureError ? { error: failureError } : {}),
      });
    } catch (error: any) {
      console.error("[reCAPTCHA Enterprise Proxy] Critical verification error:", error);
      return res.status(502).json({
        success: false,
        score: 0.0,
        valid: false,
        reasons: ["server_error"],
        error: error.message || "Internal verification error",
      });
    }
  },
);

// ==========================================
// SMS Gateway for Android (sms-gate.app) API
// ==========================================
app.post(
  "/api/send-sms",
  requireClinicOriginAndHeader,
  requireFirebaseAuth,
  requireClinicStaffEmail,
  createRateLimiter(30, 60_000),
  async (req, res) => {
    try {
      const { phone, message, deviceId: clientDeviceId, simNumber } = req.body || {};

      const server = process.env.SMSGATE_SERVER || "api.sms-gate.app:443";
      const username = process.env.SMSGATE_USER || "";
      const password = process.env.SMSGATE_PASS || "";
      const envDeviceId = process.env.SMSGATE_DEVICE_ID || "";

      if (!username || !password) {
        return res.status(503).json({
          success: false,
          error: "Gateway SMS neconfigurat: lipsesc variabilele SMSGATE_USER / SMSGATE_PASS.",
        });
      }

      const cleanHost = resolveAllowedSmsGateHost(server);
      if (!cleanHost) {
        return res.status(500).json({
          success: false,
          error: "Configurare invalidă pentru serverul Gateway SMS.",
        });
      }

      if (!phone || typeof phone !== "string" || !phone.trim()) {
        return res.status(400).json({ success: false, error: "Numărul de telefon este obligatoriu." });
      }

      if (!message || typeof message !== "string" || !message.trim()) {
        return res.status(400).json({ success: false, error: "Mesajul SMS nu poate fi gol." });
      }

      if (message.trim().length > 1600) {
        return res.status(400).json({ success: false, error: "Mesajul SMS depășește lungimea maximă permisă." });
      }

      // Curățare și formatare conformă E.164 (specific România / internațional)
      let cleaned = phone.replace(/[^\d+]/g, "");
      if (cleaned.startsWith("00")) {
        cleaned = "+" + cleaned.slice(2);
      } else if (cleaned.startsWith("07") && cleaned.length === 10) {
        cleaned = "+4" + cleaned; // 0744123456 -> +40744123456
      } else if (cleaned.startsWith("40") && cleaned.length === 11) {
        cleaned = "+" + cleaned;
      } else if (!cleaned.startsWith("+")) {
        cleaned = "+" + cleaned;
      }

      if (!/^\+\d{7,15}$/.test(cleaned)) {
        return res.status(400).json({ success: false, error: "Număr de telefon invalid pentru trimiterea SMS." });
      }

      const apiUrl = `https://${cleanHost}/3rdparty/v1/messages`;
      const authHeader = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");

      const payload: any = {
        phoneNumbers: [cleaned],
        textMessage: {
          text: message.trim(),
        },
      };

      const resolvedDeviceId =
        typeof clientDeviceId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(clientDeviceId.trim())
          ? clientDeviceId.trim()
          : envDeviceId;

      if (resolvedDeviceId) {
        payload.deviceId = resolvedDeviceId;
      }
      if (typeof simNumber === "number" && Number.isInteger(simNumber) && simNumber >= 0 && simNumber <= 4) {
        payload.simNumber = simNumber;
      }

      const response = await fetch(apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": authHeader,
        },
        body: JSON.stringify(payload),
      });

      const data = await response.json().catch(() => null);

      if (!response.ok) {
        const errMsg = data?.message || data?.error || `Eroare server SMS Gate (status ${response.status})`;
        return res.status(response.status).json({
          success: false,
          error: errMsg,
          data,
        });
      }

      return res.json({
        success: true,
        recipient: cleaned,
        result: data,
      });
    } catch (err: any) {
      console.error("Error in /api/send-sms:", err);
      return res.status(500).json({
        success: false,
        error: err.message || "Eroare internă la trimiterea SMS-ului.",
      });
    }
  },
);

app.get(
  "/api/sms-status",
  requireClinicOriginAndHeader,
  requireFirebaseAuth,
  requireClinicStaffEmail,
  createRateLimiter(60, 60_000),
  async (_req, res) => {
    try {
      const server = process.env.SMSGATE_SERVER || "api.sms-gate.app:443";
      const username = process.env.SMSGATE_USER || "";
      const password = process.env.SMSGATE_PASS || "";
      const targetDeviceId = process.env.SMSGATE_DEVICE_ID || "";

      if (!username || !password) {
        return res.status(503).json({
          success: false,
          connected: false,
          error: "Gateway SMS neconfigurat: lipsesc variabilele SMSGATE_USER / SMSGATE_PASS.",
        });
      }

      const cleanHost = resolveAllowedSmsGateHost(server);
      if (!cleanHost) {
        return res.status(500).json({
          success: false,
          connected: false,
          error: "Configurare invalidă pentru serverul Gateway SMS.",
        });
      }

      const apiUrl = `https://${cleanHost}/3rdparty/v1/devices`;
      const authHeader = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");

      const response = await fetch(apiUrl, {
        method: "GET",
        headers: {
          "Authorization": authHeader,
        },
      });

      if (!response.ok) {
        return res.status(response.status).json({
          success: false,
          error: `Eroare conexiune SMS Gate (status ${response.status})`,
        });
      }

      const devices = (await response.json().catch(() => [])) as any[];
      const targetDevice = devices.find((d) => d.id === targetDeviceId) || devices[0];

      return res.json({
        success: true,
        connected: !!targetDevice,
        device: targetDevice || null,
        allDevices: devices,
      });
    } catch (err: any) {
      console.error("Error checking SMS status:", err);
      return res.status(500).json({
        success: false,
        error: err.message || "Nu s-a putut verifica starea gateway-ului SMS.",
      });
    }
  },
);

// ==========================================
// Server-side Staff PIN Attempt & Lockout Guard
// ==========================================
const STAFF_PIN_MAX_ATTEMPTS = 5;
const STAFF_PIN_LOCK_DURATION_MS = 2 * 60 * 1000;
const staffPinAttemptBuckets = new Map<
  string,
  { failedAttempts: number; blockedUntil: number; updatedAt: number }
>();

app.post(
  "/api/staff-login-guard",
  requireClinicOriginAndHeader,
  requireFirebaseAuth,
  requireClinicStaffEmail,
  createRateLimiter(40, 60_000),
  (req, res) => {
    const firebaseUser = (req as any).firebaseUser;
    const uid = String(firebaseUser?.uid || "unknown");
    const ip = String(req.ip || req.socket.remoteAddress || "unknown");
    const bucketKey = `${uid}|${ip}`;
    const now = Date.now();

    if (staffPinAttemptBuckets.size > 500) {
      for (const [k, v] of staffPinAttemptBuckets.entries()) {
        if (now - v.updatedAt > 15 * 60 * 1000 && v.blockedUntil <= now) {
          staffPinAttemptBuckets.delete(k);
        }
      }
    }

    const action = typeof req.body?.action === "string" ? req.body.action : "check";
    const existing = staffPinAttemptBuckets.get(bucketKey) || {
      failedAttempts: 0,
      blockedUntil: 0,
      updatedAt: now,
    };

    // Reset expired lockout automatically
    if (existing.blockedUntil > 0 && existing.blockedUntil <= now) {
      existing.failedAttempts = 0;
      existing.blockedUntil = 0;
    }

    if (action === "success") {
      // Never allow an active server-side lockout to be cleared early by a client-reported success
      if (existing.blockedUntil > now) {
        return res.status(429).json({
          success: false,
          blocked: true,
          failedAttempts: existing.failedAttempts,
          blockedUntil: existing.blockedUntil,
          error: "Acces blocat temporar din cauza încercărilor eșuate repetate.",
        });
      }
      staffPinAttemptBuckets.delete(bucketKey);
      return res.json({
        success: true,
        blocked: false,
        failedAttempts: 0,
        blockedUntil: 0,
      });
    }

    if (action === "fail") {
      const nextFailed =
        existing.blockedUntil > now ? existing.failedAttempts : existing.failedAttempts + 1;
      const nextBlockedUntil =
        nextFailed >= STAFF_PIN_MAX_ATTEMPTS ? now + STAFF_PIN_LOCK_DURATION_MS : 0;
      const updated = {
        failedAttempts: nextFailed,
        blockedUntil: nextBlockedUntil,
        updatedAt: now,
      };
      staffPinAttemptBuckets.set(bucketKey, updated);
      return res.json({
        success: true,
        blocked: nextBlockedUntil > now,
        failedAttempts: nextFailed,
        blockedUntil: nextBlockedUntil,
      });
    }

    existing.updatedAt = now;
    staffPinAttemptBuckets.set(bucketKey, existing);
    return res.json({
      success: true,
      blocked: existing.blockedUntil > now,
      failedAttempts: existing.failedAttempts,
      blockedUntil: existing.blockedUntil,
    });
  },
);

// ==========================================
// Secondary Firebase (optical-facturare) Isolated Connection & Health Check
// Lazy-loaded exclusively on demand so existing routes (/api/verify-recaptcha, etc.)
// never incur firebase-admin cold-start overhead or relative ESM import issues on Vercel.
// ==========================================
export const INVOICE_APP_NAME = "invoiceApp";
export const EXPECTED_INVOICE_PROJECT_ID = "optical-facturare";

type InvoiceFirebaseErrorCode =
  | "MISSING_ENV"
  | "INVALID_JSON"
  | "INVALID_SERVICE_ACCOUNT"
  | "PROJECT_MISMATCH"
  | "INIT_FAILED"
  | "FIRESTORE_ERROR";

export interface InvoiceFirebaseInitResult {
  ok: boolean;
  invoiceApp?: any;
  invoiceDb?: any;
  invoiceStorage?: any;
  projectId?: string;
  code?: InvoiceFirebaseErrorCode;
  message?: string;
}

export interface InvoiceHealthCheckResult {
  ok: boolean;
  status: "ok" | "unconfigured" | "project_mismatch" | "error";
  connected: boolean;
  appName: string;
  projectId: string | null;
  expectedProjectId: string;
  projectMatched: boolean;
  firestoreReachable: boolean;
  latencyMs?: number;
  errorCode?: InvoiceFirebaseErrorCode | string;
  error?: string;
}

// Module-level cached instances to prevent repeated initialization in Vercel serverless
export let invoiceApp: any = null;
export let invoiceDb: any = null;
export let invoiceStorage: any = null;

function parseInvoiceServiceAccountFromEnv(): {
  ok: boolean;
  serviceAccount?: { projectId: string; clientEmail: string; privateKey: string };
  projectId?: string;
  code?: InvoiceFirebaseErrorCode;
  message?: string;
} {
  const rawEnv = process.env.FIREBASE_INVOICE_SERVICE_ACCOUNT;
  if (!rawEnv || typeof rawEnv !== "string" || rawEnv.trim().length === 0) {
    return {
      ok: false,
      code: "MISSING_ENV",
      message: "Variabila de mediu FIREBASE_INVOICE_SERVICE_ACCOUNT nu este configurată.",
    };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawEnv) as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      code: "INVALID_JSON",
      message: "Variabila de mediu FIREBASE_INVOICE_SERVICE_ACCOUNT nu conține un JSON valid.",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      code: "INVALID_SERVICE_ACCOUNT",
      message: "Formatul credențialelor Firebase Service Account este invalid.",
    };
  }

  const projectId = typeof parsed.project_id === "string" ? parsed.project_id.trim() : "";
  const clientEmail = typeof parsed.client_email === "string" ? parsed.client_email.trim() : "";
  const rawPrivateKey = typeof parsed.private_key === "string" ? parsed.private_key : "";

  if (!projectId || !clientEmail || !rawPrivateKey) {
    return {
      ok: false,
      code: "INVALID_SERVICE_ACCOUNT",
      message:
        "Credențialele Service Account nu conțin câmpurile obligatorii (project_id, client_email, private_key).",
    };
  }

  if (projectId !== EXPECTED_INVOICE_PROJECT_ID) {
    return {
      ok: false,
      code: "PROJECT_MISMATCH",
      message: `Proiectul din Service Account nu corespunde proiectului așteptat (${EXPECTED_INVOICE_PROJECT_ID}).`,
    };
  }

  const normalizedPrivateKey = rawPrivateKey.replace(/\\n/g, "\n");
  return {
    ok: true,
    projectId,
    serviceAccount: {
      projectId,
      clientEmail,
      privateKey: normalizedPrivateKey,
    },
  };
}

export async function getInvoiceFirebase(): Promise<InvoiceFirebaseInitResult> {
  try {
    const [{ initializeApp, getApps, cert }, { getFirestore }, { getStorage }] =
      await Promise.all([
        import("firebase-admin/app"),
        import("firebase-admin/firestore"),
        import("firebase-admin/storage"),
      ]);

    const configuredStorageBucket =
      typeof process.env.FIREBASE_INVOICE_STORAGE_BUCKET === "string" &&
      process.env.FIREBASE_INVOICE_STORAGE_BUCKET.trim()
        ? process.env.FIREBASE_INVOICE_STORAGE_BUCKET.trim()
        : `${EXPECTED_INVOICE_PROJECT_ID}.firebasestorage.app`;

    const existingApp = getApps().find((a) => a.name === INVOICE_APP_NAME) || invoiceApp;
    if (existingApp) {
      const boundProjectId =
        typeof existingApp.options?.projectId === "string"
          ? existingApp.options.projectId.trim()
          : "";
      if (boundProjectId !== EXPECTED_INVOICE_PROJECT_ID) {
        return {
          ok: false,
          code: "PROJECT_MISMATCH",
          message: `Instanța ${INVOICE_APP_NAME} nu este asociată proiectului ${EXPECTED_INVOICE_PROJECT_ID}.`,
        };
      }
      invoiceApp = existingApp;
      if (!invoiceDb) {
        invoiceDb = getFirestore(existingApp);
      }
      if (!invoiceStorage) {
        try {
          invoiceStorage = getStorage(existingApp);
        } catch {
          invoiceStorage = null;
        }
      }
      return {
        ok: true,
        invoiceApp: existingApp,
        invoiceDb,
        invoiceStorage,
        projectId: boundProjectId,
      };
    }

    const credsResult = parseInvoiceServiceAccountFromEnv();
    if (!credsResult.ok || !credsResult.serviceAccount) {
      return {
        ok: false,
        code: credsResult.code || "INIT_FAILED",
        message:
          credsResult.message ||
          "Credențialele Firebase Service Account nu au putut fi validate.",
      };
    }

    const appInstance = initializeApp(
      {
        credential: cert(credsResult.serviceAccount),
        projectId: EXPECTED_INVOICE_PROJECT_ID,
        storageBucket: configuredStorageBucket,
      },
      INVOICE_APP_NAME,
    );
    const dbInstance = getFirestore(appInstance);
    let storageInstance: any = null;
    try {
      storageInstance = getStorage(appInstance);
    } catch {
      storageInstance = null;
    }
    invoiceApp = appInstance;
    invoiceDb = dbInstance;
    invoiceStorage = storageInstance;

    return {
      ok: true,
      invoiceApp: appInstance,
      invoiceDb: dbInstance,
      invoiceStorage: storageInstance,
      projectId: EXPECTED_INVOICE_PROJECT_ID,
    };
  } catch {
    console.error("[InvoiceFirebase] Inițializarea instanței invoiceApp a eșuat.");
    return {
      ok: false,
      code: "INIT_FAILED",
      message: "Inițializarea conexiunii Firebase Admin pentru modulul de facturare a eșuat.",
    };
  }
}

export async function checkInvoiceFirestoreHealth(): Promise<InvoiceHealthCheckResult> {
  const initResult = await getInvoiceFirebase();

  if (!initResult.ok || !initResult.invoiceApp || !initResult.invoiceDb || !initResult.projectId) {
    const status =
      initResult.code === "MISSING_ENV"
        ? "unconfigured"
        : initResult.code === "PROJECT_MISMATCH"
          ? "project_mismatch"
          : "error";
    return {
      ok: false,
      status,
      connected: false,
      appName: INVOICE_APP_NAME,
      projectId: null,
      expectedProjectId: EXPECTED_INVOICE_PROJECT_ID,
      projectMatched: false,
      firestoreReachable: false,
      errorCode: initResult.code || "INIT_FAILED",
      error:
        initResult.message ||
        "Conexiunea Firebase Admin pentru modulul de facturare nu este disponibilă.",
    };
  }

  const { invoiceApp: appInstance, invoiceDb: dbInstance, projectId } = initResult;
  const projectMatched =
    projectId === EXPECTED_INVOICE_PROJECT_ID &&
    appInstance.options?.projectId === EXPECTED_INVOICE_PROJECT_ID;

  if (!projectMatched) {
    return {
      ok: false,
      status: "project_mismatch",
      connected: false,
      appName: appInstance.name,
      projectId: null,
      expectedProjectId: EXPECTED_INVOICE_PROJECT_ID,
      projectMatched: false,
      firestoreReachable: false,
      errorCode: "PROJECT_MISMATCH",
      error: `Proiectul conectat nu corespunde proiectului așteptat (${EXPECTED_INVOICE_PROJECT_ID}).`,
    };
  }

  const startedAt = Date.now();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        const timeoutErr = new Error("FIRESTORE_TIMEOUT");
        (timeoutErr as any).code = "DEADLINE_EXCEEDED";
        reject(timeoutErr);
      }, 10_000);
    });

    await Promise.race([
      dbInstance.collection("_healthcheck").limit(1).get(),
      timeoutPromise,
    ]);

    return {
      ok: true,
      status: "ok",
      connected: true,
      appName: appInstance.name,
      projectId,
      expectedProjectId: EXPECTED_INVOICE_PROJECT_ID,
      projectMatched: true,
      firestoreReachable: true,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err: any) {
    const rawCode =
      typeof err?.code === "string" || typeof err?.code === "number"
        ? String(err.code)
        : "FIRESTORE_ERROR";
    console.error(`[InvoiceFirebase] Verificarea Firestore a eșuat (cod: ${rawCode}).`);

    let safeMessage =
      "Nu s-a putut verifica conexiunea la baza de date Firestore optical-facturare.";
    if (rawCode === "5" || rawCode === "NOT_FOUND") {
      safeMessage =
        "Baza de date Firestore (default) nu a fost găsită în proiectul optical-facturare. Verificați crearea bazei Firestore în Firebase Console.";
    } else if (rawCode === "7" || rawCode === "PERMISSION_DENIED") {
      safeMessage =
        "Permisiuni insuficiente pentru contul de serviciu în Firestore (optical-facturare).";
    } else if (rawCode === "16" || rawCode === "UNAUTHENTICATED") {
      safeMessage =
        "Autentificarea Service Account la proiectul optical-facturare a fost respinsă.";
    } else if (rawCode === "4" || rawCode === "DEADLINE_EXCEEDED") {
      safeMessage = "Conexiunea către Firestore optical-facturare a expirat (timeout).";
    }

    return {
      ok: false,
      status: "error",
      connected: false,
      appName: appInstance.name,
      projectId,
      expectedProjectId: EXPECTED_INVOICE_PROJECT_ID,
      projectMatched: true,
      firestoreReachable: false,
      latencyMs: Date.now() - startedAt,
      errorCode: rawCode,
      error: safeMessage,
    };
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

function rejectCrossOriginIfPresent(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  // Uniformly enforce custom app header + origin/referer/sec-fetch-site validation on all UI API routes
  return requireClinicOriginAndHeader(req, res, next);
}

function requireClinicAdmin(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  const user = (req as any).firebaseUser;
  const email = typeof user?.email === "string" ? user.email.toLowerCase().trim() : "";
  const isEmailVerified = user?.claims?.email_verified === true;
  const hasAdminClaim =
    user?.claims?.admin === true ||
    user?.claims?.role === "admin";
  const isPrimaryAdminEmail = email === "alibabamosu@gmail.com";

  if (!isEmailVerified || (!isPrimaryAdminEmail && !hasAdminClaim)) {
    return res.status(403).json({
      success: false,
      error: "Acces interzis: verificarea conexiunii este permisă exclusiv administratorilor autorizați.",
    });
  }
  return next();
}

app.get(
  "/api/invoice/health",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(30, 60_000),
  async (_req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const health = await checkInvoiceFirestoreHealth();
    const httpStatus = health.ok
      ? 200
      : health.status === "unconfigured"
        ? 503
        : 500;

    return res.status(httpStatus).json({
      success: health.ok,
      ...health,
      timestamp: new Date().toISOString(),
    });
  },
);

// ==========================================
// Secondary Firebase (optical-facturare) Invoicing Infrastructure
// Exclusively bound to invoiceDb (zero impact on existing Firebase app).
// Note: No automatic seeding, no auto-assignment of number 1, and no invoice
// issuance allowed before explicit administrator numbering configuration.
// ==========================================

export const INVOICE_COLLECTIONS = {
  invoices: "invoices",
  invoiceDrafts: "invoice_drafts",
  testInvoices: "test_invoices",
  invoiceCounters: "invoice_counters",
  invoiceProducts: "invoice_products",
  clinicConfig: "clinic_config",
  anafSubmissions: "anaf_submissions",
  invoiceAuditLogs: "invoice_audit_logs",
  systemHealthChecks: "system_health_checks",
  anafOAuthStates: "anaf_oauth_states",
  anafOAuthTokens: "anaf_oauth_tokens",
  anafTransmissionQueue: "anaf_transmission_queue",
} as const;

export type InvoiceCollectionName =
  (typeof INVOICE_COLLECTIONS)[keyof typeof INVOICE_COLLECTIONS];

export type InvoiceCompanyKey = "optinoe" | "opticenter";
export type DefaultInvoiceSeriesCode = "OFT" | "OPT";
export type InvoiceSeriesCode = string;
export type InvoiceSourceModule = "medical" | "optical" | "manual";

export const ALLOWED_INVOICE_ROLES = [
  "admin",
  "frontdesk",
  "seller",
  "doctor1",
  "doctor2",
  "doctor3",
  "doctor4",
  "doctor5",
] as const;

export interface InvoiceCompanyDefaults {
  companyKey: InvoiceCompanyKey;
  companyName: string;
  shortName: string;
  cui: string;
  cuiNormalized: string;
  regCom: string;
  defaultSeries: DefaultInvoiceSeriesCode;
  defaultPaddingLength: number;
  vatPayer: boolean;
  defaultVatRate: number;
  vatExemptionNote: string;
  address: string;
  city: string;
  county: string;
  iban: string;
  bank: string;
  swift: string;
  email: string;
  phone: string;
  description: string;
  defaultAllowedRoles: string[];
}

export const INVOICE_COMPANIES_DEFAULTS: Record<InvoiceCompanyKey, InvoiceCompanyDefaults> = {
  optinoe: {
    companyKey: "optinoe",
    companyName: "OPTINOE OFTALMO NEGREANU S.R.L.",
    shortName: "Optinoe Oftalmo Negreanu",
    cui: "39902033",
    cuiNormalized: "39902033",
    regCom: "J03/1880/2018",
    defaultSeries: "OFT",
    defaultPaddingLength: 4,
    vatPayer: false,
    defaultVatRate: 0,
    vatExemptionNote:
      "Societate neplătitoare de TVA / Operațiuni scutite de TVA conform Codului Fiscal.",
    address:
      "CAL. BUCUREŞTI, CARTIER CALEA BUCUREŞTI, CABINET 1, BL.30, SC.A, ET.1, AP.5",
    city: "Pitești",
    county: "Argeș",
    iban: "RO69BRDE030SV93658770300",
    bank: "BANCA ROMANA PENTRU DEZVOLTARE",
    swift: "BRDEROBU",
    email: "",
    phone: "0722633203",
    description:
      "Serie dedicată noului sistem de facturare (OFT) pentru funcționare în paralel cu Oblio, separată pe CUI 39902033.",
    defaultAllowedRoles: [
      "admin",
      "frontdesk",
      "doctor1",
      "doctor2",
      "doctor3",
      "doctor4",
      "doctor5",
    ],
  },
  opticenter: {
    companyKey: "opticenter",
    companyName: "OPTICENTER STYLE S.R.L.",
    shortName: "Opticenter Style",
    cui: "RO47605610",
    cuiNormalized: "47605610",
    regCom: "J03/354/2023",
    defaultSeries: "OPT",
    defaultPaddingLength: 4,
    vatPayer: true,
    defaultVatRate: 19,
    vatExemptionNote: "",
    address: "BLD. ION C. BRĂTIANU, NR.54, CARTIER CENTRAL, BL.PR, SC.A, ET.4, AP.22",
    city: "Pitești",
    county: "Argeș",
    iban: "RO95BRDE030SV36635830300",
    bank: "BRD CEAIR",
    swift: "",
    email: "negreanuovidiu@gmail.com",
    phone: "0723814024",
    description:
      "Serie dedicată noului sistem de facturare (OPT) pentru funcționare în paralel cu Oblio, separată pe CUI RO47605610.",
    defaultAllowedRoles: ["admin", "frontdesk", "seller"],
  },
};

export interface InvoiceLineItemRecord {
  productId?: string | null;
  code?: string | null;
  name: string;
  unit: string;
  quantity: number;
  unitPriceWithoutVat: number;
  vatRate: number;
  vatAmount: number;
  totalWithoutVat: number;
  totalWithVat: number;
}

export interface InvoiceDocument {
  id: string;
  companyKey: InvoiceCompanyKey;
  companyCui: string;
  companyCuiNormalized: string;
  series: InvoiceSeriesCode;
  sourceModule?: InvoiceSourceModule;
  number: number;
  formattedNumber: string;
  idempotencyKeyHash: string;
  status: "draft" | "issued" | "storno" | "cancelled";
  issueDate: string;
  dueDate?: string | null;
  currency: "RON" | "EUR";
  supplier: {
    name: string;
    cui: string;
    cuiNormalized: string;
    regCom?: string;
    address: string;
    city?: string;
    county?: string;
    iban?: string;
    bank?: string;
    swift?: string;
    vatPayer?: boolean;
  };
  customer: {
    name: string;
    type: "PF" | "PJ";
    cuiOrCnp?: string;
    regCom?: string;
    address?: string;
    email?: string;
    phone?: string;
  };
  items: InvoiceLineItemRecord[];
  subtotalWithoutVat: number;
  totalVat: number;
  totalWithVat: number;
  sourceRecordId?: string | null;
  sourceRecordType?: "medical_record" | "glasses_order" | "manual" | null;
  anafStatus: "not_sent" | "queued" | "sent" | "accepted" | "rejected" | "error";
  createdAt: string;
  createdBy: string;
  updatedAt: string;
}

export interface InvoiceCounterDocument {
  counterKey: string; // `${companyCuiNormalized}_${series}`
  companyKey: InvoiceCompanyKey;
  companyCui: string;
  companyCuiNormalized: string;
  supplierName: string;
  series: InvoiceSeriesCode;
  isConfigured: boolean;
  initialNumber: number | null;
  lastIssuedNumber: number | null;
  nextNumber: number | null;
  activationDate: string | null; // YYYY-MM-DD
  paddingLength: number;
  configuredAt: string | null;
  configuredBy: string | null;
  updatedAt: string;
}

export interface InvoiceIdempotencyRecord {
  idempotencyKeyHash: string;
  counterKey: string;
  companyCuiNormalized: string;
  series: InvoiceSeriesCode;
  allocatedNumber: number;
  formattedNumber: string;
  invoiceId: string | null;
  createdAt: string;
  createdBy: string;
}

export interface InvoiceProductDocument {
  id: string;
  companyCuiNormalized?: string | null;
  seriesScope: InvoiceSeriesCode | "ALL";
  code: string;
  name: string;
  category: string;
  unit: string;
  defaultUnitPrice: number;
  vatRate: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface InvoiceClinicFiscalConfigDocument {
  id: string; // `company_${companyCuiNormalized}`
  companyKey: InvoiceCompanyKey;
  companyName: string;
  cui: string;
  cuiNormalized: string;
  regCom: string;
  series: InvoiceSeriesCode;
  initialNumber: number | null;
  seriesActivationDate: string | null; // YYYY-MM-DD
  paddingLength: number;
  vatPayer: boolean;
  defaultVatRate: number;
  vatExemptionNote?: string;
  address: string;
  county: string;
  city: string;
  iban: string;
  bank: string;
  swift?: string;
  email?: string;
  phone?: string;
  anafConfig: {
    enabled: boolean;
    environment: "test" | "production";
    submissionMode: "manual" | "auto_after_issue";
    cuiForAnaf: string;
    realTransmissionEnabled: boolean; // Kept false until ANAF OAuth credentials are active
  };
  allowedRoles: string[];
  realIssuingEnabled: boolean; // Kept false until admin explicitly activates live invoicing
  updatedAt: string;
  updatedBy: string;
}

export interface AnafSubmissionDocument {
  id: string;
  invoiceId: string;
  queueId?: string | null;
  isTestInvoice: boolean;
  companyKey?: InvoiceCompanyKey | null;
  companyName?: string | null;
  companyCuiNormalized: string;
  series: InvoiceSeriesCode;
  formattedNumber: string;
  environment: "test" | "production";
  status:
    | "queued"
    | "uploaded"
    | "processing"
    | "uncertain_after_upload"
    | "ok"
    | "nok"
    | "error";
  uploadIndex?: string | null;
  downloadId?: string | null;
  executionStatus?: string | null;
  xmlSha256?: string | null;
  lastAnafRawResponse?: string | null;
  lastCheckedAt?: string | null;
  anafArchiveAvailable?: boolean;
  anafArchivePath?: string | null;
  anafArchiveBucket?: string | null;
  anafArchiveSizeBytes?: number | null;
  anafArchiveSha256?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  submittedAt: string;
  submittedBy: string;
  updatedAt: string;
}

export interface AnafTransmissionQueueDocument {
  id: string;
  idempotencyKey: string;
  invoiceId: string;
  submissionId: string;
  isTestInvoice: boolean;
  companyKey?: InvoiceCompanyKey | null;
  companyCuiNormalized: string;
  series: InvoiceSeriesCode;
  formattedNumber: string;
  environment: "test" | "production";
  status:
    | "queued"
    | "in_flight"
    | "uploaded"
    | "processing"
    | "uncertain_after_upload"
    | "ok"
    | "nok"
    | "failed";
  inFlight: boolean;
  lockToken: string | null;
  lockedAt: string | null;
  lockedUntil: string | null;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: string | null;
  xmlSha256: string;
  xmlContent?: string | null;
  uploadIndex: string | null;
  downloadId: string | null;
  reconciliationRequired: boolean;
  lastReconciledAt: string | null;
  lastReconciliationNote: string | null;
  lastHttpStatus: number | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
}

export interface InvoiceAuditLogDocument {
  id: string;
  action:
    | "SERIES_CONFIGURED"
    | "NUMBER_ALLOCATED"
    | "NUMBER_ALLOCATION_BLOCKED"
    | "DUPLICATE_REQUEST_PREVENTED"
    | "INVOICE_CREATED"
    | "INVOICE_DRAFT_SAVED"
    | "INVOICE_DRAFT_DELETED"
    | "INVOICE_PAYMENT_STATUS_UPDATED"
    | "SIMULATION_INVOICE_CREATED"
    | "SIMULATION_VALIDATION_UPDATED"
    | "ARCHIVE_DOWNLOADED"
    | "ARCHIVE_RETRY_SUCCEEDED"
    | "PRODUCT_UPDATED"
    | "PRODUCT_DELETED"
    | "FISCAL_CONFIG_UPDATED"
    | "ANAF_SUBMISSION_ATTEMPTED"
    | "HEALTH_WRITE_TEST"
    | "ANAF_OAUTH_INITIATED"
    | "ANAF_OAUTH_ORIGIN_BLOCKED"
    | "ANAF_OAUTH_CONNECTED"
    | "ANAF_OAUTH_CALLBACK_FAILED"
    | "ANAF_OAUTH_REFRESHED"
    | "ANAF_OAUTH_REFRESH_FAILED"
    | "ANAF_OAUTH_REVOKED"
    | "ANAF_OAUTH_TESTED"
    | "ANAF_ENVIRONMENT_CHANGED"
    | "ANAF_CUI_ACCESS_VERIFIED"
    | "ANAF_TEST_UPLOAD_EXECUTED"
    | "ANAF_STATUS_CHECKED"
    | "ANAF_MESSAGES_LISTED"
    | "ANAF_ARCHIVE_DOWNLOADED"
    | "ANAF_QUEUE_RECONCILED"
    | "ANAF_QUEUE_EXPIRED_LOCK_MARKED_UNCERTAIN"
    | "ANAF_QUEUE_RETRIED";
  companyCuiNormalized?: string | null;
  series?: InvoiceSeriesCode | null;
  entityCollection: InvoiceCollectionName;
  entityId?: string | null;
  actorEmail: string;
  outcome: "success" | "blocked" | "error";
  details?: Record<string, string | number | boolean | null>;
  createdAt: string;
}

export function normalizeCompanyCui(rawCui: unknown): string {
  if (typeof rawCui !== "string") return "";
  return rawCui.trim().replace(/^RO/i, "").replace(/\D/g, "");
}

export function isValidNormalizedCui(cuiNormalized: string): boolean {
  return /^\d{2,15}$/.test(cuiNormalized);
}

export function normalizeInvoiceSeries(rawSeries: unknown): string {
  if (typeof rawSeries !== "string") return "";
  return rawSeries.trim().toUpperCase();
}

export function isValidInvoiceSeries(value: unknown): value is InvoiceSeriesCode {
  if (typeof value !== "string") return false;
  const cleaned = value.trim().toUpperCase();
  return /^[A-Z0-9]{2,12}$/.test(cleaned);
}

export function isValidIsoDateOnly(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
  const parsed = Date.parse(`${trimmed}T00:00:00Z`);
  return Number.isFinite(parsed);
}

export function buildCompanyConfigDocId(cuiNormalized: string): string {
  return `company_${cuiNormalized}`;
}

export function buildInvoiceCounterDocId(cuiNormalized: string, series: string): string {
  return `${cuiNormalized}_${normalizeInvoiceSeries(series)}`;
}

export function resolveCompanyDefaultsByCui(cui: string): InvoiceCompanyDefaults | null {
  const norm = normalizeCompanyCui(cui);
  if (!norm) return null;
  const entries = Object.values(INVOICE_COMPANIES_DEFAULTS);
  return entries.find((c) => c.cuiNormalized === norm) || null;
}

export function formatSeriesInvoiceNumber(
  series: InvoiceSeriesCode,
  sequenceNumber: number,
  paddingLength = 4,
): string {
  const safeSeries = normalizeInvoiceSeries(series);
  const safePadding =
    Number.isInteger(paddingLength) && paddingLength >= 1 && paddingLength <= 10
      ? paddingLength
      : 4;
  return `${safeSeries}${String(sequenceNumber).padStart(safePadding, "0")}`;
}

export function hashInvoiceIdempotencyKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey.trim(), "utf8").digest("hex");
}

export function getInvoiceCollectionRefs(dbInstance: any) {
  return {
    invoices: dbInstance.collection(INVOICE_COLLECTIONS.invoices),
    invoiceDrafts: dbInstance.collection(INVOICE_COLLECTIONS.invoiceDrafts),
    testInvoices: dbInstance.collection(INVOICE_COLLECTIONS.testInvoices),
    invoiceCounters: dbInstance.collection(INVOICE_COLLECTIONS.invoiceCounters),
    invoiceProducts: dbInstance.collection(INVOICE_COLLECTIONS.invoiceProducts),
    clinicConfig: dbInstance.collection(INVOICE_COLLECTIONS.clinicConfig),
    anafSubmissions: dbInstance.collection(INVOICE_COLLECTIONS.anafSubmissions),
    invoiceAuditLogs: dbInstance.collection(INVOICE_COLLECTIONS.invoiceAuditLogs),
    systemHealthChecks: dbInstance.collection(INVOICE_COLLECTIONS.systemHealthChecks),
    anafOAuthStates: dbInstance.collection(INVOICE_COLLECTIONS.anafOAuthStates),
    anafOAuthTokens: dbInstance.collection(INVOICE_COLLECTIONS.anafOAuthTokens),
    anafTransmissionQueue: dbInstance.collection(INVOICE_COLLECTIONS.anafTransmissionQueue),
  };
}

export function sanitizeAllowedCompanyRoles(
  rawRoles: unknown,
  fallbackRoles: string[],
): string[] {
  const validSet = new Set<string>(ALLOWED_INVOICE_ROLES);
  const result = new Set<string>(["admin"]);
  if (Array.isArray(rawRoles)) {
    for (const r of rawRoles) {
      if (typeof r === "string" && validSet.has(r.trim())) {
        result.add(r.trim());
      }
    }
  } else {
    for (const r of fallbackRoles) {
      if (validSet.has(r)) {
        result.add(r);
      }
    }
  }
  return Array.from(result);
}

export function checkUserCompanyPermission(
  role: string | undefined,
  allowedRoles?: string[],
): boolean {
  if (!role) return false;
  if (role === "admin") return true;
  if (!Array.isArray(allowedRoles) || allowedRoles.length === 0) return false;
  return allowedRoles.includes(role);
}

export async function writeInvoiceAuditLog(
  dbInstance: any,
  entry: Omit<InvoiceAuditLogDocument, "id" | "createdAt">,
): Promise<void> {
  const refs = getInvoiceCollectionRefs(dbInstance);
  const docRef = refs.invoiceAuditLogs.doc();
  const payload: InvoiceAuditLogDocument = {
    id: docRef.id,
    ...entry,
    createdAt: new Date().toISOString(),
  };
  await docRef.set(payload);
}

export interface ConfigureSeriesStartResult {
  ok: boolean;
  companyCuiNormalized?: string;
  series?: InvoiceSeriesCode;
  counter?: InvoiceCounterDocument;
  code?:
    | InvoiceFirebaseErrorCode
    | "INVALID_CUI"
    | "INVALID_SERIES"
    | "INVALID_INITIAL_NUMBER"
    | "INVALID_ACTIVATION_DATE"
    | "SERIES_ALREADY_USED"
    | "TRANSACTION_FAILED";
  message?: string;
}

/**
 * Configures the initial starting number and activation date for a company's
 * invoice series, keyed strictly by (companyCuiNormalized + series) — never by
 * UI module. Never auto-assigns 1 and blocks reconfiguration once any invoice
 * has already been issued on that (CUI, series) counter.
 */
export async function configureInvoiceSeriesStartNumber(params: {
  companyKey: InvoiceCompanyKey;
  companyCui: string;
  supplierName: string;
  series: InvoiceSeriesCode;
  initialNumber: number;
  activationDate?: string | null;
  configuredBy: string;
  paddingLength?: number;
}): Promise<ConfigureSeriesStartResult> {
  const cuiNormalized = normalizeCompanyCui(params.companyCui);
  if (!isValidNormalizedCui(cuiNormalized)) {
    return {
      ok: false,
      code: "INVALID_CUI",
      message: "CUI-ul societății emitente nu este valid.",
    };
  }

  const normalizedSeries = normalizeInvoiceSeries(params.series);
  if (!isValidInvoiceSeries(normalizedSeries)) {
    return {
      ok: false,
      code: "INVALID_SERIES",
      message:
        "Seria de facturare trebuie să conțină între 2 și 12 caractere alfanumerice (ex: OFT, OPT).",
    };
  }

  if (
    typeof params.initialNumber !== "number" ||
    !Number.isInteger(params.initialNumber) ||
    params.initialNumber < 1 ||
    params.initialNumber > 999_999_999
  ) {
    return {
      ok: false,
      code: "INVALID_INITIAL_NUMBER",
      message: "Numărul inițial trebuie să fie un număr întreg pozitiv (>= 1).",
    };
  }

  const cleanActivationDate =
    typeof params.activationDate === "string" && params.activationDate.trim()
      ? params.activationDate.trim()
      : null;
  if (cleanActivationDate && !isValidIsoDateOnly(cleanActivationDate)) {
    return {
      ok: false,
      code: "INVALID_ACTIVATION_DATE",
      message: "Data activării seriei trebuie să fie în formatul AAAA-LL-ZZ.",
    };
  }

  const initResult = await getInvoiceFirebase();
  if (!initResult.ok || !initResult.invoiceDb || initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID) {
    return {
      ok: false,
      code: initResult.code || "INIT_FAILED",
      message:
        initResult.message ||
        "Conexiunea la baza de date optical-facturare nu este disponibilă.",
    };
  }

  const dbInstance = initResult.invoiceDb;
  const refs = getInvoiceCollectionRefs(dbInstance);
  const counterKey = buildInvoiceCounterDocId(cuiNormalized, normalizedSeries);
  const counterRef = refs.invoiceCounters.doc(counterKey);
  const auditRef = refs.invoiceAuditLogs.doc();
  const paddingLength =
    typeof params.paddingLength === "number" &&
    Number.isInteger(params.paddingLength) &&
    params.paddingLength >= 1 &&
    params.paddingLength <= 10
      ? params.paddingLength
      : 4;

  try {
    const txResult = await dbInstance.runTransaction(async (tx: any) => {
      const counterSnap = await tx.get(counterRef);
      if (counterSnap.exists) {
        const existing = counterSnap.data() as Partial<InvoiceCounterDocument>;
        if (typeof existing.lastIssuedNumber === "number") {
          return {
            ok: false,
            code: "SERIES_ALREADY_USED" as const,
            message: `Seria ${normalizedSeries} (CUI ${cuiNormalized}) are deja facturi emise și nu mai poate fi reinițializată.`,
          };
        }
      }

      const nowIso = new Date().toISOString();
      const updatedCounter: InvoiceCounterDocument = {
        counterKey,
        companyKey: params.companyKey,
        companyCui: params.companyCui.trim().toUpperCase(),
        companyCuiNormalized: cuiNormalized,
        supplierName: params.supplierName.trim(),
        series: normalizedSeries,
        isConfigured: true,
        initialNumber: params.initialNumber,
        lastIssuedNumber: null,
        nextNumber: params.initialNumber,
        activationDate: cleanActivationDate,
        paddingLength,
        configuredAt: nowIso,
        configuredBy: params.configuredBy,
        updatedAt: nowIso,
      };

      tx.set(counterRef, updatedCounter, { merge: false });
      tx.set(auditRef, {
        id: auditRef.id,
        action: "SERIES_CONFIGURED",
        companyCuiNormalized: cuiNormalized,
        series: normalizedSeries,
        entityCollection: INVOICE_COLLECTIONS.invoiceCounters,
        entityId: counterKey,
        actorEmail: params.configuredBy,
        outcome: "success",
        details: {
          companyCuiNormalized: cuiNormalized,
          series: normalizedSeries,
          initialNumber: params.initialNumber,
          activationDate: cleanActivationDate,
          paddingLength,
        },
        createdAt: nowIso,
      } satisfies InvoiceAuditLogDocument);

      return {
        ok: true,
        companyCuiNormalized: cuiNormalized,
        series: normalizedSeries,
        counter: updatedCounter,
      };
    });

    return txResult;
  } catch {
    console.error("[InvoiceFirebase] Tranzacția de configurare a seriei a eșuat.");
    return {
      ok: false,
      code: "TRANSACTION_FAILED",
      message: "Configurarea numărului inițial a eșuat din cauza unei erori Firestore.",
    };
  }
}

export interface AtomicNumberAllocationResult {
  ok: boolean;
  duplicate?: boolean;
  companyCuiNormalized?: string;
  series?: InvoiceSeriesCode;
  number?: number;
  formattedNumber?: string;
  invoiceId?: string | null;
  idempotencyKeyHash?: string;
  code?:
    | InvoiceFirebaseErrorCode
    | "INVALID_CUI"
    | "INVALID_SERIES"
    | "COMPANY_NOT_CONFIGURED"
    | "MISSING_IDEMPOTENCY_KEY"
    | "NUMBERING_NOT_CONFIGURED"
    | "SERIES_NOT_YET_ACTIVE"
    | "REAL_ISSUING_DISABLED"
    | "TRANSACTION_FAILED";
  message?: string;
}

/**
 * Atomic invoice number allocator backed by a Firestore transaction on invoiceDb.
 * Keyed strictly by issuer CUI (`companyCuiNormalized`) + company series (`OFT` / `OPT`),
 * independent of whether the invoice originates from Consultații or Comenzi Ochelari.
 * Guarantees:
 *  1) Concurrent requests for the same (CUI, series) can never receive the same number.
 *  2) Duplicate API calls sharing the same idempotencyKey return the original number.
 *  3) Never auto-assigns number 1 — blocks until admin configures starting number.
 *  4) Respects `seriesActivationDate` and `realIssuingEnabled` gate.
 */
export async function allocateNextInvoiceNumberAtomic(params: {
  companyCui: string;
  series?: InvoiceSeriesCode;
  idempotencyKey: string;
  actorEmail: string;
  sourceModule?: InvoiceSourceModule;
  issueDate?: string;
  invoiceId?: string;
}): Promise<AtomicNumberAllocationResult> {
  const cuiNormalized = normalizeCompanyCui(params.companyCui);
  if (!isValidNormalizedCui(cuiNormalized)) {
    return {
      ok: false,
      code: "INVALID_CUI",
      message: "CUI-ul societății emitente nu este valid.",
    };
  }

  const trimmedKey =
    typeof params.idempotencyKey === "string" ? params.idempotencyKey.trim() : "";
  if (trimmedKey.length < 8 || trimmedKey.length > 256) {
    return {
      ok: false,
      code: "MISSING_IDEMPOTENCY_KEY",
      message:
        "Cheia de idempotență este obligatorie (între 8 și 256 caractere) pentru prevenirea emiterii duplicate.",
    };
  }

  const initResult = await getInvoiceFirebase();
  if (!initResult.ok || !initResult.invoiceDb || initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID) {
    return {
      ok: false,
      code: initResult.code || "INIT_FAILED",
      message:
        initResult.message ||
        "Conexiunea la baza de date optical-facturare nu este disponibilă.",
    };
  }

  const dbInstance = initResult.invoiceDb;
  const refs = getInvoiceCollectionRefs(dbInstance);
  const companyDocRef = refs.clinicConfig.doc(buildCompanyConfigDocId(cuiNormalized));

  // Determine the authoritative series from the issuing company's configuration (never by module)
  let resolvedSeries = params.series ? normalizeInvoiceSeries(params.series) : "";
  try {
    const companySnap = await withFirestoreTimeout<any>(companyDocRef.get());
    const companyCfg = companySnap?.exists
      ? (companySnap.data() as Partial<InvoiceClinicFiscalConfigDocument>)
      : null;

    if (!companyCfg) {
      return {
        ok: false,
        code: "COMPANY_NOT_CONFIGURED",
        message: `Societatea cu CUI ${cuiNormalized} nu este configurată în noul sistem de facturare.`,
      };
    }

    if (companyCfg.realIssuingEnabled !== true) {
      return {
        ok: false,
        code: "REAL_ISSUING_DISABLED",
        message:
          "Emiterea facturilor reale în noul sistem este dezactivată până la activarea integrării ANAF OAuth.",
      };
    }

    const configuredSeries = normalizeInvoiceSeries(companyCfg.series || "");
    if (!isValidInvoiceSeries(configuredSeries)) {
      return {
        ok: false,
        code: "INVALID_SERIES",
        message: `Seria de facturare nu este configurată valid pentru CUI ${cuiNormalized}.`,
      };
    }

    if (resolvedSeries && resolvedSeries !== configuredSeries) {
      return {
        ok: false,
        code: "INVALID_SERIES",
        message: `Seria ${resolvedSeries} nu corespunde seriei configurate (${configuredSeries}) pentru societatea cu CUI ${cuiNormalized}.`,
      };
    }

    resolvedSeries = configuredSeries;
  } catch {
    return {
      ok: false,
      code: "TRANSACTION_FAILED",
      message: "Nu s-a putut citi configurația fiscală a societății emitente.",
    };
  }

  const counterKey = buildInvoiceCounterDocId(cuiNormalized, resolvedSeries);
  const idempotencyKeyHash = hashInvoiceIdempotencyKey(
    `${cuiNormalized}:${resolvedSeries}:${trimmedKey}`,
  );
  const counterRef = refs.invoiceCounters.doc(counterKey);
  const idemRef = counterRef.collection("idempotency_keys").doc(idempotencyKeyHash);
  const auditRef = refs.invoiceAuditLogs.doc();
  const effectiveIssueDate =
    params.issueDate && isValidIsoDateOnly(params.issueDate)
      ? params.issueDate
      : new Date().toISOString().slice(0, 10);

  try {
    const txResult = await dbInstance.runTransaction(async (tx: any) => {
      const [idemSnap, counterSnap] = await Promise.all([
        tx.get(idemRef),
        tx.get(counterRef),
      ]);

      // 1. Idempotency check: repeated API request returns previously allocated number
      if (idemSnap.exists) {
        const existingIdem = idemSnap.data() as InvoiceIdempotencyRecord;
        return {
          ok: true,
          duplicate: true,
          companyCuiNormalized: cuiNormalized,
          series: resolvedSeries,
          number: existingIdem.allocatedNumber,
          formattedNumber: existingIdem.formattedNumber,
          invoiceId: existingIdem.invoiceId ?? null,
          idempotencyKeyHash,
        };
      }

      // 2. Strict configuration gate: NEVER auto-assign 1 if unconfigured
      if (!counterSnap.exists) {
        return {
          ok: false,
          code: "NUMBERING_NOT_CONFIGURED" as const,
          message: `Numerotarea pentru seria ${resolvedSeries} (CUI ${cuiNormalized}) nu este configurată. Configurați numărul inițial înainte de emitere.`,
        };
      }

      const counterData = counterSnap.data() as Partial<InvoiceCounterDocument>;
      const hasValidInitial =
        counterData.isConfigured === true &&
        typeof counterData.initialNumber === "number" &&
        Number.isInteger(counterData.initialNumber) &&
        counterData.initialNumber >= 1;

      if (!hasValidInitial) {
        return {
          ok: false,
          code: "NUMBERING_NOT_CONFIGURED" as const,
          message: `Seria ${resolvedSeries} (CUI ${cuiNormalized}) nu are un număr inițial valid configurat de administrator.`,
        };
      }

      if (
        typeof counterData.activationDate === "string" &&
        isValidIsoDateOnly(counterData.activationDate) &&
        effectiveIssueDate < counterData.activationDate
      ) {
        return {
          ok: false,
          code: "SERIES_NOT_YET_ACTIVE" as const,
          message: `Seria ${resolvedSeries} este programată pentru activare la data ${counterData.activationDate}.`,
        };
      }

      const allocatedNumber =
        typeof counterData.lastIssuedNumber === "number" &&
        Number.isInteger(counterData.lastIssuedNumber) &&
        counterData.lastIssuedNumber >= counterData.initialNumber!
          ? counterData.lastIssuedNumber + 1
          : counterData.initialNumber!;

      const paddingLength =
        typeof counterData.paddingLength === "number" &&
        Number.isInteger(counterData.paddingLength) &&
        counterData.paddingLength >= 1
          ? counterData.paddingLength
          : 4;

      const formattedNumber = formatSeriesInvoiceNumber(
        resolvedSeries,
        allocatedNumber,
        paddingLength,
      );
      const nowIso = new Date().toISOString();
      const targetInvoiceId =
        typeof params.invoiceId === "string" && params.invoiceId.trim()
          ? params.invoiceId.trim()
          : refs.invoices.doc().id;

      tx.update(counterRef, {
        lastIssuedNumber: allocatedNumber,
        nextNumber: allocatedNumber + 1,
        updatedAt: nowIso,
      });

      const idemRecord: InvoiceIdempotencyRecord = {
        idempotencyKeyHash,
        counterKey,
        companyCuiNormalized: cuiNormalized,
        series: resolvedSeries,
        allocatedNumber,
        formattedNumber,
        invoiceId: targetInvoiceId,
        createdAt: nowIso,
        createdBy: params.actorEmail,
      };
      tx.set(idemRef, idemRecord);

      tx.set(auditRef, {
        id: auditRef.id,
        action: "NUMBER_ALLOCATED",
        companyCuiNormalized: cuiNormalized,
        series: resolvedSeries,
        entityCollection: INVOICE_COLLECTIONS.invoiceCounters,
        entityId: formattedNumber,
        actorEmail: params.actorEmail,
        outcome: "success",
        details: {
          companyCuiNormalized: cuiNormalized,
          series: resolvedSeries,
          allocatedNumber,
          sourceModule: params.sourceModule || null,
          invoiceId: targetInvoiceId,
        },
        createdAt: nowIso,
      } satisfies InvoiceAuditLogDocument);

      return {
        ok: true,
        duplicate: false,
        companyCuiNormalized: cuiNormalized,
        series: resolvedSeries,
        number: allocatedNumber,
        formattedNumber,
        invoiceId: targetInvoiceId,
        idempotencyKeyHash,
      };
    });

    return txResult;
  } catch {
    console.error("[InvoiceFirebase] Tranzacția de alocare atomică a numărului a eșuat.");
    return {
      ok: false,
      code: "TRANSACTION_FAILED",
      message: "Alocarea atomică a numărului de factură a eșuat.",
    };
  }
}

export interface FirestoreStepTestResult {
  ok: boolean;
  attempted: boolean;
  durationMs: number;
  contentVerified?: boolean;
  confirmedDeleted?: boolean;
  errorCode?: string;
  error?: string;
}

export interface InvoiceFirestoreWriteTestResult {
  ok: boolean;
  status: "ok" | "unconfigured" | "project_mismatch" | "error";
  projectId: string | null;
  expectedProjectId: string;
  projectMatched: boolean;
  collection: string;
  documentId: string | null;
  operations: {
    write: FirestoreStepTestResult;
    read: FirestoreStepTestResult;
    delete: FirestoreStepTestResult;
  };
  totalDurationMs: number;
  errorCode?: string;
  error?: string;
}

function mapInvoiceFirestoreError(err: any, operationLabel: string): { code: string; message: string } {
  const rawCode =
    typeof err?.code === "string" || typeof err?.code === "number"
      ? String(err.code)
      : "FIRESTORE_ERROR";
  if (rawCode === "5" || rawCode === "NOT_FOUND") {
    return {
      code: rawCode,
      message: `Operațiunea de ${operationLabel} a eșuat: baza de date Firestore nu a fost găsită în optical-facturare.`,
    };
  }
  if (rawCode === "7" || rawCode === "PERMISSION_DENIED") {
    return {
      code: rawCode,
      message: `Operațiunea de ${operationLabel} a fost respinsă: permisiuni insuficiente pentru Service Account.`,
    };
  }
  if (rawCode === "16" || rawCode === "UNAUTHENTICATED") {
    return {
      code: rawCode,
      message: `Operațiunea de ${operationLabel} a eșuat: autentificarea Service Account a fost respinsă.`,
    };
  }
  if (rawCode === "4" || rawCode === "DEADLINE_EXCEEDED") {
    return {
      code: rawCode,
      message: `Operațiunea de ${operationLabel} a expirat (timeout).`,
    };
  }
  return {
    code: rawCode,
    message: `Operațiunea de ${operationLabel} în Firestore optical-facturare a eșuat.`,
  };
}

async function withFirestoreTimeout<T>(promise: Promise<T>, timeoutMs = 10_000): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        const timeoutErr = new Error("FIRESTORE_TIMEOUT");
        (timeoutErr as any).code = "DEADLINE_EXCEEDED";
        reject(timeoutErr);
      }, timeoutMs);
    });
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

export async function runInvoiceFirestoreWriteTest(): Promise<InvoiceFirestoreWriteTestResult> {
  const overallStart = Date.now();
  const emptyOps = (): InvoiceFirestoreWriteTestResult["operations"] => ({
    write: { ok: false, attempted: false, durationMs: 0 },
    read: { ok: false, attempted: false, durationMs: 0, contentVerified: false },
    delete: { ok: false, attempted: false, durationMs: 0, confirmedDeleted: false },
  });

  const initResult = await getInvoiceFirebase();
  if (!initResult.ok || !initResult.invoiceApp || !initResult.invoiceDb || !initResult.projectId) {
    const status =
      initResult.code === "MISSING_ENV"
        ? "unconfigured"
        : initResult.code === "PROJECT_MISMATCH"
          ? "project_mismatch"
          : "error";
    return {
      ok: false,
      status,
      projectId: null,
      expectedProjectId: EXPECTED_INVOICE_PROJECT_ID,
      projectMatched: false,
      collection: INVOICE_COLLECTIONS.systemHealthChecks,
      documentId: null,
      operations: emptyOps(),
      totalDurationMs: Date.now() - overallStart,
      errorCode: initResult.code || "INIT_FAILED",
      error:
        initResult.message ||
        "Conexiunea Firebase Admin pentru modulul de facturare nu este disponibilă.",
    };
  }

  const { invoiceApp: appInstance, invoiceDb: dbInstance, projectId } = initResult;
  const projectMatched =
    projectId === EXPECTED_INVOICE_PROJECT_ID &&
    appInstance.options?.projectId === EXPECTED_INVOICE_PROJECT_ID;

  if (!projectMatched) {
    return {
      ok: false,
      status: "project_mismatch",
      projectId: null,
      expectedProjectId: EXPECTED_INVOICE_PROJECT_ID,
      projectMatched: false,
      collection: INVOICE_COLLECTIONS.systemHealthChecks,
      documentId: null,
      operations: emptyOps(),
      totalDurationMs: Date.now() - overallStart,
      errorCode: "PROJECT_MISMATCH",
      error: `Proiectul conectat nu corespunde proiectului așteptat (${EXPECTED_INVOICE_PROJECT_ID}).`,
    };
  }

  const refs = getInvoiceCollectionRefs(dbInstance);
  const documentId = `write_test_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
  const nonce = crypto.randomBytes(8).toString("hex");
  const createdAt = new Date().toISOString();
  const docRef = refs.systemHealthChecks.doc(documentId);

  const operations = emptyOps();

  // Step 1: Write temporary document
  const writeStart = Date.now();
  operations.write.attempted = true;
  try {
    await withFirestoreTimeout(
      docRef.set({
        checkType: "firestore_write_verify",
        projectId: EXPECTED_INVOICE_PROJECT_ID,
        nonce,
        createdAt,
      }),
    );
    operations.write.ok = true;
    operations.write.durationMs = Date.now() - writeStart;
  } catch (err: any) {
    const mapped = mapInvoiceFirestoreError(err, "scriere");
    console.error(`[InvoiceFirebase] Test scriere eșuat (cod: ${mapped.code}).`);
    operations.write.ok = false;
    operations.write.durationMs = Date.now() - writeStart;
    operations.write.errorCode = mapped.code;
    operations.write.error = mapped.message;

    return {
      ok: false,
      status: "error",
      projectId,
      expectedProjectId: EXPECTED_INVOICE_PROJECT_ID,
      projectMatched: true,
      collection: INVOICE_COLLECTIONS.systemHealthChecks,
      documentId,
      operations,
      totalDurationMs: Date.now() - overallStart,
      errorCode: mapped.code,
      error: mapped.message,
    };
  }

  // Step 2: Read back & verify content
  const readStart = Date.now();
  operations.read.attempted = true;
  try {
    const snap = await withFirestoreTimeout<any>(docRef.get());
    const data = snap?.exists ? snap.data() : null;
    const contentVerified = Boolean(
      snap?.exists &&
        data &&
        data.checkType === "firestore_write_verify" &&
        data.projectId === EXPECTED_INVOICE_PROJECT_ID &&
        data.nonce === nonce &&
        data.createdAt === createdAt,
    );

    operations.read.durationMs = Date.now() - readStart;
    operations.read.contentVerified = contentVerified;
    operations.read.ok = contentVerified;
    if (!contentVerified) {
      operations.read.errorCode = "CONTENT_MISMATCH";
      operations.read.error = snap?.exists
        ? "Documentul citit nu corespunde conținutului scris."
        : "Documentul temporar nu a fost găsit la citire.";
    }
  } catch (err: any) {
    const mapped = mapInvoiceFirestoreError(err, "citire");
    console.error(`[InvoiceFirebase] Test citire eșuat (cod: ${mapped.code}).`);
    operations.read.ok = false;
    operations.read.contentVerified = false;
    operations.read.durationMs = Date.now() - readStart;
    operations.read.errorCode = mapped.code;
    operations.read.error = mapped.message;
  }

  // Step 3: Always delete temporary document and confirm removal
  const deleteStart = Date.now();
  operations.delete.attempted = true;
  try {
    await withFirestoreTimeout(docRef.delete());
    const verifySnap = await withFirestoreTimeout<any>(docRef.get());
    const confirmedDeleted = !verifySnap?.exists;
    operations.delete.durationMs = Date.now() - deleteStart;
    operations.delete.confirmedDeleted = confirmedDeleted;
    operations.delete.ok = confirmedDeleted;
    if (!confirmedDeleted) {
      operations.delete.errorCode = "DELETE_NOT_CONFIRMED";
      operations.delete.error = "Documentul temporar există încă după comanda de ștergere.";
    }
  } catch (err: any) {
    const mapped = mapInvoiceFirestoreError(err, "ștergere");
    console.error(`[InvoiceFirebase] Test ștergere eșuat (cod: ${mapped.code}).`);
    operations.delete.ok = false;
    operations.delete.confirmedDeleted = false;
    operations.delete.durationMs = Date.now() - deleteStart;
    operations.delete.errorCode = mapped.code;
    operations.delete.error = mapped.message;
  }

  const allOk = operations.write.ok && operations.read.ok && operations.delete.ok;
  const firstError =
    operations.write.error || operations.read.error || operations.delete.error;
  const firstErrorCode =
    operations.write.errorCode || operations.read.errorCode || operations.delete.errorCode;

  return {
    ok: allOk,
    status: allOk ? "ok" : "error",
    projectId,
    expectedProjectId: EXPECTED_INVOICE_PROJECT_ID,
    projectMatched: true,
    collection: INVOICE_COLLECTIONS.systemHealthChecks,
    documentId,
    operations,
    totalDurationMs: Date.now() - overallStart,
    errorCode: allOk ? undefined : firstErrorCode,
    error: allOk ? undefined : firstError || "Una sau mai multe operațiuni de test au eșuat.",
  };
}

app.post(
  "/api/invoice/write-test",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(15, 60_000),
  async (_req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const result = await runInvoiceFirestoreWriteTest();
    const httpStatus = result.ok
      ? 200
      : result.status === "unconfigured"
        ? 503
        : 500;

    return res.status(httpStatus).json({
      success: result.ok,
      ...result,
      timestamp: new Date().toISOString(),
    });
  },
);

function sanitizeShortText(val: unknown, maxLen: number): string {
  if (typeof val !== "string") return "";
  return val.trim().slice(0, maxLen);
}

function buildCompanyConfigView(
  defaults: InvoiceCompanyDefaults,
  savedCfg: Partial<InvoiceClinicFiscalConfigDocument> | null,
  counterDoc: Partial<InvoiceCounterDocument> | null,
) {
  const cui = savedCfg?.cui ? String(savedCfg.cui).trim() : defaults.cui;
  const cuiNormalized = normalizeCompanyCui(cui) || defaults.cuiNormalized;
  const series = savedCfg?.series
    ? normalizeInvoiceSeries(savedCfg.series)
    : defaults.defaultSeries;
  const hasIssuedInvoices =
    typeof counterDoc?.lastIssuedNumber === "number" &&
    Number.isInteger(counterDoc.lastIssuedNumber);
  const initialNumber =
    typeof counterDoc?.initialNumber === "number" &&
    Number.isInteger(counterDoc.initialNumber)
      ? counterDoc.initialNumber
      : typeof savedCfg?.initialNumber === "number" &&
          Number.isInteger(savedCfg.initialNumber)
        ? savedCfg.initialNumber
        : null;
  const paddingLength =
    typeof counterDoc?.paddingLength === "number" &&
    Number.isInteger(counterDoc.paddingLength)
      ? counterDoc.paddingLength
      : typeof savedCfg?.paddingLength === "number" &&
          Number.isInteger(savedCfg.paddingLength)
        ? savedCfg.paddingLength
        : defaults.defaultPaddingLength;
  const seriesActivationDate =
    typeof counterDoc?.activationDate === "string" && counterDoc.activationDate
      ? counterDoc.activationDate
      : typeof savedCfg?.seriesActivationDate === "string" &&
          savedCfg.seriesActivationDate
        ? savedCfg.seriesActivationDate
        : null;

  return {
    id: savedCfg?.id || buildCompanyConfigDocId(cuiNormalized),
    companyKey: defaults.companyKey,
    shortName: defaults.shortName,
    description: defaults.description,
    isPersisted: Boolean(savedCfg),
    companyName: savedCfg?.companyName || defaults.companyName,
    cui,
    cuiNormalized,
    regCom: savedCfg?.regCom ?? defaults.regCom,
    series,
    defaultSeries: defaults.defaultSeries,
    initialNumber,
    seriesActivationDate,
    paddingLength,
    vatPayer:
      typeof savedCfg?.vatPayer === "boolean" ? savedCfg.vatPayer : defaults.vatPayer,
    defaultVatRate:
      typeof savedCfg?.defaultVatRate === "number" &&
      Number.isFinite(savedCfg.defaultVatRate)
        ? savedCfg.defaultVatRate
        : defaults.defaultVatRate,
    vatExemptionNote: savedCfg?.vatExemptionNote ?? defaults.vatExemptionNote,
    address: savedCfg?.address ?? defaults.address,
    city: savedCfg?.city ?? defaults.city,
    county: savedCfg?.county ?? defaults.county,
    iban: savedCfg?.iban ?? defaults.iban,
    bank: savedCfg?.bank ?? defaults.bank,
    swift: savedCfg?.swift ?? defaults.swift,
    email: savedCfg?.email ?? defaults.email,
    phone: savedCfg?.phone ?? defaults.phone,
    anafConfig: {
      enabled: Boolean(savedCfg?.anafConfig?.enabled),
      environment:
        savedCfg?.anafConfig?.environment === "production" ? "production" : "test",
      submissionMode:
        savedCfg?.anafConfig?.submissionMode === "auto_after_issue"
          ? "auto_after_issue"
          : "manual",
      cuiForAnaf: savedCfg?.anafConfig?.cuiForAnaf || cuiNormalized,
      realTransmissionEnabled: false,
    },
    allowedRoles: sanitizeAllowedCompanyRoles(
      savedCfg?.allowedRoles,
      defaults.defaultAllowedRoles,
    ),
    realIssuingEnabled: false,
    counter: {
      counterKey: buildInvoiceCounterDocId(cuiNormalized, series),
      isConfigured: Boolean(counterDoc?.isConfigured && initialNumber !== null),
      initialNumber,
      lastIssuedNumber: hasIssuedInvoices ? (counterDoc!.lastIssuedNumber as number) : null,
      nextNumber:
        typeof counterDoc?.nextNumber === "number"
          ? counterDoc.nextNumber
          : initialNumber,
      activationDate: seriesActivationDate,
      canEditSeriesAndStartNumber: !hasIssuedInvoices,
      configuredAt: counterDoc?.configuredAt || null,
      configuredBy: counterDoc?.configuredBy || null,
    },
    updatedAt: savedCfg?.updatedAt || null,
    updatedBy: savedCfg?.updatedBy || null,
  };
}

app.get(
  "/api/invoice/companies-config",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(30, 60_000),
  async (_req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const checkedAt = new Date().toISOString();

    const defaultCompanies = (["optinoe", "opticenter"] as InvoiceCompanyKey[]).map((key) =>
      buildCompanyConfigView(INVOICE_COMPANIES_DEFAULTS[key], null, null),
    );

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(200).json({
        success: false,
        dbAvailable: false,
        projectId: null,
        expectedProjectId: EXPECTED_INVOICE_PROJECT_ID,
        companies: defaultCompanies,
        error:
          initResult.message ||
          "Baza de date optical-facturare nu este disponibilă momentan.",
        timestamp: checkedAt,
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const [configSnap, countersSnap] = await Promise.all([
        withFirestoreTimeout<any>(refs.clinicConfig.limit(50).get()),
        withFirestoreTimeout<any>(refs.invoiceCounters.limit(100).get()),
      ]);

      const configsByKey = new Map<string, Partial<InvoiceClinicFiscalConfigDocument>>();
      const configsByCui = new Map<string, Partial<InvoiceClinicFiscalConfigDocument>>();
      (configSnap?.docs || []).forEach((docSnap: any) => {
        const d = docSnap.data() as Partial<InvoiceClinicFiscalConfigDocument>;
        const entry = { ...d, id: docSnap.id };
        if (d.companyKey) {
          configsByKey.set(String(d.companyKey), entry);
        }
        const normCui = normalizeCompanyCui(d.cuiNormalized || d.cui || "");
        if (normCui) {
          configsByCui.set(normCui, entry);
        }
      });

      const countersByKey = new Map<string, Partial<InvoiceCounterDocument>>();
      (countersSnap?.docs || []).forEach((docSnap: any) => {
        const d = docSnap.data() as Partial<InvoiceCounterDocument>;
        countersByKey.set(docSnap.id, d);
      });

      const companies = (["optinoe", "opticenter"] as InvoiceCompanyKey[]).map((key) => {
        const def = INVOICE_COMPANIES_DEFAULTS[key];
        const savedCfg =
          configsByKey.get(key) || configsByCui.get(def.cuiNormalized) || null;
        const resolvedCuiNorm =
          normalizeCompanyCui(savedCfg?.cui || "") || def.cuiNormalized;
        const resolvedSeries = savedCfg?.series
          ? normalizeInvoiceSeries(savedCfg.series)
          : def.defaultSeries;
        const counterKey = buildInvoiceCounterDocId(resolvedCuiNorm, resolvedSeries);
        const counterDoc = countersByKey.get(counterKey) || null;
        return buildCompanyConfigView(def, savedCfg, counterDoc);
      });

      return res.status(200).json({
        success: true,
        dbAvailable: true,
        projectId: EXPECTED_INVOICE_PROJECT_ID,
        expectedProjectId: EXPECTED_INVOICE_PROJECT_ID,
        companies,
        timestamp: checkedAt,
      });
    } catch {
      console.error("[InvoiceFirebase] Eroare la citirea configurației societăților.");
      return res.status(500).json({
        success: false,
        dbAvailable: false,
        projectId: EXPECTED_INVOICE_PROJECT_ID,
        expectedProjectId: EXPECTED_INVOICE_PROJECT_ID,
        companies: defaultCompanies,
        error: "Nu s-a putut citi configurația societăților din optical-facturare.",
        timestamp: checkedAt,
      });
    }
  },
);

app.post(
  "/api/invoice/companies-config",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(20, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail =
      typeof (req as any).firebaseUser?.email === "string"
        ? String((req as any).firebaseUser.email).trim()
        : "admin";

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<
      string,
      any
    >;
    const rawCompanyKey = body.companyKey;
    if (rawCompanyKey !== "optinoe" && rawCompanyKey !== "opticenter") {
      return res.status(400).json({
        success: false,
        error: "Societatea selectată nu este validă (permise: optinoe, opticenter).",
      });
    }
    const companyKey: InvoiceCompanyKey = rawCompanyKey;
    const defaults = INVOICE_COMPANIES_DEFAULTS[companyKey];

    const companyName = sanitizeShortText(body.companyName, 200);
    if (!companyName) {
      return res.status(400).json({
        success: false,
        error: "Denumirea societății este obligatorie.",
      });
    }

    const cui = sanitizeShortText(body.cui, 30).toUpperCase();
    const cuiNormalized = normalizeCompanyCui(cui);
    if (!isValidNormalizedCui(cuiNormalized)) {
      return res.status(400).json({
        success: false,
        error: "CUI / CIF invalid. Introduceți un CUI valid (ex: 39902033 sau RO47605610).",
      });
    }

    const series = normalizeInvoiceSeries(body.series);
    if (!isValidInvoiceSeries(series)) {
      return res.status(400).json({
        success: false,
        error:
          "Seria facturilor trebuie să conțină între 2 și 12 caractere alfanumerice (ex: OFT, OPT).",
      });
    }

    let initialNumber: number | null = null;
    if (
      body.initialNumber !== null &&
      body.initialNumber !== undefined &&
      String(body.initialNumber).trim() !== ""
    ) {
      const parsedNum = Number(body.initialNumber);
      if (
        !Number.isInteger(parsedNum) ||
        parsedNum < 1 ||
        parsedNum > 999_999_999
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Numărul inițial trebuie să fie un număr întreg pozitiv (>= 1) sau lăsat neconfigurat.",
        });
      }
      initialNumber = parsedNum;
    }

    const rawActivationDate = sanitizeShortText(body.seriesActivationDate, 20);
    let seriesActivationDate: string | null = null;
    if (rawActivationDate) {
      if (!isValidIsoDateOnly(rawActivationDate)) {
        return res.status(400).json({
          success: false,
          error: "Data activării seriei trebuie să fie în format valid AAAA-LL-ZZ.",
        });
      }
      seriesActivationDate = rawActivationDate;
    }

    const rawPadding =
      body.paddingLength !== undefined && body.paddingLength !== null
        ? Number(body.paddingLength)
        : defaults.defaultPaddingLength;
    const paddingLength =
      Number.isInteger(rawPadding) && rawPadding >= 1 && rawPadding <= 10
        ? rawPadding
        : defaults.defaultPaddingLength;

    const vatPayer = Boolean(body.vatPayer);
    const rawVatRate = Number(body.defaultVatRate);
    const defaultVatRate = !vatPayer
      ? 0
      : Number.isFinite(rawVatRate) && rawVatRate >= 0 && rawVatRate <= 100
        ? Math.round(rawVatRate * 100) / 100
        : defaults.defaultVatRate;

    const regCom = sanitizeShortText(body.regCom, 60);
    const address = sanitizeShortText(body.address, 300);
    const city = sanitizeShortText(body.city, 100);
    const county = sanitizeShortText(body.county, 100);
    const iban = sanitizeShortText(body.iban, 60).replace(/\s+/g, "").toUpperCase();
    const bank = sanitizeShortText(body.bank, 140);
    const swift = sanitizeShortText(body.swift, 30).toUpperCase();
    const email = sanitizeShortText(body.email, 160);
    const phone = sanitizeShortText(body.phone, 40);
    const vatExemptionNote = sanitizeShortText(body.vatExemptionNote, 400);

    if (email && !isValidEmailAddress(email)) {
      return res.status(400).json({
        success: false,
        error: "Adresa de email fiscală nu are un format valid.",
      });
    }

    const rawAnaf =
      body.anafConfig && typeof body.anafConfig === "object" ? body.anafConfig : {};
    const anafEnvironment: "test" | "production" =
      rawAnaf.environment === "production" ? "production" : "test";
    const anafSubmissionMode: "manual" | "auto_after_issue" =
      rawAnaf.submissionMode === "auto_after_issue" ? "auto_after_issue" : "manual";
    const anafCuiRaw = sanitizeShortText(rawAnaf.cuiForAnaf, 30);
    const cuiForAnaf = normalizeCompanyCui(anafCuiRaw) || cuiNormalized;

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error:
          initResult.message ||
          "Conexiunea la baza de date optical-facturare nu este disponibilă.",
      });
    }

    const dbInstance = initResult.invoiceDb;
    const refs = getInvoiceCollectionRefs(dbInstance);
    const configDocId = buildCompanyConfigDocId(cuiNormalized);
    const configDocRef = refs.clinicConfig.doc(configDocId);
    const counterKey = buildInvoiceCounterDocId(cuiNormalized, series);
    const counterRef = refs.invoiceCounters.doc(counterKey);
    const auditRef = refs.invoiceAuditLogs.doc();

    // Ensure the two companies cannot collide on the same CUI
    const otherKey: InvoiceCompanyKey =
      companyKey === "optinoe" ? "opticenter" : "optinoe";
    if (cuiNormalized === INVOICE_COMPANIES_DEFAULTS[otherKey].cuiNormalized) {
      return res.status(400).json({
        success: false,
        error:
          "CUI-ul introdus aparține celeilalte societăți. Fiecare societate trebuie să aibă propriul CUI.",
      });
    }

    try {
      const txResult = await dbInstance.runTransaction(async (tx: any) => {
        const [existingConfigSnap, existingCounterSnap] = await Promise.all([
          tx.get(configDocRef),
          tx.get(counterRef),
        ]);

        const existingCfg = existingConfigSnap?.exists
          ? (existingConfigSnap.data() as Partial<InvoiceClinicFiscalConfigDocument>)
          : null;
        let existingCounter = existingCounterSnap?.exists
          ? (existingCounterSnap.data() as Partial<InvoiceCounterDocument>)
          : null;

        // If series changed compared to previously saved config, check if old series already has issued invoices
        const prevSeries = existingCfg?.series
          ? normalizeInvoiceSeries(existingCfg.series)
          : null;
        if (prevSeries && prevSeries !== series) {
          const prevCounterRef = refs.invoiceCounters.doc(
            buildInvoiceCounterDocId(cuiNormalized, prevSeries),
          );
          const prevCounterSnap = await tx.get(prevCounterRef);
          const prevCounterData = prevCounterSnap?.exists
            ? (prevCounterSnap.data() as Partial<InvoiceCounterDocument>)
            : null;
          if (typeof prevCounterData?.lastIssuedNumber === "number") {
            return {
              ok: false as const,
              status: 409,
              error: `Seria anterioară ${prevSeries} are deja facturi emise (ultimul nr: ${prevCounterData.lastIssuedNumber}) și nu poate fi suprascrisă.`,
            };
          }
        }

        const hasIssuedOnCurrentSeries =
          typeof existingCounter?.lastIssuedNumber === "number" &&
          Number.isInteger(existingCounter.lastIssuedNumber);

        if (hasIssuedOnCurrentSeries) {
          if (
            initialNumber !== null &&
            existingCounter?.initialNumber !== initialNumber
          ) {
            return {
              ok: false as const,
              status: 409,
              error: `Seria ${series} are deja facturi emise; numărul inițial nu mai poate fi modificat.`,
            };
          }
        }

        const nowIso = new Date().toISOString();
        const savedConfig: InvoiceClinicFiscalConfigDocument = {
          id: configDocId,
          companyKey,
          companyName,
          cui,
          cuiNormalized,
          regCom,
          series,
          initialNumber: hasIssuedOnCurrentSeries
            ? (existingCounter!.initialNumber as number)
            : initialNumber,
          seriesActivationDate,
          paddingLength,
          vatPayer,
          defaultVatRate,
          vatExemptionNote,
          address,
          county,
          city,
          iban,
          bank,
          swift,
          email,
          phone,
          anafConfig: {
            enabled: Boolean(rawAnaf.enabled),
            environment: anafEnvironment,
            submissionMode: anafSubmissionMode,
            cuiForAnaf,
            // Transmission stays strictly disabled until ANAF OAuth credentials are configured
            realTransmissionEnabled: false,
          },
          allowedRoles: sanitizeAllowedCompanyRoles(
            body.allowedRoles,
            defaults.defaultAllowedRoles,
          ),
          // Live invoicing stays strictly disabled in this configuration stage
          realIssuingEnabled: false,
          updatedAt: nowIso,
          updatedBy: actorEmail,
        };

        tx.set(configDocRef, savedConfig, { merge: false });

        let updatedCounter: InvoiceCounterDocument | null = null;
        if (!hasIssuedOnCurrentSeries) {
          if (initialNumber !== null) {
            updatedCounter = {
              counterKey,
              companyKey,
              companyCui: cui,
              companyCuiNormalized: cuiNormalized,
              supplierName: companyName,
              series,
              isConfigured: true,
              initialNumber,
              lastIssuedNumber: null,
              nextNumber: initialNumber,
              activationDate: seriesActivationDate,
              paddingLength,
              configuredAt: nowIso,
              configuredBy: actorEmail,
              updatedAt: nowIso,
            };
            tx.set(counterRef, updatedCounter, { merge: false });
          } else if (existingCounter) {
            updatedCounter = {
              counterKey,
              companyKey,
              companyCui: cui,
              companyCuiNormalized: cuiNormalized,
              supplierName: companyName,
              series,
              isConfigured: false,
              initialNumber: null,
              lastIssuedNumber: null,
              nextNumber: null,
              activationDate: seriesActivationDate,
              paddingLength,
              configuredAt: null,
              configuredBy: null,
              updatedAt: nowIso,
            };
            tx.set(counterRef, updatedCounter, { merge: false });
          }
        } else if (existingCounter) {
          // Only update safe metadata without touching numbering state
          tx.update(counterRef, {
            supplierName: companyName,
            companyCui: cui,
            updatedAt: nowIso,
          });
          updatedCounter = {
            ...(existingCounter as InvoiceCounterDocument),
            supplierName: companyName,
            companyCui: cui,
            updatedAt: nowIso,
          };
        }

        tx.set(auditRef, {
          id: auditRef.id,
          action: initialNumber !== null ? "SERIES_CONFIGURED" : "FISCAL_CONFIG_UPDATED",
          companyCuiNormalized: cuiNormalized,
          series,
          entityCollection: INVOICE_COLLECTIONS.clinicConfig,
          entityId: configDocId,
          actorEmail,
          outcome: "success",
          details: {
            companyKey,
            companyCuiNormalized: cuiNormalized,
            series,
            initialNumber,
            seriesActivationDate,
            vatPayer,
            defaultVatRate,
            anafEnabled: Boolean(rawAnaf.enabled),
            anafEnvironment,
          },
          createdAt: nowIso,
        } satisfies InvoiceAuditLogDocument);

        return {
          ok: true as const,
          status: 200,
          company: buildCompanyConfigView(defaults, savedConfig, updatedCounter),
          savedAt: nowIso,
        };
      });

      if (!txResult.ok) {
        return res.status(txResult.status).json({
          success: false,
          error: txResult.error,
        });
      }

      return res.status(200).json({
        success: true,
        projectId: EXPECTED_INVOICE_PROJECT_ID,
        company: txResult.company,
        savedAt: txResult.savedAt,
      });
    } catch {
      console.error("[InvoiceFirebase] Salvarea configurației societății a eșuat.");
      return res.status(500).json({
        success: false,
        error: "Nu s-a putut salva configurația fiscală în baza de date optical-facturare.",
      });
    }
  },
);

// ==========================================
// ANAF e-Factura OAuth 2.0, Official REST API & Persistent Transmission Queue
// Official OAuth 2.0 endpoints: https://logincert.anaf.ro/anaf-oauth2/v1/*
// Official REST endpoints:
//   - TEST:       https://api.anaf.ro/test/FCTEL/rest/
//   - PRODUCTION: https://api.anaf.ro/prod/FCTEL/rest/
// Persists encrypted tokens, environment settings, persistent queue, submissions,
// archives, and audit logs exclusively in secondary Firebase (optical-facturare).
// Real invoice transmission remains strictly DISABLED until explicit activation.
// ==========================================

export const ANAF_OAUTH_AUTHORIZE_URL =
  "https://logincert.anaf.ro/anaf-oauth2/v1/authorize";
export const ANAF_OAUTH_TOKEN_URL =
  "https://logincert.anaf.ro/anaf-oauth2/v1/token";
export const ANAF_OAUTH_REVOKE_URL =
  "https://logincert.anaf.ro/anaf-oauth2/v1/revoke";
export const ANAF_PRODUCTION_CALLBACK_URL =
  "https://opicenter.vercel.app/api/anaf/callback";
export const ANAF_ALLOWED_OAUTH_ORIGIN = "https://opicenter.vercel.app";
export const ANAF_TEST_OAUTH_URL =
  "https://api.anaf.ro/TestOauth/jaxrs/hello?name=Opticenter";

export const ANAF_API_TEST_BASE_URL = "https://api.anaf.ro/test/FCTEL/rest/";
export const ANAF_API_PROD_BASE_URL = "https://api.anaf.ro/prod/FCTEL/rest/";

export type AnafEnvironment = "test" | "production";

const ANAF_STATE_COOKIE_NAME = "anaf_oauth_state_nonce";
const ANAF_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const ANAF_LEGACY_TOKEN_DOC_ID = "primary";
const ANAF_ENV_CONFIG_DOC_ID = "anaf_environment_settings";
const ANAF_TOKEN_REFRESH_LEAD_MS = 24 * 60 * 60 * 1000; // Auto-refresh 24h before expiry
const ANAF_TOKEN_REFRESH_LOCK_MS = 30 * 1000; // 30s lock against concurrent refreshes
const ANAF_QUEUE_LOCK_TTL_MS = 90 * 1000; // 90s lock against simultaneous upload of same invoice
const ANAF_QUEUE_MAX_ATTEMPTS = 3;
const ANAF_REAL_TRANSMISSION_ENABLED = false; // HARD-LOCKED OFF until explicit future activation
const ANAF_PRODUCTION_CONFIRMATION_PHRASE = "CONFIRM PRODUCTIE ANAF";

export interface AnafCompanyTarget {
  companyKey: InvoiceCompanyKey;
  companyName: string;
  cuiNormalized: string;
  series: DefaultInvoiceSeriesCode;
  tokenDocId: string;
}

export function resolveAnafCompanyTarget(
  rawCompanyKeyOrCui: unknown,
): AnafCompanyTarget {
  const raw = typeof rawCompanyKeyOrCui === "string" ? rawCompanyKeyOrCui.trim().toLowerCase() : "";
  const normCui = normalizeCompanyCui(raw);
  const key: InvoiceCompanyKey =
    raw === "opticenter" || normCui === INVOICE_COMPANIES_DEFAULTS.opticenter.cuiNormalized
      ? "opticenter"
      : "optinoe";
  const def = INVOICE_COMPANIES_DEFAULTS[key];
  return {
    companyKey: key,
    companyName: def.companyName,
    cuiNormalized: def.cuiNormalized,
    series: def.defaultSeries,
    tokenDocId: `company_${def.cuiNormalized}`,
  };
}

/**
 * Enforces that real ANAF OAuth initiation occurs strictly from https://opicenter.vercel.app
 * so the HttpOnly OAuth state/nonce cookie domain always matches the registered callback URL.
 */
export function validateAnafOAuthOrigin(
  headers: Record<string, string | string[] | undefined>,
  redirectUri: string,
): { allowed: boolean; detectedOrigin: string; reason?: string } {
  const allowedOrigin = new URL(ANAF_ALLOWED_OAUTH_ORIGIN);
  const allowedHost = allowedOrigin.host.toLowerCase();

  if (redirectUri.trim() !== ANAF_PRODUCTION_CALLBACK_URL) {
    return {
      allowed: false,
      detectedOrigin: redirectUri,
      reason: `Callback URL configurat (${redirectUri}) nu coincide cu adresa oficială de producție ${ANAF_PRODUCTION_CALLBACK_URL}.`,
    };
  }

  const pickHeader = (name: string): string => {
    const val = headers[name] ?? headers[name.toLowerCase()];
    if (Array.isArray(val)) return String(val[0] || "").trim();
    return typeof val === "string" ? val.trim() : "";
  };

  const originHeader = pickHeader("origin");
  const refererHeader = pickHeader("referer");
  const forwardedHost = pickHeader("x-forwarded-host").split(",")[0]?.trim() || "";
  const hostHeader = pickHeader("host").split(",")[0]?.trim() || "";
  const forwardedProto = (pickHeader("x-forwarded-proto").split(",")[0]?.trim() || "").toLowerCase();

  let detectedOrigin = "";
  if (originHeader) {
    try {
      const parsed = new URL(originHeader);
      detectedOrigin = parsed.origin;
      if (parsed.protocol !== "https:" || parsed.host.toLowerCase() !== allowedHost) {
        return {
          allowed: false,
          detectedOrigin,
          reason: `Autorizarea reală ANAF OAuth este permisă exclusiv din domeniul de producție ${ANAF_ALLOWED_OAUTH_ORIGIN} (origine detectată: ${detectedOrigin}) pentru ca sesiunea cookie să coincidă cu adresa callback.`,
        };
      }
    } catch {
      return {
        allowed: false,
        detectedOrigin: originHeader,
        reason: `Origine OAuth invalidă. Autorizarea reală ANAF trebuie inițiată exclusiv din ${ANAF_ALLOWED_OAUTH_ORIGIN}.`,
      };
    }
  } else if (refererHeader) {
    try {
      const parsed = new URL(refererHeader);
      detectedOrigin = parsed.origin;
      if (parsed.protocol !== "https:" || parsed.host.toLowerCase() !== allowedHost) {
        return {
          allowed: false,
          detectedOrigin,
          reason: `Autorizarea reală ANAF OAuth este permisă exclusiv din domeniul de producție ${ANAF_ALLOWED_OAUTH_ORIGIN} (referer detectat: ${detectedOrigin}).`,
        };
      }
    } catch {
      return {
        allowed: false,
        detectedOrigin: refererHeader,
        reason: `Referer OAuth invalid. Deschideți aplicația din ${ANAF_ALLOWED_OAUTH_ORIGIN}.`,
      };
    }
  }

  const effectiveHost = (forwardedHost || hostHeader).toLowerCase();
  if (!effectiveHost || effectiveHost !== allowedHost) {
    return {
      allowed: false,
      detectedOrigin: detectedOrigin || effectiveHost || "unknown",
      reason: `Autorizarea reală ANAF OAuth poate fi lansată exclusiv de pe domeniul ${ANAF_ALLOWED_OAUTH_ORIGIN} (gazdă curentă: ${effectiveHost || "necunoscută"}).`,
    };
  }

  if (forwardedProto && forwardedProto !== "https") {
    return {
      allowed: false,
      detectedOrigin: `${forwardedProto}://${effectiveHost}`,
      reason: `Autorizarea reală ANAF OAuth necesită conexiune HTTPS pe ${ANAF_ALLOWED_OAUTH_ORIGIN}.`,
    };
  }

  return {
    allowed: true,
    detectedOrigin: detectedOrigin || ANAF_ALLOWED_OAUTH_ORIGIN,
  };
}

/**
 * Scrubs any Bearer token, JWT, or secret fragment from remote ANAF responses (including TestOauth).
 * If the response echoes any authorization token, the raw body is suppressed completely.
 */
export function sanitizeAnafRemoteResponse(
  rawText: string,
  secretTokensToRedact: string[] = [],
  maxLen = 400,
): {
  rawSuppressed: boolean;
  containsToken: boolean;
  sanitizedText: string | null;
} {
  const text = typeof rawText === "string" ? rawText.trim() : "";
  if (!text) {
    return { rawSuppressed: false, containsToken: false, sanitizedText: null };
  }

  const hasExactSecret = secretTokensToRedact.some((tok) => {
    const t = typeof tok === "string" ? tok.trim() : "";
    if (t.length < 12) return false;
    return text.includes(t) || text.includes(t.slice(0, Math.min(24, t.length)));
  });
  const hasJwtPattern = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/.test(text);
  const hasBearerPattern = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i.test(text);
  const hasSensitiveField =
    /"?(?:access_token|refresh_token|authorization|client_secret)"?\s*[:=]\s*"?[A-Za-z0-9._~+/=-]{10,}/i.test(
      text,
    );

  if (hasExactSecret || hasJwtPattern || hasBearerPattern || hasSensitiveField) {
    return {
      rawSuppressed: true,
      containsToken: true,
      sanitizedText: null,
    };
  }

  return {
    rawSuppressed: false,
    containsToken: false,
    sanitizedText: text.slice(0, maxLen),
  };
}

/**
 * Strictly parses ANAF listaMesajeFactura responses.
 * NEVER treats HTTP 200 with invalid JSON, unknown structure, or ANAF errors as SPV access confirmation.
 */
export function parseAnafListaMesajePayload(
  rawText: string,
  httpStatus: number,
  cifNormalized: string,
): {
  ok: boolean;
  httpStatus: number;
  messages: Array<{
    id: string;
    id_solicitare: string;
    tip: string;
    cif: string;
    data_creare: string;
    detalii: string;
  }>;
  title: string | null;
  error: string | null;
  rawSanitized: string;
} {
  const rawSanitized = sanitizeAnafRawPayload(rawText);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parsed = null;
  }

  const parsedObj =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;

  if (httpStatus < 200 || httpStatus >= 300) {
    const errMsg =
      (parsedObj &&
        (parsedObj.eroare || parsedObj.error_description || parsedObj.message || parsedObj.error)) ||
      `ANAF listaMesajeFactura a returnat HTTP ${httpStatus}.`;
    return {
      ok: false,
      httpStatus,
      messages: [],
      title: typeof parsedObj?.titlu === "string" ? parsedObj.titlu : null,
      error: String(errMsg),
      rawSanitized,
    };
  }

  // Reject HTTP 200 with invalid JSON or non-object payload
  if (!parsedObj) {
    return {
      ok: false,
      httpStatus,
      messages: [],
      title: null,
      error:
        "Răspuns ANAF nevalid (HTTP 200 fără JSON structurat valid). Accesul SPV nu poate fi confirmat.",
      rawSanitized,
    };
  }

  // Reject generic OAuth/gateway error fields even on HTTP 200
  if (typeof parsedObj.error === "string" && parsedObj.error.trim()) {
    const desc =
      typeof parsedObj.error_description === "string" && parsedObj.error_description.trim()
        ? `${parsedObj.error.trim()}: ${parsedObj.error_description.trim()}`
        : parsedObj.error.trim();
    return {
      ok: false,
      httpStatus,
      messages: [],
      title: typeof parsedObj.titlu === "string" ? parsedObj.titlu : null,
      error: desc,
      rawSanitized,
    };
  }

  // Handle ANAF "eroare" field strictly: ONLY the exact official informational empty-list shape
  // with a non-empty "titlu" (and no unauthorized/no-rights wording) may confirm SPV access.
  if (typeof parsedObj.eroare === "string" && parsedObj.eroare.trim()) {
    const errText = parsedObj.eroare.trim();
    const titleStr = typeof parsedObj.titlu === "string" ? parsedObj.titlu.trim() : "";
    const isExactNoMessagesInfo =
      /^nu exist[aă]\s+mesaje/i.test(errText) &&
      !/drept|autoriz|token|cif|cui|invalid|eroare/i.test(errText) &&
      titleStr.length > 0;

    return {
      ok: isExactNoMessagesInfo,
      httpStatus,
      messages: [],
      title: titleStr || null,
      error: isExactNoMessagesInfo ? null : errText,
      rawSanitized,
    };
  }

  // Otherwise, "mesaje" MUST be an actual JSON array — unknown JSON structures NEVER confirm access!
  if (!Array.isArray(parsedObj.mesaje)) {
    return {
      ok: false,
      httpStatus,
      messages: [],
      title: typeof parsedObj.titlu === "string" ? parsedObj.titlu : null,
      error:
        "Structură necunoscută în răspunsul ANAF listaMesajeFactura (lipsește lista validă 'mesaje'). Accesul SPV nu poate fi confirmat.",
      rawSanitized,
    };
  }

  const messages = parsedObj.mesaje.map((m: any) => ({
    id: m?.id != null ? String(m.id) : "",
    id_solicitare: m?.id_solicitare != null ? String(m.id_solicitare) : "",
    tip: typeof m?.tip === "string" ? m.tip : "",
    cif: m?.cif != null ? String(m.cif) : cifNormalized,
    data_creare: typeof m?.data_creare === "string" ? m.data_creare : "",
    detalii: typeof m?.detalii === "string" ? m.detalii : "",
  }));

  return {
    ok: true,
    httpStatus,
    messages,
    title: typeof parsedObj.titlu === "string" ? parsedObj.titlu : null,
    error: null,
    rawSanitized,
  };
}

export interface AnafEncryptionKeyValidation {
  configured: boolean;
  valid: boolean;
  byteLength: number;
  keyBuffer?: Buffer;
  error?: string;
}

export interface AnafOAuthConfigState {
  configured: boolean;
  clientId?: string;
  clientSecret?: string;
  redirectUri: string;
  redirectUriSource: "env" | "default";
  encryptionKey?: string;
  encryptionKeyBuffer?: Buffer;
  encryptionKeyValid: boolean;
  encryptionKeyBytes: number;
  encryptionKeyError?: string;
  missingEnvVars: string[];
  configError?: string;
}

export interface EncryptedTokenEnvelope {
  alg: "aes-256-gcm";
  keyFormat?: "base64-32bytes";
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface AnafOAuthStateRecord {
  stateHash: string;
  nonceHash: string;
  adminUid: string;
  adminEmail: string;
  companyKey: InvoiceCompanyKey;
  companyCuiNormalized: string;
  tokenDocId: string;
  redirectUri: string;
  createdAt: string;
  expiresAt: string;
  used: boolean;
  usedAt: string | null;
}

export interface AnafOAuthTokenDocument {
  id: string;
  companyKey?: InvoiceCompanyKey;
  companyName?: string;
  companyCuiNormalized?: string;
  status: "authorized" | "revoked";
  tokenType: string;
  redirectUri: string;
  connectedAt: string;
  updatedAt: string;
  lastRefreshedAt?: string | null;
  revokedAt?: string | null;
  revokedByEmail?: string | null;
  connectedByUid: string;
  connectedByEmail: string;
  expiresAt: string | null;
  expiresInSeconds: number | null;
  hasRefreshToken: boolean;
  refreshExpiresAt: string | null;
  encryptedAccessToken: EncryptedTokenEnvelope | null;
  encryptedRefreshToken: EncryptedTokenEnvelope | null;
  refreshLockToken?: string | null;
  refreshLockedUntil?: string | null;
}

export interface AnafEnvironmentSettingsDocument {
  id: string;
  environment: AnafEnvironment;
  realTransmissionEnabled: boolean;
  productionConfirmedAt: string | null;
  productionConfirmedBy: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

function sha256HexString(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function parseCookieHeader(headerValue: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headerValue || typeof headerValue !== "string") return result;
  const parts = headerValue.split(";");
  for (const part of parts) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawVal = part.slice(eqIndex + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

function buildAnafStateCookieHeader(nonceValue: string, maxAgeSeconds: number): string {
  return [
    `${ANAF_STATE_COOKIE_NAME}=${encodeURIComponent(nonceValue)}`,
    "Path=/api/anaf/callback",
    `Max-Age=${maxAgeSeconds}`,
    "HttpOnly",
    "Secure",
    "SameSite=None",
  ].join("; ");
}

/**
 * Strictly validates that ANAF_TOKEN_ENCRYPTION_KEY is a valid canonical Base64 string
 * decoding to exact 32 bytes (256 bits) for AES-256-GCM.
 */
export function parseAnafBase64EncryptionKey(
  rawEncryptionKey: string | undefined,
): AnafEncryptionKeyValidation {
  const cleaned = typeof rawEncryptionKey === "string" ? rawEncryptionKey.trim() : "";
  if (!cleaned) {
    return {
      configured: false,
      valid: false,
      byteLength: 0,
      error: "ANAF_TOKEN_ENCRYPTION_KEY lipsește din variabilele de mediu.",
    };
  }

  // Standard Base64 (exact 32 bytes = 44 Base64 chars with '=' padding, or 43 without padding)
  const normalizedBase64 =
    cleaned.length % 4 === 0
      ? cleaned
      : cleaned + "=".repeat((4 - (cleaned.length % 4)) % 4);

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalizedBase64)) {
    return {
      configured: true,
      valid: false,
      byteLength: 0,
      error: "ANAF_TOKEN_ENCRYPTION_KEY nu este un șir Base64 valid.",
    };
  }

  const decoded = Buffer.from(normalizedBase64, "base64");
  const canonicalRoundTrip = decoded.toString("base64");
  if (canonicalRoundTrip !== normalizedBase64) {
    return {
      configured: true,
      valid: false,
      byteLength: decoded.length,
      error: "ANAF_TOKEN_ENCRYPTION_KEY conține octeți Base64 necanonici.",
    };
  }

  if (decoded.length !== 32) {
    return {
      configured: true,
      valid: false,
      byteLength: decoded.length,
      error: `ANAF_TOKEN_ENCRYPTION_KEY decodificată din Base64 are ${decoded.length} octeți; sunt necesari exact 32 de octeți pentru AES-256-GCM.`,
    };
  }

  return {
    configured: true,
    valid: true,
    byteLength: 32,
    keyBuffer: decoded,
  };
}

export function getAnafOAuthConfig(): AnafOAuthConfigState {
  const clientId = (process.env["ANAF_CLIENT_ID"] || "").trim();
  const clientSecret = (process.env["ANAF_CLIENT_SECRET"] || "").trim();
  const rawRedirectUri = (process.env["ANAF_REDIRECT_URI"] || "").trim();
  const encryptionKey = (process.env["ANAF_TOKEN_ENCRYPTION_KEY"] || "").trim();

  const keyValidation = parseAnafBase64EncryptionKey(encryptionKey);

  const missingEnvVars: string[] = [];
  if (!clientId) missingEnvVars.push("ANAF_CLIENT_ID");
  if (!clientSecret) missingEnvVars.push("ANAF_CLIENT_SECRET");
  if (!encryptionKey) missingEnvVars.push("ANAF_TOKEN_ENCRYPTION_KEY");

  const effectiveRedirectRaw = rawRedirectUri || ANAF_PRODUCTION_CALLBACK_URL;
  const redirectUriSource: "env" | "default" = rawRedirectUri ? "env" : "default";

  let validatedRedirectUri = ANAF_PRODUCTION_CALLBACK_URL;
  let redirectError: string | undefined;
  try {
    const parsedUrl = new URL(effectiveRedirectRaw);
    if (parsedUrl.protocol !== "https:") {
      redirectError = "ANAF_REDIRECT_URI trebuie să fie o adresă HTTPS validă.";
    } else {
      validatedRedirectUri = parsedUrl.toString();
    }
  } catch {
    redirectError = "ANAF_REDIRECT_URI nu are un format URL valid.";
  }

  if (missingEnvVars.length > 0) {
    return {
      configured: false,
      redirectUri: validatedRedirectUri,
      redirectUriSource,
      encryptionKeyValid: keyValidation.valid,
      encryptionKeyBytes: keyValidation.byteLength,
      encryptionKeyError: keyValidation.error,
      missingEnvVars,
      configError: "ANAF neconfigurat",
    };
  }

  if (redirectError) {
    return {
      configured: false,
      redirectUri: ANAF_PRODUCTION_CALLBACK_URL,
      redirectUriSource,
      encryptionKeyValid: keyValidation.valid,
      encryptionKeyBytes: keyValidation.byteLength,
      encryptionKeyError: keyValidation.error,
      missingEnvVars: [],
      configError: redirectError,
    };
  }

  if (!keyValidation.valid || !keyValidation.keyBuffer) {
    return {
      configured: false,
      redirectUri: validatedRedirectUri,
      redirectUriSource,
      encryptionKeyValid: false,
      encryptionKeyBytes: keyValidation.byteLength,
      encryptionKeyError: keyValidation.error,
      missingEnvVars: [],
      configError:
        keyValidation.error ||
        "ANAF_TOKEN_ENCRYPTION_KEY trebuie să fie Base64 valid cu exact 32 de octeți.",
    };
  }

  return {
    configured: true,
    clientId,
    clientSecret,
    redirectUri: validatedRedirectUri,
    redirectUriSource,
    encryptionKey,
    encryptionKeyBuffer: keyValidation.keyBuffer,
    encryptionKeyValid: true,
    encryptionKeyBytes: 32,
    missingEnvVars: [],
  };
}

function resolveAnafAes256KeyBuffer(rawEncryptionKey: string): Buffer {
  const parsed = parseAnafBase64EncryptionKey(rawEncryptionKey);
  if (!parsed.valid || !parsed.keyBuffer) {
    throw new Error(
      parsed.error || "ANAF_TOKEN_ENCRYPTION_KEY invalidă (necesită exact 32 octeți Base64).",
    );
  }
  return parsed.keyBuffer;
}

export function encryptAnafTokenSecret(
  plaintext: string,
  rawEncryptionKey: string,
): EncryptedTokenEnvelope {
  const key = resolveAnafAes256KeyBuffer(rawEncryptionKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: "aes-256-gcm",
    keyFormat: "base64-32bytes",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
}

export function decryptAnafTokenSecret(
  envelope: EncryptedTokenEnvelope,
  rawEncryptionKey: string,
): string {
  const key = resolveAnafAes256KeyBuffer(rawEncryptionKey);
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString("utf8");
}

function getAnafApiBaseUrl(environment: AnafEnvironment): string {
  return environment === "production" ? ANAF_API_PROD_BASE_URL : ANAF_API_TEST_BASE_URL;
}

function sanitizeAnafRawPayload(raw: string, maxLength = 3500): string {
  if (!raw || typeof raw !== "string") return "";
  const scrubbed = raw
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/Basic\s+[A-Za-z0-9+/]+=*/gi, "Basic [REDACTED]")
    .replace(/"(access_token|refresh_token|client_secret)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"');
  return scrubbed.length > maxLength ? `${scrubbed.slice(0, maxLength)}...[truncated]` : scrubbed;
}

function extractXmlAttribute(xml: string, attrName: string): string | null {
  if (!xml) return null;
  const regex = new RegExp(`\\b${attrName}\\s*=\\s*["']([^"']*)["']`, "i");
  const match = xml.match(regex);
  return match && typeof match[1] === "string" ? match[1].trim() : null;
}

function extractXmlErrorMessages(xml: string): string[] {
  if (!xml) return [];
  const results: string[] = [];
  const regex = /errorMessage\s*=\s*["']([^"']+)["']/gi;
  let match: RegExpExecArray | null = null;
  while ((match = regex.exec(xml)) !== null) {
    if (match[1] && match[1].trim()) {
      results.push(match[1].trim());
    }
  }
  return results;
}

export interface ParsedAnafUploadResponse {
  ok: boolean;
  uncertain: boolean;
  uploadIndex: string | null;
  executionStatus: string | null;
  dateResponse: string | null;
  errors: string[];
  errorMessage: string | null;
}

export function parseAnafUploadXmlResponse(
  rawBody: string,
  httpStatus: number,
): ParsedAnafUploadResponse {
  const trimmed = (rawBody || "").trim();

  // Handle JSON error responses from ANAF gateway (e.g., 401/403/429/500)
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const msg =
        (typeof parsed.eroare === "string" && parsed.eroare) ||
        (typeof parsed.error_description === "string" && parsed.error_description) ||
        (typeof parsed.message === "string" && parsed.message) ||
        (typeof parsed.error === "string" && parsed.error) ||
        `Răspuns JSON neașteptat de la ANAF (HTTP ${httpStatus}).`;
      return {
        ok: false,
        uncertain: httpStatus >= 500 || httpStatus === 408 || httpStatus === 504,
        uploadIndex: null,
        executionStatus: "1",
        dateResponse: null,
        errors: [msg],
        errorMessage: msg,
      };
    } catch {
      return {
        ok: false,
        uncertain: true,
        uploadIndex: null,
        executionStatus: null,
        dateResponse: null,
        errors: [`Răspuns nevalid de la ANAF (HTTP ${httpStatus}).`],
        errorMessage: `Răspuns nevalid de la ANAF (HTTP ${httpStatus}).`,
      };
    }
  }

  const uploadIndex = extractXmlAttribute(trimmed, "index_incarcare");
  const executionStatus = extractXmlAttribute(trimmed, "ExecutionStatus");
  const dateResponse = extractXmlAttribute(trimmed, "dateResponse");
  const errors = extractXmlErrorMessages(trimmed);

  // Valid ANAF upload acceptance: ExecutionStatus="0" and numeric index_incarcare
  // NOTE: HTTP 200 + index_incarcare means UPLOADED / IN PROCESSING ONLY, NEVER fiscally validated!
  if (
    httpStatus >= 200 &&
    httpStatus < 300 &&
    uploadIndex &&
    /^\d+$/.test(uploadIndex) &&
    (executionStatus === "0" || executionStatus === null)
  ) {
    return {
      ok: true,
      uncertain: false,
      uploadIndex,
      executionStatus: executionStatus || "0",
      dateResponse,
      errors,
      errorMessage: null,
    };
  }

  if (errors.length > 0 || executionStatus === "1") {
    return {
      ok: false,
      uncertain: false,
      uploadIndex: uploadIndex && /^\d+$/.test(uploadIndex) ? uploadIndex : null,
      executionStatus: executionStatus || "1",
      dateResponse,
      errors,
      errorMessage:
        errors.join(" | ") || `ANAF a respins încărcarea documentului (HTTP ${httpStatus}).`,
    };
  }

  // Uncertain outcome (5xx, empty body, proxy HTML page, timeout, etc.)
  return {
    ok: false,
    uncertain: httpStatus >= 500 || httpStatus === 408 || httpStatus === 504 || httpStatus === 200,
    uploadIndex: null,
    executionStatus,
    dateResponse,
    errors: [`Răspuns incert de la serverul ANAF (HTTP ${httpStatus}).`],
    errorMessage: `Răspuns incert de la serverul ANAF (HTTP ${httpStatus}). Verificați lista de mesaje înainte de retransmitere.`,
  };
}

export interface ParsedAnafStareResponse {
  ok: boolean;
  stareRaw: string | null;
  mappedStatus: "processing" | "ok" | "nok" | "error";
  downloadId: string | null;
  errors: string[];
  errorMessage: string | null;
}

export function parseAnafStareMesajResponse(
  rawBody: string,
  httpStatus: number,
): ParsedAnafStareResponse {
  const trimmed = (rawBody || "").trim();

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const stareRaw = typeof parsed.stare === "string" ? parsed.stare.trim() : null;
      const downloadId =
        typeof parsed.id_descarcare === "string" || typeof parsed.id_descarcare === "number"
          ? String(parsed.id_descarcare).trim()
          : null;
      const errMsg =
        (typeof parsed.eroare === "string" && parsed.eroare) ||
        (typeof parsed.error_description === "string" && parsed.error_description) ||
        (typeof parsed.message === "string" && parsed.message) ||
        null;
      const stareLower = (stareRaw || "").toLowerCase();
      if (stareLower === "ok") {
        return {
          ok: true,
          stareRaw,
          mappedStatus: "ok",
          downloadId,
          errors: [],
          errorMessage: null,
        };
      }
      if (stareLower === "nok") {
        return {
          ok: true,
          stareRaw,
          mappedStatus: "nok",
          downloadId,
          errors: errMsg ? [errMsg] : [],
          errorMessage: errMsg || "Factura a fost respinsă la validarea ANAF (stare: nok).",
        };
      }
      if (stareLower.includes("prelucrare") || stareLower.includes("procesare")) {
        return {
          ok: true,
          stareRaw,
          mappedStatus: "processing",
          downloadId: null,
          errors: [],
          errorMessage: null,
        };
      }
      return {
        ok: false,
        stareRaw,
        mappedStatus: "error",
        downloadId,
        errors: errMsg ? [errMsg] : [`Răspuns ANAF neinterpretabil (HTTP ${httpStatus}).`],
        errorMessage: errMsg || `Răspuns ANAF neinterpretabil (HTTP ${httpStatus}).`,
      };
    } catch {
      return {
        ok: false,
        stareRaw: null,
        mappedStatus: "error",
        downloadId: null,
        errors: [`Răspuns JSON invalid la stareMesaj (HTTP ${httpStatus}).`],
        errorMessage: `Răspuns JSON invalid la stareMesaj (HTTP ${httpStatus}).`,
      };
    }
  }

  const stareRaw = extractXmlAttribute(trimmed, "stare");
  const downloadId = extractXmlAttribute(trimmed, "id_descarcare");
  const errors = extractXmlErrorMessages(trimmed);
  const stareLower = (stareRaw || "").toLowerCase();

  if (httpStatus >= 200 && httpStatus < 300) {
    if (stareLower === "ok") {
      return {
        ok: true,
        stareRaw,
        mappedStatus: "ok",
        downloadId: downloadId && /^\d+$/.test(downloadId) ? downloadId : downloadId,
        errors,
        errorMessage: null,
      };
    }
    if (stareLower === "nok") {
      return {
        ok: true,
        stareRaw,
        mappedStatus: "nok",
        downloadId: downloadId && /^\d+$/.test(downloadId) ? downloadId : downloadId,
        errors,
        errorMessage:
          errors.join(" | ") ||
          "Factura a fost respinsă de ANAF (stare: nok). Descărcați arhiva pentru detalii.",
      };
    }
    if (stareLower.includes("prelucrare") || stareLower.includes("procesare")) {
      return {
        ok: true,
        stareRaw,
        mappedStatus: "processing",
        downloadId: null,
        errors,
        errorMessage: null,
      };
    }
  }

  return {
    ok: false,
    stareRaw,
    mappedStatus: "error",
    downloadId,
    errors: errors.length > 0 ? errors : [`Verificarea stării a eșuat (HTTP ${httpStatus}).`],
    errorMessage:
      errors.join(" | ") || `Verificarea stării mesajului ANAF a eșuat (HTTP ${httpStatus}).`,
  };
}

function extractJwtExpirationIso(token: string): string | null {
  try {
    const segments = token.split(".");
    if (segments.length !== 3) return null;
    const payloadJson = Buffer.from(segments[1], "base64url").toString("utf8");
    const parsed = JSON.parse(payloadJson) as { exp?: unknown };
    if (typeof parsed.exp === "number" && Number.isFinite(parsed.exp) && parsed.exp > 0) {
      return new Date(parsed.exp * 1000).toISOString();
    }
    return null;
  } catch {
    return null;
  }
}

async function getAnafEnvironmentSettings(
  dbInstance: any,
): Promise<AnafEnvironmentSettingsDocument> {
  const defaultSettings: AnafEnvironmentSettingsDocument = {
    id: ANAF_ENV_CONFIG_DOC_ID,
    environment: "test",
    realTransmissionEnabled: ANAF_REAL_TRANSMISSION_ENABLED,
    productionConfirmedAt: null,
    productionConfirmedBy: null,
    updatedAt: null,
    updatedBy: null,
  };
  try {
    const refs = getInvoiceCollectionRefs(dbInstance);
    const snap = await withFirestoreTimeout<any>(
      refs.clinicConfig.doc(ANAF_ENV_CONFIG_DOC_ID).get(),
    );
    if (!snap?.exists) return defaultSettings;
    const data = snap.data() as Partial<AnafEnvironmentSettingsDocument>;
    const env: AnafEnvironment = data.environment === "production" ? "production" : "test";
    return {
      id: ANAF_ENV_CONFIG_DOC_ID,
      environment: env,
      // Always forced false in this phase regardless of DB document state
      realTransmissionEnabled: ANAF_REAL_TRANSMISSION_ENABLED,
      productionConfirmedAt:
        typeof data.productionConfirmedAt === "string" ? data.productionConfirmedAt : null,
      productionConfirmedBy:
        typeof data.productionConfirmedBy === "string" ? data.productionConfirmedBy : null,
      updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : null,
      updatedBy: typeof data.updatedBy === "string" ? data.updatedBy : null,
    };
  } catch {
    return defaultSettings;
  }
}

interface ValidAnafTokenResult {
  ok: boolean;
  accessToken?: string;
  refreshed?: boolean;
  expiresAt?: string | null;
  refreshExpiresAt?: string | null;
  hasRefreshToken?: boolean;
  code?: "UNCONFIGURED" | "NOT_CONNECTED" | "EXPIRED" | "REFRESH_FAILED" | "DECRYPT_FAILED";
  error?: string;
}

/**
 * Retrieves a valid decrypted ANAF OAuth access token from optical-facturare.
 * Automatically renews the token via grant_type=refresh_token (Basic Auth Header)
 * when expiring within 24 hours or expired, protected by a Firestore lock.
 * Token values are NEVER returned to clients or logged.
 */
async function getValidAnafAccessToken(
  dbInstance: any,
  anafConfig: AnafOAuthConfigState,
  actorEmail: string,
  options?: {
    forceRefresh?: boolean;
    companyKey?: InvoiceCompanyKey;
    cuiNormalized?: string;
  },
): Promise<ValidAnafTokenResult & { tokenDocId?: string; companyKey?: InvoiceCompanyKey; usedLegacyFallback?: boolean }> {
  if (
    !anafConfig.configured ||
    !anafConfig.clientId ||
    !anafConfig.clientSecret ||
    !anafConfig.encryptionKey ||
    !anafConfig.encryptionKeyValid
  ) {
    return {
      ok: false,
      code: "UNCONFIGURED",
      error: anafConfig.configError || "ANAF neconfigurat.",
    };
  }

  const target = resolveAnafCompanyTarget(options?.cuiNormalized || options?.companyKey || "optinoe");
  const refs = getInvoiceCollectionRefs(dbInstance);
  let activeTokenDocId = target.tokenDocId;
  let tokenRef = refs.anafOAuthTokens.doc(activeTokenDocId);
  let snap = await withFirestoreTimeout<any>(tokenRef.get());
  let usedLegacyFallback = false;

  // Backward-compatible read fallback to legacy "primary" doc ONLY if company-specific doc does not exist yet
  if (!snap?.exists) {
    const legacyRef = refs.anafOAuthTokens.doc(ANAF_LEGACY_TOKEN_DOC_ID);
    const legacySnap = await withFirestoreTimeout<any>(legacyRef.get());
    if (legacySnap?.exists && legacySnap.data()?.status === "authorized") {
      tokenRef = legacyRef;
      snap = legacySnap;
      activeTokenDocId = ANAF_LEGACY_TOKEN_DOC_ID;
      usedLegacyFallback = true;
    }
  }

  if (!snap?.exists) {
    return {
      ok: false,
      code: "NOT_CONNECTED",
      tokenDocId: activeTokenDocId,
      companyKey: target.companyKey,
      error: `Nu există un token OAuth ANAF autorizat pentru ${target.companyName} (CUI ${target.cuiNormalized}). Conectați certificatul digital al societății.`,
    };
  }

  const data = snap.data() as Partial<AnafOAuthTokenDocument>;
  if (data.status !== "authorized" || !data.encryptedAccessToken?.ciphertext) {
    return {
      ok: false,
      code: "NOT_CONNECTED",
      tokenDocId: activeTokenDocId,
      companyKey: target.companyKey,
      error: `Autorizarea OAuth ANAF pentru ${target.companyName} este revocată sau lipsă. Reconectați cu certificatul digital.`,
    };
  }

  const nowMs = Date.now();
  const expiresMs = data.expiresAt ? Date.parse(data.expiresAt) : NaN;
  const isExpired = Number.isFinite(expiresMs) && expiresMs <= nowMs + 60_000;
  const needsProactiveRefresh =
    Boolean(options?.forceRefresh) ||
    isExpired ||
    (Number.isFinite(expiresMs) && expiresMs - nowMs <= ANAF_TOKEN_REFRESH_LEAD_MS);

  if (!needsProactiveRefresh) {
    try {
      const accessToken = decryptAnafTokenSecret(
        data.encryptedAccessToken,
        anafConfig.encryptionKey,
      );
      return {
        ok: true,
        accessToken,
        refreshed: false,
        expiresAt: data.expiresAt || null,
        refreshExpiresAt: data.refreshExpiresAt || null,
        hasRefreshToken: Boolean(data.hasRefreshToken),
        tokenDocId: activeTokenDocId,
        companyKey: target.companyKey,
        usedLegacyFallback,
      };
    } catch {
      return {
        ok: false,
        code: "DECRYPT_FAILED",
        tokenDocId: activeTokenDocId,
        companyKey: target.companyKey,
        error:
          "Decriptarea token-ului ANAF a eșuat. Verificați dacă ANAF_TOKEN_ENCRYPTION_KEY corespunde cheii cu care a fost autorizat token-ul.",
      };
    }
  }

  if (!data.encryptedRefreshToken?.ciphertext) {
    if (!isExpired && !options?.forceRefresh) {
      try {
        const accessToken = decryptAnafTokenSecret(
          data.encryptedAccessToken,
          anafConfig.encryptionKey,
        );
        return {
          ok: true,
          accessToken,
          refreshed: false,
          expiresAt: data.expiresAt || null,
          refreshExpiresAt: null,
          hasRefreshToken: false,
          tokenDocId: activeTokenDocId,
          companyKey: target.companyKey,
          usedLegacyFallback,
        };
      } catch {
        return {
          ok: false,
          code: "DECRYPT_FAILED",
          tokenDocId: activeTokenDocId,
          companyKey: target.companyKey,
          error: "Decriptarea token-ului ANAF a eșuat.",
        };
      }
    }
    return {
      ok: false,
      code: "EXPIRED",
      tokenDocId: activeTokenDocId,
      companyKey: target.companyKey,
      error: `Token-ul ANAF pentru ${target.companyName} a expirat și nu există refresh_token disponibil. Reautorizați cu certificatul digital.`,
    };
  }

  let decryptedRefreshToken = "";
  try {
    decryptedRefreshToken = decryptAnafTokenSecret(
      data.encryptedRefreshToken,
      anafConfig.encryptionKey,
    );
  } catch {
    return {
      ok: false,
      code: "DECRYPT_FAILED",
      tokenDocId: activeTokenDocId,
      companyKey: target.companyKey,
      error: "Decriptarea refresh_token-ului ANAF a eșuat.",
    };
  }

  const lockToken = crypto.randomBytes(16).toString("hex");
  const lockAcquired = await withFirestoreTimeout<boolean>(
    dbInstance.runTransaction(async (tx: any) => {
      const freshSnap = await tx.get(tokenRef);
      if (!freshSnap.exists) return false;
      const freshData = freshSnap.data() as Partial<AnafOAuthTokenDocument>;
      const lockedUntilMs = freshData.refreshLockedUntil
        ? Date.parse(freshData.refreshLockedUntil)
        : 0;
      if (lockedUntilMs > Date.now()) {
        return false;
      }
      tx.update(tokenRef, {
        refreshLockToken: lockToken,
        refreshLockedUntil: new Date(Date.now() + ANAF_TOKEN_REFRESH_LOCK_MS).toISOString(),
      });
      return true;
    }),
  ).catch(() => false);

  if (!lockAcquired) {
    if (!isExpired) {
      try {
        const accessToken = decryptAnafTokenSecret(
          data.encryptedAccessToken,
          anafConfig.encryptionKey,
        );
        return {
          ok: true,
          accessToken,
          refreshed: false,
          expiresAt: data.expiresAt || null,
          refreshExpiresAt: data.refreshExpiresAt || null,
          hasRefreshToken: true,
          tokenDocId: activeTokenDocId,
          companyKey: target.companyKey,
          usedLegacyFallback,
        };
      } catch {
        // continue
      }
    }
    return {
      ok: false,
      code: "REFRESH_FAILED",
      tokenDocId: activeTokenDocId,
      companyKey: target.companyKey,
      error: "Reînnoirea token-ului ANAF este deja în curs. Reîncercați în câteva secunde.",
    };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);
  try {
    const basicAuth = Buffer.from(
      `${anafConfig.clientId}:${anafConfig.clientSecret}`,
      "utf8",
    ).toString("base64");

    const refreshResponse = await fetch(ANAF_OAUTH_TOKEN_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Basic ${basicAuth}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: decryptedRefreshToken,
        token_content_type: "jwt",
      }),
    });

    const refreshPayload = (await refreshResponse.json().catch(() => null)) as {
      access_token?: string;
      refresh_token?: string;
      token_type?: string;
      expires_in?: number | string;
      refresh_expires_in?: number | string;
    } | null;

    if (
      !refreshResponse.ok ||
      !refreshPayload ||
      typeof refreshPayload.access_token !== "string" ||
      !refreshPayload.access_token.trim()
    ) {
      await writeInvoiceAuditLog(dbInstance, {
        action: "ANAF_OAUTH_REFRESH_FAILED",
        companyCuiNormalized: target.cuiNormalized,
        series: target.series,
        entityCollection: INVOICE_COLLECTIONS.anafOAuthTokens,
        entityId: activeTokenDocId,
        actorEmail,
        outcome: "error",
        details: { httpStatus: refreshResponse.status, companyKey: target.companyKey },
      }).catch(() => undefined);

      if (!isExpired && !options?.forceRefresh) {
        const currentAccessToken = decryptAnafTokenSecret(
          data.encryptedAccessToken,
          anafConfig.encryptionKey,
        );
        return {
          ok: true,
          accessToken: currentAccessToken,
          refreshed: false,
          expiresAt: data.expiresAt || null,
          refreshExpiresAt: data.refreshExpiresAt || null,
          hasRefreshToken: true,
          tokenDocId: activeTokenDocId,
          companyKey: target.companyKey,
          usedLegacyFallback,
        };
      }

      return {
        ok: false,
        code: "REFRESH_FAILED",
        tokenDocId: activeTokenDocId,
        companyKey: target.companyKey,
        error: `Reînnoirea automată a token-ului ANAF a eșuat (HTTP ${refreshResponse.status}). Reautorizați prin certificat digital.`,
      };
    }

    const refreshedNowMs = Date.now();
    const refreshedNowIso = new Date(refreshedNowMs).toISOString();
    const newAccessToken = refreshPayload.access_token.trim();
    const newRefreshToken =
      typeof refreshPayload.refresh_token === "string" && refreshPayload.refresh_token.trim()
        ? refreshPayload.refresh_token.trim()
        : decryptedRefreshToken;

    const parsedExpiresIn =
      typeof refreshPayload.expires_in === "number"
        ? refreshPayload.expires_in
        : typeof refreshPayload.expires_in === "string" && /^\d+$/.test(refreshPayload.expires_in)
          ? Number(refreshPayload.expires_in)
          : null;
    const newExpiresAt =
      parsedExpiresIn && parsedExpiresIn > 0
        ? new Date(refreshedNowMs + parsedExpiresIn * 1000).toISOString()
        : extractJwtExpirationIso(newAccessToken) || data.expiresAt || null;

    const parsedRefreshExpiresIn =
      typeof refreshPayload.refresh_expires_in === "number"
        ? refreshPayload.refresh_expires_in
        : typeof refreshPayload.refresh_expires_in === "string" &&
            /^\d+$/.test(refreshPayload.refresh_expires_in)
          ? Number(refreshPayload.refresh_expires_in)
          : null;
    const newRefreshExpiresAt =
      parsedRefreshExpiresIn && parsedRefreshExpiresIn > 0
        ? new Date(refreshedNowMs + parsedRefreshExpiresIn * 1000).toISOString()
        : extractJwtExpirationIso(newRefreshToken) || data.refreshExpiresAt || null;

    const encryptedAccessToken = encryptAnafTokenSecret(
      newAccessToken,
      anafConfig.encryptionKey,
    );
    const encryptedRefreshToken = encryptAnafTokenSecret(
      newRefreshToken,
      anafConfig.encryptionKey,
    );

    await withFirestoreTimeout(
      tokenRef.update({
        status: "authorized",
        tokenType:
          typeof refreshPayload.token_type === "string" && refreshPayload.token_type.trim()
            ? refreshPayload.token_type.trim()
            : data.tokenType || "Bearer",
        updatedAt: refreshedNowIso,
        lastRefreshedAt: refreshedNowIso,
        expiresAt: newExpiresAt,
        expiresInSeconds: parsedExpiresIn,
        hasRefreshToken: true,
        refreshExpiresAt: newRefreshExpiresAt,
        encryptedAccessToken,
        encryptedRefreshToken,
        refreshLockToken: null,
        refreshLockedUntil: null,
      }),
    );

    await writeInvoiceAuditLog(dbInstance, {
      action: "ANAF_OAUTH_REFRESHED",
      companyCuiNormalized: target.cuiNormalized,
      series: target.series,
      entityCollection: INVOICE_COLLECTIONS.anafOAuthTokens,
      entityId: activeTokenDocId,
      actorEmail,
      outcome: "success",
      details: {
        expiresAt: newExpiresAt,
        forced: Boolean(options?.forceRefresh),
        companyKey: target.companyKey,
      },
    }).catch(() => undefined);

    return {
      ok: true,
      accessToken: newAccessToken,
      refreshed: true,
      expiresAt: newExpiresAt,
      refreshExpiresAt: newRefreshExpiresAt,
      hasRefreshToken: true,
      tokenDocId: activeTokenDocId,
      companyKey: target.companyKey,
      usedLegacyFallback,
    };
  } catch {
    console.error("[ANAF OAuth] Reînnoirea automată a token-ului a întâmpinat o eroare de rețea.");
    if (!isExpired && !options?.forceRefresh) {
      try {
        const currentAccessToken = decryptAnafTokenSecret(
          data.encryptedAccessToken,
          anafConfig.encryptionKey,
        );
        return {
          ok: true,
          accessToken: currentAccessToken,
          refreshed: false,
          expiresAt: data.expiresAt || null,
          refreshExpiresAt: data.refreshExpiresAt || null,
          hasRefreshToken: true,
          tokenDocId: activeTokenDocId,
          companyKey: target.companyKey,
          usedLegacyFallback,
        };
      } catch {
        // continue
      }
    }
    return {
      ok: false,
      code: "REFRESH_FAILED",
      tokenDocId: activeTokenDocId,
      companyKey: target.companyKey,
      error: "Eroare de rețea la reînnoirea automată a token-ului OAuth ANAF.",
    };
  } finally {
    clearTimeout(timeoutId);
    await tokenRef
      .update({ refreshLockToken: null, refreshLockedUntil: null })
      .catch(() => undefined);
  }
}

async function callAnafListaMesajeApi(
  accessToken: string,
  environment: AnafEnvironment,
  cifNormalized: string,
  zile: number,
): Promise<{
  ok: boolean;
  httpStatus: number;
  messages: Array<{
    id: string;
    id_solicitare: string;
    tip: string;
    cif: string;
    data_creare: string;
    detalii: string;
  }>;
  title: string | null;
  error: string | null;
  rawSanitized: string;
}> {
  const safeZile = Math.min(60, Math.max(1, Math.floor(zile || 1)));
  const url = `${getAnafApiBaseUrl(environment)}listaMesajeFactura?zile=${safeZile}&cif=${encodeURIComponent(cifNormalized)}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    });
    const rawText = await response.text().catch(() => "");
    return parseAnafListaMesajePayload(rawText, response.status, cifNormalized);
  } catch (err: any) {
    const isTimeout = err?.name === "AbortError";
    return {
      ok: false,
      httpStatus: 0,
      messages: [],
      title: null,
      error: isTimeout
        ? "Timeout la interogarea ANAF listaMesajeFactura."
        : "Eroare de conexiune la interogarea ANAF listaMesajeFactura.",
      rawSanitized: "",
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function callAnafStareMesajApi(
  accessToken: string,
  environment: AnafEnvironment,
  uploadIndex: string,
): Promise<{
  ok: boolean;
  httpStatus: number;
  parsed: ParsedAnafStareResponse;
  rawSanitized: string;
}> {
  const url = `${getAnafApiBaseUrl(environment)}stareMesaj?id_incarcare=${encodeURIComponent(uploadIndex)}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/xml, application/json",
      },
    });
    const rawText = await response.text().catch(() => "");
    const rawSanitized = sanitizeAnafRawPayload(rawText);
    const parsed = parseAnafStareMesajResponse(rawText, response.status);
    return {
      ok: parsed.ok,
      httpStatus: response.status,
      parsed,
      rawSanitized,
    };
  } catch (err: any) {
    const isTimeout = err?.name === "AbortError";
    const errMsg = isTimeout
      ? "Timeout la interogarea ANAF stareMesaj."
      : "Eroare de conexiune la interogarea ANAF stareMesaj.";
    return {
      ok: false,
      httpStatus: 0,
      parsed: {
        ok: false,
        stareRaw: null,
        mappedStatus: "error",
        downloadId: null,
        errors: [errMsg],
        errorMessage: errMsg,
      },
      rawSanitized: "",
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function executeAnafUploadHttpCall(
  accessToken: string,
  environment: AnafEnvironment,
  cifNormalized: string,
  xmlContent: string,
): Promise<{
  httpStatus: number;
  networkError: boolean;
  parsed: ParsedAnafUploadResponse;
  rawSanitized: string;
}> {
  const url = `${getAnafApiBaseUrl(environment)}upload?standard=UBL&cif=${encodeURIComponent(cifNormalized)}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/xml",
        Accept: "application/xml, application/json",
      },
      body: xmlContent,
    });
    const rawText = await response.text().catch(() => "");
    const rawSanitized = sanitizeAnafRawPayload(rawText);
    const parsed = parseAnafUploadXmlResponse(rawText, response.status);
    return {
      httpStatus: response.status,
      networkError: false,
      parsed,
      rawSanitized,
    };
  } catch (err: any) {
    const isTimeout = err?.name === "AbortError";
    const msg = isTimeout
      ? "Conexiunea cu ANAF s-a întrerupt (timeout) după trimiterea upload-ului. Reconciliați prin listaMesajeFactura înainte de retransmitere."
      : "Eroare de rețea după inițierea upload-ului către ANAF. Reconciliați prin listaMesajeFactura înainte de retransmitere.";
    return {
      httpStatus: 0,
      networkError: true,
      parsed: {
        ok: false,
        uncertain: true,
        uploadIndex: null,
        executionStatus: null,
        dateResponse: null,
        errors: [msg],
        errorMessage: msg,
      },
      rawSanitized: "",
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

function renderAnafOAuthCallbackHtml(success: boolean, safeMessage: string): string {
  const payload = success
    ? { type: "ANAF_OAUTH_SUCCESS", message: safeMessage }
    : { type: "ANAF_OAUTH_ERROR", error: safeMessage };
  const safeJson = JSON.stringify(payload).replace(/</g, "\\u003c");
  const escapedText = safeMessage
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  return `<!doctype html>
<html lang="ro">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Autorizare ANAF e-Factura</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
      .card { max-width: 420px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 24px; text-align: center; }
      .badge { display: inline-block; padding: 4px 12px; border-radius: 9999px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 12px; background: ${success ? "#059669" : "#e11d48"}; color: #fff; }
      p { font-size: 14px; color: #cbd5e1; line-height: 1.5; margin: 0; }
    </style>
  </head>
  <body>
    <div class="card">
      <div class="badge">${success ? "Autorizare reușită" : "Autorizare eșuată"}</div>
      <p>${escapedText}</p>
    </div>
    <script>
      (function () {
        var msg = ${safeJson};
        try {
          if (window.opener && !window.opener.closed) {
            window.opener.postMessage(msg, window.location.origin);
            setTimeout(function () { window.close(); }, 350);
            return;
          }
        } catch (e) {}
        setTimeout(function () { window.location.href = "/"; }, 1800);
      })();
    </script>
  </body>
</html>`;
}

// 1. GET /api/anaf/auth — Initiate ANAF OAuth 2.0 authorization per company (admin only, strictly from https://opicenter.vercel.app)
app.get(
  "/api/anaf/auth",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(20, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const target = resolveAnafCompanyTarget(req.query["companyKey"] || req.query["cui"]);
    const anafConfig = getAnafOAuthConfig();

    // Item 11: Restrict real OAuth initiation exclusively to production domain https://opicenter.vercel.app
    const originCheck = validateAnafOAuthOrigin(
      req.headers as Record<string, string | string[] | undefined>,
      anafConfig.redirectUri,
    );
    if (!originCheck.allowed) {
      const initForAudit = await getInvoiceFirebase().catch(() => null);
      if (initForAudit?.ok && initForAudit.invoiceDb) {
        const adminEmailAudit =
          typeof (req as any).firebaseUser?.email === "string"
            ? String((req as any).firebaseUser.email).toLowerCase().trim()
            : "admin";
        await writeInvoiceAuditLog(initForAudit.invoiceDb, {
          action: "ANAF_OAUTH_ORIGIN_BLOCKED",
          companyCuiNormalized: target.cuiNormalized,
          series: target.series,
          entityCollection: INVOICE_COLLECTIONS.anafOAuthStates,
          entityId: target.tokenDocId,
          actorEmail: adminEmailAudit,
          outcome: "blocked",
          details: {
            detectedOrigin: originCheck.detectedOrigin,
            requiredOrigin: ANAF_ALLOWED_OAUTH_ORIGIN,
          },
        }).catch(() => undefined);
      }

      return res.status(403).json({
        success: false,
        code: "OAUTH_PRODUCTION_DOMAIN_REQUIRED",
        requiredOrigin: ANAF_ALLOWED_OAUTH_ORIGIN,
        detectedOrigin: originCheck.detectedOrigin,
        error:
          originCheck.reason ||
          `Fluxul real ANAF OAuth poate fi autorizat exclusiv din domeniul de producție ${ANAF_ALLOWED_OAUTH_ORIGIN}.`,
        timestamp: new Date().toISOString(),
      });
    }

    if (!anafConfig.configured || !anafConfig.clientId) {
      return res.status(503).json({
        success: false,
        configured: false,
        status: "unconfigured",
        statusLabel: "ANAF neconfigurat",
        companyKey: target.companyKey,
        companyCuiNormalized: target.cuiNormalized,
        redirectUri: anafConfig.redirectUri,
        encryptionKeyValid: anafConfig.encryptionKeyValid,
        encryptionKeyBytes: anafConfig.encryptionKeyBytes,
        missingEnvVars: anafConfig.missingEnvVars,
        error:
          anafConfig.configError === "ANAF neconfigurat"
            ? "ANAF neconfigurat: variabilele de mediu OAuth nu sunt încă disponibile pe server."
            : anafConfig.configError || "ANAF neconfigurat.",
        timestamp: new Date().toISOString(),
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        configured: true,
        status: "error",
        error:
          "Baza de date de facturare (optical-facturare) nu este disponibilă pentru stocarea securizată a sesiunii OAuth.",
        timestamp: new Date().toISOString(),
      });
    }

    const user = (req as any).firebaseUser;
    const adminUid = typeof user?.uid === "string" ? user.uid.trim() : "";
    const adminEmail =
      typeof user?.email === "string" ? user.email.toLowerCase().trim() : "";
    if (!adminUid || !adminEmail) {
      return res.status(403).json({
        success: false,
        configured: true,
        status: "error",
        error: "Identitatea administratorului nu a putut fi verificată.",
        timestamp: new Date().toISOString(),
      });
    }

    try {
      const state = crypto.randomBytes(32).toString("hex");
      const nonce = crypto.randomBytes(32).toString("hex");
      const stateHash = sha256HexString(state);
      const nonceHash = sha256HexString(nonce);
      const nowMs = Date.now();
      const createdAt = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + ANAF_STATE_TTL_MS).toISOString();

      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const stateRecord: AnafOAuthStateRecord = {
        stateHash,
        nonceHash,
        adminUid,
        adminEmail,
        companyKey: target.companyKey,
        companyCuiNormalized: target.cuiNormalized,
        tokenDocId: target.tokenDocId,
        redirectUri: anafConfig.redirectUri,
        createdAt,
        expiresAt,
        used: false,
        usedAt: null,
      };

      await withFirestoreTimeout(refs.anafOAuthStates.doc(stateHash).set(stateRecord));

      await writeInvoiceAuditLog(initResult.invoiceDb, {
        action: "ANAF_OAUTH_INITIATED",
        companyCuiNormalized: target.cuiNormalized,
        series: target.series,
        entityCollection: INVOICE_COLLECTIONS.anafOAuthStates,
        entityId: stateHash.slice(0, 16),
        actorEmail: adminEmail,
        outcome: "success",
        details: {
          companyKey: target.companyKey,
          tokenDocId: target.tokenDocId,
          redirectUri: anafConfig.redirectUri,
          expiresAt,
        },
      }).catch(() => undefined);

      res.setHeader(
        "Set-Cookie",
        buildAnafStateCookieHeader(nonce, Math.floor(ANAF_STATE_TTL_MS / 1000)),
      );

      const authParams = new URLSearchParams({
        response_type: "code",
        client_id: anafConfig.clientId,
        redirect_uri: anafConfig.redirectUri,
        token_content_type: "jwt",
        state,
      });
      const authorizationUrl = `${ANAF_OAUTH_AUTHORIZE_URL}?${authParams.toString()}`;

      return res.status(200).json({
        success: true,
        configured: true,
        companyKey: target.companyKey,
        companyName: target.companyName,
        companyCuiNormalized: target.cuiNormalized,
        authorizationUrl,
        url: authorizationUrl,
        redirectUri: anafConfig.redirectUri,
        expiresAt,
        timestamp: createdAt,
      });
    } catch {
      console.error("[ANAF OAuth] Inițierea fluxului OAuth a eșuat.");
      return res.status(500).json({
        success: false,
        configured: true,
        status: "error",
        error: "Nu s-a putut iniția sesiunea de autorizare ANAF OAuth.",
        timestamp: new Date().toISOString(),
      });
    }
  },
);

// 2. GET /api/anaf/callback (and trailing slash) — Receive ANAF OAuth authorization code per company
app.get(
  ["/api/anaf/callback", "/api/anaf/callback/"],
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Set-Cookie", buildAnafStateCookieHeader("", 0));

    const anafConfig = getAnafOAuthConfig();
    if (
      !anafConfig.configured ||
      !anafConfig.clientId ||
      !anafConfig.clientSecret ||
      !anafConfig.encryptionKey ||
      !anafConfig.encryptionKeyValid
    ) {
      return res
        .status(400)
        .type("html")
        .send(
          renderAnafOAuthCallbackHtml(
            false,
            "ANAF neconfigurat: variabilele de mediu OAuth nu sunt configurate complet pe server.",
          ),
        );
    }

    const oauthError =
      typeof req.query["error"] === "string" ? req.query["error"].trim() : "";
    const code = typeof req.query["code"] === "string" ? req.query["code"].trim() : "";
    const incomingState =
      typeof req.query["state"] === "string" ? req.query["state"].trim() : "";
    const cookies = parseCookieHeader(req.headers.cookie);
    const cookieNonce = cookies[ANAF_STATE_COOKIE_NAME] || "";

    if (oauthError) {
      return res
        .status(400)
        .type("html")
        .send(
          renderAnafOAuthCallbackHtml(
            false,
            "Autorizarea ANAF a fost refuzată sau anulată.",
          ),
        );
    }

    if (!code || code.length > 4096 || !incomingState || !/^[a-f0-9]{64}$/i.test(incomingState)) {
      return res
        .status(400)
        .type("html")
        .send(
          renderAnafOAuthCallbackHtml(
            false,
            "Parametrii de autorizare OAuth lipsesc sau sunt invalizi (code / state).",
          ),
        );
    }

    if (!cookieNonce || !/^[a-f0-9]{64}$/i.test(cookieNonce)) {
      return res
        .status(400)
        .type("html")
        .send(
          renderAnafOAuthCallbackHtml(
            false,
            "Sesiunea de verificare OAuth lipsește sau a expirat. Reluați conectarea din domeniul https://opicenter.vercel.app.",
          ),
        );
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res
        .status(500)
        .type("html")
        .send(
          renderAnafOAuthCallbackHtml(
            false,
            "Baza de date de facturare nu este disponibilă pentru finalizarea autorizării ANAF.",
          ),
        );
    }

    const dbInstance = initResult.invoiceDb;
    const refs = getInvoiceCollectionRefs(dbInstance);
    const stateHash = sha256HexString(incomingState);
    const actualNonceHash = sha256HexString(cookieNonce);
    const stateDocRef = refs.anafOAuthStates.doc(stateHash);

    let consumedState: {
      ok: boolean;
      adminUid?: string;
      adminEmail?: string;
      companyKey?: InvoiceCompanyKey;
      companyCuiNormalized?: string;
      tokenDocId?: string;
      redirectUri?: string;
      reason?: string;
    };

    try {
      consumedState = await withFirestoreTimeout(
        dbInstance.runTransaction(async (tx: any) => {
          const snap = await tx.get(stateDocRef);
          if (!snap.exists) {
            return { ok: false, reason: "Parametrul OAuth state este invalid sau necunoscut." };
          }
          const data = snap.data() as Partial<AnafOAuthStateRecord>;
          if (data.used === true) {
            return { ok: false, reason: "Parametrul OAuth state a fost deja utilizat." };
          }
          const expiresMs = data.expiresAt ? Date.parse(data.expiresAt) : 0;
          if (!expiresMs || expiresMs <= Date.now()) {
            tx.update(stateDocRef, { used: true, usedAt: new Date().toISOString() });
            return { ok: false, reason: "Sesiunea de autorizare OAuth a expirat." };
          }
          if (!data.adminUid || !data.adminEmail || !data.nonceHash) {
            return { ok: false, reason: "Sesiunea de autorizare OAuth este incompletă." };
          }

          const expectedBuf = Buffer.from(data.nonceHash, "utf8");
          const actualBuf = Buffer.from(actualNonceHash, "utf8");
          const nonceMatches =
            expectedBuf.length === actualBuf.length &&
            crypto.timingSafeEqual(expectedBuf, actualBuf);

          if (!nonceMatches) {
            return {
              ok: false,
              reason: "Verificarea de securitate OAuth (state/browser) a eșuat.",
            };
          }

          tx.update(stateDocRef, {
            used: true,
            usedAt: new Date().toISOString(),
          });

          const resolvedTarget = resolveAnafCompanyTarget(
            data.companyKey || data.companyCuiNormalized || "optinoe",
          );

          return {
            ok: true,
            adminUid: data.adminUid,
            adminEmail: data.adminEmail,
            companyKey: resolvedTarget.companyKey,
            companyCuiNormalized: resolvedTarget.cuiNormalized,
            tokenDocId: data.tokenDocId || resolvedTarget.tokenDocId,
            redirectUri: data.redirectUri || anafConfig.redirectUri,
          };
        }),
      );
    } catch {
      console.error("[ANAF OAuth] Validarea tranzacțională a parametrului state a eșuat.");
      return res
        .status(500)
        .type("html")
        .send(
          renderAnafOAuthCallbackHtml(
            false,
            "Eroare internă la validarea sesiunii OAuth.",
          ),
        );
    }

    if (!consumedState.ok || !consumedState.adminUid || !consumedState.adminEmail) {
      return res
        .status(400)
        .type("html")
        .send(
          renderAnafOAuthCallbackHtml(
            false,
            consumedState.reason || "Verificarea parametrului OAuth state a eșuat.",
          ),
        );
    }

    const companyTarget = resolveAnafCompanyTarget(
      consumedState.companyKey || consumedState.companyCuiNormalized || "optinoe",
    );
    const tokenDocId = consumedState.tokenDocId || companyTarget.tokenDocId;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15_000);
    try {
      const basicAuth = Buffer.from(
        `${anafConfig.clientId}:${anafConfig.clientSecret}`,
        "utf8",
      ).toString("base64");

      const tokenResponse = await fetch(ANAF_OAUTH_TOKEN_URL, {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: `Basic ${basicAuth}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: consumedState.redirectUri || anafConfig.redirectUri,
          token_content_type: "jwt",
        }),
      });

      const tokenPayload = (await tokenResponse.json().catch(() => null)) as {
        access_token?: string;
        refresh_token?: string;
        token_type?: string;
        expires_in?: number | string;
        refresh_expires_in?: number | string;
      } | null;

      if (
        !tokenResponse.ok ||
        !tokenPayload ||
        typeof tokenPayload.access_token !== "string" ||
        !tokenPayload.access_token.trim()
      ) {
        console.error(
          `[ANAF OAuth] Schimbul de cod pentru token a eșuat (HTTP ${tokenResponse.status}).`,
        );
        await writeInvoiceAuditLog(dbInstance, {
          action: "ANAF_OAUTH_CALLBACK_FAILED",
          companyCuiNormalized: companyTarget.cuiNormalized,
          series: companyTarget.series,
          entityCollection: INVOICE_COLLECTIONS.anafOAuthTokens,
          entityId: tokenDocId,
          actorEmail: consumedState.adminEmail,
          outcome: "error",
          details: { httpStatus: tokenResponse.status, companyKey: companyTarget.companyKey },
        }).catch(() => undefined);

        return res
          .status(400)
          .type("html")
          .send(
            renderAnafOAuthCallbackHtml(
              false,
              "Schimbul codului de autorizare cu serverul ANAF a eșuat. Verificați credențialele și certificatul digital.",
            ),
          );
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const parsedExpiresIn =
        typeof tokenPayload.expires_in === "number"
          ? tokenPayload.expires_in
          : typeof tokenPayload.expires_in === "string" && /^\d+$/.test(tokenPayload.expires_in)
            ? Number(tokenPayload.expires_in)
            : null;
      const expiresAt =
        parsedExpiresIn && parsedExpiresIn > 0
          ? new Date(nowMs + parsedExpiresIn * 1000).toISOString()
          : extractJwtExpirationIso(tokenPayload.access_token);

      const parsedRefreshExpiresIn =
        typeof tokenPayload.refresh_expires_in === "number"
          ? tokenPayload.refresh_expires_in
          : typeof tokenPayload.refresh_expires_in === "string" &&
              /^\d+$/.test(tokenPayload.refresh_expires_in)
            ? Number(tokenPayload.refresh_expires_in)
            : null;
      const refreshExpiresAt =
        parsedRefreshExpiresIn && parsedRefreshExpiresIn > 0
          ? new Date(nowMs + parsedRefreshExpiresIn * 1000).toISOString()
          : typeof tokenPayload.refresh_token === "string" && tokenPayload.refresh_token.trim()
            ? extractJwtExpirationIso(tokenPayload.refresh_token)
            : null;

      const encryptedAccessToken = encryptAnafTokenSecret(
        tokenPayload.access_token.trim(),
        anafConfig.encryptionKey,
      );
      const encryptedRefreshToken =
        typeof tokenPayload.refresh_token === "string" && tokenPayload.refresh_token.trim()
          ? encryptAnafTokenSecret(
              tokenPayload.refresh_token.trim(),
              anafConfig.encryptionKey,
            )
          : null;

      const tokenDoc: AnafOAuthTokenDocument = {
        id: tokenDocId,
        companyKey: companyTarget.companyKey,
        companyName: companyTarget.companyName,
        companyCuiNormalized: companyTarget.cuiNormalized,
        status: "authorized",
        tokenType:
          typeof tokenPayload.token_type === "string" && tokenPayload.token_type.trim()
            ? tokenPayload.token_type.trim()
            : "Bearer",
        redirectUri: consumedState.redirectUri || anafConfig.redirectUri,
        connectedAt: nowIso,
        updatedAt: nowIso,
        lastRefreshedAt: null,
        revokedAt: null,
        revokedByEmail: null,
        connectedByUid: consumedState.adminUid,
        connectedByEmail: consumedState.adminEmail,
        expiresAt,
        expiresInSeconds: parsedExpiresIn,
        hasRefreshToken: Boolean(encryptedRefreshToken),
        refreshExpiresAt,
        encryptedAccessToken,
        encryptedRefreshToken,
        refreshLockToken: null,
        refreshLockedUntil: null,
      };

      // Strictly writes ONLY to this company's token document — never overwrites the other company!
      await withFirestoreTimeout(
        refs.anafOAuthTokens.doc(tokenDocId).set(tokenDoc, { merge: false }),
      );

      await writeInvoiceAuditLog(dbInstance, {
        action: "ANAF_OAUTH_CONNECTED",
        companyCuiNormalized: companyTarget.cuiNormalized,
        series: companyTarget.series,
        entityCollection: INVOICE_COLLECTIONS.anafOAuthTokens,
        entityId: tokenDocId,
        actorEmail: consumedState.adminEmail,
        outcome: "success",
        details: {
          companyKey: companyTarget.companyKey,
          hasRefreshToken: tokenDoc.hasRefreshToken,
          expiresAt: tokenDoc.expiresAt,
        },
      }).catch(() => undefined);

      return res
        .status(200)
        .type("html")
        .send(
          renderAnafOAuthCallbackHtml(
            true,
            `Conectarea OAuth 2.0 ANAF pentru ${companyTarget.companyName} (CUI ${companyTarget.cuiNormalized}) a reușit. Această fereastră se va închide automat.`,
          ),
        );
    } catch {
      console.error("[ANAF OAuth] Eroare de rețea/server la schimbul token-ului ANAF.");
      return res
        .status(500)
        .type("html")
        .send(
          renderAnafOAuthCallbackHtml(
            false,
            "A apărut o eroare la comunicarea cu serverul ANAF. Reîncercați din panoul administratorului.",
          ),
        );
    } finally {
      clearTimeout(timeoutId);
    }
  },
);

// Helper to summarize one company's OAuth token document without leaking secrets
function summarizeAnafTokenDoc(
  companyTarget: AnafCompanyTarget,
  snap: any,
  legacySnap: any,
  anafConfig: AnafOAuthConfigState,
) {
  const effectiveSnap = snap?.exists ? snap : legacySnap?.exists ? legacySnap : null;
  const usedLegacyFallback = Boolean(!snap?.exists && legacySnap?.exists);

  if (!effectiveSnap) {
    return {
      companyKey: companyTarget.companyKey,
      companyName: companyTarget.companyName,
      cuiNormalized: companyTarget.cuiNormalized,
      series: companyTarget.series,
      tokenDocId: companyTarget.tokenDocId,
      connected: false,
      status: "not_connected" as const,
      statusLabel: "Neautorizat ANAF",
      tokenType: "Bearer",
      expiresAt: null,
      remainingSeconds: 0,
      refreshExpiresAt: null,
      hasRefreshToken: false,
      autoRefreshEligible: false,
      connectedAt: null,
      lastRefreshedAt: null,
      connectedByEmail: null,
      usedLegacyFallback: false,
      redirectUri: anafConfig.redirectUri,
    };
  }

  const data = effectiveSnap.data() as Partial<AnafOAuthTokenDocument>;
  const hasEncryptedToken = Boolean(
    data?.encryptedAccessToken &&
      typeof data.encryptedAccessToken.ciphertext === "string" &&
      data.encryptedAccessToken.ciphertext.length > 0,
  );
  const expiresMs = data.expiresAt ? Date.parse(data.expiresAt) : NaN;
  const nowMs = Date.now();
  const isRevoked = data.status === "revoked" || !hasEncryptedToken;
  const isExpired = !isRevoked && Number.isFinite(expiresMs) && expiresMs <= nowMs;
  const remainingSeconds =
    !isRevoked && Number.isFinite(expiresMs) && expiresMs > nowMs
      ? Math.floor((expiresMs - nowMs) / 1000)
      : 0;
  const autoRefreshEligible =
    !isRevoked &&
    Boolean(data.hasRefreshToken) &&
    (isExpired || (Number.isFinite(expiresMs) && expiresMs - nowMs <= ANAF_TOKEN_REFRESH_LEAD_MS));

  return {
    companyKey: companyTarget.companyKey,
    companyName: companyTarget.companyName,
    cuiNormalized: companyTarget.cuiNormalized,
    series: companyTarget.series,
    tokenDocId: usedLegacyFallback ? ANAF_LEGACY_TOKEN_DOC_ID : companyTarget.tokenDocId,
    connected: !isRevoked && !isExpired,
    status: isRevoked ? ("not_connected" as const) : isExpired ? ("expired" as const) : ("connected" as const),
    statusLabel: isRevoked
      ? "Neautorizat ANAF (revocat)"
      : isExpired
        ? "Token ANAF expirat"
        : usedLegacyFallback
          ? "Conectat (autorizare comună anterioară)"
          : "Conectat la ANAF",
    tokenType: data.tokenType || "Bearer",
    expiresAt: data.expiresAt || null,
    remainingSeconds,
    refreshExpiresAt: data.refreshExpiresAt || null,
    hasRefreshToken: Boolean(data.hasRefreshToken),
    autoRefreshEligible,
    connectedAt: data.connectedAt || null,
    lastRefreshedAt: data.lastRefreshedAt || null,
    connectedByEmail: data.connectedByEmail || null,
    usedLegacyFallback,
    redirectUri: data.redirectUri || anafConfig.redirectUri,
  };
}

// 3. GET /api/anaf/status — Per-company ANAF OAuth status, Base64 32-byte key, environment & production-domain guard
app.get(
  "/api/anaf/status",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const checkedAt = new Date().toISOString();
    const anafConfig = getAnafOAuthConfig();
    const originCheck = validateAnafOAuthOrigin(
      req.headers as Record<string, string | string[] | undefined>,
      anafConfig.redirectUri,
    );

    const initResult = await getInvoiceFirebase();
    const dbReady =
      initResult.ok &&
      Boolean(initResult.invoiceDb) &&
      initResult.projectId === EXPECTED_INVOICE_PROJECT_ID;

    const envSettings = dbReady
      ? await getAnafEnvironmentSettings(initResult.invoiceDb)
      : {
          id: ANAF_ENV_CONFIG_DOC_ID,
          environment: "test" as AnafEnvironment,
          realTransmissionEnabled: ANAF_REAL_TRANSMISSION_ENABLED,
          productionConfirmedAt: null,
          productionConfirmedBy: null,
          updatedAt: null,
          updatedBy: null,
        };

    const optinoeTarget = resolveAnafCompanyTarget("optinoe");
    const opticenterTarget = resolveAnafCompanyTarget("opticenter");

    const basePayload = {
      redirectUri: anafConfig.redirectUri,
      expectedRedirectUri: ANAF_PRODUCTION_CALLBACK_URL,
      requiredOAuthOrigin: ANAF_ALLOWED_OAUTH_ORIGIN,
      oauthOriginAllowed: originCheck.allowed,
      oauthOriginMessage: originCheck.allowed ? null : originCheck.reason || null,
      endpoints: {
        authorizeUrl: ANAF_OAUTH_AUTHORIZE_URL,
        tokenUrl: ANAF_OAUTH_TOKEN_URL,
        revokeUrl: ANAF_OAUTH_REVOKE_URL,
        testOauthUrl: ANAF_TEST_OAUTH_URL,
        testApiBaseUrl: ANAF_API_TEST_BASE_URL,
        prodApiBaseUrl: ANAF_API_PROD_BASE_URL,
        activeApiBaseUrl: getAnafApiBaseUrl(envSettings.environment),
      },
      encryptionKeyConfigured: Boolean((process.env["ANAF_TOKEN_ENCRYPTION_KEY"] || "").trim()),
      encryptionKeyValid: anafConfig.encryptionKeyValid,
      encryptionKeyBytes: anafConfig.encryptionKeyBytes,
      encryptionKeyError: anafConfig.encryptionKeyError || null,
      environment: envSettings.environment,
      realTransmissionEnabled: ANAF_REAL_TRANSMISSION_ENABLED,
      productionConfirmedAt: envSettings.productionConfirmedAt,
      productionConfirmedBy: envSettings.productionConfirmedBy,
      missingEnvVars: anafConfig.missingEnvVars,
      timestamp: checkedAt,
    };

    const emptyCompanies = {
      optinoe: summarizeAnafTokenDoc(optinoeTarget, null, null, anafConfig),
      opticenter: summarizeAnafTokenDoc(opticenterTarget, null, null, anafConfig),
    };

    if (!anafConfig.configured) {
      return res.status(200).json({
        success: true,
        configured: false,
        connected: false,
        status: "unconfigured",
        statusLabel: "ANAF neconfigurat",
        configError:
          anafConfig.configError && anafConfig.configError !== "ANAF neconfigurat"
            ? anafConfig.configError
            : undefined,
        expiresAt: null,
        refreshExpiresAt: null,
        hasRefreshToken: false,
        connectedAt: null,
        lastRefreshedAt: null,
        connectedByEmail: null,
        companies: emptyCompanies,
        ...basePayload,
      });
    }

    if (!dbReady) {
      return res.status(200).json({
        success: false,
        configured: true,
        connected: false,
        status: "db_unavailable",
        statusLabel: "Baza de date de facturare indisponibilă",
        expiresAt: null,
        refreshExpiresAt: null,
        hasRefreshToken: false,
        connectedAt: null,
        lastRefreshedAt: null,
        connectedByEmail: null,
        companies: emptyCompanies,
        error:
          initResult.message ||
          "Nu s-a putut verifica starea token-urilor ANAF în optical-facturare.",
        ...basePayload,
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const [optinoeSnap, opticenterSnap, legacySnap] = await Promise.all([
        withFirestoreTimeout<any>(refs.anafOAuthTokens.doc(optinoeTarget.tokenDocId).get()),
        withFirestoreTimeout<any>(refs.anafOAuthTokens.doc(opticenterTarget.tokenDocId).get()),
        withFirestoreTimeout<any>(refs.anafOAuthTokens.doc(ANAF_LEGACY_TOKEN_DOC_ID).get()),
      ]);

      const optinoeSummary = summarizeAnafTokenDoc(optinoeTarget, optinoeSnap, legacySnap, anafConfig);
      const opticenterSummary = summarizeAnafTokenDoc(opticenterTarget, opticenterSnap, legacySnap, anafConfig);

      const primarySummary = optinoeSummary.connected
        ? optinoeSummary
        : opticenterSummary.connected
          ? opticenterSummary
          : optinoeSummary.status === "expired"
            ? optinoeSummary
            : opticenterSummary;

      const anyConnected = optinoeSummary.connected || opticenterSummary.connected;
      const bothConnected = optinoeSummary.connected && opticenterSummary.connected;

      return res.status(200).json({
        success: true,
        configured: true,
        connected: anyConnected,
        status: anyConnected
          ? "connected"
          : primarySummary.status === "expired"
            ? "expired"
            : "not_connected",
        statusLabel: bothConnected
          ? "Ambele societăți conectate la ANAF"
          : optinoeSummary.connected
            ? "Conectat: Optinoe Oftalmo (Opticenter neautorizat)"
            : opticenterSummary.connected
              ? "Conectat: Opticenter Style (Optinoe neautorizat)"
              : primarySummary.statusLabel,
        tokenType: primarySummary.tokenType,
        expiresAt: primarySummary.expiresAt,
        remainingSeconds: primarySummary.remainingSeconds,
        refreshExpiresAt: primarySummary.refreshExpiresAt,
        hasRefreshToken: primarySummary.hasRefreshToken,
        autoRefreshEligible: primarySummary.autoRefreshEligible,
        connectedAt: primarySummary.connectedAt,
        lastRefreshedAt: primarySummary.lastRefreshedAt,
        connectedByEmail: primarySummary.connectedByEmail,
        companies: {
          optinoe: optinoeSummary,
          opticenter: opticenterSummary,
        },
        ...basePayload,
      });
    } catch {
      console.error("[ANAF OAuth] Citirea stării conexiunii ANAF a eșuat.");
      return res.status(500).json({
        success: false,
        configured: true,
        connected: false,
        status: "error",
        statusLabel: "Eroare verificare ANAF",
        companies: emptyCompanies,
        error: "Nu s-a putut citi starea autorizării ANAF din Firestore.",
        ...basePayload,
      });
    }
  },
);

// 4. POST /api/anaf/revoke — Revoke ANAF OAuth token strictly for the requested company without affecting the other company
app.post(
  "/api/anaf/revoke",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(10, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = ((req as any).firebaseUser?.email || "admin").toLowerCase().trim();
    const target = resolveAnafCompanyTarget(req.body?.companyKey || req.body?.cui || "optinoe");
    const anafConfig = getAnafOAuthConfig();

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) este indisponibilă.",
      });
    }

    const dbInstance = initResult.invoiceDb;
    const refs = getInvoiceCollectionRefs(dbInstance);
    let targetDocId = target.tokenDocId;
    let tokenRef = refs.anafOAuthTokens.doc(targetDocId);
    let snap = await withFirestoreTimeout<any>(tokenRef.get());

    if (!snap?.exists && req.body?.includeLegacy === true) {
      targetDocId = ANAF_LEGACY_TOKEN_DOC_ID;
      tokenRef = refs.anafOAuthTokens.doc(targetDocId);
      snap = await withFirestoreTimeout<any>(tokenRef.get());
    }

    if (!snap?.exists) {
      return res.status(200).json({
        success: true,
        revoked: true,
        remoteRevoked: false,
        companyKey: target.companyKey,
        message: `Nu exista niciun token ANAF stocat pentru ${target.companyName}.`,
      });
    }

    const data = snap.data() as Partial<AnafOAuthTokenDocument>;
    let remoteRevoked = false;
    let remoteHttpStatus: number | null = null;

    if (
      anafConfig.configured &&
      anafConfig.clientId &&
      anafConfig.clientSecret &&
      anafConfig.encryptionKey
    ) {
      const tokensToRevoke: string[] = [];
      try {
        if (data.encryptedRefreshToken?.ciphertext) {
          tokensToRevoke.push(
            decryptAnafTokenSecret(data.encryptedRefreshToken, anafConfig.encryptionKey),
          );
        }
      } catch {
        // ignore decrypt errors during revocation
      }
      try {
        if (data.encryptedAccessToken?.ciphertext) {
          tokensToRevoke.push(
            decryptAnafTokenSecret(data.encryptedAccessToken, anafConfig.encryptionKey),
          );
        }
      } catch {
        // ignore decrypt errors during revocation
      }

      if (tokensToRevoke.length > 0) {
        const basicAuth = Buffer.from(
          `${anafConfig.clientId}:${anafConfig.clientSecret}`,
          "utf8",
        ).toString("base64");
        for (const tok of tokensToRevoke) {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 12_000);
          try {
            const resp = await fetch(ANAF_OAUTH_REVOKE_URL, {
              method: "POST",
              signal: controller.signal,
              headers: {
                Authorization: `Basic ${basicAuth}`,
                "Content-Type": "application/x-www-form-urlencoded",
              },
              body: new URLSearchParams({ token: tok }),
            });
            remoteHttpStatus = resp.status;
            if (resp.ok) remoteRevoked = true;
          } catch {
            // Continue revoking locally
          } finally {
            clearTimeout(timeoutId);
          }
        }
      }
    }

    const nowIso = new Date().toISOString();
    await withFirestoreTimeout(
      tokenRef.set(
        {
          id: targetDocId,
          companyKey: target.companyKey,
          companyName: target.companyName,
          companyCuiNormalized: target.cuiNormalized,
          status: "revoked",
          updatedAt: nowIso,
          revokedAt: nowIso,
          revokedByEmail: actorEmail,
          hasRefreshToken: false,
          encryptedAccessToken: null,
          encryptedRefreshToken: null,
          refreshLockToken: null,
          refreshLockedUntil: null,
        },
        { merge: true },
      ),
    );

    await writeInvoiceAuditLog(dbInstance, {
      action: "ANAF_OAUTH_REVOKED",
      companyCuiNormalized: target.cuiNormalized,
      series: target.series,
      entityCollection: INVOICE_COLLECTIONS.anafOAuthTokens,
      entityId: targetDocId,
      actorEmail,
      outcome: "success",
      details: {
        companyKey: target.companyKey,
        remoteRevoked,
        remoteHttpStatus,
      },
    }).catch(() => undefined);

    return res.status(200).json({
      success: true,
      revoked: true,
      companyKey: target.companyKey,
      companyName: target.companyName,
      remoteRevoked,
      remoteHttpStatus,
      message: `Token-ul OAuth ANAF pentru ${target.companyName} a fost revocat și eliminat din stocarea criptată (cealaltă societate nu a fost afectată).`,
      timestamp: nowIso,
    });
  },
);

// 5. GET & POST /api/anaf/environment — Read or switch ANAF environment (TEST default vs PRODUCȚIE with explicit confirmation)
app.get(
  "/api/anaf/environment",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(30, 60_000),
  async (_req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) este indisponibilă.",
      });
    }
    const settings = await getAnafEnvironmentSettings(initResult.invoiceDb);
    return res.status(200).json({
      success: true,
      ...settings,
      apiBaseUrl: getAnafApiBaseUrl(settings.environment),
      testApiBaseUrl: ANAF_API_TEST_BASE_URL,
      prodApiBaseUrl: ANAF_API_PROD_BASE_URL,
      confirmationPhraseRequired: ANAF_PRODUCTION_CONFIRMATION_PHRASE,
    });
  },
);

app.post(
  "/api/anaf/environment",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(15, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = ((req as any).firebaseUser?.email || "admin").toLowerCase().trim();
    const rawEnv = typeof req.body?.environment === "string" ? req.body.environment.trim().toLowerCase() : "";
    if (rawEnv !== "test" && rawEnv !== "production") {
      return res.status(400).json({
        success: false,
        error: "Mediul ANAF trebuie să fie 'test' sau 'production'.",
      });
    }
    const targetEnv: AnafEnvironment = rawEnv;

    if (targetEnv === "production") {
      const confirmed = req.body?.confirmProductionActivation === true;
      const phrase =
        typeof req.body?.confirmationPhrase === "string"
          ? req.body.confirmationPhrase.trim().toUpperCase()
          : "";
      if (!confirmed || phrase !== ANAF_PRODUCTION_CONFIRMATION_PHRASE) {
        return res.status(400).json({
          success: false,
          error: `Activarea mediului PRODUCȚIE necesită confirmare explicită (confirmProductionActivation=true și fraza "${ANAF_PRODUCTION_CONFIRMATION_PHRASE}").`,
          confirmationPhraseRequired: ANAF_PRODUCTION_CONFIRMATION_PHRASE,
        });
      }
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) este indisponibilă.",
      });
    }

    const dbInstance = initResult.invoiceDb;
    const refs = getInvoiceCollectionRefs(dbInstance);
    const nowIso = new Date().toISOString();
    const updatedSettings: AnafEnvironmentSettingsDocument = {
      id: ANAF_ENV_CONFIG_DOC_ID,
      environment: targetEnv,
      realTransmissionEnabled: ANAF_REAL_TRANSMISSION_ENABLED,
      productionConfirmedAt: targetEnv === "production" ? nowIso : null,
      productionConfirmedBy: targetEnv === "production" ? actorEmail : null,
      updatedAt: nowIso,
      updatedBy: actorEmail,
    };

    await withFirestoreTimeout(
      refs.clinicConfig.doc(ANAF_ENV_CONFIG_DOC_ID).set(updatedSettings, { merge: false }),
    );

    await writeInvoiceAuditLog(dbInstance, {
      action: "ANAF_ENVIRONMENT_CHANGED",
      series: null,
      entityCollection: INVOICE_COLLECTIONS.clinicConfig,
      entityId: ANAF_ENV_CONFIG_DOC_ID,
      actorEmail,
      outcome: "success",
      details: {
        environment: targetEnv,
        realTransmissionEnabled: ANAF_REAL_TRANSMISSION_ENABLED,
      },
    }).catch(() => undefined);

    return res.status(200).json({
      success: true,
      ...updatedSettings,
      apiBaseUrl: getAnafApiBaseUrl(targetEnv),
      message:
        targetEnv === "production"
          ? "Mediul ANAF PRODUCȚIE a fost selectat pentru diagnosticare (transmiterea facturilor reale rămâne dezactivată)."
          : "Mediul ANAF TEST a fost selectat.",
    });
  },
);

// 6. POST /api/anaf/test-oauth — Separate Crypto self-test, Local Token check, and Real ANAF TestOauth call (token-scrubbed)
app.post(
  "/api/anaf/test-oauth",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(20, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = ((req as any).firebaseUser?.email || "admin").toLowerCase().trim();
    const forceRefresh = req.body?.forceRefresh === true;
    const target = resolveAnafCompanyTarget(req.body?.companyKey || req.body?.cui || "optinoe");
    const anafConfig = getAnafOAuthConfig();

    // Part 1: Cryptographic AES-256-GCM 32-byte Base64 self-test
    let cryptoSelfTest = {
      ok: false,
      keyBytes: anafConfig.encryptionKeyBytes,
      roundTripVerified: false,
      tamperDetectionVerified: false,
      error: anafConfig.encryptionKeyError || null,
    };

    const rawKey = (process.env["ANAF_TOKEN_ENCRYPTION_KEY"] || "").trim();
    const keyValidation = parseAnafBase64EncryptionKey(rawKey);
    if (keyValidation.valid) {
      try {
        const probe = `anaf-crypto-probe-${crypto.randomBytes(12).toString("hex")}`;
        const encrypted = encryptAnafTokenSecret(probe, rawKey);
        const decrypted = decryptAnafTokenSecret(encrypted, rawKey);
        const roundTripVerified = decrypted === probe;

        let tamperDetectionVerified = false;
        try {
          const tamperedTagBuf = Buffer.from(encrypted.tag, "base64");
          tamperedTagBuf[0] = tamperedTagBuf[0] ^ 0xff;
          decryptAnafTokenSecret(
            { ...encrypted, tag: tamperedTagBuf.toString("base64") },
            rawKey,
          );
        } catch {
          tamperDetectionVerified = true;
        }

        cryptoSelfTest = {
          ok: roundTripVerified && tamperDetectionVerified,
          keyBytes: 32,
          roundTripVerified,
          tamperDetectionVerified,
          error: null,
        };
      } catch {
        cryptoSelfTest = {
          ok: false,
          keyBytes: keyValidation.byteLength,
          roundTripVerified: false,
          tamperDetectionVerified: false,
          error: "Auto-testul AES-256-GCM a eșuat.",
        };
      }
    }

    const initResult = await getInvoiceFirebase();
    const dbReady =
      initResult.ok &&
      Boolean(initResult.invoiceDb) &&
      initResult.projectId === EXPECTED_INVOICE_PROJECT_ID;

    if (!anafConfig.configured) {
      if (dbReady) {
        await writeInvoiceAuditLog(initResult.invoiceDb, {
          action: "ANAF_OAUTH_TESTED",
          companyCuiNormalized: target.cuiNormalized,
          series: target.series,
          entityCollection: INVOICE_COLLECTIONS.anafOAuthTokens,
          entityId: target.tokenDocId,
          actorEmail,
          outcome: "blocked",
          details: {
            companyKey: target.companyKey,
            configured: false,
            cryptoSelfTestOk: cryptoSelfTest.ok,
            keyBytes: cryptoSelfTest.keyBytes,
          },
        }).catch(() => undefined);
      }

      const unconfiguredLocal = {
        ok: false,
        status: "unconfigured",
        refreshed: false,
        companyKey: target.companyKey,
        error: "Așteaptă credențialele reale ANAF OAuth (ANAF_CLIENT_ID / ANAF_CLIENT_SECRET).",
      };
      const unconfiguredRemote = {
        attempted: false,
        endpoint: ANAF_TEST_OAUTH_URL,
        ok: false,
        httpStatus: null as number | null,
        rawSuppressed: false,
        sanitizedResponse: null as string | null,
        message: "Apelul real către ANAF TestOauth nu a fost executat deoarece lipsesc credențialele OAuth.",
      };

      return res.status(200).json({
        success: true,
        configured: false,
        oauthReady: false,
        companyKey: target.companyKey,
        companyName: target.companyName,
        status: "unconfigured",
        message:
          "Test criptografic finalizat; credențialele ANAF OAuth nu sunt configurate încă pe server.",
        missingEnvVars: anafConfig.missingEnvVars,
        cryptoSelfTest,
        localTokenCheck: unconfiguredLocal,
        tokenCheck: unconfiguredLocal,
        anafRemoteTest: unconfiguredRemote,
        timestamp: new Date().toISOString(),
      });
    }

    if (!dbReady) {
      return res.status(503).json({
        success: false,
        configured: true,
        cryptoSelfTest,
        error: "Baza de date de facturare (optical-facturare) este indisponibilă.",
      });
    }

    // Part 2: Local token validity, decryption & optional auto-refresh for selected company
    const tokenResult = await getValidAnafAccessToken(
      initResult.invoiceDb,
      anafConfig,
      actorEmail,
      { forceRefresh, companyKey: target.companyKey, cuiNormalized: target.cuiNormalized },
    );

    const localTokenCheck = {
      ok: tokenResult.ok,
      status: tokenResult.ok ? "valid" : tokenResult.code || "error",
      companyKey: target.companyKey,
      companyName: target.companyName,
      tokenDocId: tokenResult.tokenDocId || target.tokenDocId,
      usedLegacyFallback: Boolean(tokenResult.usedLegacyFallback),
      refreshed: Boolean(tokenResult.refreshed),
      expiresAt: tokenResult.expiresAt || null,
      refreshExpiresAt: tokenResult.refreshExpiresAt || null,
      hasRefreshToken: Boolean(tokenResult.hasRefreshToken),
      error: tokenResult.ok ? null : tokenResult.error || null,
    };

    // Part 3: Real call to official ANAF TestOauth service: https://api.anaf.ro/TestOauth/jaxrs/hello?name=Opticenter
    let anafRemoteTest: {
      attempted: boolean;
      endpoint: string;
      ok: boolean;
      httpStatus: number | null;
      rawSuppressed: boolean;
      sanitizedResponse: string | null;
      message: string;
    } = {
      attempted: false,
      endpoint: ANAF_TEST_OAUTH_URL,
      ok: false,
      httpStatus: null,
      rawSuppressed: false,
      sanitizedResponse: null,
      message:
        "Apelul real către ANAF TestOauth nu a putut fi executat deoarece nu există un token local valid pentru această societate.",
    };

    if (tokenResult.ok && tokenResult.accessToken) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15_000);
      try {
        const remoteResp = await fetch(ANAF_TEST_OAUTH_URL, {
          method: "GET",
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${tokenResult.accessToken}`,
            Accept: "text/plain, application/json, */*",
          },
        });
        const remoteRaw = await remoteResp.text().catch(() => "");
        const scrubbed = sanitizeAnafRemoteResponse(remoteRaw, [tokenResult.accessToken], 320);
        const remoteOk = remoteResp.ok;

        anafRemoteTest = {
          attempted: true,
          endpoint: ANAF_TEST_OAUTH_URL,
          ok: remoteOk,
          httpStatus: remoteResp.status,
          rawSuppressed: scrubbed.rawSuppressed,
          sanitizedResponse: scrubbed.rawSuppressed ? null : scrubbed.sanitizedText,
          message: remoteOk
            ? scrubbed.rawSuppressed
              ? `Serverul ANAF TestOauth a confirmat autorizarea (HTTP ${remoteResp.status}). Răspunsul brut a fost suprimat din motive de securitate deoarece conținea token-ul de autorizare.`
              : `Serverul ANAF TestOauth a confirmat autorizarea (HTTP ${remoteResp.status}).`
            : scrubbed.rawSuppressed
              ? `Serverul ANAF TestOauth a respins cererea (HTTP ${remoteResp.status}). Răspunsul brut a fost suprimat deoarece conținea date sensibile.`
              : `Serverul ANAF TestOauth a returnat HTTP ${remoteResp.status}.`,
        };
      } catch (err: any) {
        const isTimeout = err?.name === "AbortError";
        anafRemoteTest = {
          attempted: true,
          endpoint: ANAF_TEST_OAUTH_URL,
          ok: false,
          httpStatus: 0,
          rawSuppressed: false,
          sanitizedResponse: null,
          message: isTimeout
            ? "Timeout la apelarea serviciului oficial ANAF TestOauth."
            : "Eroare de conexiune la apelarea serviciului oficial ANAF TestOauth.",
        };
      } finally {
        clearTimeout(timeoutId);
      }
    }

    const overallReady = cryptoSelfTest.ok && localTokenCheck.ok && anafRemoteTest.ok;

    await writeInvoiceAuditLog(initResult.invoiceDb, {
      action: "ANAF_OAUTH_TESTED",
      companyCuiNormalized: target.cuiNormalized,
      series: target.series,
      entityCollection: INVOICE_COLLECTIONS.anafOAuthTokens,
      entityId: tokenResult.tokenDocId || target.tokenDocId,
      actorEmail,
      outcome: overallReady ? "success" : "error",
      details: {
        companyKey: target.companyKey,
        configured: true,
        cryptoSelfTestOk: cryptoSelfTest.ok,
        localTokenOk: localTokenCheck.ok,
        refreshed: localTokenCheck.refreshed,
        remoteTestAttempted: anafRemoteTest.attempted,
        remoteTestOk: anafRemoteTest.ok,
        remoteHttpStatus: anafRemoteTest.httpStatus,
        remoteRawSuppressed: anafRemoteTest.rawSuppressed,
      },
    }).catch(() => undefined);

    return res.status(200).json({
      success: true,
      configured: true,
      oauthReady: overallReady,
      companyKey: target.companyKey,
      companyName: target.companyName,
      status: overallReady
        ? "connected"
        : localTokenCheck.ok
          ? "remote_test_failed"
          : tokenResult.code || "error",
      message: overallReady
        ? `Toate verificările OAuth au reușit pentru ${target.companyName}: criptare AES-256-GCM OK, token local valid, răspuns real ANAF TestOauth HTTP ${anafRemoteTest.httpStatus}.`
        : localTokenCheck.ok
          ? `Token-ul local pentru ${target.companyName} este valid, dar apelul real ANAF TestOauth a eșuat: ${anafRemoteTest.message}`
          : tokenResult.error || `Verificarea OAuth ANAF pentru ${target.companyName} a eșuat.`,
      cryptoSelfTest,
      localTokenCheck,
      tokenCheck: localTokenCheck,
      anafRemoteTest,
      timestamp: new Date().toISOString(),
    });
  },
);

// 7. POST /api/anaf/verify-cui — Verify ANAF SPV access for each company CUI using each company's own OAuth token
app.post(
  "/api/anaf/verify-cui",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(20, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = ((req as any).firebaseUser?.email || "admin").toLowerCase().trim();
    const anafConfig = getAnafOAuthConfig();

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) este indisponibilă.",
      });
    }

    const dbInstance = initResult.invoiceDb;
    const envSettings = await getAnafEnvironmentSettings(dbInstance);
    const requestedEnv =
      req.body?.environment === "production" || req.body?.environment === "test"
        ? (req.body.environment as AnafEnvironment)
        : envSettings.environment;

    const requestedCui = normalizeCompanyCui(req.body?.cui);
    const targetCompanies = requestedCui
      ? Object.values(INVOICE_COMPANIES_DEFAULTS).filter((c) => c.cuiNormalized === requestedCui)
      : Object.values(INVOICE_COMPANIES_DEFAULTS);

    if (targetCompanies.length === 0) {
      return res.status(400).json({
        success: false,
        error: "CUI-ul specificat nu corespunde niciunei societăți configurate (Optinoe / Opticenter).",
      });
    }

    if (!anafConfig.configured) {
      return res.status(200).json({
        success: true,
        configured: false,
        environment: requestedEnv,
        results: targetCompanies.map((c) => ({
          companyKey: c.companyKey,
          companyName: c.companyName,
          cuiNormalized: c.cuiNormalized,
          series: c.defaultSeries,
          accessible: false,
          status: "unconfigured",
          httpStatus: null,
          messageCount: 0,
          message: "ANAF neconfigurat: așteaptă credențialele OAuth reale.",
        })),
        timestamp: new Date().toISOString(),
      });
    }

    const results = [];
    for (const company of targetCompanies) {
      const tokenResult = await getValidAnafAccessToken(dbInstance, anafConfig, actorEmail, {
        companyKey: company.companyKey,
        cuiNormalized: company.cuiNormalized,
      });

      if (!tokenResult.ok || !tokenResult.accessToken) {
        results.push({
          companyKey: company.companyKey,
          companyName: company.companyName,
          cuiNormalized: company.cuiNormalized,
          series: company.defaultSeries,
          accessible: false,
          status: tokenResult.code || "not_connected",
          httpStatus: null,
          messageCount: 0,
          title: null,
          message: tokenResult.error || `Societatea ${company.companyName} nu este autorizată OAuth ANAF.`,
        });
        continue;
      }

      const check = await callAnafListaMesajeApi(
        tokenResult.accessToken,
        requestedEnv,
        company.cuiNormalized,
        1,
      );
      results.push({
        companyKey: company.companyKey,
        companyName: company.companyName,
        cuiNormalized: company.cuiNormalized,
        series: company.defaultSeries,
        accessible: check.ok,
        status: check.ok
          ? "accessible"
          : check.httpStatus === 401 || check.httpStatus === 403
            ? "unauthorized"
            : "error",
        httpStatus: check.httpStatus,
        messageCount: check.messages.length,
        title: check.title,
        message: check.ok
          ? `Acces SPV confirmat în ANAF (${requestedEnv.toUpperCase()}) pentru CUI ${company.cuiNormalized} (${check.messages.length} mesaje în ultimele 24h).`
          : check.error || `Acces respins sau răspuns nevalid pentru CUI ${company.cuiNormalized}.`,
      });

      await writeInvoiceAuditLog(dbInstance, {
        action: "ANAF_CUI_ACCESS_VERIFIED",
        companyCuiNormalized: company.cuiNormalized,
        series: company.defaultSeries,
        entityCollection: INVOICE_COLLECTIONS.clinicConfig,
        entityId: buildCompanyConfigDocId(company.cuiNormalized),
        actorEmail,
        outcome: check.ok ? "success" : "error",
        details: {
          environment: requestedEnv,
          httpStatus: check.httpStatus,
          accessible: check.ok,
          messageCount: check.messages.length,
          tokenDocId: tokenResult.tokenDocId || null,
        },
      }).catch(() => undefined);
    }

    return res.status(200).json({
      success: true,
      configured: true,
      environment: requestedEnv,
      results,
      timestamp: new Date().toISOString(),
    });
  },
);

// 8. POST /api/anaf/upload-test — Upload a TEST invoice strictly to ANAF TEST environment via persistent queue
app.post(
  "/api/anaf/upload-test",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(15, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = ((req as any).firebaseUser?.email || "admin").toLowerCase().trim();

    // HARD GUARD: Real invoices and production uploads are strictly blocked in this stage
    if (req.body?.isRealInvoice === true || req.body?.environment === "production") {
      return res.status(403).json({
        success: false,
        code: "REAL_TRANSMISSION_DISABLED",
        error:
          "Transmiterea facturilor reale și încărcarea în mediul PRODUCȚIE sunt dezactivate. Acest endpoint acceptă exclusiv facturi de test în mediul ANAF TEST.",
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) este indisponibilă.",
      });
    }

    const dbInstance = initResult.invoiceDb;
    const refs = getInvoiceCollectionRefs(dbInstance);
    const anafConfig = getAnafOAuthConfig();

    if (!anafConfig.configured) {
      return res.status(503).json({
        success: false,
        code: "ANAF_UNCONFIGURED",
        error:
          "ANAF neconfigurat: configurați variabilele de mediu ANAF_CLIENT_ID și ANAF_CLIENT_SECRET înainte de a transmite o factură de test.",
        missingEnvVars: anafConfig.missingEnvVars,
      });
    }

    // Resolve test invoice XML first so we know which company's OAuth token to use!
    const simulationId =
      typeof req.body?.simulationId === "string" ? req.body.simulationId.trim() : "";
    let invoiceId = "";
    let companyKey: InvoiceCompanyKey = "optinoe";
    let companyName = "";
    let cuiNormalized = "";
    let series: InvoiceSeriesCode = "TEST";
    let formattedNumber = "";
    let xmlContent = "";
    let xmlSha256 = "";

    if (simulationId) {
      if (!/^[A-Za-z0-9_-]{3,80}$/.test(simulationId)) {
        return res.status(400).json({
          success: false,
          error: "Identificatorul simulării este invalid.",
        });
      }
      const simSnap = await withFirestoreTimeout<any>(refs.testInvoices.doc(simulationId).get());
      if (!simSnap?.exists) {
        return res.status(404).json({
          success: false,
          error: "Factura de test (simulare) selectată nu a fost găsită în test_invoices.",
        });
      }
      const simData = simSnap.data() as Record<string, any>;
      if (simData.isTestSimulation !== true || simData.fiscalValue !== false) {
        return res.status(403).json({
          success: false,
          error: "Documentul selectat nu este marcat ca factură de test fără valoare fiscală.",
        });
      }
      invoiceId = String(simData.id || simulationId);
      companyKey = simData.companyKey === "opticenter" ? "opticenter" : "optinoe";
      companyName = String(simData.companyName || INVOICE_COMPANIES_DEFAULTS[companyKey].companyName);
      cuiNormalized = normalizeCompanyCui(String(simData.companyCuiNormalized || simData.companyCui || ""));
      series = normalizeInvoiceSeries(String(simData.series || INVOICE_COMPANIES_DEFAULTS[companyKey].defaultSeries));
      formattedNumber = String(simData.simulationNumber || invoiceId);
      xmlContent = typeof simData.xmlContent === "string" ? simData.xmlContent : "";
      if (!xmlContent && simData.storageArchive?.path && initResult.invoiceStorage) {
        const dl = await downloadInvoiceArtifactFromStorage(
          initResult.invoiceStorage,
          simData.storageArchive.path,
          simData.storageArchive.bucket,
        );
        if (dl.ok && dl.buffer) {
          xmlContent = dl.buffer.toString("utf8");
        }
      }
      if (!xmlContent) {
        return res.status(400).json({
          success: false,
          error: "Conținutul XML UBL 2.1 lipsește pentru simularea selectată.",
        });
      }
      xmlSha256 = crypto.createHash("sha256").update(xmlContent, "utf8").digest("hex");
    } else {
      // Item 9: Default quick ANAF test scenario is B2C without communicated fiscal ID (exact 13 zeros: 0000000000000)
      companyKey = req.body?.companyKey === "opticenter" ? "opticenter" : "optinoe";
      const defaults = INVOICE_COMPANIES_DEFAULTS[companyKey];
      const companyDocSnap = await withFirestoreTimeout<any>(
        refs.clinicConfig.doc(buildCompanyConfigDocId(defaults.cuiNormalized)).get(),
      ).catch(() => null);
      const companyDoc = companyDocSnap?.exists ? (companyDocSnap.data() as Record<string, any>) : null;
      const supplierCui = String(companyDoc?.cui || defaults.cui);
      const supplierSnapshot = {
        name: String(companyDoc?.companyName || defaults.companyName),
        cui: supplierCui,
        cuiNormalized: normalizeCompanyCui(supplierCui) || defaults.cuiNormalized,
        regCom: String(companyDoc?.regCom || defaults.regCom),
        address: String(companyDoc?.address || defaults.address),
        city: String(companyDoc?.city || defaults.city),
        county: String(companyDoc?.county || defaults.county),
        iban: String(companyDoc?.iban || defaults.iban),
        bank: String(companyDoc?.bank || defaults.bank),
        email: String(companyDoc?.email || defaults.email),
        phone: String(companyDoc?.phone || defaults.phone),
        vatPayer: typeof companyDoc?.vatPayer === "boolean" ? companyDoc.vatPayer : defaults.vatPayer,
        vatExemptionNote: String(companyDoc?.vatExemptionNote || defaults.vatExemptionNote),
      };
      const todayIso = new Date().toISOString().slice(0, 10);
      const nonceSuffix = crypto.randomBytes(3).toString("hex").toUpperCase();
      const simNumber = `TEST-${defaults.defaultSeries}-${todayIso.replace(/-/g, "")}-${nonceSuffix}`;

      const built = buildBackendSimulationUbl({
        simNumber,
        series: defaults.defaultSeries,
        companyKey,
        supplier: supplierSnapshot,
        documentType: "standard",
        originalInvoiceRef: null,
        issueDate: todayIso,
        dueDate: todayIso,
        paymentMethod: "Numerar",
        pricesIncludeVat: true,
        globalDiscountAmount: 0,
        notes: "TEST – FĂRĂ VALOARE FISCALĂ – Factură B2C test tehnic (identificator fiscal necomunicat: 0000000000000).",
        customer: {
          type: "pf",
          name: "PERSOANA FIZICA TEST FARA VALOARE FISCALA",
          cuiOrCnp: "0000000000000",
          regCom: "",
          address: "Str. Exemplu nr. 10",
          city: "Pitesti",
          county: "Arges",
          email: "test@example.invalid",
          phone: "0700000000",
        },
        items: [
          {
            name: "Serviciu tehnic test e-Factura B2C (fără valoare fiscală)",
            unit: "buc",
            quantity: 1,
            unitPrice: 100,
            vatRate: supplierSnapshot.vatPayer ? defaults.defaultVatRate : 0,
          },
        ],
      });

      if (!built.valid || !built.xml) {
        return res.status(400).json({
          success: false,
          error: built.errors[0] || "Generarea XML UBL 2.1 de test a eșuat.",
          errors: built.errors,
        });
      }

      invoiceId = simNumber;
      companyName = supplierSnapshot.name;
      cuiNormalized = normalizeCompanyCui(supplierSnapshot.cui);
      series = defaults.defaultSeries;
      formattedNumber = simNumber;
      xmlContent = built.xml;
      xmlSha256 = crypto.createHash("sha256").update(xmlContent, "utf8").digest("hex");

      await withFirestoreTimeout(
        refs.testInvoices.doc(simNumber).set({
          id: simNumber,
          isTestSimulation: true,
          fiscalValue: false,
          watermarkLabel: TEST_WATERMARK_LABEL,
          companyKey,
          companyName,
          companyCui: supplierSnapshot.cui,
          companyCuiNormalized: cuiNormalized,
          series,
          simulationNumber: simNumber,
          documentType: "standard",
          buyerType: "pf_b2c_0000000000000",
          issueDate: todayIso,
          dueDate: todayIso,
          totals: built.totals,
          fiscalStatus: "test_simulare",
          anafStatus: "queued_test",
          validationScope: "internal_structural_only",
          officialRoCiusValidated: false,
          xmlSha256,
          xmlContent,
          createdAt: new Date().toISOString(),
          createdBy: actorEmail,
        }),
      );
    }

    if (!isValidNormalizedCui(cuiNormalized)) {
      return res.status(400).json({
        success: false,
        error: "CUI-ul societății emitente este invalid.",
      });
    }

    // Use the OAuth token belonging specifically to this issuing company!
    const tokenResult = await getValidAnafAccessToken(dbInstance, anafConfig, actorEmail, {
      companyKey,
      cuiNormalized,
    });
    if (!tokenResult.ok || !tokenResult.accessToken) {
      return res.status(401).json({
        success: false,
        code: tokenResult.code || "NOT_CONNECTED",
        error:
          tokenResult.error ||
          `Societatea ${companyName} nu este autorizată OAuth ANAF. Conectați certificatul digital înainte de transmitere.`,
      });
    }

    // Persistent Queue + Duplicate Prevention + Strict Expired-Lock-As-Uncertain Handling (Item 7)
    const environment: AnafEnvironment = "test";
    const idempotencyKey = sha256HexString(`${environment}|${cuiNormalized}|${invoiceId}|${xmlSha256}`);
    const queueId = `q_${idempotencyKey.slice(0, 32)}`;
    const submissionId = `sub_${idempotencyKey.slice(0, 32)}`;
    const lockToken = crypto.randomBytes(16).toString("hex");
    const queueRef = refs.anafTransmissionQueue.doc(queueId);
    const submissionRef = refs.anafSubmissions.doc(submissionId);

    const lockResult = await withFirestoreTimeout<{
      acquired: boolean;
      expiredLockMarkedUncertain?: boolean;
      reason?: string;
      code?: string;
      existingQueue?: Partial<AnafTransmissionQueueDocument>;
      attemptCount?: number;
    }>(
      dbInstance.runTransaction(async (tx: any) => {
        const snap = await tx.get(queueRef);
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();

        if (snap.exists) {
          const existing = snap.data() as Partial<AnafTransmissionQueueDocument>;
          if (
            existing.status === "uploaded" ||
            existing.status === "processing" ||
            existing.status === "ok"
          ) {
            return {
              acquired: false,
              code: "DUPLICATE_PREVENTED",
              reason: `Factura de test ${formattedNumber} a fost deja încărcată în ANAF TEST (index: ${existing.uploadIndex || "indisponibil"}, stare: ${existing.status}). Retransmiterea duplicat este blocată.`,
              existingQueue: existing,
            };
          }

          const lockedUntilMs = existing.lockedUntil ? Date.parse(existing.lockedUntil) : 0;
          if (existing.inFlight === true && lockedUntilMs > nowMs) {
            return {
              acquired: false,
              code: "CONCURRENT_LOCKED",
              reason: "Există deja o transmitere activă în curs pentru această factură. Așteptați finalizarea operațiunii.",
              existingQueue: existing,
            };
          }

          // Item 7: Treat expired in_flight locks after interrupted execution as UNCERTAIN!
          // NEVER blindly re-acquire and re-upload because the interrupted upload may have succeeded at ANAF!
          if (existing.inFlight === true && lockedUntilMs <= nowMs) {
            const expiredMsg =
              "Blocaj expirat după o execuție întreruptă — situație incertă. Retransmiterea automată a fost blocată; efectuați reconcilierea înainte de orice nouă încercare.";
            tx.update(queueRef, {
              status: "uncertain_after_upload",
              inFlight: false,
              lockToken: null,
              lockedUntil: null,
              reconciliationRequired: true,
              lastErrorCode: "EXPIRED_INFLIGHT_LOCK",
              lastErrorMessage: expiredMsg,
              updatedAt: nowIso,
            });
            return {
              acquired: false,
              expiredLockMarkedUncertain: true,
              code: "RECONCILIATION_REQUIRED",
              reason: expiredMsg,
              existingQueue: {
                ...existing,
                status: "uncertain_after_upload",
                inFlight: false,
                reconciliationRequired: true,
              },
            };
          }

          if (
            existing.status === "uncertain_after_upload" ||
            existing.reconciliationRequired === true
          ) {
            return {
              acquired: false,
              code: "RECONCILIATION_REQUIRED",
              reason:
                "Ultima încercare a avut un răspuns incert sau a fost întreruptă. Retransmiterea rămâne blocată până la reconciliere concludentă.",
              existingQueue: existing,
            };
          }

          const prevAttempts = typeof existing.attemptCount === "number" ? existing.attemptCount : 0;
          const maxAttempts = typeof existing.maxAttempts === "number" ? existing.maxAttempts : ANAF_QUEUE_MAX_ATTEMPTS;
          if (prevAttempts >= maxAttempts) {
            return {
              acquired: false,
              code: "MAX_ATTEMPTS_REACHED",
              reason: `Numărul maxim de reîncercări (${maxAttempts}) a fost atins pentru această factură.`,
              existingQueue: existing,
            };
          }

          const nextAttempt = prevAttempts + 1;
          tx.update(queueRef, {
            status: "in_flight",
            inFlight: true,
            lockToken,
            lockedAt: nowIso,
            lockedUntil: new Date(nowMs + ANAF_QUEUE_LOCK_TTL_MS).toISOString(),
            attemptCount: nextAttempt,
            updatedAt: nowIso,
          });
          return { acquired: true, attemptCount: nextAttempt };
        }

        const newQueueDoc: AnafTransmissionQueueDocument = {
          id: queueId,
          idempotencyKey,
          invoiceId,
          submissionId,
          isTestInvoice: true,
          companyKey,
          companyCuiNormalized: cuiNormalized,
          series,
          formattedNumber,
          environment,
          status: "in_flight",
          inFlight: true,
          lockToken,
          lockedAt: nowIso,
          lockedUntil: new Date(nowMs + ANAF_QUEUE_LOCK_TTL_MS).toISOString(),
          attemptCount: 1,
          maxAttempts: ANAF_QUEUE_MAX_ATTEMPTS,
          nextRetryAt: null,
          xmlSha256,
          xmlContent,
          uploadIndex: null,
          downloadId: null,
          reconciliationRequired: false,
          lastReconciledAt: null,
          lastReconciliationNote: null,
          lastHttpStatus: null,
          lastErrorCode: null,
          lastErrorMessage: null,
          createdAt: nowIso,
          createdBy: actorEmail,
          updatedAt: nowIso,
        };
        tx.set(queueRef, newQueueDoc);
        return { acquired: true, attemptCount: 1 };
      }),
    );

    if (!lockResult.acquired) {
      await writeInvoiceAuditLog(dbInstance, {
        action: lockResult.expiredLockMarkedUncertain
          ? "ANAF_QUEUE_EXPIRED_LOCK_MARKED_UNCERTAIN"
          : "DUPLICATE_REQUEST_PREVENTED",
        companyCuiNormalized: cuiNormalized,
        series,
        entityCollection: INVOICE_COLLECTIONS.anafTransmissionQueue,
        entityId: queueId,
        actorEmail,
        outcome: "blocked",
        details: {
          code: lockResult.code || "BLOCKED",
          invoiceId,
          environment,
        },
      }).catch(() => undefined);

      return res.status(409).json({
        success: false,
        code: lockResult.code,
        error: lockResult.reason,
        queueId,
        submissionId,
        uploadIndex: lockResult.existingQueue?.uploadIndex || null,
        status: lockResult.existingQueue?.status || null,
      });
    }

    // Execute ANAF TEST upload
    const uploadOutcome = await executeAnafUploadHttpCall(
      tokenResult.accessToken,
      environment,
      cuiNormalized,
      xmlContent,
    );

    const finishedIso = new Date().toISOString();
    const attemptCount = lockResult.attemptCount || 1;

    let finalQueueStatus: AnafTransmissionQueueDocument["status"] = "failed";
    let finalSubStatus: AnafSubmissionDocument["status"] = "error";
    let reconciliationRequired = false;
    let nextRetryAt: string | null = null;

    if (uploadOutcome.parsed.ok && uploadOutcome.parsed.uploadIndex) {
      // IMPORTANT: HTTP 200 + index_incarcare NEVER means fiscally validated!
      // It transitions strictly to "uploaded" awaiting stareMesaj confirmation.
      finalQueueStatus = "uploaded";
      finalSubStatus = "uploaded";
    } else if (uploadOutcome.networkError || uploadOutcome.parsed.uncertain) {
      finalQueueStatus = "uncertain_after_upload";
      finalSubStatus = "uncertain_after_upload";
      reconciliationRequired = true;
      const backoffSec = 60 * Math.pow(3, Math.max(0, attemptCount - 1));
      nextRetryAt = new Date(Date.now() + backoffSec * 1000).toISOString();
    } else {
      finalQueueStatus = "failed";
      finalSubStatus = uploadOutcome.parsed.executionStatus === "1" ? "nok" : "error";
      if (attemptCount < ANAF_QUEUE_MAX_ATTEMPTS) {
        const backoffSec = 60 * Math.pow(3, Math.max(0, attemptCount - 1));
        nextRetryAt = new Date(Date.now() + backoffSec * 1000).toISOString();
      }
    }

    const submissionDoc: AnafSubmissionDocument = {
      id: submissionId,
      invoiceId,
      queueId,
      isTestInvoice: true,
      companyKey,
      companyName,
      companyCuiNormalized: cuiNormalized,
      series,
      formattedNumber,
      environment,
      status: finalSubStatus,
      uploadIndex: uploadOutcome.parsed.uploadIndex,
      downloadId: null,
      executionStatus: uploadOutcome.parsed.executionStatus,
      xmlSha256,
      lastAnafRawResponse: uploadOutcome.rawSanitized || null,
      lastCheckedAt: finishedIso,
      anafArchiveAvailable: false,
      anafArchivePath: null,
      anafArchiveBucket: null,
      errorCode: uploadOutcome.parsed.ok ? null : `HTTP_${uploadOutcome.httpStatus}`,
      errorMessage: uploadOutcome.parsed.errorMessage,
      submittedAt: finishedIso,
      submittedBy: actorEmail,
      updatedAt: finishedIso,
    };

    await withFirestoreTimeout(submissionRef.set(submissionDoc, { merge: true }));
    await withFirestoreTimeout(
      queueRef.update({
        status: finalQueueStatus,
        inFlight: false,
        lockToken: null,
        lockedUntil: null,
        uploadIndex: uploadOutcome.parsed.uploadIndex,
        reconciliationRequired,
        nextRetryAt,
        lastHttpStatus: uploadOutcome.httpStatus,
        lastErrorCode: uploadOutcome.parsed.ok ? null : `HTTP_${uploadOutcome.httpStatus}`,
        lastErrorMessage: uploadOutcome.parsed.errorMessage,
        updatedAt: finishedIso,
      }),
    );

    await writeInvoiceAuditLog(dbInstance, {
      action: "ANAF_TEST_UPLOAD_EXECUTED",
      companyCuiNormalized: cuiNormalized,
      series,
      entityCollection: INVOICE_COLLECTIONS.anafSubmissions,
      entityId: submissionId,
      actorEmail,
      outcome: uploadOutcome.parsed.ok ? "success" : "error",
      details: {
        environment,
        httpStatus: uploadOutcome.httpStatus,
        uploadIndex: uploadOutcome.parsed.uploadIndex,
        status: finalSubStatus,
        uncertain: reconciliationRequired,
        attemptCount,
      },
    }).catch(() => undefined);

    return res.status(uploadOutcome.parsed.ok ? 200 : uploadOutcome.parsed.uncertain ? 502 : 400).json({
      success: uploadOutcome.parsed.ok,
      environment,
      isTestInvoice: true,
      queueId,
      submissionId,
      invoiceId,
      formattedNumber,
      cuiNormalized,
      status: finalSubStatus,
      uploadIndex: uploadOutcome.parsed.uploadIndex,
      executionStatus: uploadOutcome.parsed.executionStatus,
      reconciliationRequired,
      validatedByAnaf: false, // NEVER validated on upload HTTP 200!
      message: uploadOutcome.parsed.ok
        ? `Factura de test ${formattedNumber} a fost încărcată în ANAF TEST (index: ${uploadOutcome.parsed.uploadIndex}). Status curent: ÎNCĂRCAT – așteaptă validarea prin stareMesaj.`
        : uploadOutcome.parsed.errorMessage || "Încărcarea facturii de test către ANAF TEST a eșuat.",
      errors: uploadOutcome.parsed.errors,
      timestamp: finishedIso,
    });
  },
);

// 9. POST /api/anaf/stare-mesaj — Query official ANAF stareMesaj & persist status + id_descarcare
app.post(
  "/api/anaf/stare-mesaj",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = ((req as any).firebaseUser?.email || "admin").toLowerCase().trim();
    const uploadIndex =
      typeof req.body?.uploadIndex === "string"
        ? req.body.uploadIndex.trim()
        : typeof req.body?.id_incarcare === "string"
          ? req.body.id_incarcare.trim()
          : "";
    const submissionId =
      typeof req.body?.submissionId === "string" ? req.body.submissionId.trim() : "";

    if (!uploadIndex || !/^\d{1,30}$/.test(uploadIndex)) {
      return res.status(400).json({
        success: false,
        error: "Introduceți un index de încărcare numeric valid (id_incarcare).",
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) este indisponibilă.",
      });
    }

    const dbInstance = initResult.invoiceDb;
    const refs = getInvoiceCollectionRefs(dbInstance);
    const anafConfig = getAnafOAuthConfig();
    if (!anafConfig.configured) {
      return res.status(503).json({
        success: false,
        error: "ANAF neconfigurat: configurați credențialele OAuth pe server.",
      });
    }

    const envSettings = await getAnafEnvironmentSettings(dbInstance);
    const environment: AnafEnvironment =
      req.body?.environment === "production" || req.body?.environment === "test"
        ? req.body.environment
        : envSettings.environment;

    // Resolve company from explicit body param or matching submission record so the right company token is used
    let tokenTargetKeyOrCui: unknown = req.body?.companyKey || req.body?.cui;
    if (!tokenTargetKeyOrCui && submissionId && /^[A-Za-z0-9_-]{3,80}$/.test(submissionId)) {
      const preSub = await withFirestoreTimeout<any>(refs.anafSubmissions.doc(submissionId).get()).catch(() => null);
      if (preSub?.exists) {
        tokenTargetKeyOrCui = preSub.data()?.companyCuiNormalized || preSub.data()?.companyKey;
      }
    }
    const stareTarget = resolveAnafCompanyTarget(tokenTargetKeyOrCui || "optinoe");
    const tokenResult = await getValidAnafAccessToken(dbInstance, anafConfig, actorEmail, {
      companyKey: stareTarget.companyKey,
      cuiNormalized: stareTarget.cuiNormalized,
    });
    if (!tokenResult.ok || !tokenResult.accessToken) {
      return res.status(401).json({
        success: false,
        error: tokenResult.error || "Neautorizat ANAF.",
      });
    }

    const result = await callAnafStareMesajApi(tokenResult.accessToken, environment, uploadIndex);
    const checkedIso = new Date().toISOString();

    // Update matching submission & queue records if present
    let updatedSubmissionId: string | null = null;
    try {
      let targetSubDoc: any = null;
      if (submissionId && /^[A-Za-z0-9_-]{3,80}$/.test(submissionId)) {
        const snap = await withFirestoreTimeout<any>(refs.anafSubmissions.doc(submissionId).get());
        if (snap?.exists) targetSubDoc = snap;
      }
      if (!targetSubDoc) {
        const querySnap = await withFirestoreTimeout<any>(
          refs.anafSubmissions.where("uploadIndex", "==", uploadIndex).limit(1).get(),
        );
        if (querySnap && !querySnap.empty) {
          targetSubDoc = querySnap.docs[0];
        }
      }

      if (targetSubDoc) {
        const subData = targetSubDoc.data() as Partial<AnafSubmissionDocument>;
        updatedSubmissionId = targetSubDoc.id;
        await withFirestoreTimeout(
          targetSubDoc.ref.update({
            status: result.parsed.mappedStatus,
            downloadId: result.parsed.downloadId || subData.downloadId || null,
            lastAnafRawResponse: result.rawSanitized || null,
            lastCheckedAt: checkedIso,
            errorCode: result.parsed.mappedStatus === "ok" || result.parsed.mappedStatus === "processing" ? null : `HTTP_${result.httpStatus}`,
            errorMessage: result.parsed.errorMessage,
            updatedAt: checkedIso,
          }),
        );
        if (subData.queueId) {
          const queueStatus =
            result.parsed.mappedStatus === "ok"
              ? "ok"
              : result.parsed.mappedStatus === "nok"
                ? "nok"
                : result.parsed.mappedStatus === "processing"
                  ? "processing"
                  : undefined;
          if (queueStatus) {
            await refs.anafTransmissionQueue
              .doc(subData.queueId)
              .update({
                status: queueStatus,
                downloadId: result.parsed.downloadId || null,
                reconciliationRequired: false,
                lastErrorMessage: result.parsed.errorMessage,
                updatedAt: checkedIso,
              })
              .catch(() => undefined);
          }
        }
      }
    } catch {
      // Non-fatal if submission sync fails
    }

    await writeInvoiceAuditLog(dbInstance, {
      action: "ANAF_STATUS_CHECKED",
      companyCuiNormalized: stareTarget.cuiNormalized,
      series: stareTarget.series,
      entityCollection: INVOICE_COLLECTIONS.anafSubmissions,
      entityId: updatedSubmissionId || uploadIndex,
      actorEmail,
      outcome: result.ok ? "success" : "error",
      details: {
        environment,
        uploadIndex,
        stareRaw: result.parsed.stareRaw,
        mappedStatus: result.parsed.mappedStatus,
        downloadId: result.parsed.downloadId,
        httpStatus: result.httpStatus,
      },
    }).catch(() => undefined);

    return res.status(result.ok ? 200 : 400).json({
      success: result.ok,
      environment,
      uploadIndex,
      stareRaw: result.parsed.stareRaw,
      status: result.parsed.mappedStatus,
      downloadId: result.parsed.downloadId,
      errors: result.parsed.errors,
      message:
        result.parsed.mappedStatus === "ok"
          ? `Factura a fost validată de ANAF (stare: ok, id_descarcare: ${result.parsed.downloadId || "indisponibil"}).`
          : result.parsed.mappedStatus === "processing"
            ? "Factura este încă în prelucrare pe serverul ANAF."
            : result.parsed.errorMessage || "Verificarea stării ANAF a returnat eroare.",
      submissionId: updatedSubmissionId,
      checkedAt: checkedIso,
    });
  },
);

// 10. GET /api/anaf/lista-mesaje — Query official ANAF listaMesajeFactura using the company's OAuth token
app.get(
  "/api/anaf/lista-mesaje",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = ((req as any).firebaseUser?.email || "admin").toLowerCase().trim();
    const cifNormalized = normalizeCompanyCui(req.query["cif"]);
    const zileRaw = Number(req.query["zile"] || 7);
    const zile = Number.isFinite(zileRaw) ? Math.min(60, Math.max(1, Math.floor(zileRaw))) : 7;

    if (!isValidNormalizedCui(cifNormalized)) {
      return res.status(400).json({
        success: false,
        error: "Parametrul cif este obligatoriu și trebuie să fie un CUI numeric valid.",
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) este indisponibilă.",
      });
    }

    const dbInstance = initResult.invoiceDb;
    const anafConfig = getAnafOAuthConfig();
    if (!anafConfig.configured) {
      return res.status(503).json({
        success: false,
        error: "ANAF neconfigurat: configurați credențialele OAuth pe server.",
      });
    }

    const envSettings = await getAnafEnvironmentSettings(dbInstance);
    const environment: AnafEnvironment =
      req.query["environment"] === "production" || req.query["environment"] === "test"
        ? (req.query["environment"] as AnafEnvironment)
        : envSettings.environment;

    const listTarget = resolveAnafCompanyTarget(cifNormalized);
    const tokenResult = await getValidAnafAccessToken(dbInstance, anafConfig, actorEmail, {
      companyKey: listTarget.companyKey,
      cuiNormalized: listTarget.cuiNormalized,
    });
    if (!tokenResult.ok || !tokenResult.accessToken) {
      return res.status(401).json({
        success: false,
        error: tokenResult.error || "Neautorizat ANAF.",
      });
    }

    const listResult = await callAnafListaMesajeApi(
      tokenResult.accessToken,
      environment,
      cifNormalized,
      zile,
    );

    await writeInvoiceAuditLog(dbInstance, {
      action: "ANAF_MESSAGES_LISTED",
      companyCuiNormalized: cifNormalized,
      series: null,
      entityCollection: INVOICE_COLLECTIONS.anafSubmissions,
      entityId: `${environment}_${cifNormalized}`,
      actorEmail,
      outcome: listResult.ok ? "success" : "error",
      details: {
        environment,
        zile,
        httpStatus: listResult.httpStatus,
        messageCount: listResult.messages.length,
      },
    }).catch(() => undefined);

    return res.status(listResult.ok ? 200 : 400).json({
      success: listResult.ok,
      environment,
      cifNormalized,
      zile,
      title: listResult.title,
      messages: listResult.messages,
      error: listResult.error,
      timestamp: new Date().toISOString(),
    });
  },
);

// 11. GET /api/anaf/descarcare — Download official ANAF ZIP archive using target company's OAuth token
app.get(
  "/api/anaf/descarcare",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(20, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = ((req as any).firebaseUser?.email || "admin").toLowerCase().trim();
    const downloadId =
      typeof req.query["id"] === "string"
        ? req.query["id"].trim()
        : typeof req.query["id_descarcare"] === "string"
          ? req.query["id_descarcare"].trim()
          : "";
    const cuiHint = normalizeCompanyCui(req.query["cif"]) || "general";

    if (!downloadId || !/^\d{1,30}$/.test(downloadId)) {
      return res.status(400).json({
        success: false,
        error: "Parametrul id (id_descarcare) trebuie să fie un identificator numeric valid.",
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) este indisponibilă.",
      });
    }

    const dbInstance = initResult.invoiceDb;
    const refs = getInvoiceCollectionRefs(dbInstance);
    const anafConfig = getAnafOAuthConfig();
    if (!anafConfig.configured) {
      return res.status(503).json({
        success: false,
        error: "ANAF neconfigurat: configurați credențialele OAuth pe server.",
      });
    }

    const envSettings = await getAnafEnvironmentSettings(dbInstance);
    const environment: AnafEnvironment =
      req.query["environment"] === "production" || req.query["environment"] === "test"
        ? (req.query["environment"] as AnafEnvironment)
        : envSettings.environment;

    const dlTarget = resolveAnafCompanyTarget(req.query["companyKey"] || req.query["cif"] || "optinoe");
    const tokenResult = await getValidAnafAccessToken(dbInstance, anafConfig, actorEmail, {
      companyKey: dlTarget.companyKey,
      cuiNormalized: dlTarget.cuiNormalized,
    });
    if (!tokenResult.ok || !tokenResult.accessToken) {
      return res.status(401).json({
        success: false,
        error: tokenResult.error || "Neautorizat ANAF.",
      });
    }

    const url = `${getAnafApiBaseUrl(environment)}descarcare?id=${encodeURIComponent(downloadId)}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25_000);

    try {
      const response = await fetch(url, {
        method: "GET",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${tokenResult.accessToken}`,
        },
      });

      const arrayBuf = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      const isZip =
        buffer.length >= 4 &&
        buffer[0] === 0x50 &&
        buffer[1] === 0x4b &&
        (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07);

      if (!response.ok || !isZip) {
        const textPreview = sanitizeAnafRawPayload(buffer.toString("utf8"), 800);
        let parsedErr = "";
        try {
          const parsed = JSON.parse(textPreview) as Record<string, unknown>;
          parsedErr = String(parsed.eroare || parsed.message || parsed.error || "");
        } catch {
          parsedErr = "";
        }
        return res.status(response.ok ? 400 : response.status).json({
          success: false,
          error:
            parsedErr ||
            `Descărcarea arhivei ANAF (id=${downloadId}) a eșuat sau nu a returnat un fișier ZIP valid (HTTP ${response.status}).`,
        });
      }

      // Archive original ANAF ZIP securely in optical-facturare Firebase Storage separated by env & CUI
      let resolvedCui = cuiHint;
      let matchingSubDoc: any = null;
      try {
        const subQuery = await withFirestoreTimeout<any>(
          refs.anafSubmissions.where("downloadId", "==", downloadId).limit(1).get(),
        );
        if (subQuery && !subQuery.empty) {
          matchingSubDoc = subQuery.docs[0];
          const sData = matchingSubDoc.data() as Partial<AnafSubmissionDocument>;
          if (sData.companyCuiNormalized) resolvedCui = sData.companyCuiNormalized;
        }
      } catch {
        // non-fatal
      }

      const safeCuiSegment = /^[0-9]{2,15}$/.test(resolvedCui) ? resolvedCui : "general";
      const archiveObjectPath = `anaf_archives/${environment}/${safeCuiSegment}/ANAF_${downloadId}.zip`;
      let archiveMeta: {
        archived: boolean;
        bucket: string | null;
        path: string;
        sha256: string;
        sizeBytes: number;
      } | null = null;

      if (initResult.invoiceStorage) {
        archiveMeta = await archiveInvoiceArtifactToStorage(
          initResult.invoiceStorage,
          archiveObjectPath,
          buffer,
          "application/zip",
          {
            anafEnvironment: environment,
            anafDownloadId: downloadId,
            companyCuiNormalized: safeCuiSegment,
          },
        );
      }

      if (matchingSubDoc && archiveMeta?.archived) {
        await matchingSubDoc.ref
          .update({
            anafArchiveAvailable: true,
            anafArchivePath: archiveMeta.path,
            anafArchiveBucket: archiveMeta.bucket,
            anafArchiveSizeBytes: archiveMeta.sizeBytes,
            anafArchiveSha256: archiveMeta.sha256,
            updatedAt: new Date().toISOString(),
          })
          .catch(() => undefined);
      }

      await writeInvoiceAuditLog(dbInstance, {
        action: "ANAF_ARCHIVE_DOWNLOADED",
        companyCuiNormalized: safeCuiSegment === "general" ? null : safeCuiSegment,
        series: null,
        entityCollection: INVOICE_COLLECTIONS.anafSubmissions,
        entityId: matchingSubDoc?.id || downloadId,
        actorEmail,
        outcome: "success",
        details: {
          environment,
          downloadId,
          sizeBytes: buffer.length,
          archivedToStorage: Boolean(archiveMeta?.archived),
        },
      }).catch(() => undefined);

      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="ANAF_${environment}_${downloadId}.zip"`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.status(200).send(buffer);
    } catch {
      return res.status(502).json({
        success: false,
        error: "Eroare de conexiune la descărcarea arhivei originale de la ANAF.",
      });
    } finally {
      clearTimeout(timeoutId);
    }
  },
);

// 12. POST /api/anaf/queue/retry — Reconcile uncertain upload via listaMesajeFactura before controlled retry
app.post(
  "/api/anaf/queue/retry",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(15, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = ((req as any).firebaseUser?.email || "admin").toLowerCase().trim();
    const queueId = typeof req.body?.queueId === "string" ? req.body.queueId.trim() : "";
    const action =
      req.body?.action === "reconcile_and_retry" ? "reconcile_and_retry" : "reconcile_only";

    if (!queueId || !/^[A-Za-z0-9_-]{3,80}$/.test(queueId)) {
      return res.status(400).json({
        success: false,
        error: "Identificatorul elementului din coadă (queueId) este invalid.",
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) este indisponibilă.",
      });
    }

    const dbInstance = initResult.invoiceDb;
    const refs = getInvoiceCollectionRefs(dbInstance);
    const queueRef = refs.anafTransmissionQueue.doc(queueId);
    const snap = await withFirestoreTimeout<any>(queueRef.get());

    if (!snap?.exists) {
      return res.status(404).json({
        success: false,
        error: "Elementul solicitat nu există în coada de transmitere ANAF.",
      });
    }

    const item = snap.data() as AnafTransmissionQueueDocument;
    // Strict isolation: never retry real invoices or production queue items while disabled
    if (!item.isTestInvoice || item.environment !== "test") {
      return res.status(403).json({
        success: false,
        error: "Retransmiterea facturilor reale / în producție este dezactivată.",
      });
    }

    if (item.status === "ok" || item.status === "uploaded" || item.status === "processing") {
      return res.status(200).json({
        success: true,
        reconciled: true,
        retried: false,
        status: item.status,
        uploadIndex: item.uploadIndex,
        message: "Factura este deja transmisă în ANAF TEST. Nu este necesară retransmiterea.",
      });
    }

    const anafConfig = getAnafOAuthConfig();
    if (!anafConfig.configured) {
      return res.status(503).json({
        success: false,
        error: "ANAF neconfigurat: credențialele OAuth lipsesc.",
      });
    }

    const tokenTarget = resolveAnafCompanyTarget(item.companyCuiNormalized || item.companyKey || "optinoe");
    const tokenResult = await getValidAnafAccessToken(dbInstance, anafConfig, actorEmail, {
      companyKey: tokenTarget.companyKey,
      cuiNormalized: tokenTarget.cuiNormalized,
    });
    if (!tokenResult.ok || !tokenResult.accessToken) {
      return res.status(401).json({
        success: false,
        error: tokenResult.error || "Neautorizat ANAF.",
      });
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // Item 7: Detect expired in_flight lock after interrupted execution and treat as UNCERTAIN!
    const existingLockUntilMs = item.lockedUntil ? Date.parse(item.lockedUntil) : 0;
    const isExpiredInFlightLock = item.inFlight === true && existingLockUntilMs <= nowMs;
    if (isExpiredInFlightLock) {
      const expiredMsg =
        "Blocaj expirat după o execuție întreruptă — situație incertă. Retransmiterea automată este blocată până la reconciliere concludentă.";
      await withFirestoreTimeout(
        queueRef.update({
          status: "uncertain_after_upload",
          inFlight: false,
          lockToken: null,
          lockedUntil: null,
          reconciliationRequired: true,
          lastErrorCode: "EXPIRED_INFLIGHT_LOCK",
          lastErrorMessage: expiredMsg,
          updatedAt: nowIso,
        }),
      );
      await writeInvoiceAuditLog(dbInstance, {
        action: "ANAF_QUEUE_EXPIRED_LOCK_MARKED_UNCERTAIN",
        companyCuiNormalized: item.companyCuiNormalized,
        series: item.series,
        entityCollection: INVOICE_COLLECTIONS.anafTransmissionQueue,
        entityId: queueId,
        actorEmail,
        outcome: "blocked",
        details: { previousStatus: item.status },
      }).catch(() => undefined);

      item.status = "uncertain_after_upload";
      item.inFlight = false;
      item.reconciliationRequired = true;
    }

    // Item 7: Strict reconciliation after uncertain upload — absence in listaMesajeFactura is NEVER proof of non-upload!
    const confirmManualSpvVerification = req.body?.confirmManualSpvVerification === true;
    const manualVerificationNote =
      typeof req.body?.manualVerificationNote === "string"
        ? req.body.manualVerificationNote.trim()
        : "";

    if (item.status === "uncertain_after_upload" || item.reconciliationRequired) {
      const listCheck = await callAnafListaMesajeApi(
        tokenResult.accessToken,
        item.environment,
        item.companyCuiNormalized,
        3,
      );

      if (!listCheck.ok) {
        return res.status(502).json({
          success: false,
          reconciled: false,
          conclusive: false,
          retried: false,
          blocked: true,
          error:
            listCheck.error ||
            "Nu s-a putut verifica lista de mesaje ANAF pentru reconciliere. Retransmiterea rămâne blocată.",
        });
      }

      const suspiciousMatch = listCheck.messages.find((m) => {
        if (item.uploadIndex && m.id_solicitare === item.uploadIndex) return true;
        if (m.detalii && item.formattedNumber && m.detalii.includes(item.formattedNumber)) return true;
        return false;
      });

      if (suspiciousMatch) {
        const matchedIndex = suspiciousMatch.id_solicitare || item.uploadIndex;
        let syncedStatus: AnafTransmissionQueueDocument["status"] = "uploaded";
        let matchedDownloadId: string | null = suspiciousMatch.id || null;

        if (matchedIndex && /^\d+$/.test(matchedIndex)) {
          const stare = await callAnafStareMesajApi(
            tokenResult.accessToken,
            item.environment,
            matchedIndex,
          );
          if (stare.ok) {
            syncedStatus =
              stare.parsed.mappedStatus === "ok"
                ? "ok"
                : stare.parsed.mappedStatus === "nok"
                  ? "nok"
                  : "processing";
            matchedDownloadId = stare.parsed.downloadId || matchedDownloadId;
          }
        }

        const note = `Reconciliere concludentă: ANAF deține deja încărcarea (id_solicitare=${matchedIndex || "N/A"}). Retransmiterea duplicat a fost oprită.`;
        await withFirestoreTimeout(
          queueRef.update({
            status: syncedStatus,
            uploadIndex: matchedIndex || null,
            downloadId: matchedDownloadId,
            reconciliationRequired: false,
            lastReconciledAt: nowIso,
            lastReconciliationNote: note,
            updatedAt: nowIso,
          }),
        );
        await refs.anafSubmissions
          .doc(item.submissionId)
          .update({
            status: syncedStatus === "uploaded" ? "uploaded" : syncedStatus,
            uploadIndex: matchedIndex || null,
            downloadId: matchedDownloadId,
            lastCheckedAt: nowIso,
            updatedAt: nowIso,
          })
          .catch(() => undefined);

        await writeInvoiceAuditLog(dbInstance, {
          action: "ANAF_QUEUE_RECONCILED",
          companyCuiNormalized: item.companyCuiNormalized,
          series: item.series,
          entityCollection: INVOICE_COLLECTIONS.anafTransmissionQueue,
          entityId: queueId,
          actorEmail,
          outcome: "success",
          details: {
            conclusive: true,
            duplicatePrevented: true,
            matchedIndex: matchedIndex || null,
            syncedStatus,
          },
        }).catch(() => undefined);

        return res.status(200).json({
          success: true,
          reconciled: true,
          conclusive: true,
          retried: false,
          duplicatePrevented: true,
          status: syncedStatus,
          uploadIndex: matchedIndex || null,
          downloadId: matchedDownloadId,
          message: note,
        });
      }

      // Absence in listaMesajeFactura is NOT proof the invoice wasn't uploaded!
      // Keep status="uncertain_after_upload" & reconciliationRequired=true UNLESS explicit manual SPV verification is confirmed.
      if (!confirmManualSpvVerification || manualVerificationNote.length < 10) {
        const inconclusiveNote = `Verificare listaMesajeFactura (${listCheck.messages.length} mesaje consultate): nu a apărut încă un mesaj pentru ${item.formattedNumber}. Absența mesajului NU dovedește că factura nu a fost încărcată — retransmiterea automată rămâne BLOCATĂ până la confirmare concludentă.`;
        await withFirestoreTimeout(
          queueRef.update({
            status: "uncertain_after_upload",
            reconciliationRequired: true,
            lastReconciledAt: nowIso,
            lastReconciliationNote: inconclusiveNote,
            updatedAt: nowIso,
          }),
        );

        await writeInvoiceAuditLog(dbInstance, {
          action: "ANAF_QUEUE_RECONCILED",
          companyCuiNormalized: item.companyCuiNormalized,
          series: item.series,
          entityCollection: INVOICE_COLLECTIONS.anafTransmissionQueue,
          entityId: queueId,
          actorEmail,
          outcome: "blocked",
          details: {
            conclusive: false,
            duplicatePrevented: true,
            messagesChecked: listCheck.messages.length,
          },
        }).catch(() => undefined);

        return res.status(200).json({
          success: true,
          reconciled: false,
          conclusive: false,
          retried: false,
          blocked: true,
          status: "uncertain_after_upload",
          message: inconclusiveNote,
        });
      }

      // Explicit admin manual override after verifying SPV portal directly (test invoices only)
      const manualNote = `Deblocare manuală confirmată de administrator (${actorEmail}) după verificarea portalului SPV: ${manualVerificationNote.slice(0, 240)}`;
      await withFirestoreTimeout(
        queueRef.update({
          status: "failed",
          reconciliationRequired: false,
          lastReconciledAt: nowIso,
          lastReconciliationNote: manualNote,
          updatedAt: nowIso,
        }),
      );
      await writeInvoiceAuditLog(dbInstance, {
        action: "ANAF_QUEUE_RECONCILED",
        companyCuiNormalized: item.companyCuiNormalized,
        series: item.series,
        entityCollection: INVOICE_COLLECTIONS.anafTransmissionQueue,
        entityId: queueId,
        actorEmail,
        outcome: "success",
        details: {
          conclusive: true,
          manualAdminOverride: true,
          note: manualVerificationNote.slice(0, 120),
        },
      }).catch(() => undefined);

      if (action === "reconcile_only") {
        return res.status(200).json({
          success: true,
          reconciled: true,
          conclusive: true,
          retried: false,
          status: "failed",
          message: `${manualNote}. Elementul de test poate fi reîncercat controlat.`,
        });
      }
    }

    if (action !== "reconcile_and_retry") {
      return res.status(200).json({
        success: true,
        reconciled: true,
        retried: false,
        status: item.status,
        message: "Elementul este pregătit pentru reîncercare controlată.",
      });
    }

    if (item.attemptCount >= item.maxAttempts) {
      return res.status(409).json({
        success: false,
        error: `Limita maximă de ${item.maxAttempts} încercări a fost atinsă.`,
      });
    }

    if (!item.xmlContent) {
      return res.status(400).json({
        success: false,
        error: "XML-ul original lipsește din coadă; nu se poate reîncerca transmiterea.",
      });
    }

    // Lock and execute controlled retry (strictly blocking uncertain or expired in_flight locks!)
    const retryLock = crypto.randomBytes(16).toString("hex");
    const lockedResult = await withFirestoreTimeout<{ ok: boolean; reason?: string }>(
      dbInstance.runTransaction(async (tx: any) => {
        const fresh = await tx.get(queueRef);
        if (!fresh.exists) return { ok: false, reason: "Element inexistent." };
        const d = fresh.data() as AnafTransmissionQueueDocument;
        const lockUntilMs = d.lockedUntil ? Date.parse(d.lockedUntil) : 0;
        const txNow = Date.now();
        const txNowIso = new Date(txNow).toISOString();
        if (d.inFlight && lockUntilMs > txNow) {
          return { ok: false, reason: "Transmiterea este deja activă în curs." };
        }
        if (d.inFlight && lockUntilMs <= txNow) {
          tx.update(queueRef, {
            status: "uncertain_after_upload",
            inFlight: false,
            lockToken: null,
            lockedUntil: null,
            reconciliationRequired: true,
            lastErrorCode: "EXPIRED_INFLIGHT_LOCK",
            lastErrorMessage: "Blocaj expirat detectat la reîncercare — marcat incert.",
            updatedAt: txNowIso,
          });
          return {
            ok: false,
            reason: "Blocaj expirat după o execuție întreruptă — marcat incert și blocat până la reconciliere.",
          };
        }
        if (d.status === "uncertain_after_upload" || d.reconciliationRequired) {
          return {
            ok: false,
            reason: "Elementul este în stare incertă și necesită reconciliere concludentă înainte de retransmitere.",
          };
        }
        if (d.status === "uploaded" || d.status === "processing" || d.status === "ok") {
          return { ok: false, reason: "Factura este deja transmisă în ANAF." };
        }
        tx.update(queueRef, {
          status: "in_flight",
          inFlight: true,
          lockToken: retryLock,
          lockedAt: txNowIso,
          lockedUntil: new Date(txNow + ANAF_QUEUE_LOCK_TTL_MS).toISOString(),
          attemptCount: (d.attemptCount || 0) + 1,
          updatedAt: txNowIso,
        });
        return { ok: true };
      }),
    );

    if (!lockedResult.ok) {
      return res.status(409).json({
        success: false,
        error: lockedResult.reason || "Transmiterea este blocată sau deja finalizată.",
      });
    }

    const retryOutcome = await executeAnafUploadHttpCall(
      tokenResult.accessToken,
      item.environment,
      item.companyCuiNormalized,
      item.xmlContent,
    );
    const doneIso = new Date().toISOString();
    const finalStatus: AnafTransmissionQueueDocument["status"] =
      retryOutcome.parsed.ok && retryOutcome.parsed.uploadIndex
        ? "uploaded"
        : retryOutcome.networkError || retryOutcome.parsed.uncertain
          ? "uncertain_after_upload"
          : "failed";

    await withFirestoreTimeout(
      queueRef.update({
        status: finalStatus,
        inFlight: false,
        lockToken: null,
        lockedUntil: null,
        uploadIndex: retryOutcome.parsed.uploadIndex || null,
        reconciliationRequired: finalStatus === "uncertain_after_upload",
        lastHttpStatus: retryOutcome.httpStatus,
        lastErrorMessage: retryOutcome.parsed.errorMessage,
        updatedAt: doneIso,
      }),
    );

    await refs.anafSubmissions
      .doc(item.submissionId)
      .update({
        status:
          finalStatus === "uploaded"
            ? "uploaded"
            : finalStatus === "uncertain_after_upload"
              ? "uncertain_after_upload"
              : "error",
        uploadIndex: retryOutcome.parsed.uploadIndex || null,
        lastAnafRawResponse: retryOutcome.rawSanitized || null,
        lastCheckedAt: doneIso,
        errorMessage: retryOutcome.parsed.errorMessage,
        updatedAt: doneIso,
      })
      .catch(() => undefined);

    await writeInvoiceAuditLog(dbInstance, {
      action: "ANAF_QUEUE_RETRIED",
      companyCuiNormalized: item.companyCuiNormalized,
      series: item.series,
      entityCollection: INVOICE_COLLECTIONS.anafTransmissionQueue,
      entityId: queueId,
      actorEmail,
      outcome: retryOutcome.parsed.ok ? "success" : "error",
      details: {
        finalStatus,
        uploadIndex: retryOutcome.parsed.uploadIndex,
        httpStatus: retryOutcome.httpStatus,
      },
    }).catch(() => undefined);

    return res.status(retryOutcome.parsed.ok ? 200 : 400).json({
      success: retryOutcome.parsed.ok,
      reconciled: true,
      retried: true,
      status: finalStatus,
      uploadIndex: retryOutcome.parsed.uploadIndex,
      message: retryOutcome.parsed.ok
        ? `Reîncercarea a reușit (index ANAF TEST: ${retryOutcome.parsed.uploadIndex}). Verificați validarea prin stareMesaj.`
        : retryOutcome.parsed.errorMessage || "Reîncercarea transmiterii a eșuat.",
    });
  },
);

// 13. GET /api/anaf/operations — Fetch ANAF submissions, transmission queue, audit/error history & test simulations
app.get(
  "/api/anaf/operations",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(30, 60_000),
  async (_req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) este indisponibilă.",
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const [subSnap, queueSnap, auditSnap, simSnap] = await Promise.all([
        withFirestoreTimeout<any>(refs.anafSubmissions.limit(40).get()),
        withFirestoreTimeout<any>(refs.anafTransmissionQueue.limit(40).get()),
        withFirestoreTimeout<any>(refs.invoiceAuditLogs.limit(80).get()),
        withFirestoreTimeout<any>(refs.testInvoices.limit(25).get()),
      ]);

      const submissions = (subSnap?.docs || [])
        .map((d: any) => {
          const data = d.data() as AnafSubmissionDocument;
          return {
            ...data,
            id: d.id,
            lastAnafRawResponse: data.lastAnafRawResponse
              ? sanitizeAnafRawPayload(data.lastAnafRawResponse, 600)
              : null,
          };
        })
        .sort((a: any, b: any) =>
          String(b.updatedAt || b.submittedAt || "").localeCompare(
            String(a.updatedAt || a.submittedAt || ""),
          ),
        );

      const queue = (queueSnap?.docs || [])
        .map((d: any) => {
          const data = d.data() as AnafTransmissionQueueDocument;
          const { xmlContent: _omitXml, lockToken: _omitLock, ...safeItem } = data;
          return { ...safeItem, id: d.id };
        })
        .sort((a: any, b: any) =>
          String(b.updatedAt || b.createdAt || "").localeCompare(
            String(a.updatedAt || a.createdAt || ""),
          ),
        );

      const auditLogs = (auditSnap?.docs || [])
        .map((d: any) => ({ ...(d.data() as InvoiceAuditLogDocument), id: d.id }))
        .filter(
          (log: InvoiceAuditLogDocument) =>
            String(log.action || "").startsWith("ANAF_") ||
            log.action === "DUPLICATE_REQUEST_PREVENTED",
        )
        .sort((a: any, b: any) =>
          String(b.createdAt || "").localeCompare(String(a.createdAt || "")),
        )
        .slice(0, 40);

      const testSimulations = (simSnap?.docs || [])
        .map((d: any) => {
          const s = d.data() as Record<string, any>;
          return {
            id: d.id,
            simulationNumber: s.simulationNumber || d.id,
            companyKey: s.companyKey || "optinoe",
            companyName: s.companyName || "",
            companyCuiNormalized: s.companyCuiNormalized || "",
            series: s.series || "",
            issueDate: s.issueDate || "",
            grossTotal: s.totals?.grandTotal ?? s.totals?.grossTotal ?? null,
            externallyValidatedRoCius: Boolean(s.externallyValidatedRoCius),
            officialRoCiusValidated: Boolean(s.officialRoCiusValidated),
            createdAt: s.createdAt || "",
          };
        })
        .sort((a: any, b: any) =>
          String(b.createdAt || "").localeCompare(String(a.createdAt || "")),
        );

      return res.status(200).json({
        success: true,
        submissions,
        queue,
        auditLogs,
        testSimulations,
        timestamp: new Date().toISOString(),
      });
    } catch {
      return res.status(500).json({
        success: false,
        error: "Nu s-a putut încărca istoricul operațiunilor ANAF.",
      });
    }
  },
);

// ============================================================================
// Contabil (Accountant) Read-Only Facturare Authentication & SPV Data Access
// ============================================================================
// Strictly limited to pre-authenticated email p.mary57@yahoo.com.
// Password hash is read strictly from server environment variable CONTABIL_PASSWORD_HASH
// Format: pbkdf2_sha256$<iterations>$<salt>$<hex>
// ============================================================================

const AUTHORIZED_ACCOUNTANT_EMAIL = "p.mary57@yahoo.com";
const CONTABIL_AUTH_CONFIG_DOC_ID = "contabil_auth";

function getConfiguredContabilPasswordHash(): string {
  return String(process.env.CONTABIL_PASSWORD_HASH || "")
    .trim()
    .replace(/^["']|["']$/g, "");
}

function isValidPbkdf2HashFormat(rawHash: string): boolean {
  const parts = rawHash.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = parseInt(parts[1], 10);
  const salt = parts[2];
  const expectedHex = parts[3];
  return (
    Number.isFinite(iterations) &&
    iterations >= 10_000 &&
    salt.length >= 8 &&
    expectedHex.length === 64 &&
    /^[a-f0-9]+$/i.test(expectedHex)
  );
}

function hashContabilPasswordPbkdf2(plainPassword: string): string {
  const iterations = 100_000;
  const salt = crypto.randomBytes(16).toString("hex");
  const derivedHex = crypto.pbkdf2Sync(plainPassword, salt, iterations, 32, "sha256").toString("hex");
  return `pbkdf2_sha256$${iterations}$${salt}$${derivedHex}`;
}

async function loadEffectiveContabilPasswordHash(): Promise<{
  hash: string;
  source: "database" | "env" | "none";
  updatedAt?: string | null;
  updatedBy?: string | null;
  dbAvailable: boolean;
}> {
  let dbAvailable = false;
  try {
    const initResult = await getInvoiceFirebase();
    if (
      initResult.ok &&
      initResult.invoiceDb &&
      initResult.projectId === EXPECTED_INVOICE_PROJECT_ID
    ) {
      dbAvailable = true;
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const snap = await withFirestoreTimeout<any>(
        refs.clinicConfig.doc(CONTABIL_AUTH_CONFIG_DOC_ID).get(),
      );
      if (snap?.exists) {
        const d = snap.data() || {};
        const dbHash = typeof d.passHash === "string" ? d.passHash.trim() : "";
        if (dbHash && isValidPbkdf2HashFormat(dbHash)) {
          return {
            hash: dbHash,
            source: "database",
            updatedAt: typeof d.updatedAt === "string" ? d.updatedAt : null,
            updatedBy: typeof d.updatedBy === "string" ? d.updatedBy : null,
            dbAvailable,
          };
        }
      }
    }
  } catch {
    // Fall back to environment variable if secondary DB read fails
  }

  const envHash = getConfiguredContabilPasswordHash();
  if (envHash) {
    if (!isValidPbkdf2HashFormat(envHash)) {
      console.warn(
        "[ContabilAuth] Variabila CONTABIL_PASSWORD_HASH este setată, dar formatul este invalid (așteptat pbkdf2_sha256$100000$<salt>$<64 hex>).",
      );
    }
    return { hash: envHash, source: "env", updatedAt: null, updatedBy: null, dbAvailable };
  }

  return { hash: "", source: "none", updatedAt: null, updatedBy: null, dbAvailable };
}

const contabilLoginAttempts = new Map<
  string,
  { failures: number; lockedUntil: number; updatedAt: number }
>();

function verifyContabilPasswordAgainstHash(rawPassword: unknown, storedHash: string): boolean {
  if (!storedHash || !isValidPbkdf2HashFormat(storedHash)) return false;
  if (typeof rawPassword !== "string") return false;
  const trimmed = rawPassword.trim();
  if (!trimmed || trimmed.length > 128) return false;

  const parts = storedHash.split("$");
  const iterations = parseInt(parts[1], 10);
  const salt = parts[2];
  const expectedHex = parts[3];

  try {
    const derived = crypto.pbkdf2Sync(trimmed, salt, iterations, 32, "sha256");
    const expected = Buffer.from(expectedHex, "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

app.get(
  "/api/contabil/password-status",
  requireClinicOriginAndHeader,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(30, 60_000),
  async (_req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const info = await loadEffectiveContabilPasswordHash();
    return res.status(200).json({
      success: true,
      configured: Boolean(info.hash && isValidPbkdf2HashFormat(info.hash)),
      source: info.source,
      validFormat: info.hash ? isValidPbkdf2HashFormat(info.hash) : false,
      updatedAt: info.updatedAt || null,
      updatedBy: info.updatedBy || null,
      dbAvailable: info.dbAvailable,
    });
  },
);

app.post(
  "/api/contabil/set-password",
  requireClinicOriginAndHeader,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(15, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const fbUser = (req as any).firebaseUser;
    const actorEmail =
      typeof fbUser?.email === "string" ? fbUser.email.toLowerCase().trim() : "admin";
    const rawNewPassword = (req.body as any)?.newPassword;
    const newPassword = typeof rawNewPassword === "string" ? rawNewPassword.trim() : "";

    if (!newPassword || newPassword.length < 4 || newPassword.length > 128) {
      return res.status(400).json({
        success: false,
        error: "Parola contabilului trebuie să aibă între 4 și 128 de caractere.",
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date optical-facturare nu este disponibilă pentru salvarea parolei de contabil.",
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const passHash = hashContabilPasswordPbkdf2(newPassword);
      const nowIso = new Date().toISOString();
      await withFirestoreTimeout(
        refs.clinicConfig.doc(CONTABIL_AUTH_CONFIG_DOC_ID).set({
          type: "contabil_auth",
          accountEmail: AUTHORIZED_ACCOUNTANT_EMAIL,
          passHash,
          updatedAt: nowIso,
          updatedBy: actorEmail,
        }),
      );
      await writeInvoiceAuditLog(initResult.invoiceDb, {
        action: "FISCAL_CONFIG_UPDATED",
        companyCuiNormalized: null,
        series: null,
        entityCollection: INVOICE_COLLECTIONS.clinicConfig,
        entityId: CONTABIL_AUTH_CONFIG_DOC_ID,
        actorEmail,
        outcome: "success",
        details: { change: "contabil_password_updated" },
      }).catch(() => undefined);

      // Clear any previous temporary lockout so the new password works immediately
      contabilLoginAttempts.clear();

      return res.status(200).json({
        success: true,
        source: "database",
        updatedAt: nowIso,
        updatedBy: actorEmail,
        message: "Parola utilizatorului Contabil a fost actualizată în siguranță.",
      });
    } catch {
      return res.status(500).json({
        success: false,
        error: "Nu s-a putut salva noua parolă pentru utilizatorul Contabil.",
      });
    }
  },
);

app.post(
  "/api/contabil/login",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  createRateLimiter(20, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

    const fbUser = (req as any).firebaseUser;
    const email =
      typeof fbUser?.email === "string" ? fbUser.email.toLowerCase().trim() : "";
    const isEmailVerified = fbUser?.claims?.email_verified === true;

    const isAllowedForContabil =
      email === AUTHORIZED_ACCOUNTANT_EMAIL || email === "alibabamosu@gmail.com";

    if (!isEmailVerified || !isAllowedForContabil) {
      return res.status(403).json({
        success: false,
        authorized: false,
        error: `Acces refuzat: utilizatorul contabil se poate conecta exclusiv cu adresele ${AUTHORIZED_ACCOUNTANT_EMAIL} sau alibabamosu@gmail.com.`,
      });
    }

    const now = Date.now();
    if (contabilLoginAttempts.size > 300) {
      for (const [k, v] of contabilLoginAttempts.entries()) {
        if (now - v.updatedAt > 15 * 60_000) {
          contabilLoginAttempts.delete(k);
        }
      }
    }

    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const attemptKey = `${fbUser.uid || email}|${ip}`;
    const existing = contabilLoginAttempts.get(attemptKey);
    if (existing && existing.lockedUntil > now) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((existing.lockedUntil - now) / 1000),
      );
      return res.status(429).json({
        success: false,
        authorized: false,
        locked: true,
        retryAfterSeconds,
        error: `Prea multe încercări eșuate. Încercați din nou în ${retryAfterSeconds} secunde.`,
      });
    }

    const effective = await loadEffectiveContabilPasswordHash();
    if (!effective.hash) {
      return res.status(503).json({
        success: false,
        authorized: false,
        error: "Parola pentru portalul contabil nu este configurată încă. Setați-o din Setări Administrator → Gestiune Utilizatori → Contabil.",
      });
    }

    if (!isValidPbkdf2HashFormat(effective.hash)) {
      return res.status(503).json({
        success: false,
        authorized: false,
        error: "Formatul hash-ului CONTABIL_PASSWORD_HASH este invalid. Setați o parolă nouă din Setări Administrator → Gestiune Utilizatori → Contabil.",
      });
    }

    const password = (req.body as any)?.password;
    if (!verifyContabilPasswordAgainstHash(password, effective.hash)) {
      const failures = (existing?.failures || 0) + 1;
      const maxAttempts = 5;
      if (failures >= maxAttempts) {
        const lockoutMs = 2 * 60_000;
        contabilLoginAttempts.set(attemptKey, {
          failures: 0,
          lockedUntil: now + lockoutMs,
          updatedAt: now,
        });
        return res.status(429).json({
          success: false,
          authorized: false,
          locked: true,
          retryAfterSeconds: Math.ceil(lockoutMs / 1000),
          error: "Prea multe încercări eșuate. Acces blocat temporar pentru 2 minute.",
        });
      }

      contabilLoginAttempts.set(attemptKey, {
        failures,
        lockedUntil: 0,
        updatedAt: now,
      });
      const remainingAttempts = maxAttempts - failures;
      return res.status(401).json({
        success: false,
        authorized: false,
        remainingAttempts,
        error: `Parolă incorectă! Mai aveți ${remainingAttempts} încercări.`,
      });
    }

    contabilLoginAttempts.delete(attemptKey);
    return res.status(200).json({
      success: true,
      authorized: true,
      role: "contabil",
      email,
    });
  },
);

app.get(
  "/api/contabil/spv-data",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const checkedAt = new Date().toISOString();

    const fbUser = (req as any).firebaseUser;
    const email =
      typeof fbUser?.email === "string" ? fbUser.email.toLowerCase().trim() : "";
    const isEmailVerified = fbUser?.claims?.email_verified === true;
    const isAccountant = email === AUTHORIZED_ACCOUNTANT_EMAIL;
    const isClinicAdmin =
      email === "alibabamosu@gmail.com" ||
      fbUser?.claims?.admin === true ||
      fbUser?.claims?.role === "admin";

    if (!isEmailVerified || (!isAccountant && !isClinicAdmin)) {
      return res.status(403).json({
        success: false,
        error: "Acces interzis: această resursă este disponibilă exclusiv pentru contabilitate și administrator.",
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(200).json({
        success: true,
        spvConfigured: false,
        projectId: null,
        submissions: [],
        invoiceDbInvoices: [],
        checkedAt,
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const [submissionsSnap, invoicesSnap] = await Promise.all([
        withFirestoreTimeout<any>(refs.anafSubmissions.limit(500).get()),
        withFirestoreTimeout<any>(refs.invoices.limit(500).get()),
      ]);

      const submissions = (submissionsSnap?.docs || []).map((docSnap: any) => {
        const d = docSnap.data() || {};
        return {
          id: docSnap.id,
          invoiceId: typeof d.invoiceId === "string" ? d.invoiceId : null,
          series: typeof d.series === "string" ? d.series : null,
          formattedNumber:
            typeof d.formattedNumber === "string"
              ? d.formattedNumber
              : typeof d.invoiceNumberFormatted === "string"
                ? d.invoiceNumberFormatted
                : null,
          status: typeof d.status === "string" ? d.status : "queued",
          uploadIndex:
            typeof d.uploadIndex === "string" || typeof d.uploadIndex === "number"
              ? String(d.uploadIndex)
              : null,
          downloadId:
            typeof d.downloadId === "string" || typeof d.downloadId === "number"
              ? String(d.downloadId)
              : null,
          environment: typeof d.environment === "string" ? d.environment : null,
          submittedAt:
            typeof d.submittedAt === "string"
              ? d.submittedAt
              : typeof d.createdAt === "string"
                ? d.createdAt
                : null,
          updatedAt: typeof d.updatedAt === "string" ? d.updatedAt : null,
          errorMessage: typeof d.errorMessage === "string" ? d.errorMessage : null,
          xmlContent:
            typeof d.xmlContent === "string"
              ? d.xmlContent
              : typeof d.ublXml === "string"
                ? d.ublXml
                : null,
        };
      });

      const invoiceDbInvoices = (invoicesSnap?.docs || []).map((docSnap: any) => {
        const d = docSnap.data() || {};
        return {
          id: docSnap.id,
          moduleType: d.moduleType === "medical" ? "medical" : "optical",
          series: typeof d.series === "string" ? d.series : "",
          number: typeof d.number === "number" ? d.number : 0,
          invoiceNumberFormatted:
            typeof d.formattedNumber === "string"
              ? d.formattedNumber
              : typeof d.invoiceNumberFormatted === "string"
                ? d.invoiceNumberFormatted
                : docSnap.id,
          issueDate: typeof d.issueDate === "string" ? d.issueDate : "",
          dueDate: typeof d.dueDate === "string" ? d.dueDate : "",
          supplier: d.supplier || null,
          clientType: d.clientType === "pj" ? "pj" : "pf",
          clientName: typeof d.clientName === "string" ? d.clientName : "",
          clientCuiOrCnp:
            typeof d.clientCuiOrCnp === "string" ? d.clientCuiOrCnp : "",
          clientRegCom: typeof d.clientRegCom === "string" ? d.clientRegCom : "",
          clientAddress: typeof d.clientAddress === "string" ? d.clientAddress : "",
          clientPhone: typeof d.clientPhone === "string" ? d.clientPhone : "",
          clientEmail: typeof d.clientEmail === "string" ? d.clientEmail : "",
          items: Array.isArray(d.items) ? d.items : [],
          pricesIncludeVat: Boolean(d.pricesIncludeVat),
          subtotalNet: typeof d.subtotalNet === "number" ? d.subtotalNet : 0,
          totalVat: typeof d.totalVat === "number" ? d.totalVat : 0,
          grandTotal: typeof d.grandTotal === "number" ? d.grandTotal : 0,
          vatBreakdown: Array.isArray(d.vatBreakdown) ? d.vatBreakdown : [],
          paymentMethod:
            typeof d.paymentMethod === "string" ? d.paymentMethod : "Numerar",
          status:
            d.status === "incasata" || d.status === "anulata" ? d.status : "emisa",
          notes: typeof d.notes === "string" ? d.notes : "",
          spvStatus: typeof d.spvStatus === "string" ? d.spvStatus : d.anafStatus || null,
          anafStatus: typeof d.anafStatus === "string" ? d.anafStatus : null,
          spvUploadIndex:
            typeof d.spvUploadIndex === "string" || typeof d.uploadIndex === "string"
              ? String(d.spvUploadIndex || d.uploadIndex)
              : null,
          spvDownloadId:
            typeof d.spvDownloadId === "string" || typeof d.downloadId === "string"
              ? String(d.spvDownloadId || d.downloadId)
              : null,
          spvSentAt:
            typeof d.spvSentAt === "string"
              ? d.spvSentAt
              : typeof d.anafSubmittedAt === "string"
                ? d.anafSubmittedAt
                : null,
          spvXml:
            typeof d.spvXml === "string"
              ? d.spvXml
              : typeof d.xmlContent === "string"
                ? d.xmlContent
                : null,
          spvErrorMessage:
            typeof d.spvErrorMessage === "string" ? d.spvErrorMessage : null,
          createdBy: typeof d.createdBy === "string" ? d.createdBy : "",
          createdAt: typeof d.createdAt === "string" ? d.createdAt : "",
          updatedAt: typeof d.updatedAt === "string" ? d.updatedAt : "",
        };
      });

      return res.status(200).json({
        success: true,
        spvConfigured: true,
        projectId: EXPECTED_INVOICE_PROJECT_ID,
        submissions,
        invoiceDbInvoices,
        checkedAt,
      });
    } catch {
      console.error("[Contabil SPV] Eroare la citirea datelor SPV din optical-facturare.");
      return res.status(200).json({
        success: true,
        spvConfigured: true,
        projectId: EXPECTED_INVOICE_PROJECT_ID,
        submissions: [],
        invoiceDbInvoices: [],
        warning: "Nu s-au putut încărca datele SPV suplimentare din optical-facturare.",
        checkedAt,
      });
    }
  },
);

// ============================================================================
// Secondary Firebase (optical-facturare) Storage Archiving, RO_CIUS UBL 2.1,
// Admin Simulation Mode (TEST), Invoice Monitoring & Archive Download APIs
// Strictly self-contained (zero relative local imports for Vercel ESM).
// ============================================================================

const RO_CIUS_CUSTOMIZATION_ID =
  "urn:cen.eu:en16931:2017#compliant#urn:efactura.mfinante.ro:CIUS-RO:1.0.1";
const TEST_WATERMARK_LABEL = "TEST – FĂRĂ VALOARE FISCALĂ";

const BACKEND_MEDICAL_PII_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "Diagnostic medical", regex: /\b(diagnostic|diagnostice|dg\.|dgn\.)\b/i },
  { label: "Cod diagnostic CIM-10", regex: /\b[A-Z]\d{2}(?:\.\d{1,2})?\b/ },
  {
    label: "Afecțiune oftalmologică",
    regex:
      /\b(glaucom|cataract[aă]|miopie|hipermetropie|astigmatism|prezbiopie|conjunctivit[aă]|keratit[aă]|blefarit[aă]|strabism|ambliopie|retinopatie|maculopatie|dezlipire\s+de\s+retin[aă]|pterigion|uveit[aă]|nevrit[aă]|ulcer\s+cornean|keratoconus)\b/i,
  },
  {
    label: "Date clinice oftalmologice (dioptrii/acuitate/TIO)",
    regex:
      /\b(acuitate\s+vizual[aă]|tensiune\s+intraocular[aă]|tio\b|fund\s+de\s+ochi|biomicroscopie|refractometrie|dioptri[ie]|sfer[aă]\s*[+-]?\d|cilindru\s*[+-]?\d|ax\s*\d{1,3}\s*°?|dp\s*\d{2}\s*mm|od\s*[:=]\s*[+-]?\d|os\s*[:=]\s*[+-]?\d)\b/i,
  },
  {
    label: "Tratament / prescripție medicală",
    regex:
      /\b(tratament\s+medicamentos|re[tț]et[aă]\s+medical[aă]|anamnez[aă]|epicriz[aă]|simptom|simptome|patologie|antecedente\s+medicale)\b/i,
  },
];

function detectBackendMedicalPii(text: string): string[] {
  if (!text || !text.trim()) return [];
  const found: string[] = [];
  for (const p of BACKEND_MEDICAL_PII_PATTERNS) {
    if (p.regex.test(text)) {
      found.push(p.label);
    }
  }
  return Array.from(new Set(found));
}

function roundFiscalMoney(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

function escapeBackendXml(val: unknown): string {
  if (val === null || val === undefined) return "";
  return String(val)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function stripDiacriticsBackend(str: string): string {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function resolveRoCountyIsoBackend(county?: string, address?: string): string {
  const norm = stripDiacriticsBackend(`${county || ""} ${address || ""}`).toLowerCase();
  const map: Array<[string, string]> = [
    ["arges", "RO-AG"],
    ["pitesti", "RO-AG"],
    ["bucuresti", "RO-B"],
    ["ilfov", "RO-IF"],
    ["cluj", "RO-CJ"],
    ["timis", "RO-TM"],
    ["brasov", "RO-BV"],
    ["iasi", "RO-IS"],
    ["constanta", "RO-CT"],
    ["dolj", "RO-DJ"],
    ["prahova", "RO-PH"],
    ["sibiu", "RO-SB"],
    ["valcea", "RO-VL"],
    ["dambovita", "RO-DB"],
    ["olt", "RO-OT"],
    ["teleorman", "RO-TR"],
    ["gorj", "RO-GJ"],
    ["bihor", "RO-BH"],
    ["mures", "RO-MS"],
    ["suceava", "RO-SV"],
    ["galati", "RO-GL"],
    ["bacau", "RO-BC"],
    ["arad", "RO-AR"],
    ["alba", "RO-AB"],
  ];
  for (const [kw, code] of map) {
    if (norm.includes(kw)) return code;
  }
  return "RO-AG";
}

function resolveUnitCodeBackend(unit: string): string {
  const n = stripDiacriticsBackend(unit || "").toLowerCase().trim();
  if (n === "serv" || n === "serviciu" || n === "consult" || n === "pachet") return "E48";
  if (n === "per" || n === "pereche") return "PR";
  if (n === "set") return "SET";
  if (n === "ora" || n === "ore") return "HUR";
  return "H87";
}

function isSafeStorageObjectPath(objectPath: string): boolean {
  if (!objectPath || objectPath.length > 320) return false;
  if (objectPath.includes("..") || objectPath.startsWith("/")) return false;
  return /^(invoices|simulations)\/\d{2,15}\/[A-Za-z0-9._\/-]+$/.test(objectPath);
}

interface StorageArchiveResult {
  archived: boolean;
  bucket: string | null;
  path: string;
  sha256: string;
  sizeBytes: number;
  error?: string;
}

async function archiveInvoiceArtifactToStorage(
  storageInstance: any,
  objectPath: string,
  contentBuffer: Buffer,
  contentType: string,
  customMetadata: Record<string, string>,
): Promise<StorageArchiveResult> {
  const sha256 = crypto.createHash("sha256").update(contentBuffer).digest("hex");
  const sizeBytes = contentBuffer.length;

  if (!isSafeStorageObjectPath(objectPath)) {
    return {
      archived: false,
      bucket: null,
      path: objectPath,
      sha256,
      sizeBytes,
      error: "Cale de arhivare invalidă.",
    };
  }

  if (!storageInstance) {
    return {
      archived: false,
      bucket: null,
      path: objectPath,
      sha256,
      sizeBytes,
      error: "Serviciul Firebase Storage pentru optical-facturare nu este inițializat.",
    };
  }

  const configuredBucket =
    typeof process.env.FIREBASE_INVOICE_STORAGE_BUCKET === "string" &&
    process.env.FIREBASE_INVOICE_STORAGE_BUCKET.trim()
      ? process.env.FIREBASE_INVOICE_STORAGE_BUCKET.trim()
      : "";
  const candidateBuckets = Array.from(
    new Set(
      [
        configuredBucket,
        `${EXPECTED_INVOICE_PROJECT_ID}.firebasestorage.app`,
        `${EXPECTED_INVOICE_PROJECT_ID}.appspot.com`,
      ].filter(Boolean),
    ),
  );

  let lastErrorCode = "STORAGE_ERROR";
  for (const bucketName of candidateBuckets) {
    try {
      const bucket = storageInstance.bucket(bucketName);
      const fileRef = bucket.file(objectPath);
      await withFirestoreTimeout(
        fileRef.save(contentBuffer, {
          resumable: false,
          contentType,
          metadata: {
            cacheControl: "private, no-store",
            metadata: {
              ...customMetadata,
              sha256,
            },
          },
        }),
        12_000,
      );
      return {
        archived: true,
        bucket: bucketName,
        path: objectPath,
        sha256,
        sizeBytes,
      };
    } catch (err: any) {
      const statusCode = err?.code || err?.response?.statusCode || "STORAGE_ERROR";
      lastErrorCode = String(statusCode);
      // Try next candidate bucket on 404/bucket-not-found
      if (String(statusCode) === "404" || String(err?.message || "").includes("does not exist")) {
        continue;
      }
      break;
    }
  }

  console.error(
    `[InvoiceStorage] Arhivarea documentului în Firebase Storage a eșuat (cod: ${lastErrorCode}).`,
  );
  return {
    archived: false,
    bucket: null,
    path: objectPath,
    sha256,
    sizeBytes,
    error: `Arhivarea în Firebase Storage nu a reușit (cod: ${lastErrorCode}).`,
  };
}

async function downloadInvoiceArtifactFromStorage(
  storageInstance: any,
  objectPath: string,
  preferredBucket?: string | null,
): Promise<{ ok: boolean; buffer?: Buffer; error?: string }> {
  if (!isSafeStorageObjectPath(objectPath) || !storageInstance) {
    return { ok: false, error: "Cale invalidă sau Storage indisponibil." };
  }
  const configuredBucket =
    typeof process.env.FIREBASE_INVOICE_STORAGE_BUCKET === "string" &&
    process.env.FIREBASE_INVOICE_STORAGE_BUCKET.trim()
      ? process.env.FIREBASE_INVOICE_STORAGE_BUCKET.trim()
      : "";
  const candidateBuckets = Array.from(
    new Set(
      [
        preferredBucket || "",
        configuredBucket,
        `${EXPECTED_INVOICE_PROJECT_ID}.firebasestorage.app`,
        `${EXPECTED_INVOICE_PROJECT_ID}.appspot.com`,
      ].filter(Boolean),
    ),
  );

  for (const bucketName of candidateBuckets) {
    try {
      const bucket = storageInstance.bucket(bucketName);
      const fileRef = bucket.file(objectPath);
      const [exists] = await withFirestoreTimeout<[boolean]>(fileRef.exists(), 8_000);
      if (!exists) continue;
      const [buffer] = await withFirestoreTimeout<[Buffer]>(fileRef.download(), 12_000);
      return { ok: true, buffer };
    } catch {
      continue;
    }
  }
  return { ok: false, error: "Fișierul solicitat nu a fost găsit în arhiva Firebase Storage." };
}

interface BackendSimLineInput {
  name: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  vatRate: number;
  discountPercent?: number;
  discountAmount?: number;
}

interface BackendComputedLine extends BackendSimLineInput {
  grossNetBeforeDiscount: number;
  lineDiscountNet: number;
  netAmount: number;
  vatAmount: number;
  totalAmount: number;
  taxCategoryCode: "S" | "E" | "O" | "Z";
}

type InvoiceUblBuildParams = {
  simNumber: string;
  series: string;
  companyKey: InvoiceCompanyKey;
  supplier: {
    name: string;
    cui: string;
    cuiNormalized: string;
    regCom: string;
    address: string;
    city: string;
    county: string;
    iban: string;
    bank: string;
    email: string;
    phone: string;
    vatPayer: boolean;
    vatExemptionNote: string;
  };
  documentType: "standard" | "storno";
  originalInvoiceRef?: {
    invoiceNumberFormatted: string;
    issueDate: string;
    reason?: string;
  } | null;
  issueDate: string;
  dueDate: string;
  paymentMethod: string;
  pricesIncludeVat: boolean;
  globalDiscountAmount: number;
  notes: string;
  customer: {
    type: "pf" | "pj";
    name: string;
    cuiOrCnp: string;
    regCom: string;
    address: string;
    city: string;
    county: string;
    email: string;
    phone: string;
  };
  items: BackendSimLineInput[];
};

function buildBackendInvoiceUblCore(
  params: InvoiceUblBuildParams & { mode: "simulation" | "production" },
) {
  const isSimulation = params.mode === "simulation";
  const errors: string[] = [];
  const medicalPiiFlags: string[] = [];

  const scanField = (label: string, value: string | undefined) => {
    const hits = detectBackendMedicalPii(value || "");
    if (hits.length > 0) {
      medicalPiiFlags.push(`${label}: ${hits.join(", ")}`);
    }
  };

  if (!params.supplier.name.trim()) errors.push("Denumirea societății emitente lipsește.");
  if (!isValidNormalizedCui(params.supplier.cuiNormalized)) {
    errors.push("CUI-ul societății emitente este invalid.");
  }
  if (!isValidIsoDateOnly(params.issueDate)) errors.push("Data emiterii este invalidă.");
  if (!isValidIsoDateOnly(params.dueDate)) errors.push("Data scadenței este invalidă.");
  if (!params.customer.name.trim()) errors.push("Numele cumpărătorului este obligatoriu.");
  if (params.customer.type === "pj") {
    const buyerCuiNorm = normalizeCompanyCui(params.customer.cuiOrCnp);
    if (!isValidNormalizedCui(buyerCuiNorm)) {
      errors.push("Pentru persoană juridică (PJ), CUI-ul cumpărătorului este obligatoriu.");
    }
    if (!params.customer.address.trim()) {
      errors.push("Pentru persoană juridică (PJ), adresa cumpărătorului este obligatorie.");
    }
  }
  if (params.documentType === "storno") {
    if (!params.originalInvoiceRef?.invoiceNumberFormatted?.trim()) {
      errors.push("Pentru stornare / corecție (381), numărul facturii originale este obligatoriu.");
    }
    if (
      !params.originalInvoiceRef?.issueDate ||
      !isValidIsoDateOnly(params.originalInvoiceRef.issueDate)
    ) {
      errors.push("Pentru stornare / corecție (381), data facturii originale este obligatorie.");
    }
  }

  scanField("Nume client", params.customer.name);
  scanField("Adresă client", params.customer.address);
  scanField("Observații factură", params.notes);
  if (params.originalInvoiceRef?.reason) {
    scanField("Motiv stornare", params.originalInvoiceRef.reason);
  }

  if (!Array.isArray(params.items) || params.items.length === 0) {
    errors.push("Factura de simulare trebuie să conțină cel puțin o linie.");
  } else if (params.items.length > 100) {
    errors.push("Numărul maxim de linii per simulare este 100.");
  }

  const computedLines: BackendComputedLine[] = [];
  (params.items || []).forEach((it, idx) => {
    const cleanName = sanitizeShortText(it.name, 200);
    if (!cleanName) {
      errors.push(`Linia ${idx + 1}: denumirea produsului/serviciului este obligatorie.`);
    }
    scanField(`Linia ${idx + 1} (${cleanName || "fără nume"})`, cleanName);

    const qty = Number(it.quantity);
    const unitPrice = Number(it.unitPrice);
    const vatRate = params.supplier.vatPayer ? Math.max(0, Math.min(100, Number(it.vatRate) || 0)) : 0;
    if (!Number.isFinite(qty) || qty === 0) {
      errors.push(`Linia ${idx + 1}: cantitatea trebuie să fie diferită de 0.`);
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      errors.push(`Linia ${idx + 1}: prețul unitar nu poate fi negativ.`);
    }

    const absQty = Math.abs(qty || 0);
    const sign = qty < 0 ? -1 : 1;
    const rawUnitNet = params.pricesIncludeVat
      ? unitPrice / (1 + vatRate / 100)
      : unitPrice;
    const grossNetBeforeDiscount = roundFiscalMoney(absQty * rawUnitNet);
    const discPct = Math.max(0, Math.min(100, Number(it.discountPercent) || 0));
    const discAmt = Math.max(0, Number(it.discountAmount) || 0);
    const rawLineDiscount =
      discAmt > 0 ? discAmt : discPct > 0 ? (grossNetBeforeDiscount * discPct) / 100 : 0;
    const lineDiscountNet = roundFiscalMoney(Math.min(grossNetBeforeDiscount, rawLineDiscount));
    const netAmount = roundFiscalMoney(sign * (grossNetBeforeDiscount - lineDiscountNet));
    const vatAmount = roundFiscalMoney((netAmount * vatRate) / 100);
    const totalAmount = roundFiscalMoney(netAmount + vatAmount);
    const taxCategoryCode: "S" | "E" | "O" | "Z" =
      vatRate > 0 ? "S" : params.supplier.vatPayer ? "E" : "O";

    computedLines.push({
      name: cleanName,
      unit: sanitizeShortText(it.unit, 20) || "buc",
      quantity: qty,
      unitPrice: roundFiscalMoney(unitPrice),
      vatRate: roundFiscalMoney(vatRate),
      discountPercent: discPct,
      discountAmount: lineDiscountNet,
      grossNetBeforeDiscount: roundFiscalMoney(sign * grossNetBeforeDiscount),
      lineDiscountNet: roundFiscalMoney(sign * lineDiscountNet),
      netAmount,
      vatAmount,
      totalAmount,
      taxCategoryCode,
    });
  });

  if (medicalPiiFlags.length > 0) {
    errors.push(
      `Documentele fiscale NU pot conține date medicale sau diagnostice (${medicalPiiFlags.join("; ")}).`,
    );
  }

  const lineExtensionTotal = roundFiscalMoney(
    computedLines.reduce((acc, l) => acc + l.netAmount, 0),
  );
  const lineDiscountTotal = roundFiscalMoney(
    computedLines.reduce((acc, l) => acc + Math.abs(l.lineDiscountNet), 0),
  );
  const requestedGlobalDisc = Math.max(0, roundFiscalMoney(Number(params.globalDiscountAmount) || 0));
  const appliedGlobalDisc =
    lineExtensionTotal > 0 ? Math.min(lineExtensionTotal, requestedGlobalDisc) : 0;

  const bucketMap = new Map<
    string,
    { vatRate: number; taxCategoryCode: "S" | "E" | "O" | "Z"; taxableAmount: number }
  >();
  computedLines.forEach((l) => {
    const key = `${l.taxCategoryCode}_${l.vatRate.toFixed(2)}`;
    const prev = bucketMap.get(key) || {
      vatRate: l.vatRate,
      taxCategoryCode: l.taxCategoryCode,
      taxableAmount: 0,
    };
    prev.taxableAmount = roundFiscalMoney(prev.taxableAmount + l.netAmount);
    bucketMap.set(key, prev);
  });

  if (appliedGlobalDisc > 0 && lineExtensionTotal > 0) {
    let remaining = appliedGlobalDisc;
    const keys = Array.from(bucketMap.keys());
    keys.forEach((k, idx) => {
      const b = bucketMap.get(k)!;
      const share =
        idx === keys.length - 1
          ? remaining
          : roundFiscalMoney((appliedGlobalDisc * Math.max(0, b.taxableAmount)) / lineExtensionTotal);
      const applied = Math.min(remaining, Math.max(0, b.taxableAmount), share);
      b.taxableAmount = roundFiscalMoney(b.taxableAmount - applied);
      remaining = roundFiscalMoney(remaining - applied);
    });
  }

  const vatBreakdown = Array.from(bucketMap.values())
    .sort((a, b) => b.vatRate - a.vatRate)
    .map((b) => {
      const taxAmount = roundFiscalMoney((b.taxableAmount * b.vatRate) / 100);
      return {
        vatRate: b.vatRate,
        taxCategoryCode: b.taxCategoryCode,
        taxableAmount: roundFiscalMoney(b.taxableAmount),
        taxAmount,
        totalWithVat: roundFiscalMoney(b.taxableAmount + taxAmount),
      };
    });

  const subtotalNet = roundFiscalMoney(
    vatBreakdown.reduce((acc, v) => acc + v.taxableAmount, 0),
  );
  const totalVat = roundFiscalMoney(vatBreakdown.reduce((acc, v) => acc + v.taxAmount, 0));
  const grandTotal = roundFiscalMoney(subtotalNet + totalVat);

  if (errors.length > 0) {
    return {
      valid: false as const,
      errors,
      medicalPiiFlags,
      totals: {
        lineExtensionTotal,
        lineDiscountTotal,
        globalDiscountTotal: appliedGlobalDisc,
        subtotalNet,
        totalVat,
        grandTotal,
        vatBreakdown,
      },
      computedLines,
      xml: "",
      checks: [] as Array<{ id: string; label: string; passed: boolean; detail: string }>,
    };
  }

  const invoiceTypeCode = params.documentType === "storno" ? "381" : "380";
  const supplierCuiXml = params.supplier.vatPayer
    ? `RO${params.supplier.cuiNormalized}`
    : params.supplier.cuiNormalized;
  const supplierCountyIso = resolveRoCountyIsoBackend(
    params.supplier.county,
    params.supplier.address,
  );
  const buyerCountyIso = resolveRoCountyIsoBackend(
    params.customer.county,
    params.customer.address,
  );
  const rawBuyerId = (params.customer.cuiOrCnp || "").trim().toUpperCase();
  const buyerIdForXml =
    params.customer.type === "pj"
      ? rawBuyerId
      : /^\d{13}$/.test(rawBuyerId)
        ? rawBuyerId
        : "0000000000000";
  const buyerIsVatPayer = params.customer.type === "pj" && rawBuyerId.startsWith("RO");

  const payLower = (params.paymentMethod || "").toLowerCase();
  const paymentMeansCode = payLower.includes("card")
    ? "48"
    : payLower.includes("ordin") || payLower.includes("virament") || payLower.includes("transfer")
      ? "30"
      : "10";

  const billingReferenceXml =
    params.documentType === "storno" && params.originalInvoiceRef?.invoiceNumberFormatted
      ? `
  <cac:BillingReference>
    <cac:InvoiceDocumentReference>
      <cbc:ID>${escapeBackendXml(params.originalInvoiceRef.invoiceNumberFormatted)}</cbc:ID>
      <cbc:IssueDate>${escapeBackendXml(params.originalInvoiceRef.issueDate)}</cbc:IssueDate>
    </cac:InvoiceDocumentReference>
  </cac:BillingReference>`
      : "";

  const docAllowanceXml =
    appliedGlobalDisc > 0
      ? `
  <cac:AllowanceCharge>
    <cbc:ChargeIndicator>false</cbc:ChargeIndicator>
    <cbc:AllowanceChargeReason>Reducere comerciala globala</cbc:AllowanceChargeReason>
    <cbc:Amount currencyID="RON">${appliedGlobalDisc.toFixed(2)}</cbc:Amount>
    <cac:TaxCategory>
      <cbc:ID>${vatBreakdown[0]?.taxCategoryCode || "O"}</cbc:ID>
      <cbc:Percent>${(vatBreakdown[0]?.vatRate || 0).toFixed(2)}</cbc:Percent>
      <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
    </cac:TaxCategory>
  </cac:AllowanceCharge>`
      : "";

  const taxSubtotalsXml = vatBreakdown
    .map((v) => {
      const exemptionReason =
        v.taxCategoryCode === "O"
          ? `\n        <cbc:TaxExemptionReasonCode>VATEX-EU-O</cbc:TaxExemptionReasonCode>\n        <cbc:TaxExemptionReason>${escapeBackendXml(
              params.supplier.vatExemptionNote ||
                "Societate neplatitoare de TVA conform Codului Fiscal.",
            )}</cbc:TaxExemptionReason>`
          : v.taxCategoryCode === "E"
            ? `\n        <cbc:TaxExemptionReasonCode>VATEX-EU-J</cbc:TaxExemptionReasonCode>\n        <cbc:TaxExemptionReason>Operatiune scutita de TVA conform Codului Fiscal.</cbc:TaxExemptionReason>`
            : "";
      return `    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="RON">${v.taxableAmount.toFixed(2)}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="RON">${v.taxAmount.toFixed(2)}</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:ID>${v.taxCategoryCode}</cbc:ID>
        <cbc:Percent>${v.vatRate.toFixed(2)}</cbc:Percent>${exemptionReason}
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>`;
    })
    .join("\n");

  const linesXml = computedLines
    .map((line, index) => {
      const unitCode = resolveUnitCodeBackend(line.unit);
      const absQty = Math.abs(line.quantity);
      const effectiveUnitNet =
        absQty > 0 ? Math.abs(line.grossNetBeforeDiscount) / absQty : Math.abs(line.unitPrice);
      const lineDiscXml =
        Math.abs(line.lineDiscountNet) > 0
          ? `
    <cac:AllowanceCharge>
      <cbc:ChargeIndicator>false</cbc:ChargeIndicator>
      <cbc:AllowanceChargeReason>Reducere comerciala linie</cbc:AllowanceChargeReason>
      <cbc:Amount currencyID="RON">${Math.abs(line.lineDiscountNet).toFixed(2)}</cbc:Amount>
    </cac:AllowanceCharge>`
          : "";
      return `  <cac:InvoiceLine>
    <cbc:ID>${index + 1}</cbc:ID>
    <cbc:InvoicedQuantity unitCode="${unitCode}">${line.quantity}</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="RON">${line.netAmount.toFixed(2)}</cbc:LineExtensionAmount>${lineDiscXml}
    <cac:Item>
      <cbc:Name>${escapeBackendXml(line.name)}</cbc:Name>
      <cac:ClassifiedTaxCategory>
        <cbc:ID>${line.taxCategoryCode}</cbc:ID>
        <cbc:Percent>${line.vatRate.toFixed(2)}</cbc:Percent>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:ClassifiedTaxCategory>
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="RON">${effectiveUnitNet.toFixed(4)}</cbc:PriceAmount>
    </cac:Price>
  </cac:InvoiceLine>`;
    })
    .join("\n");

  const ibanClean = (params.supplier.iban || "").replace(/\s+/g, "").toUpperCase();
  const paymentMeansXml = `  <cac:PaymentMeans>
    <cbc:PaymentMeansCode>${paymentMeansCode}</cbc:PaymentMeansCode>${
      ibanClean
        ? `
    <cac:PayeeFinancialAccount>
      <cbc:ID>${escapeBackendXml(ibanClean)}</cbc:ID>
    </cac:PayeeFinancialAccount>`
        : ""
    }
  </cac:PaymentMeans>`;

  const noteLines: string[] = [];
  if (isSimulation) {
    noteLines.push(
      `${TEST_WATERMARK_LABEL} - Document generat in Modul de Simulare (nu consuma numere din seriile OFT/OPT si nu se transmite catre ANAF).`,
    );
  }
  if (params.notes.trim()) noteLines.push(params.notes.trim());
  if (params.documentType === "storno" && params.originalInvoiceRef?.reason) {
    noteLines.push(`Motiv stornare: ${params.originalInvoiceRef.reason}`);
  }
  const notesXml = noteLines
    .map((n) => `  <cbc:Note>${escapeBackendXml(n)}</cbc:Note>`)
    .join("\n");

  const xmlHeaderComment = isSimulation
    ? `<!-- ${TEST_WATERMARK_LABEL} | SIMULARE INTERNA | NU SE TRANSMITE CATRE ANAF/SPV -->\n`
    : "";

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
${xmlHeaderComment}<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
         xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
         xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>${RO_CIUS_CUSTOMIZATION_ID}</cbc:CustomizationID>
  <cbc:ID>${escapeBackendXml(params.simNumber)}</cbc:ID>
  <cbc:IssueDate>${escapeBackendXml(params.issueDate)}</cbc:IssueDate>
  <cbc:DueDate>${escapeBackendXml(params.dueDate)}</cbc:DueDate>
  <cbc:InvoiceTypeCode>${invoiceTypeCode}</cbc:InvoiceTypeCode>
${notesXml}
  <cbc:DocumentCurrencyCode>RON</cbc:DocumentCurrencyCode>${billingReferenceXml}
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PostalAddress>
        <cbc:StreetName>${escapeBackendXml(params.supplier.address || "Sediu social")}</cbc:StreetName>
        <cbc:CityName>${escapeBackendXml(params.supplier.city || "Pitesti")}</cbc:CityName>
        <cbc:CountrySubentity>${supplierCountyIso}</cbc:CountrySubentity>
        <cac:Country><cbc:IdentificationCode>RO</cbc:IdentificationCode></cac:Country>
      </cac:PostalAddress>
      <cac:PartyTaxScheme>
        <cbc:CompanyID>${escapeBackendXml(supplierCuiXml)}</cbc:CompanyID>
        <cac:TaxScheme><cbc:ID>${params.supplier.vatPayer ? "VAT" : "NONE"}</cbc:ID></cac:TaxScheme>
      </cac:PartyTaxScheme>
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${escapeBackendXml(params.supplier.name)}</cbc:RegistrationName>
        <cbc:CompanyID>${escapeBackendXml(params.supplier.regCom || supplierCuiXml)}</cbc:CompanyID>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>
    <cac:Party>
      <cac:PostalAddress>
        <cbc:StreetName>${escapeBackendXml(params.customer.address || "Romania")}</cbc:StreetName>
        <cbc:CityName>${escapeBackendXml(params.customer.city || "Pitesti")}</cbc:CityName>
        <cbc:CountrySubentity>${buyerCountyIso}</cbc:CountrySubentity>
        <cac:Country><cbc:IdentificationCode>RO</cbc:IdentificationCode></cac:Country>
      </cac:PostalAddress>${
        buyerIsVatPayer
          ? `
      <cac:PartyTaxScheme>
        <cbc:CompanyID>${escapeBackendXml(buyerIdForXml)}</cbc:CompanyID>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:PartyTaxScheme>`
          : ""
      }
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${escapeBackendXml(params.customer.name)}</cbc:RegistrationName>
        <cbc:CompanyID>${escapeBackendXml(buyerIdForXml)}</cbc:CompanyID>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingCustomerParty>
${paymentMeansXml}${docAllowanceXml}
  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="RON">${totalVat.toFixed(2)}</cbc:TaxAmount>
${taxSubtotalsXml}
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="RON">${lineExtensionTotal.toFixed(2)}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="RON">${subtotalNet.toFixed(2)}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="RON">${grandTotal.toFixed(2)}</cbc:TaxInclusiveAmount>${
      appliedGlobalDisc > 0
        ? `\n    <cbc:AllowanceTotalAmount currencyID="RON">${appliedGlobalDisc.toFixed(2)}</cbc:AllowanceTotalAmount>`
        : ""
    }
    <cbc:PayableAmount currencyID="RON">${grandTotal.toFixed(2)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
${linesXml}
</Invoice>
`;

  const mathReconciles =
    Math.abs(roundFiscalMoney(lineExtensionTotal - appliedGlobalDisc) - subtotalNet) <= 0.02 &&
    Math.abs(roundFiscalMoney(subtotalNet + totalVat) - grandTotal) <= 0.02;

  const checks = [
    {
      id: "ro_cius_header",
      label: "[Verificare internă] Antet profil RO_CIUS 1.0.1 prezent în XML (nu înlocuiește XSD/Schematron ANAF)",
      passed: xml.includes(RO_CIUS_CUSTOMIZATION_ID),
      detail: RO_CIUS_CUSTOMIZATION_ID,
    },
    {
      id: "issuer_cui_series",
      label: "[Verificare internă] Asociere emitent CUI + serie document",
      passed:
        Boolean(params.simNumber) &&
        isValidNormalizedCui(params.supplier.cuiNormalized),
      detail: `${params.supplier.name} (CUI ${params.supplier.cui}) • Document ${params.simNumber}`,
    },
    {
      id: "math_reconciliation",
      label: "[Verificare internă] Reconciliere calcule Net, Reduceri, TVA multi-cotă și Total",
      passed: mathReconciles,
      detail: `Net ${subtotalNet.toFixed(2)} + TVA ${totalVat.toFixed(2)} = ${grandTotal.toFixed(2)} RON`,
    },
    {
      id: "buyer_compliance",
      label:
        params.customer.type === "pj"
          ? "[Verificare internă] Date cumpărător Persoană Juridică (PJ)"
          : "[Verificare internă] Date cumpărător Persoană Fizică (B2C)",
      passed: Boolean(params.customer.name.trim() && buyerIdForXml),
      detail: `${params.customer.name} (${buyerIdForXml})`,
    },
    {
      id: "no_medical_pii",
      label: "[Verificare internă] Lipsă date medicale / diagnostice în documentul fiscal",
      passed: medicalPiiFlags.length === 0,
      detail: "Verificat server-side: 0 date clinice/diagnostice detectate.",
    },
    {
      id: "storno_ref",
      label:
        params.documentType === "storno"
          ? "[Verificare internă] Referință factură originală (BillingReference / cod 381)"
          : "[Verificare internă] Tip document fiscal standard (cod 380)",
      passed:
        params.documentType === "standard" ||
        (xml.includes("<cac:BillingReference>") &&
          xml.includes("<cbc:InvoiceTypeCode>381</cbc:InvoiceTypeCode>")),
      detail:
        params.documentType === "storno"
          ? `Storno 381 → Ref. ${params.originalInvoiceRef?.invoiceNumberFormatted} (${params.originalInvoiceRef?.issueDate})`
          : "Factură comercială standard (380)",
    },
    {
      id: "official_validation_notice",
      label: "Validare oficială XSD/Schematron RO_CIUS ANAF",
      passed: false,
      detail:
        "NEVALIDAT OFICIAL încă: verificările de mai sus sunt exclusiv verificări interne structurale. Validați XML-ul descărcat în validatorul oficial ANAF / DUKIntegrator.",
    },
  ];

  return {
    valid: true as const,
    errors: [] as string[],
    medicalPiiFlags: [] as string[],
    validationScope: "internal_structural_only" as const,
    officialRoCiusValidated: false as const,
    officialValidationDisclaimer:
      "Aceste verificări sunt verificări interne structurale XML și matematice. Documentul NU este validat oficial XSD/Schematron RO_CIUS până la validarea în validatorul oficial ANAF.",
    totals: {
      lineExtensionTotal,
      lineDiscountTotal,
      globalDiscountTotal: appliedGlobalDisc,
      subtotalNet,
      totalVat,
      grandTotal,
      vatBreakdown,
    },
    computedLines,
    xml,
    checks,
  };
}

function buildBackendSimulationUbl(params: InvoiceUblBuildParams) {
  return buildBackendInvoiceUblCore({ ...params, mode: "simulation" });
}

function buildBackendRealInvoiceUbl(params: InvoiceUblBuildParams) {
  return buildBackendInvoiceUblCore({ ...params, mode: "production" });
}

// 1. POST /api/invoice/simulate — Admin-only Simulation Mode (TEST – FĂRĂ VALOARE FISCALĂ)
app.post(
  "/api/invoice/simulate",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(20, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail =
      typeof (req as any).firebaseUser?.email === "string"
        ? String((req as any).firebaseUser.email).trim()
        : "admin";

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<
      string,
      any
    >;
    const rawCompanyKey = body.companyKey;
    if (rawCompanyKey !== "optinoe" && rawCompanyKey !== "opticenter") {
      return res.status(400).json({
        success: false,
        error: "Societatea emitentă este invalidă (permise: optinoe, opticenter).",
      });
    }
    const companyKey: InvoiceCompanyKey = rawCompanyKey;
    const defaults = INVOICE_COMPANIES_DEFAULTS[companyKey];

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error:
          initResult.message ||
          "Conexiunea la baza de date optical-facturare nu este disponibilă.",
      });
    }

    const dbInstance = initResult.invoiceDb;
    const refs = getInvoiceCollectionRefs(dbInstance);

    // Load persisted company fiscal configuration (fallback to defaults if not saved yet)
    let savedCfg: Partial<InvoiceClinicFiscalConfigDocument> | null = null;
    try {
      const cfgSnap = await withFirestoreTimeout<any>(
        refs.clinicConfig.doc(buildCompanyConfigDocId(defaults.cuiNormalized)).get(),
      );
      if (cfgSnap?.exists) {
        savedCfg = cfgSnap.data() as Partial<InvoiceClinicFiscalConfigDocument>;
      }
    } catch {
      savedCfg = null;
    }

    const supplierCui = savedCfg?.cui || defaults.cui;
    const supplierCuiNorm = normalizeCompanyCui(supplierCui) || defaults.cuiNormalized;
    const series = savedCfg?.series
      ? normalizeInvoiceSeries(savedCfg.series)
      : defaults.defaultSeries;

    const supplierSnapshot = {
      name: savedCfg?.companyName || defaults.companyName,
      cui: supplierCui,
      cuiNormalized: supplierCuiNorm,
      regCom: savedCfg?.regCom ?? defaults.regCom,
      address: savedCfg?.address ?? defaults.address,
      city: savedCfg?.city ?? defaults.city,
      county: savedCfg?.county ?? defaults.county,
      iban: savedCfg?.iban ?? defaults.iban,
      bank: savedCfg?.bank ?? defaults.bank,
      email: savedCfg?.email ?? defaults.email,
      phone: savedCfg?.phone ?? defaults.phone,
      vatPayer: typeof savedCfg?.vatPayer === "boolean" ? savedCfg.vatPayer : defaults.vatPayer,
      vatExemptionNote: savedCfg?.vatExemptionNote ?? defaults.vatExemptionNote,
    };

    const documentType: "standard" | "storno" =
      body.documentType === "storno" ? "storno" : "standard";
    const todayIso = new Date().toISOString().slice(0, 10);
    const issueDate = sanitizeShortText(body.issueDate, 20) || todayIso;
    const dueDate = sanitizeShortText(body.dueDate, 20) || issueDate;
    const paymentMethod = sanitizeShortText(body.paymentMethod, 60) || "Ordin de plată";
    const pricesIncludeVat = Boolean(body.pricesIncludeVat);
    const globalDiscountAmount = Number(body.globalDiscountAmount) || 0;
    const notes = sanitizeShortText(body.notes, 800);

    const rawCustomer =
      body.customer && typeof body.customer === "object" ? body.customer : {};
    const customer = {
      type: (rawCustomer.type === "pj" ? "pj" : "pf") as "pf" | "pj",
      name: sanitizeShortText(rawCustomer.name, 200),
      cuiOrCnp: sanitizeShortText(rawCustomer.cuiOrCnp, 40),
      regCom: sanitizeShortText(rawCustomer.regCom, 60),
      address: sanitizeShortText(rawCustomer.address, 300),
      city: sanitizeShortText(rawCustomer.city, 100) || "Pitești",
      county: sanitizeShortText(rawCustomer.county, 100) || "Argeș",
      email: sanitizeShortText(rawCustomer.email, 160),
      phone: sanitizeShortText(rawCustomer.phone, 40),
    };

    const originalInvoiceRef =
      documentType === "storno" &&
      body.originalInvoiceRef &&
      typeof body.originalInvoiceRef === "object"
        ? {
            invoiceNumberFormatted: sanitizeShortText(
              body.originalInvoiceRef.invoiceNumberFormatted,
              60,
            ),
            issueDate: sanitizeShortText(body.originalInvoiceRef.issueDate, 20),
            reason: sanitizeShortText(body.originalInvoiceRef.reason, 300),
          }
        : null;

    const rawItems = Array.isArray(body.items) ? body.items : [];
    const items: BackendSimLineInput[] = rawItems.map((it: any) => ({
      name: sanitizeShortText(it?.name, 200),
      unit: sanitizeShortText(it?.unit, 20) || "buc",
      quantity: Number(it?.quantity),
      unitPrice: Number(it?.unitPrice),
      vatRate: Number(it?.vatRate) || 0,
      discountPercent: Number(it?.discountPercent) || 0,
      discountAmount: Number(it?.discountAmount) || 0,
    }));

    // Strictly isolated simulation number (NEVER touches invoice_counters)
    const compactDate = issueDate.replace(/-/g, "");
    const suffix = crypto.randomBytes(2).toString("hex").toUpperCase();
    const simNumber = `SIM-${series}-${compactDate}-${suffix}`;

    const built = buildBackendSimulationUbl({
      simNumber,
      series,
      companyKey,
      supplier: supplierSnapshot,
      documentType,
      originalInvoiceRef,
      issueDate,
      dueDate,
      paymentMethod,
      pricesIncludeVat,
      globalDiscountAmount,
      notes,
      customer,
      items,
    });

    if (!built.valid) {
      return res.status(400).json({
        success: false,
        error: built.errors[0] || "Validarea facturii de simulare a eșuat.",
        errors: built.errors,
        medicalPiiFlags: built.medicalPiiFlags,
      });
    }

    const nowIso = new Date().toISOString();
    const [yyyy, mm] = issueDate.split("-");
    const xmlObjectPath = `simulations/${supplierCuiNorm}/${yyyy}/${mm}/${simNumber}/${simNumber}_TEST.xml`;
    const xmlBuffer = Buffer.from(built.xml, "utf8");
    const xmlSha256 = crypto.createHash("sha256").update(xmlBuffer).digest("hex");

    const storageArchive = await archiveInvoiceArtifactToStorage(
      initResult.invoiceStorage,
      xmlObjectPath,
      xmlBuffer,
      "application/xml; charset=utf-8",
      {
        companyCuiNormalized: supplierCuiNorm,
        series,
        simNumber,
        isTestSimulation: "true",
        fiscalValue: "false",
      },
    );

    const docRef = refs.testInvoices.doc(simNumber);
    const simulationDoc = {
      id: simNumber,
      isTestSimulation: true,
      fiscalValue: false,
      watermarkLabel: TEST_WATERMARK_LABEL,
      companyKey,
      companyName: supplierSnapshot.name,
      companyCui: supplierSnapshot.cui,
      companyCuiNormalized: supplierCuiNorm,
      series,
      simulationNumber: simNumber,
      documentType,
      originalInvoiceRef,
      issueDate,
      dueDate,
      paymentMethod,
      pricesIncludeVat,
      supplier: supplierSnapshot,
      customer,
      items: built.computedLines,
      totals: built.totals,
      notes,
      fiscalStatus: "test_simulare",
      anafStatus: "simulation_blocked",
      anafNote: "Mod simulare: documentul NU consumă numere OFT/OPT și NU se transmite către ANAF/Oblio.",
      xmlSha256,
      xmlContent: built.xml,
      storageArchive,
      structuralChecks: built.checks,
      validationScope: built.validationScope,
      officialRoCiusValidated: false,
      officialValidationDisclaimer: built.officialValidationDisclaimer,
      externallyValidatedRoCius: false,
      externalValidatorNote: "",
      externallyValidatedAt: null,
      externallyValidatedBy: null,
      createdBy: actorEmail,
      createdAt: nowIso,
    };

    try {
      await withFirestoreTimeout(docRef.set(simulationDoc, { merge: false }));
      await writeInvoiceAuditLog(dbInstance, {
        action: "SIMULATION_INVOICE_CREATED",
        companyCuiNormalized: supplierCuiNorm,
        series,
        entityCollection: INVOICE_COLLECTIONS.testInvoices,
        entityId: simNumber,
        actorEmail,
        outcome: "success",
        details: {
          simNumber,
          documentType,
          buyerType: customer.type,
          grandTotal: built.totals.grandTotal,
          storageArchived: storageArchive.archived,
          storageBucket: storageArchive.bucket,
          consumedFiscalCounter: false,
          transmittedToAnaf: false,
        },
      }).catch(() => undefined);

      return res.status(200).json({
        success: true,
        simulation: simulationDoc,
        xml: built.xml,
        totals: built.totals,
        checks: built.checks,
        validationScope: built.validationScope,
        officialRoCiusValidated: false,
        officialValidationDisclaimer: built.officialValidationDisclaimer,
        storageArchive,
        timestamp: nowIso,
      });
    } catch {
      console.error("[InvoiceSim] Salvarea simulării în test_invoices a eșuat.");
      return res.status(500).json({
        success: false,
        error: "Nu s-a putut salva documentul de simulare în optical-facturare.",
      });
    }
  },
);

// 2. GET /api/invoice/simulations — Admin-only list of saved TEST simulations
app.get(
  "/api/invoice/simulations",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(200).json({
        success: false,
        dbAvailable: false,
        simulations: [],
        error:
          initResult.message || "Baza de date optical-facturare nu este disponibilă.",
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const snap = await withFirestoreTimeout<any>(refs.testInvoices.limit(60).get());
      const filterCui = normalizeCompanyCui(
        typeof req.query.companyCui === "string" ? req.query.companyCui : "",
      );

      const simulations = (snap?.docs || [])
        .map((d: any) => ({ id: d.id, ...(d.data() || {}) }))
        .filter((s: any) => !filterCui || s.companyCuiNormalized === filterCui)
        .sort((a: any, b: any) =>
          String(b.createdAt || "").localeCompare(String(a.createdAt || "")),
        )
        .slice(0, 30);

      return res.status(200).json({
        success: true,
        dbAvailable: true,
        projectId: EXPECTED_INVOICE_PROJECT_ID,
        simulations,
      });
    } catch {
      console.error("[InvoiceSim] Citirea simulărilor din test_invoices a eșuat.");
      return res.status(500).json({
        success: false,
        dbAvailable: false,
        simulations: [],
        error: "Nu s-au putut încărca facturile de simulare.",
      });
    }
  },
);

// 2b. POST /api/invoice/simulations/:id/validation — Record official external ANAF RO_CIUS validator status
app.post(
  "/api/invoice/simulations/:id/validation",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(20, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail =
      typeof (req as any).firebaseUser?.email === "string"
        ? String((req as any).firebaseUser.email).trim()
        : "admin";
    const simId = sanitizeShortText(req.params?.id, 120);
    if (!simId || !simId.startsWith("SIM-")) {
      return res.status(400).json({
        success: false,
        error: "Identificatorul simulării este invalid.",
      });
    }

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<
      string,
      any
    >;
    const externallyValidatedRoCius = Boolean(body.externallyValidatedRoCius);
    const externalValidatorNote = sanitizeShortText(body.externalValidatorNote, 300);

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error:
          initResult.message ||
          "Conexiunea la baza de date optical-facturare nu este disponibilă.",
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const docRef = refs.testInvoices.doc(simId);
      const snap = await withFirestoreTimeout<any>(docRef.get());
      if (!snap?.exists) {
        return res.status(404).json({
          success: false,
          error: "Simularea nu a fost găsită în test_invoices.",
        });
      }

      const simData = snap.data() || {};
      const nowIso = new Date().toISOString();
      const patch = {
        externallyValidatedRoCius,
        externalValidatorNote: externallyValidatedRoCius ? externalValidatorNote : "",
        externallyValidatedAt: externallyValidatedRoCius ? nowIso : null,
        externallyValidatedBy: externallyValidatedRoCius ? actorEmail : null,
        updatedAt: nowIso,
      };
      await withFirestoreTimeout(docRef.set(patch, { merge: true }));

      await writeInvoiceAuditLog(initResult.invoiceDb, {
        action: "SIMULATION_VALIDATION_UPDATED",
        companyCuiNormalized: String(simData.companyCuiNormalized || ""),
        series: String(simData.series || ""),
        entityCollection: INVOICE_COLLECTIONS.testInvoices,
        entityId: simId,
        actorEmail,
        outcome: "success",
        details: {
          externallyValidatedRoCius,
          hasNote: Boolean(externalValidatorNote),
        },
      }).catch(() => undefined);

      return res.status(200).json({
        success: true,
        simulationId: simId,
        ...patch,
      });
    } catch {
      console.error("[InvoiceSim] Actualizarea stării de validare externă a eșuat.");
      return res.status(500).json({
        success: false,
        error: "Nu s-a putut actualiza starea validării externe RO_CIUS.",
      });
    }
  },
);

// 3. GET /api/invoice/monitoring — Unified invoice + ANAF monitoring view (separate fiscal vs ANAF status)
app.get(
  "/api/invoice/monitoring",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const checkedAt = new Date().toISOString();

    const fbUser = (req as any).firebaseUser;
    const email =
      typeof fbUser?.email === "string" ? fbUser.email.toLowerCase().trim() : "";
    const isEmailVerified = fbUser?.claims?.email_verified === true;
    const isAllowedViewer =
      isEmailVerified &&
      (email === "alibabamosu@gmail.com" ||
        email === AUTHORIZED_ACCOUNTANT_EMAIL ||
        fbUser?.claims?.admin === true ||
        fbUser?.claims?.role === "admin");

    if (!isAllowedViewer) {
      return res.status(403).json({
        success: false,
        error: "Acces interzis la monitorizarea facturilor.",
      });
    }

    const anafOAuthConfig = getAnafOAuthConfig();
    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(200).json({
        success: true,
        dbAvailable: false,
        anafConfigured: anafOAuthConfig.configured,
        anafStatusLabel: anafOAuthConfig.configured ? "ANAF configurat" : "ANAF neconfigurat",
        records: [],
        checkedAt,
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const [invoicesSnap, submissionsSnap] = await Promise.all([
        withFirestoreTimeout<any>(refs.invoices.limit(300).get()),
        withFirestoreTimeout<any>(refs.anafSubmissions.limit(300).get()),
      ]);

      const latestSubmissionByInvoiceId = new Map<string, any>();
      const latestSubmissionByNumber = new Map<string, any>();

      (submissionsSnap?.docs || []).forEach((docSnap: any) => {
        const s = { id: docSnap.id, ...(docSnap.data() || {}) };
        const ts = String(s.updatedAt || s.submittedAt || s.createdAt || "");
        if (typeof s.invoiceId === "string" && s.invoiceId) {
          const prev = latestSubmissionByInvoiceId.get(s.invoiceId);
          if (!prev || ts > String(prev.updatedAt || prev.submittedAt || "")) {
            latestSubmissionByInvoiceId.set(s.invoiceId, s);
          }
        }
        const numKey = String(s.formattedNumber || s.invoiceNumberFormatted || "")
          .trim()
          .toUpperCase();
        if (numKey) {
          const prev = latestSubmissionByNumber.get(numKey);
          if (!prev || ts > String(prev.updatedAt || prev.submittedAt || "")) {
            latestSubmissionByNumber.set(numKey, s);
          }
        }
      });

      const records = (invoicesSnap?.docs || []).map((docSnap: any) => {
        const d = docSnap.data() || {};
        const formattedNumber = String(
          d.formattedNumber || d.invoiceNumberFormatted || docSnap.id,
        );
        const sub =
          latestSubmissionByInvoiceId.get(docSnap.id) ||
          latestSubmissionByNumber.get(formattedNumber.trim().toUpperCase()) ||
          null;

        const cuiNorm =
          normalizeCompanyCui(d.companyCuiNormalized || d.companyCui || d.supplier?.cui || d.supplier?.cif || "");
        const companyName =
          d.supplier?.name ||
          (cuiNorm === INVOICE_COMPANIES_DEFAULTS.optinoe.cuiNormalized
            ? INVOICE_COMPANIES_DEFAULTS.optinoe.companyName
            : INVOICE_COMPANIES_DEFAULTS.opticenter.companyName);

        const fiscalStatus =
          d.status === "cancelled" || d.status === "anulata"
            ? "anulata"
            : d.status === "storno" || d.documentType === "storno"
              ? "storno"
              : d.status === "incasata"
                ? "incasata"
                : d.status === "draft"
                  ? "ciorna"
                  : "emisa";

        const rawAnafStatus = String(sub?.status || d.anafStatus || "not_sent").toLowerCase();
        const anafStatus = !anafOAuthConfig.configured && rawAnafStatus === "not_sent"
          ? "neconfigurat"
          : rawAnafStatus === "ok" || rawAnafStatus === "accepted" || rawAnafStatus === "validat"
            ? "acceptata"
            : rawAnafStatus === "nok" || rawAnafStatus === "rejected" || rawAnafStatus === "respins"
              ? "respinsa"
              : rawAnafStatus === "uploaded" || rawAnafStatus === "sent" || rawAnafStatus === "processing"
                ? "in_procesare"
                : rawAnafStatus === "error"
                  ? "eroare"
                  : "netrimisa";

        const validationMessages: string[] = [];
        if (typeof sub?.errorMessage === "string" && sub.errorMessage.trim()) {
          validationMessages.push(sub.errorMessage.trim());
        } else if (typeof d.spvErrorMessage === "string" && d.spvErrorMessage.trim()) {
          validationMessages.push(d.spvErrorMessage.trim());
        }
        if (Array.isArray(sub?.validationMessages)) {
          for (const m of sub.validationMessages) {
            if (typeof m === "string" && m.trim()) validationMessages.push(m.trim());
          }
        }

        const storageArchivePath =
          typeof sub?.anafArchiveStoragePath === "string"
            ? sub.anafArchiveStoragePath
            : typeof d.anafArchiveStoragePath === "string"
              ? d.anafArchiveStoragePath
              : null;

        return {
          id: docSnap.id,
          source: "optical_facturare" as const,
          companyName,
          companyCui: d.companyCui || d.supplier?.cui || d.supplier?.cif || "",
          companyCuiNormalized: cuiNorm,
          series: String(d.series || ""),
          number: Number(d.number) || 0,
          formattedNumber,
          documentType: d.documentType === "storno" ? "storno" : "standard",
          issueDate: String(d.issueDate || ""),
          grandTotal: Number(d.totalWithVat ?? d.grandTotal) || 0,
          totalVat: Number(d.totalVat) || 0,
          clientName: String(d.customer?.name || d.clientName || ""),
          fiscalStatus,
          anafStatus,
          uploadIndex:
            sub?.uploadIndex || d.spvUploadIndex || d.uploadIndex || null,
          lastCheckedAt:
            sub?.updatedAt || d.spvLastCheckedAt || sub?.submittedAt || null,
          validationMessages,
          hasXml: Boolean(d.xmlContent || d.spvXml || sub?.xmlContent || d.storageXmlPath),
          hasAnafArchive: Boolean(storageArchivePath || sub?.downloadId),
          anafArchiveAvailable: Boolean(storageArchivePath),
          storageXmlPath: typeof d.storageXmlPath === "string" ? d.storageXmlPath : null,
        };
      });

      records.sort((a: any, b: any) =>
        String(b.issueDate || "").localeCompare(String(a.issueDate || "")),
      );

      return res.status(200).json({
        success: true,
        dbAvailable: true,
        projectId: EXPECTED_INVOICE_PROJECT_ID,
        anafConfigured: anafOAuthConfig.configured,
        anafStatusLabel: anafOAuthConfig.configured ? "ANAF configurat" : "ANAF neconfigurat",
        records,
        checkedAt,
      });
    } catch {
      console.error("[InvoiceMonitoring] Citirea monitorizării din optical-facturare a eșuat.");
      return res.status(500).json({
        success: false,
        dbAvailable: false,
        anafConfigured: anafOAuthConfig.configured,
        anafStatusLabel: anafOAuthConfig.configured ? "ANAF configurat" : "ANAF neconfigurat",
        records: [],
        error: "Nu s-au putut încărca datele de monitorizare din optical-facturare.",
        checkedAt,
      });
    }
  },
);

// 4. GET /api/invoice/archive-download — Secure Storage archive download (XML / original ANAF ZIP)
app.get(
  "/api/invoice/archive-download",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

    const fbUser = (req as any).firebaseUser;
    const email =
      typeof fbUser?.email === "string" ? fbUser.email.toLowerCase().trim() : "";
    const isEmailVerified = fbUser?.claims?.email_verified === true;
    const isAdmin =
      isEmailVerified &&
      (email === "alibabamosu@gmail.com" ||
        fbUser?.claims?.admin === true ||
        fbUser?.claims?.role === "admin");
    const isAccountant = isEmailVerified && email === AUTHORIZED_ACCOUNTANT_EMAIL;

    const source = req.query.source === "simulation" ? "simulation" : "invoice";
    const artifact = req.query.artifact === "anaf_archive" ? "anaf_archive" : "xml";
    const docId = typeof req.query.docId === "string" ? req.query.docId.trim() : "";

    if (source === "simulation" && !isAdmin) {
      return res.status(403).json({
        success: false,
        error: "Acces interzis: simulările pot fi descărcate exclusiv de administrator.",
      });
    }
    if (!isAdmin && !isAccountant) {
      return res.status(403).json({
        success: false,
        error: "Acces interzis la descărcarea arhivei fiscale.",
      });
    }
    if (!/^[A-Za-z0-9_-]{3,128}$/.test(docId)) {
      return res.status(400).json({
        success: false,
        error: "Identificatorul documentului este invalid.",
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date optical-facturare nu este disponibilă.",
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const colRef = source === "simulation" ? refs.testInvoices : refs.invoices;
      const snap = await withFirestoreTimeout<any>(colRef.doc(docId).get());

      if (!snap?.exists) {
        return res.status(404).json({
          success: false,
          error: "Documentul solicitat nu a fost găsit.",
        });
      }

      const data = snap.data() || {};
      const safeFileBase = String(
        data.simulationNumber || data.formattedNumber || data.invoiceNumberFormatted || docId,
      ).replace(/[^A-Za-z0-9_-]/g, "_");

      if (artifact === "anaf_archive") {
        const archivePath =
          typeof data.anafArchiveStoragePath === "string"
            ? data.anafArchiveStoragePath
            : "";
        if (!archivePath) {
          return res.status(404).json({
            success: false,
            error:
              "Arhiva originală ANAF nu este disponibilă încă (transmiterea ANAF este neconfigurată / neefectuată).",
          });
        }
        const dl = await downloadInvoiceArtifactFromStorage(
          initResult.invoiceStorage,
          archivePath,
          data.storageArchive?.bucket || null,
        );
        if (!dl.ok || !dl.buffer) {
          return res.status(404).json({
            success: false,
            error: dl.error || "Arhiva originală ANAF nu a fost găsită în Storage.",
          });
        }

        await writeInvoiceAuditLog(initResult.invoiceDb, {
          action: "ARCHIVE_DOWNLOADED",
          companyCuiNormalized: data.companyCuiNormalized || null,
          series: data.series || null,
          entityCollection:
            source === "simulation"
              ? INVOICE_COLLECTIONS.testInvoices
              : INVOICE_COLLECTIONS.invoices,
          entityId: docId,
          actorEmail: email,
          outcome: "success",
          details: { artifact: "anaf_archive" },
        }).catch(() => undefined);

        res.setHeader("Content-Type", "application/zip");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="ANAF_Arhiva_${safeFileBase}.zip"`,
        );
        return res.status(200).send(dl.buffer);
      }

      // artifact === "xml"
      const storageXmlPath =
        typeof data.storageArchive?.path === "string"
          ? data.storageArchive.path
          : typeof data.storageXmlPath === "string"
            ? data.storageXmlPath
            : "";

      if (storageXmlPath) {
        const dl = await downloadInvoiceArtifactFromStorage(
          initResult.invoiceStorage,
          storageXmlPath,
          data.storageArchive?.bucket || null,
        );
        if (dl.ok && dl.buffer) {
          await writeInvoiceAuditLog(initResult.invoiceDb, {
            action: "ARCHIVE_DOWNLOADED",
            companyCuiNormalized: data.companyCuiNormalized || null,
            series: data.series || null,
            entityCollection:
              source === "simulation"
                ? INVOICE_COLLECTIONS.testInvoices
                : INVOICE_COLLECTIONS.invoices,
            entityId: docId,
            actorEmail: email,
            outcome: "success",
            details: { artifact: "xml", fromStorage: true },
          }).catch(() => undefined);

          res.setHeader("Content-Type", "application/xml; charset=utf-8");
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="${source === "simulation" ? "TEST_" : ""}eFactura_${safeFileBase}.xml"`,
          );
          return res.status(200).send(dl.buffer);
        }
      }

      const inlineXml =
        typeof data.xmlContent === "string"
          ? data.xmlContent
          : typeof data.spvXml === "string"
            ? data.spvXml
            : "";
      if (!inlineXml) {
        return res.status(404).json({
          success: false,
          error: "Fișierul XML UBL nu este disponibil pentru acest document.",
        });
      }

      res.setHeader("Content-Type", "application/xml; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${source === "simulation" ? "TEST_" : ""}eFactura_${safeFileBase}.xml"`,
      );
      return res.status(200).send(Buffer.from(inlineXml, "utf8"));
    } catch {
      console.error("[InvoiceArchive] Descărcarea arhivei fiscale a eșuat.");
      return res.status(500).json({
        success: false,
        error: "Descărcarea arhivei a eșuat din cauza unei erori de server.",
      });
    }
  },
);

// =========================================================================
// OPTICAL-FACTURARE BACKEND WORKSPACE, ATOMIC ISSUANCE, DRAFTS & CATALOG
// Exclusively bound to invoiceDb (optical-facturare). Primary Firebase DB
// is NEVER written to or mutated by any invoicing operation.
// =========================================================================

const EPHEMERAL_STAFF_SESSION_SECRET = crypto.randomBytes(32).toString("hex");
const STAFF_SESSION_TOKEN_TTL_SEC = 12 * 60 * 60;

function getStaffSessionSecret(): string {
  const fromEnv = String(process.env.STAFF_SESSION_SECRET || "")
    .trim()
    .replace(/^["']|["']$/g, "");
  return fromEnv.length >= 16 ? fromEnv : EPHEMERAL_STAFF_SESSION_SECRET;
}

function signStaffRoleToken(uid: string, role: string): string {
  const exp = Math.floor(Date.now() / 1000) + STAFF_SESSION_TOKEN_TTL_SEC;
  const payload = Buffer.from(JSON.stringify({ uid, role, exp }), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getStaffSessionSecret())
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function verifyStaffRoleToken(token: unknown, expectedUid: string): string | null {
  if (typeof token !== "string" || !expectedUid) return null;
  const parts = token.trim().split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = crypto
    .createHmac("sha256", getStaffSessionSecret())
    .update(payloadB64)
    .digest("base64url");
  const a = Buffer.from(sigB64, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      parsed?.uid !== expectedUid ||
      typeof parsed?.exp !== "number" ||
      parsed.exp <= nowSec ||
      typeof parsed?.role !== "string" ||
      !(ALLOWED_INVOICE_ROLES as readonly string[]).includes(parsed.role)
    ) {
      return null;
    }
    return parsed.role;
  } catch {
    return null;
  }
}

app.post(
  "/api/staff-session",
  requireClinicOriginAndHeader,
  requireFirebaseAuth,
  requireClinicStaffEmail,
  createRateLimiter(30, 60_000),
  (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const fbUser = (req as any).firebaseUser;
    const uid = typeof fbUser?.uid === "string" ? fbUser.uid : "";
    const requestedRole = typeof req.body?.role === "string" ? req.body.role.trim() : "";
    if (!uid || !(ALLOWED_INVOICE_ROLES as readonly string[]).includes(requestedRole)) {
      return res.status(400).json({
        success: false,
        error: "Rol intern invalid pentru sesiunea de facturare.",
      });
    }
    return res.status(200).json({
      success: true,
      role: requestedRole,
      staffToken: signStaffRoleToken(uid, requestedRole),
      expiresInSeconds: STAFF_SESSION_TOKEN_TTL_SEC,
    });
  },
);

function requireClinicInvoiceStaff(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  const user = (req as any).firebaseUser;
  const email = typeof user?.email === "string" ? user.email.toLowerCase().trim() : "";
  const uid = typeof user?.uid === "string" ? user.uid : "";
  const isEmailVerified = user?.claims?.email_verified === true;
  const claimRole = typeof user?.claims?.role === "string" ? user.claims.role.trim() : "";
  const isPrimaryClinicAccount = email === "alibabamosu@gmail.com";
  const hasStaffClaim =
    user?.claims?.admin === true ||
    (ALLOWED_INVOICE_ROLES as readonly string[]).includes(claimRole);

  if (!isEmailVerified || (!isPrimaryClinicAccount && !hasStaffClaim)) {
    return res.status(403).json({
      success: false,
      error: "Acces interzis: operațiunile de facturare sunt permise exclusiv personalului autorizat al clinicii.",
    });
  }

  // Prefer authoritative Firebase custom claim, then HMAC-signed server staff token; ignore raw unsigned x-clinic-role
  let effectiveRole = "admin";
  if (claimRole && (ALLOWED_INVOICE_ROLES as readonly string[]).includes(claimRole)) {
    effectiveRole = claimRole;
  } else if (isPrimaryClinicAccount) {
    const signedRole = verifyStaffRoleToken(req.headers["x-clinic-staff-token"], uid);
    if (signedRole) {
      effectiveRole = signedRole;
    }
  }
  (req as any).clinicOperatorRole = effectiveRole;
  return next();
}

export interface AtomicInvoiceIssuanceTransactionParams {
  companyKey: InvoiceCompanyKey;
  companyCuiNormalized: string;
  series: InvoiceSeriesCode;
  idempotencyKey: string;
  actorEmail: string;
  operatorRole: string;
  draftId?: string | null;
  buildInvoiceDocument: (allocated: {
    invoiceId: string;
    sequenceNumber: number;
    formattedNumber: string;
    series: InvoiceSeriesCode;
    supplierSnapshot: Record<string, any>;
    nowIso: string;
  }) => Record<string, any>;
}

export interface AtomicInvoiceIssuanceResult {
  ok: boolean;
  idempotentReplay?: boolean;
  invoiceId?: string;
  sequenceNumber?: number;
  formattedNumber?: string;
  invoice?: Record<string, any>;
  code?:
    | "INVALID_INPUT"
    | "REAL_ISSUING_DISABLED"
    | "ROLE_FORBIDDEN"
    | "SERIES_NOT_CONFIGURED"
    | "COUNTER_INVALID"
    | "TRANSACTION_FAILED";
  message?: string;
}

/**
 * Core single-transaction atomic invoice issuance logic:
 * Performs idempotency verification, company live-issuing guard, role permission check,
 * atomic counter increment on (CUI + series), immutable invoice document creation,
 * optional draft cleanup, and audit logging ALL inside the exact same Firestore transaction.
 */
export async function executeAtomicInvoiceIssuanceInTransaction(
  tx: any,
  refs: ReturnType<typeof getInvoiceCollectionRefs>,
  params: AtomicInvoiceIssuanceTransactionParams,
): Promise<AtomicInvoiceIssuanceResult> {
  const cuiNormalized = normalizeCompanyCui(params.companyCuiNormalized);
  const series = normalizeInvoiceSeries(params.series);
  const rawKey = (params.idempotencyKey || "").trim();

  if (!isValidNormalizedCui(cuiNormalized) || !isValidInvoiceSeries(series) || rawKey.length < 8) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "Parametrii pentru emiterea atomică a facturii (CUI, serie sau cheie idempotency) sunt invalizi.",
    };
  }

  const companyConfigRef = refs.clinicConfig.doc(buildCompanyConfigDocId(cuiNormalized));
  const counterId = buildInvoiceCounterDocId(cuiNormalized, series);
  const counterRef = refs.invoiceCounters.doc(counterId);
  const keyHash = hashInvoiceIdempotencyKey(`${cuiNormalized}:${series}:${rawKey}`);
  const idempotencyRef = counterRef.collection("idempotency_keys").doc(keyHash);
  const draftRef =
    params.draftId && /^[A-Za-z0-9_-]{3,90}$/.test(params.draftId)
      ? refs.invoiceDrafts.doc(params.draftId)
      : null;

  // All reads MUST precede all writes in a Firestore transaction
  const [existingIdemSnap, companySnap, counterSnap, draftSnap] = await Promise.all([
    tx.get(idempotencyRef),
    tx.get(companyConfigRef),
    tx.get(counterRef),
    draftRef ? tx.get(draftRef) : Promise.resolve(null),
  ]);

  if (existingIdemSnap.exists) {
    const prev = existingIdemSnap.data() as Record<string, any>;
    let existingInvoiceData: Record<string, any> | undefined = undefined;
    if (typeof prev.invoiceId === "string" && prev.invoiceId) {
      const invSnap = await tx.get(refs.invoices.doc(prev.invoiceId));
      if (invSnap.exists) {
        existingInvoiceData = invSnap.data() as Record<string, any>;
      }
    }
    return {
      ok: true,
      idempotentReplay: true,
      invoiceId: typeof prev.invoiceId === "string" ? prev.invoiceId : undefined,
      sequenceNumber: typeof prev.sequenceNumber === "number" ? prev.sequenceNumber : undefined,
      formattedNumber: typeof prev.formattedNumber === "string" ? prev.formattedNumber : undefined,
      invoice: existingInvoiceData,
      message: `Cerere idempotentă detectată: factura ${prev.formattedNumber || ""} a fost deja emisă fără re-incrementare.`,
    };
  }

  const defaults = INVOICE_COMPANIES_DEFAULTS[params.companyKey];
  const companyCfg = companySnap.exists
    ? (companySnap.data() as Partial<InvoiceClinicFiscalConfigDocument>)
    : null;

  // HARD GUARD (Item 12): Real issuance remains blocked until explicitly enabled by admin
  if (!companyCfg || companyCfg.realIssuingEnabled !== true) {
    return {
      ok: false,
      code: "REAL_ISSUING_DISABLED",
      message:
        "Emiterea facturilor reale este dezactivată pentru această societate până la confirmarea explicită a administratorului în Configurare Fiscală. Puteți salva documentul ca Ciornă (Draft).",
    };
  }

  const allowedRoles = sanitizeAllowedCompanyRoles(
    companyCfg.allowedRoles,
    defaults.defaultAllowedRoles,
  );
  if (!checkUserCompanyPermission(params.operatorRole, allowedRoles)) {
    return {
      ok: false,
      code: "ROLE_FORBIDDEN",
      message: `Rolul curent (${params.operatorRole}) nu are permisiune de emitere facturi pentru ${companyCfg.companyName || defaults.companyName}.`,
    };
  }

  if (!counterSnap.exists) {
    return {
      ok: false,
      code: "SERIES_NOT_CONFIGURED",
      message: `Seria ${series} pentru CUI ${cuiNormalized} nu este configurată. Administratorul trebuie să configureze numărul inițial și data activării.`,
    };
  }

  const counterData = counterSnap.data() as Partial<InvoiceCounterDocument>;
  if (
    counterData.isConfigured !== true ||
    typeof counterData.initialNumber !== "number" ||
    !Number.isInteger(counterData.initialNumber) ||
    counterData.initialNumber < 1 ||
    !isValidIsoDateOnly(counterData.activationDate)
  ) {
    return {
      ok: false,
      code: "SERIES_NOT_CONFIGURED",
      message: `Configurația numerotării pentru seria ${series} (CUI ${cuiNormalized}) este incompletă.`,
    };
  }

  const allocatedNumber = counterData.nextNumber;
  if (
    typeof allocatedNumber !== "number" ||
    !Number.isInteger(allocatedNumber) ||
    allocatedNumber < counterData.initialNumber
  ) {
    return {
      ok: false,
      code: "COUNTER_INVALID",
      message: `Contorul seriei ${series} (CUI ${cuiNormalized}) are o stare invalidă (${String(allocatedNumber)}).`,
    };
  }

  const paddingLength =
    typeof counterData.paddingLength === "number" &&
    counterData.paddingLength >= 1 &&
    counterData.paddingLength <= 10
      ? counterData.paddingLength
      : 4;
  const formattedNumber = formatSeriesInvoiceNumber(series, allocatedNumber, paddingLength);
  const nowIso = new Date().toISOString();
  const invoiceId = `${cuiNormalized}_${formattedNumber}`;
  const invoiceRef = refs.invoices.doc(invoiceId);

  // Guard against overwriting any existing issued invoice document with the same number
  const existingInvDoc = await tx.get(invoiceRef);
  if (existingInvDoc.exists) {
    return {
      ok: false,
      code: "COUNTER_INVALID",
      message: `Factura ${formattedNumber} există deja în optical-facturare. Numerele emise nu pot fi suprascrise sau reutilizate.`,
    };
  }

  const supplierSnapshot = {
    companyKey: params.companyKey,
    name: String(companyCfg.companyName || defaults.companyName),
    cui: String(companyCfg.cui || defaults.cui),
    cuiNormalized,
    regCom: String(companyCfg.regCom || defaults.regCom),
    address: String(companyCfg.address || defaults.address),
    city: String(companyCfg.city || defaults.city),
    county: String(companyCfg.county || defaults.county),
    iban: String(companyCfg.iban || defaults.iban),
    bank: String(companyCfg.bank || defaults.bank),
    swift: String(companyCfg.swift || defaults.swift || ""),
    email: String(companyCfg.email || defaults.email || ""),
    phone: String(companyCfg.phone || defaults.phone || ""),
    vatPayer: typeof companyCfg.vatPayer === "boolean" ? companyCfg.vatPayer : defaults.vatPayer,
    vatExemptionNote: String(companyCfg.vatExemptionNote || defaults.vatExemptionNote || ""),
  };

  const invoiceDoc = params.buildInvoiceDocument({
    invoiceId,
    sequenceNumber: allocatedNumber,
    formattedNumber,
    series,
    supplierSnapshot,
    nowIso,
  });

  // Atomic writes: immutable invoice + monotonic counter increment + idempotency record + audit log
  tx.set(invoiceRef, {
    ...invoiceDoc,
    id: invoiceId,
    isDraft: false,
    isImmutable: true,
    companyKey: params.companyKey,
    companyCuiNormalized: cuiNormalized,
    series,
    invoiceNumber: allocatedNumber,
    invoiceNumberFormatted: formattedNumber,
    createdAt: nowIso,
    createdBy: params.actorEmail,
    updatedAt: nowIso,
  });

  tx.update(counterRef, {
    lastIssuedNumber: allocatedNumber,
    nextNumber: allocatedNumber + 1,
    updatedAt: nowIso,
    updatedBy: params.actorEmail,
  });

  tx.set(idempotencyRef, {
    keyHash,
    companyCuiNormalized: cuiNormalized,
    series,
    invoiceId,
    sequenceNumber: allocatedNumber,
    formattedNumber,
    status: "allocated",
    actorEmail: params.actorEmail,
    createdAt: nowIso,
  });

  const auditRef = refs.invoiceAuditLogs.doc();
  tx.set(auditRef, {
    id: auditRef.id,
    action: "INVOICE_CREATED",
    companyCuiNormalized: cuiNormalized,
    series,
    entityCollection: INVOICE_COLLECTIONS.invoices,
    entityId: invoiceId,
    actorEmail: params.actorEmail,
    outcome: "success",
    details: {
      sequenceNumber: allocatedNumber,
      formattedNumber,
      operatorRole: params.operatorRole,
      fromDraftId: draftSnap?.exists ? params.draftId || null : null,
      anafAutoTransmitted: false,
    },
    createdAt: nowIso,
  });

  if (draftRef && draftSnap?.exists) {
    tx.delete(draftRef);
  }

  return {
    ok: true,
    idempotentReplay: false,
    invoiceId,
    sequenceNumber: allocatedNumber,
    formattedNumber,
    invoice: {
      ...invoiceDoc,
      id: invoiceId,
      isDraft: false,
      isImmutable: true,
      companyKey: params.companyKey,
      companyCuiNormalized: cuiNormalized,
      series,
      invoiceNumber: allocatedNumber,
      invoiceNumberFormatted: formattedNumber,
      createdAt: nowIso,
      createdBy: params.actorEmail,
      updatedAt: nowIso,
    },
  };
}

// 1. GET /api/invoice/workspace — Load optical-facturare invoices, drafts, catalog & authoritative counters
app.get(
  "/api/invoice/workspace",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicInvoiceStaff,
  createRateLimiter(60, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const operatorRole = String((req as any).clinicOperatorRole || "admin");

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) nu este disponibilă.",
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const companyKeys: InvoiceCompanyKey[] = ["optinoe", "opticenter"];

      const [invoicesSnap, draftsSnap, productsSnap, ...cfgAndCounterSnaps] = await Promise.all([
        withFirestoreTimeout<any>(refs.invoices.limit(300).get()),
        withFirestoreTimeout<any>(refs.invoiceDrafts.limit(150).get()),
        withFirestoreTimeout<any>(refs.invoiceProducts.limit(400).get()),
        ...companyKeys.flatMap((ck) => {
          const def = INVOICE_COMPANIES_DEFAULTS[ck];
          return [
            withFirestoreTimeout<any>(refs.clinicConfig.doc(buildCompanyConfigDocId(def.cuiNormalized)).get()),
            withFirestoreTimeout<any>(
              refs.invoiceCounters.doc(buildInvoiceCounterDocId(def.cuiNormalized, def.defaultSeries)).get(),
            ),
          ];
        }),
      ]);

      const companies: Record<string, any> = {};
      for (let i = 0; i < companyKeys.length; i++) {
        const ck = companyKeys[i];
        const def = INVOICE_COMPANIES_DEFAULTS[ck];
        const cfgSnap = cfgAndCounterSnaps[i * 2];
        const defaultCounterSnap = cfgAndCounterSnaps[i * 2 + 1];
        const cfgData = cfgSnap?.exists
          ? (cfgSnap.data() as Partial<InvoiceClinicFiscalConfigDocument>)
          : null;
        const activeSeries = normalizeInvoiceSeries(cfgData?.series || def.defaultSeries);
        let counterSnap = defaultCounterSnap;
        if (activeSeries !== def.defaultSeries) {
          counterSnap = await withFirestoreTimeout<any>(
            refs.invoiceCounters.doc(buildInvoiceCounterDocId(def.cuiNormalized, activeSeries)).get(),
          ).catch(() => null);
        }
        const counterData = counterSnap?.exists
          ? (counterSnap.data() as Partial<InvoiceCounterDocument>)
          : null;
        const paddingLength =
          typeof counterData?.paddingLength === "number"
            ? counterData.paddingLength
            : def.defaultPaddingLength;
        const allowedRoles = sanitizeAllowedCompanyRoles(
          cfgData?.allowedRoles,
          def.defaultAllowedRoles,
        );

        companies[ck] = {
          companyKey: ck,
          moduleType: ck === "opticenter" ? "optical" : "medical",
          companyName: cfgData?.companyName || def.companyName,
          cui: cfgData?.cui || def.cui,
          cuiNormalized: def.cuiNormalized,
          regCom: cfgData?.regCom || def.regCom,
          address: cfgData?.address || def.address,
          city: cfgData?.city || def.city,
          county: cfgData?.county || def.county,
          iban: cfgData?.iban || def.iban,
          bank: cfgData?.bank || def.bank,
          swift: cfgData?.swift || def.swift || "",
          email: cfgData?.email || def.email || "",
          phone: cfgData?.phone || def.phone || "",
          vatPayer: typeof cfgData?.vatPayer === "boolean" ? cfgData.vatPayer : def.vatPayer,
          defaultVatRate:
            typeof cfgData?.defaultVatRate === "number" ? cfgData.defaultVatRate : def.defaultVatRate,
          vatExemptionNote: cfgData?.vatExemptionNote || def.vatExemptionNote || "",
          series: activeSeries,
          paddingLength,
          allowedRoles,
          canIssueWithCurrentRole: checkUserCompanyPermission(operatorRole, allowedRoles),
          realIssuingEnabled: cfgData?.realIssuingEnabled === true,
          realTransmissionEnabled: ANAF_REAL_TRANSMISSION_ENABLED,
          counter: {
            isConfigured: counterData?.isConfigured === true,
            initialNumber: typeof counterData?.initialNumber === "number" ? counterData.initialNumber : null,
            lastIssuedNumber:
              typeof counterData?.lastIssuedNumber === "number" ? counterData.lastIssuedNumber : null,
            nextNumber: typeof counterData?.nextNumber === "number" ? counterData.nextNumber : null,
            nextFormattedPreview:
              counterData?.isConfigured === true && typeof counterData?.nextNumber === "number"
                ? formatSeriesInvoiceNumber(activeSeries, counterData.nextNumber, paddingLength)
                : null,
            activationDate:
              typeof counterData?.activationDate === "string" ? counterData.activationDate : null,
          },
        };
      }

      const invoices = (invoicesSnap?.docs || [])
        .map((d: any) => ({ ...(d.data() || {}), id: d.id, storageSource: "optical_facturare" }))
        .sort((a: any, b: any) =>
          String(b.createdAt || b.issueDate || "").localeCompare(String(a.createdAt || a.issueDate || "")),
        );

      const drafts = (draftsSnap?.docs || [])
        .map((d: any) => ({ ...(d.data() || {}), id: d.id, isDraft: true }))
        .sort((a: any, b: any) =>
          String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")),
        );

      const products = (productsSnap?.docs || [])
        .map((d: any) => ({ ...(d.data() || {}), id: d.id }))
        .sort((a: any, b: any) => String(a.name || "").localeCompare(String(b.name || ""), "ro"));

      return res.status(200).json({
        success: true,
        projectId: initResult.projectId,
        operatorRole,
        companies,
        invoices,
        drafts,
        products,
        realTransmissionEnabled: ANAF_REAL_TRANSMISSION_ENABLED,
        timestamp: new Date().toISOString(),
      });
    } catch {
      console.error("[InvoiceWorkspace] Încărcarea spațiului de facturare optical-facturare a eșuat.");
      return res.status(500).json({
        success: false,
        error: "Nu s-au putut încărca datele de facturare din optical-facturare.",
      });
    }
  },
);

// 2. POST /api/invoice/issue — Single-transaction atomic invoice issuance exclusively in optical-facturare
app.post(
  "/api/invoice/issue",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicInvoiceStaff,
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = String((req as any).firebaseUser?.email || "staff").toLowerCase().trim();
    const operatorRole = String((req as any).clinicOperatorRole || "admin");
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, any>;

    const moduleType: "optical" | "medical" = body.moduleType === "medical" ? "medical" : "optical";
    const companyKey: InvoiceCompanyKey =
      body.companyKey === "optinoe" || body.companyKey === "opticenter"
        ? body.companyKey
        : moduleType === "medical"
          ? "optinoe"
          : "opticenter";
    const defaults = INVOICE_COMPANIES_DEFAULTS[companyKey];

    const idempotencyKey =
      typeof body.idempotencyKey === "string" && body.idempotencyKey.trim().length >= 8
        ? body.idempotencyKey.trim()
        : "";
    if (!idempotencyKey) {
      return res.status(400).json({
        success: false,
        error: "Lipsește cheia de idempotency pentru emiterea atomică.",
      });
    }

    const issueDate = typeof body.issueDate === "string" ? body.issueDate.trim() : "";
    const dueDate = typeof body.dueDate === "string" ? body.dueDate.trim() : issueDate;
    if (!isValidIsoDateOnly(issueDate) || !isValidIsoDateOnly(dueDate)) {
      return res.status(400).json({
        success: false,
        error: "Data emiterii și scadența trebuie să fie date valide (YYYY-MM-DD).",
      });
    }

    const clientName = typeof body.clientName === "string" ? body.clientName.trim() : "";
    const clientType: "pf" | "pj" = body.clientType === "pj" ? "pj" : "pf";
    const clientCuiOrCnp = typeof body.clientCuiOrCnp === "string" ? body.clientCuiOrCnp.trim() : "";
    if (!clientName) {
      return res.status(400).json({
        success: false,
        error: "Numele clientului / societății este obligatoriu.",
      });
    }
    if (clientType === "pj" && !clientCuiOrCnp) {
      return res.status(400).json({
        success: false,
        error: "Pentru persoane juridice, CUI-ul clientului este obligatoriu.",
      });
    }

    const rawItems = Array.isArray(body.items) ? body.items : [];
    const cleanedItems = rawItems
      .filter((it: any) => it && typeof it.name === "string" && it.name.trim())
      .map((it: any) => ({
        name: String(it.name).trim().slice(0, 240),
        unit: String(it.unit || "buc").trim().slice(0, 24),
        quantity: Number(it.quantity) || 0,
        unitPrice: Number(it.unitPrice) || 0,
        vatRate: Number(it.vatRate) || 0,
        discountPercent: Number(it.discountPercent) || 0,
        discountAmount: Number(it.discountAmount) || 0,
      }));
    if (cleanedItems.length === 0) {
      return res.status(400).json({
        success: false,
        error: "Adăugați cel puțin un produs sau serviciu pe factură.",
      });
    }

    const notes = typeof body.notes === "string" ? body.notes.trim().slice(0, 1000) : "";
    const medicalFlags = Array.from(
      new Set(
        [notes, clientName, ...cleanedItems.map((it) => it.name)].flatMap((txt) =>
          detectBackendMedicalPii(txt || ""),
        ),
      ),
    );
    if (medicalFlags.length > 0) {
      return res.status(400).json({
        success: false,
        error:
          "Emitere blocată: au fost detectate date medicale/diagnostice în câmpurile fiscale. Eliminați informațiile medicale din descrieri și observații.",
        medicalPiiFlags: medicalFlags,
      });
    }

    const documentType: "standard" | "storno" = body.documentType === "storno" ? "storno" : "standard";
    const originalInvoiceRef =
      documentType === "storno" && body.originalInvoiceRef?.invoiceNumberFormatted
        ? {
            invoiceNumberFormatted: String(body.originalInvoiceRef.invoiceNumberFormatted).trim().slice(0, 64),
            issueDate: isValidIsoDateOnly(body.originalInvoiceRef.issueDate)
              ? String(body.originalInvoiceRef.issueDate).trim()
              : issueDate,
            reason:
              typeof body.originalInvoiceRef.reason === "string"
                ? body.originalInvoiceRef.reason.trim().slice(0, 300)
                : "",
          }
        : null;
    if (documentType === "storno" && !originalInvoiceRef) {
      return res.status(400).json({
        success: false,
        error: "Factura storno (381) necesită referința facturii originale (număr și dată).",
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) nu este disponibilă.",
      });
    }

    const dbInstance = initResult.invoiceDb;
    const refs = getInvoiceCollectionRefs(dbInstance);

    // Resolve company configured series (never trust arbitrary UI-guessed series/number)
    const cfgSnap = await withFirestoreTimeout<any>(
      refs.clinicConfig.doc(buildCompanyConfigDocId(defaults.cuiNormalized)).get(),
    ).catch(() => null);
    const savedCfg = cfgSnap?.exists
      ? (cfgSnap.data() as Partial<InvoiceClinicFiscalConfigDocument>)
      : null;
    const authoritativeSeries = normalizeInvoiceSeries(savedCfg?.series || defaults.defaultSeries);
    const paymentMethod = typeof body.paymentMethod === "string" ? body.paymentMethod.trim().slice(0, 60) : "Numerar";
    const paymentStatus: "emisa" | "incasata" = body.status === "incasata" ? "incasata" : "emisa";
    const pricesIncludeVat = body.pricesIncludeVat !== false;
    const globalDiscountAmount = Math.max(0, Number(body.globalDiscountAmount) || 0);
    const customerPayload = {
      type: clientType,
      name: clientName,
      cuiOrCnp: clientCuiOrCnp || (clientType === "pf" ? "0000000000000" : ""),
      regCom: typeof body.clientRegCom === "string" ? body.clientRegCom.trim().slice(0, 60) : "",
      address: typeof body.clientAddress === "string" ? body.clientAddress.trim().slice(0, 300) : "",
      city: typeof body.clientCity === "string" ? body.clientCity.trim().slice(0, 80) : "",
      county: typeof body.clientCounty === "string" ? body.clientCounty.trim().slice(0, 80) : "",
      email: typeof body.clientEmail === "string" ? body.clientEmail.trim().slice(0, 150) : "",
      phone: typeof body.clientPhone === "string" ? body.clientPhone.trim().slice(0, 40) : "",
    };

    const preflightSupplier = {
      name: String(savedCfg?.companyName || defaults.companyName),
      cui: String(savedCfg?.cui || defaults.cui),
      cuiNormalized: defaults.cuiNormalized,
      regCom: String(savedCfg?.regCom || defaults.regCom),
      address: String(savedCfg?.address || defaults.address),
      city: String(savedCfg?.city || defaults.city),
      county: String(savedCfg?.county || defaults.county),
      iban: String(savedCfg?.iban || defaults.iban),
      bank: String(savedCfg?.bank || defaults.bank),
      email: String(savedCfg?.email || defaults.email || ""),
      phone: String(savedCfg?.phone || defaults.phone || ""),
      vatPayer: typeof savedCfg?.vatPayer === "boolean" ? savedCfg.vatPayer : defaults.vatPayer,
      vatExemptionNote: String(savedCfg?.vatExemptionNote || defaults.vatExemptionNote || ""),
    };

    // Preflight validation strictly BEFORE running the atomic counter transaction (never consumes a fiscal number on invalid data)
    const preflightUbl = buildBackendRealInvoiceUbl({
      simNumber: `${authoritativeSeries}-PREFLIGHT`,
      series: authoritativeSeries,
      companyKey,
      supplier: preflightSupplier,
      documentType,
      originalInvoiceRef,
      issueDate,
      dueDate,
      paymentMethod,
      pricesIncludeVat,
      globalDiscountAmount,
      notes,
      customer: customerPayload,
      items: cleanedItems,
    });
    if (!preflightUbl.valid) {
      return res.status(400).json({
        success: false,
        code: "INVOICE_VALIDATION_FAILED",
        error: preflightUbl.errors[0] || "Datele facturii nu au trecut validarea fiscală și XML.",
        validationErrors: preflightUbl.errors,
        medicalPiiFlags: preflightUbl.medicalPiiFlags,
      });
    }

    try {
      const txResult = await withFirestoreTimeout<AtomicInvoiceIssuanceResult>(
        dbInstance.runTransaction(async (tx: any) =>
          executeAtomicInvoiceIssuanceInTransaction(tx, refs, {
            companyKey,
            companyCuiNormalized: defaults.cuiNormalized,
            series: authoritativeSeries,
            idempotencyKey,
            actorEmail,
            operatorRole,
            draftId: typeof body.draftId === "string" ? body.draftId.trim() : null,
            buildInvoiceDocument: ({ formattedNumber, sequenceNumber, series, supplierSnapshot }) => {
              const ublBuilt = buildBackendRealInvoiceUbl({
                simNumber: formattedNumber,
                series,
                companyKey,
                supplier: {
                  name: supplierSnapshot.name,
                  cui: supplierSnapshot.cui,
                  cuiNormalized: supplierSnapshot.cuiNormalized,
                  regCom: supplierSnapshot.regCom,
                  address: supplierSnapshot.address,
                  city: supplierSnapshot.city,
                  county: supplierSnapshot.county,
                  iban: supplierSnapshot.iban,
                  bank: supplierSnapshot.bank,
                  email: supplierSnapshot.email,
                  phone: supplierSnapshot.phone,
                  vatPayer: supplierSnapshot.vatPayer,
                  vatExemptionNote: supplierSnapshot.vatExemptionNote,
                },
                documentType,
                originalInvoiceRef,
                issueDate,
                dueDate,
                paymentMethod,
                pricesIncludeVat,
                globalDiscountAmount,
                notes,
                customer: customerPayload,
                items: cleanedItems,
              });

              if (!ublBuilt.valid || !ublBuilt.xml) {
                const err = new Error(
                  ublBuilt.errors[0] || "Generarea XML UBL pentru factura reală a eșuat.",
                );
                (err as any).code = "INVOICE_VALIDATION_FAILED";
                (err as any).validationErrors = ublBuilt.errors;
                (err as any).medicalPiiFlags = ublBuilt.medicalPiiFlags;
                throw err;
              }

              const xmlStr = ublBuilt.xml;
              const xmlSha256 = crypto.createHash("sha256").update(xmlStr, "utf8").digest("hex");

              return {
                moduleType,
                documentType,
                originalInvoiceRef,
                series,
                invoiceNumber: sequenceNumber,
                invoiceNumberFormatted: formattedNumber,
                issueDate,
                dueDate,
                paymentMethod,
                status: paymentStatus,
                fiscalStatus: documentType === "storno" ? "stornata" : "emisa",
                anafStatus: "neconfigurat",
                pricesIncludeVat,
                supplier: supplierSnapshot,
                clientType,
                clientName: customerPayload.name,
                clientCuiOrCnp: customerPayload.cuiOrCnp,
                clientRegCom: customerPayload.regCom,
                clientAddress: customerPayload.address,
                clientCity: customerPayload.city,
                clientCounty: customerPayload.county,
                clientEmail: customerPayload.email,
                clientPhone: customerPayload.phone,
                items: ublBuilt.computedLines,
                subtotalNet: ublBuilt.totals.subtotalNet,
                totalVat: ublBuilt.totals.totalVat,
                grandTotal: ublBuilt.totals.grandTotal,
                totals: ublBuilt.totals,
                notes,
                issuedByName: typeof body.issuedByName === "string" ? body.issuedByName.trim() : "",
                issuedByCnp: typeof body.issuedByCnp === "string" ? body.issuedByCnp.trim() : "",
                delegateName: typeof body.delegateName === "string" ? body.delegateName.trim() : "",
                delegateIdCard: typeof body.delegateIdCard === "string" ? body.delegateIdCard.trim() : "",
                linkedOrderNumber:
                  typeof body.linkedOrderNumber === "string" ? body.linkedOrderNumber.trim() : "",
                linkedPatientId:
                  typeof body.linkedPatientId === "string" ? body.linkedPatientId.trim() : "",
                xmlContent: xmlStr,
                xmlSha256,
                xmlValidationScope: "internal_structural_only",
                officialRoCiusValidated: false,
                spvStatus: "pending",
                storageArchiveStatus: "pending_retry",
              };
            },
          }),
        ),
      );

      if (!txResult.ok) {
        const statusCode =
          txResult.code === "REAL_ISSUING_DISABLED" || txResult.code === "ROLE_FORBIDDEN"
            ? 403
            : txResult.code === "SERIES_NOT_CONFIGURED" || txResult.code === "COUNTER_INVALID"
              ? 409
              : 400;
        return res.status(statusCode).json({
          success: false,
          code: txResult.code,
          error: txResult.message || "Emiterea atomică a facturii a eșuat.",
        });
      }

      // Archive XML in optical-facturare Firebase Storage and record status explicitly for retry visibility
      const inv = txResult.invoice;
      let storageArchiveStatus: "archived" | "pending_retry" = inv?.storageXmlPath
        ? "archived"
        : "pending_retry";
      if (!txResult.idempotentReplay && inv?.xmlContent && initResult.invoiceStorage && txResult.invoiceId) {
        const [yyyy, mm] = issueDate.split("-");
        const archivePath = `invoices/${defaults.cuiNormalized}/${yyyy}/${mm}/${txResult.formattedNumber}.xml`;
        let archiveRes: any = null;
        let archiveErrMsg: string | null = null;
        try {
          archiveRes = await archiveInvoiceArtifactToStorage(
            initResult.invoiceStorage,
            archivePath,
            Buffer.from(String(inv.xmlContent), "utf8"),
            "application/xml; charset=utf-8",
            {
              companyCuiNormalized: defaults.cuiNormalized,
              series: authoritativeSeries,
              formattedNumber: String(txResult.formattedNumber || ""),
            },
          );
          if (!archiveRes?.archived) {
            archiveErrMsg = archiveRes?.error || "Arhivarea XML în Storage nu a confirmat salvarea.";
          }
        } catch (err: any) {
          archiveErrMsg = err instanceof Error ? err.message : "Eroare la arhivarea XML în Storage.";
        }

        if (archiveRes?.archived) {
          storageArchiveStatus = "archived";
          await refs.invoices
            .doc(txResult.invoiceId)
            .update({
              storageXmlPath: archiveRes.path,
              storageArchive: archiveRes,
              storageArchiveStatus: "archived",
              storageArchiveError: null,
            })
            .catch(() => undefined);
        } else {
          storageArchiveStatus = "pending_retry";
          await refs.invoices
            .doc(txResult.invoiceId)
            .update({
              storageArchiveStatus: "pending_retry",
              storageArchiveError: String(archiveErrMsg || "Arhivare în așteptare.").slice(0, 300),
            })
            .catch(() => undefined);
        }
      }

      return res.status(200).json({
        success: true,
        idempotentReplay: Boolean(txResult.idempotentReplay),
        invoiceId: txResult.invoiceId,
        sequenceNumber: txResult.sequenceNumber,
        formattedNumber: txResult.formattedNumber,
        storageArchiveStatus,
        invoice: txResult.invoice ? { ...txResult.invoice, storageArchiveStatus } : txResult.invoice,
        message: txResult.idempotentReplay
          ? txResult.message
          : storageArchiveStatus === "pending_retry"
            ? `Factura ${txResult.formattedNumber} a fost emisă atomic, însă arhivarea XML în Storage necesită reîncercare.`
            : `Factura ${txResult.formattedNumber} a fost emisă atomic în optical-facturare.`,
      });
    } catch (err: any) {
      if (err?.code === "INVOICE_VALIDATION_FAILED") {
        return res.status(400).json({
          success: false,
          code: "INVOICE_VALIDATION_FAILED",
          error: err.message || "Datele facturii nu au trecut validarea fiscală și XML.",
          validationErrors: Array.isArray(err.validationErrors) ? err.validationErrors : [],
          medicalPiiFlags: Array.isArray(err.medicalPiiFlags) ? err.medicalPiiFlags : [],
        });
      }
      console.error("[InvoiceIssue] Tranzacția atomică de emitere factură a eșuat.");
      return res.status(500).json({
        success: false,
        error: "Eroare internă la emiterea atomică a facturii.",
      });
    }
  },
);

// 2B. POST /api/invoice/archive-retry — Retry archiving XML for an issued invoice whose Storage copy is pending
app.post(
  "/api/invoice/archive-retry",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicInvoiceStaff,
  createRateLimiter(20, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = String((req as any).firebaseUser?.email || "staff").toLowerCase().trim();
    const invoiceId = typeof req.body?.invoiceId === "string" ? req.body.invoiceId.trim() : "";
    if (!invoiceId || !/^[A-Za-z0-9_-]{3,128}$/.test(invoiceId)) {
      return res.status(400).json({ success: false, error: "Identificatorul facturii este invalid." });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      !initResult.invoiceStorage ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date sau Storage optical-facturare nu este disponibilă.",
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const invRef = refs.invoices.doc(invoiceId);
      const snap = await withFirestoreTimeout<any>(invRef.get());
      if (!snap?.exists) {
        return res.status(404).json({ success: false, error: "Factura nu a fost găsită." });
      }
      const inv = snap.data() || {};
      if (!inv.xmlContent) {
        return res.status(400).json({ success: false, error: "Factura nu conține XML de arhivat." });
      }
      const issueDate = isValidIsoDateOnly(inv.issueDate)
        ? String(inv.issueDate)
        : new Date().toISOString().slice(0, 10);
      const [yyyy, mm] = issueDate.split("-");
      const cuiNorm = normalizeCompanyCui(inv.companyCuiNormalized || inv.supplier?.cuiNormalized || "");
      const formattedNumber = String(inv.invoiceNumberFormatted || inv.formattedNumber || invoiceId).replace(
        /[^A-Za-z0-9_-]/g,
        "_",
      );
      const archivePath = `invoices/${cuiNorm || "unknown"}/${yyyy}/${mm}/${formattedNumber}.xml`;
      const archiveRes = await archiveInvoiceArtifactToStorage(
        initResult.invoiceStorage,
        archivePath,
        Buffer.from(String(inv.xmlContent), "utf8"),
        "application/xml; charset=utf-8",
        {
          companyCuiNormalized: cuiNorm,
          series: String(inv.series || ""),
          formattedNumber,
        },
      );
      if (!archiveRes?.archived) {
        const errText = archiveRes?.error || "Arhivarea XML nu a putut fi finalizată.";
        await invRef
          .update({
            storageArchiveStatus: "pending_retry",
            storageArchiveError: String(errText).slice(0, 300),
            updatedAt: new Date().toISOString(),
          })
          .catch(() => undefined);
        return res.status(502).json({ success: false, error: errText });
      }

      const nowIso = new Date().toISOString();
      await invRef.update({
        storageXmlPath: archiveRes.path,
        storageArchive: archiveRes,
        storageArchiveStatus: "archived",
        storageArchiveError: null,
        updatedAt: nowIso,
      });
      await writeInvoiceAuditLog(initResult.invoiceDb, {
        action: "ARCHIVE_RETRY_SUCCEEDED",
        companyCuiNormalized: cuiNorm || null,
        series: inv.series || null,
        entityCollection: INVOICE_COLLECTIONS.invoices,
        entityId: invoiceId,
        actorEmail,
        outcome: "success",
      }).catch(() => undefined);

      return res.status(200).json({
        success: true,
        invoiceId,
        storageArchiveStatus: "archived",
        storageXmlPath: archiveRes.path,
      });
    } catch {
      return res.status(500).json({
        success: false,
        error: "Nu s-a putut reîncerca arhivarea XML.",
      });
    }
  },
);

// 3. POST /api/invoice/payment-status — Update ONLY collection status (incasata/emisa) on optical-facturare invoices
app.post(
  "/api/invoice/payment-status",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicInvoiceStaff,
  createRateLimiter(40, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = String((req as any).firebaseUser?.email || "staff").toLowerCase().trim();
    const invoiceId = typeof req.body?.invoiceId === "string" ? req.body.invoiceId.trim() : "";
    const status = req.body?.status === "incasata" || req.body?.status === "emisa" ? req.body.status : null;

    if (!invoiceId || !/^[A-Za-z0-9_-]{3,128}$/.test(invoiceId) || !status) {
      return res.status(400).json({
        success: false,
        error: "Parametri invalizi. Doar starea de încasare (incasata / emisa) poate fi actualizată; facturile emise nu pot fi șterse sau anulate direct.",
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) nu este disponibilă.",
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const invRef = refs.invoices.doc(invoiceId);
      const snap = await withFirestoreTimeout<any>(invRef.get());
      if (!snap?.exists) {
        return res.status(404).json({
          success: false,
          error: "Factura nu a fost găsită în optical-facturare. Facturile istorice din baza principală sunt exclusiv pentru consultare și imprimare.",
        });
      }

      const nowIso = new Date().toISOString();
      await withFirestoreTimeout(invRef.update({ status, updatedAt: nowIso }));
      await writeInvoiceAuditLog(initResult.invoiceDb, {
        action: "INVOICE_PAYMENT_STATUS_UPDATED",
        companyCuiNormalized: snap.data()?.companyCuiNormalized || null,
        series: snap.data()?.series || null,
        entityCollection: INVOICE_COLLECTIONS.invoices,
        entityId: invoiceId,
        actorEmail,
        outcome: "success",
        details: { status },
      }).catch(() => undefined);

      return res.status(200).json({
        success: true,
        invoiceId,
        status,
        updatedAt: nowIso,
      });
    } catch {
      return res.status(500).json({
        success: false,
        error: "Nu s-a putut actualiza statusul de încasare.",
      });
    }
  },
);

// 4. POST /api/invoice/drafts — Save or update draft strictly in invoice_drafts (NEVER allocates invoice numbers)
app.post(
  "/api/invoice/drafts",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicInvoiceStaff,
  createRateLimiter(40, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = String((req as any).firebaseUser?.email || "staff").toLowerCase().trim();
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, any>;

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) nu este disponibilă.",
      });
    }

    const moduleType: "optical" | "medical" = body.moduleType === "medical" ? "medical" : "optical";
    const companyKey: InvoiceCompanyKey = moduleType === "medical" ? "optinoe" : "opticenter";
    const defaults = INVOICE_COMPANIES_DEFAULTS[companyKey];
    const requestedDraftId =
      typeof body.id === "string" && /^[A-Za-z0-9_-]{3,90}$/.test(body.id.trim())
        ? body.id.trim()
        : `draft_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;

    const rawItems = Array.isArray(body.items) ? body.items : [];
    const safeItems = rawItems.slice(0, 100).map((it: any, idx: number) => {
      const rawQty = Number(it?.quantity);
      const rawPrice = Number(it?.unitPrice);
      const rawVat = Number(it?.vatRate);
      const rawDiscPct = Number(it?.discountPercent);
      const rawDiscAmt = Number(it?.discountAmount);
      return {
        id:
          typeof it?.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(it.id.trim())
            ? it.id.trim()
            : `line_${idx + 1}`,
        name: typeof it?.name === "string" ? it.name.trim().slice(0, 240) : "",
        unit: typeof it?.unit === "string" ? it.unit.trim().slice(0, 24) : "buc",
        quantity:
          Number.isFinite(rawQty) && rawQty !== 0
            ? Math.max(-100_000, Math.min(100_000, rawQty))
            : 1,
        unitPrice:
          Number.isFinite(rawPrice) && rawPrice >= 0
            ? Math.min(10_000_000, roundFiscalMoney(rawPrice))
            : 0,
        vatRate:
          Number.isFinite(rawVat) ? Math.max(0, Math.min(100, roundFiscalMoney(rawVat))) : 0,
        discountPercent:
          Number.isFinite(rawDiscPct) ? Math.max(0, Math.min(100, roundFiscalMoney(rawDiscPct))) : 0,
        discountAmount:
          Number.isFinite(rawDiscAmt) && rawDiscAmt >= 0
            ? Math.min(10_000_000, roundFiscalMoney(rawDiscAmt))
            : 0,
      };
    });

    const draftDocumentType: "standard" | "storno" = body.documentType === "storno" ? "storno" : "standard";
    const nowIso = new Date().toISOString();
    const safeIssueDate = isValidIsoDateOnly(body.issueDate) ? body.issueDate : nowIso.slice(0, 10);
    const safeDueDate = isValidIsoDateOnly(body.dueDate) ? body.dueDate : safeIssueDate;

    let sanitizedOriginalInvoiceRef: {
      invoiceId?: string;
      invoiceNumberFormatted: string;
      issueDate: string;
      reason?: string;
    } | null = null;
    if (
      draftDocumentType === "storno" &&
      body.originalInvoiceRef &&
      typeof body.originalInvoiceRef === "object"
    ) {
      const refNum =
        typeof body.originalInvoiceRef.invoiceNumberFormatted === "string"
          ? body.originalInvoiceRef.invoiceNumberFormatted.trim().slice(0, 64)
          : "";
      if (refNum) {
        sanitizedOriginalInvoiceRef = {
          ...(typeof body.originalInvoiceRef.invoiceId === "string" &&
          /^[A-Za-z0-9_-]{1,128}$/.test(body.originalInvoiceRef.invoiceId.trim())
            ? { invoiceId: body.originalInvoiceRef.invoiceId.trim() }
            : {}),
          invoiceNumberFormatted: refNum,
          issueDate: isValidIsoDateOnly(body.originalInvoiceRef.issueDate)
            ? body.originalInvoiceRef.issueDate
            : safeIssueDate,
          ...(typeof body.originalInvoiceRef.reason === "string" &&
          body.originalInvoiceRef.reason.trim()
            ? { reason: body.originalInvoiceRef.reason.trim().slice(0, 300) }
            : {}),
        };
      }
    }

    const ALLOWED_PAYMENT_METHODS = new Set([
      "Numerar",
      "Card",
      "Transfer bancar",
      "Ordin de plată",
      "Bon / Card",
      "Ramburs",
    ]);
    const rawPaymentMethod =
      typeof body.paymentMethod === "string" ? body.paymentMethod.trim().slice(0, 60) : "Numerar";
    const safePaymentMethod = ALLOWED_PAYMENT_METHODS.has(rawPaymentMethod)
      ? rawPaymentMethod
      : "Numerar";
    const rawGrandTotalPreview = Number(body.grandTotalPreview);
    const safeGrandTotalPreview = Number.isFinite(rawGrandTotalPreview)
      ? Math.max(-100_000_000, Math.min(100_000_000, roundFiscalMoney(rawGrandTotalPreview)))
      : 0;

    const draftDoc = {
      id: requestedDraftId,
      isDraft: true,
      fiscalValue: false,
      moduleType,
      companyKey,
      companyCuiNormalized: defaults.cuiNormalized,
      documentType: draftDocumentType,
      originalInvoiceRef: sanitizedOriginalInvoiceRef,
      issueDate: safeIssueDate,
      dueDate: safeDueDate,
      paymentMethod: safePaymentMethod,
      pricesIncludeVat: body.pricesIncludeVat !== false,
      clientType: body.clientType === "pj" ? "pj" : "pf",
      clientName: typeof body.clientName === "string" ? body.clientName.trim().slice(0, 200) : "",
      clientCuiOrCnp: typeof body.clientCuiOrCnp === "string" ? body.clientCuiOrCnp.trim().slice(0, 40) : "",
      clientRegCom: typeof body.clientRegCom === "string" ? body.clientRegCom.trim().slice(0, 60) : "",
      clientAddress: typeof body.clientAddress === "string" ? body.clientAddress.trim().slice(0, 240) : "",
      clientCity: typeof body.clientCity === "string" ? body.clientCity.trim().slice(0, 80) : "",
      clientCounty: typeof body.clientCounty === "string" ? body.clientCounty.trim().slice(0, 80) : "",
      clientEmail: typeof body.clientEmail === "string" ? body.clientEmail.trim().slice(0, 120) : "",
      clientPhone: typeof body.clientPhone === "string" ? body.clientPhone.trim().slice(0, 40) : "",
      notes: typeof body.notes === "string" ? body.notes.trim().slice(0, 1000) : "",
      issuedByName: typeof body.issuedByName === "string" ? body.issuedByName.trim().slice(0, 120) : "",
      issuedByCnp: typeof body.issuedByCnp === "string" ? body.issuedByCnp.trim().slice(0, 30) : "",
      delegateName: typeof body.delegateName === "string" ? body.delegateName.trim().slice(0, 120) : "",
      delegateIdCard: typeof body.delegateIdCard === "string" ? body.delegateIdCard.trim().slice(0, 60) : "",
      linkedOrderNumber:
        typeof body.linkedOrderNumber === "string" ? body.linkedOrderNumber.trim().slice(0, 60) : "",
      linkedPatientId:
        typeof body.linkedPatientId === "string" ? body.linkedPatientId.trim().slice(0, 80) : "",
      items: safeItems,
      grandTotalPreview: safeGrandTotalPreview,
      updatedAt: nowIso,
      updatedBy: actorEmail,
      createdAt:
        typeof body.createdAt === "string" && /^\d{4}-\d{2}-\d{2}T/.test(body.createdAt)
          ? body.createdAt.slice(0, 40)
          : nowIso,
    };

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      await withFirestoreTimeout(refs.invoiceDrafts.doc(requestedDraftId).set(draftDoc, { merge: true }));
      await writeInvoiceAuditLog(initResult.invoiceDb, {
        action: "INVOICE_DRAFT_SAVED",
        companyCuiNormalized: defaults.cuiNormalized,
        series: null,
        entityCollection: INVOICE_COLLECTIONS.invoiceDrafts,
        entityId: requestedDraftId,
        actorEmail,
        outcome: "success",
        details: { moduleType, itemCount: safeItems.length },
      }).catch(() => undefined);

      return res.status(200).json({
        success: true,
        draft: draftDoc,
        message: "Ciorna de factură a fost salvată în optical-facturare (fără consum de număr fiscal).",
      });
    } catch {
      return res.status(500).json({
        success: false,
        error: "Nu s-a putut salva ciorna în optical-facturare.",
      });
    }
  },
);

// 5. DELETE /api/invoice/drafts/:id — Delete ONLY drafts (issued invoices are strictly immutable & cannot be deleted)
app.delete(
  "/api/invoice/drafts/:id",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicInvoiceStaff,
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = String((req as any).firebaseUser?.email || "staff").toLowerCase().trim();
    const draftId = typeof req.params.id === "string" ? req.params.id.trim() : "";

    if (!draftId || !/^[A-Za-z0-9_-]{3,90}$/.test(draftId)) {
      return res.status(400).json({
        success: false,
        error: "Identificatorul ciornei este invalid.",
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) nu este disponibilă.",
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const draftRef = refs.invoiceDrafts.doc(draftId);
      const snap = await withFirestoreTimeout<any>(draftRef.get());
      if (!snap?.exists) {
        return res.status(404).json({
          success: false,
          error: "Ciorna nu a fost găsită.",
        });
      }
      await withFirestoreTimeout(draftRef.delete());
      await writeInvoiceAuditLog(initResult.invoiceDb, {
        action: "INVOICE_DRAFT_DELETED",
        companyCuiNormalized: snap.data()?.companyCuiNormalized || null,
        series: null,
        entityCollection: INVOICE_COLLECTIONS.invoiceDrafts,
        entityId: draftId,
        actorEmail,
        outcome: "success",
      }).catch(() => undefined);

      return res.status(200).json({
        success: true,
        deletedDraftId: draftId,
        message: "Ciorna a fost ștearsă (contoarele de numerotare nu sunt afectate).",
      });
    } catch {
      return res.status(500).json({
        success: false,
        error: "Nu s-a putut șterge ciorna.",
      });
    }
  },
);

// 6. GET/POST/DELETE /api/invoice/products — Catalog CRUD exclusively in optical-facturare
app.get(
  "/api/invoice/products",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicInvoiceStaff,
  createRateLimiter(60, 60_000),
  async (_req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) nu este disponibilă.",
      });
    }
    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const snap = await withFirestoreTimeout<any>(refs.invoiceProducts.limit(400).get());
      const products = (snap?.docs || [])
        .map((d: any) => ({ ...(d.data() || {}), id: d.id }))
        .sort((a: any, b: any) => String(a.name || "").localeCompare(String(b.name || ""), "ro"));
      return res.status(200).json({ success: true, products });
    } catch {
      return res.status(500).json({ success: false, error: "Nu s-a putut încărca catalogul de produse." });
    }
  },
);

app.post(
  "/api/invoice/products",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicInvoiceStaff,
  createRateLimiter(40, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = String((req as any).firebaseUser?.email || "staff").toLowerCase().trim();
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, any>;

    const name = typeof body.name === "string" ? body.name.trim() : "";
    const unitPrice = Number(body.unitPrice);
    const vatRate = Number(body.vatRate);
    if (!name || name.length > 200) {
      return res.status(400).json({ success: false, error: "Denumirea produsului/serviciului este obligatorie." });
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isFinite(vatRate) || vatRate < 0 || vatRate > 100) {
      return res.status(400).json({ success: false, error: "Prețul și cota TVA trebuie să fie valori numerice valide." });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) nu este disponibilă.",
      });
    }

    const targetId =
      typeof body.id === "string" && /^[A-Za-z0-9_-]{3,90}$/.test(body.id.trim())
        ? body.id.trim()
        : `prod_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const productModule: "optical" | "medical" | "both" =
      body.module === "medical" || body.module === "both" ? body.module : "optical";
    const nowIso = new Date().toISOString();

    const payload = {
      id: targetId,
      name,
      unit: typeof body.unit === "string" && body.unit.trim() ? body.unit.trim().slice(0, 24) : "buc",
      unitPrice: roundFiscalMoney(unitPrice),
      vatRate,
      module: productModule,
      priceIncludesVat: body.priceIncludesVat !== false,
      updatedAt: nowIso,
      updatedBy: actorEmail,
    };

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      await withFirestoreTimeout(refs.invoiceProducts.doc(targetId).set(payload, { merge: true }));
      await writeInvoiceAuditLog(initResult.invoiceDb, {
        action: "PRODUCT_UPDATED",
        series: null,
        entityCollection: INVOICE_COLLECTIONS.invoiceProducts,
        entityId: targetId,
        actorEmail,
        outcome: "success",
        details: { name: name.slice(0, 80), vatRate, module: productModule },
      }).catch(() => undefined);

      return res.status(200).json({ success: true, product: payload });
    } catch {
      return res.status(500).json({
        success: false,
        error: "Nu s-a putut salva produsul în catalogul optical-facturare.",
      });
    }
  },
);

app.delete(
  "/api/invoice/products/:id",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicInvoiceStaff,
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const actorEmail = String((req as any).firebaseUser?.email || "staff").toLowerCase().trim();
    const productId = typeof req.params.id === "string" ? req.params.id.trim() : "";

    if (!productId || !/^[A-Za-z0-9_-]{3,90}$/.test(productId)) {
      return res.status(400).json({ success: false, error: "Identificatorul produsului este invalid." });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(503).json({
        success: false,
        error: "Baza de date de facturare (optical-facturare) nu este disponibilă.",
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      await withFirestoreTimeout(refs.invoiceProducts.doc(productId).delete());
      await writeInvoiceAuditLog(initResult.invoiceDb, {
        action: "PRODUCT_DELETED",
        series: null,
        entityCollection: INVOICE_COLLECTIONS.invoiceProducts,
        entityId: productId,
        actorEmail,
        outcome: "success",
      }).catch(() => undefined);

      return res.status(200).json({ success: true, deletedProductId: productId });
    } catch {
      return res.status(500).json({
        success: false,
        error: "Nu s-a putut șterge produsul din catalogul optical-facturare.",
      });
    }
  },
);

// Official public ANAF company lookup by CUI (PlatitorTvaRest v9) — used exclusively in InvoiceModal when Firmă (PJ) is selected
const ANAF_PUBLIC_CUI_LOOKUP_URL = "https://webservicesp.anaf.ro/api/PlatitorTvaRest/v9/tva";

app.post(
  "/api/invoice/anaf-cui-lookup",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicInvoiceStaff,
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const rawCui = typeof req.body?.cui === "string" ? req.body.cui.trim() : "";
    const cuiDigits = rawCui
      .toUpperCase()
      .replace(/^RO/, "")
      .replace(/[\s.-]+/g, "");

    if (!/^\d{2,10}$/.test(cuiDigits)) {
      return res.status(400).json({
        success: false,
        error: "Introduceți un CUI valid format din 2–10 cifre (ex: 39902033 sau RO47605610).",
      });
    }

    const cuiNum = Number(cuiDigits);
    if (!Number.isSafeInteger(cuiNum) || cuiNum <= 0) {
      return res.status(400).json({
        success: false,
        error: "CUI invalid.",
      });
    }

    const todayIso = new Date().toISOString().slice(0, 10);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10_000);

    try {
      const upstream = await fetch(ANAF_PUBLIC_CUI_LOOKUP_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify([{ cui: cuiNum, data: todayIso }]),
        signal: controller.signal,
      });

      if (!upstream.ok) {
        return res.status(502).json({
          success: false,
          error: `Serviciul public ANAF a returnat codul HTTP ${upstream.status}. Încercați din nou.`,
        });
      }

      const payload = (await upstream.json().catch(() => null)) as {
        found?: Array<Record<string, any>>;
        notFound?: Array<any>;
      } | null;

      const foundItem = Array.isArray(payload?.found) && payload.found.length > 0 ? payload.found[0] : null;
      const dg = foundItem && typeof foundItem.date_generale === "object" ? foundItem.date_generale : null;

      if (!dg || !String(dg.denumire || "").trim()) {
        return res.status(404).json({
          success: false,
          error: `CUI-ul ${cuiDigits} nu a fost găsit în registrul public ANAF.`,
        });
      }

      const isVatPayer = Boolean(foundItem?.inregistrare_scop_Tva?.scpTVA);
      const isInactive = Boolean(foundItem?.stare_inactiv?.statusInactivi);
      const cleanStr = (v: unknown, maxLen: number): string =>
        typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, maxLen) : "";

      let address = cleanStr(dg.adresa, 300);
      if (!address && foundItem?.adresa_sediu_social && typeof foundItem.adresa_sediu_social === "object") {
        const s = foundItem.adresa_sediu_social;
        address = [
          cleanStr(s.sdenumire_Judet, 60) ? `JUD. ${cleanStr(s.sdenumire_Judet, 60)}` : "",
          cleanStr(s.sdenumire_Localitate, 80),
          cleanStr(s.sdenumire_Strada, 100),
          cleanStr(s.snumar_Strada, 20) ? `NR. ${cleanStr(s.snumar_Strada, 20)}` : "",
          cleanStr(s.sdetalii_Adresa, 120),
        ]
          .filter(Boolean)
          .join(", ")
          .slice(0, 300);
      }

      const phone = cleanStr(dg.telefon, 40);
      const email = cleanStr(dg.email, 120);

      return res.status(200).json({
        success: true,
        company: {
          cui: cuiDigits,
          cif: isVatPayer ? `RO${cuiDigits}` : cuiDigits,
          isVatPayer,
          isInactive,
          name: cleanStr(dg.denumire, 200),
          regCom: cleanStr(dg.nrRegCom, 60),
          address,
          phone,
          email,
        },
      });
    } catch (err: any) {
      const isTimeout = err?.name === "AbortError";
      return res.status(isTimeout ? 504 : 502).json({
        success: false,
        error: isTimeout
          ? "Serviciul public ANAF nu a răspuns la timp. Încercați din nou."
          : "Nu s-a putut contacta serviciul public ANAF pentru preluarea datelor firmei.",
      });
    } finally {
      clearTimeout(timeoutId);
    }
  },
);

// =============================================================================
// Voice Agent AI Integration API (ElevenLabs Conversational AI + ClickPhone)
// Strictly scoped: free-slot lookup & confirmed auto-bookings (minimal PII).
// Uses primary clinic Firestore via Application Default Credentials (no key JSON).
// Completely isolated from optical-facturare invoicing & medical records.
// =============================================================================

const VOICE_AGENT_APP_NAME = "clinic-primary-voice";
const VOICE_AGENT_TIMEZONE = "Europe/Bucharest";
const VOICE_AGENT_FALLBACK_PHONE = "0248223162";
const VOICE_AGENT_CLINIC_ADDRESS = "Pitești, str. Mihai Eminescu, bl. 30, sc. A, ap. 2";
const VOICE_AGENT_SOURCE_ID = "voice_agent_elevenlabs";
const VOICE_AGENT_ALLOWED_DOCTOR_ROLES = new Set([
  "doctor1",
  "doctor2",
  "doctor3",
  "doctor4",
  "doctor5",
  "admin",
]);
const VOICE_AGENT_LOCK_TTL_MS = 5 * 60_000;
const VOICE_AGENT_COOLDOWN_MS = 60 * 60_000;
const VOICE_AGENT_MAX_RANGE_DAYS = 30;
const VOICE_AGENT_MAX_FUTURE_DAYS = 90;

let primaryClinicDbPromise: Promise<any> | null = null;

async function getPrimaryClinicDb(): Promise<any> {
  if (!primaryClinicDbPromise) {
    primaryClinicDbPromise = (async () => {
      const [{ initializeApp, getApps }, { getFirestore }] = await Promise.all([
        import("firebase-admin/app"),
        import("firebase-admin/firestore"),
      ]);
      const existing = getApps().find((a) => a.name === VOICE_AGENT_APP_NAME);
      const clinicApp =
        existing ||
        initializeApp(
          {
            projectId: RESOLVED_FIREBASE_PROJECT_ID,
          },
          VOICE_AGENT_APP_NAME,
        );
      return RESOLVED_PRIMARY_DATABASE_ID && RESOLVED_PRIMARY_DATABASE_ID !== "(default)"
        ? getFirestore(clinicApp, RESOLVED_PRIMARY_DATABASE_ID)
        : getFirestore(clinicApp);
    })().catch((err) => {
      primaryClinicDbPromise = null;
      throw err;
    });
  }
  return primaryClinicDbPromise;
}

function sha256Buffer(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function requireVoiceAgentAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  const expectedKey = String(process.env.VOICE_AGENT_API_KEY || "").trim();
  if (!expectedKey || expectedKey.length < 16) {
    return res.status(503).json({
      success: false,
      code: "VOICE_AGENT_NOT_CONFIGURED",
      error: "Cheia VOICE_AGENT_API_KEY nu este configurată pe server.",
      fallbackPhone: VOICE_AGENT_FALLBACK_PHONE,
    });
  }
  const authHeader = String(req.headers.authorization || "").trim();
  if (!authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      success: false,
      code: "UNAUTHORIZED",
      error: "Autentificare necesară (Authorization: Bearer).",
    });
  }
  const providedKey = authHeader.slice(7).trim();
  if (!providedKey) {
    return res.status(401).json({
      success: false,
      code: "UNAUTHORIZED",
      error: "Cheia de acces lipsește.",
    });
  }
  const expectedHash = sha256Buffer(expectedKey);
  const providedHash = sha256Buffer(providedKey);
  if (!crypto.timingSafeEqual(expectedHash, providedHash)) {
    return res.status(401).json({
      success: false,
      code: "UNAUTHORIZED",
      error: "Cheia de acces este invalidă.",
    });
  }
  return next();
}

const voiceAgentReadLimiter = createRateLimiter(30, 60_000);
const voiceAgentWriteLimiter = createRateLimiter(5, 60_000);

function getBucharestDateParts(date: Date): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dateStr: string;
  timeStr: string;
  dayOfWeek: number;
} {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: VOICE_AGENT_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const getNum = (type: string) => {
    const val = Number(parts.find((p) => p.type === type)?.value || "0");
    return Number.isFinite(val) ? val : 0;
  };
  const year = getNum("year");
  const month = getNum("month");
  const day = getNum("day");
  const rawHour = getNum("hour");
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = getNum("minute");
  const second = getNum("second");
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateStr = `${year}-${pad(month)}-${pad(day)}`;
  const timeStr = `${pad(hour)}:${pad(minute)}`;
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, hour, minute, second, dateStr, timeStr, dayOfWeek };
}

function getTimezoneOffsetMs(utcDate: Date): number {
  const p = getBucharestDateParts(utcDate);
  const localAsUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const utcRoundedMs = Math.floor(utcDate.getTime() / 1000) * 1000;
  return localAsUtcMs - utcRoundedMs;
}

function bucharestLocalToUtcDate(dateStr: string, hour: number, minute: number): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  const firstOffset = getTimezoneOffsetMs(new Date(naiveUtcMs));
  let candidate = new Date(naiveUtcMs - firstOffset);
  const secondOffset = getTimezoneOffsetMs(candidate);
  if (secondOffset !== firstOffset) {
    candidate = new Date(naiveUtcMs - secondOffset);
  }
  return candidate;
}

function formatBucharestSlotLockId(doctorId: string, utcDate: Date): string {
  const p = getBucharestDateParts(utcDate);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${doctorId}_${p.year}-${pad(p.month)}-${pad(p.day)}_${pad(p.hour)}-${pad(p.minute)}`;
}

function addDaysToDateStr(dateStr: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return dateStr;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

function diffDaysDateStr(fromStr: string, toStr: string): number {
  const fm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromStr);
  const tm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toStr);
  if (!fm || !tm) return NaN;
  const fMs = Date.UTC(Number(fm[1]), Number(fm[2]) - 1, Number(fm[3]));
  const tMs = Date.UTC(Number(tm[1]), Number(tm[2]) - 1, Number(tm[3]));
  return Math.round((tMs - fMs) / 86_400_000);
}

function isValidIsoDateStr(val: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  return bucharestLocalToUtcDate(val, 12, 0) !== null;
}

function sanitizeVoiceText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001F\u007F<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function normalizeRomanianPhone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const stripped = raw.replace(/[\s().\-+]/g, "");
  let normalized = stripped;
  if (stripped.startsWith("0040") && stripped.length === 13) {
    normalized = "0" + stripped.slice(4);
  } else if (stripped.startsWith("40") && stripped.length === 11) {
    normalized = "0" + stripped.slice(2);
  }
  if (!/^0[237]\d{8}$/.test(normalized)) {
    return null;
  }
  return normalized;
}

interface VoiceDoctorRecord {
  doctorId: string;
  displayName: string;
}

interface VoiceDaySlot {
  doctorId: string;
  doctorName: string;
  date: string;
  localTime: string;
  startTime: string;
  endTime: string;
  startMs: number;
  endMs: number;
  durationMinutes: number;
}

interface VoiceScheduleConfig {
  doctorId: string;
  dayConfigs: Record<
    number,
    { startHour?: number; endHour?: number; intervalMinutes?: number; isAvailable?: boolean }
  >;
  blockedDates: string[];
  activeSaturdays: string[];
  customActiveDates: Array<{
    date: string;
    startHour: number;
    endHour: number;
    intervalMinutes: number;
  }>;
}

function normalizeDoctorScheduleConfig(doctorId: string, raw: any): VoiceScheduleConfig {
  const defaultDays: VoiceScheduleConfig["dayConfigs"] = {};
  for (let i = 0; i < 7; i++) {
    defaultDays[i] = {
      startHour: 9,
      endHour: 11,
      intervalMinutes: 30,
      isAvailable: i !== 0,
    };
  }
  const mergedDays: VoiceScheduleConfig["dayConfigs"] = { ...defaultDays };
  if (raw?.dayConfigs && typeof raw.dayConfigs === "object") {
    for (let i = 0; i < 7; i++) {
      const entry = raw.dayConfigs[i] ?? raw.dayConfigs[String(i)];
      if (entry && typeof entry === "object") {
        mergedDays[i] = {
          ...defaultDays[i],
          startHour:
            typeof entry.startHour === "number" && Number.isFinite(entry.startHour)
              ? entry.startHour
              : defaultDays[i].startHour,
          endHour:
            typeof entry.endHour === "number" && Number.isFinite(entry.endHour)
              ? entry.endHour
              : defaultDays[i].endHour,
          intervalMinutes:
            typeof entry.intervalMinutes === "number" && Number.isFinite(entry.intervalMinutes)
              ? entry.intervalMinutes
              : defaultDays[i].intervalMinutes,
          isAvailable:
            typeof entry.isAvailable === "boolean"
              ? entry.isAvailable
              : defaultDays[i].isAvailable,
        };
      }
    }
  }
  return {
    doctorId,
    dayConfigs: mergedDays,
    blockedDates: Array.isArray(raw?.blockedDates)
      ? raw.blockedDates.filter((d: unknown): d is string => typeof d === "string")
      : [],
    activeSaturdays: Array.isArray(raw?.activeSaturdays)
      ? raw.activeSaturdays.filter((d: unknown): d is string => typeof d === "string")
      : [],
    customActiveDates: Array.isArray(raw?.customActiveDates)
      ? raw.customActiveDates
          .filter(
            (c: any) =>
              c &&
              typeof c.date === "string" &&
              typeof c.startHour === "number" &&
              typeof c.endHour === "number" &&
              typeof c.intervalMinutes === "number",
          )
          .map((c: any) => ({
            date: c.date,
            startHour: c.startHour,
            endHour: c.endHour,
            intervalMinutes: c.intervalMinutes,
          }))
      : [],
  };
}

function generateScheduleSlotsForDate(
  doctorId: string,
  doctorName: string,
  dateStr: string,
  config: VoiceScheduleConfig,
  nowMs: number,
): VoiceDaySlot[] {
  if (config.blockedDates.includes(dateStr)) {
    return [];
  }
  const noonUtc = bucharestLocalToUtcDate(dateStr, 12, 0);
  if (!noonUtc) return [];
  const dayOfWeek = getBucharestDateParts(noonUtc).dayOfWeek;

  const customDate = config.customActiveDates.find((c) => c.date === dateStr);
  let startHour: number;
  let endHour: number;
  let intervalMinutes: number;

  if (customDate) {
    startHour = customDate.startHour;
    endHour = customDate.endHour;
    intervalMinutes = customDate.intervalMinutes;
  } else {
    const isSpecificallyActive = config.activeSaturdays.includes(dateStr);
    if (dayOfWeek === 6 && doctorId !== "admin" && !isSpecificallyActive) {
      return [];
    }
    const dayConfig = config.dayConfigs[dayOfWeek];
    if (
      !isSpecificallyActive &&
      (!dayConfig || !dayConfig.isAvailable || !dayConfig.intervalMinutes || dayConfig.intervalMinutes <= 0)
    ) {
      return [];
    }
    startHour = dayConfig?.startHour ?? 9;
    endHour = dayConfig?.endHour ?? 15;
    intervalMinutes =
      dayConfig?.intervalMinutes && dayConfig.intervalMinutes > 0
        ? dayConfig.intervalMinutes
        : 20;
  }

  if (
    !Number.isFinite(startHour) ||
    !Number.isFinite(endHour) ||
    !Number.isFinite(intervalMinutes) ||
    intervalMinutes <= 0 ||
    intervalMinutes > 240 ||
    startHour < 0 ||
    endHour > 23 ||
    startHour > endHour
  ) {
    return [];
  }

  const startUtc = bucharestLocalToUtcDate(dateStr, startHour, 0);
  const endUtc = bucharestLocalToUtcDate(dateStr, endHour, 0);
  if (!startUtc || !endUtc) return [];

  const result: VoiceDaySlot[] = [];
  let cursorMs = startUtc.getTime();
  const limitEndMs = endUtc.getTime();
  let iterations = 0;

  while (cursorMs <= limitEndMs && iterations < 100) {
    if (cursorMs > nowMs + 60_000) {
      const slotStart = new Date(cursorMs);
      const slotEndMs = cursorMs + intervalMinutes * 60_000;
      const slotEnd = new Date(slotEndMs);
      const localParts = getBucharestDateParts(slotStart);
      result.push({
        doctorId,
        doctorName,
        date: localParts.dateStr,
        localTime: localParts.timeStr,
        startTime: slotStart.toISOString(),
        endTime: slotEnd.toISOString(),
        startMs: cursorMs,
        endMs: slotEndMs,
        durationMinutes: intervalMinutes,
      });
    }
    cursorMs += intervalMinutes * 60_000;
    iterations++;
  }
  return result;
}

async function fetchVoiceDoctors(db: any): Promise<VoiceDoctorRecord[]> {
  const snap = await db.collection("users").limit(50).get();
  const seen = new Set<string>();
  const doctors: VoiceDoctorRecord[] = [];
  snap.forEach((docSnap: any) => {
    const data = docSnap.data() || {};
    const role = typeof data.role === "string" ? data.role.trim() : "";
    const name = sanitizeVoiceText(data.name, 120);
    if (role && name && VOICE_AGENT_ALLOWED_DOCTOR_ROLES.has(role) && !seen.has(role)) {
      seen.add(role);
      doctors.push({ doctorId: role, displayName: name });
    }
  });
  doctors.sort((a, b) => a.doctorId.localeCompare(b.doctorId));
  return doctors;
}

async function fetchDoctorConfigsMap(
  db: any,
  doctorIds: string[],
): Promise<Map<string, VoiceScheduleConfig>> {
  const map = new Map<string, VoiceScheduleConfig>();
  const snap = await db.collection("configs").limit(50).get();
  snap.forEach((docSnap: any) => {
    const data = docSnap.data() || {};
    const docId = typeof data.doctorId === "string" ? data.doctorId.trim() : "";
    if (docId && doctorIds.includes(docId) && !map.has(docId)) {
      map.set(docId, normalizeDoctorScheduleConfig(docId, data));
    }
  });
  for (const id of doctorIds) {
    if (!map.has(id)) {
      map.set(id, normalizeDoctorScheduleConfig(id, null));
    }
  }
  return map;
}

function handleVoiceAgentServerError(res: express.Response, err: any) {
  const codeNum = err?.code;
  const msg = String(err?.message || "");
  const isPerm = codeNum === 7 || /PERMISSION_DENIED/i.test(msg);
  console.error("[voice-agent] Server error:", isPerm ? "PERMISSION_DENIED" : codeNum || "UNKNOWN");
  return res.status(503).json({
    success: false,
    code: isPerm ? "DB_PERMISSION_DENIED" : "SERVICE_UNAVAILABLE",
    error: isPerm
      ? "Serverul nu are permisiune IAM pe baza de date de programări. Verificați rolul roles/datastore.user."
      : "Serviciul de programări este temporar indisponibil.",
    fallbackPhone: VOICE_AGENT_FALLBACK_PHONE,
  });
}

app.get(
  "/api/voice-agent/clinic-info",
  voiceAgentReadLimiter,
  requireVoiceAgentAuth,
  (_req, res) => {
    return res.status(200).json({
      success: true,
      clinicName: "Clinica Oftalmologică Negreanu (Opicenter sail)",
      address: VOICE_AGENT_CLINIC_ADDRESS,
      transferPhone: VOICE_AGENT_FALLBACK_PHONE,
      timezone: VOICE_AGENT_TIMEZONE,
    });
  },
);

app.get(
  "/api/voice-agent/doctors",
  voiceAgentReadLimiter,
  requireVoiceAgentAuth,
  async (_req, res) => {
    try {
      const db = await getPrimaryClinicDb();
      const doctors = await fetchVoiceDoctors(db);
      return res.status(200).json({
        success: true,
        timezone: VOICE_AGENT_TIMEZONE,
        doctors,
        fallbackPhone: VOICE_AGENT_FALLBACK_PHONE,
      });
    } catch (err) {
      return handleVoiceAgentServerError(res, err);
    }
  },
);

app.get(
  "/api/voice-agent/availability",
  voiceAgentReadLimiter,
  requireVoiceAgentAuth,
  async (req, res) => {
    try {
      const todayStr = getBucharestDateParts(new Date()).dateStr;
      const fromParam = String(req.query.from || todayStr).trim();
      const toParam = String(req.query.to || addDaysToDateStr(fromParam, 7)).trim();
      const doctorIdParam = String(req.query.doctorId || "").trim();
      const rawLimit = Number(req.query.limit ?? 15);
      const limit = Number.isFinite(rawLimit)
        ? Math.min(40, Math.max(1, Math.floor(rawLimit)))
        : 15;

      if (!isValidIsoDateStr(fromParam) || !isValidIsoDateStr(toParam)) {
        return res.status(400).json({
          success: false,
          code: "INVALID_DATE",
          error: "Parametrii from și to trebuie să fie în format YYYY-MM-DD.",
        });
      }
      if (fromParam < todayStr) {
        return res.status(400).json({
          success: false,
          code: "PAST_DATE",
          error: "Data de început nu poate fi în trecut.",
        });
      }
      const rangeDays = diffDaysDateStr(fromParam, toParam);
      if (Number.isNaN(rangeDays) || rangeDays < 0 || rangeDays > VOICE_AGENT_MAX_RANGE_DAYS) {
        return res.status(400).json({
          success: false,
          code: "INVALID_RANGE",
          error: `Intervalul maxim permis pentru căutare este de ${VOICE_AGENT_MAX_RANGE_DAYS} de zile.`,
        });
      }
      if (diffDaysDateStr(todayStr, toParam) > VOICE_AGENT_MAX_FUTURE_DAYS) {
        return res.status(400).json({
          success: false,
          code: "RANGE_TOO_FAR",
          error: `Programările se pot verifica cu maximum ${VOICE_AGENT_MAX_FUTURE_DAYS} de zile în avans.`,
        });
      }
      if (doctorIdParam && !VOICE_AGENT_ALLOWED_DOCTOR_ROLES.has(doctorIdParam)) {
        return res.status(400).json({
          success: false,
          code: "INVALID_DOCTOR",
          error: "Medicul selectat nu este valid.",
        });
      }

      const db = await getPrimaryClinicDb();
      const allDoctors = await fetchVoiceDoctors(db);
      const targetDoctors = doctorIdParam
        ? allDoctors.filter((d) => d.doctorId === doctorIdParam)
        : allDoctors;

      if (targetDoctors.length === 0) {
        return res.status(404).json({
          success: false,
          code: "DOCTOR_NOT_FOUND",
          error: "Medicul solicitat nu a fost găsit.",
          fallbackPhone: VOICE_AGENT_FALLBACK_PHONE,
        });
      }

      const targetIds = targetDoctors.map((d) => d.doctorId);
      const configsMap = await fetchDoctorConfigsMap(db, targetIds);

      const windowStartUtc = bucharestLocalToUtcDate(fromParam, 0, 0)!;
      const windowEndUtc = bucharestLocalToUtcDate(addDaysToDateStr(toParam, 1), 0, 0)!;
      const queryStartIso = new Date(windowStartUtc.getTime() - 6 * 3_600_000).toISOString();
      const queryEndIso = new Date(windowEndUtc.getTime() + 6 * 3_600_000).toISOString();

      const nowMs = Date.now();
      const [availSnap, locksSnap] = await Promise.all([
        db
          .collection("slot_availability")
          .where("startTime", ">=", queryStartIso)
          .where("startTime", "<=", queryEndIso)
          .limit(1000)
          .get(),
        db
          .collection("slot_locks")
          .where("lockedAtMs", ">=", nowMs - VOICE_AGENT_LOCK_TTL_MS)
          .limit(200)
          .get(),
      ]);

      const occupiedByDoctor = new Map<string, Array<{ startMs: number; endMs: number }>>();
      availSnap.forEach((docSnap: any) => {
        const d = docSnap.data() || {};
        if (d.status !== "scheduled" && d.status !== "pending_validation") return;
        const dId = typeof d.doctorId === "string" ? d.doctorId : "";
        if (!targetIds.includes(dId)) return;
        const sMs = typeof d.startTime === "string" ? Date.parse(d.startTime) : NaN;
        if (!Number.isFinite(sMs)) return;
        const rawEnd = typeof d.endTime === "string" ? Date.parse(d.endTime) : NaN;
        const eMs = Number.isFinite(rawEnd) && rawEnd > sMs ? rawEnd : sMs + 30 * 60_000;
        const list = occupiedByDoctor.get(dId) || [];
        list.push({ startMs: sMs, endMs: eMs });
        occupiedByDoctor.set(dId, list);
      });

      const activeLockIds = new Set<string>();
      locksSnap.forEach((docSnap: any) => {
        const d = docSnap.data() || {};
        const lockedAtMs = typeof d.lockedAtMs === "number" ? d.lockedAtMs : 0;
        if (nowMs - lockedAtMs < VOICE_AGENT_LOCK_TTL_MS) {
          activeLockIds.add(docSnap.id);
        }
      });

      const freeSlots: Array<{
        doctorId: string;
        doctorName: string;
        date: string;
        localTime: string;
        startTime: string;
        endTime: string;
        durationMinutes: number;
      }> = [];
      let hasMore = false;

      for (let dayOffset = 0; dayOffset <= rangeDays; dayOffset++) {
        const dateStr = addDaysToDateStr(fromParam, dayOffset);
        for (const docInfo of targetDoctors) {
          const cfg = configsMap.get(docInfo.doctorId)!;
          const candidates = generateScheduleSlotsForDate(
            docInfo.doctorId,
            docInfo.displayName,
            dateStr,
            cfg,
            nowMs,
          );
          const occupied = occupiedByDoctor.get(docInfo.doctorId) || [];
          for (const slot of candidates) {
            const overlaps = occupied.some(
              (occ) => slot.startMs < occ.endMs && slot.endMs > occ.startMs,
            );
            if (overlaps) continue;
            const lockId = formatBucharestSlotLockId(docInfo.doctorId, new Date(slot.startMs));
            if (activeLockIds.has(lockId)) continue;
            if (freeSlots.length < limit) {
              freeSlots.push({
                doctorId: slot.doctorId,
                doctorName: slot.doctorName,
                date: slot.date,
                localTime: slot.localTime,
                startTime: slot.startTime,
                endTime: slot.endTime,
                durationMinutes: slot.durationMinutes,
              });
            } else {
              hasMore = true;
              break;
            }
          }
          if (hasMore) break;
        }
        if (hasMore) break;
      }

      return res.status(200).json({
        success: true,
        timezone: VOICE_AGENT_TIMEZONE,
        from: fromParam,
        to: toParam,
        freeSlots,
        totalFreeSlotsReturned: freeSlots.length,
        hasMore,
        fallbackPhone: VOICE_AGENT_FALLBACK_PHONE,
      });
    } catch (err) {
      return handleVoiceAgentServerError(res, err);
    }
  },
);

app.post(
  "/api/voice-agent/appointments",
  voiceAgentWriteLimiter,
  requireVoiceAgentAuth,
  async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const doctorId = sanitizeVoiceText(body.doctorId, 40);
      const patientName = sanitizeVoiceText(body.patientName, 120);
      const normalizedPhone = normalizeRomanianPhone(body.patientPhone);
      const startTimeRaw = typeof body.startTime === "string" ? body.startTime.trim() : "";
      const callId = sanitizeVoiceText(body.callId, 80);
      const idempotencyKey = sanitizeVoiceText(body.idempotencyKey, 160);

      if (!doctorId || !VOICE_AGENT_ALLOWED_DOCTOR_ROLES.has(doctorId)) {
        return res.status(400).json({
          success: false,
          code: "VALIDATION_ERROR",
          error: "Medicul selectat nu este valid.",
        });
      }
      if (!patientName || patientName.length < 2) {
        return res.status(400).json({
          success: false,
          code: "VALIDATION_ERROR",
          error: "Numele complet al pacientului este obligatoriu (minim 2 caractere).",
        });
      }
      if (!normalizedPhone) {
        return res.status(400).json({
          success: false,
          code: "VALIDATION_ERROR",
          error: "Numărul de telefon nu este valid (format românesc de 10 cifre).",
        });
      }
      const parsedStartMs = Date.parse(startTimeRaw);
      if (!startTimeRaw || !Number.isFinite(parsedStartMs)) {
        return res.status(400).json({
          success: false,
          code: "VALIDATION_ERROR",
          error: "Data și ora programării (startTime ISO) sunt invalide.",
        });
      }

      const nowMs = Date.now();
      if (parsedStartMs <= nowMs + 60_000) {
        return res.status(400).json({
          success: false,
          code: "PAST_SLOT",
          error: "Nu se poate crea o programare în trecut.",
        });
      }
      if (parsedStartMs > nowMs + VOICE_AGENT_MAX_FUTURE_DAYS * 86_400_000) {
        return res.status(400).json({
          success: false,
          code: "SLOT_TOO_FAR",
          error: `Programările se pot efectua cu maximum ${VOICE_AGENT_MAX_FUTURE_DAYS} de zile în avans.`,
        });
      }

      const db = await getPrimaryClinicDb();
      const doctors = await fetchVoiceDoctors(db);
      const targetDoctor = doctors.find((d) => d.doctorId === doctorId);
      if (!targetDoctor) {
        return res.status(404).json({
          success: false,
          code: "DOCTOR_NOT_FOUND",
          error: "Medicul solicitat nu există în program.",
          fallbackPhone: VOICE_AGENT_FALLBACK_PHONE,
        });
      }

      const configsMap = await fetchDoctorConfigsMap(db, [doctorId]);
      const doctorConfig = configsMap.get(doctorId)!;
      const requestedDateStr = getBucharestDateParts(new Date(parsedStartMs)).dateStr;
      const validDaySlots = generateScheduleSlotsForDate(
        doctorId,
        targetDoctor.displayName,
        requestedDateStr,
        doctorConfig,
        nowMs,
      );
      const matchedSlot = validDaySlots.find((s) => Math.abs(s.startMs - parsedStartMs) < 60_000);
      if (!matchedSlot) {
        return res.status(400).json({
          success: false,
          code: "OUTSIDE_SCHEDULE",
          error: "Intervalul orar solicitat nu corespunde unui loc din programul medicului.",
          fallbackPhone: VOICE_AGENT_FALLBACK_PHONE,
        });
      }

      const lockId = formatBucharestSlotLockId(doctorId, new Date(matchedSlot.startMs));
      const lockRef = db.collection("slot_locks").doc(lockId);
      const cooldownRef = db.collection("voice_agent_cooldowns").doc(sha256Hex(normalizedPhone));
      const idempotencyRef = idempotencyKey
        ? db.collection("voice_agent_idempotency").doc(sha256Hex(idempotencyKey))
        : null;

      const txResult = await db.runTransaction(async (tx: any) => {
        if (idempotencyRef) {
          const idemSnap = await tx.get(idempotencyRef);
          if (idemSnap.exists) {
            const existing = idemSnap.data() || {};
            return {
              kind: "duplicate" as const,
              bookingReference: existing.bookingReference,
              doctorName: existing.doctorName || targetDoctor.displayName,
              date: existing.date || matchedSlot.date,
              localTime: existing.localTime || matchedSlot.localTime,
              startTime: existing.startTime || matchedSlot.startTime,
              endTime: existing.endTime || matchedSlot.endTime,
            };
          }
        }

        const cooldownSnap = await tx.get(cooldownRef);
        if (cooldownSnap.exists) {
          const lastMs = Number(cooldownSnap.data()?.lastBookingAtMs || 0);
          if (nowMs - lastMs < VOICE_AGENT_COOLDOWN_MS) {
            return { kind: "cooldown" as const };
          }
        }

        const lockSnap = await tx.get(lockRef);
        if (lockSnap.exists) {
          const existingLock = lockSnap.data() || {};
          const existingLockedAtMs =
            typeof existingLock.lockedAtMs === "number"
              ? existingLock.lockedAtMs
              : existingLock.lockedAt
                ? Date.parse(existingLock.lockedAt)
                : 0;
          if (
            Number.isFinite(existingLockedAtMs) &&
            nowMs - existingLockedAtMs < VOICE_AGENT_LOCK_TTL_MS &&
            existingLock.lockedByUid !== VOICE_AGENT_SOURCE_ID
          ) {
            return { kind: "slot_taken" as const };
          }
        }

        const queryStartIso = new Date(matchedSlot.startMs - 6 * 3_600_000).toISOString();
        const queryEndIso = new Date(matchedSlot.endMs + 6 * 3_600_000).toISOString();
        const overlapQuery = db
          .collection("slot_availability")
          .where("startTime", ">=", queryStartIso)
          .where("startTime", "<=", queryEndIso)
          .limit(200);
        const overlapSnap = await tx.get(overlapQuery);

        let hasOverlap = false;
        overlapSnap.forEach((dSnap: any) => {
          const d = dSnap.data() || {};
          if (d.doctorId !== doctorId) return;
          if (d.status !== "scheduled" && d.status !== "pending_validation") return;
          const sMs = typeof d.startTime === "string" ? Date.parse(d.startTime) : NaN;
          if (!Number.isFinite(sMs)) return;
          const rawEnd = typeof d.endTime === "string" ? Date.parse(d.endTime) : NaN;
          const eMs = Number.isFinite(rawEnd) && rawEnd > sMs ? rawEnd : sMs + 30 * 60_000;
          if (matchedSlot.startMs < eMs && matchedSlot.endMs > sMs) {
            hasOverlap = true;
          }
        });
        if (hasOverlap) {
          return { kind: "slot_taken" as const };
        }

        const nowIso = new Date(nowMs).toISOString();
        const bookingRefCode = `VOC-${crypto.randomInt(1000, 9999)}`;
        const newAppRef = db.collection("appointments").doc();

        const appointmentDoc: Record<string, any> = {
          patientName,
          patientAge: 0,
          patientPhone: normalizedPhone,
          patientEmail: "",
          patientCnp: "",
          doctorId,
          startTime: matchedSlot.startTime,
          endTime: matchedSlot.endTime,
          status: "scheduled",
          isOnline: false,
          source: VOICE_AGENT_SOURCE_ID,
          patientNotes: "[Programare Agent Vocal]",
          gdprSigned: false,
          gdprConsentMethod: "verbal_pending_clinic_signature",
          bookedByUid: VOICE_AGENT_SOURCE_ID,
          createdAt: nowIso,
        };
        if (callId) {
          appointmentDoc.voiceCallId = callId;
        }

        tx.set(newAppRef, appointmentDoc);
        tx.set(db.collection("slot_availability").doc(newAppRef.id), {
          doctorId,
          startTime: matchedSlot.startTime,
          endTime: matchedSlot.endTime,
          status: "scheduled",
        });
        tx.set(lockRef, {
          doctorId,
          slotTime: matchedSlot.startTime,
          lockedByName: "Agent Vocal AI",
          lockedByUid: VOICE_AGENT_SOURCE_ID,
          lockedAt: nowIso,
          lockedAtMs: nowMs,
        });
        tx.set(cooldownRef, {
          lastBookingAtMs: nowMs,
        });
        if (idempotencyRef) {
          tx.set(idempotencyRef, {
            appointmentId: newAppRef.id,
            bookingReference: bookingRefCode,
            doctorId,
            doctorName: targetDoctor.displayName,
            date: matchedSlot.date,
            localTime: matchedSlot.localTime,
            startTime: matchedSlot.startTime,
            endTime: matchedSlot.endTime,
            createdAt: nowIso,
          });
        }

        return {
          kind: "created" as const,
          bookingReference: bookingRefCode,
          doctorName: targetDoctor.displayName,
          date: matchedSlot.date,
          localTime: matchedSlot.localTime,
          startTime: matchedSlot.startTime,
          endTime: matchedSlot.endTime,
        };
      });

      if (txResult.kind === "cooldown") {
        return res.status(429).json({
          success: false,
          code: "COOLDOWN_ACTIVE",
          error:
            "Există deja o programare înregistrată recent pentru acest număr de telefon. Pentru modificări, sunați la recepție.",
          fallbackPhone: VOICE_AGENT_FALLBACK_PHONE,
        });
      }
      if (txResult.kind === "slot_taken") {
        return res.status(409).json({
          success: false,
          code: "SLOT_UNAVAILABLE",
          error: "Acest interval orar tocmai a fost ocupat. Vă rugăm alegeți altă oră liberă.",
          fallbackPhone: VOICE_AGENT_FALLBACK_PHONE,
        });
      }

      return res.status(txResult.kind === "duplicate" ? 200 : 201).json({
        success: true,
        duplicate: txResult.kind === "duplicate",
        status: "scheduled",
        bookingReference: txResult.bookingReference,
        doctorName: txResult.doctorName,
        date: txResult.date,
        localTime: txResult.localTime,
        startTime: txResult.startTime,
        endTime: txResult.endTime,
        fallbackPhone: VOICE_AGENT_FALLBACK_PHONE,
        message: `Programarea la ${txResult.doctorName} în data de ${txResult.date}, ora ${txResult.localTime}, a fost confirmată în calendar. Cod referință: ${txResult.bookingReference}.`,
      });
    } catch (err) {
      return handleVoiceAgentServerError(res, err);
    }
  },
);

export default app;
