import React, { useCallback, useEffect, useState } from "react";
import {
  Building2,
  Calendar,
  CheckCircle2,
  Hash,
  Landmark,
  Lock,
  Percent,
  RefreshCw,
  Save,
  Shield,
  Users,
  Wallet,
  XCircle,
} from "lucide-react";
import { auth } from "../firebase";
import { cn } from "../appConstants";

type InvoiceCompanyKey = "optinoe" | "opticenter";

interface CompanyConfigCounter {
  counterKey: string;
  isConfigured: boolean;
  initialNumber: number | null;
  lastIssuedNumber: number | null;
  nextNumber: number | null;
  activationDate: string | null;
  canEditSeriesAndStartNumber: boolean;
  configuredAt: string | null;
  configuredBy: string | null;
}

interface CompanyFiscalConfig {
  id: string;
  companyKey: InvoiceCompanyKey;
  shortName: string;
  description: string;
  isPersisted: boolean;
  companyName: string;
  cui: string;
  cuiNormalized: string;
  regCom: string;
  series: string;
  defaultSeries: string;
  initialNumber: number | null;
  seriesActivationDate: string | null;
  paddingLength: number;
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
  anafConfig: {
    enabled: boolean;
    environment: "test" | "production";
    submissionMode: "manual" | "auto_after_issue";
    cuiForAnaf: string;
    realTransmissionEnabled: boolean;
  };
  allowedRoles?: string[];
  realIssuingEnabled: boolean;
  counter: CompanyConfigCounter;
  updatedAt: string | null;
  updatedBy: string | null;
}

interface CompanyFormState {
  companyName: string;
  cui: string;
  regCom: string;
  series: string;
  initialNumber: string;
  seriesActivationDate: string;
  paddingLength: number;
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
  anafEnabled: boolean;
  anafEnvironment: "test" | "production";
  anafSubmissionMode: "manual" | "auto_after_issue";
  anafCui: string;
  allowedRoles: string[];
}

const COMPANY_ROLE_OPTIONS: Array<{ id: string; label: string }> = [
  { id: "admin", label: "Administrator (obligatoriu)" },
  { id: "frontdesk", label: "Recepție" },
  { id: "seller", label: "Vânzător Optică" },
  { id: "doctor1", label: "Medic 1" },
  { id: "doctor2", label: "Medic 2" },
  { id: "doctor3", label: "Medic 3" },
  { id: "doctor4", label: "Medic 4" },
  { id: "doctor5", label: "Medic 5" },
];

const toFormState = (cfg: CompanyFiscalConfig): CompanyFormState => ({
  companyName: cfg.companyName || "",
  cui: cfg.cui || "",
  regCom: cfg.regCom || "",
  series: cfg.series || cfg.defaultSeries,
  initialNumber: cfg.initialNumber !== null ? String(cfg.initialNumber) : "",
  seriesActivationDate: cfg.seriesActivationDate || "",
  paddingLength: cfg.paddingLength || 4,
  vatPayer: Boolean(cfg.vatPayer),
  defaultVatRate: typeof cfg.defaultVatRate === "number" ? cfg.defaultVatRate : 0,
  vatExemptionNote: cfg.vatExemptionNote || "",
  address: cfg.address || "",
  city: cfg.city || "",
  county: cfg.county || "",
  iban: cfg.iban || "",
  bank: cfg.bank || "",
  swift: cfg.swift || "",
  email: cfg.email || "",
  phone: cfg.phone || "",
  anafEnabled: Boolean(cfg.anafConfig?.enabled),
  anafEnvironment:
    cfg.anafConfig?.environment === "production" ? "production" : "test",
  anafSubmissionMode:
    cfg.anafConfig?.submissionMode === "auto_after_issue"
      ? "auto_after_issue"
      : "manual",
  anafCui: cfg.anafConfig?.cuiForAnaf || cfg.cuiNormalized || "",
  allowedRoles:
    Array.isArray(cfg.allowedRoles) && cfg.allowedRoles.length > 0
      ? Array.from(new Set(["admin", ...cfg.allowedRoles]))
      : cfg.companyKey === "optinoe"
        ? ["admin", "frontdesk", "doctor1", "doctor2", "doctor3", "doctor4", "doctor5"]
        : ["admin", "frontdesk", "seller"],
});

