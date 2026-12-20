import React, { useState, useEffect, useCallback } from "react";
import {
  ShieldCheck,
  KeyRound,
  RefreshCw,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Building2,
  Send,
  Search,
  Download,
  History,
  ListChecks,
  Lock,
  Unlink,
  Radio,
  FileWarning,
  RotateCcw,
} from "lucide-react";
import { auth } from "../firebase";
import { cn } from "../appConstants";

export interface CompanyAnafOAuthStatus {
  companyKey: "optinoe" | "opticenter";
  companyName: string;
  companyCuiNormalized: string;
  series: string;
  connected: boolean;
  status: "not_connected" | "connected" | "expired" | "error";
  statusLabel?: string;
  tokenDocId?: string;
  legacySharedFallback?: boolean;
  expiresAt?: string | null;
  remainingSeconds?: number;
  refreshExpiresAt?: string | null;
  hasRefreshToken?: boolean;
  connectedAt?: string | null;
  lastRefreshedAt?: string | null;
  connectedByEmail?: string | null;
}

export interface ExtendedAnafStatus {
  success: boolean;
  configured: boolean;
  connected: boolean;
  status: "unconfigured" | "not_connected" | "connected" | "expired" | "db_unavailable" | "error";
  statusLabel?: string;
  redirectUri?: string;
  expectedRedirectUri?: string;
  requiredOAuthOrigin?: string;
  oauthOriginAllowed?: boolean;
  oauthOriginMessage?: string;
  missingEnvVars?: string[];
  configError?: string;
  tokenType?: string;
  expiresAt?: string | null;
  remainingSeconds?: number;
  refreshExpiresAt?: string | null;
  hasRefreshToken?: boolean;
  autoRefreshEligible?: boolean;
  connectedAt?: string | null;
  lastRefreshedAt?: string | null;
  connectedByEmail?: string | null;
  companies?: {
    optinoe?: CompanyAnafOAuthStatus;
    opticenter?: CompanyAnafOAuthStatus;
  };
  encryptionKeyConfigured?: boolean;
  encryptionKeyValid?: boolean;
  encryptionKeyBytes?: number;
  encryptionKeyError?: string | null;
  environment?: "test" | "production";
  realTransmissionEnabled?: boolean;
  productionConfirmedAt?: string | null;
  productionConfirmedBy?: string | null;
  endpoints?: {
    authorizeUrl: string;
    tokenUrl: string;
    revokeUrl: string;
    testApiBaseUrl: string;
    prodApiBaseUrl: string;
    activeApiBaseUrl: string;
  };
  error?: string;
  timestamp?: string;
}

interface CuiCheckItem {
  companyKey: "optinoe" | "opticenter";
  companyName: string;
  cuiNormalized: string;
  series: string;
  accessible: boolean;
  status: string;
  httpStatus: number | null;
  messageCount: number;
  title?: string | null;
  message: string;
}

interface OAuthTestResult {
  success: boolean;
  configured: boolean;
  oauthReady: boolean;
  status: string;
  message: string;
  companyKey?: "optinoe" | "opticenter";
  companyName?: string;
  companyCuiNormalized?: string;
  cryptoSelfTest?: {
    ok: boolean;
    keyBytes: number;
    roundTripVerified: boolean;
    tamperDetectionVerified: boolean;
    error: string | null;
  };
  localTokenCheck?: {
    ok: boolean;
    status: string;
    refreshed: boolean;
    expiresAt?: string | null;
    refreshExpiresAt?: string | null;
    hasRefreshToken?: boolean;
    error?: string | null;
  };
  tokenCheck?: {
    ok: boolean;
    status: string;
    refreshed: boolean;
    expiresAt?: string | null;
    refreshExpiresAt?: string | null;
    hasRefreshToken?: boolean;
    error?: string | null;
  };
  anafRemoteTest?: {
    attempted: boolean;
    ok: boolean;
    endpoint: string;
    httpStatus: number | null;
    statusLabel: string;
    rawSuppressed: boolean;
    suppressionReason: string | null;
    responsePreview: string | null;
    error: string | null;
  };
  timestamp?: string;
}

interface AnafSubmissionItem {
  id: string;
  invoiceId: string;
  queueId?: string | null;
  isTestInvoice: boolean;
  companyName?: string | null;
  companyCuiNormalized: string;
  series: string;
  formattedNumber: string;
  environment: "test" | "production";
  status: string;
  uploadIndex?: string | null;
  downloadId?: string | null;
  anafArchiveAvailable?: boolean;
  errorMessage?: string | null;
  lastCheckedAt?: string | null;
  submittedAt: string;
  updatedAt: string;
}

interface AnafQueueItem {
  id: string;
  invoiceId: string;
  submissionId: string;
  isTestInvoice: boolean;
  companyCuiNormalized: string;
  series: string;
  formattedNumber: string;
  environment: "test" | "production";
  status: string;
  inFlight: boolean;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt?: string | null;
  uploadIndex?: string | null;
  downloadId?: string | null;
  reconciliationRequired: boolean;
  lastReconciledAt?: string | null;
  lastReconciliationNote?: string | null;
  lastErrorMessage?: string | null;
  updatedAt: string;
}

interface AnafAuditItem {
  id: string;
  action: string;
  companyCuiNormalized?: string | null;
  series?: string | null;
  actorEmail: string;
  outcome: "success" | "blocked" | "error";
  details?: Record<string, string | number | boolean | null>;
  createdAt: string;
}

interface TestSimulationSummary {
  id: string;
  simulationNumber: string;
  companyKey: "optinoe" | "opticenter";
  companyName: string;
  companyCuiNormalized: string;
  series: string;
  issueDate: string;
  grossTotal: number | null;
  externallyValidatedRoCius?: boolean;
  officialRoCiusValidated?: boolean;
  createdAt: string;
}

interface AnafMessageRow {
  id: string;
  id_solicitare: string;
  tip: string;
  cif: string;
  data_creare: string;
  detalii: string;
}

export interface AnafOperationsControlPanelProps {
  darkMode: boolean;
  anafStatus: ExtendedAnafStatus | null;
  onRefreshAnafStatus: () => Promise<void>;
}

const PRODUCTION_PHRASE = "CONFIRM PRODUCTIE ANAF";

