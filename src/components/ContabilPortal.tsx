import React, { useCallback, useEffect, useMemo, useState } from "react";
import { collection, Firestore, getDocs, limit, query } from "firebase/firestore";
import {
  Building2,
  Calendar,
  CheckCircle2,
  Clock,
  Download,
  Eye,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Filter,
  LogOut,
  Moon,
  Receipt,
  RefreshCw,
  Search,
  ShieldCheck,
  Sun,
  XCircle,
} from "lucide-react";
import { auth } from "../firebase";
import {
  escapeCsvField,
  MONTHS_RO,
  normalizeDiacritics,
  UserProfile,
} from "../appConstants";
import {
  formatMoney,
  generateInvoicePdf,
  INVOICE_SUPPLIERS,
  InvoiceModuleType,
  InvoiceRecord,
  roundMoney,
} from "../services/invoiceService";

interface ContabilPortalProps {
  db: Firestore;
  profile: UserProfile;
  darkMode: boolean;
  setDarkMode: React.Dispatch<React.SetStateAction<boolean>>;
  clinicConfig?: { logoUrl?: string; [key: string]: any } | null;
  triggerPdfPrint: (doc: any, filename: string, shouldDownload?: boolean) => void;
  onSignOut: () => void;
}

interface SpvSubmissionSummary {
  id: string;
  invoiceId: string | null;
  series: string | null;
  formattedNumber: string | null;
  status: string;
  uploadIndex: string | null;
  downloadId: string | null;
  environment: string | null;
  submittedAt: string | null;
  updatedAt: string | null;
  errorMessage: string | null;
  xmlContent: string | null;
}

type EnrichedInvoice = InvoiceRecord & {
  sourceDb: "primary" | "optical-facturare";
  resolvedSpvState: "sent" | "processing" | "error" | "not_sent";
  resolvedSpvLabel: string;
  resolvedSpvIndex: string | null;
  resolvedSpvDownloadId: string | null;
  resolvedSpvDate: string | null;
  resolvedSpvXml: string | null;
  resolvedSpvError: string | null;
};

const normalizeInvoiceNumberKey = (val: string | null | undefined): string => {
  if (!val) return "";
  return val.replace(/[\s\-_/]+/g, "").toUpperCase();
};

const classifySpvStatus = (
  statusRaw: string | null | undefined,
  uploadIndex: string | null | undefined,
): { state: "sent" | "processing" | "error" | "not_sent"; label: string } => {
  const s = (statusRaw || "").toLowerCase().trim();
  if (s === "accepted" || s === "ok") {
    return { state: "sent", label: "Validată SPV" };
  }
  if (s === "sent" || s === "uploaded" || Boolean(uploadIndex)) {
    return { state: "sent", label: "Trimisă la SPV" };
  }
  if (s === "processing" || s === "queued") {
    return { state: "processing", label: "În procesare SPV" };
  }
  if (s === "rejected" || s === "nok" || s === "error") {
    return { state: "error", label: "Eroare / Respinsă SPV" };
  }
  return { state: "not_sent", label: "Netrimisă la SPV" };
};

const getInvoiceCompanyKey = (inv: InvoiceRecord): InvoiceModuleType => {
  if (inv.moduleType === "medical") return "medical";
  if (inv.moduleType === "optical") return "optical";
  const supplierName = (inv.supplier?.name || "").toUpperCase();
  if (supplierName.includes("OPTINOE") || supplierName.includes("NEGREANU")) {
    return "medical";
  }
  return "optical";
};

const getInvoiceYearMonth = (inv: InvoiceRecord): { year: string; month: string } => {
  const raw = inv.issueDate || inv.createdAt || "";
  const match = raw.match(/^(\d{4})-(\d{2})/);
  if (match) {
    return { year: match[1], month: match[2] };
  }
  return { year: "", month: "" };
};

const formatDateRo = (isoDate: string | null | undefined): string => {
  if (!isoDate) return "-";
  const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return isoDate.slice(0, 10);
};

