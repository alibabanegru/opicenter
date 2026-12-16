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

// Read Firebase project ID from local config if available
let CONFIGURED_FIREBASE_PROJECT_ID = "";
try {
  const cfgPath = path.join(process.cwd(), "firebase-applet-config.json");
  if (fs.existsSync(cfgPath)) {
    const parsedCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    if (typeof parsedCfg?.projectId === "string") {
      CONFIGURED_FIREBASE_PROJECT_ID = parsedCfg.projectId.trim();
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
  "/anaf/auth",
  "/anaf/callback",
  "/anaf/status",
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
          <a href="${CLINIC_MAPS_URL}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #2563eb; color: #ffffff; font-size: 13px; font-weight: bold; text-decoration: none; padding: 10px 18px; border-radius: 8px;">
            🗺️ Deschide Locația pe Google Maps
          </a>
          <p style="margin: 6px 0 0 0; font-size: 11px; color: #64748b;">
            Apăsați pe poză sau pe buton pentru a deschide traseul în Google Maps.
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
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (!originHeader) {
    return next();
  }
  try {
    const originHost = new URL(originHeader).host;
    const rawHost = String(req.headers.host || "").split(",")[0].trim();
    const forwardedHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
    const trustedForwardedHost =
      forwardedHost &&
      forwardedHost !== "localhost" &&
      !forwardedHost.startsWith("localhost:") &&
      !forwardedHost.startsWith("127.0.0.1")
        ? forwardedHost
        : "";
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
    return next();
  } catch {
    return res.status(403).json({
      success: false,
      error: "Origine invalidă.",
    });
  }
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
  testInvoices: "test_invoices",
  invoiceCounters: "invoice_counters",
  invoiceProducts: "invoice_products",
  clinicConfig: "clinic_config",
  anafSubmissions: "anaf_submissions",
  invoiceAuditLogs: "invoice_audit_logs",
  systemHealthChecks: "system_health_checks",
  anafOAuthStates: "anaf_oauth_states",
  anafOAuthTokens: "anaf_oauth_tokens",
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
  companyCuiNormalized: string;
  series: InvoiceSeriesCode;
  formattedNumber: string;
  environment: "test" | "production";
  status: "queued" | "uploaded" | "processing" | "ok" | "nok" | "error";
  uploadIndex?: string | null;
  downloadId?: string | null;
  xmlSha256?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  submittedAt: string;
  submittedBy: string;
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
    | "SIMULATION_INVOICE_CREATED"
    | "ARCHIVE_DOWNLOADED"
    | "PRODUCT_UPDATED"
    | "FISCAL_CONFIG_UPDATED"
    | "ANAF_SUBMISSION_ATTEMPTED"
    | "HEALTH_WRITE_TEST"
    | "ANAF_OAUTH_INITIATED"
    | "ANAF_OAUTH_CONNECTED"
    | "ANAF_OAUTH_CALLBACK_FAILED";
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
    testInvoices: dbInstance.collection(INVOICE_COLLECTIONS.testInvoices),
    invoiceCounters: dbInstance.collection(INVOICE_COLLECTIONS.invoiceCounters),
    invoiceProducts: dbInstance.collection(INVOICE_COLLECTIONS.invoiceProducts),
    clinicConfig: dbInstance.collection(INVOICE_COLLECTIONS.clinicConfig),
    anafSubmissions: dbInstance.collection(INVOICE_COLLECTIONS.anafSubmissions),
    invoiceAuditLogs: dbInstance.collection(INVOICE_COLLECTIONS.invoiceAuditLogs),
    systemHealthChecks: dbInstance.collection(INVOICE_COLLECTIONS.systemHealthChecks),
    anafOAuthStates: dbInstance.collection(INVOICE_COLLECTIONS.anafOAuthStates),
    anafOAuthTokens: dbInstance.collection(INVOICE_COLLECTIONS.anafOAuthTokens),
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
// ANAF e-Factura OAuth 2.0 Backend Infrastructure
// Official ANAF OAuth 2.0 endpoints (logincert.anaf.ro/anaf-oauth2/v1/*).
// Persists single-use OAuth states and AES-256-GCM encrypted tokens exclusively
// in secondary invoiceDb (optical-facturare). Does not send real invoices or
// alter existing application authentication.
// ==========================================

export const ANAF_OAUTH_AUTHORIZE_URL =
  "https://logincert.anaf.ro/anaf-oauth2/v1/authorize";
export const ANAF_OAUTH_TOKEN_URL =
  "https://logincert.anaf.ro/anaf-oauth2/v1/token";
export const ANAF_PRODUCTION_CALLBACK_URL =
  "https://opicenter.vercel.app/api/anaf/callback";

const ANAF_STATE_COOKIE_NAME = "anaf_oauth_state_nonce";
const ANAF_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const ANAF_TOKEN_DOC_ID = "primary";

export interface AnafOAuthConfigState {
  configured: boolean;
  clientId?: string;
  clientSecret?: string;
  redirectUri: string;
  encryptionKey?: string;
  missingEnvVars: string[];
  configError?: string;
}

export interface EncryptedTokenEnvelope {
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface AnafOAuthStateRecord {
  stateHash: string;
  nonceHash: string;
  adminUid: string;
  adminEmail: string;
  redirectUri: string;
  createdAt: string;
  expiresAt: string;
  used: boolean;
  usedAt: string | null;
}

export interface AnafOAuthTokenDocument {
  id: string;
  status: "authorized" | "revoked";
  tokenType: string;
  redirectUri: string;
  connectedAt: string;
  updatedAt: string;
  connectedByUid: string;
  connectedByEmail: string;
  expiresAt: string | null;
  expiresInSeconds: number | null;
  hasRefreshToken: boolean;
  refreshExpiresAt: string | null;
  encryptedAccessToken: EncryptedTokenEnvelope;
  encryptedRefreshToken: EncryptedTokenEnvelope | null;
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

export function getAnafOAuthConfig(): AnafOAuthConfigState {
  const clientId = (process.env["ANAF_CLIENT_ID"] || "").trim();
  const clientSecret = (process.env["ANAF_CLIENT_SECRET"] || "").trim();
  const rawRedirectUri = (process.env["ANAF_REDIRECT_URI"] || "").trim();
  const encryptionKey = (process.env["ANAF_TOKEN_ENCRYPTION_KEY"] || "").trim();

  const missingEnvVars: string[] = [];
  if (!clientId) missingEnvVars.push("ANAF_CLIENT_ID");
  if (!clientSecret) missingEnvVars.push("ANAF_CLIENT_SECRET");
  if (!rawRedirectUri) missingEnvVars.push("ANAF_REDIRECT_URI");
  if (!encryptionKey) missingEnvVars.push("ANAF_TOKEN_ENCRYPTION_KEY");

  if (missingEnvVars.length > 0) {
    return {
      configured: false,
      redirectUri: rawRedirectUri || ANAF_PRODUCTION_CALLBACK_URL,
      missingEnvVars,
      configError: "ANAF neconfigurat",
    };
  }

  let validatedRedirectUri = "";
  try {
    const parsedUrl = new URL(rawRedirectUri);
    if (parsedUrl.protocol !== "https:") {
      return {
        configured: false,
        redirectUri: ANAF_PRODUCTION_CALLBACK_URL,
        missingEnvVars: [],
        configError: "ANAF_REDIRECT_URI trebuie să fie o adresă HTTPS validă.",
      };
    }
    validatedRedirectUri = parsedUrl.toString();
  } catch {
    return {
      configured: false,
      redirectUri: ANAF_PRODUCTION_CALLBACK_URL,
      missingEnvVars: [],
      configError: "ANAF_REDIRECT_URI nu are un format URL valid.",
    };
  }

  if (encryptionKey.length < 32) {
    return {
      configured: false,
      redirectUri: validatedRedirectUri,
      missingEnvVars: [],
      configError: "ANAF_TOKEN_ENCRYPTION_KEY trebuie să conțină cel puțin 32 de caractere.",
    };
  }

  return {
    configured: true,
    clientId,
    clientSecret,
    redirectUri: validatedRedirectUri,
    encryptionKey,
    missingEnvVars: [],
  };
}

function deriveAnafAes256Key(rawEncryptionKey: string): Buffer {
  return crypto.createHash("sha256").update(rawEncryptionKey, "utf8").digest();
}

export function encryptAnafTokenSecret(
  plaintext: string,
  rawEncryptionKey: string,
): EncryptedTokenEnvelope {
  const key = deriveAnafAes256Key(rawEncryptionKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
}

export function decryptAnafTokenSecret(
  envelope: EncryptedTokenEnvelope,
  rawEncryptionKey: string,
): string {
  const key = deriveAnafAes256Key(rawEncryptionKey);
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString("utf8");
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

// 1. GET /api/anaf/auth — Initiate ANAF OAuth 2.0 authorization (admin only)
app.get(
  "/api/anaf/auth",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(20, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");

    const anafConfig = getAnafOAuthConfig();
    if (!anafConfig.configured || !anafConfig.clientId) {
      return res.status(503).json({
        success: false,
        configured: false,
        status: "unconfigured",
        statusLabel: "ANAF neconfigurat",
        redirectUri: anafConfig.redirectUri,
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
        redirectUri: anafConfig.redirectUri,
        createdAt,
        expiresAt,
        used: false,
        usedAt: null,
      };

      await withFirestoreTimeout(refs.anafOAuthStates.doc(stateHash).set(stateRecord));

      await writeInvoiceAuditLog(initResult.invoiceDb, {
        action: "ANAF_OAUTH_INITIATED",
        series: null,
        entityCollection: INVOICE_COLLECTIONS.anafOAuthStates,
        entityId: stateHash.slice(0, 16),
        actorEmail: adminEmail,
        outcome: "success",
        details: {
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

// 2. GET /api/anaf/callback (and trailing slash) — Receive ANAF OAuth authorization code
app.get(
  ["/api/anaf/callback", "/api/anaf/callback/"],
  createRateLimiter(30, 60_000),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("X-Frame-Options", "DENY");
    // Always clear single-use browser-binding nonce cookie on callback
    res.setHeader("Set-Cookie", buildAnafStateCookieHeader("", 0));

    const anafConfig = getAnafOAuthConfig();
    if (
      !anafConfig.configured ||
      !anafConfig.clientId ||
      !anafConfig.clientSecret ||
      !anafConfig.encryptionKey
    ) {
      return res
        .status(400)
        .type("html")
        .send(
          renderAnafOAuthCallbackHtml(
            false,
            "ANAF neconfigurat: variabilele de mediu OAuth nu sunt configurate pe server.",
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
            "Sesiunea de verificare OAuth lipsește sau a expirat. Reluați conectarea din panoul administratorului.",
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

    // Atomically validate and consume single-use state bound to initiating admin + browser nonce
    let consumedState: {
      ok: boolean;
      adminUid?: string;
      adminEmail?: string;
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

          return {
            ok: true,
            adminUid: data.adminUid,
            adminEmail: data.adminEmail,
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

    // Exchange authorization code for JWT access/refresh tokens at official ANAF token endpoint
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
        error?: string;
      } | null;

      if (!tokenResponse.ok || !tokenPayload || typeof tokenPayload.access_token !== "string" || !tokenPayload.access_token.trim()) {
        console.error(
          `[ANAF OAuth] Schimbul de cod pentru token a eșuat (HTTP ${tokenResponse.status}).`,
        );
        await writeInvoiceAuditLog(dbInstance, {
          action: "ANAF_OAUTH_CALLBACK_FAILED",
          series: null,
          entityCollection: INVOICE_COLLECTIONS.anafOAuthTokens,
          entityId: ANAF_TOKEN_DOC_ID,
          actorEmail: consumedState.adminEmail,
          outcome: "error",
          details: { httpStatus: tokenResponse.status },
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
        id: ANAF_TOKEN_DOC_ID,
        status: "authorized",
        tokenType:
          typeof tokenPayload.token_type === "string" && tokenPayload.token_type.trim()
            ? tokenPayload.token_type.trim()
            : "Bearer",
        redirectUri: consumedState.redirectUri || anafConfig.redirectUri,
        connectedAt: nowIso,
        updatedAt: nowIso,
        connectedByUid: consumedState.adminUid,
        connectedByEmail: consumedState.adminEmail,
        expiresAt,
        expiresInSeconds: parsedExpiresIn,
        hasRefreshToken: Boolean(encryptedRefreshToken),
        refreshExpiresAt,
        encryptedAccessToken,
        encryptedRefreshToken,
      };

      await withFirestoreTimeout(
        refs.anafOAuthTokens.doc(ANAF_TOKEN_DOC_ID).set(tokenDoc, { merge: false }),
      );

      await writeInvoiceAuditLog(dbInstance, {
        action: "ANAF_OAUTH_CONNECTED",
        series: null,
        entityCollection: INVOICE_COLLECTIONS.anafOAuthTokens,
        entityId: ANAF_TOKEN_DOC_ID,
        actorEmail: consumedState.adminEmail,
        outcome: "success",
        details: {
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
            "Conectarea OAuth 2.0 cu ANAF e-Factura a reușit. Această fereastră se va închide automat.",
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

// 3. GET /api/anaf/status — Verify ANAF OAuth connection & token expiration (admin only)
app.get(
  "/api/anaf/status",
  rejectCrossOriginIfPresent,
  requireFirebaseAuth,
  requireClinicAdmin,
  createRateLimiter(30, 60_000),
  async (_req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    const checkedAt = new Date().toISOString();
    const anafConfig = getAnafOAuthConfig();

    if (!anafConfig.configured) {
      return res.status(200).json({
        success: true,
        configured: false,
        connected: false,
        status: "unconfigured",
        statusLabel: "ANAF neconfigurat",
        redirectUri: anafConfig.redirectUri,
        expectedRedirectUri: ANAF_PRODUCTION_CALLBACK_URL,
        missingEnvVars: anafConfig.missingEnvVars,
        configError:
          anafConfig.configError && anafConfig.configError !== "ANAF neconfigurat"
            ? anafConfig.configError
            : undefined,
        expiresAt: null,
        refreshExpiresAt: null,
        hasRefreshToken: false,
        connectedAt: null,
        connectedByEmail: null,
        timestamp: checkedAt,
      });
    }

    const initResult = await getInvoiceFirebase();
    if (
      !initResult.ok ||
      !initResult.invoiceDb ||
      initResult.projectId !== EXPECTED_INVOICE_PROJECT_ID
    ) {
      return res.status(200).json({
        success: false,
        configured: true,
        connected: false,
        status: "db_unavailable",
        statusLabel: "Baza de date de facturare indisponibilă",
        redirectUri: anafConfig.redirectUri,
        expectedRedirectUri: ANAF_PRODUCTION_CALLBACK_URL,
        missingEnvVars: [],
        expiresAt: null,
        refreshExpiresAt: null,
        hasRefreshToken: false,
        connectedAt: null,
        connectedByEmail: null,
        error:
          initResult.message ||
          "Nu s-a putut verifica starea token-ului ANAF în optical-facturare.",
        timestamp: checkedAt,
      });
    }

    try {
      const refs = getInvoiceCollectionRefs(initResult.invoiceDb);
      const tokenSnap = await withFirestoreTimeout<any>(
        refs.anafOAuthTokens.doc(ANAF_TOKEN_DOC_ID).get(),
      );

      if (!tokenSnap?.exists) {
        return res.status(200).json({
          success: true,
          configured: true,
          connected: false,
          status: "not_connected",
          statusLabel: "Neautorizat ANAF",
          redirectUri: anafConfig.redirectUri,
          expectedRedirectUri: ANAF_PRODUCTION_CALLBACK_URL,
          missingEnvVars: [],
          expiresAt: null,
          refreshExpiresAt: null,
          hasRefreshToken: false,
          connectedAt: null,
          connectedByEmail: null,
          timestamp: checkedAt,
        });
      }

      const data = tokenSnap.data() as Partial<AnafOAuthTokenDocument>;
      const hasEncryptedToken = Boolean(
        data?.encryptedAccessToken &&
          typeof data.encryptedAccessToken.ciphertext === "string" &&
          data.encryptedAccessToken.ciphertext.length > 0,
      );
      const expiresMs = data.expiresAt ? Date.parse(data.expiresAt) : NaN;
      const nowMs = Date.now();
      const isExpired =
        !hasEncryptedToken ||
        data.status !== "authorized" ||
        (Number.isFinite(expiresMs) && expiresMs <= nowMs);
      const remainingSeconds =
        Number.isFinite(expiresMs) && expiresMs > nowMs
          ? Math.floor((expiresMs - nowMs) / 1000)
          : 0;

      return res.status(200).json({
        success: true,
        configured: true,
        connected: !isExpired,
        status: isExpired ? "expired" : "connected",
        statusLabel: isExpired ? "Token ANAF expirat" : "Conectat la ANAF",
        redirectUri: data.redirectUri || anafConfig.redirectUri,
        expectedRedirectUri: ANAF_PRODUCTION_CALLBACK_URL,
        missingEnvVars: [],
        tokenType: data.tokenType || "Bearer",
        expiresAt: data.expiresAt || null,
        remainingSeconds,
        refreshExpiresAt: data.refreshExpiresAt || null,
        hasRefreshToken: Boolean(data.hasRefreshToken),
        connectedAt: data.connectedAt || null,
        connectedByEmail: data.connectedByEmail || null,
        timestamp: checkedAt,
      });
    } catch {
      console.error("[ANAF OAuth] Citirea stării conexiunii ANAF a eșuat.");
      return res.status(500).json({
        success: false,
        configured: true,
        connected: false,
        status: "error",
        statusLabel: "Eroare verificare ANAF",
        redirectUri: anafConfig.redirectUri,
        expectedRedirectUri: ANAF_PRODUCTION_CALLBACK_URL,
        missingEnvVars: [],
        error: "Nu s-a putut citi starea autorizării ANAF din Firestore.",
        timestamp: checkedAt,
      });
    }
  },
);

// ============================================================================
// Contabil (Accountant) Read-Only Facturare Authentication & SPV Data Access
// ============================================================================
// Strictly limited to pre-authenticated email p.mary57@yahoo.com.
// Password verification uses salted PBKDF2-HMAC-SHA256 + timingSafeEqual.
// Only accepts lowercase 'c' or uppercase 'C' as the initial character.
// ============================================================================

const AUTHORIZED_ACCOUNTANT_EMAIL = "p.mary57@yahoo.com";
const CONTABIL_PASSWORD_HASH =
  "pbkdf2_sha256$100000$25378ef3b052fccef87482145a2f20ed$486f22672c6e9655ea0b9acd4e53b41d029e05dd0fc670e2fd3acefd230bf60a";

const contabilLoginAttempts = new Map<
  string,
  { failures: number; lockedUntil: number; updatedAt: number }
>();

function verifyContabilPassword(rawPassword: unknown): boolean {
  if (typeof rawPassword !== "string") return false;
  const trimmed = rawPassword.trim();
  if (!trimmed || trimmed.length > 128) return false;

  // Accept strictly lowercase 'c' or uppercase 'C' for the first character only
  const firstChar = trimmed.charAt(0);
  const normalized =
    (firstChar === "C" || firstChar === "c" ? "c" : firstChar) +
    trimmed.slice(1);

  const parts = CONTABIL_PASSWORD_HASH.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = parseInt(parts[1], 10);
  const salt = parts[2];
  const expectedHex = parts[3];
  if (!Number.isFinite(iterations) || !salt || !expectedHex) return false;

  try {
    const derived = crypto.pbkdf2Sync(normalized, salt, iterations, 32, "sha256");
    const expected = Buffer.from(expectedHex, "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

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

    const password = (req.body as any)?.password;
    if (!verifyContabilPassword(password)) {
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

function buildBackendSimulationUbl(params: {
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
}) {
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

  const noteLines = [
    `${TEST_WATERMARK_LABEL} - Document generat in Modul de Simulare (nu consuma numere din seriile OFT/OPT si nu se transmite catre ANAF).`,
  ];
  if (params.notes.trim()) noteLines.push(params.notes.trim());
  if (params.documentType === "storno" && params.originalInvoiceRef?.reason) {
    noteLines.push(`Motiv stornare: ${params.originalInvoiceRef.reason}`);
  }
  const notesXml = noteLines
    .map((n) => `  <cbc:Note>${escapeBackendXml(n)}</cbc:Note>`)
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!-- ${TEST_WATERMARK_LABEL} | SIMULARE INTERNA | NU SE TRANSMITE CATRE ANAF/SPV -->
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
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
      id: "ro_cius",
      label: "Identificator profil RO_CIUS 1.0.1 (UBL 2.1)",
      passed: xml.includes(RO_CIUS_CUSTOMIZATION_ID),
      detail: RO_CIUS_CUSTOMIZATION_ID,
    },
    {
      id: "issuer_cui_series",
      label: "Asociere emitent CUI + Serie de simulare izolată",
      passed:
        params.simNumber.startsWith(`SIM-${params.series}-`) &&
        isValidNormalizedCui(params.supplier.cuiNormalized),
      detail: `${params.supplier.name} (CUI ${params.supplier.cui}) • Nr. test ${params.simNumber}`,
    },
    {
      id: "math_reconciliation",
      label: "Reconciliere calcule Net, Reduceri, TVA multi-cotă și Total",
      passed: mathReconciles,
      detail: `Net ${subtotalNet.toFixed(2)} + TVA ${totalVat.toFixed(2)} = ${grandTotal.toFixed(2)} RON`,
    },
    {
      id: "buyer_compliance",
      label:
        params.customer.type === "pj"
          ? "Date cumpărător Persoană Juridică (PJ)"
          : "Date cumpărător Persoană Fizică (B2C RO_CIUS)",
      passed: Boolean(params.customer.name.trim() && buyerIdForXml),
      detail: `${params.customer.name} (${buyerIdForXml})`,
    },
    {
      id: "no_medical_pii",
      label: "Lipsă date medicale / diagnostice în documentul fiscal",
      passed: medicalPiiFlags.length === 0,
      detail: "Verificat server-side: 0 date clinice/diagnostice detectate.",
    },
    {
      id: "storno_ref",
      label:
        params.documentType === "storno"
          ? "Referință factură originală (BillingReference / cod 381)"
          : "Tip document fiscal standard (cod 380)",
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
      id: "test_isolation",
      label: "Izolare mod TEST (fără consum OFT/OPT, fără transmitere ANAF/Oblio)",
      passed: xml.includes(TEST_WATERMARK_LABEL),
      detail: "Salvat exclusiv în test_invoices și simulations/{CUI}/",
    },
  ];

  return {
    valid: true as const,
    errors: [] as string[],
    medicalPiiFlags: [] as string[],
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

export default app;