function formatIsoDate(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("ro-RO", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function getSubmissionStatusBadge(status: string): { label: string; cls: string } {
  switch (status) {
    case "ok":
      return {
        label: "VALIDAT ANAF (OK)",
        cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
      };
    case "uploaded":
    case "processing":
      return {
        label: status === "uploaded" ? "ÎNCĂRCAT (AȘTEAPTĂ VALIDARE)" : "ÎN PRELUCRARE",
        cls: "bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/30",
      };
    case "uncertain_after_upload":
      return {
        label: "INCERT – NECESITĂ RECONCILIERE",
        cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30",
      };
    case "nok":
    case "error":
    case "failed":
      return {
        label: status === "nok" ? "RESPINS ANAF (NOK)" : "EROARE",
        cls: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30",
      };
    case "in_flight":
      return {
        label: "ÎN TRANSMITERE (BLOCAT)",
        cls: "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30",
      };
    default:
      return {
        label: status.toUpperCase(),
        cls: "bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30",
      };
  }
}

export const AnafOperationsControlPanel: React.FC<AnafOperationsControlPanelProps> = ({
  darkMode,
  anafStatus,
  onRefreshAnafStatus,
}) => {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: "ok" | "err" | "warn"; text: string } | null>(
    null,
  );

  // OAuth self-test & revoke (per-company selector)
  const [oauthCompanyKey, setOauthCompanyKey] = useState<"optinoe" | "opticenter">("optinoe");
  const [oauthTestResult, setOauthTestResult] = useState<OAuthTestResult | null>(null);
  const [manualUnlockQueueId, setManualUnlockQueueId] = useState<string | null>(null);
  const [manualUnlockNote, setManualUnlockNote] = useState<string>("");

  // Environment switch with explicit production confirmation
  const [showProdConfirm, setShowProdConfirm] = useState(false);
  const [prodCheckbox, setProdCheckbox] = useState(false);
  const [prodPhrase, setProdPhrase] = useState("");

  // Per-CUI verification
  const [cuiResults, setCuiResults] = useState<CuiCheckItem[]>([]);

  // Test upload state
  const [uploadMode, setUploadMode] = useState<"quick_fictive" | "saved_simulation">("quick_fictive");
  const [quickCompanyKey, setQuickCompanyKey] = useState<"optinoe" | "opticenter">("optinoe");
  const [selectedSimulationId, setSelectedSimulationId] = useState<string>("");

  // stareMesaj & descarcare & listaMesaje manual tools
  const [manualUploadIndex, setManualUploadIndex] = useState("");
  const [manualDownloadId, setManualDownloadId] = useState("");
  const [messagesCui, setMessagesCui] = useState<"39902033" | "47605610">("39902033");
  const [messagesDays, setMessagesDays] = useState<number>(7);
  const [anafMessages, setAnafMessages] = useState<AnafMessageRow[]>([]);
  const [messagesMeta, setMessagesMeta] = useState<string | null>(null);

  // Operations history (submissions, queue, audit)
  const [historyTab, setHistoryTab] = useState<"submissions" | "queue" | "audit">("submissions");
  const [submissions, setSubmissions] = useState<AnafSubmissionItem[]>([]);
  const [queueItems, setQueueItems] = useState<AnafQueueItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<AnafAuditItem[]>([]);
  const [testSimulations, setTestSimulations] = useState<TestSimulationSummary[]>([]);
  const [isLoadingOps, setIsLoadingOps] = useState(false);

  const getAuthToken = useCallback(async (): Promise<string | null> => {
    const currentUser = auth.currentUser;
    if (!currentUser) {
      setFeedback({ type: "err", text: "Sesiunea administratorului nu este activă." });
      return null;
    }
    return currentUser.getIdToken();
  }, []);

  const loadOperations = useCallback(async () => {
    setIsLoadingOps(true);
    try {
      const token = await getAuthToken();
      if (!token) return;
      const resp = await fetch("/api/anaf/operations", {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, "X-Clinic-App": "1" },
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        setSubmissions(Array.isArray(data.submissions) ? data.submissions : []);
        setQueueItems(Array.isArray(data.queue) ? data.queue : []);
        setAuditLogs(Array.isArray(data.auditLogs) ? data.auditLogs : []);
        const sims = Array.isArray(data.testSimulations) ? data.testSimulations : [];
        setTestSimulations(sims);
        setSelectedSimulationId((prev) => prev || (sims[0]?.id ?? ""));
      }
    } catch {
      // ignore passive load failure
    } finally {
      setIsLoadingOps(false);
    }
  }, [getAuthToken]);

  useEffect(() => {
    void loadOperations();
  }, [loadOperations]);

  const handleTestOAuth = async (forceRefresh = false) => {
    setBusyAction(forceRefresh ? "refresh-oauth" : "test-oauth");
    setFeedback(null);
    try {
      const token = await getAuthToken();
      if (!token) return;
      const resp = await fetch("/api/anaf/test-oauth", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Clinic-App": "1",
        },
        body: JSON.stringify({ forceRefresh, companyKey: oauthCompanyKey }),
      });
      const data = (await resp.json().catch(() => null)) as OAuthTestResult | null;
      if (data) {
        setOauthTestResult(data);
        setFeedback({
          type: data.oauthReady ? "ok" : data.configured ? "err" : "warn",
          text: data.message,
        });
      } else {
        setFeedback({ type: "err", text: `Eroare HTTP ${resp.status} la testarea OAuth.` });
      }
      await onRefreshAnafStatus();
      await loadOperations();
    } catch {
      setFeedback({ type: "err", text: "Eroare de rețea la testarea conexiunii OAuth ANAF." });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevokeOAuth = async () => {
    setBusyAction("revoke-oauth");
    setFeedback(null);
    try {
      const token = await getAuthToken();
      if (!token) return;
      const resp = await fetch("/api/anaf/revoke", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Clinic-App": "1",
        },
        body: JSON.stringify({ companyKey: oauthCompanyKey }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        setFeedback({
          type: "ok",
          text: data.message || "Token-ul OAuth ANAF a fost revocat.",
        });
      } else {
        setFeedback({
          type: "err",
          text: data?.error || `Revocarea token-ului a eșuat (HTTP ${resp.status}).`,
        });
      }
      await onRefreshAnafStatus();
      await loadOperations();
    } catch {
      setFeedback({ type: "err", text: "Eroare de rețea la revocarea token-ului ANAF." });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchEnvironment = async (targetEnv: "test" | "production") => {
    setBusyAction(`env-${targetEnv}`);
    setFeedback(null);
    try {
      const token = await getAuthToken();
      if (!token) return;
      const bodyPayload =
        targetEnv === "production"
          ? {
              environment: "production",
              confirmProductionActivation: prodCheckbox,
              confirmationPhrase: prodPhrase.trim(),
            }
          : { environment: "test" };

      const resp = await fetch("/api/anaf/environment", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Clinic-App": "1",
        },
        body: JSON.stringify(bodyPayload),
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        setFeedback({ type: "ok", text: data.message || `Mediu ANAF actualizat: ${targetEnv}.` });
        setShowProdConfirm(false);
        setProdCheckbox(false);
        setProdPhrase("");
        await onRefreshAnafStatus();
        await loadOperations();
      } else {
        setFeedback({
          type: "err",
          text: data?.error || `Schimbarea mediului ANAF a eșuat (HTTP ${resp.status}).`,
        });
      }
    } catch {
      setFeedback({ type: "err", text: "Eroare de rețea la actualizarea mediului ANAF." });
    } finally {
      setBusyAction(null);
    }
  };

  const handleVerifyCui = async (cui?: string) => {
    setBusyAction(cui ? `verify-cui-${cui}` : "verify-cui-all");
    setFeedback(null);
    try {
      const token = await getAuthToken();
      if (!token) return;
      const resp = await fetch("/api/anaf/verify-cui", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Clinic-App": "1",
        },
        body: JSON.stringify({
          cui: cui || undefined,
          environment: anafStatus?.environment || "test",
        }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success && Array.isArray(data.results)) {
        setCuiResults((prev) => {
          if (!cui) return data.results;
          const map = new Map<string, CuiCheckItem>(prev.map((r) => [r.cuiNormalized, r]));
          for (const item of data.results as CuiCheckItem[]) {
            map.set(item.cuiNormalized, item);
          }
          return Array.from(map.values());
        });
        const allOk = (data.results as CuiCheckItem[]).every((r) => r.accessible);
        setFeedback({
          type: allOk ? "ok" : data.configured ? "warn" : "warn",
          text: allOk
            ? `Acces ANAF confirmat pentru CUI-urile verificate în mediul ${(data.environment || "test").toUpperCase()}.`
            : data.results[0]?.message || "Verificarea CUI s-a finalizat cu avertismente.",
        });
        await loadOperations();
      } else {
        setFeedback({
          type: "err",
          text: data?.error || `Verificarea CUI a eșuat (HTTP ${resp.status}).`,
        });
      }
    } catch {
      setFeedback({ type: "err", text: "Eroare de rețea la verificarea accesului CUI." });
    } finally {
      setBusyAction(null);
    }
  };

  const handleUploadTestInvoice = async () => {
    setBusyAction("upload-test");
    setFeedback(null);
    try {
      const token = await getAuthToken();
      if (!token) return;
      const payload =
        uploadMode === "saved_simulation" && selectedSimulationId
          ? { simulationId: selectedSimulationId }
          : { companyKey: quickCompanyKey };

      const resp = await fetch("/api/anaf/upload-test", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Clinic-App": "1",
        },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        setFeedback({ type: "ok", text: data.message });
        if (data.uploadIndex) setManualUploadIndex(String(data.uploadIndex));
      } else {
        setFeedback({
          type: resp.status === 409 ? "warn" : "err",
          text: data?.error || `Transmiterea facturii de test a eșuat (HTTP ${resp.status}).`,
        });
      }
      await loadOperations();
    } catch {
      setFeedback({ type: "err", text: "Eroare de rețea la transmiterea facturii de test." });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCheckStareMesaj = async (uploadIndexInput?: string, submissionId?: string) => {
    const targetIndex = (uploadIndexInput ?? manualUploadIndex).trim();
    if (!targetIndex) {
      setFeedback({ type: "warn", text: "Introduceți un index de încărcare (id_incarcare)." });
      return;
    }
    setBusyAction(`stare-${targetIndex}`);
    setFeedback(null);
    try {
      const token = await getAuthToken();
      if (!token) return;
      const resp = await fetch("/api/anaf/stare-mesaj", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Clinic-App": "1",
        },
        body: JSON.stringify({
          uploadIndex: targetIndex,
          submissionId: submissionId || undefined,
          environment: anafStatus?.environment || "test",
        }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        setFeedback({
          type: data.status === "ok" ? "ok" : data.status === "processing" ? "warn" : "err",
          text: data.message,
        });
        if (data.downloadId) setManualDownloadId(String(data.downloadId));
      } else {
        setFeedback({
          type: "err",
          text: data?.error || data?.message || `Interogarea stareMesaj a eșuat (HTTP ${resp.status}).`,
        });
      }
      await loadOperations();
    } catch {
      setFeedback({ type: "err", text: "Eroare de rețea la interogarea stareMesaj." });
    } finally {
      setBusyAction(null);
    }
  };

  const handleFetchMessages = async () => {
    setBusyAction("lista-mesaje");
    setFeedback(null);
    try {
      const token = await getAuthToken();
      if (!token) return;
      const env = anafStatus?.environment || "test";
      const resp = await fetch(
        `/api/anaf/lista-mesaje?cif=${encodeURIComponent(messagesCui)}&zile=${messagesDays}&environment=${env}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${token}`, "X-Clinic-App": "1" },
        },
      );
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        const list = Array.isArray(data.messages) ? (data.messages as AnafMessageRow[]) : [];
        setAnafMessages(list);
        setMessagesMeta(
          `${list.length} mesaje în mediul ${env.toUpperCase()} pentru CUI ${messagesCui} (ultimele ${messagesDays} zile).`,
        );
        setFeedback({
          type: "ok",
          text: `listaMesajeFactura interogată cu succes (${list.length} rezultate).`,
        });
      } else {
        setFeedback({
          type: "err",
          text: data?.error || `Interogarea listaMesajeFactura a eșuat (HTTP ${resp.status}).`,
        });
      }
      await loadOperations();
    } catch {
      setFeedback({ type: "err", text: "Eroare de rețea la interogarea listaMesajeFactura." });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadArchive = async (downloadIdInput?: string, cifHint?: string) => {
    const targetId = (downloadIdInput ?? manualDownloadId).trim();
    if (!targetId) {
      setFeedback({ type: "warn", text: "Introduceți un id_descarcare numeric valid." });
      return;
    }
    setBusyAction(`download-${targetId}`);
    setFeedback(null);
    try {
      const token = await getAuthToken();
      if (!token) return;
      const env = anafStatus?.environment || "test";
      const url = `/api/anaf/descarcare?id=${encodeURIComponent(targetId)}&environment=${env}${cifHint ? `&cif=${encodeURIComponent(cifHint)}` : ""}`;
      const resp = await fetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, "X-Clinic-App": "1" },
      });
      if (!resp.ok) {
        const errData = await resp.json().catch(() => null);
        setFeedback({
          type: "err",
          text: errData?.error || `Descărcarea arhivei ANAF a eșuat (HTTP ${resp.status}).`,
        });
        return;
      }
      const blob = await resp.blob();
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = dlUrl;
      a.download = `ANAF_${env}_${targetId}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(dlUrl);
      setFeedback({
        type: "ok",
        text: `Arhiva originală ANAF (${targetId}.zip) a fost descărcată și salvată în Firebase Storage (optical-facturare).`,
      });
      await loadOperations();
    } catch {
      setFeedback({ type: "err", text: "Eroare de rețea la descărcarea arhivei ANAF." });
    } finally {
      setBusyAction(null);
    }
  };

  const handleQueueAction = async (
    queueId: string,
    action: "reconcile_only" | "reconcile_and_retry",
    manualOverride?: { confirmManualSpvVerification: boolean; manualVerificationNote: string },
  ) => {
    setBusyAction(`queue-${queueId}`);
    setFeedback(null);
    try {
      const token = await getAuthToken();
      if (!token) return;
      const resp = await fetch("/api/anaf/queue/retry", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Clinic-App": "1",
        },
        body: JSON.stringify({
          queueId,
          action,
          ...(manualOverride || {}),
        }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        setFeedback({
          type: data.retransmissionBlocked ? "warn" : "ok",
          text: data.message,
        });
        setManualUnlockQueueId(null);
        setManualUnlockNote("");
      } else {
        setFeedback({
          type: resp.status === 409 ? "warn" : "err",
          text: data?.error || `Operațiunea pe coadă a eșuat (HTTP ${resp.status}).`,
        });
      }
      await loadOperations();
    } catch {
      setFeedback({ type: "err", text: "Eroare de rețea la reconcilierea/reîncercarea cozii." });
    } finally {
      setBusyAction(null);
    }
  };

  const activeEnv = anafStatus?.environment === "production" ? "production" : "test";
  const keyValid = anafStatus?.encryptionKeyValid === true;
  const keyBytes = anafStatus?.encryptionKeyBytes ?? 0;

  return (
    <div
      className={cn(
        "p-6 rounded-3xl border space-y-6",
        darkMode ? "bg-slate-900/70 border-slate-800" : "bg-slate-50/70 border-slate-200",
      )}
    >
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <div
            className={cn(
              "p-2.5 rounded-2xl border",
              activeEnv === "production"
                ? "bg-amber-500/15 border-amber-500/30 text-amber-600 dark:text-amber-400"
                : "bg-blue-500/15 border-blue-500/30 text-blue-600 dark:text-blue-400",
            )}
          >
            <Radio className="w-5 h-5" />
          </div>
          <div>
            <h5
              className={cn(
                "font-black text-sm uppercase tracking-wide",
                darkMode ? "text-slate-100" : "text-slate-900",
              )}
            >
              Centru Operațiuni API ANAF RO e-Factura
            </h5>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Medii separate TEST / PRODUCȚIE, verificare CUI, coadă persistentă anti-duplicat și
              operațiuni oficiale ANAF (executate exclusiv în backend).
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={oauthCompanyKey}
            onChange={(e) =>
              setOauthCompanyKey(e.target.value === "opticenter" ? "opticenter" : "optinoe")
            }
            className={cn(
              "px-2.5 py-2 rounded-xl border text-[11px] font-bold",
              darkMode
                ? "bg-slate-800 border-slate-700 text-slate-100"
                : "bg-white border-slate-200 text-slate-800",
            )}
          >
            <option value="optinoe">Optinoe (39902033 · OFT)</option>
            <option value="opticenter">Opticenter (47605610 · OPT)</option>
          </select>

          <button
            type="button"
            onClick={() => void handleTestOAuth(false)}
            disabled={busyAction !== null}
            className={cn(
              "px-3.5 py-2.5 rounded-xl font-black text-[11px] uppercase tracking-wider border transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50",
              darkMode
                ? "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
                : "bg-white border-slate-200 text-slate-700 hover:bg-slate-100",
            )}
          >
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
            <span>{busyAction === "test-oauth" ? "Se testează..." : "Test OAuth + ANAF"}</span>
          </button>

          {(anafStatus?.companies?.[oauthCompanyKey]?.connected || anafStatus?.connected) && (
            <>
              {(anafStatus?.companies?.[oauthCompanyKey]?.hasRefreshToken ||
                anafStatus?.hasRefreshToken) && (
                <button
                  type="button"
                  onClick={() => void handleTestOAuth(true)}
                  disabled={busyAction !== null}
                  className={cn(
                    "px-3.5 py-2.5 rounded-xl font-black text-[11px] uppercase tracking-wider border transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50",
                    darkMode
                      ? "bg-slate-800 border-slate-700 text-blue-300 hover:bg-slate-700"
                      : "bg-white border-blue-200 text-blue-700 hover:bg-blue-50",
                  )}
                >
                  <RefreshCw
                    className={cn("w-3.5 h-3.5", busyAction === "refresh-oauth" && "animate-spin")}
                  />
                  <span>Reînnoiește token</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => void handleRevokeOAuth()}
                disabled={busyAction !== null}
                className="px-3.5 py-2.5 rounded-xl font-black text-[11px] uppercase tracking-wider border border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400 hover:bg-rose-500/20 transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Unlink className="w-3.5 h-3.5" />
                <span>{busyAction === "revoke-oauth" ? "Se revocă..." : "Revocă token"}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Global Safety Banner: Real Transmission Disabled */}
      <div
        className={cn(
          "px-4 py-3 rounded-2xl border flex items-start gap-2.5 text-xs",
          darkMode
            ? "bg-amber-950/25 border-amber-800/60 text-amber-200"
            : "bg-amber-50 border-amber-200 text-amber-900",
        )}
      >
        <Lock className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
        <div>
          <span className="font-black uppercase tracking-wider">
            Protecție activă: Transmiterea facturilor reale către ANAF este DEZACTIVATĂ.
          </span>{" "}
          Facturile reale emise nu sunt transmise automat și nu pot fi trimise din acest panou.
          Puteți testa exclusiv facturi de simulare/test în mediul oficial{" "}
          <span className="font-mono font-bold">ANAF TEST</span>.
        </div>
      </div>

      {/* Action Feedback */}
      {feedback && (
        <div
          className={cn(
            "px-4 py-3 rounded-2xl border text-xs font-semibold flex items-start gap-2",
            feedback.type === "ok"
              ? "bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/35 dark:border-emerald-800 dark:text-emerald-200"
              : feedback.type === "warn"
                ? "bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-950/35 dark:border-amber-800 dark:text-amber-200"
                : "bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/35 dark:border-rose-800 dark:text-rose-200",
          )}
        >
          {feedback.type === "ok" ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-500" />
          ) : feedback.type === "warn" ? (
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
          ) : (
            <XCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-500" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Row 1: Configuration & AES-256-GCM 32-byte Key + Environment Selector */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* API Config & Key Validation Card */}
        <div
          className={cn(
            "p-4 rounded-2xl border space-y-3",
            darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200",
          )}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="text-[11px] font-black uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
              <KeyRound className="w-3.5 h-3.5" />
              Stare configurare API & Criptare AES-256-GCM
            </div>
            <span
              className={cn(
                "px-2 py-0.5 rounded-lg text-[10px] font-black uppercase border",
                keyValid
                  ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                  : "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30",
              )}
            >
              Cheie Base64: {keyValid ? `VALIDĂ (${keyBytes} octeți)` : `INVALIDĂ (${keyBytes} octeți)`}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2 text-xs">
            <div
              className={cn(
                "p-2.5 rounded-xl border",
                darkMode ? "bg-slate-950/60 border-slate-800" : "bg-slate-50 border-slate-200",
              )}
            >
              <div className="text-[10px] font-bold uppercase text-slate-400">Credențiale OAuth</div>
              <div
                className={cn(
                  "font-black mt-0.5",
                  anafStatus?.configured
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-amber-600 dark:text-amber-400",
                )}
              >
                {anafStatus?.configured ? "Configurate pe server" : "Așteaptă ANAF Client ID/Secret"}
              </div>
            </div>

            <div
              className={cn(
                "p-2.5 rounded-xl border",
                darkMode ? "bg-slate-950/60 border-slate-800" : "bg-slate-50 border-slate-200",
              )}
            >
              <div className="text-[10px] font-bold uppercase text-slate-400">Refresh Token</div>
              <div className="font-bold mt-0.5 text-slate-700 dark:text-slate-200">
                {anafStatus?.hasRefreshToken
                  ? `Activ (expiră: ${formatIsoDate(anafStatus.refreshExpiresAt)})`
                  : "Indisponibil"}
              </div>
            </div>
          </div>

          <div className="text-[11px] font-mono space-y-1 text-slate-500 dark:text-slate-400 break-all">
            <div>Auth: {anafStatus?.endpoints?.authorizeUrl || "https://logincert.anaf.ro/anaf-oauth2/v1/authorize"}</div>
            <div>Token: {anafStatus?.endpoints?.tokenUrl || "https://logincert.anaf.ro/anaf-oauth2/v1/token"}</div>
            <div>Revoke: {anafStatus?.endpoints?.revokeUrl || "https://logincert.anaf.ro/anaf-oauth2/v1/revoke"}</div>
          </div>

          {oauthTestResult && (
            <div className="space-y-2 pt-1">
              {oauthTestResult.companyName && (
                <div className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                  Rezultat diagnostic separat · {oauthTestResult.companyName} (CUI{" "}
                  {oauthTestResult.companyCuiNormalized})
                </div>
              )}

              {/* 1. Test criptografic AES-256-GCM */}
              {oauthTestResult.cryptoSelfTest && (
                <div
                  className={cn(
                    "px-3 py-2 rounded-xl border text-[11px] space-y-0.5",
                    oauthTestResult.cryptoSelfTest.ok
                      ? "bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-300"
                      : "bg-rose-500/10 border-rose-500/25 text-rose-700 dark:text-rose-300",
                  )}
                >
                  <div className="font-bold flex items-center justify-between gap-2">
                    <span>
                      1. Test criptografic AES-256-GCM ({oauthTestResult.cryptoSelfTest.keyBytes} octeți)
                    </span>
                    <span>{oauthTestResult.cryptoSelfTest.ok ? "REUȘIT" : "EȘUAT"}</span>
                  </div>
                  <div className="text-[10px] opacity-85">
                    Round-trip: {oauthTestResult.cryptoSelfTest.roundTripVerified ? "OK" : "FAIL"} ·
                    Anti-alterare tag GCM:{" "}
                    {oauthTestResult.cryptoSelfTest.tamperDetectionVerified ? "OK" : "FAIL"}
                  </div>
                </div>
              )}

              {/* 2. Validitate locală token */}
              {(oauthTestResult.localTokenCheck || oauthTestResult.tokenCheck) && (() => {
                const tok = oauthTestResult.localTokenCheck || oauthTestResult.tokenCheck!;
                return (
                  <div
                    className={cn(
                      "px-3 py-2 rounded-xl border text-[11px] space-y-0.5",
                      tok.ok
                        ? "bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-300"
                        : "bg-amber-500/10 border-amber-500/25 text-amber-800 dark:text-amber-300",
                    )}
                  >
                    <div className="font-bold flex items-center justify-between gap-2">
                      <span>2. Validitate locală token</span>
                      <span className="uppercase">{tok.ok ? "VALID" : tok.status}</span>
                    </div>
                    <div className="text-[10px] opacity-85">
                      {tok.ok
                        ? `Expiră: ${formatIsoDate(tok.expiresAt)}${tok.refreshed ? " · Reînnoit automat" : ""}`
                        : tok.error || "Nu există un token local valid pentru această societate."}
                    </div>
                  </div>
                );
              })()}

              {/* 3. Răspuns real ANAF TestOauth */}
              {oauthTestResult.anafRemoteTest && (
                <div
                  className={cn(
                    "px-3 py-2 rounded-xl border text-[11px] space-y-0.5",
                    oauthTestResult.anafRemoteTest.ok
                      ? "bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-300"
                      : oauthTestResult.anafRemoteTest.attempted
                        ? "bg-rose-500/10 border-rose-500/25 text-rose-700 dark:text-rose-300"
                        : "bg-slate-500/10 border-slate-500/25 text-slate-600 dark:text-slate-300",
                  )}
                >
                  <div className="font-bold flex items-center justify-between gap-2">
                    <span>3. Răspuns real server ANAF (TestOauth)</span>
                    <span>
                      {oauthTestResult.anafRemoteTest.httpStatus !== null
                        ? `HTTP ${oauthTestResult.anafRemoteTest.httpStatus}`
                        : "NEAPELAT"}
                    </span>
                  </div>
                  <div className="text-[10px] font-mono opacity-80 break-all">
                    {oauthTestResult.anafRemoteTest.endpoint}
                  </div>
                  <div className="text-[10px] opacity-90">
                    {oauthTestResult.anafRemoteTest.rawSuppressed
                      ? `Răspuns brut protejat și ascuns (${oauthTestResult.anafRemoteTest.suppressionReason || "conține token-ul de autorizare"}).`
                      : oauthTestResult.anafRemoteTest.responsePreview
                        ? `Răspuns ANAF: ${oauthTestResult.anafRemoteTest.responsePreview}`
                        : oauthTestResult.anafRemoteTest.error ||
                          oauthTestResult.anafRemoteTest.statusLabel}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Environment Selector Card (TEST default vs PRODUCȚIE with explicit confirmation) */}
        <div
          className={cn(
            "p-4 rounded-2xl border space-y-3",
            darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200",
          )}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="text-[11px] font-black uppercase tracking-wider text-slate-400">
              Mediu API ANAF (implicit: TEST)
            </div>
            <span
              className={cn(
                "px-2.5 py-0.5 rounded-lg text-[10px] font-black uppercase border",
                activeEnv === "production"
                  ? "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30"
                  : "bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/30",
              )}
            >
              Activ: {activeEnv === "production" ? "PRODUCȚIE" : "TEST"}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => {
                setShowProdConfirm(false);
                if (activeEnv !== "test") void handleSwitchEnvironment("test");
              }}
              disabled={busyAction !== null}
              className={cn(
                "p-3 rounded-xl border text-left transition-all cursor-pointer",
                activeEnv === "test"
                  ? "border-blue-500 bg-blue-500/10 text-blue-700 dark:text-blue-300"
                  : darkMode
                    ? "border-slate-700 bg-slate-950/50 text-slate-300 hover:bg-slate-800"
                    : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100",
              )}
            >
              <div className="text-xs font-black uppercase">TEST (Implicit)</div>
              <div className="text-[10px] font-mono opacity-80 break-all mt-0.5">
                https://api.anaf.ro/test/FCTEL/rest/
              </div>
            </button>

            <button
              type="button"
              onClick={() => {
                if (activeEnv !== "production") setShowProdConfirm(true);
              }}
              disabled={busyAction !== null}
              className={cn(
                "p-3 rounded-xl border text-left transition-all cursor-pointer",
                activeEnv === "production"
                  ? "border-amber-500 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                  : darkMode
                    ? "border-slate-700 bg-slate-950/50 text-slate-300 hover:bg-slate-800"
                    : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100",
              )}
            >
              <div className="text-xs font-black uppercase">PRODUCȚIE (Confirmare)</div>
              <div className="text-[10px] font-mono opacity-80 break-all mt-0.5">
                https://api.anaf.ro/prod/FCTEL/rest/
              </div>
            </button>
          </div>

          {showProdConfirm && activeEnv !== "production" && (
            <div
              className={cn(
                "p-3 rounded-xl border space-y-2.5 text-xs",
                darkMode
                  ? "bg-amber-950/30 border-amber-700/70 text-amber-200"
                  : "bg-amber-50 border-amber-300 text-amber-900",
              )}
            >
              <div className="font-black uppercase text-[11px] flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
                Confirmare explicită administrator pentru mediul PRODUCȚIE
              </div>
              <label className="flex items-start gap-2 cursor-pointer text-[11px]">
                <input
                  type="checkbox"
                  checked={prodCheckbox}
                  onChange={(e) => setProdCheckbox(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  Confirm selectarea mediului ANAF PRODUCȚIE pentru interogări/verificări. Înțeleg
                  că transmiterea facturilor reale rămâne dezactivată.
                </span>
              </label>
              <input
                type="text"
                value={prodPhrase}
                onChange={(e) => setProdPhrase(e.target.value)}
                placeholder={`Scrieți exact: ${PRODUCTION_PHRASE}`}
                className={cn(
                  "w-full px-3 py-2 rounded-lg border text-xs font-mono",
                  darkMode
                    ? "bg-slate-950 border-slate-700 text-slate-100"
                    : "bg-white border-slate-300 text-slate-900",
                )}
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleSwitchEnvironment("production")}
                  disabled={
                    busyAction !== null ||
                    !prodCheckbox ||
                    prodPhrase.trim().toUpperCase() !== PRODUCTION_PHRASE
                  }
                  className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-black text-[11px] uppercase cursor-pointer disabled:opacity-40"
                >
                  Activează PRODUCȚIE
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowProdConfirm(false);
                    setProdCheckbox(false);
                    setProdPhrase("");
                  }}
                  className="px-3 py-1.5 rounded-lg border border-slate-500/30 text-[11px] font-bold cursor-pointer"
                >
                  Anulează
                </button>
              </div>
            </div>
          )}

          {activeEnv === "production" && anafStatus?.productionConfirmedAt && (
            <div className="text-[11px] text-amber-600 dark:text-amber-400">
              Confirmat de {anafStatus.productionConfirmedBy || "admin"} la{" "}
              {formatIsoDate(anafStatus.productionConfirmedAt)}. Facturile de test rămân forțate pe
              TEST.
            </div>
          )}
        </div>
      </div>

      {/* Row 2: Per-CUI Access Verification */}
      <div
        className={cn(
          "p-4 rounded-2xl border space-y-3",
          darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200",
        )}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="text-[11px] font-black uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
            <Building2 className="w-3.5 h-3.5" />
            Verificare acces ANAF SPV pentru fiecare CUI ({activeEnv.toUpperCase()})
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void handleVerifyCui("39902033")}
              disabled={busyAction !== null}
              className={cn(
                "px-3 py-1.5 rounded-xl border text-[11px] font-bold cursor-pointer disabled:opacity-50",
                darkMode
                  ? "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
                  : "bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100",
              )}
            >
              Verifică Optinoe (39902033)
            </button>
            <button
              type="button"
              onClick={() => void handleVerifyCui("47605610")}
              disabled={busyAction !== null}
              className={cn(
                "px-3 py-1.5 rounded-xl border text-[11px] font-bold cursor-pointer disabled:opacity-50",
                darkMode
                  ? "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
                  : "bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100",
              )}
            >
              Verifică Opticenter (47605610)
            </button>
            <button
              type="button"
              onClick={() => void handleVerifyCui()}
              disabled={busyAction !== null}
              className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-black uppercase tracking-wider cursor-pointer disabled:opacity-50"
            >
              {busyAction === "verify-cui-all" ? "Se verifică..." : "Verifică ambele CUI"}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {[
            {
              key: "optinoe",
              name: "OPTINOE OFTALMO NEGREANU",
              cui: "39902033",
              series: "OFT",
            },
            {
              key: "opticenter",
              name: "OPTICENTER STYLE",
              cui: "47605610",
              series: "OPT",
            },
          ].map((comp) => {
            const found = cuiResults.find((r) => r.cuiNormalized === comp.cui);
            return (
              <div
                key={comp.cui}
                className={cn(
                  "p-3.5 rounded-xl border flex flex-col gap-1.5",
                  darkMode ? "bg-slate-950/60 border-slate-800" : "bg-slate-50 border-slate-200",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-black">
                    {comp.name}{" "}
                    <span className="font-mono text-[11px] text-slate-400">
                      (CUI {comp.cui} · {comp.series})
                    </span>
                  </div>
                  <span
                    className={cn(
                      "px-2 py-0.5 rounded-md text-[10px] font-black uppercase border",
                      !found
                        ? "bg-slate-500/10 text-slate-500 border-slate-500/20"
                        : found.accessible
                          ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                          : "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30",
                    )}
                  >
                    {!found
                      ? "Neverificat"
                      : found.accessible
                        ? "Acces OK"
                        : found.status === "unconfigured"
                          ? "Neconfigurat"
                          : "Fără acces"}
                  </span>
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  {found
                    ? found.message
                    : "Apăsați butonul de verificare pentru a testa accesul SPV prin listaMesajeFactura."}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Row 3: Test Invoice Upload (TEST ONLY) + Status Check & Archive Download */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Transmitere factură de test (strictly ANAF TEST) */}
        <div
          className={cn(
            "p-4 rounded-2xl border space-y-3",
            darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200",
          )}
        >
          <div className="text-[11px] font-black uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
            <Send className="w-3.5 h-3.5 text-blue-500" />
            Transmitere factură de test (exclusiv ANAF TEST)
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Scenariul rapid emite o factură de test{" "}
            <span className="font-bold">B2C fără identificator fiscal comunicat (0000000000000 — 13 zerouri)</span>{" "}
            marcată <span className="font-bold">TEST – FĂRĂ VALOARE FISCALĂ</span> către{" "}
            <span className="font-mono">api.anaf.ro/test/FCTEL/rest/upload</span>. Puteți transmite
            și o simulare salvată, validată anterior în validatorul oficial ANAF RO_CIUS.
          </p>

          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setUploadMode("quick_fictive")}
              className={cn(
                "flex-1 py-2 px-3 rounded-xl border text-[11px] font-bold cursor-pointer",
                uploadMode === "quick_fictive"
                  ? "border-blue-500 bg-blue-500/10 text-blue-600 dark:text-blue-300"
                  : darkMode
                    ? "border-slate-700 text-slate-400"
                    : "border-slate-200 text-slate-600",
              )}
            >
              Test rapid B2C (0000000000000)
            </button>
            <button
              type="button"
              onClick={() => setUploadMode("saved_simulation")}
              className={cn(
                "flex-1 py-2 px-3 rounded-xl border text-[11px] font-bold cursor-pointer",
                uploadMode === "saved_simulation"
                  ? "border-blue-500 bg-blue-500/10 text-blue-600 dark:text-blue-300"
                  : darkMode
                    ? "border-slate-700 text-slate-400"
                    : "border-slate-200 text-slate-600",
              )}
            >
              Simulare salvată ({testSimulations.length})
            </button>
          </div>

          {uploadMode === "quick_fictive" ? (
            <select
              value={quickCompanyKey}
              onChange={(e) =>
                setQuickCompanyKey(e.target.value === "opticenter" ? "opticenter" : "optinoe")
              }
              className={cn(
                "w-full px-3 py-2.5 rounded-xl border text-xs font-semibold",
                darkMode
                  ? "bg-slate-950 border-slate-700 text-slate-100"
                  : "bg-slate-50 border-slate-200 text-slate-800",
              )}
            >
              <option value="optinoe">
                Optinoe Oftalmo Negreanu — CUI 39902033 (B2C 13 zerouri · TEST-OFT)
              </option>
              <option value="opticenter">
                Opticenter Style — CUI 47605610 (B2C 13 zerouri · TEST-OPT)
              </option>
            </select>
          ) : (
            <select
              value={selectedSimulationId}
              onChange={(e) => setSelectedSimulationId(e.target.value)}
              className={cn(
                "w-full px-3 py-2.5 rounded-xl border text-xs font-semibold",
                darkMode
                  ? "bg-slate-950 border-slate-700 text-slate-100"
                  : "bg-slate-50 border-slate-200 text-slate-800",
              )}
            >
              {testSimulations.length === 0 ? (
                <option value="">Nu există simulări salvate în test_invoices</option>
              ) : (
                testSimulations.map((sim) => (
                  <option key={sim.id} value={sim.id}>
                    {sim.simulationNumber} · CUI {sim.companyCuiNormalized} ({sim.issueDate}) ·{" "}
                    {sim.externallyValidatedRoCius
                      ? "[Validat extern ANAF RO_CIUS]"
                      : "[Doar verificări interne]"}
                  </option>
                ))
              )}
            </select>
          )}

          <button
            type="button"
            onClick={() => void handleUploadTestInvoice()}
            disabled={
              busyAction !== null ||
              (uploadMode === "saved_simulation" && !selectedSimulationId)
            }
            className="w-full py-2.5 px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-black text-xs uppercase tracking-wider flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
          >
            <Send className="w-3.5 h-3.5" />
            <span>
              {busyAction === "upload-test"
                ? "Se transmite în ANAF TEST..."
                : "Transmite factură de test (ANAF TEST)"}
            </span>
          </button>
        </div>

        {/* Verificare status (stareMesaj) + Descărcare răspuns ANAF (descarcare) + listaMesajeFactura */}
        <div
          className={cn(
            "p-4 rounded-2xl border space-y-3",
            darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200",
          )}
        >
          <div className="text-[11px] font-black uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
            <Search className="w-3.5 h-3.5 text-emerald-500" />
            Verificare status, Descărcare răspuns & Mesaje ANAF ({activeEnv.toUpperCase()})
          </div>

          <div className="flex gap-2">
            <input
              type="text"
              value={manualUploadIndex}
              onChange={(e) => setManualUploadIndex(e.target.value)}
              placeholder="Index încărcare (id_incarcare)"
              className={cn(
                "flex-1 px-3 py-2 rounded-xl border text-xs font-mono",
                darkMode
                  ? "bg-slate-950 border-slate-700 text-slate-100"
                  : "bg-slate-50 border-slate-200 text-slate-900",
              )}
            />
            <button
              type="button"
              onClick={() => void handleCheckStareMesaj()}
              disabled={busyAction !== null || !manualUploadIndex.trim()}
              className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-[11px] uppercase cursor-pointer disabled:opacity-50 shrink-0"
            >
              Verifică stareMesaj
            </button>
          </div>

          <div className="flex gap-2">
            <input
              type="text"
              value={manualDownloadId}
              onChange={(e) => setManualDownloadId(e.target.value)}
              placeholder="ID descărcare ANAF (id_descarcare)"
              className={cn(
                "flex-1 px-3 py-2 rounded-xl border text-xs font-mono",
                darkMode
                  ? "bg-slate-950 border-slate-700 text-slate-100"
                  : "bg-slate-50 border-slate-200 text-slate-900",
              )}
            />
            <button
              type="button"
              onClick={() => void handleDownloadArchive()}
              disabled={busyAction !== null || !manualDownloadId.trim()}
              className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-black text-[11px] uppercase flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Descarcă ZIP</span>
            </button>
          </div>

          <div className="pt-2 border-t border-slate-200/70 dark:border-slate-800 flex flex-wrap items-center gap-2">
            <select
              value={messagesCui}
              onChange={(e) =>
                setMessagesCui(e.target.value === "47605610" ? "47605610" : "39902033")
              }
              className={cn(
                "px-2.5 py-1.5 rounded-lg border text-xs font-semibold",
                darkMode
                  ? "bg-slate-950 border-slate-700 text-slate-100"
                  : "bg-slate-50 border-slate-200 text-slate-800",
              )}
            >
              <option value="39902033">CUI 39902033 (Optinoe)</option>
              <option value="47605610">CUI 47605610 (Opticenter)</option>
            </select>
            <input
              type="number"
              min={1}
              max={60}
              value={messagesDays}
              onChange={(e) => setMessagesDays(Math.min(60, Math.max(1, Number(e.target.value) || 1)))}
              className={cn(
                "w-16 px-2 py-1.5 rounded-lg border text-xs font-mono text-center",
                darkMode
                  ? "bg-slate-950 border-slate-700 text-slate-100"
                  : "bg-slate-50 border-slate-200 text-slate-900",
              )}
            />
            <span className="text-[11px] text-slate-400">zile</span>
            <button
              type="button"
              onClick={() => void handleFetchMessages()}
              disabled={busyAction !== null}
              className={cn(
                "ml-auto px-3 py-1.5 rounded-lg border text-[11px] font-black uppercase cursor-pointer disabled:opacity-50",
                darkMode
                  ? "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
                  : "bg-slate-100 border-slate-200 text-slate-700 hover:bg-slate-200",
              )}
            >
              {busyAction === "lista-mesaje" ? "Se încarcă..." : "Consultă listaMesajeFactura"}
            </button>
          </div>

          {messagesMeta && (
            <div className="text-[11px] text-slate-500 dark:text-slate-400">{messagesMeta}</div>
          )}
          {anafMessages.length > 0 && (
            <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1">
              {anafMessages.slice(0, 15).map((m) => (
                <div
                  key={`${m.id}-${m.id_solicitare}`}
                  className={cn(
                    "p-2 rounded-lg border text-[11px] flex items-center justify-between gap-2",
                    darkMode ? "bg-slate-950/60 border-slate-800" : "bg-slate-50 border-slate-200",
                  )}
                >
                  <div className="min-w-0">
                    <div className="font-mono font-bold truncate">
                      {m.tip} · id={m.id} · solicitare={m.id_solicitare}
                    </div>
                    <div className="text-[10px] text-slate-400 truncate">
                      {m.data_creare} — {m.detalii}
                    </div>
                  </div>
                  {m.id && (
                    <button
                      type="button"
                      onClick={() => void handleDownloadArchive(m.id, m.cif)}
                      className="px-2 py-1 rounded bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 text-[10px] font-bold shrink-0 cursor-pointer"
                    >
                      ZIP
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Row 4: Istoric operațiuni, Coadă transmitere & Erori */}
      <div
        className={cn(
          "p-4 rounded-2xl border space-y-3",
          darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200",
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setHistoryTab("submissions")}
              className={cn(
                "px-3 py-1.5 rounded-xl text-[11px] font-black uppercase tracking-wider flex items-center gap-1.5 cursor-pointer",
                historyTab === "submissions"
                  ? "bg-blue-600 text-white"
                  : darkMode
                    ? "bg-slate-800 text-slate-300"
                    : "bg-slate-100 text-slate-600",
              )}
            >
              <ListChecks className="w-3.5 h-3.5" />
              Transmiteri ANAF ({submissions.length})
            </button>
            <button
              type="button"
              onClick={() => setHistoryTab("queue")}
              className={cn(
                "px-3 py-1.5 rounded-xl text-[11px] font-black uppercase tracking-wider flex items-center gap-1.5 cursor-pointer",
                historyTab === "queue"
                  ? "bg-blue-600 text-white"
                  : darkMode
                    ? "bg-slate-800 text-slate-300"
                    : "bg-slate-100 text-slate-600",
              )}
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Coadă transmitere ({queueItems.length})
            </button>
            <button
              type="button"
              onClick={() => setHistoryTab("audit")}
              className={cn(
                "px-3 py-1.5 rounded-xl text-[11px] font-black uppercase tracking-wider flex items-center gap-1.5 cursor-pointer",
                historyTab === "audit"
                  ? "bg-blue-600 text-white"
                  : darkMode
                    ? "bg-slate-800 text-slate-300"
                    : "bg-slate-100 text-slate-600",
              )}
            >
              <History className="w-3.5 h-3.5" />
              Istoric operațiuni & erori ({auditLogs.length})
            </button>
          </div>

          <button
            type="button"
            onClick={() => void loadOperations()}
            disabled={isLoadingOps}
            className={cn(
              "px-3 py-1.5 rounded-xl border text-[11px] font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50",
              darkMode
                ? "bg-slate-800 border-slate-700 text-slate-200"
                : "bg-slate-50 border-slate-200 text-slate-700",
            )}
          >
            <RefreshCw className={cn("w-3.5 h-3.5", isLoadingOps && "animate-spin")} />
            Reîmprospătează
          </button>
        </div>

        {/* Submissions Tab */}
        {historyTab === "submissions" && (
          <div className="overflow-x-auto">
            {submissions.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-400">
                Nu există încă transmiteri ANAF înregistrate.
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-[10px] uppercase text-slate-400">
                    <th className="py-2 pr-3">Document / CUI</th>
                    <th className="py-2 pr-3">Mediu</th>
                    <th className="py-2 pr-3">Status ANAF</th>
                    <th className="py-2 pr-3">Index / Descărcare</th>
                    <th className="py-2 text-right">Acțiuni</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/60 dark:divide-slate-800/80">
                  {submissions.map((sub) => {
                    const badge = getSubmissionStatusBadge(sub.status);
                    return (
                      <tr key={sub.id}>
                        <td className="py-2.5 pr-3">
                          <div className="font-mono font-bold">{sub.formattedNumber}</div>
                          <div className="text-[10px] text-slate-400">
                            CUI {sub.companyCuiNormalized} ·{" "}
                            {sub.isTestInvoice ? "TEST" : "REAL"}
                          </div>
                          {sub.errorMessage && (
                            <div className="text-[10px] text-rose-500 mt-0.5 max-w-xs truncate">
                              {sub.errorMessage}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 pr-3 font-mono uppercase text-[11px]">
                          {sub.environment}
                        </td>
                        <td className="py-2.5 pr-3">
                          <span
                            className={cn(
                              "inline-block px-2 py-0.5 rounded-md border text-[10px] font-black",
                              badge.cls,
                            )}
                          >
                            {badge.label}
                          </span>
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-[11px]">
                          <div>Idx: {sub.uploadIndex || "—"}</div>
                          <div className="text-slate-400">Zip: {sub.downloadId || "—"}</div>
                        </td>
                        <td className="py-2.5 text-right space-x-1.5 whitespace-nowrap">
                          {sub.uploadIndex && (
                            <button
                              type="button"
                              onClick={() => void handleCheckStareMesaj(sub.uploadIndex!, sub.id)}
                              disabled={busyAction !== null}
                              className="px-2.5 py-1 rounded-lg bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] font-black uppercase cursor-pointer disabled:opacity-50"
                            >
                              stareMesaj
                            </button>
                          )}
                          {sub.downloadId && (
                            <button
                              type="button"
                              onClick={() =>
                                void handleDownloadArchive(
                                  sub.downloadId!,
                                  sub.companyCuiNormalized,
                                )
                              }
                              disabled={busyAction !== null}
                              className="px-2.5 py-1 rounded-lg bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[10px] font-black uppercase cursor-pointer disabled:opacity-50"
                            >
                              ZIP
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}

        {/* Queue Tab */}
        {historyTab === "queue" && (
          <div className="space-y-2">
            {queueItems.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-400">
                Coada persistentă de transmitere este goală.
              </div>
            ) : (
              queueItems.map((item) => {
                const badge = getSubmissionStatusBadge(item.status);
                const canReconcileOrRetry =
                  item.isTestInvoice &&
                  item.environment === "test" &&
                  (item.status === "uncertain_after_upload" ||
                    item.status === "failed" ||
                    item.reconciliationRequired);
                return (
                  <div
                    key={item.id}
                    className={cn(
                      "p-3 rounded-xl border flex flex-col md:flex-row md:items-center justify-between gap-2 text-xs",
                      darkMode ? "bg-slate-950/60 border-slate-800" : "bg-slate-50 border-slate-200",
                    )}
                  >
                    <div className="space-y-1 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-bold">{item.formattedNumber}</span>
                        <span
                          className={cn(
                            "px-2 py-0.5 rounded-md border text-[10px] font-black",
                            badge.cls,
                          )}
                        >
                          {badge.label}
                        </span>
                        <span className="text-[10px] text-slate-400">
                          Încercări: {item.attemptCount}/{item.maxAttempts}
                        </span>
                      </div>
                      {(item.status === "uncertain_after_upload" || item.reconciliationRequired) && (
                        <div className="text-[11px] text-amber-600 dark:text-amber-400 font-semibold">
                          Retransmiterea automată este BLOCATĂ până la reconciliere concludentă.
                          Absența unui mesaj din lista ANAF nu dovedește că factura nu a fost încărcată.
                        </div>
                      )}
                      {item.lastReconciliationNote && (
                        <div className="text-[11px] text-blue-500">
                          {item.lastReconciliationNote}
                        </div>
                      )}
                      {item.lastErrorMessage && (
                        <div className="text-[11px] text-rose-500 flex items-center gap-1">
                          <FileWarning className="w-3.5 h-3.5 shrink-0" />
                          <span>{item.lastErrorMessage}</span>
                        </div>
                      )}
                      {manualUnlockQueueId === item.id && (
                        <div className="mt-2 p-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 space-y-2">
                          <div className="text-[10px] font-bold text-amber-700 dark:text-amber-300">
                            Confirmare manuală SPV (exclusiv pentru facturi TEST): introduceți nota
                            verificării în portalul ANAF (minim 10 caractere).
                          </div>
                          <div className="flex gap-1.5">
                            <input
                              type="text"
                              value={manualUnlockNote}
                              onChange={(e) => setManualUnlockNote(e.target.value)}
                              placeholder="ex: Verificat manual în SPV TEST, documentul nu există"
                              className={cn(
                                "flex-1 px-2.5 py-1.5 rounded-lg border text-[11px]",
                                darkMode
                                  ? "bg-slate-950 border-slate-700 text-slate-100"
                                  : "bg-white border-slate-300 text-slate-900",
                              )}
                            />
                            <button
                              type="button"
                              disabled={busyAction !== null || manualUnlockNote.trim().length < 10}
                              onClick={() =>
                                void handleQueueAction(item.id, "reconcile_and_retry", {
                                  confirmManualSpvVerification: true,
                                  manualVerificationNote: manualUnlockNote.trim(),
                                })
                              }
                              className="px-2.5 py-1.5 rounded-lg bg-amber-600 text-white text-[10px] font-black uppercase cursor-pointer disabled:opacity-40"
                            >
                              Retransmite TEST
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setManualUnlockQueueId(null);
                                setManualUnlockNote("");
                              }}
                              className="px-2 py-1.5 rounded-lg border border-slate-400/40 text-[10px] font-bold cursor-pointer"
                            >
                              Anulează
                            </button>
                          </div>
                        </div>
                      )}
                    </div>

                    {canReconcileOrRetry && (
                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleQueueAction(item.id, "reconcile_only")}
                          disabled={busyAction !== null}
                          className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-black uppercase cursor-pointer disabled:opacity-50"
                        >
                          Reconciliază ANAF
                        </button>
                        {item.attemptCount < item.maxAttempts &&
                          (item.status === "uncertain_after_upload" || item.reconciliationRequired ? (
                            <button
                              type="button"
                              onClick={() => setManualUnlockQueueId(item.id)}
                              disabled={busyAction !== null}
                              className="px-2.5 py-1.5 rounded-lg border border-amber-500/40 text-amber-700 dark:text-amber-300 text-[10px] font-black uppercase cursor-pointer disabled:opacity-50"
                            >
                              Verificare manuală SPV
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void handleQueueAction(item.id, "reconcile_and_retry")}
                              disabled={busyAction !== null}
                              className="px-2.5 py-1.5 rounded-lg bg-blue-600 text-white text-[10px] font-black uppercase cursor-pointer disabled:opacity-50"
                            >
                              Verifică &amp; Reîncearcă
                            </button>
                          ))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* Audit & Errors Tab */}
        {historyTab === "audit" && (
          <div className="max-h-72 overflow-y-auto space-y-1.5 pr-1">
            {auditLogs.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-400">
                Nu există încă înregistrări ANAF în jurnalul de audit.
              </div>
            ) : (
              auditLogs.map((log) => (
                <div
                  key={log.id}
                  className={cn(
                    "p-2.5 rounded-xl border text-[11px] flex flex-col sm:flex-row sm:items-center justify-between gap-1.5",
                    darkMode ? "bg-slate-950/60 border-slate-800" : "bg-slate-50 border-slate-200",
                  )}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={cn(
                          "px-1.5 py-0.5 rounded text-[9px] font-black uppercase",
                          log.outcome === "success"
                            ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                            : log.outcome === "blocked"
                              ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                              : "bg-rose-500/15 text-rose-700 dark:text-rose-300",
                        )}
                      >
                        {log.outcome}
                      </span>
                      <span className="font-mono font-bold">{log.action}</span>
                      {log.companyCuiNormalized && (
                        <span className="text-slate-400 font-mono">
                          CUI {log.companyCuiNormalized}
                        </span>
                      )}
                    </div>
                    <div className="text-[10px] text-slate-400 truncate mt-0.5">
                      {log.actorEmail} · {formatIsoDate(log.createdAt)}
                      {log.details
                        ? ` · ${Object.entries(log.details)
                            .filter(([, v]) => v !== null && v !== undefined)
                            .map(([k, v]) => `${k}=${String(v)}`)
                            .join(", ")}`
                        : ""}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
};
