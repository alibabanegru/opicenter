import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Archive,
  CheckCircle2,
  Clock,
  Code2,
  Download,
  Lock,
  RefreshCw,
  Search,
  Shield,
  Trash2,
  XCircle,
} from "lucide-react";
import jsPDF from "jspdf";
import { collection, deleteDoc, doc, getDocs, limit, query, setDoc } from "firebase/firestore";
import { auth, db } from "../firebase";
import { cn } from "../appConstants";
import {
  INVOICE_SUPPLIERS,
  formatMoney,
  generateInvoicePdf,
  type InvoiceRecord,
} from "../services/invoiceService";
import { buildUblXmlFromInvoiceRecord } from "../services/ublXmlService";

interface BackendMonitoringRecord {
  id: string;
  source: "optical_facturare";
  companyName: string;
  companyCui: string;
  companyCuiNormalized: string;
  series: string;
  number: number;
  formattedNumber: string;
  documentType: "standard" | "storno";
  issueDate: string;
  grandTotal: number;
  totalVat: number;
  clientName: string;
  fiscalStatus: "emisa" | "incasata" | "storno" | "anulata" | "ciorna";
  anafStatus:
    | "neconfigurat"
    | "netrimisa"
    | "in_procesare"
    | "acceptata"
    | "respinsa"
    | "eroare";
  uploadIndex: string | null;
  lastCheckedAt: string | null;
  validationMessages: string[];
  hasXml: boolean;
  hasAnafArchive: boolean;
  anafArchiveAvailable: boolean;
  storageXmlPath: string | null;
}

interface UnifiedMonitoringRow {
  key: string;
  id: string;
  source: "primary" | "optical_facturare";
  companyName: string;
  companyCui: string;
  companyCuiNormalized: string;
  series: string;
  formattedNumber: string;
  documentType: "standard" | "storno";
  issueDate: string;
  clientName: string;
  grandTotal: number;
  totalVat: number;
  fiscalStatus: "emisa" | "incasata" | "storno" | "anulata" | "ciorna";
  anafStatus:
    | "neconfigurat"
    | "netrimisa"
    | "in_procesare"
    | "acceptata"
    | "respinsa"
    | "eroare";
  uploadIndex: string | null;
  lastCheckedAt: string | null;
  validationMessages: string[];
  hasAnafArchive: boolean;
  anafArchiveAvailable: boolean;
  sortTimestamp: string;
  primaryRecord?: InvoiceRecord;
}

export interface InvoiceMonitoringPanelProps {
  darkMode: boolean;
  primaryInvoices?: InvoiceRecord[];
  logoUrl?: string;
  triggerPdfPrint?: (doc: jsPDF, filename?: string, shouldDownload?: boolean) => void;
  onRefreshPrimary?: () => void | Promise<void>;
  onDeletePrimaryInvoice?: (inv: InvoiceRecord) => Promise<void>;
  compactHeader?: boolean;
}

const normalizeCui = (cui?: string) => (cui || "").replace(/^RO/i, "").replace(/\D/g, "");

