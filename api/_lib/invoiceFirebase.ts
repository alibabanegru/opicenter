import dotenv from "dotenv";
import { initializeApp, getApps, cert, type App, type ServiceAccount } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";

dotenv.config();

export const INVOICE_APP_NAME = "invoiceApp";
export const EXPECTED_INVOICE_PROJECT_ID = "optical-facturare";

export type InvoiceFirebaseErrorCode =
  | "MISSING_ENV"
  | "INVALID_JSON"
  | "INVALID_SERVICE_ACCOUNT"
  | "PROJECT_MISMATCH"
  | "INIT_FAILED"
  | "FIRESTORE_ERROR";

export interface InvoiceFirebaseInitResult {
  ok: boolean;
  invoiceApp?: App;
  invoiceDb?: Firestore;
  projectId?: string;
  code?: InvoiceFirebaseErrorCode;
  message?: string;
}

interface ParsedServiceAccountResult {
  ok: boolean;
  serviceAccount?: ServiceAccount;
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
export let invoiceApp: App | null = null;
export let invoiceDb: Firestore | null = null;

interface RawServiceAccountJson {
  type?: unknown;
  project_id?: unknown;
  client_email?: unknown;
  private_key?: unknown;
}

function parseInvoiceServiceAccountFromEnv(): ParsedServiceAccountResult {
  const rawEnv = process.env.FIREBASE_INVOICE_SERVICE_ACCOUNT;
  if (!rawEnv || typeof rawEnv !== "string" || rawEnv.trim().length === 0) {
    return {
      ok: false,
      code: "MISSING_ENV",
      message: "Variabila de mediu FIREBASE_INVOICE_SERVICE_ACCOUNT nu este configurată.",
    };
  }

  let parsed: RawServiceAccountJson;
  try {
    parsed = JSON.parse(rawEnv) as RawServiceAccountJson;
  } catch {
    // Never log or echo rawEnv or JSON parse excerpts to prevent credential leakage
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
      message: "Credențialele Service Account nu conțin câmpurile obligatorii (project_id, client_email, private_key).",
    };
  }

  if (projectId !== EXPECTED_INVOICE_PROJECT_ID) {
    return {
      ok: false,
      code: "PROJECT_MISMATCH",
      message: `Proiectul din Service Account nu corespunde proiectului așteptat (${EXPECTED_INVOICE_PROJECT_ID}).`,
    };
  }

  // Normalize double-escaped newlines common in serverless env var dashboards
  const normalizedPrivateKey = rawPrivateKey.replace(/\\n/g, "\n");

  const serviceAccount: ServiceAccount = {
    projectId,
    clientEmail,
    privateKey: normalizedPrivateKey,
  };

  return { ok: true, serviceAccount, projectId };
}

/**
 * Safely returns the isolated Firebase Admin App (`invoiceApp`) and Firestore instance (`invoiceDb`)
 * dedicated exclusively to the `optical-facturare` project.
 * Reuses any existing named app instance across warm serverless invocations in Vercel.
 * Never throws when the environment variable is absent so the rest of the application keeps running.
 */
export function getInvoiceFirebase(): InvoiceFirebaseInitResult {
  try {
    // 1. Reuse already-initialized named app (prevents duplicate-app errors in Vercel serverless)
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

    // 2. Parse & validate service account JSON from server-side environment variable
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

    // 3. Initialize isolated named Firebase Admin app and its dedicated Firestore instance
    const app = initializeApp(
      {
        credential: cert(credsResult.serviceAccount),
        projectId: EXPECTED_INVOICE_PROJECT_ID,
      },
      INVOICE_APP_NAME,
    );

    const db = getFirestore(app);
    invoiceApp = app;
    invoiceDb = db;

    return {
      ok: true,
      invoiceApp: app,
      invoiceDb: db,
      projectId: EXPECTED_INVOICE_PROJECT_ID,
    };
  } catch {
    // Never log raw credential objects or sensitive exception details
    console.error("[InvoiceFirebase] Inițializarea instanței invoiceApp a eșuat.");
    return {
      ok: false,
      code: "INIT_FAILED",
      message: "Inițializarea conexiunii Firebase Admin pentru modulul de facturare a eșuat.",
    };
  }
}

/**
 * Performs a real, read-only connectivity check against Firestore in the `optical-facturare` project.
 * Never writes data and never exposes credentials or sensitive internals.
 */
export async function checkInvoiceFirestoreHealth(): Promise<InvoiceHealthCheckResult> {
  const initResult = getInvoiceFirebase();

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

    // Real read-only Firestore round-trip (costs at most 1 read, works on empty databases, writes nothing)
    await Promise.race([
      dbInstance.collection("_healthcheck").limit(1).get(),
      timeoutPromise,
    ]);

    const latencyMs = Date.now() - startedAt;

    return {
      ok: true,
      status: "ok",
      connected: true,
      appName: appInstance.name,
      projectId,
      expectedProjectId: EXPECTED_INVOICE_PROJECT_ID,
      projectMatched: true,
      firestoreReachable: true,
      latencyMs,
    };
  } catch (err: any) {
    const rawCode =
      typeof err?.code === "string" || typeof err?.code === "number"
        ? String(err.code)
        : "FIRESTORE_ERROR";

    console.error(`[InvoiceFirebase] Verificarea Firestore a eșuat (cod: ${rawCode}).`);

    let safeMessage = "Nu s-a putut verifica conexiunea la baza de date Firestore optical-facturare.";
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

// Attempt safe non-fatal initialization on module load (gracefully stays null if env var is absent)
getInvoiceFirebase();