export const ContabilPortal: React.FC<ContabilPortalProps> = ({
  db,
  profile,
  darkMode,
  setDarkMode,
  clinicConfig,
  triggerPdfPrint,
  onSignOut,
}) => {
  const [invoices, setInvoices] = useState<EnrichedInvoice[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [spvNotice, setSpvNotice] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
  const [downloadingBatch, setDownloadingBatch] = useState<boolean>(false);

  // Filters
  const [companyFilter, setCompanyFilter] = useState<"all" | InvoiceModuleType>("all");
  const [yearFilter, setYearFilter] = useState<string>("all");
  const [monthFilter, setMonthFilter] = useState<string>("all");
  const [spvFilter, setSpvFilter] = useState<"all" | "sent" | "not_sent">("all");
  const [searchQuery, setSearchQuery] = useState<string>("");

  const loadData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    setSpvNotice(null);

    try {
      // 1. Load invoices from primary Firestore (read-only allowed for p.mary57@yahoo.com)
      const snap = await getDocs(query(collection(db, "invoices"), limit(1000)));
      const primaryRecords: Array<InvoiceRecord & { sourceDb: "primary" | "optical-facturare" }> =
        snap.docs.map((d) => {
          const data = d.data() as InvoiceRecord;
          const companyKey = getInvoiceCompanyKey(data);
          return {
            ...data,
            id: d.id,
            moduleType: companyKey,
            supplier: data.supplier || INVOICE_SUPPLIERS[companyKey],
            sourceDb: "primary",
          };
        });

      // 2. Load SPV submission statuses & secondary invoices from protected backend endpoint
      let submissions: SpvSubmissionSummary[] = [];
      let secondaryInvoices: InvoiceRecord[] = [];
      try {
        const currentUser = auth.currentUser;
        if (currentUser) {
          const idToken = await currentUser.getIdToken();
          const resp = await fetch("/api/contabil/spv-data", {
            method: "GET",
            headers: {
              Authorization: `Bearer ${idToken}`,
              "X-Clinic-App": "1",
            },
          });
          if (resp.ok) {
            const payload = await resp.json();
            if (Array.isArray(payload?.submissions)) {
              submissions = payload.submissions;
            }
            if (Array.isArray(payload?.invoiceDbInvoices)) {
              secondaryInvoices = payload.invoiceDbInvoices;
            }
            if (payload?.warning) {
              setSpvNotice(payload.warning);
            }
          }
        }
      } catch {
        setSpvNotice("Datele SPV suplimentare nu au putut fi verificate momentan.");
      }

      // 3. Merge secondary invoices if any exist exclusively in optical-facturare
      const existingKeys = new Set<string>();
      primaryRecords.forEach((inv) => {
        if (inv.id) existingKeys.add(`id:${inv.id}`);
        const numKey = normalizeInvoiceNumberKey(inv.invoiceNumberFormatted);
        if (numKey) existingKeys.add(`num:${numKey}`);
      });

      const mergedRaw = [...primaryRecords];
      secondaryInvoices.forEach((sec) => {
        const idKey = sec.id ? `id:${sec.id}` : "";
        const numKey = normalizeInvoiceNumberKey(sec.invoiceNumberFormatted);
        if (
          (idKey && existingKeys.has(idKey)) ||
          (numKey && existingKeys.has(`num:${numKey}`))
        ) {
          return;
        }
        const companyKey = getInvoiceCompanyKey(sec);
        mergedRaw.push({
          ...sec,
          moduleType: companyKey,
          supplier: sec.supplier || INVOICE_SUPPLIERS[companyKey],
          sourceDb: "optical-facturare",
        });
      });

      // 4. Index SPV submissions for O(1) lookup by invoiceId or formatted number
      const subByInvoiceId = new Map<string, SpvSubmissionSummary>();
      const subByNumber = new Map<string, SpvSubmissionSummary>();
      submissions.forEach((sub) => {
        if (sub.invoiceId) {
          const prev = subByInvoiceId.get(sub.invoiceId);
          if (!prev || (sub.submittedAt || "") >= (prev.submittedAt || "")) {
            subByInvoiceId.set(sub.invoiceId, sub);
          }
        }
        const numKey = normalizeInvoiceNumberKey(sub.formattedNumber);
        if (numKey) {
          const prev = subByNumber.get(numKey);
          if (!prev || (sub.submittedAt || "") >= (prev.submittedAt || "")) {
            subByNumber.set(numKey, sub);
          }
        }
      });

      // 5. Enrich invoices with resolved SPV metadata and sort newest first
      const enriched: EnrichedInvoice[] = mergedRaw.map((inv) => {
        const matchedSub =
          (inv.id ? subByInvoiceId.get(inv.id) : undefined) ||
          subByNumber.get(normalizeInvoiceNumberKey(inv.invoiceNumberFormatted));

        const rawStatus =
          matchedSub?.status || inv.spvStatus || inv.anafStatus || null;
        const uploadIndex =
          matchedSub?.uploadIndex || inv.spvUploadIndex || null;
        const downloadId =
          matchedSub?.downloadId || inv.spvDownloadId || null;
        const sentAt =
          matchedSub?.submittedAt || inv.spvSentAt || null;
        const xmlContent =
          matchedSub?.xmlContent || inv.spvXml || null;
        const spvError =
          matchedSub?.errorMessage || inv.spvErrorMessage || null;

        const { state, label } = classifySpvStatus(rawStatus, uploadIndex);

        return {
          ...inv,
          spvStatus: (rawStatus as any) || inv.spvStatus,
          spvUploadIndex: uploadIndex,
          spvDownloadId: downloadId,
          spvSentAt: sentAt,
          spvXml: xmlContent,
          spvErrorMessage: spvError,
          resolvedSpvState: state,
          resolvedSpvLabel: label,
          resolvedSpvIndex: uploadIndex,
          resolvedSpvDownloadId: downloadId,
          resolvedSpvDate: sentAt,
          resolvedSpvXml: xmlContent,
          resolvedSpvError: spvError,
        };
      });

      enriched.sort((a, b) => {
        const dateA = a.issueDate || a.createdAt || "";
        const dateB = b.issueDate || b.createdAt || "";
        if (dateA !== dateB) return dateB.localeCompare(dateA);
        return (b.number || 0) - (a.number || 0);
      });

      setInvoices(enriched);
      setLastUpdatedAt(
        new Date().toLocaleTimeString("ro-RO", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        }),
      );
    } catch (err: any) {
      console.error("Eroare la încărcarea facturilor în Portalul Contabil:", err);
      setErrorMsg(
        "Nu s-au putut încărca facturile din baza de date. Verificați conexiunea și reîncercați.",
      );
    } finally {
      setLoading(false);
    }
  }, [db]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const availableYears = useMemo(() => {
    const years = new Set<string>();
    invoices.forEach((inv) => {
      const { year } = getInvoiceYearMonth(inv);
      if (year) years.add(year);
    });
    const currentYear = String(new Date().getFullYear());
    years.add(currentYear);
    return Array.from(years).sort((a, b) => b.localeCompare(a));
  }, [invoices]);

  const filteredInvoices = useMemo(() => {
    const qNorm = normalizeDiacritics(searchQuery).toLowerCase().trim();
    return invoices.filter((inv) => {
      if (companyFilter !== "all" && inv.moduleType !== companyFilter) {
        return false;
      }
      const { year, month } = getInvoiceYearMonth(inv);
      if (yearFilter !== "all" && year !== yearFilter) {
        return false;
      }
      if (monthFilter !== "all" && month !== monthFilter) {
        return false;
      }
      if (spvFilter === "sent" && inv.resolvedSpvState !== "sent") {
        return false;
      }
      if (spvFilter === "not_sent" && inv.resolvedSpvState === "sent") {
        return false;
      }
      if (qNorm) {
        const haystack = normalizeDiacritics(
          [
            inv.invoiceNumberFormatted,
            inv.series,
            String(inv.number || ""),
            inv.clientName,
            inv.clientCuiOrCnp,
            inv.supplier?.name,
            inv.resolvedSpvIndex || "",
            inv.resolvedSpvLabel,
            inv.linkedOrderNumber || "",
          ].join(" "),
        ).toLowerCase();
        if (!haystack.includes(qNorm)) {
          return false;
        }
      }
      return true;
    });
  }, [invoices, companyFilter, yearFilter, monthFilter, spvFilter, searchQuery]);

  const stats = useMemo(() => {
    let totalAll = 0;
    let opticalCount = 0;
    let opticalTotal = 0;
    let opticalVat = 0;
    let medicalCount = 0;
    let medicalTotal = 0;
    let spvSentCount = 0;
    let spvSentTotal = 0;

    filteredInvoices.forEach((inv) => {
      const val = inv.status === "anulata" ? 0 : Number(inv.grandTotal || 0);
      const vat = inv.status === "anulata" ? 0 : Number(inv.totalVat || 0);
      totalAll = roundMoney(totalAll + val);
      if (inv.moduleType === "optical") {
        opticalCount += 1;
        opticalTotal = roundMoney(opticalTotal + val);
        opticalVat = roundMoney(opticalVat + vat);
      } else {
        medicalCount += 1;
        medicalTotal = roundMoney(medicalTotal + val);
      }
      if (inv.resolvedSpvState === "sent") {
        spvSentCount += 1;
        spvSentTotal = roundMoney(spvSentTotal + val);
      }
    });

    return {
      totalCount: filteredInvoices.length,
      totalAll,
      opticalCount,
      opticalTotal,
      opticalVat,
      medicalCount,
      medicalTotal,
      spvSentCount,
      spvSentTotal,
    };
  }, [filteredInvoices]);

  const handleDownloadPdf = (inv: EnrichedInvoice, shouldDownload: boolean) => {
    generateInvoicePdf(inv, triggerPdfPrint, {
      shouldDownload,
      logoUrl: clinicConfig?.logoUrl,
    });
  };

  const handleDownloadSpvFile = (inv: EnrichedInvoice) => {
    if (inv.resolvedSpvXml && inv.resolvedSpvXml.trim().length > 0) {
      const blob = new Blob([inv.resolvedSpvXml], {
        type: "application/xml;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const safeNo = (inv.invoiceNumberFormatted || inv.id || "factura").replace(
        /[^a-zA-Z0-9_-]+/g,
        "_",
      );
      link.href = url;
      link.download = `eFactura_SPV_${safeNo}${inv.resolvedSpvIndex ? `_${inv.resolvedSpvIndex}` : ""}.xml`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return;
    }

    // Fallback: download invoice PDF with embedded e-Factura SPV submission badge/index
    generateInvoicePdf(inv, triggerPdfPrint, {
      shouldDownload: true,
      logoUrl: clinicConfig?.logoUrl,
    });
  };

  const buildPeriodLabel = () => {
    const parts: string[] = [];
    if (companyFilter === "optical") parts.push("Opticenter_Style");
    else if (companyFilter === "medical") parts.push("Optinoe_Oftalmo");
    else parts.push("Toate_Firmele");
    if (yearFilter !== "all") parts.push(yearFilter);
    if (monthFilter !== "all") {
      const mIdx = parseInt(monthFilter, 10) - 1;
      parts.push(MONTHS_RO[mIdx] || monthFilter);
    }
    return parts.join("_");
  };

  const handleExportCsv = (onlySpv: boolean) => {
    const list = onlySpv
      ? filteredInvoices.filter((inv) => inv.resolvedSpvState === "sent")
      : filteredInvoices;
    if (list.length === 0) return;

    const headers = [
      "Firma Emitenta",
      "CIF Firma",
      "Tip Activitate",
      "Serie si Numar",
      "Data Emiterii",
      "Data Scadenta",
      "Client",
      "CUI / CNP Client",
      "Metoda Plata",
      "Total fara TVA (RON)",
      "TVA (RON)",
      "Total General (RON)",
      "Status Factura",
      "Status SPV",
      "Index Incarcare SPV",
      "Data Transmitere SPV",
    ];

    const rows = list.map((inv) => [
      inv.supplier?.name || INVOICE_SUPPLIERS[inv.moduleType].name,
      inv.supplier?.cif || INVOICE_SUPPLIERS[inv.moduleType].cif,
      inv.moduleType === "optical" ? "Ochelari (Opticenter Style)" : "Consultatii (Optinoe Oftalmo)",
      inv.invoiceNumberFormatted,
      inv.issueDate,
      inv.dueDate,
      inv.clientName,
      inv.clientCuiOrCnp || "-",
      inv.paymentMethod,
      formatMoney(inv.subtotalNet),
      formatMoney(inv.totalVat),
      formatMoney(inv.grandTotal),
      inv.status === "incasata"
        ? "Incasata"
        : inv.status === "anulata"
          ? "Anulata"
          : "Emisa",
      inv.resolvedSpvLabel,
      inv.resolvedSpvIndex || "-",
      inv.resolvedSpvDate ? formatDateRo(inv.resolvedSpvDate) : "-",
    ]);

    const csvContent =
      "\uFEFF" +
      [
        headers.map(escapeCsvField).join(","),
        ...rows.map((r) => r.map(escapeCsvField).join(",")),
      ].join("\n");

    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${onlySpv ? "Borderou_SPV" : "Borderou_Facturi"}_${buildPeriodLabel()}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleBatchDownloadSpv = async () => {
    const spvList = filteredInvoices.filter((inv) => inv.resolvedSpvState === "sent");
    if (spvList.length === 0 || downloadingBatch) return;
    setDownloadingBatch(true);
    try {
      for (let i = 0; i < spvList.length; i++) {
        handleDownloadSpvFile(spvList[i]);
        if (i < spvList.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 260));
        }
      }
    } finally {
      setDownloadingBatch(false);
    }
  };

  const resetFilters = () => {
    setCompanyFilter("all");
    setYearFilter("all");
    setMonthFilter("all");
    setSpvFilter("all");
    setSearchQuery("");
  };

  const hasActiveFilters =
    companyFilter !== "all" ||
    yearFilter !== "all" ||
    monthFilter !== "all" ||
    spvFilter !== "all" ||
    searchQuery.trim() !== "";

  return (
    <div className={darkMode ? "dark" : ""}>
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 transition-colors">
        {/* Top Bar */}
        <header className="sticky top-0 z-30 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-teal-600 text-white flex items-center justify-center shadow-sm">
                <Receipt className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h1 className="text-base sm:text-lg font-extrabold tracking-tight text-slate-900 dark:text-white">
                    Portal Facturare — Contabilitate
                  </h1>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider bg-teal-50 dark:bg-teal-900/30 text-teal-700 dark:text-teal-300 border border-teal-200 dark:border-teal-800">
                    <ShieldCheck className="w-3 h-3" />
                    Doar citire & descărcare
                  </span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  OPTICENTER STYLE S.R.L. &amp; OPTINOE OFTALMO NEGREANU S.R.L.
                  {profile.email ? ` • ${profile.email}` : ""}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={loadData}
                disabled={loading}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors cursor-pointer disabled:opacity-50"
                title="Reîncarcă facturile și statusurile SPV"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
                <span className="hidden sm:inline">Actualizează</span>
              </button>

              <button
                type="button"
                onClick={() => setDarkMode((prev) => !prev)}
                className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition-colors cursor-pointer"
                title={darkMode ? "Mod luminos" : "Mod întunecat"}
              >
                {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              </button>

              <button
                type="button"
                onClick={onSignOut}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-rose-600 hover:bg-rose-700 text-white shadow-sm transition-colors cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                Deconectare
              </button>
            </div>
          </div>
        </header>

        <main className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-5">
          {/* Summary KPI Cards */}
          <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 shadow-xs">
              <div className="flex items-center justify-between text-xs font-semibold text-slate-500 dark:text-slate-400">
                <span>Total Facturi (selecție)</span>
                <FileText className="w-4 h-4 text-slate-400" />
              </div>
              <div className="mt-2 flex items-baseline justify-between">
                <span className="text-2xl font-extrabold text-slate-900 dark:text-white">
                  {stats.totalCount}
                </span>
                <span className="text-sm font-bold text-slate-700 dark:text-slate-300">
                  {formatMoney(stats.totalAll)} RON
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-400">
                {lastUpdatedAt ? `Actualizat la ${lastUpdatedAt}` : "Se încarcă..."}
              </p>
            </div>

            <div className="rounded-2xl bg-white dark:bg-slate-900 border border-indigo-200/80 dark:border-indigo-900/60 p-4 shadow-xs">
              <div className="flex items-center justify-between text-xs font-semibold text-indigo-700 dark:text-indigo-300">
                <span>OPTICENTER STYLE S.R.L.</span>
                <Building2 className="w-4 h-4 text-indigo-500" />
              </div>
              <div className="mt-2 flex items-baseline justify-between">
                <span className="text-2xl font-extrabold text-slate-900 dark:text-white">
                  {stats.opticalCount}
                </span>
                <span className="text-sm font-bold text-indigo-700 dark:text-indigo-300">
                  {formatMoney(stats.opticalTotal)} RON
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                CIF RO47605610 • TVA: {formatMoney(stats.opticalVat)} RON
              </p>
            </div>

            <div className="rounded-2xl bg-white dark:bg-slate-900 border border-emerald-200/80 dark:border-emerald-900/60 p-4 shadow-xs">
              <div className="flex items-center justify-between text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                <span>OPTINOE OFTALMO NEGREANU</span>
                <Building2 className="w-4 h-4 text-emerald-500" />
              </div>
              <div className="mt-2 flex items-baseline justify-between">
                <span className="text-2xl font-extrabold text-slate-900 dark:text-white">
                  {stats.medicalCount}
                </span>
                <span className="text-sm font-bold text-emerald-700 dark:text-emerald-300">
                  {formatMoney(stats.medicalTotal)} RON
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                CIF 39902033 • Neplătitor TVA
              </p>
            </div>

            <div className="rounded-2xl bg-white dark:bg-slate-900 border border-teal-200/80 dark:border-teal-900/60 p-4 shadow-xs">
              <div className="flex items-center justify-between text-xs font-semibold text-teal-700 dark:text-teal-300">
                <span>Trimise la ANAF SPV</span>
                <CheckCircle2 className="w-4 h-4 text-teal-500" />
              </div>
              <div className="mt-2 flex items-baseline justify-between">
                <span className="text-2xl font-extrabold text-slate-900 dark:text-white">
                  {stats.spvSentCount}
                </span>
                <span className="text-sm font-bold text-teal-700 dark:text-teal-300">
                  {formatMoney(stats.spvSentTotal)} RON
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                din {stats.totalCount} facturi în perioada selectată
              </p>
            </div>
          </section>

          {/* Filters & Export Bar */}
          <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 shadow-xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              {/* Company Switcher */}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setCompanyFilter("all")}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
                    companyFilter === "all"
                      ? "bg-slate-900 dark:bg-white text-white dark:text-slate-900"
                      : "bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700"
                  }`}
                >
                  Toate firmele
                </button>
                <button
                  type="button"
                  onClick={() => setCompanyFilter("optical")}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
                    companyFilter === "optical"
                      ? "bg-indigo-600 text-white"
                      : "bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/50"
                  }`}
                >
                  OPTICENTER STYLE S.R.L.
                </button>
                <button
                  type="button"
                  onClick={() => setCompanyFilter("medical")}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
                    companyFilter === "medical"
                      ? "bg-emerald-600 text-white"
                      : "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50"
                  }`}
                >
                  OPTINOE OFTALMO NEGREANU S.R.L.
                </button>
              </div>

              {/* Bulk Downloads */}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleExportCsv(false)}
                  disabled={filteredInvoices.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                  Export CSV ({filteredInvoices.length})
                </button>

                <button
                  type="button"
                  onClick={() => handleExportCsv(true)}
                  disabled={stats.spvSentCount === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/40 hover:bg-teal-100 dark:hover:bg-teal-900/60 text-teal-800 dark:text-teal-200 disabled:opacity-40 cursor-pointer"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  Borderou SPV ({stats.spvSentCount})
                </button>

                <button
                  type="button"
                  onClick={handleBatchDownloadSpv}
                  disabled={stats.spvSentCount === 0 || downloadingBatch}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-teal-600 hover:bg-teal-700 text-white shadow-xs disabled:opacity-40 cursor-pointer"
                  title="Descarcă toate facturile trimise la SPV din perioada filtrată"
                >
                  <Download className="w-3.5 h-3.5" />
                  {downloadingBatch
                    ? "Se descarcă..."
                    : `Descarcă trimise SPV (${stats.spvSentCount})`}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3">
              {/* Year Filter */}
              <div className="lg:col-span-2">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                  An
                </label>
                <div className="relative">
                  <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <select
                    value={yearFilter}
                    onChange={(e) => setYearFilter(e.target.value)}
                    className="w-full pl-8 pr-3 py-2 rounded-xl text-xs font-semibold border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100 outline-none focus:ring-2 focus:ring-teal-500"
                  >
                    <option value="all">Toți anii</option>
                    {availableYears.map((yr) => (
                      <option key={yr} value={yr}>
                        {yr}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Month Filter */}
              <div className="lg:col-span-3">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                  Lună
                </label>
                <select
                  value={monthFilter}
                  onChange={(e) => setMonthFilter(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl text-xs font-semibold border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100 outline-none focus:ring-2 focus:ring-teal-500"
                >
                  <option value="all">Toate lunile</option>
                  {MONTHS_RO.map((monthName, idx) => {
                    const code = String(idx + 1).padStart(2, "0");
                    return (
                      <option key={code} value={code}>
                        {code} — {monthName}
                      </option>
                    );
                  })}
                </select>
              </div>

              {/* SPV Status Filter */}
              <div className="lg:col-span-3">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                  Status ANAF SPV
                </label>
                <div className="relative">
                  <Filter className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <select
                    value={spvFilter}
                    onChange={(e) => setSpvFilter(e.target.value as any)}
                    className="w-full pl-8 pr-3 py-2 rounded-xl text-xs font-semibold border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100 outline-none focus:ring-2 focus:ring-teal-500"
                  >
                    <option value="all">Toate facturile</option>
                    <option value="sent">Doar trimise la SPV</option>
                    <option value="not_sent">Doar netrimise la SPV</option>
                  </select>
                </div>
              </div>

              {/* Search */}
              <div className="lg:col-span-4">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                  Căutare rapidă
                </label>
                <div className="relative flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Nr. factură, client, CUI/CNP, index SPV..."
                      className="w-full pl-8 pr-3 py-2 rounded-xl text-xs border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100 outline-none focus:ring-2 focus:ring-teal-500"
                    />
                  </div>
                  {hasActiveFilters && (
                    <button
                      type="button"
                      onClick={resetFilters}
                      className="px-2.5 py-2 rounded-xl text-xs font-bold text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer shrink-0"
                    >
                      Resetează
                    </button>
                  )}
                </div>
              </div>
            </div>
          </section>

          {errorMsg && (
            <div className="rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-4 py-3 text-xs font-semibold text-rose-700 dark:text-rose-300">
              {errorMsg}
            </div>
          )}

          {spvNotice && (
            <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-4 py-2.5 text-xs text-amber-800 dark:text-amber-200">
              {spvNotice}
            </div>
          )}

          {/* Invoices Table */}
          <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
            {loading ? (
              <div className="py-16 text-center text-sm text-slate-500 dark:text-slate-400">
                <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2 text-teal-600" />
                Se încarcă facturile și statusurile ANAF SPV...
              </div>
            ) : filteredInvoices.length === 0 ? (
              <div className="py-16 px-4 text-center">
                <Receipt className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto mb-2" />
                <p className="text-sm font-bold text-slate-700 dark:text-slate-200">
                  Nu au fost găsite facturi pentru filtrele selectate.
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Încercați să schimbați firma, anul, luna sau filtrul SPV.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/60 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      <th className="py-3 px-4">Factură &amp; Dată</th>
                      <th className="py-3 px-4">Firmă Emitentă</th>
                      <th className="py-3 px-4">Client</th>
                      <th className="py-3 px-4 text-right">Valoare (RON)</th>
                      <th className="py-3 px-4">Status Factură</th>
                      <th className="py-3 px-4">Status ANAF SPV</th>
                      <th className="py-3 px-4 text-right">Descărcare</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                    {filteredInvoices.map((inv) => {
                      const isOptical = inv.moduleType === "optical";
                      return (
                        <tr
                          key={`${inv.sourceDb}-${inv.id || inv.invoiceNumberFormatted}`}
                          className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                        >
                          <td className="py-3 px-4 whitespace-nowrap">
                            <div className="font-extrabold text-slate-900 dark:text-white">
                              {inv.invoiceNumberFormatted}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              Emisă: {formatDateRo(inv.issueDate)}
                            </div>
                          </td>

                          <td className="py-3 px-4">
                            <span
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold ${
                                isOptical
                                  ? "bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800"
                                  : "bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800"
                              }`}
                            >
                              {isOptical
                                ? "OPTICENTER STYLE"
                                : "OPTINOE OFTALMO"}
                            </span>
                            <div className="text-[10px] text-slate-400 mt-0.5">
                              CIF {inv.supplier?.cif || INVOICE_SUPPLIERS[inv.moduleType].cif}
                            </div>
                          </td>

                          <td className="py-3 px-4 max-w-[220px]">
                            <div className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                              {inv.clientName || "-"}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                              {inv.clientCuiOrCnp
                                ? `${inv.clientType === "pj" ? "CUI" : "CNP"}: ${inv.clientCuiOrCnp}`
                                : inv.clientType === "pj"
                                  ? "Persoană Juridică"
                                  : "Persoană Fizică"}
                            </div>
                          </td>

                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <div className="font-extrabold text-slate-900 dark:text-white">
                              {formatMoney(inv.grandTotal)} RON
                            </div>
                            <div className="text-[10px] text-slate-500 dark:text-slate-400">
                              Net: {formatMoney(inv.subtotalNet)} • TVA: {formatMoney(inv.totalVat)}
                            </div>
                          </td>

                          <td className="py-3 px-4 whitespace-nowrap">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold ${
                                inv.status === "incasata"
                                  ? "bg-emerald-100 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-300"
                                  : inv.status === "anulata"
                                    ? "bg-rose-100 dark:bg-rose-900/40 text-rose-800 dark:text-rose-300"
                                    : "bg-blue-100 dark:bg-blue-900/40 text-blue-800 dark:text-blue-300"
                              }`}
                            >
                              {inv.status === "incasata"
                                ? "Încasată"
                                : inv.status === "anulata"
                                  ? "Anulată"
                                  : "Emisă"}
                            </span>
                            <div className="text-[10px] text-slate-400 mt-0.5">
                              {inv.paymentMethod}
                            </div>
                          </td>

                          <td className="py-3 px-4 whitespace-nowrap">
                            {inv.resolvedSpvState === "sent" ? (
                              <div>
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-teal-100 dark:bg-teal-900/50 text-teal-800 dark:text-teal-200 border border-teal-200 dark:border-teal-800">
                                  <CheckCircle2 className="w-3 h-3" />
                                  {inv.resolvedSpvLabel}
                                </span>
                                {(inv.resolvedSpvIndex || inv.resolvedSpvDate) && (
                                  <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                                    {inv.resolvedSpvIndex
                                      ? `Index: ${inv.resolvedSpvIndex}`
                                      : ""}
                                    {inv.resolvedSpvIndex && inv.resolvedSpvDate
                                      ? " • "
                                      : ""}
                                    {inv.resolvedSpvDate
                                      ? formatDateRo(inv.resolvedSpvDate)
                                      : ""}
                                  </div>
                                )}
                              </div>
                            ) : inv.resolvedSpvState === "processing" ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300">
                                <Clock className="w-3 h-3" />
                                {inv.resolvedSpvLabel}
                              </span>
                            ) : inv.resolvedSpvState === "error" ? (
                              <div>
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-rose-100 dark:bg-rose-900/40 text-rose-800 dark:text-rose-300">
                                  <XCircle className="w-3 h-3" />
                                  {inv.resolvedSpvLabel}
                                </span>
                                {inv.resolvedSpvError && (
                                  <div className="text-[10px] text-rose-600 dark:text-rose-400 mt-0.5 max-w-[180px] truncate">
                                    {inv.resolvedSpvError}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">
                                Netrimisă la SPV
                              </span>
                            )}
                          </td>

                          <td className="py-3 px-4 whitespace-nowrap text-right">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => handleDownloadPdf(inv, false)}
                                className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                                title="Previzualizează PDF"
                              >
                                <Eye className="w-3.5 h-3.5" />
                              </button>

                              <button
                                type="button"
                                onClick={() => handleDownloadPdf(inv, true)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-slate-900 dark:bg-slate-700 hover:bg-slate-800 dark:hover:bg-slate-600 text-white transition-colors cursor-pointer"
                                title="Descarcă factura PDF"
                              >
                                <Download className="w-3.5 h-3.5" />
                                PDF
                              </button>

                              {inv.resolvedSpvState === "sent" && (
                                <button
                                  type="button"
                                  onClick={() => handleDownloadSpvFile(inv)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-teal-600 hover:bg-teal-700 text-white transition-colors cursor-pointer"
                                  title={
                                    inv.resolvedSpvXml
                                      ? "Descarcă fișier XML e-Factura SPV"
                                      : "Descarcă factura PDF cu confirmare SPV"
                                  }
                                >
                                  {inv.resolvedSpvXml ? (
                                    <FileCode2 className="w-3.5 h-3.5" />
                                  ) : (
                                    <Download className="w-3.5 h-3.5" />
                                  )}
                                  SPV
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </main>
      </div>
    </div>
  );
};