const formatDateTimeRo = (iso: string | null | undefined) => {
  if (!iso) return "Neverificat";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString("ro-RO", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
};

const formatDateRo = (iso: string) => {
  if (!iso) return "—";
  if (/^\d{4}-\d{2}-\d{2}/.test(iso)) {
    return iso.slice(0, 10).split("-").reverse().join(".");
  }
  return iso;
};

export const InvoiceMonitoringPanel: React.FC<InvoiceMonitoringPanelProps> = ({
  darkMode,
  primaryInvoices,
  logoUrl,
  triggerPdfPrint,
  onRefreshPrimary,
  onDeletePrimaryInvoice,
  compactHeader = false,
}) => {
  const [backendRecords, setBackendRecords] = useState<BackendMonitoringRecord[]>([]);
  const [loadedPrimaryInvoices, setLoadedPrimaryInvoices] = useState<InvoiceRecord[]>([]);
  const [anafConfigured, setAnafConfigured] = useState<boolean>(false);
  const [anafStatusLabel, setAnafStatusLabel] = useState<string>("ANAF neconfigurat");
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);

  // Filters
  const [companyFilter, setCompanyFilter] = useState<"all" | "optinoe" | "opticenter">("all");
  const [fiscalFilter, setFiscalFilter] = useState<string>("all");
  const [anafFilter, setAnafFilter] = useState<string>("all");
  const [search, setSearch] = useState<string>("");

  const shouldLoadPrimaryLocally = primaryInvoices === undefined;

  const fetchMonitoring = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const currentUser = auth.currentUser;
      if (!currentUser) {
        setLoading(false);
        return;
      }

      const tasks: Promise<void>[] = [];

      // When rendered outside InvoiceModal (e.g. Admin Settings -> Integrare ANAF),
      // load emitted invoices from primary Firestore so both Optinoe & Opticenter invoices appear.
      if (shouldLoadPrimaryLocally) {
        tasks.push(
          getDocs(query(collection(db, "invoices"), limit(500)))
            .then((snap) => {
              const list: InvoiceRecord[] = snap.docs.map((d) => ({
                id: d.id,
                ...(d.data() as InvoiceRecord),
              }));
              setLoadedPrimaryInvoices(list);
            })
            .catch((err) => {
              console.warn("Could not load primary invoices for monitoring:", err);
            }),
        );
      }

      tasks.push(
        (async () => {
          const idToken = await currentUser.getIdToken();
          const resp = await fetch("/api/invoice/monitoring", {
            method: "GET",
            cache: "no-store",
            headers: {
              Accept: "application/json",
              "X-Clinic-App": "1",
              Authorization: `Bearer ${idToken}`,
            },
          });
          const payload = await resp.json().catch(() => null);
          if (resp.ok && payload?.success) {
            setBackendRecords(Array.isArray(payload.records) ? payload.records : []);
            setAnafConfigured(Boolean(payload.anafConfigured));
            setAnafStatusLabel(payload.anafStatusLabel || "ANAF neconfigurat");
          } else if (resp.status !== 403 && payload?.error) {
            setErrorMsg(payload.error);
          }
        })(),
      );

      await Promise.all(tasks);
    } catch {
      setErrorMsg("Nu s-au putut încărca datele suplimentare de monitorizare ANAF.");
    } finally {
      setLoading(false);
    }
  }, [shouldLoadPrimaryLocally]);

  useEffect(() => {
    void fetchMonitoring();
  }, [fetchMonitoring]);

  const effectivePrimaryInvoices = useMemo(
    () => (primaryInvoices !== undefined ? primaryInvoices : loadedPrimaryInvoices),
    [primaryInvoices, loadedPrimaryInvoices],
  );

  // Merge optical-facturare records + existing primary invoices without dropping any emitted invoice
  const rows = useMemo<UnifiedMonitoringRow[]>(() => {
    const merged: UnifiedMonitoringRow[] = [];
    const backendSeenNumbers = new Set<string>();
    const seenPrimaryIds = new Set<string>();

    for (const r of backendRecords) {
      const keyNum = `${r.companyCuiNormalized}_${r.formattedNumber.toUpperCase()}`;
      backendSeenNumbers.add(keyNum);
      merged.push({
        key: `optf_${r.id}`,
        id: r.id,
        source: "optical_facturare",
        companyName: r.companyName,
        companyCui: r.companyCui,
        companyCuiNormalized: r.companyCuiNormalized,
        series: r.series,
        formattedNumber: r.formattedNumber,
        documentType: r.documentType,
        issueDate: r.issueDate,
        clientName: r.clientName,
        grandTotal: r.grandTotal,
        totalVat: r.totalVat,
        fiscalStatus: r.fiscalStatus,
        anafStatus: r.anafStatus,
        uploadIndex: r.uploadIndex,
        lastCheckedAt: r.lastCheckedAt,
        validationMessages: r.validationMessages || [],
        hasAnafArchive: r.hasAnafArchive,
        anafArchiveAvailable: r.anafArchiveAvailable,
        sortTimestamp: r.issueDate || "",
      });
    }

    for (let idx = 0; idx < effectivePrimaryInvoices.length; idx++) {
      const inv = effectivePrimaryInvoices[idx];
      const rawCui =
        inv.supplier?.cif ||
        (inv.supplier as any)?.cui ||
        (inv.moduleType === "medical"
          ? "39902033"
          : inv.moduleType === "optical"
            ? "RO47605610"
            : "");
      const cuiNorm = normalizeCui(rawCui);
      const formatted = (inv.invoiceNumberFormatted || `${inv.series || ""}${inv.number || ""}`).trim();
      const keyNum = `${cuiNorm}_${formatted.toUpperCase()}`;
      // Skip only if the exact same CUI + number is already loaded from optical-facturare
      if (backendSeenNumbers.has(keyNum)) continue;
      if (inv.id) {
        if (seenPrimaryIds.has(inv.id)) continue;
        seenPrimaryIds.add(inv.id);
      }

      const fiscalStatus: UnifiedMonitoringRow["fiscalStatus"] =
        inv.status === "anulata"
          ? "anulata"
          : inv.documentType === "storno"
            ? "storno"
            : inv.status === "incasata"
              ? "incasata"
              : "emisa";

      const rawSpv = String(inv.spvStatus || "").toLowerCase();
      const anafStatus: UnifiedMonitoringRow["anafStatus"] =
        rawSpv === "ok" || rawSpv === "validat" || rawSpv === "accepted"
          ? "acceptata"
          : rawSpv === "nok" || rawSpv === "respins" || rawSpv === "rejected"
            ? "respinsa"
            : rawSpv === "sent" || rawSpv === "uploaded" || rawSpv === "processing"
              ? "in_procesare"
              : rawSpv === "error"
                ? "eroare"
                : anafConfigured
                  ? "netrimisa"
                  : "neconfigurat";

      const msgs: string[] = [];
      if (inv.spvErrorMessage) msgs.push(inv.spvErrorMessage);

      const fallbackCompanyName =
        inv.supplier?.name ||
        (inv.moduleType === "medical"
          ? "OPTINOE OFTALMO NEGREANU S.R.L."
          : inv.moduleType === "optical"
            ? "OPTICENTER STYLE S.R.L."
            : "—");

      merged.push({
        key: `prim_${inv.id || `${formatted}_${idx}`}`,
        id: inv.id || formatted,
        source: "primary",
        companyName: fallbackCompanyName,
        companyCui: rawCui || "—",
        companyCuiNormalized: cuiNorm,
        series: inv.series || "",
        formattedNumber: formatted,
        documentType: inv.documentType === "storno" ? "storno" : "standard",
        issueDate: inv.issueDate || "",
        clientName: inv.clientName || "",
        grandTotal: Number(inv.grandTotal) || 0,
        totalVat: Number(inv.totalVat) || 0,
        fiscalStatus,
        anafStatus,
        uploadIndex: inv.spvUploadIndex || null,
        lastCheckedAt: inv.spvLastCheckedAt || inv.spvSentAt || null,
        validationMessages: msgs,
        hasAnafArchive: Boolean(inv.anafArchiveAvailable || inv.spvDownloadId),
        anafArchiveAvailable: Boolean(inv.anafArchiveAvailable),
        sortTimestamp: inv.createdAt || inv.updatedAt || inv.issueDate || "",
        primaryRecord: inv,
      });
    }

    return merged.sort((a, b) => {
      const dateDiff = String(b.issueDate || "").localeCompare(String(a.issueDate || ""));
      if (dateDiff !== 0) return dateDiff;
      const tsDiff = String(b.sortTimestamp || "").localeCompare(String(a.sortTimestamp || ""));
      if (tsDiff !== 0) return tsDiff;
      return String(b.formattedNumber || "").localeCompare(String(a.formattedNumber || ""));
    });
  }, [backendRecords, effectivePrimaryInvoices, anafConfigured]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (companyFilter === "optinoe" && r.companyCuiNormalized !== "39902033") return false;
      if (companyFilter === "opticenter" && r.companyCuiNormalized !== "47605610") return false;
      if (fiscalFilter !== "all" && r.fiscalStatus !== fiscalFilter) return false;
      if (anafFilter !== "all" && r.anafStatus !== anafFilter) return false;
      if (!q) return true;
      return (
        r.formattedNumber.toLowerCase().includes(q) ||
        r.companyName.toLowerCase().includes(q) ||
        r.companyCui.toLowerCase().includes(q) ||
        r.clientName.toLowerCase().includes(q) ||
        (r.uploadIndex || "").toLowerCase().includes(q)
      );
    });
  }, [rows, companyFilter, fiscalFilter, anafFilter, search]);

  const handleDownloadPdf = (row: UnifiedMonitoringRow) => {
    setDownloadNotice(null);
    if (!row.primaryRecord) {
      setDownloadNotice(
        `Factura ${row.formattedNumber} nu are datele PDF locale; descărcați XML-ul arhivat sau accesați factura din istoricul principal.`,
      );
      return;
    }
    const printer =
      triggerPdfPrint ||
      ((pdfDoc: jsPDF, filename?: string) => {
        pdfDoc.save(filename || `Factura_${row.formattedNumber}.pdf`);
      });
    generateInvoicePdf(row.primaryRecord, printer, {
      shouldDownload: true,
      logoUrl,
    });
  };

  const handleDownloadXml = async (row: UnifiedMonitoringRow) => {
    setDownloadNotice(null);
    if (row.source === "primary" && row.primaryRecord) {
      if (row.primaryRecord.spvXml) {
        const blob = new Blob([row.primaryRecord.spvXml], {
          type: "application/xml;charset=utf-8",
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `eFactura_${row.formattedNumber.replace(/[^A-Za-z0-9_-]/g, "_")}.xml`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        return;
      }

      const generated = buildUblXmlFromInvoiceRecord(row.primaryRecord);
      if (!generated.xml) {
        setDownloadNotice(`Nu s-a putut genera XML RO_CIUS pentru ${row.formattedNumber}.`);
        return;
      }
      const blob = new Blob([generated.xml], { type: "application/xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `eFactura_UBL21_${row.formattedNumber.replace(/[^A-Za-z0-9_-]/g, "_")}.xml`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      return;
    }

    try {
      const currentUser = auth.currentUser;
      if (!currentUser) return;
      const idToken = await currentUser.getIdToken();
      const resp = await fetch(
        `/api/invoice/archive-download?source=invoice&artifact=xml&docId=${encodeURIComponent(row.id)}`,
        {
          headers: { Authorization: `Bearer ${idToken}`, "X-Clinic-App": "1" },
        },
      );
      if (!resp.ok) {
        const errPayload = await resp.json().catch(() => null);
        setDownloadNotice(errPayload?.error || "XML indisponibil pentru acest document.");
        return;
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `eFactura_${row.formattedNumber.replace(/[^A-Za-z0-9_-]/g, "_")}.xml`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setDownloadNotice("Eroare la descărcarea fișierului XML.");
    }
  };

  const handleDownloadAnafArchive = async (row: UnifiedMonitoringRow) => {
    setDownloadNotice(null);
    if (!row.anafArchiveAvailable) {
      setDownloadNotice(
        `Arhiva originală ANAF (ZIP semnat) pentru ${row.formattedNumber} nu este disponibilă încă (${anafStatusLabel}).`,
      );
      return;
    }
    try {
      const currentUser = auth.currentUser;
      if (!currentUser) return;
      const idToken = await currentUser.getIdToken();
      const resp = await fetch(
        `/api/invoice/archive-download?source=invoice&artifact=anaf_archive&docId=${encodeURIComponent(row.id)}`,
        {
          headers: { Authorization: `Bearer ${idToken}`, "X-Clinic-App": "1" },
        },
      );
      if (!resp.ok) {
        const errPayload = await resp.json().catch(() => null);
        setDownloadNotice(
          errPayload?.error || "Arhiva originală ANAF nu este disponibilă încă.",
        );
        return;
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `ANAF_Arhiva_${row.formattedNumber.replace(/[^A-Za-z0-9_-]/g, "_")}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setDownloadNotice("Eroare la descărcarea arhivei originale ANAF.");
    }
  };

  const canTemporarilyDeleteRow = (row: UnifiedMonitoringRow) => {
    if (anafConfigured) return false;
    if (row.source !== "primary" || !row.primaryRecord?.id) return false;
    if (row.uploadIndex) return false;
    if (row.anafStatus === "acceptata" || row.anafStatus === "in_procesare") return false;
    return true;
  };

  const handleDeleteRow = async (row: UnifiedMonitoringRow) => {
    if (!canTemporarilyDeleteRow(row) || !row.primaryRecord?.id) return;
    const inv = row.primaryRecord;
    setDeletingKey(row.key);
    setDownloadNotice(null);
    setErrorMsg(null);
    try {
      if (onDeletePrimaryInvoice) {
        await onDeletePrimaryInvoice(inv);
      } else {
        await deleteDoc(doc(db, "invoices", inv.id));
        const remaining = loadedPrimaryInvoices.filter((item) => item.id !== inv.id);
        setLoadedPrimaryInvoices(remaining);
        try {
          localStorage.setItem("optinoe_invoices_cache_v1", JSON.stringify(remaining.slice(0, 100)));
        } catch {
          // ignore storage quota errors
        }

        // Keep sequential numbering counter synchronized with remaining invoices for this company & series
        const mod = inv.moduleType;
        const sup = INVOICE_SUPPLIERS[mod];
        if (sup) {
          const targetSeries = (inv.series || sup.defaultSeries).trim().toUpperCase();
          const targetCif = normalizeCui(sup.cif);
          const maxRemaining = remaining.reduce((acc, item) => {
            const itemSeries = (item.series || "").trim().toUpperCase();
            if (itemSeries !== targetSeries) return acc;
            const itemCif = normalizeCui(item.supplier?.cif);
            const sameCompany = itemCif ? itemCif === targetCif : item.moduleType === mod;
            return sameCompany ? Math.max(acc, Number(item.number) || 0) : acc;
          }, 0);
          await setDoc(
            doc(db, "clinic_config", `invoice_counter_${mod}`),
            { lastNumber: maxRemaining },
            { merge: true },
          ).catch(() => {});
        }
      }
      setConfirmDeleteKey(null);
      setDownloadNotice(
        `Factura ${row.formattedNumber} a fost ștearsă (mod temporar pre-ANAF). Seria și numerotarea următoare au fost actualizate.`,
      );
    } catch (err) {
      console.error("Failed to delete invoice from monitoring:", err);
      setErrorMsg(`Nu s-a putut șterge factura ${row.formattedNumber}. Încercați din nou.`);
    } finally {
      setDeletingKey(null);
    }
  };

  const renderFiscalBadge = (status: UnifiedMonitoringRow["fiscalStatus"]) => {
    const map = {
      incasata: {
        cls: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200",
        label: "Încasată",
      },
      emisa: {
        cls: "bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-200",
        label: "Emisă",
      },
      storno: {
        cls: "bg-purple-100 text-purple-800 dark:bg-purple-900/50 dark:text-purple-200",
        label: "Storno",
      },
      anulata: {
        cls: "bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200",
        label: "Anulată",
      },
      ciorna: {
        cls: "bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
        label: "Ciornă",
      },
    };
    const item = map[status] || map.emisa;
    return (
      <span
        className={cn(
          "inline-block max-w-[96px] px-1.5 py-0.5 rounded text-[9px] font-black uppercase leading-tight text-center",
          item.cls,
        )}
      >
        {item.label}
      </span>
    );
  };

  const renderAnafBadge = (status: UnifiedMonitoringRow["anafStatus"]) => {
    const map = {
      acceptata: {
        cls: "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
        label: "Acceptată ANAF",
        icon: <CheckCircle2 className="w-2.5 h-2.5 shrink-0" />,
      },
      in_procesare: {
        cls: "bg-sky-500/20 text-sky-700 dark:text-sky-300 border-sky-500/30",
        label: "În procesare",
        icon: <Clock className="w-2.5 h-2.5 shrink-0" />,
      },
      respinsa: {
        cls: "bg-rose-500/20 text-rose-700 dark:bg-rose-900/50 dark:text-rose-300 border-rose-500/30",
        label: "Respinsă ANAF",
        icon: <XCircle className="w-2.5 h-2.5 shrink-0" />,
      },
      eroare: {
        cls: "bg-rose-500/20 text-rose-700 dark:text-rose-300 border-rose-500/30",
        label: "Eroare ANAF",
        icon: <AlertTriangle className="w-2.5 h-2.5 shrink-0" />,
      },
      netrimisa: {
        cls: "bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border-slate-300 dark:border-slate-700",
        label: "Netrimisă ANAF",
        icon: <Clock className="w-2.5 h-2.5 shrink-0" />,
      },
      neconfigurat: {
        cls: "bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30",
        label: "ANAF neconfigurat",
        icon: <Lock className="w-2.5 h-2.5 shrink-0" />,
      },
    };
    const item = map[status] || map.neconfigurat;
    return (
      <span
        className={cn(
          "inline-flex items-center justify-center gap-1 max-w-[96px] px-1.5 py-0.5 rounded border text-[9px] font-bold leading-tight text-center whitespace-normal",
          item.cls,
        )}
      >
        {item.icon}
        <span>{item.label}</span>
      </span>
    );
  };

  return (
    <div
      className={cn(
        compactHeader ? "space-y-4" : "p-6 rounded-3xl border space-y-4",
        !compactHeader &&
          (darkMode ? "bg-slate-900/70 border-slate-800" : "bg-slate-50/70 border-slate-200"),
      )}
    >
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <div
            className={cn(
              "p-2 rounded-xl border shrink-0",
              darkMode
                ? "bg-slate-800 border-slate-700 text-sky-400"
                : "bg-white border-slate-200 text-sky-600",
            )}
          >
            <Activity className="w-5 h-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h5
                className={cn(
                  "font-black text-sm uppercase tracking-wide",
                  darkMode ? "text-slate-100" : "text-slate-900",
                )}
              >
                Monitorizare Facturi &amp; Status ANAF e-Factura
              </h5>
              <span
                className={cn(
                  "px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase",
                  anafConfigured
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : "bg-amber-500/15 text-amber-800 dark:text-amber-300",
                )}
              >
                {anafStatusLabel}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Separare strictă între <strong>Status fiscal</strong> și{" "}
              <strong>Status transmitere ANAF</strong>, cu index încărcare, validări, descărcare PDF,
              XML UBL 2.1 (RO_CIUS) și arhivă originală ANAF.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            if (onRefreshPrimary) void onRefreshPrimary();
            void fetchMonitoring();
          }}
          disabled={loading}
          className={cn(
            "px-3.5 py-2 rounded-xl border text-xs font-bold flex items-center gap-1.5 cursor-pointer shrink-0",
            darkMode
              ? "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
              : "bg-white border-slate-200 text-slate-700 hover:bg-slate-100",
          )}
        >
          <RefreshCw className={cn("w-3.5 h-3.5", loading && "animate-spin")} />
          <span>Reîmprospătează</span>
        </button>
      </div>

      {/* Filters Bar */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
        <select
          value={companyFilter}
          onChange={(e) => setCompanyFilter(e.target.value as any)}
          className={cn(
            "px-3 py-2 rounded-xl border text-xs font-semibold",
            darkMode
              ? "bg-slate-900 border-slate-700 text-slate-100"
              : "bg-white border-slate-200 text-slate-800",
          )}
        >
          <option value="all">Toate societățile (OFT + OPT)</option>
          <option value="optinoe">Optinoe Oftalmo Negreanu (CUI 39902033)</option>
          <option value="opticenter">Opticenter Style (CUI RO47605610)</option>
        </select>

        <select
          value={fiscalFilter}
          onChange={(e) => setFiscalFilter(e.target.value)}
          className={cn(
            "px-3 py-2 rounded-xl border text-xs font-semibold",
            darkMode
              ? "bg-slate-900 border-slate-700 text-slate-100"
              : "bg-white border-slate-200 text-slate-800",
          )}
        >
          <option value="all">Status fiscal: Toate</option>
          <option value="emisa">Emisă definitiv</option>
          <option value="incasata">Încasată</option>
          <option value="storno">Storno / Corecție</option>
          <option value="anulata">Anulată</option>
        </select>

        <select
          value={anafFilter}
          onChange={(e) => setAnafFilter(e.target.value)}
          className={cn(
            "px-3 py-2 rounded-xl border text-xs font-semibold",
            darkMode
              ? "bg-slate-900 border-slate-700 text-slate-100"
              : "bg-white border-slate-200 text-slate-800",
          )}
        >
          <option value="all">Status ANAF: Toate</option>
          <option value="neconfigurat">ANAF neconfigurat</option>
          <option value="netrimisa">Netrimisă</option>
          <option value="in_procesare">În procesare SPV</option>
          <option value="acceptata">Acceptată ANAF</option>
          <option value="respinsa">Respinsă ANAF</option>
          <option value="eroare">Eroare</option>
        </select>

        <div className="relative">
          <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Caută serie, nr., client, index ANAF..."
            className={cn(
              "w-full pl-8 pr-3 py-2 rounded-xl border text-xs font-semibold",
              darkMode
                ? "bg-slate-900 border-slate-700 text-slate-100 placeholder:text-slate-500"
                : "bg-white border-slate-200 text-slate-800 placeholder:text-slate-400",
            )}
          />
        </div>
      </div>

      {errorMsg && (
        <div className="px-3.5 py-2.5 rounded-xl border bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/35 dark:border-rose-800 dark:text-rose-200 text-xs font-semibold">
          {errorMsg}
        </div>
      )}

      {downloadNotice && (
        <div className="px-3.5 py-2.5 rounded-xl border bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-950/35 dark:border-amber-800 dark:text-amber-200 text-xs font-semibold">
          {downloadNotice}
        </div>
      )}

      {/* Monitoring Table */}
      <div
        className={cn(
          "rounded-2xl border overflow-hidden",
          darkMode ? "bg-slate-950/50 border-slate-800" : "bg-white border-slate-200",
        )}
      >
        {filteredRows.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
            Nu există facturi emise care să corespundă filtrelor curente.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr
                  className={cn(
                    "border-b text-left text-[10px] uppercase tracking-wider",
                    darkMode
                      ? "bg-slate-900 border-slate-800 text-slate-400"
                      : "bg-slate-100 border-slate-200 text-slate-600",
                  )}
                >
                  <th className="py-2.5 px-2.5">Emitent</th>
                  <th className="py-2.5 px-2.5">Cumpărător</th>
                  <th className="py-2.5 px-2.5">Serie &amp; Nr.</th>
                  <th className="py-2.5 px-2.5">Data</th>
                  <th className="py-2.5 px-2.5 text-right">Total</th>
                  <th className="py-2.5 px-2 text-center w-[104px]">Status</th>
                  <th className="py-2.5 px-2.5">Index ANAF</th>
                  <th className="py-2.5 px-2.5">Mesaje</th>
                  <th className="py-2.5 px-2.5 text-right">Acțiuni</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800">
                {filteredRows.map((row) => {
                  const deletable = canTemporarilyDeleteRow(row);
                  const isConfirmingDelete = confirmDeleteKey === row.key;
                  const isDeleting = deletingKey === row.key;
                  return (
                    <tr
                      key={row.key}
                      className={darkMode ? "hover:bg-slate-900/60" : "hover:bg-slate-50/80"}
                    >
                      <td className="py-2.5 px-2.5">
                        <div className="font-bold max-w-[145px] truncate" title={row.companyName}>
                          {row.companyName}
                        </div>
                        <div className="text-[10px] font-mono opacity-65">CUI {row.companyCui}</div>
                      </td>
                      <td className="py-2.5 px-2.5">
                        <div
                          className="font-semibold max-w-[175px] truncate"
                          title={row.clientName || "—"}
                        >
                          {row.clientName || "—"}
                        </div>
                        {row.primaryRecord?.clientCuiOrCnp && (
                          <div className="text-[10px] font-mono opacity-65">
                            {row.primaryRecord.clientCuiOrCnp}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        <div className="font-mono font-black">{row.formattedNumber}</div>
                        {row.documentType === "storno" && (
                          <div className="text-[10px] font-bold text-purple-600 dark:text-purple-400">
                            Storno 381
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-2.5 font-mono whitespace-nowrap">
                        {formatDateRo(row.issueDate)}
                      </td>
                      <td className="py-2.5 px-2.5 text-right font-mono font-bold whitespace-nowrap">
                        {formatMoney(row.grandTotal)} RON
                        <div className="text-[10px] font-normal opacity-65">
                          TVA: {formatMoney(row.totalVat)}
                        </div>
                      </td>
                      <td className="py-2 px-2 text-center align-middle w-[104px]">
                        <div className="flex flex-col items-center justify-center gap-1">
                          {renderFiscalBadge(row.fiscalStatus)}
                          {renderAnafBadge(row.anafStatus)}
                        </div>
                      </td>
                      <td className="py-2.5 px-2.5 whitespace-nowrap">
                        <div className="font-mono text-[11px] font-semibold">
                          {row.uploadIndex ? `#${row.uploadIndex}` : "Fără index"}
                        </div>
                        <div className="text-[10px] opacity-65">
                          {formatDateTimeRo(row.lastCheckedAt)}
                        </div>
                      </td>
                      <td className="py-2.5 px-2.5 max-w-[165px]">
                        {row.validationMessages.length > 0 ? (
                          <div className="text-[11px] text-rose-600 dark:text-rose-400 font-medium line-clamp-2">
                            {row.validationMessages.join(" • ")}
                          </div>
                        ) : (
                          <span className="text-[11px] opacity-55 leading-tight block">
                            {row.anafStatus === "neconfigurat"
                              ? "Așteaptă OAuth ANAF"
                              : "Fără erori"}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleDownloadPdf(row)}
                            title="Descarcă PDF"
                            className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Download className="w-3 h-3" /> PDF
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDownloadXml(row)}
                            title="Descarcă XML UBL 2.1 (RO_CIUS)"
                            className="px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Code2 className="w-3 h-3" /> XML
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDownloadAnafArchive(row)}
                            disabled={!row.anafArchiveAvailable}
                            title={
                              row.anafArchiveAvailable
                                ? "Descarcă arhiva originală ANAF (ZIP semnat)"
                                : "Arhiva originală ANAF va fi disponibilă după activarea și transmiterea către ANAF"
                            }
                            className={cn(
                              "px-2 py-1 rounded-lg text-[10px] font-bold inline-flex items-center gap-1",
                              row.anafArchiveAvailable
                                ? "bg-blue-600 hover:bg-blue-700 text-white cursor-pointer"
                                : "bg-slate-200 text-slate-400 dark:bg-slate-800 dark:text-slate-500 cursor-not-allowed",
                            )}
                          >
                            <Archive className="w-3 h-3" /> ANAF
                          </button>
                          {deletable &&
                            (isConfirmingDelete ? (
                              <div className="inline-flex items-center gap-1 ml-0.5 pl-1 border-l border-slate-300 dark:border-slate-700">
                                <button
                                  type="button"
                                  disabled={isDeleting}
                                  onClick={() => void handleDeleteRow(row)}
                                  className="px-1.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[10px] font-bold cursor-pointer disabled:opacity-50"
                                >
                                  {isDeleting ? "..." : "Șterge"}
                                </button>
                                <button
                                  type="button"
                                  disabled={isDeleting}
                                  onClick={() => setConfirmDeleteKey(null)}
                                  className="px-1.5 py-1 rounded-lg bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-[10px] font-bold cursor-pointer"
                                >
                                  Nu
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteKey(row.key)}
                                title="Șterge factura (permis temporar cât timp ANAF nu este configurat; actualizează automat numerotarea seriei)"
                                className="p-1.5 rounded-lg text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            ))}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Immutability & Separation Security Note */}
      <div
        className={cn(
          "px-3.5 py-2.5 rounded-xl border text-[11px] flex items-center gap-2",
          darkMode
            ? "bg-slate-900/50 border-slate-800 text-slate-400"
            : "bg-white border-slate-200 text-slate-500",
        )}
      >
        <Shield className="w-4 h-4 text-sky-500 shrink-0" />
        <span>
          Statusul fiscal este independent de statusul transmiterii ANAF. Facturile emise definitiv
          sunt imutabile (corecțiile se realizează exclusiv prin stornare 381 cu referință la factura
          originală).
        </span>
      </div>
    </div>
  );
};
