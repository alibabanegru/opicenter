import React, { useState } from "react";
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
} from "lucide-react";
import { auth } from "../firebase";
import { cn, type UserProfile } from "../appConstants";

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
  const [isTesting, setIsTesting] = useState(false);
  const [healthResult, setHealthResult] = useState<InvoiceHealthResponse | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);

  // Strict UI guard: accessible exclusively to administrators (also enforced on backend)
  if (profile?.role !== "admin") {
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

  const isSuccess = Boolean(
    healthResult &&
      healthResult.success &&
      healthResult.connected &&
      healthResult.projectMatched &&
      healthResult.firestoreReachable,
  );
  const isError = Boolean(healthResult && !isSuccess);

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
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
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
                  Verifică accesul real (doar citire, fără modificări) la Firestore din proiectul{" "}
                  <span className="font-mono font-semibold">optical-facturare</span>.
                </p>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={handleTestConnection}
            disabled={isTesting}
            className={cn(
              "px-5 py-3 rounded-2xl font-black text-xs uppercase tracking-wider text-white transition-all shadow-lg flex items-center justify-center gap-2 cursor-pointer shrink-0 disabled:opacity-60 disabled:cursor-not-allowed",
              isSuccess
                ? "bg-emerald-600 hover:bg-emerald-700 shadow-emerald-600/20"
                : "bg-blue-600 hover:bg-blue-700 shadow-blue-600/20",
            )}
          >
            <RefreshCw className={cn("w-4 h-4", isTesting && "animate-spin")} />
            <span>{isTesting ? "Se testează..." : "Testează conexiunea"}</span>
          </button>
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
            Verificarea se execută securizat pe server (operațiune exclusiv de citire), fără
            modificarea bazei de date și fără expunerea cheilor sau token-urilor în browser.
          </span>
        </div>
      </div>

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
