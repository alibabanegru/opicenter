import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { motion, AnimatePresence } from "motion/react";
import {
  X,
  Receipt,
  Glasses,
  Stethoscope,
  Plus,
  Trash2,
  Printer,
  Download,
  Save,
  BookmarkPlus,
  BookmarkCheck,
  Search,
  History,
  Package,
  FilePlus2,
  CheckCircle2,
  AlertCircle,
  Edit3,
  Building2,
  User,
  RotateCcw,
  RefreshCw,
  Activity,
  Lock,
  Code2,
  FileText,
} from "lucide-react";
import {
  collection,
  getDocs,
  query,
  limit,
} from "firebase/firestore";
import jsPDF from "jspdf";
import { auth, db } from "../firebase";
import {
  INVOICE_SUPPLIERS,
  STANDARD_VAT_RATES,
  STANDARD_UNITS,
  InvoiceModuleType,
  InvoiceProductScope,
  InvoiceLineItem,
  InvoiceRecord,
  InvoiceProductTemplate,
  InvoicePrefillContext,
  InvoicePaymentMethod,
  InvoiceStatus,
  calculateInvoiceTotals,
  formatMoney,
  roundMoney,
  generateInvoicePdf,
} from "../services/invoiceService";
import {
  buildUblXmlFromInvoiceRecord,
  detectMedicalPiiInText,
} from "../services/ublXmlService";
import { InvoiceMonitoringPanel } from "./InvoiceMonitoringPanel";

interface InvoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  darkMode: boolean;
  profile: { name?: string; displayName?: string; role?: string } | null;
  clinicConfig?: { logoUrl?: string } | null;
  medicalRecords?: any[];
  initialPrefill?: InvoicePrefillContext | null;
  triggerPdfPrint: (doc: jsPDF, filename?: string, shouldDownload?: boolean) => void;
  logActivity?: (action: string, details: string) => void;
}

type ModalTab = "create" | "drafts" | "history" | "monitoring" | "catalog";

interface WorkspaceCompanyCounter {
  isConfigured: boolean;
  initialNumber: number | null;
  lastIssuedNumber: number | null;
  nextNumber: number | null;
  nextFormattedPreview: string | null;
  activationDate: string | null;
}

interface WorkspaceCompanySummary {
  companyKey: "optinoe" | "opticenter";
  moduleType: InvoiceModuleType;
  companyName: string;
  cui: string;
  cuiNormalized: string;
  regCom: string;
  address: string;
  city: string;
  county: string;
  iban: string;
  bank: string;
  swift: string;
  email: string;
  phone: string;
  vatPayer: boolean;
  defaultVatRate: number;
  vatExemptionNote: string;
  series: string;
  paddingLength: number;
  allowedRoles: string[];
  canIssueWithCurrentRole: boolean;
  realIssuingEnabled: boolean;
  realTransmissionEnabled: boolean;
  counter: WorkspaceCompanyCounter;
}

interface InvoiceDraftRecord {
  id: string;
  isDraft: true;
  moduleType: InvoiceModuleType;
  companyKey: "optinoe" | "opticenter";
  documentType: "standard" | "storno";
  originalInvoiceRef?: {
    invoiceId?: string;
    invoiceNumberFormatted: string;
    issueDate: string;
    reason?: string;
  } | null;
  issueDate: string;
  dueDate: string;
  paymentMethod: InvoicePaymentMethod;
  pricesIncludeVat: boolean;
  clientType: "pf" | "pj";
  clientName: string;
  clientCuiOrCnp: string;
  clientRegCom: string;
  clientAddress: string;
  clientPhone: string;
  clientEmail: string;
  notes: string;
  linkedOrderNumber: string;
  linkedPatientId: string;
  items: InvoiceLineItem[];
  grandTotalPreview: number;
  updatedAt: string;
  updatedBy?: string;
  createdAt: string;
}

type ManagedInvoiceRecord = InvoiceRecord & {
  storageSource?: "optical_facturare" | "historical_readonly";
  anafStatus?: string;
};

const CACHE_KEY_INVOICES = "optinoe_invoices_cache_v2";
const CACHE_KEY_PRODUCTS = "optinoe_invoice_products_cache_v2";
const STAFF_TOKEN_SESSION_KEY = "clinic_staff_role_token";

const purgeLegacyInvoiceLocalStorage = () => {
  try {
    localStorage.removeItem(CACHE_KEY_INVOICES);
    localStorage.removeItem(CACHE_KEY_PRODUCTS);
  } catch {
    // ignore storage errors
  }
};

const getTodayIso = () => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
};

