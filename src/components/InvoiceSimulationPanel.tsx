import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Download,
  Eye,
  FileCheck2,
  FlaskConical,
  HardDrive,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import jsPDF from "jspdf";
import { auth } from "../firebase";
import { cn } from "../appConstants";
import {
  INVOICE_SUPPLIERS,
  STANDARD_UNITS,
  STANDARD_VAT_RATES,
  formatMoney,
  generateInvoicePdf,
  type InvoiceRecord,
} from "../services/invoiceService";
import {
  calculateFiscalInvoiceTotals,
  detectMedicalPiiInText,
} from "../services/ublXmlService";

type SimCompanyKey = "optinoe" | "opticenter";

interface SimLineDraft {
  id: string;
  name: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  vatRate: number;
  discountPercent: number;
}

interface StorageArchiveInfo {
  archived: boolean;
  bucket: string | null;
  path: string;
  sha256: string;
  sizeBytes: number;
  error?: string;
}

interface SavedSimulationRecord {
  id: string;
  simulationNumber: string;
  companyKey: SimCompanyKey;
  companyName: string;
  companyCui: string;
  companyCuiNormalized: string;
  series: string;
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
  supplier: {
    name: string;
    cui: string;
    regCom: string;
    address: string;
    iban: string;
    bank: string;
    swift?: string;
    email?: string;
    phone?: string;
    vatPayer: boolean;
  };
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
  items: Array<{
    name: string;
    unit: string;
    quantity: number;
    unitPrice: number;
    vatRate: number;
    discountPercent?: number;
    discountAmount?: number;
    netAmount: number;
    vatAmount: number;
    totalAmount: number;
  }>;
  totals: {
    lineExtensionTotal: number;
    lineDiscountTotal: number;
    globalDiscountTotal: number;
    subtotalNet: number;
    totalVat: number;
    grandTotal: number;
    vatBreakdown: Array<{
      vatRate: number;
      taxCategoryCode: string;
      taxableAmount: number;
      taxAmount: number;
      totalWithVat: number;
    }>;
  };
  notes: string;
  xmlContent: string;
  xmlSha256: string;
  storageArchive?: StorageArchiveInfo;
  structuralChecks?: Array<{
    id?: string;
    code?: string;
    label: string;
    passed: boolean;
    detail: string;
  }>;
  validationScope?: "internal_structural_only";
  officialRoCiusValidated?: boolean;
  officialValidationDisclaimer?: string;
  externallyValidatedRoCius?: boolean;
  externalValidatorNote?: string;
  externallyValidatedAt?: string | null;
  createdBy: string;
  createdAt: string;
}

export interface InvoiceSimulationPanelProps {
  darkMode: boolean;
  isAdmin: boolean;
}

const getTodayIso = () => new Date().toISOString().slice(0, 10);

