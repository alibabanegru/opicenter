import React, { useState, useEffect, useRef, useCallback } from "react";
import {
  Shield,
  Lock,
  Database,
  RefreshCw,
  CheckCircle2,
  XCircle,
  Clock,
  Server,
  Landmark,
  FileCheck2,
  PenLine,
  Eye,
  Trash2,
  KeyRound,
  ExternalLink,
  AlertTriangle,
  Link2,
} from "lucide-react";
import { auth } from "../firebase";
import { cn, type UserProfile } from "../appConstants";
import { InvoiceCompaniesConfigPanel } from "./InvoiceCompaniesConfigPanel";
import { InvoiceSimulationPanel } from "./InvoiceSimulationPanel";
import { InvoiceMonitoringPanel } from "./InvoiceMonitoringPanel";
import {
  AnafOperationsControlPanel,
  type ExtendedAnafStatus,
} from "./AnafOperationsControlPanel";

interface InvoiceHealthResponse {
  success: boolean;
  ok?: boolean;
  status?: "ok" | "unconfigured" | "project_mismatch" | "error";
  connected?: boolean;
  appName?: string;
  projectId?: string | null;
  expectedProjectId?: string;
  projectMatched?: boolean;
  firestoreReachable?: boolean;
  latencyMs?: number;
  errorCode?: string;
  error?: string;
  timestamp?: string;
}

interface FirestoreStepTestResult {
  ok: boolean;
  attempted: boolean;
  durationMs: number;
  contentVerified?: boolean;
  confirmedDeleted?: boolean;
  errorCode?: string;
  error?: string;
}

interface InvoiceWriteTestResponse {
  success: boolean;
  ok?: boolean;
  status?: "ok" | "unconfigured" | "project_mismatch" | "error";
  projectId?: string | null;
  expectedProjectId?: string;
  projectMatched?: boolean;
  collection?: string;
  documentId?: string | null;
  operations?: {
    write: FirestoreStepTestResult;
    read: FirestoreStepTestResult;
    delete: FirestoreStepTestResult;
  };
  totalDurationMs?: number;
  errorCode?: string;
  error?: string;
  timestamp?: string;
}

type AnafOAuthStatusResponse = ExtendedAnafStatus;

export interface AnafIntegrationPanelProps {
  darkMode: boolean;
  profile: UserProfile | null;
  onClose?: () => void;
}

