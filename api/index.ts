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

      const effectiveRole = isClinicStaff
        ? typeof userRole === "string" && userRole.trim()
          ? userRole.trim().slice(0, 60)
          : "unknown"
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
    const [{ initializeApp, getApps, cert }, { getFirestore }] = await Promise.all([
      import("firebase-admin/app"),
      import("firebase-admin/firestore"),
    ]);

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
      return {
        ok: true,
        invoiceApp: existingApp,
        invoiceDb,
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
      },
      INVOICE_APP_NAME,
    );
    const dbInstance = getFirestore(appInstance);
    invoiceApp = appInstance;
    invoiceDb = dbInstance;

    return {
      ok: true,
      invoiceApp: appInstance,
      invoiceDb: dbInstance,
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

export default app;