const makeSimLine = (
  name: string,
  unit: string,
  quantity: number,
  unitPrice: number,
  vatRate: number,
  discountPercent = 0,
): SimLineDraft => ({
  id: `sim_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
  name,
  unit,
  quantity,
  unitPrice,
  vatRate,
  discountPercent,
});

export const InvoiceSimulationPanel: React.FC<InvoiceSimulationPanelProps> = ({
  darkMode,
  isAdmin,
}) => {
  const [companyKey, setCompanyKey] = useState<SimCompanyKey>("opticenter");
  const [documentType, setDocumentType] = useState<"standard" | "storno">("standard");
  const [buyerType, setBuyerType] = useState<"pf" | "pj">("pj");
  const [issueDate, setIssueDate] = useState<string>(getTodayIso());
  const [dueDate, setDueDate] = useState<string>(getTodayIso());
  const [paymentMethod, setPaymentMethod] = useState<string>("Ordin de plată");
  const [pricesIncludeVat, setPricesIncludeVat] = useState<boolean>(false);
  const [globalDiscountAmount, setGlobalDiscountAmount] = useState<string>("25");

  // Strictly fictive customer defaults
  const [customerName, setCustomerName] = useState<string>("SC EXEMPLE TEST OPTIC S.R.L.");
  const [customerCuiOrCnp, setCustomerCuiOrCnp] = useState<string>("RO12345678");
  const [customerRegCom, setCustomerRegCom] = useState<string>("J03/999/2025");
  const [customerAddress, setCustomerAddress] = useState<string>(
    "Str. Exemplu Fictiv nr. 10, Pitești",
  );
  const [customerCity, setCustomerCity] = useState<string>("Pitești");
  const [customerCounty, setCustomerCounty] = useState<string>("Argeș");
  const [customerEmail, setCustomerEmail] = useState<string>("test.fictiv@exemplu.ro");
  const [customerPhone, setCustomerPhone] = useState<string>("0700000000");
  const [notes, setNotes] = useState<string>(
    "Simulare internă de verificare structură UBL 2.1 RO_CIUS și calcule multi-TVA.",
  );

  // Storno reference fields
  const [origInvNumber, setOrigInvNumber] = useState<string>("SIM-OPT-20260101-DEMO");
  const [origInvDate, setOrigInvDate] = useState<string>(getTodayIso());
  const [origInvReason, setOrigInvReason] = useState<string>(
    "Corecție cantitativă / test stornare 381",
  );

  const [lines, setLines] = useState<SimLineDraft[]>([
    makeSimLine("Ramă ochelari model TEST-01", "buc", 1, 450, 19, 10),
    makeSimLine("Lentile optice tratament antireflex TEST", "per", 1, 300, 9, 0),
    makeSimLine("Serviciu montaj / ajustare scutit TEST", "serv", 1, 80, 0, 0),
  ]);

  const [isRunning, setIsRunning] = useState(false);
  const [simError, setSimError] = useState<string | null>(null);
  const [simValidationErrors, setSimValidationErrors] = useState<string[]>([]);
  const [activeResult, setActiveResult] = useState<SavedSimulationRecord | null>(null);
  const [showXmlPreview, setShowXmlPreview] = useState(false);

  // Embedded PDF preview modal (avoids window.open)
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [pdfPreviewTitle, setPdfPreviewTitle] = useState<string>("");

  // Saved simulations list from optical-facturare/test_invoices
  const [savedSimulations, setSavedSimulations] = useState<SavedSimulationRecord[]>([]);
  const [isLoadingList, setIsLoadingList] = useState(false);

  const supplierMeta =
    companyKey === "optinoe" ? INVOICE_SUPPLIERS.medical : INVOICE_SUPPLIERS.optical;

  const loadSavedSimulations = useCallback(async () => {
    if (!isAdmin) return;
    setIsLoadingList(true);
    try {
      const currentUser = auth.currentUser;
      if (!currentUser) return;
      const idToken = await currentUser.getIdToken();
      const resp = await fetch("/api/invoice/simulations", {
        method: "GET",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "X-Clinic-App": "1",
          Authorization: `Bearer ${idToken}`,
        },
      });
      const payload = await resp.json().catch(() => null);
      if (resp.ok && payload?.success && Array.isArray(payload.simulations)) {
        setSavedSimulations(payload.simulations);
      }
    } catch {
      // Non-fatal
    } finally {
      setIsLoadingList(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    void loadSavedSimulations();
  }, [loadSavedSimulations]);

  useEffect(() => {
    return () => {
      if (pdfPreviewUrl) URL.revokeObjectURL(pdfPreviewUrl);
    };
  }, [pdfPreviewUrl]);

  // Live preview calculations (client-side mirror before submitting to server)
  const liveTotals = useMemo(() => {
    return calculateFiscalInvoiceTotals(
      lines.map((l) => ({
        id: l.id,
        name: l.name,
        unit: l.unit,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        vatRate: supplierMeta.isVatPayer ? l.vatRate : 0,
        discountPercent: l.discountPercent,
      })),
      pricesIncludeVat,
      supplierMeta.isVatPayer,
      Number(globalDiscountAmount) || 0,
    );
  }, [lines, pricesIncludeVat, globalDiscountAmount, supplierMeta.isVatPayer]);

  // Live medical PII guard preview
  const liveMedicalPiiAlerts = useMemo(() => {
    const flags: string[] = [];
    const scan = (label: string, val: string) => {
      const hits = detectMedicalPiiInText(val);
      if (hits.length > 0) flags.push(`${label}: ${hits.join(", ")}`);
    };
    scan("Client", customerName);
    scan("Observații", notes);
    if (documentType === "storno") scan("Motiv stornare", origInvReason);
    lines.forEach((l, i) => scan(`Linia ${i + 1}`, l.name));
    return flags;
  }, [customerName, notes, documentType, origInvReason, lines]);

  if (!isAdmin) return null;

  const applyPreset = (
    preset: "pj_multi_vat" | "pf_b2c" | "optinoe_exempt" | "storno_381",
  ) => {
    setSimError(null);
    setSimValidationErrors([]);
    const today = getTodayIso();
    setIssueDate(today);
    setDueDate(today);

    if (preset === "pj_multi_vat") {
      setCompanyKey("opticenter");
      setDocumentType("standard");
      setBuyerType("pj");
      setPricesIncludeVat(false);
      setGlobalDiscountAmount("25");
      setPaymentMethod("Ordin de plată");
      setCustomerName("SC EXEMPLE TEST OPTIC S.R.L.");
      setCustomerCuiOrCnp("RO12345678");
      setCustomerRegCom("J03/999/2025");
      setCustomerAddress("Str. Exemplu Fictiv nr. 10, Pitești");
      setCustomerCity("Pitești");
      setCustomerCounty("Argeș");
      setCustomerEmail("test.fictiv@exemplu.ro");
      setNotes("Preset simulare PJ multi-TVA (19%, 9%, 0% scutit) cu reduceri.");
      setLines([
        makeSimLine("Ramă ochelari model TEST-01", "buc", 1, 450, 19, 10),
        makeSimLine("Lentile optice tratament antireflex TEST", "per", 1, 300, 9, 0),
        makeSimLine("Serviciu ajustare scutit TEST", "serv", 1, 80, 0, 0),
      ]);
    } else if (preset === "pf_b2c") {
      setCompanyKey("opticenter");
      setDocumentType("standard");
      setBuyerType("pf");
      setPricesIncludeVat(true);
      setGlobalDiscountAmount("0");
      setPaymentMethod("Card");
      setCustomerName("POPESCU TEST ION (DATE FICTIVE)");
      setCustomerCuiOrCnp("");
      setCustomerRegCom("");
      setCustomerAddress("Str. Test B2C nr. 1, Pitești");
      setCustomerCity("Pitești");
      setCustomerCounty("Argeș");
      setCustomerEmail("");
      setNotes("Preset simulare B2C persoană fizică (fără CNP — 0000000000000 în UBL).");
      setLines([
        makeSimLine("Ochelari completi model TEST B2C", "buc", 1, 595, 19, 5),
        makeSimLine("Toc protecție + lavetă TEST", "set", 1, 50, 19, 0),
      ]);
    } else if (preset === "optinoe_exempt") {
      setCompanyKey("optinoe");
      setDocumentType("standard");
      setBuyerType("pf");
      setPricesIncludeVat(false);
      setGlobalDiscountAmount("0");
      setPaymentMethod("Numerar");
      setCustomerName("IONESCU TEST MARIA (DATE FICTIVE)");
      setCustomerCuiOrCnp("");
      setCustomerRegCom("");
      setCustomerAddress("Str. Exemplu Test nr. 22, Pitești");
      setCustomerCity("Pitești");
      setCustomerCounty("Argeș");
      setCustomerEmail("");
      setNotes("Preset simulare Optinoe Oftalmo Negreanu — regim neplătitor TVA (categorie O).");
      setLines([
        makeSimLine("Servicii evaluare optică generală TEST (fără date clinice)", "serv", 1, 250, 0, 0),
        makeSimLine("Pachet consiliere administrativă TEST", "serv", 1, 100, 0, 10),
      ]);
    } else if (preset === "storno_381") {
      setCompanyKey("opticenter");
      setDocumentType("storno");
      setBuyerType("pj");
      setPricesIncludeVat(false);
      setGlobalDiscountAmount("0");
      setPaymentMethod("Ordin de plată");
      setCustomerName("SC EXEMPLE TEST OPTIC S.R.L.");
      setCustomerCuiOrCnp("RO12345678");
      setCustomerRegCom("J03/999/2025");
      setCustomerAddress("Str. Exemplu Fictiv nr. 10, Pitești");
      setCustomerCity("Pitești");
      setCustomerCounty("Argeș");
      setOrigInvNumber("SIM-OPT-20260101-DEMO");
      setOrigInvDate(today);
      setOrigInvReason("Stornare integrală factură test (verificare cod 381 și BillingReference)");
      setNotes("Document de simulare stornare / corecție cu referință la factura originală.");
      setLines([
        makeSimLine("Stornare ramă ochelari model TEST-01", "buc", -1, 450, 19, 0),
      ]);
    }
  };

  const handleRunSimulation = async (e: React.FormEvent) => {
    e.preventDefault();
    setSimError(null);
    setSimValidationErrors([]);
    setIsRunning(true);

    try {
      const currentUser = auth.currentUser;
      if (!currentUser) {
        setSimError("Nu există o sesiune Firebase activă.");
        return;
      }
      const idToken = await currentUser.getIdToken();

      const resp = await fetch("/api/invoice/simulate", {
        method: "POST",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Clinic-App": "1",
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          companyKey,
          documentType,
          issueDate,
          dueDate,
          paymentMethod,
          pricesIncludeVat,
          globalDiscountAmount: Number(globalDiscountAmount) || 0,
          notes,
          originalInvoiceRef:
            documentType === "storno"
              ? {
                  invoiceNumberFormatted: origInvNumber,
                  issueDate: origInvDate,
                  reason: origInvReason,
                }
              : null,
          customer: {
            type: buyerType,
            name: customerName,
            cuiOrCnp: customerCuiOrCnp,
            regCom: customerRegCom,
            address: customerAddress,
            city: customerCity,
            county: customerCounty,
            email: customerEmail,
            phone: customerPhone,
          },
          items: lines.map((l) => ({
            name: l.name,
            unit: l.unit,
            quantity: Number(l.quantity),
            unitPrice: Number(l.unitPrice),
            vatRate: supplierMeta.isVatPayer ? Number(l.vatRate) : 0,
            discountPercent: Number(l.discountPercent) || 0,
          })),
        }),
      });

      const payload = await resp.json().catch(() => null);
      if (!resp.ok || !payload?.success || !payload.simulation) {
        setSimError(payload?.error || `Simularea a eșuat (HTTP ${resp.status}).`);
        if (Array.isArray(payload?.errors)) {
          setSimValidationErrors(payload.errors);
        }
        return;
      }

      const simRecord: SavedSimulationRecord = payload.simulation;
      setActiveResult(simRecord);
      setSavedSimulations((prev) => [
        simRecord,
        ...prev.filter((s) => s.id !== simRecord.id),
      ]);
    } catch {
      setSimError("Eroare de rețea la rularea simulării de facturare.");
    } finally {
      setIsRunning(false);
    }
  };

  const toInvoiceRecordForPdf = (sim: SavedSimulationRecord): InvoiceRecord => {
    const isMedical = sim.companyKey === "optinoe";
    const baseSup = isMedical ? INVOICE_SUPPLIERS.medical : INVOICE_SUPPLIERS.optical;
    return {
      id: sim.id,
      moduleType: isMedical ? "medical" : "optical",
      documentType: sim.documentType,
      isTestSimulation: true,
      series: `SIM-${sim.series}`,
      number: 0,
      invoiceNumberFormatted: sim.simulationNumber,
      issueDate: sim.issueDate,
      dueDate: sim.dueDate,
      supplier: {
        ...baseSup,
        name: sim.supplier?.name || baseSup.name,
        cif: sim.supplier?.cui || baseSup.cif,
        regCom: sim.supplier?.regCom || baseSup.regCom,
        address: sim.supplier?.address || baseSup.address,
        iban: sim.supplier?.iban || baseSup.iban,
        bank: sim.supplier?.bank || baseSup.bank,
        phone: sim.supplier?.phone || baseSup.phone,
        email: sim.supplier?.email || baseSup.email,
        isVatPayer: sim.supplier?.vatPayer ?? baseSup.isVatPayer,
      },
      clientType: sim.customer.type,
      clientName: sim.customer.name,
      clientCuiOrCnp: sim.customer.cuiOrCnp,
      clientRegCom: sim.customer.regCom,
      clientAddress: sim.customer.address,
      clientPhone: sim.customer.phone,
      clientEmail: sim.customer.email,
      items: sim.items.map((it, idx) => ({
        id: `pdf_${idx}`,
        name: it.name,
        unit: it.unit,
        quantity: it.quantity,
        unitPrice: it.unitPrice,
        vatRate: it.vatRate,
        discountPercent: it.discountPercent,
        discountAmount: it.discountAmount,
        netAmount: it.netAmount,
        vatAmount: it.vatAmount,
        totalAmount: it.totalAmount,
      })),
      pricesIncludeVat: sim.pricesIncludeVat,
      globalDiscountAmount: sim.totals.globalDiscountTotal,
      subtotalNet: sim.totals.subtotalNet,
      totalVat: sim.totals.totalVat,
      grandTotal: sim.totals.grandTotal,
      vatBreakdown: sim.totals.vatBreakdown.map((v) => ({
        rate: v.vatRate,
        baseNet: v.taxableAmount,
        vatAmount: v.taxAmount,
        total: v.totalWithVat,
      })),
      paymentMethod: (sim.paymentMethod as any) || "Ordin de plată",
      status: "emisa",
      notes: sim.notes,
      originalInvoiceRef: sim.originalInvoiceRef || undefined,
      createdBy: sim.createdBy,
      createdAt: sim.createdAt,
      updatedAt: sim.createdAt,
    };
  };

  const handlePreviewOrDownloadPdf = (
    sim: SavedSimulationRecord,
    mode: "preview" | "download",
  ) => {
    const record = toInvoiceRecordForPdf(sim);
    generateInvoicePdf(
      record,
      (pdfDoc: jsPDF, filename?: string, shouldDownload?: boolean) => {
        if (shouldDownload) {
          pdfDoc.save(filename || `TEST_SIMULARE_${sim.simulationNumber}.pdf`);
          return;
        }
        const blob = pdfDoc.output("blob");
        if (pdfPreviewUrl) URL.revokeObjectURL(pdfPreviewUrl);
        const url = URL.createObjectURL(blob);
        setPdfPreviewTitle(`${sim.simulationNumber} — TEST – FĂRĂ VALOARE FISCALĂ`);
        setPdfPreviewUrl(url);
      },
      { shouldDownload: mode === "download" },
    );
  };

  const handleDownloadXml = (sim: SavedSimulationRecord) => {
    if (!sim.xmlContent) return;
    const blob = new Blob([sim.xmlContent], { type: "application/xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `TEST_eFactura_${sim.simulationNumber}.xml`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const inputClass = cn(
    "w-full px-3 py-2 rounded-xl border text-xs font-semibold outline-none transition-all focus:ring-2 focus:ring-rose-500/30",
    darkMode
      ? "bg-slate-900 border-slate-700 text-slate-100 placeholder:text-slate-500"
      : "bg-white border-slate-200 text-slate-900 placeholder:text-slate-400",
  );
  const labelClass =
    "block text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1";

  return (
    <div
      className={cn(
        "p-6 rounded-3xl border space-y-5 transition-all",
        darkMode
          ? "bg-slate-900/70 border-rose-900/50"
          : "bg-rose-50/30 border-rose-200",
      )}
    >
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="p-2.5 rounded-2xl bg-rose-600 text-white shadow-sm shrink-0">
            <FlaskConical className="w-5 h-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h5
                className={cn(
                  "font-black text-sm uppercase tracking-wide",
                  darkMode ? "text-slate-100" : "text-slate-900",
                )}
              >
                Mod de Simulare Facturare (Exclusiv Administrator)
              </h5>
              <span className="px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-rose-600 text-white">
                TEST – FĂRĂ VALOARE FISCALĂ
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Verifică generarea PDF, XML UBL 2.1 (RO_CIUS), calculele multi-TVA/reduceri, stornarea
              381 și arhivarea în Firebase Storage. <strong>Nu consumă numere din seriile OFT/OPT</strong>{" "}
              și <strong>nu transmite nimic către ANAF sau Oblio</strong>.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void loadSavedSimulations()}
          disabled={isLoadingList}
          className={cn(
            "px-3.5 py-2 rounded-xl font-black text-xs uppercase tracking-wider border flex items-center gap-1.5 cursor-pointer shrink-0",
            darkMode
              ? "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
              : "bg-white border-slate-200 text-slate-700 hover:bg-slate-100",
          )}
        >
          <RefreshCw className={cn("w-3.5 h-3.5", isLoadingList && "animate-spin")} />
          <span>Istoric Simulări ({savedSimulations.length})</span>
        </button>
      </div>

      {/* Quick Fictive Presets */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[10px] font-black uppercase tracking-wider text-slate-500 mr-1">
          Scenarii fictive rapide:
        </span>
        {[
          { id: "pj_multi_vat", label: "PJ Multi-TVA + Reduceri (OPT)" },
          { id: "pf_b2c", label: "PF B2C fără CNP (OPT)" },
          { id: "optinoe_exempt", label: "Neplătitor TVA (OFT)" },
          { id: "storno_381", label: "Storno / Corecție 381 (OPT)" },
        ].map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => applyPreset(p.id as any)}
            className={cn(
              "px-3 py-1.5 rounded-xl text-[11px] font-bold border transition-all cursor-pointer",
              darkMode
                ? "bg-slate-900 border-slate-700 text-slate-200 hover:border-rose-500"
                : "bg-white border-slate-200 text-slate-700 hover:border-rose-400 hover:bg-rose-50/50",
            )}
          >
            {p.label}
          </button>
        ))}
      </div>

      {/* Simulation Form */}
      <form onSubmit={handleRunSimulation} className="space-y-4">
        {/* Top Row: Company + Document Type + Buyer Type */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div
            className={cn(
              "p-3.5 rounded-2xl border space-y-2",
              darkMode ? "bg-slate-950/60 border-slate-800" : "bg-white border-slate-200",
            )}
          >
            <label className={labelClass}>Societate emitentă (Test)</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  setCompanyKey("optinoe");
                  setLines((prev) => prev.map((l) => ({ ...l, vatRate: 0 })));
                }}
                className={cn(
                  "px-2.5 py-2 rounded-xl text-xs font-black border cursor-pointer transition-all",
                  companyKey === "optinoe"
                    ? "bg-emerald-600 text-white border-emerald-600"
                    : darkMode
                      ? "bg-slate-900 border-slate-700 text-slate-300"
                      : "bg-slate-50 border-slate-200 text-slate-700",
                )}
              >
                Optinoe (SIM-OFT)
              </button>
              <button
                type="button"
                onClick={() => setCompanyKey("opticenter")}
                className={cn(
                  "px-2.5 py-2 rounded-xl text-xs font-black border cursor-pointer transition-all",
                  companyKey === "opticenter"
                    ? "bg-indigo-600 text-white border-indigo-600"
                    : darkMode
                      ? "bg-slate-900 border-slate-700 text-slate-300"
                      : "bg-slate-50 border-slate-200 text-slate-700",
                )}
              >
                Opticenter (SIM-OPT)
              </button>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
              CUI: {supplierMeta.cif} • {supplierMeta.isVatPayer ? "Plătitor TVA" : "Neplătitor TVA"}
            </div>
          </div>

          <div
            className={cn(
              "p-3.5 rounded-2xl border space-y-2",
              darkMode ? "bg-slate-950/60 border-slate-800" : "bg-white border-slate-200",
            )}
          >
            <label className={labelClass}>Tip document fiscal (UBL)</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setDocumentType("standard")}
                className={cn(
                  "px-2.5 py-2 rounded-xl text-xs font-black border cursor-pointer",
                  documentType === "standard"
                    ? "bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900"
                    : darkMode
                      ? "bg-slate-900 border-slate-700 text-slate-300"
                      : "bg-slate-50 border-slate-200 text-slate-700",
                )}
              >
                Factură (380)
              </button>
              <button
                type="button"
                onClick={() => {
                  setDocumentType("storno");
                  setLines((prev) =>
                    prev.map((l) => ({ ...l, quantity: l.quantity > 0 ? -l.quantity : l.quantity })),
                  );
                }}
                className={cn(
                  "px-2.5 py-2 rounded-xl text-xs font-black border cursor-pointer flex items-center justify-center gap-1",
                  documentType === "storno"
                    ? "bg-amber-600 text-white border-amber-600"
                    : darkMode
                      ? "bg-slate-900 border-slate-700 text-slate-300"
                      : "bg-slate-50 border-slate-200 text-slate-700",
                )}
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Storno (381)
              </button>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {documentType === "storno"
                ? "Include BillingReference către factura originală."
                : "Factură comercială standard RO_CIUS."}
            </div>
          </div>

          <div
            className={cn(
              "p-3.5 rounded-2xl border space-y-2",
              darkMode ? "bg-slate-950/60 border-slate-800" : "bg-white border-slate-200",
            )}
          >
            <label className={labelClass}>Tip cumpărător (Date fictive)</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setBuyerType("pj")}
                className={cn(
                  "px-2.5 py-2 rounded-xl text-xs font-black border cursor-pointer",
                  buyerType === "pj"
                    ? "bg-blue-600 text-white border-blue-600"
                    : darkMode
                      ? "bg-slate-900 border-slate-700 text-slate-300"
                      : "bg-slate-50 border-slate-200 text-slate-700",
                )}
              >
                Persoană Juridică
              </button>
              <button
                type="button"
                onClick={() => setBuyerType("pf")}
                className={cn(
                  "px-2.5 py-2 rounded-xl text-xs font-black border cursor-pointer",
                  buyerType === "pf"
                    ? "bg-blue-600 text-white border-blue-600"
                    : darkMode
                      ? "bg-slate-900 border-slate-700 text-slate-300"
                      : "bg-slate-50 border-slate-200 text-slate-700",
                )}
              >
                Persoană Fizică
              </button>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {buyerType === "pj"
                ? "CUI + Adresă obligatorii pentru B2B."
                : "Suport B2C (CNP opțional → 0000000000000)."}
            </div>
          </div>
        </div>

        {/* Storno original reference row */}
        {documentType === "storno" && (
          <div className="p-4 rounded-2xl border bg-amber-50/80 border-amber-300 dark:bg-amber-950/25 dark:border-amber-800 grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className={labelClass}>Nr. Factură Originală (Ref.) *</label>
              <input
                type="text"
                required
                value={origInvNumber}
                onChange={(e) => setOrigInvNumber(e.target.value)}
                className={cn(inputClass, "font-mono")}
              />
            </div>
            <div>
              <label className={labelClass}>Data Facturii Originale *</label>
              <input
                type="date"
                required
                value={origInvDate}
                onChange={(e) => setOrigInvDate(e.target.value)}
                className={cn(inputClass, "font-mono")}
              />
            </div>
            <div>
              <label className={labelClass}>Motiv Stornare / Corecție</label>
              <input
                type="text"
                value={origInvReason}
                onChange={(e) => setOrigInvReason(e.target.value)}
                className={inputClass}
              />
            </div>
          </div>
        )}

        {/* Fictive Customer & Dates */}
        <div
          className={cn(
            "p-4 rounded-2xl border grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3",
            darkMode ? "bg-slate-950/50 border-slate-800" : "bg-white border-slate-200",
          )}
        >
          <div className="sm:col-span-2">
            <label className={labelClass}>Nume / Denumire cumpărător (Fictiv) *</label>
            <input
              type="text"
              required
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              className={inputClass}
            />
          </div>
          <div>
            <label className={labelClass}>
              {buyerType === "pj" ? "CUI / CIF (Fictiv) *" : "CNP (opțional)"}
            </label>
            <input
              type="text"
              value={customerCuiOrCnp}
              onChange={(e) => setCustomerCuiOrCnp(e.target.value)}
              placeholder={buyerType === "pj" ? "RO12345678" : "opțional"}
              className={cn(inputClass, "font-mono")}
            />
          </div>
          <div>
            <label className={labelClass}>Reg. Com. (opțional PJ)</label>
            <input
              type="text"
              value={customerRegCom}
              onChange={(e) => setCustomerRegCom(e.target.value)}
              className={cn(inputClass, "font-mono")}
            />
          </div>
          <div className="sm:col-span-2">
            <label className={labelClass}>Adresă (Fictivă)</label>
            <input
              type="text"
              value={customerAddress}
              onChange={(e) => setCustomerAddress(e.target.value)}
              className={inputClass}
            />
          </div>
          <div>
            <label className={labelClass}>Data emiterii</label>
            <input
              type="date"
              value={issueDate}
              onChange={(e) => setIssueDate(e.target.value)}
              className={cn(inputClass, "font-mono")}
            />
          </div>
          <div>
            <label className={labelClass}>Metodă plată</label>
            <select
              value={paymentMethod}
              onChange={(e) => setPaymentMethod(e.target.value)}
              className={inputClass}
            >
              <option value="Ordin de plată">Ordin de plată (30)</option>
              <option value="Card">Card (48)</option>
              <option value="Numerar">Numerar (10)</option>
            </select>
          </div>
        </div>

        {/* Lines Editor */}
        <div
          className={cn(
            "p-4 rounded-2xl border space-y-3",
            darkMode ? "bg-slate-950/50 border-slate-800" : "bg-white border-slate-200",
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-200">
              Poziții simulare (multi-cotă TVA &amp; reduceri per linie)
            </span>
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <label className="inline-flex items-center gap-1.5 cursor-pointer font-semibold">
                <input
                  type="checkbox"
                  checked={pricesIncludeVat}
                  onChange={(e) => setPricesIncludeVat(e.target.checked)}
                  className="accent-rose-600"
                />
                <span>Prețurile includ TVA</span>
              </label>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-bold text-slate-500">Reducere globală (RON):</span>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={globalDiscountAmount}
                  onChange={(e) => setGlobalDiscountAmount(e.target.value)}
                  className={cn(inputClass, "w-24 py-1 font-mono text-right")}
                />
              </div>
              <button
                type="button"
                onClick={() =>
                  setLines((prev) => [
                    ...prev,
                    makeSimLine(
                      "Produs / serviciu TEST",
                      "buc",
                      documentType === "storno" ? -1 : 1,
                      100,
                      supplierMeta.isVatPayer ? 19 : 0,
                      0,
                    ),
                  ])
                }
                className="px-2.5 py-1.5 rounded-xl bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[11px] font-black flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> Adaugă linie
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-left text-[10px] uppercase text-slate-500">
                  <th className="py-2 pr-2">Denumire (fără date medicale)</th>
                  <th className="py-2 px-1 w-20">U.M.</th>
                  <th className="py-2 px-1 w-20 text-right">Cant.</th>
                  <th className="py-2 px-1 w-28 text-right">Preț unit.</th>
                  <th className="py-2 px-1 w-20 text-right">Red. %</th>
                  <th className="py-2 px-1 w-20 text-center">TVA %</th>
                  <th className="py-2 pl-2 w-28 text-right">Total linie</th>
                  <th className="py-2 pl-1 w-8"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800">
                {lines.map((line, idx) => {
                  const computed = liveTotals.lines[idx];
                  return (
                    <tr key={line.id}>
                      <td className="py-2 pr-2">
                        <input
                          type="text"
                          value={line.name}
                          onChange={(e) =>
                            setLines((prev) =>
                              prev.map((l) =>
                                l.id === line.id ? { ...l, name: e.target.value } : l,
                              ),
                            )
                          }
                          className={inputClass}
                        />
                      </td>
                      <td className="py-2 px-1">
                        <select
                          value={line.unit}
                          onChange={(e) =>
                            setLines((prev) =>
                              prev.map((l) =>
                                l.id === line.id ? { ...l, unit: e.target.value } : l,
                              ),
                            )
                          }
                          className={inputClass}
                        >
                          {STANDARD_UNITS.map((u) => (
                            <option key={u} value={u}>
                              {u}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="py-2 px-1">
                        <input
                          type="number"
                          step="0.01"
                          value={line.quantity}
                          onChange={(e) =>
                            setLines((prev) =>
                              prev.map((l) =>
                                l.id === line.id
                                  ? { ...l, quantity: Number(e.target.value) }
                                  : l,
                              ),
                            )
                          }
                          className={cn(inputClass, "font-mono text-right")}
                        />
                      </td>
                      <td className="py-2 px-1">
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={line.unitPrice}
                          onChange={(e) =>
                            setLines((prev) =>
                              prev.map((l) =>
                                l.id === line.id
                                  ? { ...l, unitPrice: Number(e.target.value) }
                                  : l,
                              ),
                            )
                          }
                          className={cn(inputClass, "font-mono text-right")}
                        />
                      </td>
                      <td className="py-2 px-1">
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step="1"
                          value={line.discountPercent}
                          onChange={(e) =>
                            setLines((prev) =>
                              prev.map((l) =>
                                l.id === line.id
                                  ? { ...l, discountPercent: Number(e.target.value) }
                                  : l,
                              ),
                            )
                          }
                          className={cn(inputClass, "font-mono text-right")}
                        />
                      </td>
                      <td className="py-2 px-1">
                        <select
                          disabled={!supplierMeta.isVatPayer}
                          value={supplierMeta.isVatPayer ? line.vatRate : 0}
                          onChange={(e) =>
                            setLines((prev) =>
                              prev.map((l) =>
                                l.id === line.id
                                  ? { ...l, vatRate: Number(e.target.value) }
                                  : l,
                              ),
                            )
                          }
                          className={cn(
                            inputClass,
                            "font-mono",
                            !supplierMeta.isVatPayer && "opacity-60",
                          )}
                        >
                          {STANDARD_VAT_RATES.map((r) => (
                            <option key={r} value={r}>
                              {r}%
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="py-2 pl-2 text-right font-mono font-bold whitespace-nowrap">
                        {formatMoney(computed?.totalAmount || 0)} RON
                      </td>
                      <td className="py-2 pl-1 text-right">
                        <button
                          type="button"
                          onClick={() =>
                            setLines((prev) =>
                              prev.length > 1 ? prev.filter((l) => l.id !== line.id) : prev,
                            )
                          }
                          className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                          title="Șterge linia"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Live Totals Summary Strip */}
          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-3 font-mono">
              <span>
                Bază netă: <strong>{formatMoney(liveTotals.subtotalNet)} RON</strong>
              </span>
              {(liveTotals.totalLineDiscountsNet > 0 || liveTotals.globalDiscountNet > 0) && (
                <span className="text-amber-600 dark:text-amber-400">
                  Reduceri:{" "}
                  <strong>
                    -{formatMoney(liveTotals.totalLineDiscountsNet + liveTotals.globalDiscountNet)}{" "}
                    RON
                  </strong>
                </span>
              )}
              <span>
                Total TVA: <strong>{formatMoney(liveTotals.totalVat)} RON</strong>
              </span>
              {liveTotals.vatGroups.map((v) => (
                <span
                  key={`${v.vatCategoryCode}_${v.vatRate}`}
                  className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[11px]"
                >
                  Cota {v.vatRate}% ({v.vatCategoryCode}): {formatMoney(v.vatAmount)} RON
                </span>
              ))}
            </div>
            <div className="text-sm font-black font-mono text-rose-600 dark:text-rose-400">
              TOTAL TEST: {formatMoney(liveTotals.grandTotal)} RON
            </div>
          </div>
        </div>

        {/* Notes + Live Medical PII Alert */}
        <div>
          <label className={labelClass}>Observații document simulare</label>
          <input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className={inputClass}
          />
        </div>

        {liveMedicalPiiAlerts.length > 0 && (
          <div className="px-4 py-3 rounded-2xl border bg-rose-50 border-rose-300 text-rose-900 dark:bg-rose-950/40 dark:border-rose-700 dark:text-rose-200 text-xs font-bold flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <div>
              <div>
                Protecție date medicale activă: documentele fiscale NU pot conține diagnostice sau
                date clinice!
              </div>
              <div className="font-normal opacity-90 mt-0.5">{liveMedicalPiiAlerts.join(" • ")}</div>
            </div>
          </div>
        )}

        {simError && (
          <div className="px-4 py-3 rounded-2xl border bg-rose-50 border-rose-300 text-rose-900 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-200 text-xs space-y-1">
            <div className="font-bold flex items-center gap-2">
              <XCircle className="w-4 h-4 shrink-0" />
              <span>{simError}</span>
            </div>
            {simValidationErrors.length > 1 && (
              <ul className="list-disc pl-5 text-[11px]">
                {simValidationErrors.map((err, i) => (
                  <li key={i}>{err}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Submit Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
            <Lock className="w-4 h-4 text-rose-500 shrink-0" />
            <span>
              Salvare izolată în <span className="font-mono">optical-facturare/test_invoices</span>{" "}
              + arhivare XML în <span className="font-mono">simulations/&#123;CUI&#125;/</span>. Zero impact pe seriile OFT/OPT.
            </span>
          </div>
          <button
            type="submit"
            disabled={isRunning}
            className="px-5 py-3 rounded-2xl font-black text-xs uppercase tracking-wider bg-rose-600 hover:bg-rose-700 text-white shadow-lg shadow-rose-600/20 flex items-center gap-2 cursor-pointer disabled:opacity-50"
          >
            <FlaskConical className={cn("w-4 h-4", isRunning && "animate-pulse")} />
            <span>
              {isRunning
                ? "Se generează simularea..."
                : "Generează factură TEST (PDF + XML + Storage)"}
            </span>
          </button>
        </div>
      </form>

      {/* Active Simulation Result Card */}
      {activeResult && (
        <div
          className={cn(
            "p-5 rounded-2xl border space-y-4",
            darkMode
              ? "bg-slate-950/70 border-emerald-800/70"
              : "bg-white border-emerald-300",
          )}
        >
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <CheckCircle2 className="w-5 h-5 text-emerald-500" />
                <span className="text-sm font-black font-mono">
                  {activeResult.simulationNumber}
                </span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-rose-600 text-white">
                  TEST – FĂRĂ VALOARE FISCALĂ
                </span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-200 dark:bg-slate-800">
                  {activeResult.documentType === "storno" ? "Storno 381" : "Factură 380"}
                </span>
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                Emitent: <strong>{activeResult.companyName}</strong> (CUI {activeResult.companyCui}) •
                Total: <strong>{formatMoney(activeResult.totals.grandTotal)} RON</strong> • SHA-256 XML:{" "}
                <span className="font-mono">{activeResult.xmlSha256?.slice(0, 16)}...</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => handlePreviewOrDownloadPdf(activeResult, "preview")}
                className="px-3 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <Eye className="w-3.5 h-3.5" /> Previzualizează PDF (TEST)
              </button>
              <button
                type="button"
                onClick={() => handlePreviewOrDownloadPdf(activeResult, "download")}
                className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" /> Descarcă PDF
              </button>
              <button
                type="button"
                onClick={() => handleDownloadXml(activeResult)}
                className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <Code2 className="w-3.5 h-3.5" /> Descarcă XML UBL 2.1
              </button>
              <button
                type="button"
                onClick={() => setShowXmlPreview((v) => !v)}
                className={cn(
                  "px-3 py-2 rounded-xl border text-xs font-bold cursor-pointer",
                  darkMode
                    ? "bg-slate-900 border-slate-700 text-slate-200"
                    : "bg-slate-50 border-slate-200 text-slate-700",
                )}
              >
                {showXmlPreview ? "Ascunde XML" : "Inspectează XML"}
              </button>
              <button
                type="button"
                onClick={async () => {
                  const currentUser = auth.currentUser;
                  if (!currentUser || !activeResult?.id) return;
                  const nextState = !activeResult.externallyValidatedRoCius;
                  try {
                    const idToken = await currentUser.getIdToken();
                    const resp = await fetch(
                      `/api/invoice/simulations/${encodeURIComponent(activeResult.id)}/validation`,
                      {
                        method: "POST",
                        headers: {
                          Authorization: `Bearer ${idToken}`,
                          "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                          externallyValidatedRoCius: nextState,
                          externalValidatorNote: nextState
                            ? "Confirmat de administrator după validarea în validatorul oficial ANAF RO_CIUS"
                            : "",
                        }),
                      },
                    );
                    const data = await resp.json().catch(() => null);
                    if (resp.ok && data?.success) {
                      const updated = {
                        ...activeResult,
                        externallyValidatedRoCius: nextState,
                        externallyValidatedAt: data.externallyValidatedAt || null,
                      };
                      setActiveResult(updated);
                      setSavedSimulations((prev) =>
                        prev.map((s) => (s.id === activeResult.id ? updated : s)),
                      );
                    }
                  } catch {
                    // ignore
                  }
                }}
                className={cn(
                  "px-3 py-2 rounded-xl border text-xs font-bold cursor-pointer flex items-center gap-1.5",
                  activeResult.externallyValidatedRoCius
                    ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-700 dark:text-emerald-300"
                    : "bg-amber-500/15 border-amber-500/40 text-amber-800 dark:text-amber-300",
                )}
              >
                <FileCheck2 className="w-3.5 h-3.5" />
                {activeResult.externallyValidatedRoCius
                  ? "Confirmat validat extern ANAF RO_CIUS"
                  : "Marchează validat în validatorul oficial ANAF"}
              </button>
            </div>
          </div>

          {/* Storage Archive Status */}
          {activeResult.storageArchive && (
            <div
              className={cn(
                "px-3.5 py-2.5 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2",
                activeResult.storageArchive.archived
                  ? "bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/30 dark:border-emerald-800 dark:text-emerald-200"
                  : "bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-950/30 dark:border-amber-800 dark:text-amber-200",
              )}
            >
              <div className="flex items-center gap-2 font-bold">
                <HardDrive className="w-4 h-4 shrink-0" />
                <span>
                  {activeResult.storageArchive.archived
                    ? `Arhivat în Firebase Storage (${activeResult.storageArchive.bucket})`
                    : activeResult.storageArchive.error ||
                      "XML salvat în Firestore; arhivarea în bucket Storage necesită verificarea numelui bucket-ului."}
                </span>
              </div>
              <span className="font-mono text-[11px] opacity-85">
                {activeResult.storageArchive.path}
              </span>
            </div>
          )}

          {/* Internal Structural Checks vs Official ANAF XSD/Schematron RO_CIUS Disclaimer */}
          <div className="px-3.5 py-2.5 rounded-xl border bg-amber-50 border-amber-300 text-amber-950 dark:bg-amber-950/30 dark:border-amber-800 dark:text-amber-200 text-xs flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold">
                Diferențiere validare: Verificări interne structurale ≠ Validare oficială XSD/Schematron RO_CIUS
              </div>
              <div className="text-[11px] opacity-90 mt-0.5">
                {activeResult.officialValidationDisclaimer ||
                  "Verificările de mai jos sunt exclusiv verificări interne de structură XML și calcule. Documentul NU este validat oficial XSD/Schematron RO_CIUS până când nu este verificat în validatorul oficial ANAF / DUKIntegrator."}
              </div>
            </div>
          </div>

          {Array.isArray(activeResult.structuralChecks) &&
            activeResult.structuralChecks.length > 0 && (
              <div className="space-y-2">
                <div className="text-[11px] font-black uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                  <FileCheck2 className="w-3.5 h-3.5 text-amber-500" />
                  Verificări interne structurale XML &amp; calcule (fără validare oficială XSD/Schematron)
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {activeResult.structuralChecks.map((chk, idx) => (
                    <div
                      key={chk.id || chk.code || `chk_${idx}`}
                      className={cn(
                        "px-3 py-2 rounded-xl border text-xs flex items-start gap-2",
                        chk.id === "official_validation_notice"
                          ? activeResult.externallyValidatedRoCius
                            ? "bg-emerald-50/60 border-emerald-200 dark:bg-emerald-950/20 dark:border-emerald-800/60"
                            : "bg-amber-50/70 border-amber-300 dark:bg-amber-950/25 dark:border-amber-800/70"
                          : chk.passed
                            ? "bg-emerald-50/60 border-emerald-200 dark:bg-emerald-950/20 dark:border-emerald-800/60"
                            : "bg-rose-50/60 border-rose-200 dark:bg-rose-950/20 dark:border-rose-800/60",
                      )}
                    >
                      {chk.id === "official_validation_notice" ? (
                        activeResult.externallyValidatedRoCius ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                        ) : (
                          <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                        )
                      ) : chk.passed ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                      ) : (
                        <AlertTriangle className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
                      )}
                      <div className="min-w-0">
                        <div className="font-bold">{chk.label}</div>
                        <div className="text-[11px] opacity-75 break-all">
                          {chk.id === "official_validation_notice" &&
                          activeResult.externallyValidatedRoCius
                            ? "Marcat manual de administrator ca validat în validatorul oficial ANAF RO_CIUS."
                            : chk.detail}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

          {showXmlPreview && activeResult.xmlContent && (
            <pre
              className={cn(
                "p-3.5 rounded-xl border text-[11px] font-mono overflow-x-auto max-h-72",
                darkMode
                  ? "bg-slate-900 border-slate-800 text-emerald-300"
                  : "bg-slate-950 border-slate-800 text-emerald-300",
              )}
            >
              {activeResult.xmlContent}
            </pre>
          )}
        </div>
      )}

      {/* Saved Simulations History Table */}
      {savedSimulations.length > 0 && (
        <div
          className={cn(
            "rounded-2xl border overflow-hidden",
            darkMode ? "bg-slate-950/40 border-slate-800" : "bg-white border-slate-200",
          )}
        >
          <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <span className="text-[11px] font-black uppercase tracking-wider text-slate-500">
              Simulări salvate separat în test_invoices (fără valoare fiscală)
            </span>
            <span className="text-[11px] font-mono text-slate-400">
              {savedSimulations.length} înregistrări
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-left text-[10px] uppercase text-slate-500">
                  <th className="py-2 px-3">Nr. Simulare</th>
                  <th className="py-2 px-3">Emitent / CUI</th>
                  <th className="py-2 px-3">Client Fictiv</th>
                  <th className="py-2 px-3 text-right">Total</th>
                  <th className="py-2 px-3 text-center">Storage</th>
                  <th className="py-2 px-3 text-right">Acțiuni</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800">
                {savedSimulations.slice(0, 10).map((sim) => (
                  <tr key={sim.id}>
                    <td className="py-2 px-3 font-mono font-bold">
                      {sim.simulationNumber}
                      <span className="ml-1.5 px-1.5 py-0.5 rounded bg-rose-600/15 text-rose-600 dark:text-rose-400 text-[9px] font-black">
                        TEST
                      </span>
                    </td>
                    <td className="py-2 px-3">
                      <div className="font-semibold truncate max-w-[190px]">{sim.companyName}</div>
                      <div className="text-[10px] font-mono opacity-65">CUI {sim.companyCui}</div>
                    </td>
                    <td className="py-2 px-3 truncate max-w-[180px]">{sim.customer?.name}</td>
                    <td className="py-2 px-3 text-right font-mono font-bold">
                      {formatMoney(sim.totals?.grandTotal || 0)} RON
                    </td>
                    <td className="py-2 px-3 text-center">
                      <div className="flex flex-col items-center gap-1">
                        <span
                          className={cn(
                            "px-2 py-0.5 rounded-full text-[10px] font-bold",
                            sim.storageArchive?.archived
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : "bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400",
                          )}
                        >
                          {sim.storageArchive?.archived ? "Arhivat" : "Firestore"}
                        </span>
                        <span
                          className={cn(
                            "px-1.5 py-0.5 rounded text-[9px] font-bold",
                            sim.externallyValidatedRoCius
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : "bg-amber-500/15 text-amber-800 dark:text-amber-300",
                          )}
                        >
                          {sim.externallyValidatedRoCius
                            ? "Validat extern RO_CIUS"
                            : "Doar verificări interne"}
                        </span>
                      </div>
                    </td>
                    <td className="py-2 px-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => setActiveResult(sim)}
                        className="px-2 py-1 rounded-lg text-[11px] font-bold text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 cursor-pointer"
                      >
                        Verifică
                      </button>
                      <button
                        type="button"
                        onClick={() => handlePreviewOrDownloadPdf(sim, "preview")}
                        className="px-2 py-1 rounded-lg text-[11px] font-bold text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 cursor-pointer"
                      >
                        PDF
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDownloadXml(sim)}
                        className="px-2 py-1 rounded-lg text-[11px] font-bold text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 cursor-pointer"
                      >
                        XML
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Embedded PDF Preview Modal (no window.open) */}
      {pdfPreviewUrl && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-sm">
          <div
            className={cn(
              "w-full max-w-4xl h-[86vh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden",
              darkMode ? "bg-slate-900 border-slate-700" : "bg-white border-slate-200",
            )}
          >
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="px-2 py-0.5 rounded bg-rose-600 text-white text-[10px] font-black uppercase">
                  TEST
                </span>
                <span className="text-xs font-black truncate">{pdfPreviewTitle}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  URL.revokeObjectURL(pdfPreviewUrl);
                  setPdfPreviewUrl(null);
                }}
                className="p-1.5 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <iframe
              src={pdfPreviewUrl}
              title="Previzualizare PDF Simulare"
              className="w-full flex-1 bg-slate-100"
            />
          </div>
        </div>
      )}
    </div>
  );
};