const formatPreviewNumber = (
  series: string,
  initialNumberStr: string,
  paddingLength: number,
) => {
  const cleanSeries = (series || "").trim().toUpperCase();
  const num = parseInt(initialNumberStr, 10);
  if (!cleanSeries || !Number.isInteger(num) || num < 1) {
    return "Neconfigurat (introduceți numărul inițial)";
  }
  const safePad = Math.max(1, Math.min(10, paddingLength || 4));
  return `${cleanSeries}${String(num).padStart(safePad, "0")}`;
};

export interface InvoiceCompaniesConfigPanelProps {
  darkMode: boolean;
  isAdmin: boolean;
}

export const InvoiceCompaniesConfigPanel: React.FC<
  InvoiceCompaniesConfigPanelProps
> = ({ darkMode, isAdmin }) => {
  const [companies, setCompanies] = useState<
    Record<InvoiceCompanyKey, CompanyFiscalConfig> | null
  >(null);
  const [forms, setForms] = useState<
    Record<InvoiceCompanyKey, CompanyFormState> | null
  >(null);
  const [activeCompany, setActiveCompany] = useState<InvoiceCompanyKey>("optinoe");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dbAvailable, setDbAvailable] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const loadCompaniesConfig = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setLoadError(null);
    try {
      const currentUser = auth.currentUser;
      if (!currentUser) {
        setLoadError("Nu există o sesiune Firebase activă.");
        return;
      }
      const idToken = await currentUser.getIdToken();
      const resp = await fetch("/api/invoice/companies-config", {
        method: "GET",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "X-Clinic-App": "1",
          Authorization: `Bearer ${idToken}`,
        },
      });
      const payload = await resp.json().catch(() => null);
      if (!payload || !Array.isArray(payload.companies)) {
        setLoadError(
          `Nu s-a putut încărca configurația societăților (HTTP ${resp.status}).`,
        );
        return;
      }

      const byKey = {} as Record<InvoiceCompanyKey, CompanyFiscalConfig>;
      const formMap = {} as Record<InvoiceCompanyKey, CompanyFormState>;
      (payload.companies as CompanyFiscalConfig[]).forEach((c) => {
        byKey[c.companyKey] = c;
        formMap[c.companyKey] = toFormState(c);
      });
      setCompanies(byKey);
      setForms(formMap);
      setDbAvailable(Boolean(payload.dbAvailable));
      if (!payload.success && payload.error) {
        setLoadError(payload.error);
      }
    } catch {
      setLoadError("Eroare de rețea la citirea configurației societăților.");
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    void loadCompaniesConfig();
  }, [loadCompaniesConfig]);

  if (!isAdmin) return null;

  const activeConfig = companies ? companies[activeCompany] : null;
  const activeForm = forms ? forms[activeCompany] : null;

  const updateField = <K extends keyof CompanyFormState>(
    field: K,
    value: CompanyFormState[K],
  ) => {
    setSaveMessage(null);
    setSaveError(null);
    setForms((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        [activeCompany]: {
          ...prev[activeCompany],
          [field]: value,
        },
      };
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeForm) return;
    setSaving(true);
    setSaveMessage(null);
    setSaveError(null);

    try {
      const currentUser = auth.currentUser;
      if (!currentUser) {
        setSaveError("Sesiunea de autentificare a expirat. Reautentificați-vă.");
        return;
      }
      const idToken = await currentUser.getIdToken();

      const resp = await fetch("/api/invoice/companies-config", {
        method: "POST",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Clinic-App": "1",
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          companyKey: activeCompany,
          companyName: activeForm.companyName,
          cui: activeForm.cui,
          regCom: activeForm.regCom,
          series: activeForm.series,
          initialNumber:
            activeForm.initialNumber.trim() === ""
              ? null
              : Number(activeForm.initialNumber.trim()),
          seriesActivationDate: activeForm.seriesActivationDate || null,
          paddingLength: activeForm.paddingLength,
          vatPayer: activeForm.vatPayer,
          defaultVatRate: activeForm.vatPayer ? activeForm.defaultVatRate : 0,
          vatExemptionNote: activeForm.vatExemptionNote,
          address: activeForm.address,
          city: activeForm.city,
          county: activeForm.county,
          iban: activeForm.iban,
          bank: activeForm.bank,
          swift: activeForm.swift,
          email: activeForm.email,
          phone: activeForm.phone,
          anafConfig: {
            enabled: activeForm.anafEnabled,
            environment: activeForm.anafEnvironment,
            submissionMode: activeForm.anafSubmissionMode,
            cuiForAnaf: activeForm.anafCui,
          },
          allowedRoles: Array.from(new Set(["admin", ...activeForm.allowedRoles])),
        }),
      });

      const payload = await resp.json().catch(() => null);
      if (!resp.ok || !payload?.success || !payload.company) {
        setSaveError(
          payload?.error ||
            `Salvarea configurației a eșuat (HTTP ${resp.status}).`,
        );
        return;
      }

      const saved: CompanyFiscalConfig = payload.company;
      setCompanies((prev) => (prev ? { ...prev, [activeCompany]: saved } : prev));
      setForms((prev) =>
        prev ? { ...prev, [activeCompany]: toFormState(saved) } : prev,
      );
      setDbAvailable(true);
      setSaveMessage(
        `Configurația pentru ${saved.companyName} (seria ${saved.series}, CUI ${saved.cui}) a fost salvată în optical-facturare.`,
      );
    } catch {
      setSaveError("Eroare de rețea la salvarea configurației societății.");
    } finally {
      setSaving(false);
    }
  };

  const inputClass = cn(
    "w-full px-3 py-2.5 rounded-xl border text-xs font-semibold outline-none transition-all focus:ring-2 focus:ring-blue-500/40",
    darkMode
      ? "bg-slate-900 border-slate-700 text-slate-100 placeholder:text-slate-500"
      : "bg-white border-slate-200 text-slate-900 placeholder:text-slate-400",
  );

  const labelClass =
    "block text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1";

  const canEditNumbering = activeConfig?.counter?.canEditSeriesAndStartNumber ?? true;

  return (
    <div
      className={cn(
        "p-6 rounded-3xl border space-y-5 transition-all",
        darkMode
          ? "bg-slate-900/70 border-slate-800"
          : "bg-slate-50/70 border-slate-200",
      )}
    >
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <div
            className={cn(
              "p-2.5 rounded-2xl border",
              darkMode
                ? "bg-slate-800 border-slate-700 text-teal-400"
                : "bg-white border-slate-200 text-teal-600",
            )}
          >
            <Building2 className="w-5 h-5" />
          </div>
          <div>
            <h5
              className={cn(
                "font-black text-sm uppercase tracking-wide",
                darkMode ? "text-slate-100" : "text-slate-900",
              )}
            >
              Configurare Societăți &amp; Serii Facturare (Paralel Oblio)
            </h5>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Separare logică în <span className="font-mono font-semibold">optical-facturare</span>{" "}
              pe baza <strong>CUI-ului emitentului și a seriei</strong> (<span className="font-mono font-bold">OFT</span> /{" "}
              <span className="font-mono font-bold">OPT</span>), indiferent de modulul sursă (Consultații sau Ochelari).
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void loadCompaniesConfig()}
          disabled={loading || saving}
          className={cn(
            "px-4 py-2.5 rounded-2xl font-black text-xs uppercase tracking-wider border transition-all flex items-center justify-center gap-2 cursor-pointer shrink-0 disabled:opacity-60",
            darkMode
              ? "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
              : "bg-white border-slate-200 text-slate-700 hover:bg-slate-100",
          )}
        >
          <RefreshCw className={cn("w-3.5 h-3.5", loading && "animate-spin")} />
          <span>{loading ? "Se încarcă..." : "Reîncarcă"}</span>
        </button>
      </div>

      {/* Mode Notice */}
      <div
        className={cn(
          "px-4 py-3 rounded-2xl border text-xs flex items-start gap-2.5",
          darkMode
            ? "bg-amber-950/25 border-amber-800/60 text-amber-200"
            : "bg-amber-50 border-amber-200 text-amber-900",
        )}
      >
        <Lock className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
        <span>
          <strong>Regim de pregătire (emiterea reală este dezactivată):</strong> Seriile{" "}
          <span className="font-mono font-bold">OFT</span> (Optinoe Oftalmo Negreanu) și{" "}
          <span className="font-mono font-bold">OPT</span> (Opticenter Style) sunt configurate pentru
          utilizare în paralel cu Oblio fără suprapunere. Facturile istorice rămân nemodificate, iar
          emiterea reală și transmiterea ANAF rămân oprite până la activarea OAuth ANAF.
        </span>
      </div>

      {/* Company Tabs */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {(["optinoe", "opticenter"] as InvoiceCompanyKey[]).map((key) => {
          const item = companies?.[key];
          const isSelected = activeCompany === key;
          const isOptinoe = key === "optinoe";
          return (
            <button
              key={key}
              type="button"
              onClick={() => {
                setActiveCompany(key);
                setSaveMessage(null);
                setSaveError(null);
              }}
              className={cn(
                "p-4 rounded-2xl border text-left transition-all cursor-pointer flex items-start justify-between gap-3",
                isSelected
                  ? isOptinoe
                    ? "bg-emerald-50 border-emerald-400 ring-2 ring-emerald-500/20 dark:bg-emerald-950/35 dark:border-emerald-500"
                    : "bg-indigo-50 border-indigo-400 ring-2 ring-indigo-500/20 dark:bg-indigo-950/35 dark:border-indigo-500"
                  : darkMode
                    ? "bg-slate-900 border-slate-800 hover:border-slate-700"
                    : "bg-white border-slate-200 hover:border-slate-300",
              )}
            >
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span
                    className={cn(
                      "px-2 py-0.5 rounded-lg font-mono text-[11px] font-black",
                      isOptinoe
                        ? "bg-emerald-600 text-white"
                        : "bg-indigo-600 text-white",
                    )}
                  >
                    Serie: {item?.series || (isOptinoe ? "OFT" : "OPT")}
                  </span>
                  <span className="text-[11px] font-mono font-bold text-slate-500 dark:text-slate-400">
                    CUI: {item?.cui || (isOptinoe ? "39902033" : "RO47605610")}
                  </span>
                </div>
                <div
                  className={cn(
                    "text-xs font-black truncate",
                    darkMode ? "text-slate-100" : "text-slate-900",
                  )}
                >
                  {item?.companyName ||
                    (isOptinoe
                      ? "OPTINOE OFTALMO NEGREANU S.R.L."
                      : "OPTICENTER STYLE S.R.L.")}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  {item?.counter?.isConfigured
                    ? `Numerotare pregătită • Start: ${item.counter.initialNumber}`
                    : "Număr inițial neconfigurat (nu se alocă automat 1)"}
                </div>
              </div>

              <span
                className={cn(
                  "px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider shrink-0",
                  item?.isPersisted
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : "bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400",
                )}
              >
                {item?.isPersisted ? "Salvat" : "Implicit"}
              </span>
            </button>
          );
        })}
      </div>

      {loadError && (
        <div className="px-4 py-3 rounded-2xl border bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/35 dark:border-rose-800/70 dark:text-rose-200 text-xs font-semibold flex items-center gap-2">
          <XCircle className="w-4 h-4 shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      {saveMessage && (
        <div className="px-4 py-3 rounded-2xl border bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/35 dark:border-emerald-800/70 dark:text-emerald-200 text-xs font-bold flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
          <span>{saveMessage}</span>
        </div>
      )}

      {saveError && (
        <div className="px-4 py-3 rounded-2xl border bg-rose-50 border-rose-200 text-rose-900 dark:bg-rose-950/35 dark:border-rose-800/70 dark:text-rose-200 text-xs font-bold flex items-center gap-2">
          <XCircle className="w-4 h-4 text-rose-500 shrink-0" />
          <span>{saveError}</span>
        </div>
      )}

      {/* Editable Form for Selected Company */}
      {activeForm && activeConfig && (
        <form onSubmit={handleSave} className="space-y-5">
          {/* 1. Date fiscale complete */}
          <div
            className={cn(
              "p-5 rounded-2xl border space-y-4",
              darkMode
                ? "bg-slate-950/50 border-slate-800"
                : "bg-white border-slate-200",
            )}
          >
            <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-200">
              <Building2 className="w-4 h-4 text-blue-500" />
              <span>1. Date fiscale complete</span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="md:col-span-2">
                <label className={labelClass}>Denumire societate</label>
                <input
                  type="text"
                  required
                  value={activeForm.companyName}
                  onChange={(e) => updateField("companyName", e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>CUI / CIF (Cheie separare)</label>
                <input
                  type="text"
                  required
                  value={activeForm.cui}
                  onChange={(e) =>
                    updateField("cui", e.target.value.toUpperCase())
                  }
                  className={cn(inputClass, "font-mono")}
                />
              </div>
              <div>
                <label className={labelClass}>Nr. Reg. Comerțului</label>
                <input
                  type="text"
                  value={activeForm.regCom}
                  onChange={(e) => updateField("regCom", e.target.value)}
                  className={cn(inputClass, "font-mono")}
                />
              </div>
              <div>
                <label className={labelClass}>Localitate</label>
                <input
                  type="text"
                  value={activeForm.city}
                  onChange={(e) => updateField("city", e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>Județ</label>
                <input
                  type="text"
                  value={activeForm.county}
                  onChange={(e) => updateField("county", e.target.value)}
                  className={inputClass}
                />
              </div>
              <div className="md:col-span-3">
                <label className={labelClass}>Adresă sediu social</label>
                <input
                  type="text"
                  value={activeForm.address}
                  onChange={(e) => updateField("address", e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>Telefon</label>
                <input
                  type="text"
                  value={activeForm.phone}
                  onChange={(e) => updateField("phone", e.target.value)}
                  className={inputClass}
                />
              </div>
              <div className="md:col-span-2">
                <label className={labelClass}>Email fiscal</label>
                <input
                  type="email"
                  value={activeForm.email}
                  onChange={(e) => updateField("email", e.target.value)}
                  placeholder="ex: contabilitate@firma.ro"
                  className={inputClass}
                />
              </div>
            </div>
          </div>

          {/* 2. Seria facturilor, Număr inițial & Data activării */}
          <div
            className={cn(
              "p-5 rounded-2xl border space-y-4",
              darkMode
                ? "bg-slate-950/50 border-slate-800"
                : "bg-white border-slate-200",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-200">
                <Hash className="w-4 h-4 text-teal-500" />
                <span>2. Seria facturilor &amp; Numerotare atomică (CUI + Serie)</span>
              </div>
              <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                Contor Firestore: <strong>{activeConfig.counter.counterKey}</strong>
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <label className={labelClass}>Seria facturilor</label>
                <input
                  type="text"
                  required
                  disabled={!canEditNumbering}
                  value={activeForm.series}
                  onChange={(e) =>
                    updateField(
                      "series",
                      e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12),
                    )
                  }
                  placeholder={activeConfig.defaultSeries}
                  className={cn(
                    inputClass,
                    "font-mono uppercase",
                    !canEditNumbering && "opacity-60 cursor-not-allowed",
                  )}
                />
              </div>

              <div>
                <label className={labelClass}>Număr inițial</label>
                <input
                  type="number"
                  min={1}
                  step={1}
                  disabled={!canEditNumbering}
                  value={activeForm.initialNumber}
                  onChange={(e) => updateField("initialNumber", e.target.value)}
                  placeholder="Neconfigurat"
                  className={cn(
                    inputClass,
                    "font-mono",
                    !canEditNumbering && "opacity-60 cursor-not-allowed",
                  )}
                />
              </div>

              <div>
                <label className={labelClass}>Data activării seriei</label>
                <div className="relative">
                  <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="date"
                    value={activeForm.seriesActivationDate}
                    onChange={(e) =>
                      updateField("seriesActivationDate", e.target.value)
                    }
                    className={cn(inputClass, "pl-8 font-mono")}
                  />
                </div>
              </div>

              <div>
                <label className={labelClass}>Nr. cifre formatare</label>
                <select
                  value={activeForm.paddingLength}
                  disabled={!canEditNumbering}
                  onChange={(e) =>
                    updateField("paddingLength", Number(e.target.value))
                  }
                  className={cn(
                    inputClass,
                    !canEditNumbering && "opacity-60 cursor-not-allowed",
                  )}
                >
                  {[3, 4, 5, 6].map((n) => (
                    <option key={n} value={n}>
                      {n} cifre (ex. {activeForm.series || activeConfig.defaultSeries}
                      {String(1).padStart(n, "0")})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div
              className={cn(
                "px-3.5 py-2.5 rounded-xl border text-[11px] flex flex-wrap items-center justify-between gap-2",
                darkMode
                  ? "bg-slate-900 border-slate-800 text-slate-300"
                  : "bg-slate-50 border-slate-200 text-slate-600",
              )}
            >
              <span>
                Previzualizare prim număr:{" "}
                <strong className="font-mono text-slate-900 dark:text-white">
                  {formatPreviewNumber(
                    activeForm.series,
                    activeForm.initialNumber,
                    activeForm.paddingLength,
                  )}
                </strong>
              </span>
              <span>
                Ultimul nr. emis:{" "}
                <strong className="font-mono">
                  {activeConfig.counter.lastIssuedNumber ?? "Nicio factură emisă"}
                </strong>
              </span>
            </div>
          </div>

          {/* 3. Regimul TVA & Date bancare */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Regim TVA */}
            <div
              className={cn(
                "p-5 rounded-2xl border space-y-4",
                darkMode
                  ? "bg-slate-950/50 border-slate-800"
                  : "bg-white border-slate-200",
              )}
            >
              <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-200">
                <Percent className="w-4 h-4 text-emerald-500" />
                <span>3. Regimul TVA</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className={labelClass}>Statut TVA</label>
                  <select
                    value={activeForm.vatPayer ? "payer" : "non_payer"}
                    onChange={(e) => {
                      const isPayer = e.target.value === "payer";
                      updateField("vatPayer", isPayer);
                      if (!isPayer) {
                        updateField("defaultVatRate", 0);
                      } else if (activeForm.defaultVatRate === 0) {
                        updateField("defaultVatRate", 19);
                      }
                    }}
                    className={inputClass}
                  >
                    <option value="non_payer">Neplătitor de TVA</option>
                    <option value="payer">Plătitor de TVA</option>
                  </select>
                </div>

                <div>
                  <label className={labelClass}>Cotă TVA implicită (%)</label>
                  <select
                    value={activeForm.vatPayer ? activeForm.defaultVatRate : 0}
                    disabled={!activeForm.vatPayer}
                    onChange={(e) =>
                      updateField("defaultVatRate", Number(e.target.value))
                    }
                    className={cn(
                      inputClass,
                      !activeForm.vatPayer && "opacity-60 cursor-not-allowed",
                    )}
                  >
                    {[0, 5, 9, 11, 19, 21].map((rate) => (
                      <option key={rate} value={rate}>
                        {rate}%
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className={labelClass}>
                  Mențiune scutire / regim TVA pe factură
                </label>
                <input
                  type="text"
                  value={activeForm.vatExemptionNote}
                  onChange={(e) =>
                    updateField("vatExemptionNote", e.target.value)
                  }
                  placeholder="ex: Societate neplătitoare de TVA conform Codului Fiscal"
                  className={inputClass}
                />
              </div>
            </div>

            {/* Date bancare */}
            <div
              className={cn(
                "p-5 rounded-2xl border space-y-4",
                darkMode
                  ? "bg-slate-950/50 border-slate-800"
                  : "bg-white border-slate-200",
              )}
            >
              <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-200">
                <Wallet className="w-4 h-4 text-indigo-500" />
                <span>4. Date bancare</span>
              </div>

              <div className="space-y-3">
                <div>
                  <label className={labelClass}>Cont IBAN</label>
                  <input
                    type="text"
                    value={activeForm.iban}
                    onChange={(e) =>
                      updateField("iban", e.target.value.toUpperCase())
                    }
                    className={cn(inputClass, "font-mono")}
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label className={labelClass}>Bancă</label>
                    <input
                      type="text"
                      value={activeForm.bank}
                      onChange={(e) => updateField("bank", e.target.value)}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label className={labelClass}>SWIFT / BIC</label>
                    <input
                      type="text"
                      value={activeForm.swift}
                      onChange={(e) =>
                        updateField("swift", e.target.value.toUpperCase())
                      }
                      placeholder="opțional"
                      className={cn(inputClass, "font-mono")}
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* 5. Configurația integrării ANAF e-Factura per societate */}
          <div
            className={cn(
              "p-5 rounded-2xl border space-y-4",
              darkMode
                ? "bg-slate-950/50 border-slate-800"
                : "bg-white border-slate-200",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-200">
                <Landmark className="w-4 h-4 text-blue-500" />
                <span>5. Configurație ANAF e-Factura (per societate)</span>
              </div>
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-amber-500/15 text-amber-700 dark:text-amber-300">
                <Lock className="w-3 h-3" />
                Transmitere oprită până la OAuth
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <label className={labelClass}>Pregătire ANAF e-Factura</label>
                <select
                  value={activeForm.anafEnabled ? "yes" : "no"}
                  onChange={(e) =>
                    updateField("anafEnabled", e.target.value === "yes")
                  }
                  className={inputClass}
                >
                  <option value="no">Dezactivat</option>
                  <option value="yes">Pregătit (așteaptă OAuth)</option>
                </select>
              </div>

              <div>
                <label className={labelClass}>Mediu ANAF</label>
                <select
                  value={activeForm.anafEnvironment}
                  onChange={(e) =>
                    updateField(
                      "anafEnvironment",
                      e.target.value === "production" ? "production" : "test",
                    )
                  }
                  className={inputClass}
                >
                  <option value="test">Test (Sandbox ANAF)</option>
                  <option value="production">Producție ANAF</option>
                </select>
              </div>

              <div>
                <label className={labelClass}>Mod transmitere viitor</label>
                <select
                  value={activeForm.anafSubmissionMode}
                  onChange={(e) =>
                    updateField(
                      "anafSubmissionMode",
                      e.target.value === "auto_after_issue"
                        ? "auto_after_issue"
                        : "manual",
                    )
                  }
                  className={inputClass}
                >
                  <option value="manual">Manual (la comanda utilizatorului)</option>
                  <option value="auto_after_issue">Automat după emitere</option>
                </select>
              </div>

              <div>
                <label className={labelClass}>CUI raportare ANAF (fără RO)</label>
                <input
                  type="text"
                  value={activeForm.anafCui}
                  onChange={(e) =>
                    updateField(
                      "anafCui",
                      e.target.value.replace(/\D/g, "").slice(0, 15),
                    )
                  }
                  className={cn(inputClass, "font-mono")}
                />
              </div>
            </div>
          </div>

          {/* 6. Drepturi utilizatori pentru societatea selectată */}
          <div
            className={cn(
              "p-5 rounded-2xl border space-y-3",
              darkMode
                ? "bg-slate-950/50 border-slate-800"
                : "bg-white border-slate-200",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-200">
                <Users className="w-4 h-4 text-purple-500" />
                <span>6. Drepturi utilizatori per societate (emitere &amp; acces)</span>
              </div>
              <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                {activeForm.allowedRoles.length} roluri autorizate
              </span>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Selectați rolurile autorizate să opereze documente fiscale pe{" "}
              <strong>{activeForm.companyName || activeConfig.shortName}</strong> (CUI{" "}
              <span className="font-mono">{activeForm.cui}</span>). Contabilul are exclusiv acces de citire.
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {COMPANY_ROLE_OPTIONS.map((roleOpt) => {
                const isAlwaysOn = roleOpt.id === "admin";
                const checked = isAlwaysOn || activeForm.allowedRoles.includes(roleOpt.id);
                return (
                  <label
                    key={roleOpt.id}
                    className={cn(
                      "flex items-center gap-2 px-3 py-2 rounded-xl border text-xs font-semibold transition-all",
                      checked
                        ? darkMode
                          ? "bg-purple-950/35 border-purple-700 text-purple-200"
                          : "bg-purple-50 border-purple-300 text-purple-900"
                        : darkMode
                          ? "bg-slate-900 border-slate-800 text-slate-400"
                          : "bg-slate-50 border-slate-200 text-slate-600",
                      isAlwaysOn ? "opacity-85 cursor-not-allowed" : "cursor-pointer",
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={isAlwaysOn}
                      onChange={() => {
                        if (isAlwaysOn) return;
                        const next = checked
                          ? activeForm.allowedRoles.filter((r) => r !== roleOpt.id)
                          : [...activeForm.allowedRoles, roleOpt.id];
                        updateField("allowedRoles", Array.from(new Set(["admin", ...next])));
                      }}
                      className="rounded accent-purple-600"
                    />
                    <span className="truncate">{roleOpt.label}</span>
                  </label>
                );
              })}
            </div>
          </div>

          {/* Save bar */}
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 pt-1">
            <div className="flex items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
              <Shield className="w-4 h-4 text-blue-500 shrink-0" />
              <span>
                Salvare atomică în <span className="font-mono">optical-facturare</span> (colecțiile{" "}
                <span className="font-mono">clinic_config</span> și{" "}
                <span className="font-mono">invoice_counters</span>) cu jurnalizare audit.
              </span>
            </div>

            <button
              type="submit"
              disabled={saving || loading || !dbAvailable}
              className="px-5 py-3 rounded-2xl font-black text-xs uppercase tracking-wider bg-teal-600 hover:bg-teal-700 text-white shadow-lg shadow-teal-600/20 transition-all flex items-center justify-center gap-2 cursor-pointer shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Save className="w-4 h-4" />
              <span>
                {saving
                  ? "Se salvează..."
                  : `Salvează configurația ${activeConfig.shortName}`}
              </span>
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