const createEmptyLine = (defaultVatRate: number, defaultUnit = "buc"): InvoiceLineItem => ({
  id: `line_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
  name: "",
  unit: defaultUnit,
  quantity: 1,
  unitPrice: 0,
  vatRate: defaultVatRate,
  netAmount: 0,
  vatAmount: 0,
  totalAmount: 0,
});

const normalizeProductKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");

const generateIdempotencyKey = () => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `inv_${crypto.randomUUID()}`;
  }
  return `inv_${Date.now()}_${Math.random().toString(36).slice(2, 12)}_${Math.random().toString(36).slice(2, 8)}`;
};

const mapOpticalProductToTemplate = (raw: any): InvoiceProductTemplate => ({
  id: String(raw?.id || ""),
  moduleType:
    raw?.module === "medical" || raw?.module === "both" || raw?.module === "optical"
      ? raw.module
      : raw?.moduleType === "medical" || raw?.moduleType === "both"
        ? raw.moduleType
        : "optical",
  name: String(raw?.name || ""),
  unit: String(raw?.unit || "buc"),
  defaultPrice: Number(raw?.unitPrice ?? raw?.defaultPrice) || 0,
  vatRate: Number(raw?.vatRate) || 0,
  priceIncludesVat: raw?.priceIncludesVat !== false,
  usageCount: Number(raw?.usageCount) || 0,
  createdAt: String(raw?.createdAt || raw?.updatedAt || ""),
  updatedAt: String(raw?.updatedAt || ""),
});

const mapOpticalInvoiceToRecord = (raw: any): ManagedInvoiceRecord => {
  const mod: InvoiceModuleType = raw?.moduleType === "medical" ? "medical" : "optical";
  const fallbackSup = INVOICE_SUPPLIERS[mod];
  const rawSup = raw?.supplier || {};
  const mappedItems: InvoiceLineItem[] = Array.isArray(raw?.items)
    ? raw.items.map((it: any, idx: number) => ({
        id: String(it?.id || `line_${idx + 1}`),
        name: String(it?.name || ""),
        unit: String(it?.unit || (mod === "medical" ? "serv" : "buc")),
        quantity: Number(it?.quantity) || 0,
        unitPrice: Number(it?.unitPrice ?? it?.unitPriceNet) || 0,
        vatRate: Number(it?.vatRate) || 0,
        netAmount: Number(it?.netAmount ?? it?.lineNetAmount) || 0,
        vatAmount: Number(it?.vatAmount ?? it?.lineVatAmount) || 0,
        totalAmount: Number(it?.totalAmount ?? it?.lineGrossAmount) || 0,
      }))
    : [];

  const vatBreakdown = Array.isArray(raw?.vatBreakdown)
    ? raw.vatBreakdown
    : Array.isArray(raw?.totals?.vatBreakdown)
      ? raw.totals.vatBreakdown.map((vb: any) => ({
          rate: Number(vb?.rate) || 0,
          baseNet: Number(vb?.baseNet ?? vb?.taxableAmount) || 0,
          vatAmount: Number(vb?.vatAmount ?? vb?.taxAmount) || 0,
          total: roundMoney(
            (Number(vb?.baseNet ?? vb?.taxableAmount) || 0) +
              (Number(vb?.vatAmount ?? vb?.taxAmount) || 0),
          ),
        }))
      : [];

  return {
    id: String(raw?.id || ""),
    moduleType: mod,
    documentType: raw?.documentType === "storno" ? "storno" : "standard",
    series: String(raw?.series || fallbackSup.defaultSeries),
    number: Number(raw?.sequenceNumber ?? raw?.invoiceNumber ?? raw?.number) || 0,
    invoiceNumberFormatted: String(
      raw?.invoiceNumberFormatted || raw?.formattedNumber || raw?.id || "",
    ),
    issueDate: String(raw?.issueDate || getTodayIso()),
    dueDate: String(raw?.dueDate || raw?.issueDate || getTodayIso()),
    supplier: {
      ...fallbackSup,
      name: String(rawSup?.name || raw?.companyName || fallbackSup.name),
      cif: String(rawSup?.cui || rawSup?.cif || raw?.companyCui || fallbackSup.cif),
      regCom: String(rawSup?.regCom || fallbackSup.regCom),
      address: String(rawSup?.address || fallbackSup.address),
      iban: String(rawSup?.iban || fallbackSup.iban),
      bank: String(rawSup?.bank || fallbackSup.bank),
      email: String(rawSup?.email || fallbackSup.email),
      phone: String(rawSup?.phone || fallbackSup.phone),
      isVatPayer:
        typeof rawSup?.vatPayer === "boolean"
          ? rawSup.vatPayer
          : typeof rawSup?.isVatPayer === "boolean"
            ? rawSup.isVatPayer
            : fallbackSup.isVatPayer,
    },
    clientType: raw?.clientType === "pj" ? "pj" : "pf",
    clientName: String(raw?.clientName || ""),
    clientCuiOrCnp: String(raw?.clientCuiOrCnp || ""),
    clientRegCom: String(raw?.clientRegCom || ""),
    clientAddress: String(raw?.clientAddress || ""),
    clientPhone: String(raw?.clientPhone || ""),
    clientEmail: String(raw?.clientEmail || ""),
    items: mappedItems,
    pricesIncludeVat: raw?.pricesIncludeVat !== false,
    subtotalNet: Number(raw?.subtotalNet ?? raw?.totals?.subtotalNet) || 0,
    totalVat: Number(raw?.totalVat ?? raw?.totals?.totalVat) || 0,
    grandTotal: Number(raw?.grandTotal ?? raw?.totals?.grandTotal) || 0,
    vatBreakdown,
    paymentMethod: (raw?.paymentMethod || "Numerar") as InvoicePaymentMethod,
    status: (raw?.status === "incasata" ? "incasata" : "emisa") as InvoiceStatus,
    notes: String(raw?.notes || ""),
    linkedOrderNumber: String(raw?.linkedOrderNumber || ""),
    linkedPatientId: String(raw?.linkedPatientId || ""),
    originalInvoiceRef: raw?.originalInvoiceRef || undefined,
    spvStatus: raw?.spvStatus,
    spvUploadIndex: raw?.spvUploadIndex,
    spvXml: raw?.xmlContent || raw?.spvXml,
    createdBy: String(raw?.createdBy || ""),
    createdAt: String(raw?.createdAt || ""),
    updatedAt: String(raw?.updatedAt || raw?.createdAt || ""),
    storageSource: "optical_facturare",
    anafStatus: typeof raw?.anafStatus === "string" ? raw.anafStatus : undefined,
  };
};

export const InvoiceModal: React.FC<InvoiceModalProps> = ({
  isOpen,
  onClose,
  darkMode,
  profile,
  clinicConfig,
  medicalRecords = [],
  initialPrefill,
  triggerPdfPrint,
  logActivity,
}) => {
  const [activeTab, setActiveTab] = useState<ModalTab>("create");
  const [moduleType, setModuleType] = useState<InvoiceModuleType>("optical");

  // Stored data: optical-facturare invoices + read-only historical primary archive, drafts & catalog
  // Kept strictly in memory / sessionStorage (never persisted in localStorage)
  const [invoices, setInvoices] = useState<ManagedInvoiceRecord[]>(() => {
    purgeLegacyInvoiceLocalStorage();
    try {
      const raw = sessionStorage.getItem(CACHE_KEY_INVOICES);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });
  const [drafts, setDrafts] = useState<InvoiceDraftRecord[]>([]);
  const [workspaceCompanies, setWorkspaceCompanies] = useState<
    Partial<Record<"optinoe" | "opticenter", WorkspaceCompanySummary>>
  >({});
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [products, setProducts] = useState<InvoiceProductTemplate[]>(() => {
    purgeLegacyInvoiceLocalStorage();
    try {
      const raw = sessionStorage.getItem(CACHE_KEY_PRODUCTS);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });
  const [isLoadingData, setIsLoadingData] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isSavingDraft, setIsSavingDraft] = useState(false);

  // Feedback banner & section-level fiscal validation errors
  const [banner, setBanner] = useState<{ type: "success" | "error" | "info"; text: string } | null>(
    null,
  );
  const [fiscalErrors, setFiscalErrors] = useState<{
    client: string[];
    items: string[];
    notes: string[];
    other: string[];
  }>({ client: [], items: [], notes: [], other: [] });
  const [isDirtyDraft, setIsDirtyDraft] = useState<boolean>(false);

  // Active draft & idempotency key (per-submission atomic issuance token)
  const [activeDraftId, setActiveDraftId] = useState<string | null>(null);
  const [lastIssuedNumber, setLastIssuedNumber] = useState<string | null>(null);
  const pendingIdempotencyKeyRef = useRef<string | null>(null);
  const [issueDate, setIssueDate] = useState<string>(getTodayIso());
  const [dueDate, setDueDate] = useState<string>(getTodayIso());
  const [paymentMethod, setPaymentMethod] = useState<InvoicePaymentMethod>("Numerar");
  const [status, setStatus] = useState<InvoiceStatus>("incasata");
  const [pricesIncludeVat, setPricesIncludeVat] = useState<boolean>(true);
  const [autoSaveNewProducts, setAutoSaveNewProducts] = useState<boolean>(true);

  // Client fields
  const [clientType, setClientType] = useState<"pf" | "pj">("pf");
  const [clientName, setClientName] = useState<string>("");
  const [clientCuiOrCnp, setClientCuiOrCnp] = useState<string>("");
  const [clientRegCom, setClientRegCom] = useState<string>("");
  const [clientAddress, setClientAddress] = useState<string>("");
  const [clientPhone, setClientPhone] = useState<string>("");
  const [clientEmail, setClientEmail] = useState<string>("");
  const [isLookingUpAnafCui, setIsLookingUpAnafCui] = useState<boolean>(false);
  const lastAnafLookupCuiRef = useRef<string | null>(null);
  const [linkedOrderNumber, setLinkedOrderNumber] = useState<string>("");
  const [linkedPatientId, setLinkedPatientId] = useState<string>("");
  const [notes, setNotes] = useState<string>("");
  const [documentType, setDocumentType] = useState<"standard" | "storno">("standard");
  const [originalInvoiceRef, setOriginalInvoiceRef] = useState<{
    invoiceId?: string;
    invoiceNumberFormatted: string;
    issueDate: string;
    reason?: string;
  } | null>(null);

  // Patient quick-search dropdown
  const [patientSearch, setPatientSearch] = useState<string>("");
  const [showPatientDropdown, setShowPatientDropdown] = useState<boolean>(false);

  // Line items
  const [items, setItems] = useState<InvoiceLineItem[]>([
    createEmptyLine(INVOICE_SUPPLIERS.optical.defaultVatRate, "buc"),
  ]);
  const [quickProductSearch, setQuickProductSearch] = useState<string>("");

  // History filters
  const [historyFilterModule, setHistoryFilterModule] = useState<"all" | InvoiceModuleType>("all");
  const [historySearch, setHistorySearch] = useState<string>("");

  // Catalog form state
  const [catalogSearch, setCatalogSearch] = useState<string>("");
  const [catalogFilterScope, setCatalogFilterScope] = useState<"all" | InvoiceProductScope>("all");
  const [editingProductId, setEditingProductId] = useState<string | null>(null);
  const [prodName, setProdName] = useState<string>("");
  const [prodScope, setProdScope] = useState<InvoiceProductScope>("optical");
  const [prodUnit, setProdUnit] = useState<string>("buc");
  const [prodPrice, setProdPrice] = useState<string>("");
  const [prodVatRate, setProdVatRate] = useState<string>("19");
  const [prodIncludesVat, setProdIncludesVat] = useState<boolean>(true);
  const [confirmDeleteProdId, setConfirmDeleteProdId] = useState<string | null>(null);
  const [confirmDeleteDraftId, setConfirmDeleteDraftId] = useState<string | null>(null);
  const [deletingDraftId, setDeletingDraftId] = useState<string | null>(null);

  const activeCompanyKey: "optinoe" | "opticenter" =
    moduleType === "medical" ? "optinoe" : "opticenter";
  const activeCompanyCfg = workspaceCompanies[activeCompanyKey] || null;
  const activeSeries = activeCompanyCfg?.series || INVOICE_SUPPLIERS[moduleType].defaultSeries;
  const supplier = useMemo(() => {
    const base = INVOICE_SUPPLIERS[moduleType];
    if (!activeCompanyCfg) return base;
    return {
      ...base,
      name: activeCompanyCfg.companyName || base.name,
      cif: activeCompanyCfg.cui || base.cif,
      regCom: activeCompanyCfg.regCom || base.regCom,
      address: activeCompanyCfg.address || base.address,
      iban: activeCompanyCfg.iban || base.iban,
      bank: activeCompanyCfg.bank || base.bank,
      swift: activeCompanyCfg.swift || base.swift,
      email: activeCompanyCfg.email || base.email,
      phone: activeCompanyCfg.phone || base.phone,
      isVatPayer: activeCompanyCfg.vatPayer,
      defaultVatRate: activeCompanyCfg.defaultVatRate,
      defaultSeries: activeCompanyCfg.series || base.defaultSeries,
    };
  }, [moduleType, activeCompanyCfg]);

  const showNotice = useCallback((type: "success" | "error" | "info", text: string) => {
    setBanner({ type, text });
  }, []);

  useEffect(() => {
    if (!banner) return;
    const t = setTimeout(() => setBanner(null), 6000);
    return () => clearTimeout(t);
  }, [banner]);

  const categorizeFiscalErrors = useCallback((rawErrors: string[], piiFlags: string[] = []) => {
    const client: string[] = [];
    const items: string[] = [];
    const notes: string[] = [];
    const other: string[] = [];
    const pushUnique = (target: string[], msg: string) => {
      const clean = msg.trim();
      if (clean && !target.includes(clean)) target.push(clean);
    };
    [...rawErrors, ...piiFlags.map((f) => `Date medicale detectate: ${f}`)].forEach((msg) => {
      const lower = String(msg || "").toLowerCase();
      if (
        lower.includes("client") ||
        lower.includes("cumpărător") ||
        lower.includes("cumparator") ||
        lower.includes("cui") ||
        lower.includes("adres")
      ) {
        pushUnique(client, msg);
      } else if (
        lower.includes("linie") ||
        lower.includes("linia") ||
        lower.includes("produs") ||
        lower.includes("cantitat") ||
        lower.includes("preț") ||
        lower.includes("pret")
      ) {
        pushUnique(items, msg);
      } else if (lower.includes("observaț") || lower.includes("observat") || lower.includes("motiv")) {
        pushUnique(notes, msg);
      } else {
        pushUnique(other, msg);
      }
    });
    return { client, items, notes, other };
  }, []);

  // Reset pending idempotency key and section errors whenever form content changes
  useEffect(() => {
    pendingIdempotencyKeyRef.current = null;
    setFiscalErrors((prev) =>
      prev.client.length || prev.items.length || prev.notes.length || prev.other.length
        ? { client: [], items: [], notes: [], other: [] }
        : prev,
    );
    const hasMeaningfulInput =
      clientName.trim().length > 0 ||
      clientCuiOrCnp.trim().length > 0 ||
      clientAddress.trim().length > 0 ||
      notes.trim().length > 0 ||
      items.some((it) => it.name.trim().length > 0 || Number(it.unitPrice) > 0);
    setIsDirtyDraft(hasMeaningfulInput && !lastIssuedNumber);
  }, [
    moduleType,
    activeDraftId,
    documentType,
    issueDate,
    dueDate,
    paymentMethod,
    status,
    pricesIncludeVat,
    clientType,
    clientName,
    clientCuiOrCnp,
    clientAddress,
    notes,
    items,
    lastIssuedNumber,
  ]);

  const getBackendAuthHeaders = useCallback(async () => {
    const user = auth.currentUser;
    if (!user) {
      throw new Error("Sesiunea de autentificare nu este activă.");
    }
    const idToken = await user.getIdToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${idToken}`,
      "Content-Type": "application/json",
      "X-Clinic-App": "1",
    };
    try {
      const signedToken = sessionStorage.getItem(STAFF_TOKEN_SESSION_KEY);
      if (signedToken) {
        headers["X-Clinic-Staff-Token"] = signedToken;
      }
    } catch {
      // ignore sessionStorage read errors
    }
    return headers;
  }, []);

  // Load authoritative optical-facturare workspace (counters, invoices, drafts, catalog)
  // + read-only historical archive from primary Firebase (consultation & printing only).
  const loadDataFromFirestore = useCallback(async () => {
    setIsLoadingData(true);
    setWorkspaceError(null);
    try {
      const headers = await getBackendAuthHeaders();
      const [workspaceResp, historicalSnap] = await Promise.all([
        fetch("/api/invoice/workspace", { method: "GET", headers }),
        getDocs(query(collection(db, "invoices"), limit(500))).catch(() => null),
      ]);

      const workspacePayload = await workspaceResp.json().catch(() => null);
      if (!workspaceResp.ok || !workspacePayload?.success) {
        const msg =
          workspacePayload?.error ||
          "Nu s-a putut încărca spațiul de facturare din optical-facturare.";
        setWorkspaceError(msg);
      }

      const opticalInvoices: ManagedInvoiceRecord[] = Array.isArray(workspacePayload?.invoices)
        ? workspacePayload.invoices.map(mapOpticalInvoiceToRecord)
        : [];
      const opticalIds = new Set(opticalInvoices.map((i) => i.id));

      const historicalInvoices: ManagedInvoiceRecord[] = historicalSnap
        ? historicalSnap.docs
            .map((d) => ({
              ...(d.data() as InvoiceRecord),
              id: d.id,
              storageSource: "historical_readonly" as const,
            }))
            .filter((inv) => !opticalIds.has(inv.id || ""))
        : [];

      const mergedInvoices = [...opticalInvoices, ...historicalInvoices].sort((a, b) => {
        const dateDiff = (b.createdAt || b.issueDate || "").localeCompare(
          a.createdAt || a.issueDate || "",
        );
        if (dateDiff !== 0) return dateDiff;
        return (b.number || 0) - (a.number || 0);
      });

      const loadedDrafts: InvoiceDraftRecord[] = Array.isArray(workspacePayload?.drafts)
        ? workspacePayload.drafts.map((d: any) => ({
            ...d,
            isDraft: true as const,
            moduleType: d?.moduleType === "medical" ? "medical" : "optical",
            items: Array.isArray(d?.items)
              ? d.items.map((it: any, idx: number) => ({
                  id: String(it?.id || `draft_line_${idx + 1}`),
                  name: String(it?.name || ""),
                  unit: String(it?.unit || "buc"),
                  quantity: Number(it?.quantity) || 1,
                  unitPrice: Number(it?.unitPrice) || 0,
                  vatRate: Number(it?.vatRate) || 0,
                  netAmount: 0,
                  vatAmount: 0,
                  totalAmount: 0,
                }))
              : [],
          }))
        : [];

      const loadedProducts: InvoiceProductTemplate[] = Array.isArray(workspacePayload?.products)
        ? workspacePayload.products
            .map(mapOpticalProductToTemplate)
            .sort((a: InvoiceProductTemplate, b: InvoiceProductTemplate) =>
              a.name.localeCompare(b.name, "ro"),
            )
        : [];

      if (workspacePayload?.companies && typeof workspacePayload.companies === "object") {
        setWorkspaceCompanies(workspacePayload.companies);
      }

      setInvoices(mergedInvoices);
      setDrafts(loadedDrafts);
      if (workspaceResp.ok && workspacePayload?.success) {
        setProducts(loadedProducts);
      }

      try {
        purgeLegacyInvoiceLocalStorage();
        sessionStorage.setItem(CACHE_KEY_INVOICES, JSON.stringify(mergedInvoices.slice(0, 100)));
        if (workspaceResp.ok && workspacePayload?.success) {
          sessionStorage.setItem(CACHE_KEY_PRODUCTS, JSON.stringify(loadedProducts.slice(0, 200)));
        }
      } catch {
        // Ignore storage quota errors
      }

      return { loadedInvoices: mergedInvoices, loadedProducts, loadedDrafts };
    } catch (err) {
      console.error("Failed to load invoicing workspace:", err);
      const msg =
        err instanceof Error
          ? err.message
          : "Nu s-au putut încărca datele de facturare din optical-facturare.";
      setWorkspaceError(msg);
      showNotice("error", msg);
      return null;
    } finally {
      setIsLoadingData(false);
    }
  }, [getBackendAuthHeaders, showNotice]);

  // Reset form for a selected module (series & number preview come strictly from optical-facturare backend)
  const resetFormForModule = useCallback(
    (mod: InvoiceModuleType, prefill?: InvoicePrefillContext | null) => {
      const sup = INVOICE_SUPPLIERS[mod];
      setActiveDraftId(null);
      setLastIssuedNumber(null);
      pendingIdempotencyKeyRef.current = null;
      setModuleType(mod);
      const today = getTodayIso();
      setIssueDate(today);
      setDueDate(today);
      setPaymentMethod("Numerar");
      setStatus("incasata");
      setPricesIncludeVat(true);

      setClientType("pf");
      setClientName(prefill?.clientName || "");
      setClientCuiOrCnp(prefill?.clientCuiOrCnp || "");
      setClientRegCom("");
      setClientAddress(prefill?.clientAddress || "");
      setClientPhone(prefill?.clientPhone || "");
      setClientEmail(prefill?.clientEmail || "");
      setLinkedOrderNumber(prefill?.linkedOrderNumber || "");
      setLinkedPatientId(prefill?.linkedPatientId || "");
      setNotes(prefill?.notes || "");
      setDocumentType("standard");
      setOriginalInvoiceRef(null);
      setPatientSearch("");
      setShowPatientDropdown(false);

      if (prefill?.items && prefill.items.length > 0) {
        setItems(
          prefill.items.map((it, idx) => ({
            id: `prefill_${Date.now()}_${idx}`,
            name: it.name,
            unit: it.unit || (mod === "medical" ? "serv" : "buc"),
            quantity: it.quantity ?? 1,
            unitPrice: it.unitPrice ?? 0,
            vatRate: it.vatRate ?? sup.defaultVatRate,
            netAmount: 0,
            vatAmount: 0,
            totalAmount: 0,
          })),
        );
      } else {
        setItems([createEmptyLine(sup.defaultVatRate, mod === "medical" ? "serv" : "buc")]);
      }
    },
    [],
  );

  // On modal open: load workspace from optical-facturare + read-only historical archive
  useEffect(() => {
    if (!isOpen) return;
    setBanner(null);
    setConfirmDeleteProdId(null);
    setConfirmDeleteDraftId(null);
    setActiveTab("create");

    const targetMod: InvoiceModuleType = initialPrefill?.moduleType || "optical";
    resetFormForModule(targetMod, initialPrefill);
    void loadDataFromFirestore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialPrefill]);

  // Switch active supplier module (Ochelari <-> Consultatii); series & counter preview switch automatically from server config
  const handleSwitchModule = (newMod: InvoiceModuleType) => {
    const newSup = INVOICE_SUPPLIERS[newMod];
    if (newMod === moduleType && !lastIssuedNumber) {
      return;
    }

    setLastIssuedNumber(null);
    pendingIdempotencyKeyRef.current = null;
    setModuleType(newMod);

    // If user hasn't typed anything yet in items, refresh default VAT & unit
    const isEmptyDraft = items.length === 1 && !items[0].name.trim() && items[0].unitPrice === 0;
    if (isEmptyDraft) {
      setItems([createEmptyLine(newSup.defaultVatRate, newMod === "medical" ? "serv" : "buc")]);
    }
    setProdScope(newMod);
    setProdVatRate(String(newSup.defaultVatRate));
    setProdUnit(newMod === "medical" ? "serv" : "buc");
  };

  // Live totals calculation
  const totals = useMemo(
    () => calculateInvoiceTotals(items, pricesIncludeVat),
    [items, pricesIncludeVat],
  );

  // Memorized products filtered for the active invoicing module
  const activeModuleProducts = useMemo(() => {
    const q = quickProductSearch.trim().toLowerCase();
    return products.filter((p) => {
      const matchesScope = p.moduleType === moduleType || p.moduleType === "both";
      if (!matchesScope) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q);
    });
  }, [products, moduleType, quickProductSearch]);

  // Set of normalized saved product names for active module (to show bookmark indicator)
  const savedProductKeys = useMemo(() => {
    const set = new Set<string>();
    products.forEach((p) => {
      if (p.moduleType === moduleType || p.moduleType === "both") {
        set.add(normalizeProductKey(p.name));
      }
    });
    return set;
  }, [products, moduleType]);

  // Patient search suggestions
  const filteredPatients = useMemo(() => {
    const q = patientSearch.trim().toLowerCase();
    if (!q || q.length < 2) return [];
    return medicalRecords
      .filter((r) => {
        const name = (r.patientName || "").toLowerCase();
        const phone = (r.patientPhone || "").toLowerCase();
        const cnp = (r.patientCnp || "").toLowerCase();
        return name.includes(q) || phone.includes(q) || cnp.includes(q);
      })
      .slice(0, 8);
  }, [medicalRecords, patientSearch]);

  // Lookup company details from public ANAF registry by CUI (when Firmă PJ is selected)
  const handleLookupCompanyFromAnaf = async () => {
    const rawCui = clientCuiOrCnp.trim();
    if (!rawCui) {
      showNotice("error", "Introduceți mai întâi CUI-ul firmei pentru a prelua datele de la ANAF.");
      return;
    }

    setIsLookingUpAnafCui(true);
    try {
      const headers = await getBackendAuthHeaders();
      const resp = await fetch("/api/invoice/anaf-cui-lookup", {
        method: "POST",
        headers,
        body: JSON.stringify({ cui: rawCui }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success || !data?.company) {
        throw new Error(data?.error || "Nu s-au putut prelua datele firmei de la ANAF.");
      }

      const c = data.company as {
        cui: string;
        cif: string;
        isVatPayer: boolean;
        isInactive: boolean;
        name: string;
        regCom: string;
        address: string;
        phone: string;
        email: string;
      };

      const isDifferentCompany =
        lastAnafLookupCuiRef.current !== null && lastAnafLookupCuiRef.current !== c.cui;
      lastAnafLookupCuiRef.current = c.cui;

      setClientCuiOrCnp(c.cif || c.cui);
      if (c.name) setClientName(c.name);
      setClientRegCom(c.regCom || "");
      setClientAddress(c.address || "");
      if (c.phone) {
        setClientPhone(c.phone);
      } else if (isDifferentCompany) {
        setClientPhone("");
      }
      if (c.email) {
        setClientEmail(c.email);
      } else if (isDifferentCompany) {
        setClientEmail("");
      }

      showNotice(
        c.isInactive ? "info" : "success",
        `Date preluate de la ANAF pentru ${c.name} (${c.cif}${c.isVatPayer ? ", plătitor TVA" : ", neplătitor TVA"}${c.isInactive ? " — ATENȚIE: contribuabil inactiv" : ""}).`,
      );
    } catch (err) {
      showNotice(
        "error",
        err instanceof Error ? err.message : "Nu s-au putut prelua datele de la ANAF.",
      );
    } finally {
      setIsLookingUpAnafCui(false);
    }
  };

  // Line item handlers
  const handleAddLine = () => {
    setItems((prev) => [
      ...prev,
      createEmptyLine(supplier.defaultVatRate, moduleType === "medical" ? "serv" : "buc"),
    ]);
  };

  const handleUpdateLine = (id: string, patch: Partial<InvoiceLineItem>) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)));
  };

  const handleRemoveLine = (id: string) => {
    setItems((prev) => {
      const filtered = prev.filter((it) => it.id !== id);
      return filtered.length > 0
        ? filtered
        : [createEmptyLine(supplier.defaultVatRate, moduleType === "medical" ? "serv" : "buc")];
    });
  };

  const handleInsertProductFromCatalog = (prod: InvoiceProductTemplate) => {
    const newLine: InvoiceLineItem = {
      id: `line_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: prod.name,
      unit: prod.unit || (moduleType === "medical" ? "serv" : "buc"),
      quantity: 1,
      unitPrice: Number(prod.defaultPrice) || 0,
      vatRate: Number(prod.vatRate) || 0,
      netAmount: 0,
      vatAmount: 0,
      totalAmount: 0,
    };

    setItems((prev) => {
      // Replace the single empty placeholder line if untouched
      if (prev.length === 1 && !prev[0].name.trim() && prev[0].unitPrice === 0) {
        return [newLine];
      }
      return [...prev, newLine];
    });
  };

  // Persist a single product template exclusively in optical-facturare via backend API
  const upsertProductTemplate = useCallback(
    async (
      payload: {
        id?: string;
        name: string;
        moduleType: InvoiceProductScope;
        unit: string;
        defaultPrice: number;
        vatRate: number;
        priceIncludesVat: boolean;
        usageCount?: number;
      },
      silent = false,
    ): Promise<InvoiceProductTemplate | null> => {
      const cleanName = payload.name.trim().slice(0, 200);
      if (!cleanName) return null;

      const existingById = payload.id ? products.find((p) => p.id === payload.id) : undefined;
      const existingByName = !existingById
        ? products.find(
            (p) =>
              normalizeProductKey(p.name) === normalizeProductKey(cleanName) &&
              (p.moduleType === payload.moduleType || p.moduleType === "both"),
          )
        : undefined;

      const targetId = existingById?.id || existingByName?.id || undefined;

      try {
        const headers = await getBackendAuthHeaders();
        const resp = await fetch("/api/invoice/products", {
          method: "POST",
          headers,
          body: JSON.stringify({
            id: targetId,
            name: cleanName,
            module: payload.moduleType,
            unit: (payload.unit || "buc").trim().slice(0, 20) || "buc",
            unitPrice: Math.max(0, roundMoney(Number(payload.defaultPrice) || 0)),
            vatRate: Math.min(100, Math.max(0, roundMoney(Number(payload.vatRate) || 0))),
            priceIncludesVat: Boolean(payload.priceIncludesVat),
          }),
        });
        const data = await resp.json().catch(() => null);
        if (!resp.ok || !data?.success || !data?.product) {
          throw new Error(data?.error || "Nu s-a putut memora produsul în optical-facturare.");
        }

        const saved = mapOpticalProductToTemplate(data.product);
        setProducts((prev) => {
          const exists = prev.some((p) => p.id === saved.id);
          const next = exists
            ? prev.map((p) => (p.id === saved.id ? saved : p))
            : [saved, ...prev];
          try {
            sessionStorage.setItem(CACHE_KEY_PRODUCTS, JSON.stringify(next.slice(0, 200)));
          } catch {
            // ignore
          }
          return next;
        });
        if (!silent) {
          showNotice(
            "success",
            `Produsul „${cleanName}” (TVA ${saved.vatRate}%) a fost memorat în optical-facturare.`,
          );
        }
        return saved;
      } catch (err) {
        console.error("Failed to save invoice product:", err);
        if (!silent) {
          showNotice(
            "error",
            err instanceof Error ? err.message : "Nu s-a putut memora produsul. Încercați din nou.",
          );
        }
        return null;
      }
    },
    [products, getBackendAuthHeaders, showNotice],
  );

  // Save a line directly from the invoice table
  const handleSaveLineToCatalog = async (line: InvoiceLineItem) => {
    if (!line.name.trim()) {
      showNotice("error", "Introduceți denumirea produsului/serviciului înainte de a-l memora.");
      return;
    }
    await upsertProductTemplate({
      name: line.name,
      moduleType,
      unit: line.unit || "buc",
      defaultPrice: line.unitPrice,
      vatRate: line.vatRate,
      priceIncludesVat: pricesIncludeVat,
    });
  };

  // Save or update a draft strictly in optical-facturare (invoice_drafts) — NEVER allocates invoice numbers
  const handleSaveDraft = async () => {
    setIsSavingDraft(true);
    try {
      const headers = await getBackendAuthHeaders();
      const resp = await fetch("/api/invoice/drafts", {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: activeDraftId || undefined,
          moduleType,
          documentType,
          originalInvoiceRef: documentType === "storno" ? originalInvoiceRef : null,
          issueDate: issueDate || getTodayIso(),
          dueDate: dueDate || issueDate || getTodayIso(),
          paymentMethod,
          pricesIncludeVat,
          clientType,
          clientName: clientName.trim(),
          clientCuiOrCnp: clientCuiOrCnp.trim(),
          clientRegCom: clientRegCom.trim(),
          clientAddress: clientAddress.trim(),
          clientPhone: clientPhone.trim(),
          clientEmail: clientEmail.trim(),
          notes: notes.trim(),
          linkedOrderNumber: linkedOrderNumber.trim(),
          linkedPatientId: linkedPatientId.trim(),
          items: items.map((it) => ({
            id: it.id,
            name: it.name,
            unit: it.unit,
            quantity: Number(it.quantity) || 1,
            unitPrice: Number(it.unitPrice) || 0,
            vatRate: Number(it.vatRate) || 0,
          })),
          grandTotalPreview: totals.grandTotal,
        }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success || !data?.draft) {
        throw new Error(data?.error || "Nu s-a putut salva ciorna în optical-facturare.");
      }

      const savedDraft: InvoiceDraftRecord = {
        ...data.draft,
        isDraft: true,
        moduleType: data.draft.moduleType === "medical" ? "medical" : "optical",
        items: Array.isArray(data.draft.items) ? data.draft.items : [],
      };
      setActiveDraftId(savedDraft.id);
      setDrafts((prev) => {
        const exists = prev.some((d) => d.id === savedDraft.id);
        return exists
          ? prev.map((d) => (d.id === savedDraft.id ? savedDraft : d))
          : [savedDraft, ...prev];
      });
      setIsDirtyDraft(false);
      showNotice(
        "success",
        "Ciorna a fost salvată în optical-facturare (fără consum de număr fiscal).",
      );
    } catch (err) {
      console.error("Failed to save draft:", err);
      showNotice(
        "error",
        err instanceof Error ? err.message : "Nu s-a putut salva ciorna de factură.",
      );
    } finally {
      setIsSavingDraft(false);
    }
  };

  // Load a saved draft into the form for editing or definitive issuance
  const handleLoadDraft = (draft: InvoiceDraftRecord) => {
    setActiveDraftId(draft.id);
    setLastIssuedNumber(null);
    pendingIdempotencyKeyRef.current = null;
    setModuleType(draft.moduleType);
    setDocumentType(draft.documentType === "storno" ? "storno" : "standard");
    setOriginalInvoiceRef(draft.originalInvoiceRef || null);
    setIssueDate(draft.issueDate || getTodayIso());
    setDueDate(draft.dueDate || draft.issueDate || getTodayIso());
    setPaymentMethod((draft.paymentMethod || "Numerar") as InvoicePaymentMethod);
    setStatus("incasata");
    setPricesIncludeVat(draft.pricesIncludeVat !== false);
    setClientType(draft.clientType === "pj" ? "pj" : "pf");
    setClientName(draft.clientName || "");
    setClientCuiOrCnp(draft.clientCuiOrCnp || "");
    setClientRegCom(draft.clientRegCom || "");
    setClientAddress(draft.clientAddress || "");
    setClientPhone(draft.clientPhone || "");
    setClientEmail(draft.clientEmail || "");
    setLinkedOrderNumber(draft.linkedOrderNumber || "");
    setLinkedPatientId(draft.linkedPatientId || "");
    setNotes(draft.notes || "");
    setItems(
      draft.items && draft.items.length > 0
        ? draft.items.map((it, idx) => ({
            id: it.id || `draft_line_${Date.now()}_${idx}`,
            name: it.name || "",
            unit: it.unit || (draft.moduleType === "medical" ? "serv" : "buc"),
            quantity: Number(it.quantity) || 1,
            unitPrice: Number(it.unitPrice) || 0,
            vatRate: Number(it.vatRate) || 0,
            netAmount: 0,
            vatAmount: 0,
            totalAmount: 0,
          }))
        : [
            createEmptyLine(
              INVOICE_SUPPLIERS[draft.moduleType].defaultVatRate,
              draft.moduleType === "medical" ? "serv" : "buc",
            ),
          ],
    );
    setActiveTab("create");
    showNotice("info", "Ciorna a fost încărcată în formular.");
  };

  // Delete ONLY drafts (issued invoices are strictly immutable & cannot be deleted)
  const handleDeleteDraft = async (draft: InvoiceDraftRecord) => {
    setDeletingDraftId(draft.id);
    try {
      const headers = await getBackendAuthHeaders();
      const resp = await fetch(`/api/invoice/drafts/${encodeURIComponent(draft.id)}`, {
        method: "DELETE",
        headers,
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        throw new Error(data?.error || "Nu s-a putut șterge ciorna.");
      }
      setDrafts((prev) => prev.filter((d) => d.id !== draft.id));
      if (activeDraftId === draft.id) {
        setActiveDraftId(null);
      }
      setConfirmDeleteDraftId(null);
      showNotice("info", "Ciorna a fost ștearsă (contoarele de numerotare nu sunt afectate).");
    } catch (err) {
      console.error("Failed to delete draft:", err);
      showNotice("error", err instanceof Error ? err.message : "Nu s-a putut șterge ciorna.");
    } finally {
      setDeletingDraftId(null);
    }
  };

  // Issue definitive invoice atomically via backend /api/invoice/issue (exclusively in optical-facturare)
  const handleSaveInvoice = async (mode: "save" | "print" | "download") => {
    const cleanClient = clientName.trim();
    if (!cleanClient) {
      setFiscalErrors({
        client: ["Introduceți numele cumpărătorului / pacientului."],
        items: [],
        notes: [],
        other: [],
      });
      showNotice("error", "Introduceți numele cumpărătorului / pacientului.");
      return;
    }

    if (clientType === "pj" && !clientCuiOrCnp.trim()) {
      setFiscalErrors({
        client: ["Pentru persoană juridică (PJ), CUI-ul clientului este obligatoriu."],
        items: [],
        notes: [],
        other: [],
      });
      showNotice("error", "Pentru persoană juridică (PJ), CUI-ul clientului este obligatoriu.");
      return;
    }

    const validItems = totals.computedItems.filter((it) => it.name.trim().length > 0);
    if (validItems.length === 0) {
      setFiscalErrors({
        client: [],
        items: ["Adăugați cel puțin un produs sau serviciu pe factură."],
        notes: [],
        other: [],
      });
      showNotice("error", "Adăugați cel puțin un produs sau serviciu pe factură.");
      return;
    }

    // Strictly block medical diagnoses or clinical data from fiscal documents (including clientAddress)
    const piiFlags: string[] = [];
    const scanText = (label: string, val: string) => {
      const hits = detectMedicalPiiInText(val);
      if (hits.length > 0) piiFlags.push(`${label} (${hits.join(", ")})`);
    };
    scanText("Client", cleanClient);
    scanText("Adresă client", clientAddress);
    scanText("Observații", notes);
    validItems.forEach((it, idx) => scanText(`Linia ${idx + 1}`, it.name));
    if (piiFlags.length > 0) {
      setFiscalErrors(categorizeFiscalErrors([], piiFlags));
      showNotice(
        "error",
        `Documentele fiscale nu pot conține date medicale sau diagnostice: ${piiFlags.join("; ")}.`,
      );
      return;
    }

    if (documentType === "storno" && !originalInvoiceRef?.invoiceNumberFormatted) {
      showNotice("error", "Factura de stornare necesită referința către factura originală.");
      return;
    }

    if (activeCompanyCfg && !activeCompanyCfg.realIssuingEnabled) {
      showNotice(
        "error",
        `Emiterea reală de facturi este dezactivată de administrator pentru ${supplier.name}. Puteți salva documentul ca Ciornă (Draft) fără consum de numere.`,
      );
      return;
    }

    if (!pendingIdempotencyKeyRef.current) {
      pendingIdempotencyKeyRef.current = generateIdempotencyKey();
    }
    const idempotencyKey = pendingIdempotencyKeyRef.current;

    const trimmedPhone = clientPhone.trim().slice(0, 40);
    const safePhone = trimmedPhone.length >= 5 ? trimmedPhone : "";

    setIsSaving(true);
    try {
      const headers = await getBackendAuthHeaders();
      const resp = await fetch("/api/invoice/issue", {
        method: "POST",
        headers,
        body: JSON.stringify({
          idempotencyKey,
          moduleType,
          companyKey: activeCompanyKey,
          draftId: activeDraftId || undefined,
          documentType,
          originalInvoiceRef: documentType === "storno" ? originalInvoiceRef : null,
          issueDate: issueDate || getTodayIso(),
          dueDate: dueDate || issueDate || getTodayIso(),
          paymentMethod,
          status: status === "incasata" ? "incasata" : "emisa",
          pricesIncludeVat,
          clientType,
          clientName: cleanClient.slice(0, 200),
          clientCuiOrCnp: clientCuiOrCnp.trim().slice(0, 40),
          clientRegCom: clientRegCom.trim().slice(0, 60),
          clientAddress: clientAddress.trim().slice(0, 300),
          clientPhone: safePhone,
          clientEmail: clientEmail.trim().slice(0, 150),
          items: validItems.map((it) => ({
            id: it.id,
            name: it.name.trim().slice(0, 200),
            unit: (it.unit || "buc").trim().slice(0, 20),
            quantity: Number(it.quantity) || 1,
            unitPrice: roundMoney(Number(it.unitPrice) || 0),
            vatRate: roundMoney(Number(it.vatRate) || 0),
          })),
          notes: notes.trim().slice(0, 1000),
          linkedOrderNumber: linkedOrderNumber.trim().slice(0, 60),
          linkedPatientId: linkedPatientId.trim().slice(0, 120),
          issuedByName: (
            profile?.displayName ||
            profile?.name ||
            profile?.role ||
            "Personal Clinică"
          ).slice(0, 120),
        }),
      });

      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success || !data?.invoice) {
        const srvErrors = Array.isArray(data?.validationErrors) ? data.validationErrors : [];
        const srvPii = Array.isArray(data?.medicalPiiFlags) ? data.medicalPiiFlags : [];
        if (srvErrors.length > 0 || srvPii.length > 0) {
          setFiscalErrors(categorizeFiscalErrors(srvErrors, srvPii));
        }
        showNotice(
          "error",
          data?.error || "Emiterea atomică a facturii în optical-facturare a eșuat.",
        );
        return;
      }
      setFiscalErrors({ client: [], items: [], notes: [], other: [] });

      const savedRecord = mapOpticalInvoiceToRecord({
        ...data.invoice,
        id: data.invoiceId || data.invoice.id,
      });

      // Auto-memorize new products in optical-facturare if checked
      let memorizedCount = 0;
      if (autoSaveNewProducts && !data.idempotentReplay) {
        const seenInThisInvoice = new Set<string>();
        for (const line of validItems) {
          const key = normalizeProductKey(line.name);
          if (seenInThisInvoice.has(key)) continue;
          seenInThisInvoice.add(key);

          const alreadyExists = products.find(
            (p) =>
              normalizeProductKey(p.name) === key &&
              (p.moduleType === moduleType || p.moduleType === "both"),
          );

          if (!alreadyExists) {
            const added = await upsertProductTemplate(
              {
                name: line.name,
                moduleType,
                unit: line.unit || "buc",
                defaultPrice: line.unitPrice,
                vatRate: line.vatRate,
                priceIncludesVat: pricesIncludeVat,
                usageCount: 1,
              },
              true,
            );
            if (added) memorizedCount++;
          }
        }
      }

      setInvoices((prev) => {
        const withoutDup = prev.filter((item) => item.id !== savedRecord.id);
        const updatedList = [savedRecord, ...withoutDup];
        try {
          sessionStorage.setItem(CACHE_KEY_INVOICES, JSON.stringify(updatedList.slice(0, 100)));
        } catch {
          // ignore
        }
        return updatedList;
      });

      if (activeDraftId) {
        setDrafts((prev) => prev.filter((d) => d.id !== activeDraftId));
        setActiveDraftId(null);
      }
      setIsDirtyDraft(false);
      pendingIdempotencyKeyRef.current = null;
      setLastIssuedNumber(savedRecord.invoiceNumberFormatted);
      setDocumentType("standard");
      setOriginalInvoiceRef(null);

      logActivity?.(
        documentType === "storno" ? "Emitere Factură Storno" : "Emitere Factură",
        `${savedRecord.invoiceNumberFormatted} (${supplier.name}) — ${cleanClient} — ${formatMoney(savedRecord.grandTotal)} RON`,
      );

      if (mode === "print" || mode === "download") {
        generateInvoicePdf(savedRecord, triggerPdfPrint, {
          shouldDownload: mode === "download",
          logoUrl: clinicConfig?.logoUrl,
        });
      }

      const memSuffix =
        memorizedCount > 0
          ? ` (${memorizedCount} ${memorizedCount === 1 ? "produs nou memorat" : "produse noi memorate"} în optical-facturare)`
          : "";
      showNotice(
        "success",
        `Factura ${savedRecord.invoiceNumberFormatted} (${formatMoney(savedRecord.grandTotal)} RON) a fost emisă atomic în optical-facturare${memSuffix}.`,
      );

      // Refresh authoritative server counters & workspace list
      void loadDataFromFirestore();
    } catch (err) {
      console.error("Error issuing invoice:", err);
      showNotice(
        "error",
        err instanceof Error
          ? err.message
          : "Eroare la emiterea atomică a facturii în optical-facturare.",
      );
    } finally {
      setIsSaving(false);
    }
  };

  // Prepare a new Storno / Correction invoice (code 381) referencing an immutable issued invoice
  const handlePrepareStornoInvoice = (inv: ManagedInvoiceRecord) => {
    const sup = INVOICE_SUPPLIERS[inv.moduleType];
    setActiveDraftId(null);
    setLastIssuedNumber(null);
    pendingIdempotencyKeyRef.current = null;
    setModuleType(inv.moduleType);
    const today = getTodayIso();
    setIssueDate(today);
    setDueDate(today);
    setPaymentMethod(inv.paymentMethod || "Numerar");
    setStatus("emisa");
    setPricesIncludeVat(inv.pricesIncludeVat ?? true);
    setClientType(inv.clientType || "pf");
    setClientName(inv.clientName || "");
    setClientCuiOrCnp(inv.clientCuiOrCnp || "");
    setClientRegCom(inv.clientRegCom || "");
    setClientAddress(inv.clientAddress || "");
    setClientPhone(inv.clientPhone || "");
    setClientEmail(inv.clientEmail || "");
    setLinkedOrderNumber(inv.linkedOrderNumber || "");
    setLinkedPatientId(inv.linkedPatientId || "");
    setDocumentType("storno");
    setOriginalInvoiceRef({
      invoiceId: inv.id,
      invoiceNumberFormatted: inv.invoiceNumberFormatted,
      issueDate: inv.issueDate,
      reason: `Stornare factură ${inv.invoiceNumberFormatted}`,
    });
    setNotes(
      `Stornare / corecție pentru factura originală ${inv.invoiceNumberFormatted} din ${inv.issueDate}.`,
    );
    setItems(
      inv.items && inv.items.length > 0
        ? inv.items.map((it, idx) => ({
            ...it,
            id: `storno_${Date.now()}_${idx}`,
            quantity: it.quantity > 0 ? -Math.abs(it.quantity) : it.quantity,
          }))
        : [createEmptyLine(sup.defaultVatRate)],
    );
    setActiveTab("create");
    showNotice(
      "info",
      `Mod Stornare (381) pregătit cu referință la factura originală ${inv.invoiceNumberFormatted}. Factura originală rămâne nemodificată.`,
    );
  };

  // Download RO_CIUS UBL 2.1 XML directly from History
  const handleDownloadInvoiceXml = (inv: ManagedInvoiceRecord) => {
    if (inv.spvXml) {
      const blob = new Blob([inv.spvXml], { type: "application/xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `eFactura_${inv.invoiceNumberFormatted.replace(/[^A-Za-z0-9_-]/g, "_")}.xml`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      return;
    }
    const generated = buildUblXmlFromInvoiceRecord(inv);
    if (!generated.xml) {
      showNotice("error", "Nu s-a putut genera fișierul XML UBL 2.1 RO_CIUS.");
      return;
    }
    const blob = new Blob([generated.xml], { type: "application/xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `eFactura_UBL21_${inv.invoiceNumberFormatted.replace(/[^A-Za-z0-9_-]/g, "_")}.xml`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  // Quick payment collection status update ONLY for optical-facturare invoices (historical primary invoices are strictly read-only)
  const handleUpdateInvoiceStatus = async (inv: ManagedInvoiceRecord, newStatus: InvoiceStatus) => {
    if (!inv.id) return;
    if (inv.storageSource !== "optical_facturare") {
      showNotice(
        "info",
        "Facturile istorice din baza principală sunt exclusiv pentru consultare și imprimare.",
      );
      return;
    }
    if (newStatus === "anulata") {
      showNotice(
        "info",
        "Facturile emise definitiv nu se șterg și nu se suprascriu; utilizați „Stornează / Corectează”.",
      );
      return;
    }
    try {
      const headers = await getBackendAuthHeaders();
      const resp = await fetch("/api/invoice/payment-status", {
        method: "POST",
        headers,
        body: JSON.stringify({ invoiceId: inv.id, status: newStatus }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        throw new Error(data?.error || "Nu s-a putut actualiza statusul încasării.");
      }
      const updatedAt = data.updatedAt || new Date().toISOString();
      const updatedList = invoices.map((i) =>
        i.id === inv.id ? { ...i, status: newStatus, updatedAt } : i,
      );
      setInvoices(updatedList);
      try {
        sessionStorage.setItem(CACHE_KEY_INVOICES, JSON.stringify(updatedList.slice(0, 100)));
      } catch {
        // ignore
      }
      showNotice(
        "success",
        `Factura ${inv.invoiceNumberFormatted} a fost marcată ca „Încasată”.`,
      );
    } catch (err) {
      console.error("Failed to update invoice status:", err);
      showNotice(
        "error",
        err instanceof Error ? err.message : "Nu s-a putut actualiza statusul încasării.",
      );
    }
  };

  // Catalog CRUD handlers (exclusively via optical-facturare backend endpoints)
  const handleSaveCatalogProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prodName.trim()) {
      showNotice("error", "Introduceți denumirea produsului / serviciului.");
      return;
    }
    const saved = await upsertProductTemplate({
      id: editingProductId || undefined,
      name: prodName,
      moduleType: prodScope,
      unit: prodUnit || "buc",
      defaultPrice: Number(prodPrice) || 0,
      vatRate: Number(prodVatRate) || 0,
      priceIncludesVat: prodIncludesVat,
    });
    if (saved) {
      setEditingProductId(null);
      setProdName("");
      setProdPrice("");
      setProdUnit(prodScope === "medical" ? "serv" : "buc");
      setProdVatRate(String(prodScope === "medical" ? 0 : 19));
    }
  };

  const handleEditCatalogProduct = (p: InvoiceProductTemplate) => {
    setEditingProductId(p.id || null);
    setProdName(p.name);
    setProdScope(p.moduleType);
    setProdUnit(p.unit || "buc");
    setProdPrice(String(p.defaultPrice ?? 0));
    setProdVatRate(String(p.vatRate ?? 0));
    setProdIncludesVat(p.priceIncludesVat ?? true);
  };

  const handleDeleteCatalogProduct = async (p: InvoiceProductTemplate) => {
    if (!p.id) return;
    try {
      const headers = await getBackendAuthHeaders();
      const resp = await fetch(`/api/invoice/products/${encodeURIComponent(p.id)}`, {
        method: "DELETE",
        headers,
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        throw new Error(data?.error || "Nu s-a putut șterge produsul.");
      }
      const updated = products.filter((item) => item.id !== p.id);
      setProducts(updated);
      try {
        sessionStorage.setItem(CACHE_KEY_PRODUCTS, JSON.stringify(updated.slice(0, 200)));
      } catch {
        // ignore
      }
      setConfirmDeleteProdId(null);
      showNotice("info", `Produsul „${p.name}” a fost șters din catalogul optical-facturare.`);
    } catch (err) {
      console.error("Failed to delete catalog product:", err);
      showNotice("error", err instanceof Error ? err.message : "Nu s-a putut șterge produsul.");
    }
  };

  // Filtered History list & KPIs
  const filteredHistory = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    return invoices.filter((inv) => {
      if (historyFilterModule !== "all" && inv.moduleType !== historyFilterModule) return false;
      if (!q) return true;
      return (
        (inv.invoiceNumberFormatted || "").toLowerCase().includes(q) ||
        (inv.clientName || "").toLowerCase().includes(q) ||
        (inv.clientCuiOrCnp || "").toLowerCase().includes(q) ||
        (inv.linkedOrderNumber || "").toLowerCase().includes(q)
      );
    });
  }, [invoices, historyFilterModule, historySearch]);

  const historyStats = useMemo(() => {
    const active = filteredHistory.filter((i) => i.status !== "anulata");
    const totalIssued = active.reduce((acc, i) => acc + (Number(i.grandTotal) || 0), 0);
    const totalCollected = active
      .filter((i) => i.status === "incasata")
      .reduce((acc, i) => acc + (Number(i.grandTotal) || 0), 0);
    return {
      count: filteredHistory.length,
      activeCount: active.length,
      totalIssued: roundMoney(totalIssued),
      totalCollected: roundMoney(totalCollected),
    };
  }, [filteredHistory]);

  // Filtered catalog list
  const filteredCatalog = useMemo(() => {
    const q = catalogSearch.trim().toLowerCase();
    return products.filter((p) => {
      if (catalogFilterScope !== "all" && p.moduleType !== catalogFilterScope) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q);
    });
  }, [products, catalogFilterScope, catalogSearch]);

  // Layout refs (fixed 1:1 full-size modal across all tabs so nothing shrinks or jumps on tab switch)
  const modalBoxRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const bannerRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const createMeasureRef = useRef<HTMLDivElement | null>(null);
  const tabFixedHeaderRef = useRef<HTMLDivElement | null>(null);

  if (!isOpen) return null;

  const isOptical = moduleType === "optical";

  const surfaceCls = darkMode
    ? "bg-slate-900 text-slate-100 border-slate-700"
    : "bg-white text-slate-900 border-slate-200";
  const subSurfaceCls = darkMode
    ? "bg-slate-800/70 border-slate-700/80"
    : "bg-slate-50 border-slate-200";
  const inputCls = darkMode
    ? "bg-slate-800 border-slate-700 text-slate-100 placeholder-slate-500 focus:border-teal-500 focus:ring-teal-500/20"
    : "bg-white border-slate-300 text-slate-900 placeholder-slate-400 focus:border-teal-600 focus:ring-teal-500/20";

  return (
    <AnimatePresence>
      <div className="fixed inset-0 z-[80] flex items-center justify-center p-2 sm:p-4 bg-slate-950/65 backdrop-blur-sm overflow-hidden">
        <motion.div
          ref={modalBoxRef}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className={`w-full h-full relative rounded-2xl border shadow-2xl overflow-hidden ${surfaceCls}`}
        >
          <div className="w-full h-full flex flex-col overflow-hidden">
          {/* Top Header */}
          <div
            ref={headerRef}
            className={`relative pl-4 sm:pl-6 pr-16 sm:pr-18 py-2.5 border-b flex flex-wrap items-center justify-between gap-3 shrink-0 ${
              darkMode ? "bg-slate-900 border-slate-800" : "bg-slate-50/90 border-slate-200"
            }`}
          >
            <div className="flex items-center gap-3">
              <div
                className={`p-2.5 rounded-xl text-white shadow-sm ${
                  isOptical
                    ? "bg-gradient-to-br from-teal-600 to-emerald-700"
                    : "bg-gradient-to-br from-blue-600 to-indigo-700"
                }`}
              >
                <Receipt className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-lg sm:text-xl font-bold leading-tight">
                  Modul Facturare — Ochelari &amp; Consultații
                </h2>
                <div className="flex flex-wrap items-center gap-2 mt-0.5">
                  <p className={`text-sm ${darkMode ? "text-slate-400" : "text-slate-500"}`}>
                    Facturare separată pe firmă, TVA individual pe fiecare produs și catalog memorat
                  </p>
                  {activeCompanyCfg && (
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-semibold border ${
                        activeCompanyCfg.realIssuingEnabled
                          ? "bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800"
                          : "bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-950/50 dark:text-amber-200 dark:border-amber-800"
                      }`}
                    >
                      {activeCompanyCfg.realIssuingEnabled ? (
                        <CheckCircle2 className="w-3 h-3 shrink-0" />
                      ) : (
                        <Lock className="w-3 h-3 shrink-0" />
                      )}
                      {activeCompanyCfg.realIssuingEnabled
                        ? "Emitere reală activă"
                        : "Mod protejat — doar ciorne"}
                    </span>
                  )}
                  {(activeDraftId || isDirtyDraft) && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-semibold border bg-indigo-50 text-indigo-800 border-indigo-200 dark:bg-indigo-950/50 dark:text-indigo-200 dark:border-indigo-800">
                      <FileText className="w-3 h-3 shrink-0" />
                      {activeDraftId ? "Ciornă activă" : "Ciornă nesalvată"}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Navigation Tabs */}
            <div className="flex flex-wrap lg:flex-nowrap items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setActiveTab("create")}
                className={`px-3.5 py-2 rounded-lg text-sm font-semibold flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                  activeTab === "create"
                    ? isOptical
                      ? "bg-teal-600 text-white shadow-sm"
                      : "bg-blue-600 text-white shadow-sm"
                    : darkMode
                      ? "bg-slate-800 text-slate-300 hover:bg-slate-700"
                      : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
              >
                <FilePlus2 className="w-4 h-4 shrink-0" />
                <span>{activeDraftId ? "Editare Ciornă" : "Emitere Factură"}</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab("drafts")}
                className={`px-3.5 py-2 rounded-lg text-sm font-semibold flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                  activeTab === "drafts"
                    ? "bg-indigo-600 text-white shadow-sm"
                    : darkMode
                      ? "bg-slate-800 text-slate-300 hover:bg-slate-700"
                      : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
              >
                <FileText className="w-4 h-4 shrink-0" />
                <span>Ciorne ({drafts.length})</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab("history")}
                className={`px-3.5 py-2 rounded-lg text-sm font-semibold flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                  activeTab === "history"
                    ? "bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 shadow-sm"
                    : darkMode
                      ? "bg-slate-800 text-slate-300 hover:bg-slate-700"
                      : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
              >
                <History className="w-4 h-4 shrink-0" />
                <span>Istoric ({invoices.length})</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab("monitoring")}
                className={`px-3.5 py-2 rounded-lg text-sm font-semibold flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                  activeTab === "monitoring"
                    ? "bg-sky-600 text-white shadow-sm"
                    : darkMode
                      ? "bg-slate-800 text-slate-300 hover:bg-slate-700"
                      : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
              >
                <Activity className="w-4 h-4 shrink-0" />
                <span>Monitorizare &amp; ANAF</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab("catalog")}
                className={`px-3.5 py-2 rounded-lg text-sm font-semibold flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                  activeTab === "catalog"
                    ? "bg-amber-600 text-white shadow-sm"
                    : darkMode
                      ? "bg-slate-800 text-slate-300 hover:bg-slate-700"
                      : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
              >
                <Package className="w-4 h-4 shrink-0" />
                <span>Produse ({products.length})</span>
              </button>

              <button
                type="button"
                onClick={() => loadDataFromFirestore()}
                disabled={isLoadingData}
                title="Reîmprospătează din baza de date"
                className={`p-2.5 rounded-lg transition-colors ${
                  darkMode
                    ? "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                    : "text-slate-500 hover:bg-slate-200/70 hover:text-slate-800"
                }`}
              >
                <RefreshCw className={`w-4 h-4 ${isLoadingData ? "animate-spin" : ""}`} />
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Închide"
              title="Închide"
              className="absolute top-2.5 right-3 sm:top-3 sm:right-4 p-2.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white shadow-sm transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* Inline Notification Banner */}
          {banner && (
            <div
              ref={bannerRef}
              className={`px-4 sm:px-6 py-2 text-sm font-medium flex items-center justify-between gap-2 border-b shrink-0 ${
                banner.type === "success"
                  ? "bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-200 dark:border-emerald-800"
                  : banner.type === "error"
                    ? "bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/60 dark:text-rose-200 dark:border-rose-800"
                    : "bg-blue-50 text-blue-800 border-blue-200 dark:bg-blue-950/60 dark:text-blue-200 dark:border-blue-800"
              }`}
            >
              <div className="flex items-center gap-2">
                {banner.type === "success" ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 shrink-0" />
                )}
                <span>{banner.text}</span>
              </div>
              <button
                type="button"
                onClick={() => setBanner(null)}
                className="opacity-70 hover:opacity-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Main Full-Size Scrollable Content Area (header, tabs, and footer stay fixed across all tabs) */}
          <div className="flex-1 w-full min-w-0 min-h-0 overflow-y-auto overflow-x-hidden [scrollbar-gutter:stable] px-4 sm:px-5 py-3 flex flex-col">
            {/* ==================== TAB 1: CREATE / EDIT INVOICE ==================== */}
            {activeTab === "create" && (
              <div ref={createMeasureRef} className="flex flex-col gap-3 w-full min-w-0">
                {workspaceError && (
                  <div className="p-2.5 rounded-xl border bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/35 dark:border-rose-800 dark:text-rose-200 text-sm flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{workspaceError}</span>
                  </div>
                )}

                {fiscalErrors.other.length > 0 && (
                  <div className="p-2.5 rounded-xl border bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/35 dark:border-rose-800 dark:text-rose-200 text-sm space-y-1">
                    {fiscalErrors.other.map((msg, i) => (
                      <div key={i} className="flex items-center gap-2">
                        <AlertCircle className="w-4 h-4 shrink-0" />
                        <span>{msg}</span>
                      </div>
                    ))}
                  </div>
                )}

                {activeCompanyCfg && !activeCompanyCfg.realIssuingEnabled && (
                  <div className="px-3.5 py-2 rounded-xl border bg-amber-50 border-amber-300 text-amber-950 dark:bg-amber-950/35 dark:border-amber-800 dark:text-amber-100 text-sm flex items-center gap-2">
                    <Lock className="w-4 h-4 text-amber-600 shrink-0" />
                    <span>
                      <strong>Emiterea reală este dezactivată (mod protejat)</strong> pentru{" "}
                      <strong>{supplier.name}</strong>. Puteți pregăti și salva{" "}
                      <strong>Ciorne (Draft)</strong> în <code>optical-facturare</code> fără consum de numere. Activarea emiterii reale se realizează exclusiv cu confirmarea administratorului.
                    </span>
                  </div>
                )}

                {activeDraftId && (
                  <div className="px-3.5 py-2 rounded-xl border bg-indigo-50 border-indigo-200 text-indigo-900 dark:bg-indigo-950/35 dark:border-indigo-800 dark:text-indigo-200 flex flex-wrap items-center justify-between gap-2 text-sm">
                    <div className="flex items-center gap-2">
                      <FileText className="w-4 h-4 shrink-0" />
                      <span>
                        <strong>Mod Ciornă (Draft)</strong> — Document neemis, fără număr fiscal alocat. Poate fi editat sau șters liber.
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => resetFormForModule(moduleType)}
                      className="px-3 py-1 rounded-lg bg-indigo-600 text-white font-bold text-xs sm:text-sm hover:bg-indigo-700"
                    >
                      Document nou
                    </button>
                  </div>
                )}

                {documentType === "storno" && originalInvoiceRef && (
                  <div className="px-3.5 py-2 rounded-xl border bg-amber-50 border-amber-300 text-amber-950 dark:bg-amber-950/35 dark:border-amber-800 dark:text-amber-100 flex flex-wrap items-center justify-between gap-2 text-sm">
                    <div className="flex items-center gap-2">
                      <RotateCcw className="w-4 h-4 text-amber-600 shrink-0" />
                      <span>
                        <strong>Stornare / Corecție (Cod 381)</strong> — Referință factură originală:{" "}
                        <strong className="font-mono">{originalInvoiceRef.invoiceNumberFormatted}</strong>{" "}
                        din <span className="font-mono">{originalInvoiceRef.issueDate}</span>. Factura originală rămâne nemodificată.
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => resetFormForModule(moduleType)}
                      className="px-3 py-1 rounded-lg bg-amber-600 text-white font-bold text-xs sm:text-sm hover:bg-amber-700"
                    >
                      Anulează stornarea
                    </button>
                  </div>
                )}

                {/* Dual Company Module Switcher */}
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => handleSwitchModule("optical")}
                    className={`text-left px-3.5 py-2.5 rounded-xl border-2 transition-all flex items-center gap-3 ${
                      moduleType === "optical"
                        ? darkMode
                          ? "border-teal-500 bg-teal-950/35 shadow-md"
                          : "border-teal-600 bg-teal-50/80 shadow-sm"
                        : darkMode
                          ? "border-slate-700 bg-slate-800/40 hover:border-slate-600"
                          : "border-slate-200 bg-white hover:border-slate-300"
                    }`}
                  >
                    <div
                      className={`p-2.5 rounded-xl shrink-0 ${
                        moduleType === "optical"
                          ? "bg-teal-600 text-white"
                          : darkMode
                            ? "bg-slate-700 text-slate-300"
                            : "bg-slate-100 text-slate-600"
                      }`}
                    >
                      <Glasses className="w-5 h-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-bold uppercase tracking-wide text-teal-600 dark:text-teal-400">
                          Modul 1 • Comenzi Ochelari
                        </span>
                        <span className="text-xs sm:text-sm font-mono font-bold px-2.5 py-0.5 rounded bg-teal-100 text-teal-800 dark:bg-teal-900/60 dark:text-teal-200">
                          Seria {INVOICE_SUPPLIERS.optical.defaultSeries}
                        </span>
                      </div>
                      <div className="font-bold text-base mt-0.5 truncate">
                        {INVOICE_SUPPLIERS.optical.name}
                      </div>
                      <div
                        className={`text-xs sm:text-sm truncate ${
                          darkMode ? "text-slate-400" : "text-slate-600"
                        }`}
                      >
                        CIF: <strong>{INVOICE_SUPPLIERS.optical.cif}</strong> • Reg. com.:{" "}
                        {INVOICE_SUPPLIERS.optical.regCom} • Tel: {INVOICE_SUPPLIERS.optical.phone}
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleSwitchModule("medical")}
                    className={`text-left px-3.5 py-2.5 rounded-xl border-2 transition-all flex items-center gap-3 ${
                      moduleType === "medical"
                        ? darkMode
                          ? "border-blue-500 bg-blue-950/35 shadow-md"
                          : "border-blue-600 bg-blue-50/80 shadow-sm"
                        : darkMode
                          ? "border-slate-700 bg-slate-800/40 hover:border-slate-600"
                          : "border-slate-200 bg-white hover:border-slate-300"
                    }`}
                  >
                    <div
                      className={`p-2.5 rounded-xl shrink-0 ${
                        moduleType === "medical"
                          ? "bg-blue-600 text-white"
                          : darkMode
                            ? "bg-slate-700 text-slate-300"
                            : "bg-slate-100 text-slate-600"
                      }`}
                    >
                      <Stethoscope className="w-5 h-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-bold uppercase tracking-wide text-blue-600 dark:text-blue-400">
                          Modul 2 • Consultații Oftalmologice
                        </span>
                        <span className="text-xs sm:text-sm font-mono font-bold px-2.5 py-0.5 rounded bg-blue-100 text-blue-800 dark:bg-blue-900/60 dark:text-blue-200">
                          Seria {INVOICE_SUPPLIERS.medical.defaultSeries}
                        </span>
                      </div>
                      <div className="font-bold text-base mt-0.5 truncate">
                        {INVOICE_SUPPLIERS.medical.name}
                      </div>
                      <div
                        className={`text-xs sm:text-sm truncate ${
                          darkMode ? "text-slate-400" : "text-slate-600"
                        }`}
                      >
                        CIF: <strong>{INVOICE_SUPPLIERS.medical.cif}</strong> • Reg. com.:{" "}
                        {INVOICE_SUPPLIERS.medical.regCom} • Tel: {INVOICE_SUPPLIERS.medical.phone}
                      </div>
                    </div>
                  </button>
                </div>

                {/* Active Supplier Legal Details + Invoice Metadata */}
                <div className="grid grid-cols-12 gap-3">
                  {/* Supplier Legal Card */}
                  <div
                    className={`col-span-5 px-4 py-3 rounded-xl border ${
                      isOptical
                        ? darkMode
                          ? "bg-teal-950/20 border-teal-800/60"
                          : "bg-teal-50/50 border-teal-200"
                        : darkMode
                          ? "bg-blue-950/20 border-blue-800/60"
                          : "bg-blue-50/50 border-blue-200"
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1.5">
                      <span
                        className={`text-xs sm:text-sm font-bold uppercase tracking-wider ${
                          isOptical
                            ? "text-teal-700 dark:text-teal-300"
                            : "text-blue-700 dark:text-blue-300"
                        }`}
                      >
                        Date Furnizor (Emitent)
                      </span>
                      <span
                        className={`text-xs px-2.5 py-0.5 rounded font-semibold ${
                          supplier.isVatPayer
                            ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300"
                            : "bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-300"
                        }`}
                      >
                        {supplier.isVatPayer ? "Plătitor de TVA" : "Neplătitor TVA / Scutit"}
                      </span>
                    </div>
                    <div className="text-base font-bold truncate">{supplier.name}</div>
                    <div
                      className={`mt-1 text-sm space-y-0.5 ${
                        darkMode ? "text-slate-300" : "text-slate-700"
                      }`}
                    >
                      <div className="truncate">
                        <span className="opacity-70">Reg. com.:</span>{" "}
                        <strong>{supplier.regCom}</strong> &nbsp;|&nbsp;{" "}
                        <span className="opacity-70">CIF:</span> <strong>{supplier.cif}</strong>
                      </div>
                      <div className="truncate" title={supplier.address}>
                        <span className="opacity-70">Adresa:</span> {supplier.address}
                      </div>
                      <div className="truncate">
                        <span className="opacity-70">IBAN (RON):</span>{" "}
                        <span className="font-mono font-semibold">{supplier.iban}</span>
                      </div>
                      <div className="truncate">
                        <span className="opacity-70">Banca:</span> {supplier.bank}
                        {supplier.swift ? ` • SWIFT: ${supplier.swift}` : ""}
                      </div>
                      <div className="truncate">
                        <span className="opacity-70">Tel.:</span> {supplier.phone}
                        {supplier.email ? ` • Email: ${supplier.email}` : ""}
                      </div>
                    </div>
                  </div>

                  {/* Invoice Meta Fields */}
                  <div className={`col-span-7 px-4 py-3 rounded-xl border ${subSurfaceCls}`}>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-sm font-bold uppercase tracking-wider opacity-80">
                        Detalii Document Factură (Numerotare Atomică Server)
                      </span>
                      {(activeDraftId || lastIssuedNumber) && (
                        <button
                          type="button"
                          onClick={() => resetFormForModule(moduleType)}
                          className="text-sm font-semibold text-teal-600 dark:text-teal-400 hover:underline flex items-center gap-1"
                        >
                          <RotateCcw className="w-4 h-4" /> Factură nouă
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-4 gap-3">
                      <div>
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Serie (server)
                        </label>
                        <div
                          title="Seria este preluată exclusiv din configurarea societății din optical-facturare"
                          className={`w-full px-3 py-2 rounded-lg border text-base font-mono font-bold uppercase flex items-center justify-between opacity-90 ${inputCls}`}
                        >
                          <span>{activeSeries}</span>
                          <Lock className="w-4 h-4 opacity-55" />
                        </div>
                      </div>
                      <div>
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Număr (atomic)
                        </label>
                        <div
                          title="Numărul este alocat atomic în Firestore (optical-facturare) în momentul emiterii definitive"
                          className={`w-full px-3 py-2 rounded-lg border text-sm sm:text-base font-mono font-bold flex items-center justify-between opacity-90 ${inputCls}`}
                        >
                          <span className="truncate">
                            {lastIssuedNumber
                              ? `Emis: ${lastIssuedNumber}`
                              : activeCompanyCfg?.counter.isConfigured
                                ? activeCompanyCfg.counter.nextFormattedPreview || "Alocat atomic"
                                : "Neconfigurat"}
                          </span>
                          <Lock className="w-4 h-4 opacity-55 shrink-0" />
                        </div>
                      </div>
                      <div>
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Data emiterii
                        </label>
                        <input
                          type="date"
                          value={issueDate}
                          onChange={(e) => setIssueDate(e.target.value)}
                          className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Scadență
                        </label>
                        <input
                          type="date"
                          value={dueDate}
                          onChange={(e) => setDueDate(e.target.value)}
                          className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-3 gap-3 mt-2.5">
                      <div>
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Modalitate plată
                        </label>
                        <select
                          value={paymentMethod}
                          onChange={(e) => setPaymentMethod(e.target.value as InvoicePaymentMethod)}
                          className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                        >
                          <option value="Numerar">Numerar</option>
                          <option value="Card">Card</option>
                          <option value="Transfer Bancar">Transfer Bancar</option>
                          <option value="Mixt">Mixt</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Status încasare
                        </label>
                        <select
                          value={status === "incasata" ? "incasata" : "emisa"}
                          onChange={(e) => setStatus(e.target.value as InvoiceStatus)}
                          className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                        >
                          <option value="incasata">Încasată</option>
                          <option value="emisa">Emisă (neîncasată)</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Mod calcul prețuri
                        </label>
                        <select
                          value={pricesIncludeVat ? "gross" : "net"}
                          onChange={(e) => setPricesIncludeVat(e.target.value === "gross")}
                          className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                        >
                          <option value="gross">Prețuri CU TVA inclus</option>
                          <option value="net">Prețuri FĂRĂ TVA</option>
                        </select>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Client / Buyer Section */}
                <div className={`px-4 py-3 rounded-xl border ${subSurfaceCls}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold uppercase tracking-wider opacity-80">
                        Cumpărător / Client
                      </span>
                      <div className="inline-flex rounded-lg border border-slate-300 dark:border-slate-700 overflow-hidden text-sm">
                        <button
                          type="button"
                          onClick={() => setClientType("pf")}
                          className={`px-3 py-1.5 font-semibold flex items-center gap-1.5 ${
                            clientType === "pf"
                              ? "bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900"
                              : "bg-transparent opacity-75 hover:opacity-100"
                          }`}
                        >
                          <User className="w-4 h-4" /> Persoană Fizică
                        </button>
                        <button
                          type="button"
                          onClick={() => setClientType("pj")}
                          className={`px-3 py-1.5 font-semibold flex items-center gap-1.5 ${
                            clientType === "pj"
                              ? "bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900"
                              : "bg-transparent opacity-75 hover:opacity-100"
                          }`}
                        >
                          <Building2 className="w-4 h-4" /> Firmă (PJ)
                        </button>
                      </div>
                      {clientType === "pj" && (
                        <button
                          type="button"
                          onClick={handleLookupCompanyFromAnaf}
                          disabled={isLookingUpAnafCui}
                          title="Preia automat denumirea, Reg. Com., adresa, telefonul și emailul din registrul ANAF pe baza CUI-ului introdus"
                          className={`px-3 py-1.5 rounded-lg text-sm font-semibold flex items-center gap-1.5 border transition-colors disabled:opacity-60 ${
                            isOptical
                              ? "bg-teal-600 hover:bg-teal-700 text-white border-teal-600"
                              : "bg-blue-600 hover:bg-blue-700 text-white border-blue-600"
                          }`}
                        >
                          {isLookingUpAnafCui ? (
                            <RefreshCw className="w-4 h-4 animate-spin" />
                          ) : (
                            <Search className="w-4 h-4" />
                          )}
                          {isLookingUpAnafCui ? "Se preia ANAF..." : "Preia date ANAF"}
                        </button>
                      )}
                    </div>

                    {/* Quick Patient Lookup */}
                    {medicalRecords.length > 0 && (
                      <div className="relative w-full sm:w-80">
                        <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 opacity-50" />
                        <input
                          type="text"
                          value={patientSearch}
                          onChange={(e) => {
                            setPatientSearch(e.target.value);
                            setShowPatientDropdown(true);
                          }}
                          onFocus={() => setShowPatientDropdown(true)}
                          placeholder="Preia rapid din pacienți (nume / tel / CNP)..."
                          className={`w-full pl-9 pr-3 py-1.5 rounded-lg border text-sm ${inputCls}`}
                        />
                        {showPatientDropdown && filteredPatients.length > 0 && (
                          <div
                            className={`absolute right-0 mt-1 w-full rounded-xl border shadow-xl z-30 max-h-56 overflow-y-auto ${
                              darkMode
                                ? "bg-slate-900 border-slate-700"
                                : "bg-white border-slate-200"
                            }`}
                          >
                            {filteredPatients.map((rec) => (
                              <button
                                key={rec.id}
                                type="button"
                                onClick={() => {
                                  setClientType("pf");
                                  setClientName(rec.patientName || "");
                                  setClientCuiOrCnp(rec.patientCnp || "");
                                  setClientPhone(rec.patientPhone || "");
                                  setClientAddress(rec.patientAddress || "");
                                  setClientEmail(rec.patientEmail || "");
                                  setLinkedPatientId(rec.id || "");
                                  setPatientSearch("");
                                  setShowPatientDropdown(false);
                                }}
                                className={`w-full text-left px-3 py-2 text-sm border-b last:border-b-0 transition-colors ${
                                  darkMode
                                    ? "border-slate-800 hover:bg-slate-800"
                                    : "border-slate-100 hover:bg-slate-50"
                                }`}
                              >
                                <div className="font-semibold">{rec.patientName}</div>
                                <div className="opacity-70 text-xs">
                                  {[rec.patientPhone, rec.patientCnp].filter(Boolean).join(" • ")}
                                </div>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-4 gap-3">
                    <div className="col-span-2">
                      <label className="block text-sm font-semibold mb-1 opacity-85">
                        {clientType === "pj" ? "Denumire Firmă *" : "Nume și Prenume Client *"}
                      </label>
                      <input
                        type="text"
                        value={clientName}
                        onChange={(e) => setClientName(e.target.value)}
                        placeholder={
                          clientType === "pj" ? "ex: S.C. EXEMPLU S.R.L." : "ex: Popescu Ion"
                        }
                        className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-semibold mb-1 opacity-85">
                        {clientType === "pj" ? "CIF / CUI" : "CNP (opțional)"}
                      </label>
                      <input
                        type="text"
                        value={clientCuiOrCnp}
                        onChange={(e) => setClientCuiOrCnp(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && clientType === "pj" && !isLookingUpAnafCui) {
                            e.preventDefault();
                            void handleLookupCompanyFromAnaf();
                          }
                        }}
                        placeholder={clientType === "pj" ? "RO12345678" : "CNP"}
                        className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                      />
                    </div>
                    {clientType === "pj" ? (
                      <div>
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Reg. Com.
                        </label>
                        <input
                          type="text"
                          value={clientRegCom}
                          onChange={(e) => setClientRegCom(e.target.value)}
                          placeholder="J03/..."
                          className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                        />
                      </div>
                    ) : (
                      <div>
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Telefon
                        </label>
                        <input
                          type="text"
                          value={clientPhone}
                          onChange={(e) => setClientPhone(e.target.value)}
                          placeholder="07xx..."
                          className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                        />
                      </div>
                    )}

                    <div className="col-span-2">
                      <label className="block text-sm font-semibold mb-1 opacity-85">
                        Adresă
                      </label>
                      <input
                        type="text"
                        value={clientAddress}
                        onChange={(e) => setClientAddress(e.target.value)}
                        placeholder="Localitate, stradă, nr..."
                        className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                      />
                    </div>

                    {clientType === "pj" && (
                      <div>
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Telefon
                        </label>
                        <input
                          type="text"
                          value={clientPhone}
                          onChange={(e) => setClientPhone(e.target.value)}
                          placeholder="07xx..."
                          className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                        />
                      </div>
                    )}

                    <div>
                      <label className="block text-sm font-semibold mb-1 opacity-85">
                        Email (opțional)
                      </label>
                      <input
                        type="email"
                        value={clientEmail}
                        onChange={(e) => setClientEmail(e.target.value)}
                        placeholder="client@email.ro"
                        className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                      />
                    </div>

                    {linkedOrderNumber && (
                      <div>
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Nr. Comandă asociată
                        </label>
                        <input
                          type="text"
                          value={linkedOrderNumber}
                          onChange={(e) => setLinkedOrderNumber(e.target.value)}
                          className={`w-full px-3 py-2 rounded-lg border text-base font-mono ${inputCls}`}
                        />
                      </div>
                    )}
                  </div>
                  {fiscalErrors.client.length > 0 && (
                    <div className="mt-2.5 px-3 py-2 rounded-lg border border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200 text-sm space-y-0.5">
                      {fiscalErrors.client.map((msg, i) => (
                        <div key={i} className="flex items-center gap-1.5">
                          <AlertCircle className="w-4 h-4 shrink-0" />
                          <span>{msg}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Quick-Add Memorized Products Bar */}
                <div className={`px-4 py-2.5 rounded-xl border ${subSurfaceCls}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div className="flex items-center gap-2">
                      <Package className="w-4 h-4 text-amber-500" />
                      <span className="text-sm font-bold uppercase tracking-wider">
                        Adăugare rapidă din produse/servicii memorate ({activeModuleProducts.length})
                      </span>
                    </div>
                    <div className="relative w-full sm:w-72">
                      <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 opacity-50" />
                      <input
                        type="text"
                        value={quickProductSearch}
                        onChange={(e) => setQuickProductSearch(e.target.value)}
                        placeholder="Caută produs memorat..."
                        className={`w-full pl-9 pr-3 py-1.5 rounded-lg border text-sm ${inputCls}`}
                      />
                    </div>
                  </div>

                  {activeModuleProducts.length === 0 ? (
                    <p className="text-sm opacity-75">
                      Nu există încă produse memorate pentru{" "}
                      {isOptical ? "Ochelari" : "Consultații"}. Adăugați produse în tabelul de mai
                      jos — acestea se vor memora automat cu cota lor de TVA la salvarea facturii!
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto pr-1">
                      {activeModuleProducts.map((prod) => (
                        <button
                          key={prod.id || prod.name}
                          type="button"
                          onClick={() => handleInsertProductFromCatalog(prod)}
                          className={`px-3 py-1.5 rounded-lg border text-sm flex items-center gap-1.5 transition-colors ${
                            darkMode
                              ? "bg-slate-800 border-slate-700 hover:border-teal-500 text-slate-200"
                              : "bg-white border-slate-200 hover:border-teal-500 text-slate-800 shadow-xs"
                          }`}
                        >
                          <Plus className="w-4 h-4 text-teal-600 dark:text-teal-400 shrink-0" />
                          <span className="font-medium truncate max-w-[220px]">{prod.name}</span>
                          <span className="text-xs sm:text-sm font-mono opacity-80">
                            {formatMoney(prod.defaultPrice)} RON
                          </span>
                          <span
                            className={`text-xs font-bold px-2 py-0.5 rounded ${
                              prod.vatRate > 0
                                ? "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200"
                                : "bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-300"
                            }`}
                          >
                            TVA {prod.vatRate}%
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Line Items Table (Each product has its own VAT %) */}
                <div className={`rounded-xl border overflow-hidden ${subSurfaceCls}`}>
                  <div className="px-4 py-2 border-b border-slate-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-bold uppercase tracking-wider">
                      Produse / Servicii pe Factură (TVA individual per rând)
                    </span>
                    <button
                      type="button"
                      onClick={handleAddLine}
                      className={`px-3.5 py-1.5 rounded-lg text-sm font-semibold text-white flex items-center gap-1.5 shadow-sm transition-colors ${
                        isOptical
                          ? "bg-teal-600 hover:bg-teal-700"
                          : "bg-blue-600 hover:bg-blue-700"
                      }`}
                    >
                      <Plus className="w-4 h-4" /> Adaugă produs / serviciu
                    </button>
                  </div>

                  {fiscalErrors.items.length > 0 && (
                    <div className="mx-4 mt-2 px-3 py-2 rounded-lg border border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200 text-sm space-y-0.5">
                      {fiscalErrors.items.map((msg, i) => (
                        <div key={i} className="flex items-center gap-1.5">
                          <AlertCircle className="w-4 h-4 shrink-0" />
                          <span>{msg}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="max-h-[255px] overflow-y-auto overflow-x-hidden">
                    <table className="w-full table-fixed text-sm">
                      <thead className="sticky top-0 z-10">
                        <tr
                          className={`border-b text-left text-xs sm:text-sm ${
                            darkMode
                              ? "bg-slate-800 border-slate-700 text-slate-300"
                              : "bg-slate-100 border-slate-200 text-slate-700"
                          }`}
                        >
                          <th className="py-2 px-2 w-[3%] text-center">#</th>
                          <th className="py-2 px-2 w-[28%]">Denumire produs / serviciu</th>
                          <th className="py-2 px-1.5 w-[7%]">U.M.</th>
                          <th className="py-2 px-1.5 w-[7%] text-right">Cant.</th>
                          <th className="py-2 px-1.5 w-[11%] text-right">
                            {pricesIncludeVat ? "Preț (cu TVA)" : "Preț (fără TVA)"}
                          </th>
                          <th className="py-2 px-1.5 w-[13%] text-center">TVA %</th>
                          <th className="py-2 px-2 w-[8%] text-right">Fără TVA</th>
                          <th className="py-2 px-2 w-[7%] text-right">TVA</th>
                          <th className="py-2 px-2 w-[9%] text-right">Total RON</th>
                          <th className="py-2 px-2 w-[7%] text-center">Acțiuni</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-700/70">
                        {totals.computedItems.map((line, index) => {
                          const isSaved =
                            line.name.trim().length > 0 &&
                            savedProductKeys.has(normalizeProductKey(line.name));
                          const isCustomVat = !STANDARD_VAT_RATES.includes(line.vatRate);

                          return (
                            <tr
                              key={line.id}
                              className={
                                darkMode ? "hover:bg-slate-800/40" : "hover:bg-white/80"
                              }
                            >
                              <td className="py-1.5 px-2 text-center font-semibold opacity-65">
                                {index + 1}
                              </td>
                              <td className="py-1.5 px-2">
                                <input
                                  type="text"
                                  value={line.name}
                                  onChange={(e) =>
                                    handleUpdateLine(line.id, { name: e.target.value })
                                  }
                                  placeholder={
                                    isOptical
                                      ? "ex: Ramă ochelari / Lentile / Soluție curățare..."
                                      : "ex: Consultație oftalmologică / OCT / Câmp vizual..."
                                  }
                                  className={`w-full px-3 py-1.5 rounded-lg border text-sm sm:text-base ${inputCls}`}
                                />
                              </td>
                              <td className="py-1.5 px-1.5">
                                <select
                                  value={STANDARD_UNITS.includes(line.unit) ? line.unit : "buc"}
                                  onChange={(e) =>
                                    handleUpdateLine(line.id, { unit: e.target.value })
                                  }
                                  className={`w-full px-2 py-1.5 rounded-lg border text-sm sm:text-base ${inputCls}`}
                                >
                                  {STANDARD_UNITS.map((u) => (
                                    <option key={u} value={u}>
                                      {u}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="py-1.5 px-1.5">
                                <input
                                  type="number"
                                  min={0.01}
                                  step="any"
                                  value={line.quantity}
                                  onChange={(e) =>
                                    handleUpdateLine(line.id, {
                                      quantity: Math.max(0, Number(e.target.value) || 0),
                                    })
                                  }
                                  className={`w-full px-2 py-1.5 rounded-lg border text-sm sm:text-base text-right font-mono ${inputCls}`}
                                />
                              </td>
                              <td className="py-1.5 px-1.5">
                                <input
                                  type="number"
                                  min={0}
                                  step="0.01"
                                  value={line.unitPrice === 0 ? "" : line.unitPrice}
                                  placeholder="0.00"
                                  onChange={(e) =>
                                    handleUpdateLine(line.id, {
                                      unitPrice: Math.max(0, Number(e.target.value) || 0),
                                    })
                                  }
                                  className={`w-full px-2 py-1.5 rounded-lg border text-sm sm:text-base text-right font-mono ${inputCls}`}
                                />
                              </td>
                              <td className="py-1.5 px-1.5">
                                <div className="flex items-center gap-1">
                                  <select
                                    value={isCustomVat ? "custom" : String(line.vatRate)}
                                    onChange={(e) => {
                                      if (e.target.value === "custom") {
                                        handleUpdateLine(line.id, { vatRate: 5 });
                                      } else {
                                        handleUpdateLine(line.id, {
                                          vatRate: Number(e.target.value),
                                        });
                                      }
                                    }}
                                    className={`w-full min-w-0 px-2 py-1.5 rounded-lg border text-sm sm:text-base font-semibold ${inputCls}`}
                                  >
                                    {STANDARD_VAT_RATES.map((r) => (
                                      <option key={r} value={String(r)}>
                                        {r}%
                                      </option>
                                    ))}
                                    <option value="custom">Alt %</option>
                                  </select>
                                  {isCustomVat && (
                                    <input
                                      type="number"
                                      min={0}
                                      max={100}
                                      step="0.5"
                                      value={line.vatRate}
                                      onChange={(e) =>
                                        handleUpdateLine(line.id, {
                                          vatRate: Math.min(
                                            100,
                                            Math.max(0, Number(e.target.value) || 0),
                                          ),
                                        })
                                      }
                                      className={`w-16 shrink-0 px-1.5 py-1.5 rounded-lg border text-sm sm:text-base text-right font-mono ${inputCls}`}
                                    />
                                  )}
                                </div>
                              </td>
                              <td className="py-1.5 px-2 text-right font-mono opacity-90 truncate">
                                {formatMoney(line.netAmount)}
                              </td>
                              <td className="py-1.5 px-2 text-right font-mono opacity-90 truncate">
                                {formatMoney(line.vatAmount)}
                              </td>
                              <td className="py-1.5 px-2 text-right font-mono font-bold text-base truncate">
                                {formatMoney(line.totalAmount)}
                              </td>
                              <td className="py-1.5 px-2">
                                <div className="flex items-center justify-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => handleSaveLineToCatalog(line)}
                                    title={
                                      isSaved
                                        ? "Actualizează în catalogul de produse memorate"
                                        : "Memorează acest produs (cu TVA-ul lui) pentru viitor"
                                    }
                                    className={`p-1.5 rounded-lg transition-colors ${
                                      isSaved
                                        ? "text-emerald-600 bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/50 dark:text-emerald-400"
                                        : "text-amber-600 hover:bg-amber-50 dark:text-amber-400 dark:hover:bg-amber-950/40"
                                    }`}
                                  >
                                    {isSaved ? (
                                      <BookmarkCheck className="w-4 h-4" />
                                    ) : (
                                      <BookmarkPlus className="w-4 h-4" />
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveLine(line.id)}
                                    title="Șterge rând"
                                    className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
                                  >
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {/* Auto-memorize toggle bar */}
                  <div className="px-4 py-2 border-t border-slate-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-2 text-sm cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={autoSaveNewProducts}
                        onChange={(e) => setAutoSaveNewProducts(e.target.checked)}
                        className="w-4 h-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                      />
                      <span className="font-medium">
                        Memorează automat produsele/serviciile noi (cu prețul și TVA-ul lor) pentru
                        facturile viitoare
                      </span>
                    </label>
                    <span className="text-sm opacity-75">
                      Serie server:{" "}
                      <strong className="font-mono">
                        {activeSeries} ({activeCompanyCfg?.counter.nextFormattedPreview || "alocat atomic"})
                      </strong>
                    </span>
                  </div>
                </div>

                {/* Notes + VAT Breakdown + Grand Totals */}
                <div className="grid grid-cols-12 gap-3">
                  {/* Left: Notes & VAT Breakdown */}
                  <div className="col-span-7 space-y-2.5">
                    <div>
                      <label className="block text-sm font-semibold mb-1 opacity-85">
                        Observații / Mențiuni pe factură (opțional)
                      </label>
                      <textarea
                        rows={2}
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                        placeholder="ex: Conform comenzii nr..., termen garanție, medic examinator..."
                        className={`w-full px-3 py-2 rounded-xl border text-base ${inputCls}`}
                      />
                      {fiscalErrors.notes.length > 0 && (
                        <div className="mt-1.5 px-3 py-2 rounded-lg border border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200 text-sm space-y-0.5">
                          {fiscalErrors.notes.map((msg, i) => (
                            <div key={i} className="flex items-center gap-1.5">
                              <AlertCircle className="w-4 h-4 shrink-0" />
                              <span>{msg}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {totals.vatBreakdown.length > 0 && (
                      <div className={`p-3 rounded-xl border ${subSurfaceCls}`}>
                        <div className="text-xs sm:text-sm font-bold uppercase tracking-wider opacity-75 mb-1.5">
                          Defalcare pe cote de TVA
                        </div>
                        <div className="grid grid-cols-4 gap-2 text-xs sm:text-sm font-semibold opacity-75 pb-1 border-b border-slate-200 dark:border-slate-700">
                          <div>Cotă TVA</div>
                          <div className="text-right">Bază impozabilă</div>
                          <div className="text-right">Valoare TVA</div>
                          <div className="text-right">Total</div>
                        </div>
                        {totals.vatBreakdown.map((vb) => (
                          <div
                            key={vb.rate}
                            className="grid grid-cols-4 gap-2 text-sm py-1 font-mono"
                          >
                            <div className="font-bold">{vb.rate}%</div>
                            <div className="text-right">{formatMoney(vb.baseNet)} RON</div>
                            <div className="text-right">{formatMoney(vb.vatAmount)} RON</div>
                            <div className="text-right font-semibold">
                              {formatMoney(vb.total)} RON
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Right: Totals Card */}
                  <div
                    className={`col-span-5 px-4 py-3 rounded-xl border flex flex-col justify-between ${
                      isOptical
                        ? darkMode
                          ? "bg-teal-950/30 border-teal-800"
                          : "bg-teal-50/70 border-teal-200"
                        : darkMode
                          ? "bg-blue-950/30 border-blue-800"
                          : "bg-blue-50/70 border-blue-200"
                    }`}
                  >
                    <div className="space-y-1.5 text-base">
                      <div className="flex items-center justify-between">
                        <span className="opacity-80">Total fără TVA:</span>
                        <span className="font-mono font-semibold">
                          {formatMoney(totals.subtotalNet)} RON
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="opacity-80">Total TVA:</span>
                        <span className="font-mono font-semibold">
                          {formatMoney(totals.totalVat)} RON
                        </span>
                      </div>
                      <div className="pt-2 mt-1.5 border-t border-slate-300/70 dark:border-slate-700 flex items-center justify-between">
                        <span className="text-lg font-bold">TOTAL DE PLATĂ:</span>
                        <span
                          className={`text-2xl font-black font-mono ${
                            isOptical
                              ? "text-teal-700 dark:text-teal-300"
                              : "text-blue-700 dark:text-blue-300"
                          }`}
                        >
                          {formatMoney(totals.grandTotal)} RON
                        </span>
                      </div>
                    </div>

                    {/* Action Buttons */}
                    <div className="mt-3 pt-2.5 border-t border-slate-300/60 dark:border-slate-700/70 space-y-2">
                      <button
                        type="button"
                        disabled={isSavingDraft || isSaving}
                        onClick={() => void handleSaveDraft()}
                        className={`w-full px-3.5 py-2 rounded-xl text-sm sm:text-base font-semibold border flex items-center justify-center gap-1.5 transition-colors disabled:opacity-50 ${
                          darkMode
                            ? "bg-indigo-950/50 border-indigo-700 hover:bg-indigo-900/60 text-indigo-200"
                            : "bg-indigo-50 border-indigo-200 hover:bg-indigo-100 text-indigo-800"
                        }`}
                      >
                        <FileText className="w-4 h-4" />
                        <span>
                          {isSavingDraft
                            ? "Se salvează ciorna..."
                            : activeDraftId
                              ? "Actualizează Ciornă (fără număr fiscal)"
                              : "Salvează Ciornă (Draft)"}
                        </span>
                      </button>

                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={
                            isSaving ||
                            isSavingDraft ||
                            Boolean(activeCompanyCfg && !activeCompanyCfg.realIssuingEnabled)
                          }
                          title={
                            activeCompanyCfg && !activeCompanyCfg.realIssuingEnabled
                              ? "Emiterea reală este dezactivată de administrator"
                              : "Emite factura atomic în optical-facturare și printează"
                          }
                          onClick={() => void handleSaveInvoice("print")}
                          className={`flex-1 min-w-[155px] px-4 py-2.5 rounded-xl text-sm sm:text-base font-bold text-white flex items-center justify-center gap-2 shadow-sm transition-colors disabled:opacity-50 ${
                            isOptical
                              ? "bg-teal-600 hover:bg-teal-700"
                              : "bg-blue-600 hover:bg-blue-700"
                          }`}
                        >
                          <Printer className="w-4 h-4" />
                          <span>{isSaving ? "Se emite..." : "Emite & Printează"}</span>
                        </button>

                        <button
                          type="button"
                          disabled={
                            isSaving ||
                            isSavingDraft ||
                            Boolean(activeCompanyCfg && !activeCompanyCfg.realIssuingEnabled)
                          }
                          onClick={() => void handleSaveInvoice("download")}
                          className={`px-3.5 py-2.5 rounded-xl text-sm sm:text-base font-semibold border flex items-center gap-1.5 transition-colors disabled:opacity-50 ${
                            darkMode
                              ? "bg-slate-800 border-slate-600 hover:bg-slate-700 text-slate-100"
                              : "bg-white border-slate-300 hover:bg-slate-100 text-slate-800"
                          }`}
                        >
                          <Download className="w-4 h-4" /> PDF
                        </button>

                        <button
                          type="button"
                          disabled={
                            isSaving ||
                            isSavingDraft ||
                            Boolean(activeCompanyCfg && !activeCompanyCfg.realIssuingEnabled)
                          }
                          onClick={() => void handleSaveInvoice("save")}
                          className={`px-3.5 py-2.5 rounded-xl text-sm sm:text-base font-semibold border flex items-center gap-1.5 transition-colors disabled:opacity-50 ${
                            darkMode
                              ? "bg-slate-800 border-slate-600 hover:bg-slate-700 text-slate-100"
                              : "bg-white border-slate-300 hover:bg-slate-100 text-slate-800"
                          }`}
                        >
                          <Save className="w-4 h-4" /> Emite
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* ==================== TAB 1B: DRAFTS (CIORNE) ==================== */}
            {activeTab === "drafts" && (
              <div className="flex-1 min-h-0 flex flex-col gap-3 w-full min-w-0">
                <div
                  ref={tabFixedHeaderRef}
                  className={`px-4 py-3 rounded-xl border text-sm flex flex-wrap items-center justify-between gap-3 shrink-0 ${subSurfaceCls}`}
                >
                  <div className="flex items-center gap-2">
                    <FileText className="w-5 h-5 text-indigo-500 shrink-0" />
                    <span>
                      <strong>Ciornele (Drafts)</strong> sunt stocate separat în{" "}
                      <code>optical-facturare / invoice_drafts</code>, NU consumă numere OFT/OPT și pot fi editate sau șterse liber înainte de emiterea definitivă.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      resetFormForModule(moduleType);
                      setActiveTab("create");
                    }}
                    className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold shrink-0"
                  >
                    + Ciornă nouă
                  </button>
                </div>

                <div className={`flex-1 min-h-0 rounded-xl border flex flex-col overflow-hidden ${subSurfaceCls}`}>
                  {drafts.length === 0 ? (
                    <div className="p-8 text-center text-base opacity-70">
                      Nu există ciorne salvate. Puteți salva o ciornă din tab-ul „Emitere Factură”.
                    </div>
                  ) : (
                    <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden">
                      <table className="w-full table-fixed text-sm">
                        <thead className="sticky top-0 z-10">
                          <tr
                            className={`border-b text-left text-xs sm:text-sm ${
                              darkMode
                                ? "bg-slate-800 border-slate-700 text-slate-300"
                                : "bg-slate-100 border-slate-200 text-slate-700"
                            }`}
                          >
                            <th className="py-2.5 px-3 w-[22%]">Firmă Emitentă</th>
                            <th className="py-2.5 px-3 w-[13%]">Data</th>
                            <th className="py-2.5 px-3 w-[32%]">Client</th>
                            <th className="py-2.5 px-3 w-[16%] text-right">Total estimat</th>
                            <th className="py-2.5 px-3 w-[17%] text-right">Acțiuni</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200 dark:divide-slate-700/70">
                          {drafts.map((draft) => {
                            const isOpt = draft.moduleType === "optical";
                            return (
                              <tr
                                key={draft.id}
                                className={darkMode ? "hover:bg-slate-800/40" : "hover:bg-white"}
                              >
                                <td className="py-2.5 px-3">
                                  <span
                                    className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded text-xs sm:text-sm font-semibold ${
                                      isOpt
                                        ? "bg-teal-100 text-teal-800 dark:bg-teal-900/50 dark:text-teal-200"
                                        : "bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-200"
                                    }`}
                                  >
                                    {isOpt ? "Opticenter Style" : "Optinoe Oftalmo"}
                                  </span>
                                  <div className="text-xs opacity-65 mt-0.5">
                                    Fără număr fiscal alocat
                                  </div>
                                </td>
                                <td className="py-2.5 px-3 whitespace-nowrap font-mono">
                                  {draft.issueDate
                                    ? draft.issueDate.split("-").reverse().join(".")
                                    : "-"}
                                </td>
                                <td className="py-2.5 px-3">
                                  <div className="font-semibold truncate">
                                    {draft.clientName || "(Fără client)"}
                                  </div>
                                  <div className="text-xs opacity-70">
                                    {draft.items?.length || 0} linii
                                  </div>
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono font-bold whitespace-nowrap">
                                  {formatMoney(draft.grandTotalPreview || 0)} RON
                                </td>
                                <td className="py-2.5 px-3 text-right whitespace-nowrap">
                                  <div className="inline-flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() => handleLoadDraft(draft)}
                                      className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs sm:text-sm font-semibold"
                                    >
                                      Deschide
                                    </button>
                                    {confirmDeleteDraftId === draft.id ? (
                                      <div className="inline-flex items-center gap-1">
                                        <button
                                          type="button"
                                          disabled={deletingDraftId === draft.id}
                                          onClick={() => void handleDeleteDraft(draft)}
                                          className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold disabled:opacity-50"
                                        >
                                          {deletingDraftId === draft.id ? "..." : "Șterge"}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setConfirmDeleteDraftId(null)}
                                          className="px-2 py-1.5 rounded-lg bg-slate-200 dark:bg-slate-700 text-xs font-bold"
                                        >
                                          Nu
                                        </button>
                                      </div>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeleteDraftId(draft.id)}
                                        title="Șterge ciorna"
                                        className="p-2 rounded-lg text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                                      >
                                        <Trash2 className="w-4 h-4" />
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
                </div>
              </div>
            )}

            {/* ==================== TAB 2: INVOICES HISTORY ==================== */}
            {activeTab === "history" && (
              <div className="flex-1 min-h-0 flex flex-col gap-3 w-full min-w-0">
                <div ref={tabFixedHeaderRef} className="space-y-3 shrink-0">
                  {/* KPI Strip */}
                  <div className="grid grid-cols-3 gap-3">
                    <div className={`px-4 py-3 rounded-xl border ${subSurfaceCls}`}>
                      <div className="text-xs sm:text-sm font-semibold uppercase opacity-75">
                        Facturi afișate
                      </div>
                      <div className="text-2xl font-bold mt-0.5">
                        {historyStats.activeCount}{" "}
                        <span className="text-sm font-normal opacity-70">
                          active din {historyStats.count}
                        </span>
                      </div>
                    </div>
                    <div className={`px-4 py-3 rounded-xl border ${subSurfaceCls}`}>
                      <div className="text-xs sm:text-sm font-semibold uppercase opacity-75">
                        Total facturat (activ)
                      </div>
                      <div className="text-2xl font-bold font-mono mt-0.5 text-teal-600 dark:text-teal-400">
                        {formatMoney(historyStats.totalIssued)} RON
                      </div>
                    </div>
                    <div className={`px-4 py-3 rounded-xl border ${subSurfaceCls}`}>
                      <div className="text-xs sm:text-sm font-semibold uppercase opacity-75">
                        Total încasat
                      </div>
                      <div className="text-2xl font-bold font-mono mt-0.5 text-emerald-600 dark:text-emerald-400">
                        {formatMoney(historyStats.totalCollected)} RON
                      </div>
                    </div>
                  </div>

                  {/* Filters */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(
                        [
                          { id: "all", label: "Toate firmele" },
                          { id: "optical", label: "Ochelari (Opticenter Style)" },
                          { id: "medical", label: "Consultații (Optinoe Oftalmo)" },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setHistoryFilterModule(opt.id)}
                          className={`px-3.5 py-2 rounded-lg text-sm font-semibold transition-colors ${
                            historyFilterModule === opt.id
                              ? "bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900"
                              : darkMode
                                ? "bg-slate-800 text-slate-300 hover:bg-slate-700"
                                : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>

                    <div className="relative w-full sm:w-80">
                      <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 opacity-50" />
                      <input
                        type="text"
                        value={historySearch}
                        onChange={(e) => setHistorySearch(e.target.value)}
                        placeholder="Caută nr. factură, client, CUI, comandă..."
                        className={`w-full pl-9 pr-3 py-2 rounded-lg border text-sm ${inputCls}`}
                      />
                    </div>
                  </div>
                </div>

                {/* History Table */}
                <div className={`flex-1 min-h-0 rounded-xl border flex flex-col overflow-hidden ${subSurfaceCls}`}>
                  {filteredHistory.length === 0 ? (
                    <div className="p-8 text-center text-base opacity-70">
                      Nu există facturi emise care să corespundă criteriilor selectate.
                    </div>
                  ) : (
                    <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden">
                      <table className="w-full table-fixed text-sm">
                        <thead className="sticky top-0 z-10">
                          <tr
                            className={`border-b text-left text-xs sm:text-sm ${
                              darkMode
                                ? "bg-slate-800 border-slate-700 text-slate-300"
                                : "bg-slate-100 border-slate-200 text-slate-700"
                            }`}
                          >
                            <th className="py-2.5 px-3 w-[15%]">Nr. Factură</th>
                            <th className="py-2.5 px-3 w-[16%]">Firmă Emitentă</th>
                            <th className="py-2.5 px-3 w-[10%]">Data</th>
                            <th className="py-2.5 px-3 w-[23%]">Client</th>
                            <th className="py-2.5 px-3 w-[13%] text-right">Total</th>
                            <th className="py-2.5 px-3 w-[10%] text-center">Status</th>
                            <th className="py-2.5 px-3 w-[13%] text-right">Acțiuni</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200 dark:divide-slate-700/70">
                          {filteredHistory.map((inv) => {
                            const isOpt = inv.moduleType === "optical";

                            return (
                              <tr
                                key={inv.id}
                                className={
                                  inv.status === "anulata"
                                    ? "opacity-60"
                                    : darkMode
                                      ? "hover:bg-slate-800/40"
                                      : "hover:bg-white"
                                }
                              >
                                <td className="py-2.5 px-3 font-mono font-bold">
                                  <div className="truncate">{inv.invoiceNumberFormatted}</div>
                                  <div className="text-xs font-sans font-semibold opacity-70 mt-0.5 truncate">
                                    {inv.storageSource === "optical_facturare"
                                      ? "optical-facturare"
                                      : "Arhivă istorică (consultare)"}
                                  </div>
                                  {inv.linkedOrderNumber && (
                                    <div className="text-xs font-normal opacity-75 truncate">
                                      Cmd: {inv.linkedOrderNumber}
                                    </div>
                                  )}
                                </td>
                                <td className="py-2.5 px-3">
                                  <span
                                    className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded text-xs sm:text-sm font-semibold ${
                                      isOpt
                                        ? "bg-teal-100 text-teal-800 dark:bg-teal-900/50 dark:text-teal-200"
                                        : "bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-200"
                                    }`}
                                  >
                                    {isOpt ? (
                                      <Glasses className="w-3.5 h-3.5 shrink-0" />
                                    ) : (
                                      <Stethoscope className="w-3.5 h-3.5 shrink-0" />
                                    )}
                                    <span className="truncate">
                                      {isOpt ? "Opticenter Style" : "Optinoe Oftalmo"}
                                    </span>
                                  </span>
                                </td>
                                <td className="py-2.5 px-3 whitespace-nowrap font-mono">
                                  {inv.issueDate
                                    ? inv.issueDate.split("-").reverse().join(".")
                                    : "-"}
                                </td>
                                <td className="py-2.5 px-3">
                                  <div className="font-semibold truncate" title={inv.clientName}>
                                    {inv.clientName}
                                  </div>
                                  {inv.clientCuiOrCnp && (
                                    <div className="text-xs opacity-70 truncate">
                                      {inv.clientCuiOrCnp}
                                    </div>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono font-bold whitespace-nowrap">
                                  {formatMoney(inv.grandTotal)} RON
                                  <div className="text-xs font-normal opacity-70">
                                    TVA: {formatMoney(inv.totalVat)}
                                  </div>
                                </td>
                                <td className="py-2.5 px-3 text-center">
                                  <span
                                    className={`px-2.5 py-0.5 rounded text-xs sm:text-sm font-semibold ${
                                      inv.status === "incasata"
                                        ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200"
                                        : inv.status === "anulata"
                                          ? "bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200"
                                          : "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200"
                                    }`}
                                  >
                                    {inv.status === "incasata"
                                      ? "Încasată"
                                      : inv.status === "anulata"
                                        ? "Anulată"
                                        : "Emisă"}
                                  </span>
                                </td>
                                <td className="py-2.5 px-3">
                                  <div className="flex items-center justify-end gap-1">
                                    <span
                                      title="Document fiscal emis definitiv — imutabil (nu poate fi suprascris sau șters)"
                                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-xs font-semibold text-slate-500 dark:text-slate-400 mr-0.5"
                                    >
                                      <Lock className="w-3.5 h-3.5" />
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        generateInvoicePdf(inv, triggerPdfPrint, {
                                          shouldDownload: false,
                                          logoUrl: clinicConfig?.logoUrl,
                                        })
                                      }
                                      title="Printează PDF"
                                      className="p-1.5 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-700"
                                    >
                                      <Printer className="w-4 h-4" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        generateInvoicePdf(inv, triggerPdfPrint, {
                                          shouldDownload: true,
                                          logoUrl: clinicConfig?.logoUrl,
                                        })
                                      }
                                      title="Descarcă PDF"
                                      className="p-1.5 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-700"
                                    >
                                      <Download className="w-4 h-4" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleDownloadInvoiceXml(inv)}
                                      title="Descarcă XML UBL 2.1 (RO_CIUS)"
                                      className="p-1.5 rounded-lg text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
                                    >
                                      <Code2 className="w-4 h-4" />
                                    </button>
                                    {inv.documentType !== "storno" && inv.status !== "anulata" && (
                                      <button
                                        type="button"
                                        onClick={() => handlePrepareStornoInvoice(inv)}
                                        title="Stornează / Corectează (Emite document nou 381)"
                                        className="p-1.5 rounded-lg text-amber-600 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/40"
                                      >
                                        <RotateCcw className="w-4 h-4" />
                                      </button>
                                    )}
                                    {inv.storageSource === "optical_facturare" &&
                                      inv.status !== "incasata" &&
                                      inv.status !== "anulata" && (
                                        <button
                                          type="button"
                                          onClick={() => void handleUpdateInvoiceStatus(inv, "incasata")}
                                          title="Marchează încasată (optical-facturare)"
                                          className="p-1.5 rounded-lg text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
                                        >
                                          <CheckCircle2 className="w-4 h-4" />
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
                </div>
              </div>
            )}

            {/* ==================== TAB 2B: MONITORING & ANAF ==================== */}
            {activeTab === "monitoring" && (
              <div className="flex-1 min-h-0 flex flex-col w-full min-w-0">
                <InvoiceMonitoringPanel
                  darkMode={darkMode}
                  primaryInvoices={invoices.filter((i) => i.storageSource !== "optical_facturare")}
                  logoUrl={clinicConfig?.logoUrl}
                  triggerPdfPrint={triggerPdfPrint}
                  onRefreshPrimary={() => void loadDataFromFirestore()}
                  compactHeader
                />
              </div>
            )}

            {/* ==================== TAB 3: SAVED PRODUCTS CATALOG ==================== */}
            {activeTab === "catalog" && (
              <div className="flex-1 min-h-0 flex flex-col gap-3 w-full min-w-0">
                <div ref={tabFixedHeaderRef} className="space-y-3 shrink-0">
                  {/* Add / Edit Memorized Product Form */}
                  <form
                    onSubmit={handleSaveCatalogProduct}
                    className={`p-4 rounded-xl border ${subSurfaceCls}`}
                  >
                    <div className="flex items-center justify-between mb-2.5">
                      <span className="text-sm font-bold uppercase tracking-wider">
                        {editingProductId
                          ? "Modifică produs / serviciu memorat"
                          : "Adaugă produs / serviciu nou în catalog (cu TVA individual)"}
                      </span>
                      {editingProductId && (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingProductId(null);
                            setProdName("");
                            setProdPrice("");
                          }}
                          className="text-sm text-slate-500 hover:underline"
                        >
                          Renunță la editare
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-12 gap-3">
                      <div className="col-span-4">
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Denumire produs / serviciu *
                        </label>
                        <input
                          type="text"
                          value={prodName}
                          onChange={(e) => setProdName(e.target.value)}
                          placeholder="ex: Consultație oftalmologică / Ramă / Spray curățare"
                          className={`w-full px-3 py-2 rounded-lg border text-base ${inputCls}`}
                        />
                      </div>
                      <div className="col-span-2">
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Modul / Firmă
                        </label>
                        <select
                          value={prodScope}
                          onChange={(e) => {
                            const sc = e.target.value as InvoiceProductScope;
                            setProdScope(sc);
                            if (!editingProductId) {
                              setProdVatRate(sc === "medical" ? "0" : "19");
                              setProdUnit(sc === "medical" ? "serv" : "buc");
                            }
                          }}
                          className={`w-full px-2.5 py-2 rounded-lg border text-base ${inputCls}`}
                        >
                          <option value="optical">Ochelari (Opticenter)</option>
                          <option value="medical">Consultații (Optinoe)</option>
                          <option value="both">Ambele firme</option>
                        </select>
                      </div>
                      <div className="col-span-1">
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          U.M.
                        </label>
                        <select
                          value={prodUnit}
                          onChange={(e) => setProdUnit(e.target.value)}
                          className={`w-full px-2 py-2 rounded-lg border text-base ${inputCls}`}
                        >
                          {STANDARD_UNITS.map((u) => (
                            <option key={u} value={u}>
                              {u}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="col-span-2">
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          Preț implicit (RON)
                        </label>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={prodPrice}
                          onChange={(e) => setProdPrice(e.target.value)}
                          placeholder="0.00"
                          className={`w-full px-3 py-2 rounded-lg border text-base font-mono ${inputCls}`}
                        />
                      </div>
                      <div className="col-span-1">
                        <label className="block text-sm font-semibold mb-1 opacity-85">
                          TVA %
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step="0.5"
                          value={prodVatRate}
                          onChange={(e) => setProdVatRate(e.target.value)}
                          className={`w-full px-2.5 py-2 rounded-lg border text-base font-mono ${inputCls}`}
                        />
                      </div>
                      <div className="col-span-2 flex items-end">
                        <button
                          type="submit"
                          className="w-full px-3 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-base font-bold flex items-center justify-center gap-1.5 shadow-sm"
                        >
                          <Save className="w-4 h-4" />
                          <span>{editingProductId ? "Actualizează" : "Memorează"}</span>
                        </button>
                      </div>
                    </div>
                  </form>

                  {/* Catalog Filters */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap gap-1.5">
                      {(
                        [
                          { id: "all", label: "Toate" },
                          { id: "optical", label: "Ochelari" },
                          { id: "medical", label: "Consultații" },
                          { id: "both", label: "Ambele" },
                        ] as const
                      ).map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => setCatalogFilterScope(f.id)}
                          className={`px-3.5 py-2 rounded-lg text-sm font-semibold ${
                            catalogFilterScope === f.id
                              ? "bg-amber-600 text-white"
                              : darkMode
                                ? "bg-slate-800 text-slate-300 hover:bg-slate-700"
                                : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                          }`}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>

                    <div className="relative w-full sm:w-72">
                      <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 opacity-50" />
                      <input
                        type="text"
                        value={catalogSearch}
                        onChange={(e) => setCatalogSearch(e.target.value)}
                        placeholder="Caută în catalog..."
                        className={`w-full pl-9 pr-3 py-2 rounded-lg border text-sm ${inputCls}`}
                      />
                    </div>
                  </div>
                </div>

                {/* Catalog List */}
                <div className={`flex-1 min-h-0 rounded-xl border flex flex-col overflow-hidden ${subSurfaceCls}`}>
                  {filteredCatalog.length === 0 ? (
                    <div className="p-8 text-center text-base opacity-70">
                      Nu există produse memorate încă. Puteți adăuga produse aici sau direct în timp
                      ce emiteți o factură.
                    </div>
                  ) : (
                    <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden">
                      <table className="w-full table-fixed text-sm">
                        <thead className="sticky top-0 z-10">
                          <tr
                            className={`border-b text-left text-xs sm:text-sm ${
                              darkMode
                                ? "bg-slate-800 border-slate-700 text-slate-300"
                                : "bg-slate-100 border-slate-200 text-slate-700"
                            }`}
                          >
                            <th className="py-2.5 px-3 w-[34%]">Denumire</th>
                            <th className="py-2.5 px-3 w-[14%]">Modul</th>
                            <th className="py-2.5 px-3 w-[8%]">U.M.</th>
                            <th className="py-2.5 px-3 w-[14%] text-right">Preț implicit</th>
                            <th className="py-2.5 px-3 w-[10%] text-center">Cotă TVA</th>
                            <th className="py-2.5 px-3 w-[20%] text-right">Acțiuni</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200 dark:divide-slate-700/70">
                          {filteredCatalog.map((prod) => (
                            <tr
                              key={prod.id}
                              className={darkMode ? "hover:bg-slate-800/40" : "hover:bg-white"}
                            >
                              <td className="py-2.5 px-3 font-semibold truncate" title={prod.name}>
                                {prod.name}
                              </td>
                              <td className="py-2.5 px-3">
                                <span
                                  className={`px-2.5 py-0.5 rounded text-xs sm:text-sm font-semibold ${
                                    prod.moduleType === "optical"
                                      ? "bg-teal-100 text-teal-800 dark:bg-teal-900/50 dark:text-teal-200"
                                      : prod.moduleType === "medical"
                                        ? "bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-200"
                                        : "bg-purple-100 text-purple-800 dark:bg-purple-900/50 dark:text-purple-200"
                                  }`}
                                >
                                  {prod.moduleType === "optical"
                                    ? "Ochelari"
                                    : prod.moduleType === "medical"
                                      ? "Consultații"
                                      : "Ambele"}
                                </span>
                              </td>
                              <td className="py-2.5 px-3">{prod.unit}</td>
                              <td className="py-2.5 px-3 text-right font-mono font-semibold whitespace-nowrap">
                                {formatMoney(prod.defaultPrice)} RON
                              </td>
                              <td className="py-2.5 px-3 text-center font-mono font-bold">
                                {prod.vatRate}%
                              </td>
                              <td className="py-2.5 px-3">
                                {confirmDeleteProdId === prod.id ? (
                                  <div className="flex items-center justify-end gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() => handleDeleteCatalogProduct(prod)}
                                      className="px-2.5 py-1 rounded bg-rose-600 text-white text-xs font-bold"
                                    >
                                      Șterge
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteProdId(null)}
                                      className="px-2.5 py-1 rounded bg-slate-200 dark:bg-slate-700 text-xs"
                                    >
                                      Nu
                                    </button>
                                  </div>
                                ) : (
                                  <div className="flex items-center justify-end gap-1">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        if (prod.moduleType !== "both") {
                                          handleSwitchModule(prod.moduleType);
                                        }
                                        handleInsertProductFromCatalog(prod);
                                        setActiveTab("create");
                                      }}
                                      title="Adaugă pe factura curentă"
                                      className="px-2.5 py-1 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs sm:text-sm font-semibold flex items-center gap-1"
                                    >
                                      <Plus className="w-3.5 h-3.5" /> Pe factură
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleEditCatalogProduct(prod)}
                                      title="Modifică"
                                      className="p-1.5 rounded-lg text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40"
                                    >
                                      <Edit3 className="w-4 h-4" />
                                    </button>
                                    {prod.id && (
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeleteProdId(prod.id!)}
                                        title="Șterge din catalog"
                                        className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                                      >
                                        <Trash2 className="w-4 h-4" />
                                      </button>
                                    )}
                                  </div>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Bottom Bar with Cancel Button */}
          <div
            ref={footerRef}
            className={`px-4 sm:px-6 py-2 border-t flex items-center justify-start shrink-0 ${
              darkMode ? "bg-slate-900 border-slate-800" : "bg-slate-50/90 border-slate-200"
            }`}
          >
            <button
              type="button"
              onClick={onClose}
              className="px-5 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-sm sm:text-base font-bold tracking-wide flex items-center gap-1.5 shadow-sm transition-colors"
            >
              <X className="w-4 h-4" /> ANULEAZĂ
            </button>
          </div>
          </div>
        </motion.div>
      </div>
    </AnimatePresence>
  );
};