export const AnafIntegrationPanel: React.FC<AnafIntegrationPanelProps> = ({
  darkMode,
  profile,
  onClose,
}) => {
  const isAdmin = profile?.role === "admin";

  const [isTesting, setIsTesting] = useState(false);
  const [healthResult, setHealthResult] = useState<InvoiceHealthResponse | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);

  const [isWriteTesting, setIsWriteTesting] = useState(false);
  const [writeTestResult, setWriteTestResult] = useState<InvoiceWriteTestResponse | null>(null);
  const [lastWriteCheckedAt, setLastWriteCheckedAt] = useState<string | null>(null);

  const [isLoadingAnafStatus, setIsLoadingAnafStatus] = useState(false);
  const [connectingCompanyKey, setConnectingCompanyKey] = useState<
    "optinoe" | "opticenter" | null
  >(null);
  const isConnectingAnaf = connectingCompanyKey !== null;
  const [anafStatus, setAnafStatus] = useState<AnafOAuthStatusResponse | null>(null);
  const [anafActionMessage, setAnafActionMessage] = useState<string | null>(null);
  const [anafActionError, setAnafActionError] = useState<string | null>(null);
  const anafPopupRef = useRef<Window | null>(null);
  const anafPollTimerRef = useRef<number | null>(null);

  const stopAnafPopupPolling = useCallback(() => {
    if (anafPollTimerRef.current !== null) {
      window.clearInterval(anafPollTimerRef.current);
      anafPollTimerRef.current = null;
    }
  }, []);

  const fetchAnafStatus = useCallback(async () => {
    if (!isAdmin) return;
    setIsLoadingAnafStatus(true);
    try {
      const currentUser = auth.currentUser;
      if (!currentUser) {
        setAnafStatus({
          success: false,
          configured: false,
          connected: false,
          status: "error",
          statusLabel: "Sesiune inactivă",
          redirectUri: "https://opicenter.vercel.app/api/anaf/callback",
          error: "Nu există o sesiune Firebase activă. Reautentificați-vă ca administrator.",
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const idToken = await currentUser.getIdToken();
      if (!idToken) {
        setAnafStatus({
          success: false,
          configured: false,
          connected: false,
          status: "error",
          statusLabel: "Eroare autentificare",
          redirectUri: "https://opicenter.vercel.app/api/anaf/callback",
          error: "Nu s-a putut obține token-ul de autentificare pentru verificarea ANAF.",
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const response = await fetch("/api/anaf/status", {
        method: "GET",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "X-Clinic-App": "1",
          Authorization: `Bearer ${idToken}`,
        },
      });

      const payload = (await response.json().catch(() => null)) as AnafOAuthStatusResponse | null;
      if (!payload) {
        setAnafStatus({
          success: false,
          configured: false,
          connected: false,
          status: "error",
          statusLabel: "Răspuns invalid",
          redirectUri: "https://opicenter.vercel.app/api/anaf/callback",
          error: `Răspuns invalid de la server (HTTP ${response.status}).`,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (!response.ok && payload.status !== "unconfigured") {
        setAnafStatus({
          ...payload,
          success: false,
          connected: false,
          status: payload.status || "error",
          error:
            payload.error ||
            (response.status === 401
              ? "Autentificare Firebase necesară sau sesiune expirată."
              : response.status === 403
                ? "Acces interzis: drepturi de administrator necesare."
                : `Verificarea stării ANAF a eșuat (HTTP ${response.status}).`),
        });
        return;
      }

      setAnafStatus(payload);
    } catch {
      setAnafStatus({
        success: false,
        configured: false,
        connected: false,
        status: "error",
        statusLabel: "Eroare rețea",
        redirectUri: "https://opicenter.vercel.app/api/anaf/callback",
        error: "Eroare de rețea la verificarea stării OAuth ANAF.",
        timestamp: new Date().toISOString(),
      });
    } finally {
      setIsLoadingAnafStatus(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (!isAdmin) return;
    void fetchAnafStatus();
  }, [isAdmin, fetchAnafStatus]);

  useEffect(() => {
    if (!isAdmin) return;
    const handleOAuthMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (!anafPopupRef.current || event.source !== anafPopupRef.current) return;

      const msgType = event.data?.type;
      if (msgType === "ANAF_OAUTH_SUCCESS") {
        stopAnafPopupPolling();
        anafPopupRef.current = null;
        setConnectingCompanyKey(null);
        setAnafActionError(null);
        setAnafActionMessage(
          "Autorizarea OAuth 2.0 cu ANAF a fost finalizată cu succes.",
        );
        void fetchAnafStatus();
      } else if (msgType === "ANAF_OAUTH_ERROR") {
        stopAnafPopupPolling();
        anafPopupRef.current = null;
        setConnectingCompanyKey(null);
        setAnafActionMessage(null);
        setAnafActionError(
          typeof event.data?.error === "string" && event.data.error.trim()
            ? event.data.error
            : "Autorizarea OAuth cu ANAF a eșuat.",
        );
        void fetchAnafStatus();
      }
    };

    window.addEventListener("message", handleOAuthMessage);
    return () => {
      window.removeEventListener("message", handleOAuthMessage);
      stopAnafPopupPolling();
    };
  }, [isAdmin, fetchAnafStatus, stopAnafPopupPolling]);

  // Strict UI guard: accessible exclusively to administrators (also enforced on backend)
  if (!isAdmin) {
    return null;
  }

  const formatCheckedTimestamp = (isoString: string | null) => {
    if (!isoString) return "Neverificat încă";
    const parsed = new Date(isoString);
    if (isNaN(parsed.getTime())) return isoString;
    return parsed.toLocaleString("ro-RO", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  };

  const handleTestConnection = async () => {
    setIsTesting(true);
    try {
      const currentUser = auth.currentUser;
      if (!currentUser) {
        const nowIso = new Date().toISOString();
        setLastCheckedAt(nowIso);
        setHealthResult({
          success: false,
          ok: false,
          status: "error",
          connected: false,
          projectId: null,
          expectedProjectId: "optical-facturare",
          projectMatched: false,
          firestoreReachable: false,
          error:
            "Nu există o sesiune Firebase activă. Reautentificați-vă cu contul de administrator.",
          timestamp: nowIso,
        });
        return;
      }

      const idToken = await currentUser.getIdToken();
      if (!idToken) {
        const nowIso = new Date().toISOString();
        setLastCheckedAt(nowIso);
        setHealthResult({
          success: false,
          ok: false,
          status: "error",
          connected: false,
          projectId: null,
          expectedProjectId: "optical-facturare",
          projectMatched: false,
          firestoreReachable: false,
          error: "Nu s-a putut obține sesiunea de autentificare pentru verificarea pe server.",
          timestamp: nowIso,
        });
        return;
      }

      const response = await fetch("/api/invoice/health", {
        method: "GET",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "X-Clinic-App": "1",
          Authorization: `Bearer ${idToken}`,
        },
      });

      const payload = (await response.json().catch(() => null)) as InvoiceHealthResponse | null;
      const checkedAt = payload?.timestamp || new Date().toISOString();
      setLastCheckedAt(checkedAt);

      if (!payload) {
        setHealthResult({
          success: false,
          ok: false,
          status: "error",
          connected: false,
          projectId: null,
          expectedProjectId: "optical-facturare",
          projectMatched: false,
          firestoreReachable: false,
          error: `Răspuns invalid de la server (HTTP ${response.status}).`,
          timestamp: checkedAt,
        });
        return;
      }

      const isHealthy =
        response.ok &&
        payload.success === true &&
        payload.connected === true &&
        payload.projectMatched === true &&
        payload.firestoreReachable === true &&
        payload.projectId === "optical-facturare";

      setHealthResult({
        success: isHealthy,
        ok: isHealthy,
        status: isHealthy ? "ok" : payload.status || "error",
        connected: Boolean(payload.connected),
        appName: payload.appName || "invoiceApp",
        projectId: payload.projectId ?? null,
        expectedProjectId: payload.expectedProjectId || "optical-facturare",
        projectMatched: Boolean(payload.projectMatched),
        firestoreReachable: Boolean(payload.firestoreReachable),
        latencyMs: typeof payload.latencyMs === "number" ? payload.latencyMs : undefined,
        errorCode: payload.errorCode,
        error: isHealthy
          ? undefined
          : payload.error ||
            (response.status === 401
              ? "Autentificare Firebase necesară sau sesiune expirată."
              : response.status === 403
                ? "Acces interzis: drepturi de administrator necesare."
                : `Verificarea conexiunii a eșuat (HTTP ${response.status}).`),
        timestamp: checkedAt,
      });
    } catch {
      const nowIso = new Date().toISOString();
      setLastCheckedAt(nowIso);
      setHealthResult({
        success: false,
        ok: false,
        status: "error",
        connected: false,
        projectId: null,
        expectedProjectId: "optical-facturare",
        projectMatched: false,
        firestoreReachable: false,
        error: "Eroare de rețea la comunicarea cu serverul backend.",
        timestamp: nowIso,
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleTestFirestoreWrite = async () => {
    setIsWriteTesting(true);
    const emptyOps = {
      write: { ok: false, attempted: false, durationMs: 0 },
      read: { ok: false, attempted: false, durationMs: 0, contentVerified: false },
      delete: { ok: false, attempted: false, durationMs: 0, confirmedDeleted: false },
    };

    try {
      const currentUser = auth.currentUser;
      if (!currentUser) {
        const nowIso = new Date().toISOString();
        setLastWriteCheckedAt(nowIso);
        setWriteTestResult({
          success: false,
          ok: false,
          status: "error",
          projectId: null,
          expectedProjectId: "optical-facturare",
          projectMatched: false,
          collection: "system_health_checks",
          documentId: null,
          operations: emptyOps,
          error:
            "Nu există o sesiune Firebase activă. Reautentificați-vă cu contul de administrator.",
          timestamp: nowIso,
        });
        return;
      }

      const idToken = await currentUser.getIdToken();
      if (!idToken) {
        const nowIso = new Date().toISOString();
        setLastWriteCheckedAt(nowIso);
        setWriteTestResult({
          success: false,
          ok: false,
          status: "error",
          projectId: null,
          expectedProjectId: "optical-facturare",
          projectMatched: false,
          collection: "system_health_checks",
          documentId: null,
          operations: emptyOps,
          error: "Nu s-a putut obține sesiunea de autentificare pentru verificarea pe server.",
          timestamp: nowIso,
        });
        return;
      }

      const response = await fetch("/api/invoice/write-test", {
        method: "POST",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Clinic-App": "1",
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({}),
      });

      const payload = (await response.json().catch(() => null)) as InvoiceWriteTestResponse | null;
      const checkedAt = payload?.timestamp || new Date().toISOString();
      setLastWriteCheckedAt(checkedAt);

      if (!payload) {
        setWriteTestResult({
          success: false,
          ok: false,
          status: "error",
          projectId: null,
          expectedProjectId: "optical-facturare",
          projectMatched: false,
          collection: "system_health_checks",
          documentId: null,
          operations: emptyOps,
          error: `Răspuns invalid de la server (HTTP ${response.status}).`,
          timestamp: checkedAt,
        });
        return;
      }

      const ops = payload.operations || emptyOps;
      const allPassed = Boolean(
        response.ok &&
          payload.success === true &&
          payload.projectMatched === true &&
          payload.projectId === "optical-facturare" &&
          ops.write?.ok &&
          ops.read?.ok &&
          ops.delete?.ok,
      );

      setWriteTestResult({
        success: allPassed,
        ok: allPassed,
        status: allPassed ? "ok" : payload.status || "error",
        projectId: payload.projectId ?? null,
        expectedProjectId: payload.expectedProjectId || "optical-facturare",
        projectMatched: Boolean(payload.projectMatched),
        collection: payload.collection || "system_health_checks",
        documentId: payload.documentId ?? null,
        operations: ops,
        totalDurationMs:
          typeof payload.totalDurationMs === "number" ? payload.totalDurationMs : undefined,
        errorCode: payload.errorCode,
        error: allPassed
          ? undefined
          : payload.error ||
            (response.status === 401
              ? "Autentificare Firebase necesară sau sesiune expirată."
              : response.status === 403
                ? "Acces interzis: drepturi de administrator necesare."
                : `Testul de scriere în Firestore a eșuat (HTTP ${response.status}).`),
        timestamp: checkedAt,
      });
    } catch {
      const nowIso = new Date().toISOString();
      setLastWriteCheckedAt(nowIso);
      setWriteTestResult({
        success: false,
        ok: false,
        status: "error",
        projectId: null,
        expectedProjectId: "optical-facturare",
        projectMatched: false,
        collection: "system_health_checks",
        documentId: null,
        operations: emptyOps,
        error: "Eroare de rețea la comunicarea cu serverul backend.",
        timestamp: nowIso,
      });
    } finally {
      setIsWriteTesting(false);
    }
  };

  const isSuccess = Boolean(
    healthResult &&
      healthResult.success &&
      healthResult.connected &&
      healthResult.projectMatched &&
      healthResult.firestoreReachable,
  );
  const isError = Boolean(healthResult && !isSuccess);

  const isWriteSuccess = Boolean(
    writeTestResult &&
      writeTestResult.success &&
      writeTestResult.operations?.write?.ok &&
      writeTestResult.operations?.read?.ok &&
      writeTestResult.operations?.delete?.ok,
  );
  const isWriteError = Boolean(writeTestResult && !isWriteSuccess);

  const renderOperationCard = (
    title: string,
    subtitle: string,
    icon: React.ReactNode,
    step: FirestoreStepTestResult | undefined,
    extraDetail?: string,
  ) => {
    const stepOk = Boolean(step?.attempted && step?.ok);
    const stepFailed = Boolean(step?.attempted && !step?.ok);
    const stepSkipped = Boolean(writeTestResult && !step?.attempted);

    return (
      <div
        className={cn(
          "p-4 rounded-2xl border space-y-2 transition-all",
          stepOk
            ? "bg-emerald-50/70 border-emerald-200 dark:bg-emerald-950/25 dark:border-emerald-800/60"
            : stepFailed
              ? "bg-rose-50/70 border-rose-200 dark:bg-rose-950/25 dark:border-rose-800/60"
              : darkMode
                ? "bg-slate-900 border-slate-800"
                : "bg-white border-slate-200",
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={cn(
                "p-1.5 rounded-xl border shrink-0",
                stepOk
                  ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                  : stepFailed
                    ? "bg-rose-500/15 border-rose-500/30 text-rose-600 dark:text-rose-400"
                    : darkMode
                      ? "bg-slate-800 border-slate-700 text-slate-400"
                      : "bg-slate-100 border-slate-200 text-slate-500",
              )}
            >
              {icon}
            </span>
            <div className="min-w-0">
              <div
                className={cn(
                  "text-xs font-black uppercase tracking-wider truncate",
                  darkMode ? "text-slate-100" : "text-slate-900",
                )}
              >
                {title}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {subtitle}
              </div>
            </div>
          </div>

          <span
            className={cn(
              "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider shrink-0",
              stepOk
                ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300"
                : stepFailed
                  ? "bg-rose-500/20 text-rose-700 dark:text-rose-300"
                  : "bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400",
            )}
          >
            <span
              className={cn(
                "w-1.5 h-1.5 rounded-full",
                stepOk ? "bg-emerald-500" : stepFailed ? "bg-rose-500" : "bg-slate-400",
              )}
            />
            {stepOk ? "Reușit" : stepFailed ? "Eșuat" : stepSkipped ? "Neexecutat" : "În așteptare"}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span
            className={cn(
              "font-medium",
              stepOk
                ? "text-emerald-700 dark:text-emerald-300"
                : stepFailed
                  ? "text-rose-700 dark:text-rose-300"
                  : "text-slate-500 dark:text-slate-400",
            )}
          >
            {stepOk
              ? extraDetail || "Operațiune confirmată"
              : stepFailed
                ? step?.error || "Operațiunea a eșuat."
                : stepSkipped
                  ? "Oprit din cauza unui pas anterior."
                  : "Apăsați „Testează scrierea în Firestore”."}
          </span>
          {step?.attempted && typeof step.durationMs === "number" && (
            <span className="font-mono text-[10px] text-slate-400 shrink-0">
              {step.durationMs} ms
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Header card */}
      <div className="p-6 rounded-3xl bg-blue-500/10 dark:bg-blue-950/20 border border-blue-500/20 flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div className="space-y-1">
          <h4 className="text-base font-black text-blue-600 dark:text-blue-400 uppercase tracking-widest flex items-center gap-2">
            <Landmark className="w-5 h-5" />
            Integrare ANAF / e-Factura
          </h4>
          <p className="text-xs text-slate-600 dark:text-slate-300 font-medium">
            Verificare securizată a infrastructurii dedicate modulului de facturare (proiectul
            separat Firebase <span className="font-mono font-bold">optical-facturare</span>).
          </p>
        </div>
        <div className="flex items-center gap-2 bg-white/80 dark:bg-slate-900/80 px-3.5 py-2 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs shrink-0">
          <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">
            Acces:
          </span>
          <span className="text-xs font-black text-blue-600 dark:text-blue-400 flex items-center gap-1">
            <Lock className="w-3.5 h-3.5" />
            Exclusiv Administrator
          </span>
        </div>
      </div>

      {/* Main Panel: Conexiune Firebase Facturare */}
      <div
        className={cn(
          "p-6 rounded-3xl border space-y-6 transition-all",
          darkMode
            ? "bg-slate-900/70 border-slate-800"
            : "bg-slate-50/70 border-slate-200",
        )}
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2.5">
              <div
                className={cn(
                  "p-2.5 rounded-2xl border",
                  isSuccess
                    ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                    : isError
                      ? "bg-rose-500/15 border-rose-500/30 text-rose-600 dark:text-rose-400"
                      : darkMode
                        ? "bg-slate-800 border-slate-700 text-blue-400"
                        : "bg-white border-slate-200 text-blue-600",
                )}
              >
                <Database className="w-5 h-5" />
              </div>
              <div>
                <h5
                  className={cn(
                    "font-black text-sm uppercase tracking-wide",
                    darkMode ? "text-slate-100" : "text-slate-900",
                  )}
                >
                  Conexiune Firebase Facturare
                </h5>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Verifică accesul real la Firestore din proiectul{" "}
                  <span className="font-mono font-semibold">optical-facturare</span> (citire și
                  test temporar de scriere / citire / ștergere).
                </p>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={handleTestConnection}
              disabled={isTesting || isWriteTesting}
              className={cn(
                "px-4 py-3 rounded-2xl font-black text-xs uppercase tracking-wider text-white transition-all shadow-lg flex items-center justify-center gap-2 cursor-pointer shrink-0 disabled:opacity-60 disabled:cursor-not-allowed",
                isSuccess
                  ? "bg-emerald-600 hover:bg-emerald-700 shadow-emerald-600/20"
                  : "bg-blue-600 hover:bg-blue-700 shadow-blue-600/20",
              )}
            >
              <RefreshCw className={cn("w-4 h-4", isTesting && "animate-spin")} />
              <span>{isTesting ? "Se testează..." : "Testează conexiunea"}</span>
            </button>

            <button
              type="button"
              onClick={handleTestFirestoreWrite}
              disabled={isWriteTesting || isTesting}
              className={cn(
                "px-4 py-3 rounded-2xl font-black text-xs uppercase tracking-wider text-white transition-all shadow-lg flex items-center justify-center gap-2 cursor-pointer shrink-0 disabled:opacity-60 disabled:cursor-not-allowed",
                isWriteSuccess
                  ? "bg-emerald-600 hover:bg-emerald-700 shadow-emerald-600/20"
                  : isWriteError
                    ? "bg-rose-600 hover:bg-rose-700 shadow-rose-600/20"
                    : "bg-indigo-600 hover:bg-indigo-700 shadow-indigo-600/20",
              )}
            >
              <FileCheck2 className={cn("w-4 h-4", isWriteTesting && "animate-pulse")} />
              <span>
                {isWriteTesting ? "Se testează scrierea..." : "Testează scrierea în Firestore"}
              </span>
            </button>
          </div>
        </div>

        {/* Status Banner */}
        <div
          className={cn(
            "p-4 rounded-2xl border flex items-start gap-3 transition-all",
            isSuccess
              ? "bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/35 dark:border-emerald-800/70 dark:text-emerald-200"
              : isError
                ? "bg-rose-50 border-rose-200 text-rose-900 dark:bg-rose-950/35 dark:border-rose-800/70 dark:text-rose-200"
                : darkMode
                  ? "bg-slate-800/60 border-slate-700 text-slate-300"
                  : "bg-white border-slate-200 text-slate-700",
          )}
        >
          <div className="pt-0.5 shrink-0">
            {isSuccess ? (
              <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-emerald-500 text-white shadow-xs">
                <CheckCircle2 className="w-4 h-4" />
              </span>
            ) : isError ? (
              <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-rose-500 text-white shadow-xs">
                <XCircle className="w-4 h-4" />
              </span>
            ) : (
              <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-slate-300 dark:bg-slate-700 text-slate-600 dark:text-slate-300">
                <Server className="w-3.5 h-3.5" />
              </span>
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-black uppercase tracking-wider">
                {isSuccess
                  ? "Conexiune activă și verificată"
                  : isError
                    ? "Eroare la verificarea conexiunii"
                    : "Conexiune neverificată"}
              </span>
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider",
                  isSuccess
                    ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300"
                    : isError
                      ? "bg-rose-500/20 text-rose-700 dark:text-rose-300"
                      : "bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300",
                )}
              >
                <span
                  className={cn(
                    "w-2 h-2 rounded-full",
                    isSuccess
                      ? "bg-emerald-500"
                      : isError
                        ? "bg-rose-500"
                        : "bg-slate-400",
                  )}
                />
                {isSuccess ? "Conectat" : isError ? "Eroare" : "În așteptare"}
              </span>
            </div>
            <p className="text-xs opacity-90">
              {isSuccess
                ? "Conexiunea securizată la baza de date Firestore din proiectul optical-facturare funcționează corect."
                : isError
                  ? healthResult?.error ||
                    "Nu s-a putut stabili conexiunea cu proiectul optical-facturare."
                  : "Apăsați butonul „Testează conexiunea” pentru a verifica accesul real la Firestore din proiectul optical-facturare."}
            </p>
          </div>
        </div>

        {/* Diagnostic Metadata Grid (strictly non-sensitive fields only) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {/* Status Conexiune */}
          <div
            className={cn(
              "p-4 rounded-2xl border space-y-1",
              darkMode
                ? "bg-slate-900 border-slate-800"
                : "bg-white border-slate-200",
            )}
          >
            <div className="text-[10px] font-black uppercase tracking-wider text-slate-400">
              Status conexiune
            </div>
            <div className="flex items-center gap-2">
              <span
                className={cn(
                  "w-2.5 h-2.5 rounded-full shrink-0",
                  isSuccess
                    ? "bg-emerald-500"
                    : isError
                      ? "bg-rose-500"
                      : "bg-slate-400",
                )}
              />
              <span
                className={cn(
                  "text-sm font-black",
                  isSuccess
                    ? "text-emerald-600 dark:text-emerald-400"
                    : isError
                      ? "text-rose-600 dark:text-rose-400"
                      : darkMode
                        ? "text-slate-300"
                        : "text-slate-600",
                )}
              >
                {isSuccess ? "Conectat" : isError ? "Deconectat / Eroare" : "Neverificat"}
              </span>
            </div>
          </div>

          {/* Project ID */}
          <div
            className={cn(
              "p-4 rounded-2xl border space-y-1",
              darkMode
                ? "bg-slate-900 border-slate-800"
                : "bg-white border-slate-200",
            )}
          >
            <div className="text-[10px] font-black uppercase tracking-wider text-slate-400">
              Project ID
            </div>
            <div
              className={cn(
                "text-sm font-mono font-bold truncate",
                isSuccess
                  ? "text-emerald-600 dark:text-emerald-400"
                  : darkMode
                    ? "text-slate-200"
                    : "text-slate-800",
              )}
            >
              {healthResult
                ? healthResult.projectId || "Indisponibil"
                : "optical-facturare (așteptat)"}
            </div>
          </div>

          {/* Accesibilitate Firestore */}
          <div
            className={cn(
              "p-4 rounded-2xl border space-y-1",
              darkMode
                ? "bg-slate-900 border-slate-800"
                : "bg-white border-slate-200",
            )}
          >
            <div className="text-[10px] font-black uppercase tracking-wider text-slate-400">
              Accesibilitate Firestore
            </div>
            <div className="flex items-center gap-1.5">
              <span
                className={cn(
                  "text-sm font-black",
                  healthResult?.firestoreReachable
                    ? "text-emerald-600 dark:text-emerald-400"
                    : healthResult
                      ? "text-rose-600 dark:text-rose-400"
                      : darkMode
                        ? "text-slate-300"
                        : "text-slate-600",
                )}
              >
                {healthResult
                  ? healthResult.firestoreReachable
                    ? "Accesibil"
                    : "Inaccesibil"
                  : "Neverificat"}
              </span>
              {typeof healthResult?.latencyMs === "number" &&
                healthResult.firestoreReachable && (
                  <span className="text-[11px] font-mono text-slate-400">
                    ({healthResult.latencyMs} ms)
                  </span>
                )}
            </div>
          </div>

          {/* Data și ora ultimei verificări */}
          <div
            className={cn(
              "p-4 rounded-2xl border space-y-1",
              darkMode
                ? "bg-slate-900 border-slate-800"
                : "bg-white border-slate-200",
            )}
          >
            <div className="text-[10px] font-black uppercase tracking-wider text-slate-400 flex items-center gap-1">
              <Clock className="w-3 h-3" />
              Ultima verificare
            </div>
            <div
              className={cn(
                "text-xs font-mono font-bold",
                darkMode ? "text-slate-200" : "text-slate-700",
              )}
            >
              {formatCheckedTimestamp(lastCheckedAt)}
            </div>
          </div>
        </div>

        {/* Firestore Write / Read / Delete Test Results */}
        <div
          className={cn(
            "p-5 rounded-2xl border space-y-4 transition-all",
            darkMode
              ? "bg-slate-950/50 border-slate-800"
              : "bg-white/90 border-slate-200",
          )}
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <div
                className={cn(
                  "text-xs font-black uppercase tracking-wider flex items-center gap-2",
                  darkMode ? "text-slate-100" : "text-slate-900",
                )}
              >
                <FileCheck2 className="w-4 h-4 text-indigo-500" />
                Test scriere / citire / ștergere în Firestore
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Creează un document temporar în colecția dedicată{" "}
                <span className="font-mono font-semibold">system_health_checks</span>, verifică
                conținutul citit și îl șterge imediat.
              </p>
            </div>
            <div className="flex items-center gap-2 text-[11px] font-mono text-slate-400 shrink-0">
              <Clock className="w-3.5 h-3.5" />
              <span>{formatCheckedTimestamp(lastWriteCheckedAt)}</span>
            </div>
          </div>

          {writeTestResult && (
            <div
              className={cn(
                "px-3.5 py-2.5 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2",
                isWriteSuccess
                  ? "bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/35 dark:border-emerald-800/70 dark:text-emerald-200"
                  : "bg-rose-50 border-rose-200 text-rose-900 dark:bg-rose-950/35 dark:border-rose-800/70 dark:text-rose-200",
              )}
            >
              <div className="flex items-center gap-2 font-bold">
                {isWriteSuccess ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                ) : (
                  <XCircle className="w-4 h-4 text-rose-500 shrink-0" />
                )}
                <span>
                  {isWriteSuccess
                    ? "Toate cele 3 operațiuni (scriere, citire și ștergere) au reușit în optical-facturare."
                    : writeTestResult.error ||
                      "Testul de scriere/citire/ștergere în Firestore a întâmpinat o eroare."}
                </span>
              </div>
              <div className="flex items-center gap-3 text-[11px] font-mono opacity-85">
                <span>Proiect: {writeTestResult.projectId || "indisponibil"}</span>
                {typeof writeTestResult.totalDurationMs === "number" && (
                  <span>Total: {writeTestResult.totalDurationMs} ms</span>
                )}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {renderOperationCard(
              "1. Scriere",
              "Creare document temporar",
              <PenLine className="w-4 h-4" />,
              writeTestResult?.operations?.write,
              "Document temporar scris cu succes.",
            )}
            {renderOperationCard(
              "2. Citire & Verificare",
              "Citire și validare conținut",
              <Eye className="w-4 h-4" />,
              writeTestResult?.operations?.read,
              writeTestResult?.operations?.read?.contentVerified
                ? "Conținut citit și verificat identic."
                : "Document citit.",
            )}
            {renderOperationCard(
              "3. Ștergere",
              "Eliminare document temporar",
              <Trash2 className="w-4 h-4" />,
              writeTestResult?.operations?.delete,
              writeTestResult?.operations?.delete?.confirmedDeleted
                ? "Document temporar șters și confirmat."
                : "Document șters.",
            )}
          </div>
        </div>

        {/* Security Note */}
        <div
          className={cn(
            "px-4 py-3 rounded-2xl border text-[11px] flex items-center gap-2",
            darkMode
              ? "bg-slate-900/50 border-slate-800 text-slate-400"
              : "bg-white border-slate-200 text-slate-500",
          )}
        >
          <Shield className="w-4 h-4 text-blue-500 shrink-0" />
          <span>
            Verificările se execută securizat exclusiv pe server prin contul de serviciu al
            proiectului <span className="font-mono font-semibold">optical-facturare</span>, fără
            afectarea datelor clinice și fără expunerea cheilor sau token-urilor în browser.
          </span>
        </div>
      </div>

      {/* Company Fiscal & Series Configuration Panel (OFT / OPT - Paralel Oblio) */}
      <InvoiceCompaniesConfigPanel darkMode={darkMode} isAdmin={isAdmin} />

      {/* Admin-Only Simulation Mode Panel (TEST – FĂRĂ VALOARE FISCALĂ) */}
      <InvoiceSimulationPanel darkMode={darkMode} isAdmin={isAdmin} />

      {/* Invoice & ANAF Status Monitoring Panel */}
      <InvoiceMonitoringPanel darkMode={darkMode} />

      {/* Second Panel: Autentificare OAuth 2.0 ANAF e-Factura */}
      {(() => {
        const formatRemainingDuration = (seconds?: number) => {
          if (typeof seconds !== "number" || seconds <= 0) return null;
          const days = Math.floor(seconds / 86400);
          const hours = Math.floor((seconds % 86400) / 3600);
          if (days > 0) return `${days} zile, ${hours} ore rămase`;
          const mins = Math.floor((seconds % 3600) / 60);
          if (hours > 0) return `${hours} ore, ${mins} min rămase`;
          return `${Math.max(1, mins)} min rămase`;
        };

        const requiredOAuthOrigin =
          anafStatus?.requiredOAuthOrigin || "https://opicenter.vercel.app";
        const currentBrowserOrigin =
          typeof window !== "undefined" ? window.location.origin : "";
        const isProductionOAuthOrigin =
          currentBrowserOrigin === requiredOAuthOrigin &&
          anafStatus?.oauthOriginAllowed !== false;

        const handleConnectAnaf = async (targetCompanyKey: "optinoe" | "opticenter") => {
          setAnafActionError(null);
          setAnafActionMessage(null);

          if (!isProductionOAuthOrigin) {
            setAnafActionError(
              `Autorizarea OAuth ANAF reală este permisă exclusiv din domeniul de producție ${requiredOAuthOrigin} (domeniul curent: ${currentBrowserOrigin || "necunoscut"}).`,
            );
            return;
          }

          setConnectingCompanyKey(targetCompanyKey);

          try {
            const currentUser = auth.currentUser;
            if (!currentUser) {
              setAnafActionError(
                "Nu există o sesiune Firebase activă. Reautentificați-vă ca administrator.",
              );
              setConnectingCompanyKey(null);
              return;
            }

            const idToken = await currentUser.getIdToken();
            if (!idToken) {
              setAnafActionError("Nu s-a putut obține sesiunea de autentificare.");
              setConnectingCompanyKey(null);
              return;
            }

            const response = await fetch(
              `/api/anaf/auth?companyKey=${encodeURIComponent(targetCompanyKey)}`,
              {
                method: "GET",
                cache: "no-store",
                credentials: "include",
                headers: {
                  Accept: "application/json",
                  "X-Clinic-App": "1",
                  Authorization: `Bearer ${idToken}`,
                },
              },
            );

            const payload = (await response.json().catch(() => null)) as {
              success?: boolean;
              configured?: boolean;
              status?: string;
              authorizationUrl?: string;
              url?: string;
              error?: string;
            } | null;

            if (!response.ok || !payload?.success || !payload.authorizationUrl) {
              setAnafActionError(
                payload?.error ||
                  (response.status === 503
                    ? "ANAF neconfigurat: configurați variabilele de mediu OAuth pe server."
                    : `Inițierea autorizării ANAF a eșuat (HTTP ${response.status}).`),
              );
              setConnectingCompanyKey(null);
              void fetchAnafStatus();
              return;
            }

            const popup = window.open(
              payload.authorizationUrl,
              `anaf_oauth_popup_${targetCompanyKey}`,
              "width=640,height=760",
            );
            if (!popup) {
              setAnafActionError(
                "Fereastra popup a fost blocată de browser. Permiteți ferestrele popup pentru acest site și reîncercați.",
              );
              setConnectingCompanyKey(null);
              return;
            }

            anafPopupRef.current = popup;
            stopAnafPopupPolling();
            anafPollTimerRef.current = window.setInterval(() => {
              if (!popup.closed) return;
              stopAnafPopupPolling();
              anafPopupRef.current = null;
              setConnectingCompanyKey(null);
              void fetchAnafStatus();
            }, 600);
          } catch {
            setAnafActionError("Eroare de rețea la inițierea autorizării OAuth ANAF.");
            setConnectingCompanyKey(null);
          }
        };

        const anafIsConnected = anafStatus?.status === "connected" && anafStatus.connected;
        const anafIsUnconfigured = !anafStatus || anafStatus.status === "unconfigured";
        const anafIsExpired = anafStatus?.status === "expired";
        const anafIsError =
          anafStatus?.status === "error" || anafStatus?.status === "db_unavailable";
        const anafCanConnect = Boolean(
          anafStatus?.configured &&
            isProductionOAuthOrigin &&
            !isConnectingAnaf &&
            !isLoadingAnafStatus &&
            anafStatus.status !== "db_unavailable",
        );

        const remainingLabel = formatRemainingDuration(anafStatus?.remainingSeconds);

        return (
          <div
            className={cn(
              "p-6 rounded-3xl border space-y-6 transition-all",
              darkMode
                ? "bg-slate-900/70 border-slate-800"
                : "bg-slate-50/70 border-slate-200",
            )}
          >
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="flex items-center gap-2.5">
                <div
                  className={cn(
                    "p-2.5 rounded-2xl border",
                    anafIsConnected
                      ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                      : anafIsExpired || anafIsError
                        ? "bg-rose-500/15 border-rose-500/30 text-rose-600 dark:text-rose-400"
                        : anafIsUnconfigured
                          ? "bg-amber-500/15 border-amber-500/30 text-amber-600 dark:text-amber-400"
                          : darkMode
                            ? "bg-slate-800 border-slate-700 text-blue-400"
                            : "bg-white border-slate-200 text-blue-600",
                  )}
                >
                  <KeyRound className="w-5 h-5" />
                </div>
                <div>
                  <h5
                    className={cn(
                      "font-black text-sm uppercase tracking-wide",
                      darkMode ? "text-slate-100" : "text-slate-900",
                    )}
                  >
                    Autentificare OAuth 2.0 ANAF e-Factura (per Societate / Certificat)
                  </h5>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Autorizare independentă cu certificat digital pentru fiecare societate (Optinoe
                    &amp; Opticenter). Conectarea unei firme nu suprascrie autorizarea celeilalte.
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={() => void fetchAnafStatus()}
                  disabled={isLoadingAnafStatus || isConnectingAnaf}
                  className={cn(
                    "px-4 py-3 rounded-2xl font-black text-xs uppercase tracking-wider border transition-all flex items-center justify-center gap-2 cursor-pointer shrink-0 disabled:opacity-60 disabled:cursor-not-allowed",
                    darkMode
                      ? "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
                      : "bg-white border-slate-200 text-slate-700 hover:bg-slate-100",
                  )}
                >
                  <RefreshCw className={cn("w-4 h-4", isLoadingAnafStatus && "animate-spin")} />
                  <span>{isLoadingAnafStatus ? "Se verifică..." : "Verifică starea"}</span>
                </button>
              </div>
            </div>

            {!isProductionOAuthOrigin && (
              <div className="p-3.5 rounded-2xl border bg-amber-50 border-amber-300 text-amber-950 dark:bg-amber-950/35 dark:border-amber-800 dark:text-amber-200 text-xs flex items-start gap-2.5">
                <Lock className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <div className="font-black uppercase text-[11px]">
                    Inițierea OAuth reală este restricționată exclusiv la {requiredOAuthOrigin}
                  </div>
                  <div className="mt-0.5 opacity-90">
                    Sunteți pe <span className="font-mono">{currentBrowserOrigin || "preview"}</span>.
                    Pentru ca cookie-ul de sesiune OAuth să corespundă cu adresa callback{" "}
                    <span className="font-mono">{requiredOAuthOrigin}/api/anaf/callback</span>,
                    inițiați conectarea certificatului digital exclusiv din aplicația deschisă pe{" "}
                    <span className="font-mono font-bold">{requiredOAuthOrigin}</span>.
                  </div>
                </div>
              </div>
            )}

            {/* Independent Per-Company OAuth Authorization Cards */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {(
                [
                  {
                    key: "optinoe" as const,
                    name: "OPTINOE OFTALMO NEGREANU",
                    cui: "39902033",
                    series: "OFT",
                  },
                  {
                    key: "opticenter" as const,
                    name: "OPTICENTER STYLE",
                    cui: "47605610",
                    series: "OPT",
                  },
                ]
              ).map((comp) => {
                const compStatus = anafStatus?.companies?.[comp.key];
                const compConnected = compStatus?.status === "connected" && compStatus.connected;
                const compExpired = compStatus?.status === "expired";
                const compRemaining = formatRemainingDuration(compStatus?.remainingSeconds);
                const isThisConnecting = connectingCompanyKey === comp.key;

                return (
                  <div
                    key={comp.key}
                    className={cn(
                      "p-4 rounded-2xl border flex flex-col justify-between gap-3",
                      darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200",
                    )}
                  >
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-xs font-black">
                          {comp.name}{" "}
                          <span className="font-mono text-[11px] text-slate-400">
                            (CUI {comp.cui} · {comp.series})
                          </span>
                        </div>
                        <span
                          className={cn(
                            "px-2 py-0.5 rounded-full text-[10px] font-black uppercase",
                            compConnected
                              ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300"
                              : compExpired
                                ? "bg-rose-500/20 text-rose-700 dark:text-rose-300"
                                : "bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
                          )}
                        >
                          {compConnected
                            ? "Autorizat"
                            : compExpired
                              ? "Expirat"
                              : "Neautorizat"}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 space-y-0.5">
                        <div>
                          Expirare token:{" "}
                          <span className="font-mono font-bold">
                            {compStatus?.expiresAt
                              ? formatCheckedTimestamp(compStatus.expiresAt)
                              : "Indisponibil"}
                          </span>
                          {compRemaining && compConnected ? ` (${compRemaining})` : ""}
                        </div>
                        {compStatus?.legacySharedFallback && (
                          <div className="text-amber-600 dark:text-amber-400 font-semibold">
                            Folosește token moștenit comun — reautorizați dedicat pentru izolare completă pe certificat.
                          </div>
                        )}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleConnectAnaf(comp.key)}
                      disabled={!anafCanConnect}
                      title={
                        !isProductionOAuthOrigin
                          ? `Deschideți aplicația pe ${requiredOAuthOrigin} pentru autorizare OAuth`
                          : `Autorizează certificatul digital ANAF pentru ${comp.name}`
                      }
                      className={cn(
                        "w-full px-3.5 py-2.5 rounded-xl font-black text-[11px] uppercase tracking-wider text-white transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
                        compConnected
                          ? "bg-emerald-600 hover:bg-emerald-700"
                          : "bg-blue-600 hover:bg-blue-700",
                      )}
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>
                        {isThisConnecting
                          ? "Așteptare autorizare..."
                          : compConnected
                            ? `Reautorizează ${comp.series}`
                            : `Conectează certificat ${comp.series}`}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>

            {/* ANAF Status Banner */}
            <div
              className={cn(
                "p-4 rounded-2xl border flex items-start gap-3 transition-all",
                anafIsConnected
                  ? "bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/35 dark:border-emerald-800/70 dark:text-emerald-200"
                  : anafIsExpired || anafIsError
                    ? "bg-rose-50 border-rose-200 text-rose-900 dark:bg-rose-950/35 dark:border-rose-800/70 dark:text-rose-200"
                    : anafIsUnconfigured
                      ? "bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-950/30 dark:border-amber-800/70 dark:text-amber-200"
                      : darkMode
                        ? "bg-slate-800/60 border-slate-700 text-slate-300"
                        : "bg-white border-slate-200 text-slate-700",
              )}
            >
              <div className="pt-0.5 shrink-0">
                {anafIsConnected ? (
                  <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-emerald-500 text-white shadow-xs">
                    <CheckCircle2 className="w-4 h-4" />
                  </span>
                ) : anafIsExpired || anafIsError ? (
                  <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-rose-500 text-white shadow-xs">
                    <XCircle className="w-4 h-4" />
                  </span>
                ) : anafIsUnconfigured ? (
                  <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-amber-500 text-white shadow-xs">
                    <AlertTriangle className="w-3.5 h-3.5" />
                  </span>
                ) : (
                  <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-blue-500 text-white shadow-xs">
                    <Link2 className="w-3.5 h-3.5" />
                  </span>
                )}
              </div>

              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-black uppercase tracking-wider">
                    {isLoadingAnafStatus && !anafStatus
                      ? "Se verifică starea ANAF..."
                      : anafStatus?.statusLabel || "ANAF neconfigurat"}
                  </span>
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider",
                      anafIsConnected
                        ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300"
                        : anafIsExpired || anafIsError
                          ? "bg-rose-500/20 text-rose-700 dark:text-rose-300"
                          : anafIsUnconfigured
                            ? "bg-amber-500/20 text-amber-800 dark:text-amber-300"
                            : "bg-blue-500/15 text-blue-700 dark:text-blue-300",
                    )}
                  >
                    <span
                      className={cn(
                        "w-2 h-2 rounded-full",
                        anafIsConnected
                          ? "bg-emerald-500"
                          : anafIsExpired || anafIsError
                            ? "bg-rose-500"
                            : anafIsUnconfigured
                              ? "bg-amber-500"
                              : "bg-blue-500",
                      )}
                    />
                    {anafIsConnected
                      ? "Autorizat"
                      : anafIsExpired
                        ? "Expirat"
                        : anafIsError
                          ? "Eroare"
                          : anafIsUnconfigured
                            ? "Neconfigurat"
                            : "Pregătit"}
                  </span>
                </div>

                <p className="text-xs opacity-90">
                  {anafIsConnected
                    ? "Token-ul OAuth 2.0 ANAF este activ și stocat criptat pe server (AES-256-GCM)."
                    : anafIsExpired
                      ? "Token-ul OAuth ANAF a expirat. Apăsați „Conectează la ANAF” pentru reautorizare."
                      : anafIsError
                        ? anafStatus?.error || "Nu s-a putut verifica starea conexiunii ANAF."
                        : anafIsUnconfigured
                          ? anafStatus?.configError ||
                            "Variabilele de mediu OAuth ANAF nu sunt încă configurate pe server. Restul aplicației funcționează normal."
                          : "Configurarea OAuth ANAF este activă. Apăsați „Conectează la ANAF” pentru a autoriza aplicația cu certificatul digital."}
                </p>

                {anafActionMessage && (
                  <p className="text-xs font-bold text-emerald-700 dark:text-emerald-300 pt-1">
                    {anafActionMessage}
                  </p>
                )}
                {anafActionError && (
                  <p className="text-xs font-bold text-rose-700 dark:text-rose-300 pt-1">
                    {anafActionError}
                  </p>
                )}
              </div>
            </div>

            {/* ANAF Diagnostic Metadata Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {/* Stare autorizare */}
              <div
                className={cn(
                  "p-4 rounded-2xl border space-y-1",
                  darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200",
                )}
              >
                <div className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                  Stare autorizare
                </div>
                <div
                  className={cn(
                    "text-sm font-black",
                    anafIsConnected
                      ? "text-emerald-600 dark:text-emerald-400"
                      : anafIsExpired || anafIsError
                        ? "text-rose-600 dark:text-rose-400"
                        : anafIsUnconfigured
                          ? "text-amber-600 dark:text-amber-400"
                          : darkMode
                            ? "text-slate-200"
                            : "text-slate-700",
                  )}
                >
                  {anafIsConnected
                    ? "Conectat"
                    : anafIsExpired
                      ? "Token expirat"
                      : anafIsUnconfigured
                        ? "ANAF neconfigurat"
                        : anafIsError
                          ? "Eroare"
                          : "Neautorizat"}
                </div>
              </div>

              {/* Expirare token */}
              <div
                className={cn(
                  "p-4 rounded-2xl border space-y-1",
                  darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200",
                )}
              >
                <div className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                  Expirare token
                </div>
                <div
                  className={cn(
                    "text-xs font-mono font-bold",
                    anafIsExpired
                      ? "text-rose-600 dark:text-rose-400"
                      : anafIsConnected
                        ? "text-emerald-600 dark:text-emerald-400"
                        : darkMode
                          ? "text-slate-300"
                          : "text-slate-600",
                  )}
                >
                  {anafStatus?.expiresAt
                    ? formatCheckedTimestamp(anafStatus.expiresAt)
                    : "Indisponibil"}
                </div>
                {remainingLabel && anafIsConnected && (
                  <div className="text-[10px] font-semibold text-slate-400">{remainingLabel}</div>
                )}
              </div>

              {/* Adresă callback */}
              <div
                className={cn(
                  "p-4 rounded-2xl border space-y-1",
                  darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200",
                )}
              >
                <div className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                  Callback OAuth
                </div>
                <div
                  className={cn(
                    "text-[11px] font-mono font-bold break-all",
                    darkMode ? "text-slate-200" : "text-slate-700",
                  )}
                >
                  {anafStatus?.redirectUri || "https://opicenter.vercel.app/api/anaf/callback"}
                </div>
              </div>

              {/* Administrator & Ultima verificare */}
              <div
                className={cn(
                  "p-4 rounded-2xl border space-y-1",
                  darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200",
                )}
              >
                <div className="text-[10px] font-black uppercase tracking-wider text-slate-400 flex items-center gap-1">
                  <Clock className="w-3 h-3" />
                  {anafStatus?.connectedAt ? "Ultima autorizare" : "Ultima verificare"}
                </div>
                <div
                  className={cn(
                    "text-xs font-mono font-bold",
                    darkMode ? "text-slate-200" : "text-slate-700",
                  )}
                >
                  {formatCheckedTimestamp(
                    anafStatus?.connectedAt || anafStatus?.timestamp || null,
                  )}
                </div>
                {anafStatus?.connectedByEmail && (
                  <div className="text-[10px] text-slate-400 truncate">
                    Admin: {anafStatus.connectedByEmail}
                  </div>
                )}
              </div>
            </div>

            {anafIsUnconfigured &&
              anafStatus?.missingEnvVars &&
              anafStatus.missingEnvVars.length > 0 && (
                <div
                  className={cn(
                    "px-4 py-3 rounded-2xl border text-[11px] space-y-1",
                    darkMode
                      ? "bg-slate-900/60 border-slate-800 text-slate-400"
                      : "bg-white border-slate-200 text-slate-600",
                  )}
                >
                  <div className="font-bold text-amber-600 dark:text-amber-400">
                    Variabile de mediu server necesare pentru activarea OAuth ANAF:
                  </div>
                  <div className="font-mono text-[11px] flex flex-wrap gap-1.5">
                    {anafStatus.missingEnvVars.map((envName) => (
                      <span
                        key={envName}
                        className={cn(
                          "px-2 py-0.5 rounded-lg border",
                          darkMode
                            ? "bg-slate-800 border-slate-700 text-slate-300"
                            : "bg-slate-100 border-slate-200 text-slate-700",
                        )}
                      >
                        {envName}
                      </span>
                    ))}
                  </div>
                </div>
              )}

            {/* Security Note */}
            <div
              className={cn(
                "px-4 py-3 rounded-2xl border text-[11px] flex items-center gap-2",
                darkMode
                  ? "bg-slate-900/50 border-slate-800 text-slate-400"
                  : "bg-white border-slate-200 text-slate-500",
              )}
            >
              <Lock className="w-4 h-4 text-blue-500 shrink-0" />
              <span>
                Fluxul OAuth 2.0 utilizează protecție <span className="font-mono">state</span> cu
                expirare, utilizare unică și asociere la administratorul care inițiază conexiunea.
                Token-urile ANAF sunt criptate AES-256-GCM pe server (cheie Base64 32 octeți) și nu
                sunt expuse niciodată în browser.
              </span>
            </div>
          </div>
        );
      })()}

      {/* Centru Operațiuni API ANAF RO e-Factura (Admin only) */}
      <AnafOperationsControlPanel
        darkMode={darkMode}
        anafStatus={anafStatus}
        onRefreshAnafStatus={fetchAnafStatus}
      />

      {onClose && (
        <button
          type="button"
          onClick={onClose}
          className="w-full mt-2 bg-slate-900 text-white dark:bg-slate-800 hover:bg-slate-800 dark:hover:bg-slate-700 font-bold py-4 rounded-xl transition-all shadow-md cursor-pointer"
        >
          Închide Fereastra
        </button>
      )}
    </div>
  );
};


