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
} from "lucide-react";
import {
  collection,
  doc,
  getDocs,
  setDoc,
  deleteDoc,
  query,
  limit,
  runTransaction,
} from "firebase/firestore";
import jsPDF from "jspdf";
import { db } from "../firebase";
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
  formatInvoiceNumber,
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

type ModalTab = "create" | "history" | "monitoring" | "catalog";

const CACHE_KEY_INVOICES = "optinoe_invoices_cache_v1";
const CACHE_KEY_PRODUCTS = "optinoe_invoice_products_cache_v1";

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

  // Stored data (loaded on modal open + cached in localStorage)
  const [invoices, setInvoices] = useState<InvoiceRecord[]>(() => {
    try {
      const raw = localStorage.getItem(CACHE_KEY_INVOICES);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });
  const [products, setProducts] = useState<InvoiceProductTemplate[]>(() => {
    try {
      const raw = localStorage.getItem(CACHE_KEY_PRODUCTS);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });
  const [isLoadingData, setIsLoadingData] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  // Feedback banner
  const [banner, setBanner] = useState<{ type: "success" | "error" | "info"; text: string } | null>(
    null,
  );

  // Invoice form state
  const [editingInvoiceId, setEditingInvoiceId] = useState<string | null>(null);
  const moduleTypeRef = useRef<InvoiceModuleType>(moduleType);
  const editingInvoiceIdRef = useRef<string | null>(editingInvoiceId);
  const [series, setSeries] = useState<string>(INVOICE_SUPPLIERS.optical.defaultSeries);
  const [invoiceNumber, setInvoiceNumber] = useState<number>(1);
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
  const [confirmDeleteInvId, setConfirmDeleteInvId] = useState<string | null>(null);
  const [deletingInvId, setDeletingInvId] = useState<string | null>(null);

  const supplier = INVOICE_SUPPLIERS[moduleType];

  const showNotice = useCallback((type: "success" | "error" | "info", text: string) => {
    setBanner({ type, text });
  }, []);

  useEffect(() => {
    if (!banner) return;
    const t = setTimeout(() => setBanner(null), 5000);
    return () => clearTimeout(t);
  }, [banner]);

  // Compute next sequential number per company CUI and active series (e.g. OPT / OFT)
  const computeNextNumber = useCallback(
    (mod: InvoiceModuleType, list: InvoiceRecord[], targetSeries?: string) => {
      const sup = INVOICE_SUPPLIERS[mod];
      const activeSeries = (targetSeries || sup.defaultSeries).trim().toUpperCase();
      const targetCif = sup.cif.replace(/^RO/i, "").replace(/\D/g, "");
      const matchingInvoices = list.filter((inv) => {
        const invSeries = (inv.series || "").trim().toUpperCase();
        if (invSeries !== activeSeries) return false;
        const invCif = (inv.supplier?.cif || "").replace(/^RO/i, "").replace(/\D/g, "");
        return invCif ? invCif === targetCif : inv.moduleType === mod;
      });
      if (matchingInvoices.length === 0) return 1;
      const maxNum = matchingInvoices.reduce(
        (acc, inv) => Math.max(acc, Number(inv.number) || 0),
        0,
      );
      return maxNum + 1;
    },
    [],
  );

  // Fetch invoices & memorized products from Firestore when modal opens
  const loadDataFromFirestore = useCallback(async () => {
    setIsLoadingData(true);
    try {
      const [invSnap, prodSnap] = await Promise.all([
        getDocs(query(collection(db, "invoices"), limit(500))),
        getDocs(query(collection(db, "invoice_products"), limit(250))),
      ]);

      const loadedInvoices: InvoiceRecord[] = invSnap.docs
        .map((d) => ({ id: d.id, ...(d.data() as InvoiceRecord) }))
        .sort((a, b) => {
          const dateDiff = (b.createdAt || b.issueDate || "").localeCompare(
            a.createdAt || a.issueDate || "",
          );
          if (dateDiff !== 0) return dateDiff;
          return (b.number || 0) - (a.number || 0);
        });

      const loadedProducts: InvoiceProductTemplate[] = prodSnap.docs
        .map((d) => ({ id: d.id, ...(d.data() as InvoiceProductTemplate) }))
        .sort((a, b) => (b.usageCount || 0) - (a.usageCount || 0) || a.name.localeCompare(b.name));

      setInvoices(loadedInvoices);
      setProducts(loadedProducts);

      try {
        localStorage.setItem(CACHE_KEY_INVOICES, JSON.stringify(loadedInvoices.slice(0, 100)));
        localStorage.setItem(CACHE_KEY_PRODUCTS, JSON.stringify(loadedProducts.slice(0, 200)));
      } catch {
        // Ignore storage quota errors
      }

      return { loadedInvoices, loadedProducts };
    } catch (err) {
      console.error("Failed to load invoicing data:", err);
      showNotice(
        "error",
        "Nu s-au putut încărca datele de facturare din cloud. Verificați conexiunea sau drepturile contului.",
      );
      return null;
    } finally {
      setIsLoadingData(false);
    }
  }, [showNotice]);

  // Reset form for a selected module
  const resetFormForModule = useCallback(
    (mod: InvoiceModuleType, invoiceList: InvoiceRecord[], prefill?: InvoicePrefillContext | null) => {
      const sup = INVOICE_SUPPLIERS[mod];
      setEditingInvoiceId(null);
      editingInvoiceIdRef.current = null;
      setModuleType(mod);
      moduleTypeRef.current = mod;
      setSeries(sup.defaultSeries);
      setInvoiceNumber(computeNextNumber(mod, invoiceList, sup.defaultSeries));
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
    [computeNextNumber],
  );

  // On modal open: load Firestore data and apply any prefill context
  useEffect(() => {
    if (!isOpen) return;
    setBanner(null);
    setConfirmDeleteProdId(null);
    setActiveTab("create");

    const targetMod: InvoiceModuleType = initialPrefill?.moduleType || "optical";
    resetFormForModule(targetMod, invoices, initialPrefill);

    loadDataFromFirestore().then((res) => {
      if (res && !editingInvoiceIdRef.current) {
        const activeMod = moduleTypeRef.current;
        const activeSup = INVOICE_SUPPLIERS[activeMod];
        setSeries(activeSup.defaultSeries);
        setInvoiceNumber(
          computeNextNumber(activeMod, res.loadedInvoices, activeSup.defaultSeries),
        );
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialPrefill]);

  // Switch active supplier module (Ochelari <-> Consultatii)
  const handleSwitchModule = (newMod: InvoiceModuleType) => {
    const newSup = INVOICE_SUPPLIERS[newMod];
    const nextSeries = newSup.defaultSeries;
    const nextNumber = computeNextNumber(newMod, invoices, nextSeries);

    if (
      newMod === moduleType &&
      !editingInvoiceId &&
      series.trim().toUpperCase() === nextSeries &&
      invoiceNumber === nextNumber
    ) {
      return;
    }

    // Always detach from any previously emitted invoice when switching emitting company,
    // preserving entered client & line item details while updating series & number automatically.
    setEditingInvoiceId(null);
    editingInvoiceIdRef.current = null;
    setModuleType(newMod);
    moduleTypeRef.current = newMod;
    setSeries(nextSeries);
    setInvoiceNumber(nextNumber);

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

  // Persist a single product template to Firestore + state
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

      const now = new Date().toISOString();
      const existingById = payload.id ? products.find((p) => p.id === payload.id) : undefined;
      const existingByName = !existingById
        ? products.find(
            (p) =>
              normalizeProductKey(p.name) === normalizeProductKey(cleanName) &&
              (p.moduleType === payload.moduleType || p.moduleType === "both"),
          )
        : undefined;

      const targetId =
        existingById?.id ||
        existingByName?.id ||
        `prod_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

      const docData: Omit<InvoiceProductTemplate, "id"> = {
        moduleType: payload.moduleType,
        name: cleanName,
        unit: (payload.unit || "buc").trim().slice(0, 20) || "buc",
        defaultPrice: Math.max(0, roundMoney(Number(payload.defaultPrice) || 0)),
        vatRate: Math.min(100, Math.max(0, roundMoney(Number(payload.vatRate) || 0))),
        priceIncludesVat: Boolean(payload.priceIncludesVat),
        usageCount:
          payload.usageCount !== undefined
            ? payload.usageCount
            : (existingById?.usageCount || existingByName?.usageCount || 0) + 1,
        createdAt: existingById?.createdAt || existingByName?.createdAt || now,
        updatedAt: now,
      };

      try {
        await setDoc(doc(db, "invoice_products", targetId), docData, { merge: true });
        const saved: InvoiceProductTemplate = { id: targetId, ...docData };
        setProducts((prev) => {
          const exists = prev.some((p) => p.id === targetId);
          const next = exists
            ? prev.map((p) => (p.id === targetId ? saved : p))
            : [saved, ...prev];
          try {
            localStorage.setItem(CACHE_KEY_PRODUCTS, JSON.stringify(next.slice(0, 200)));
          } catch {
            // ignore
          }
          return next;
        });
        if (!silent) {
          showNotice(
            "success",
            `Produsul „${cleanName}” (TVA ${docData.vatRate}%) a fost memorat pentru facturile viitoare.`,
          );
        }
        return saved;
      } catch (err) {
        console.error("Failed to save invoice product:", err);
        if (!silent) {
          showNotice("error", "Nu s-a putut memora produsul. Încercați din nou.");
        }
        return null;
      }
    },
    [products, showNotice],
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

  // Reserve/update sequential counter in Firestore clinic_config safely
  const syncInvoiceCounter = async (mod: InvoiceModuleType, usedNumber: number) => {
    const counterDocId = `invoice_counter_${mod}`;
    try {
      await runTransaction(db, async (tx) => {
        const ref = doc(db, "clinic_config", counterDocId);
        const snap = await tx.get(ref);
        const currentLast = snap.exists() ? Number(snap.data()?.lastNumber) || 0 : 0;
        if (usedNumber > currentLast) {
          tx.set(ref, { lastNumber: usedNumber }, { merge: true });
        }
      });
    } catch {
      // Non-fatal: invoice is still saved with explicit number
    }
  };

  // Save (and optionally print/download) invoice
  const handleSaveInvoice = async (mode: "save" | "print" | "download") => {
    const cleanClient = clientName.trim();
    if (!cleanClient) {
      showNotice("error", "Introduceți numele cumpărătorului / pacientului.");
      return;
    }

    if (clientType === "pj" && !clientCuiOrCnp.trim()) {
      showNotice("error", "Pentru persoană juridică (PJ), CUI-ul clientului este obligatoriu.");
      return;
    }

    const validItems = totals.computedItems.filter((it) => it.name.trim().length > 0);
    if (validItems.length === 0) {
      showNotice("error", "Adăugați cel puțin un produs sau serviciu pe factură.");
      return;
    }

    // Section 5: Strictly block medical diagnoses or clinical data from fiscal documents
    const piiFlags: string[] = [];
    const scanText = (label: string, val: string) => {
      const hits = detectMedicalPiiInText(val);
      if (hits.length > 0) piiFlags.push(`${label} (${hits.join(", ")})`);
    };
    scanText("Client", cleanClient);
    scanText("Observații", notes);
    validItems.forEach((it, idx) => scanText(`Linia ${idx + 1}`, it.name));
    if (piiFlags.length > 0) {
      showNotice(
        "error",
        `Documentele fiscale nu pot conține date medicale sau diagnostice: ${piiFlags.join("; ")}.`,
      );
      return;
    }

    if (documentType === "storno" && !originalInvoiceRef?.invoiceNumberFormatted) {
      showNotice(
        "error",
        "Factura de stornare necesită referința către factura originală.",
      );
      return;
    }

    const numVal = Math.max(1, Math.floor(Number(invoiceNumber) || 1));
    const cleanSeries = (series.trim() || supplier.defaultSeries).toUpperCase().slice(0, 20);
    const formattedNumber = formatInvoiceNumber(cleanSeries, numVal);

    // Section 5: Enforce strict immutability — issued invoices cannot be overwritten
    const existingInv = editingInvoiceId
      ? invoices.find((inv) => inv.id === editingInvoiceId)
      : undefined;
    if (existingInv) {
      showNotice(
        "error",
        `Factura ${existingInv.invoiceNumberFormatted} este emisă definitiv și nu poate fi suprascrisă. Folosiți „Stornează / Corectează” din Istoric.`,
      );
      return;
    }

    // Section 5: Prevent duplicate issuance on same CUI + series + number
    const targetCifNorm = supplier.cif.replace(/^RO/i, "").replace(/\D/g, "");
    const duplicateExists = invoices.some((inv) => {
      const invCifNorm = (inv.supplier?.cif || "").replace(/^RO/i, "").replace(/\D/g, "");
      return (
        invCifNorm === targetCifNorm &&
        (inv.series || "").trim().toUpperCase() === cleanSeries &&
        Number(inv.number) === numVal
      );
    });
    if (duplicateExists) {
      showNotice(
        "error",
        `Există deja o factură emisă cu numărul ${formattedNumber} pentru ${supplier.name}. Emiterile duplicate sunt blocate.`,
      );
      return;
    }

    // Ensure phone complies with Firestore isValidPhone ("" or 5-40 chars)
    const trimmedPhone = clientPhone.trim().slice(0, 40);
    const safePhone = trimmedPhone.length >= 5 ? trimmedPhone : "";

    setIsSaving(true);
    try {
      const now = new Date().toISOString();
      const docId = `inv_${moduleType}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

      // Immutable snapshot of supplier & client data at issuance time
      const supplierSnapshot = { ...supplier };

      const invoicePayload: Omit<InvoiceRecord, "id"> = {
        moduleType,
        documentType,
        series: cleanSeries,
        number: numVal,
        invoiceNumberFormatted: formattedNumber,
        issueDate: issueDate || getTodayIso(),
        dueDate: dueDate || issueDate || getTodayIso(),
        supplier: supplierSnapshot,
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
          netAmount: roundMoney(it.netAmount),
          vatAmount: roundMoney(it.vatAmount),
          totalAmount: roundMoney(it.totalAmount),
        })),
        pricesIncludeVat,
        subtotalNet: totals.subtotalNet,
        totalVat: totals.totalVat,
        grandTotal: totals.grandTotal,
        vatBreakdown: totals.vatBreakdown,
        paymentMethod,
        status,
        notes: notes.trim().slice(0, 1000),
        linkedOrderNumber: linkedOrderNumber.trim().slice(0, 60),
        linkedPatientId: linkedPatientId.trim().slice(0, 120),
        ...(documentType === "storno" && originalInvoiceRef
          ? { originalInvoiceRef: { ...originalInvoiceRef } }
          : {}),
        createdBy: (
          profile?.displayName ||
          profile?.name ||
          profile?.role ||
          "Personal Clinică"
        ).slice(0, 120),
        createdAt: now,
        updatedAt: now,
      };

      await setDoc(doc(db, "invoices", docId), invoicePayload, { merge: false });
      await syncInvoiceCounter(moduleType, numVal);

      // Auto-memorize new products (with their exact VAT rate & price) if checked
      let memorizedCount = 0;
      if (autoSaveNewProducts) {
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
            await upsertProductTemplate(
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
            memorizedCount++;
          }
        }
      }

      const savedRecord: InvoiceRecord = { id: docId, ...invoicePayload };
      const updatedList = [savedRecord, ...invoices];

      setInvoices(updatedList);
      try {
        localStorage.setItem(CACHE_KEY_INVOICES, JSON.stringify(updatedList.slice(0, 100)));
      } catch {
        // ignore
      }

      logActivity?.(
        documentType === "storno" ? "Emitere Factură Storno" : "Emitere Factură",
        `${formattedNumber} (${supplier.name}) — ${cleanClient} — ${formatMoney(totals.grandTotal)} RON`,
      );

      if (mode === "print" || mode === "download") {
        generateInvoicePdf(savedRecord, triggerPdfPrint, {
          shouldDownload: mode === "download",
          logoUrl: clinicConfig?.logoUrl,
        });
      }

      const memSuffix =
        memorizedCount > 0
          ? ` (${memorizedCount} ${memorizedCount === 1 ? "produs nou memorat" : "produse noi memorate"} cu TVA)`
          : "";
      showNotice(
        "success",
        `Factura ${formattedNumber} (${formatMoney(totals.grandTotal)} RON) a fost emisă definitiv${memSuffix}.`,
      );

      setEditingInvoiceId(docId);
      editingInvoiceIdRef.current = docId;
      setDocumentType("standard");
      setOriginalInvoiceRef(null);
    } catch (err) {
      console.error("Error saving invoice:", err);
      showNotice("error", "Eroare la salvarea facturii în baza de date. Verificați câmpurile.");
    } finally {
      setIsSaving(false);
    }
  };

  // Prepare a new Storno / Correction invoice (code 381) referencing an immutable issued invoice
  const handlePrepareStornoInvoice = (inv: InvoiceRecord) => {
    const sup = INVOICE_SUPPLIERS[inv.moduleType];
    setEditingInvoiceId(null);
    editingInvoiceIdRef.current = null;
    setModuleType(inv.moduleType);
    moduleTypeRef.current = inv.moduleType;
    setSeries(sup.defaultSeries);
    setInvoiceNumber(computeNextNumber(inv.moduleType, invoices, sup.defaultSeries));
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
    setNotes(`Stornare / corecție pentru factura originală ${inv.invoiceNumberFormatted} din ${inv.issueDate}.`);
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
  const handleDownloadInvoiceXml = (inv: InvoiceRecord) => {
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

  // Quick payment collection status update in History (does not alter fiscal content)
  const handleUpdateInvoiceStatus = async (inv: InvoiceRecord, newStatus: InvoiceStatus) => {
    if (!inv.id) return;
    if (newStatus === "anulata") {
      showNotice(
        "info",
        "Facturile emise definitiv nu se șterg și nu se suprascriu; utilizați „Stornează / Corectează”.",
      );
      return;
    }
    try {
      const updatedAt = new Date().toISOString();
      await setDoc(doc(db, "invoices", inv.id), { status: newStatus, updatedAt }, { merge: true });
      const updatedList = invoices.map((i) =>
        i.id === inv.id ? { ...i, status: newStatus, updatedAt } : i,
      );
      setInvoices(updatedList);
      try {
        localStorage.setItem(CACHE_KEY_INVOICES, JSON.stringify(updatedList.slice(0, 100)));
      } catch {
        // ignore
      }
      showNotice(
        "success",
        `Factura ${inv.invoiceNumberFormatted} a fost marcată ca „Încasată”.`,
      );
    } catch (err) {
      console.error("Failed to update invoice status:", err);
      showNotice("error", "Nu s-a putut actualiza statusul încasării.");
    }
  };

  // Temporary pre-ANAF deletion (only for invoices not transmitted to ANAF/SPV)
  // Automatically recalculates the series counter and next sequential invoice number.
  const handleDeleteInvoice = useCallback(
    async (inv: InvoiceRecord) => {
      if (!inv.id) return;
      const rawSpv = String(inv.spvStatus || "").toLowerCase();
      if (inv.spvUploadIndex || rawSpv === "ok" || rawSpv === "sent" || rawSpv === "validat") {
        showNotice(
          "error",
          `Factura ${inv.invoiceNumberFormatted} are deja referință ANAF/SPV și nu poate fi ștearsă. Folosiți stornarea (381).`,
        );
        return;
      }

      setDeletingInvId(inv.id);
      try {
        await deleteDoc(doc(db, "invoices", inv.id));
        const remaining = invoices.filter((item) => item.id !== inv.id);
        setInvoices(remaining);
        try {
          localStorage.setItem(CACHE_KEY_INVOICES, JSON.stringify(remaining.slice(0, 100)));
        } catch {
          // ignore
        }

        // Recalculate sequential counter in clinic_config for the deleted invoice's company/series
        const deletedMod = inv.moduleType;
        const deletedSup = INVOICE_SUPPLIERS[deletedMod];
        if (deletedSup) {
          const targetSeries = (inv.series || deletedSup.defaultSeries).trim().toUpperCase();
          const targetCif = deletedSup.cif.replace(/^RO/i, "").replace(/\D/g, "");
          const maxRemaining = remaining.reduce((acc, item) => {
            const itemSeries = (item.series || "").trim().toUpperCase();
            if (itemSeries !== targetSeries) return acc;
            const itemCif = (item.supplier?.cif || "").replace(/^RO/i, "").replace(/\D/g, "");
            const sameCompany = itemCif ? itemCif === targetCif : item.moduleType === deletedMod;
            return sameCompany ? Math.max(acc, Number(item.number) || 0) : acc;
          }, 0);
          await setDoc(
            doc(db, "clinic_config", `invoice_counter_${deletedMod}`),
            { lastNumber: maxRemaining },
            { merge: true },
          ).catch(() => {});
        }

        // If the deleted invoice was loaded in the form, detach editingInvoiceId
        if (editingInvoiceIdRef.current === inv.id) {
          setEditingInvoiceId(null);
          editingInvoiceIdRef.current = null;
        }

        // Immediately recalculate the form's next invoice number for the active company & series
        if (!editingInvoiceIdRef.current) {
          const activeMod = moduleTypeRef.current;
          const activeSup = INVOICE_SUPPLIERS[activeMod];
          setInvoiceNumber(
            computeNextNumber(activeMod, remaining, activeSup.defaultSeries),
          );
        }

        setConfirmDeleteInvId(null);
        logActivity?.(
          "Ștergere Factură (Pre-ANAF)",
          `${inv.invoiceNumberFormatted} (${inv.supplier?.name || deletedMod}) — numerotare recalculată`,
        );
        showNotice(
          "info",
          `Factura ${inv.invoiceNumberFormatted} a fost ștearsă. Seria și numărul următor au fost recalculate automat.`,
        );
      } catch (err) {
        console.error("Failed to delete invoice:", err);
        showNotice("error", `Nu s-a putut șterge factura ${inv.invoiceNumberFormatted}.`);
      } finally {
        setDeletingInvId(null);
      }
    },
    [invoices, computeNextNumber, logActivity, showNotice],
  );

  // Catalog CRUD handlers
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
      await deleteDoc(doc(db, "invoice_products", p.id));
      const updated = products.filter((item) => item.id !== p.id);
      setProducts(updated);
      try {
        localStorage.setItem(CACHE_KEY_PRODUCTS, JSON.stringify(updated.slice(0, 200)));
      } catch {
        // ignore
      }
      setConfirmDeleteProdId(null);
      showNotice("info", `Produsul „${p.name}” a fost șters din catalog.`);
    } catch (err) {
      console.error("Failed to delete catalog product:", err);
      showNotice("error", "Nu s-a putut șterge produsul.");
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
      <div className="fixed inset-0 z-[80] flex items-center justify-center p-2 sm:p-4 bg-slate-950/65 backdrop-blur-sm">
        <motion.div
          initial={{ opacity: 0, scale: 0.97, y: 12 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.97, y: 12 }}
          transition={{ duration: 0.18 }}
          className={`w-full max-w-6xl max-h-[94vh] flex flex-col rounded-2xl border shadow-2xl overflow-hidden ${surfaceCls}`}
        >
          {/* Top Header */}
          <div
            className={`relative pl-4 sm:pl-6 pr-14 sm:pr-16 py-3.5 border-b flex flex-wrap items-center justify-between gap-3 ${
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
                <h2 className="text-base sm:text-lg font-bold leading-tight">
                  Modul Facturare — Ochelari &amp; Consultații
                </h2>
                <p className={`text-xs ${darkMode ? "text-slate-400" : "text-slate-500"}`}>
                  Facturare separată pe firmă, TVA individual pe fiecare produs și catalog memorat
                </p>
              </div>
            </div>

            {/* Navigation Tabs */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setActiveTab("create")}
                className={`px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold flex items-center gap-1.5 transition-colors ${
                  activeTab === "create"
                    ? isOptical
                      ? "bg-teal-600 text-white shadow-sm"
                      : "bg-blue-600 text-white shadow-sm"
                    : darkMode
                      ? "bg-slate-800 text-slate-300 hover:bg-slate-700"
                      : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
              >
                <FilePlus2 className="w-4 h-4" />
                <span>{editingInvoiceId ? "Editare Factură" : "Emitere Factură"}</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab("history")}
                className={`px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold flex items-center gap-1.5 transition-colors ${
                  activeTab === "history"
                    ? "bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 shadow-sm"
                    : darkMode
                      ? "bg-slate-800 text-slate-300 hover:bg-slate-700"
                      : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
              >
                <History className="w-4 h-4" />
                <span>Istoric ({invoices.length})</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab("monitoring")}
                className={`px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold flex items-center gap-1.5 transition-colors ${
                  activeTab === "monitoring"
                    ? "bg-sky-600 text-white shadow-sm"
                    : darkMode
                      ? "bg-slate-800 text-slate-300 hover:bg-slate-700"
                      : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
              >
                <Activity className="w-4 h-4" />
                <span>Monitorizare &amp; ANAF</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab("catalog")}
                className={`px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold flex items-center gap-1.5 transition-colors ${
                  activeTab === "catalog"
                    ? "bg-amber-600 text-white shadow-sm"
                    : darkMode
                      ? "bg-slate-800 text-slate-300 hover:bg-slate-700"
                      : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
              >
                <Package className="w-4 h-4" />
                <span>Produse ({products.length})</span>
              </button>

              <button
                type="button"
                onClick={() => loadDataFromFirestore()}
                disabled={isLoadingData}
                title="Reîmprospătează din baza de date"
                className={`p-2 rounded-lg transition-colors ${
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
              className={`absolute top-3 right-3 sm:top-3.5 sm:right-4 p-2 rounded-lg transition-colors ${
                darkMode
                  ? "text-slate-400 hover:bg-slate-800 hover:text-white"
                  : "text-slate-500 hover:bg-slate-200/70 hover:text-slate-900"
              }`}
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* Inline Notification Banner */}
          {banner && (
            <div
              className={`px-4 sm:px-6 py-2.5 text-xs sm:text-sm font-medium flex items-center justify-between gap-2 border-b ${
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

          {/* Main Scrollable Content */}
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5">
            {/* ==================== TAB 1: CREATE / EDIT INVOICE ==================== */}
            {activeTab === "create" && (
              <>
                {documentType === "storno" && originalInvoiceRef && (
                  <div className="p-3.5 rounded-xl border bg-amber-50 border-amber-300 text-amber-950 dark:bg-amber-950/35 dark:border-amber-800 dark:text-amber-100 flex flex-wrap items-center justify-between gap-2 text-xs">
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
                      onClick={() => resetFormForModule(moduleType, invoices)}
                      className="px-2.5 py-1 rounded-lg bg-amber-600 text-white font-bold text-[11px] hover:bg-amber-700"
                    >
                      Anulează stornarea
                    </button>
                  </div>
                )}

                {/* Dual Company Module Switcher */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => handleSwitchModule("optical")}
                    className={`text-left p-3.5 rounded-xl border-2 transition-all flex items-start gap-3 ${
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
                        <span className="text-xs font-bold uppercase tracking-wide text-teal-600 dark:text-teal-400">
                          Modul 1 • Comenzi Ochelari
                        </span>
                        <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-teal-100 text-teal-800 dark:bg-teal-900/60 dark:text-teal-200">
                          Seria {INVOICE_SUPPLIERS.optical.defaultSeries}
                        </span>
                      </div>
                      <div className="font-bold text-sm mt-0.5 truncate">
                        {INVOICE_SUPPLIERS.optical.name}
                      </div>
                      <div
                        className={`text-[11px] mt-0.5 ${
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
                    className={`text-left p-3.5 rounded-xl border-2 transition-all flex items-start gap-3 ${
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
                        <span className="text-xs font-bold uppercase tracking-wide text-blue-600 dark:text-blue-400">
                          Modul 2 • Consultații Oftalmologice
                        </span>
                        <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-blue-100 text-blue-800 dark:bg-blue-900/60 dark:text-blue-200">
                          Seria {INVOICE_SUPPLIERS.medical.defaultSeries}
                        </span>
                      </div>
                      <div className="font-bold text-sm mt-0.5 truncate">
                        {INVOICE_SUPPLIERS.medical.name}
                      </div>
                      <div
                        className={`text-[11px] mt-0.5 ${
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
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                  {/* Supplier Legal Card */}
                  <div
                    className={`lg:col-span-5 p-4 rounded-xl border ${
                      isOptical
                        ? darkMode
                          ? "bg-teal-950/20 border-teal-800/60"
                          : "bg-teal-50/50 border-teal-200"
                        : darkMode
                          ? "bg-blue-950/20 border-blue-800/60"
                          : "bg-blue-50/50 border-blue-200"
                    }`}
                  >
                    <div className="flex items-center justify-between mb-2">
                      <span
                        className={`text-[11px] font-bold uppercase tracking-wider ${
                          isOptical
                            ? "text-teal-700 dark:text-teal-300"
                            : "text-blue-700 dark:text-blue-300"
                        }`}
                      >
                        Date Furnizor (Emitent)
                      </span>
                      <span
                        className={`text-[11px] px-2 py-0.5 rounded font-semibold ${
                          supplier.isVatPayer
                            ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300"
                            : "bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-300"
                        }`}
                      >
                        {supplier.isVatPayer ? "Plătitor de TVA" : "Neplătitor TVA / Scutit"}
                      </span>
                    </div>
                    <div className="text-sm font-bold">{supplier.name}</div>
                    <div
                      className={`mt-1.5 text-xs space-y-1 ${
                        darkMode ? "text-slate-300" : "text-slate-700"
                      }`}
                    >
                      <div>
                        <span className="opacity-70">Reg. com.:</span>{" "}
                        <strong>{supplier.regCom}</strong> &nbsp;|&nbsp;{" "}
                        <span className="opacity-70">CIF:</span> <strong>{supplier.cif}</strong>
                      </div>
                      <div>
                        <span className="opacity-70">Adresa:</span> {supplier.address}
                      </div>
                      <div>
                        <span className="opacity-70">IBAN (RON):</span>{" "}
                        <span className="font-mono font-semibold">{supplier.iban}</span>
                      </div>
                      <div>
                        <span className="opacity-70">Banca:</span> {supplier.bank}
                        {supplier.swift ? ` • SWIFT: ${supplier.swift}` : ""}
                      </div>
                      <div>
                        <span className="opacity-70">Tel.:</span> {supplier.phone}
                        {supplier.email ? ` • Email: ${supplier.email}` : ""}
                      </div>
                    </div>
                  </div>

                  {/* Invoice Meta Fields */}
                  <div className={`lg:col-span-7 p-4 rounded-xl border ${subSurfaceCls}`}>
                    <div className="flex items-center justify-between mb-3">
                      <span className="text-xs font-bold uppercase tracking-wider opacity-75">
                        Detalii Document Factură
                      </span>
                      {editingInvoiceId && (
                        <button
                          type="button"
                          onClick={() => resetFormForModule(moduleType, invoices)}
                          className="text-xs font-semibold text-teal-600 dark:text-teal-400 hover:underline flex items-center gap-1"
                        >
                          <RotateCcw className="w-3.5 h-3.5" /> Factură nouă
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div>
                        <label className="block text-[11px] font-semibold mb-1 opacity-80">
                          Serie
                        </label>
                        <input
                          type="text"
                          value={series}
                          onChange={(e) => setSeries(e.target.value.toUpperCase())}
                          maxLength={20}
                          className={`w-full px-2.5 py-1.5 rounded-lg border text-sm font-mono font-bold uppercase ${inputCls}`}
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold mb-1 opacity-80">
                          Număr
                        </label>
                        <input
                          type="number"
                          min={1}
                          value={invoiceNumber}
                          onChange={(e) => setInvoiceNumber(Math.max(1, Number(e.target.value) || 1))}
                          className={`w-full px-2.5 py-1.5 rounded-lg border text-sm font-mono font-bold ${inputCls}`}
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold mb-1 opacity-80">
                          Data emiterii
                        </label>
                        <input
                          type="date"
                          value={issueDate}
                          onChange={(e) => setIssueDate(e.target.value)}
                          className={`w-full px-2.5 py-1.5 rounded-lg border text-sm ${inputCls}`}
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold mb-1 opacity-80">
                          Scadență
                        </label>
                        <input
                          type="date"
                          value={dueDate}
                          onChange={(e) => setDueDate(e.target.value)}
                          className={`w-full px-2.5 py-1.5 rounded-lg border text-sm ${inputCls}`}
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-3">
                      <div>
                        <label className="block text-[11px] font-semibold mb-1 opacity-80">
                          Modalitate plată
                        </label>
                        <select
                          value={paymentMethod}
                          onChange={(e) => setPaymentMethod(e.target.value as InvoicePaymentMethod)}
                          className={`w-full px-2.5 py-1.5 rounded-lg border text-sm ${inputCls}`}
                        >
                          <option value="Numerar">Numerar</option>
                          <option value="Card">Card</option>
                          <option value="Transfer Bancar">Transfer Bancar</option>
                          <option value="Mixt">Mixt</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold mb-1 opacity-80">
                          Status factură
                        </label>
                        <select
                          value={status}
                          onChange={(e) => setStatus(e.target.value as InvoiceStatus)}
                          className={`w-full px-2.5 py-1.5 rounded-lg border text-sm ${inputCls}`}
                        >
                          <option value="incasata">Încasată</option>
                          <option value="emisa">Emisă (neîncasată)</option>
                          <option value="anulata">Anulată</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold mb-1 opacity-80">
                          Mod calcul prețuri
                        </label>
                        <select
                          value={pricesIncludeVat ? "gross" : "net"}
                          onChange={(e) => setPricesIncludeVat(e.target.value === "gross")}
                          className={`w-full px-2.5 py-1.5 rounded-lg border text-sm ${inputCls}`}
                        >
                          <option value="gross">Prețuri CU TVA inclus</option>
                          <option value="net">Prețuri FĂRĂ TVA</option>
                        </select>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Client / Buyer Section */}
                <div className={`p-4 rounded-xl border ${subSurfaceCls}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold uppercase tracking-wider opacity-75">
                        Cumpărător / Client
                      </span>
                      <div className="inline-flex rounded-lg border border-slate-300 dark:border-slate-700 overflow-hidden text-xs">
                        <button
                          type="button"
                          onClick={() => setClientType("pf")}
                          className={`px-2.5 py-1 font-semibold flex items-center gap-1 ${
                            clientType === "pf"
                              ? "bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900"
                              : "bg-transparent opacity-70 hover:opacity-100"
                          }`}
                        >
                          <User className="w-3.5 h-3.5" /> Persoană Fizică
                        </button>
                        <button
                          type="button"
                          onClick={() => setClientType("pj")}
                          className={`px-2.5 py-1 font-semibold flex items-center gap-1 ${
                            clientType === "pj"
                              ? "bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900"
                              : "bg-transparent opacity-70 hover:opacity-100"
                          }`}
                        >
                          <Building2 className="w-3.5 h-3.5" /> Firmă (PJ)
                        </button>
                      </div>
                    </div>

                    {/* Quick Patient Lookup */}
                    {medicalRecords.length > 0 && (
                      <div className="relative w-full sm:w-72">
                        <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 opacity-50" />
                        <input
                          type="text"
                          value={patientSearch}
                          onChange={(e) => {
                            setPatientSearch(e.target.value);
                            setShowPatientDropdown(true);
                          }}
                          onFocus={() => setShowPatientDropdown(true)}
                          placeholder="Preia rapid din pacienți (nume / tel / CNP)..."
                          className={`w-full pl-8 pr-3 py-1.5 rounded-lg border text-xs ${inputCls}`}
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
                                className={`w-full text-left px-3 py-2 text-xs border-b last:border-b-0 transition-colors ${
                                  darkMode
                                    ? "border-slate-800 hover:bg-slate-800"
                                    : "border-slate-100 hover:bg-slate-50"
                                }`}
                              >
                                <div className="font-semibold">{rec.patientName}</div>
                                <div className="opacity-70 text-[11px]">
                                  {[rec.patientPhone, rec.patientCnp].filter(Boolean).join(" • ")}
                                </div>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <div className="sm:col-span-2">
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
                        {clientType === "pj" ? "Denumire Firmă *" : "Nume și Prenume Client *"}
                      </label>
                      <input
                        type="text"
                        value={clientName}
                        onChange={(e) => setClientName(e.target.value)}
                        placeholder={
                          clientType === "pj" ? "ex: S.C. EXEMPLU S.R.L." : "ex: Popescu Ion"
                        }
                        className={`w-full px-3 py-1.5 rounded-lg border text-sm ${inputCls}`}
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
                        {clientType === "pj" ? "CIF / CUI" : "CNP (opțional)"}
                      </label>
                      <input
                        type="text"
                        value={clientCuiOrCnp}
                        onChange={(e) => setClientCuiOrCnp(e.target.value)}
                        placeholder={clientType === "pj" ? "RO12345678" : "CNP"}
                        className={`w-full px-3 py-1.5 rounded-lg border text-sm ${inputCls}`}
                      />
                    </div>
                    {clientType === "pj" ? (
                      <div>
                        <label className="block text-[11px] font-semibold mb-1 opacity-80">
                          Reg. Com.
                        </label>
                        <input
                          type="text"
                          value={clientRegCom}
                          onChange={(e) => setClientRegCom(e.target.value)}
                          placeholder="J03/..."
                          className={`w-full px-3 py-1.5 rounded-lg border text-sm ${inputCls}`}
                        />
                      </div>
                    ) : (
                      <div>
                        <label className="block text-[11px] font-semibold mb-1 opacity-80">
                          Telefon
                        </label>
                        <input
                          type="text"
                          value={clientPhone}
                          onChange={(e) => setClientPhone(e.target.value)}
                          placeholder="07xx..."
                          className={`w-full px-3 py-1.5 rounded-lg border text-sm ${inputCls}`}
                        />
                      </div>
                    )}

                    <div className="sm:col-span-2">
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
                        Adresă
                      </label>
                      <input
                        type="text"
                        value={clientAddress}
                        onChange={(e) => setClientAddress(e.target.value)}
                        placeholder="Localitate, stradă, nr..."
                        className={`w-full px-3 py-1.5 rounded-lg border text-sm ${inputCls}`}
                      />
                    </div>

                    {clientType === "pj" && (
                      <div>
                        <label className="block text-[11px] font-semibold mb-1 opacity-80">
                          Telefon
                        </label>
                        <input
                          type="text"
                          value={clientPhone}
                          onChange={(e) => setClientPhone(e.target.value)}
                          placeholder="07xx..."
                          className={`w-full px-3 py-1.5 rounded-lg border text-sm ${inputCls}`}
                        />
                      </div>
                    )}

                    <div>
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
                        Email (opțional)
                      </label>
                      <input
                        type="email"
                        value={clientEmail}
                        onChange={(e) => setClientEmail(e.target.value)}
                        placeholder="client@email.ro"
                        className={`w-full px-3 py-1.5 rounded-lg border text-sm ${inputCls}`}
                      />
                    </div>

                    {linkedOrderNumber && (
                      <div>
                        <label className="block text-[11px] font-semibold mb-1 opacity-80">
                          Nr. Comandă asociată
                        </label>
                        <input
                          type="text"
                          value={linkedOrderNumber}
                          onChange={(e) => setLinkedOrderNumber(e.target.value)}
                          className={`w-full px-3 py-1.5 rounded-lg border text-sm font-mono ${inputCls}`}
                        />
                      </div>
                    )}
                  </div>
                </div>

                {/* Quick-Add Memorized Products Bar */}
                <div className={`p-3.5 rounded-xl border ${subSurfaceCls}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                    <div className="flex items-center gap-2">
                      <Package className="w-4 h-4 text-amber-500" />
                      <span className="text-xs font-bold uppercase tracking-wider">
                        Adăugare rapidă din produse/servicii memorate ({activeModuleProducts.length})
                      </span>
                    </div>
                    <div className="relative w-full sm:w-64">
                      <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 opacity-50" />
                      <input
                        type="text"
                        value={quickProductSearch}
                        onChange={(e) => setQuickProductSearch(e.target.value)}
                        placeholder="Caută produs memorat..."
                        className={`w-full pl-8 pr-2.5 py-1 rounded-lg border text-xs ${inputCls}`}
                      />
                    </div>
                  </div>

                  {activeModuleProducts.length === 0 ? (
                    <p className="text-xs opacity-65">
                      Nu există încă produse memorate pentru{" "}
                      {isOptical ? "Ochelari" : "Consultații"}. Adăugați produse în tabelul de mai
                      jos — acestea se vor memora automat cu cota lor de TVA la salvarea facturii!
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-1">
                      {activeModuleProducts.map((prod) => (
                        <button
                          key={prod.id || prod.name}
                          type="button"
                          onClick={() => handleInsertProductFromCatalog(prod)}
                          className={`px-2.5 py-1 rounded-lg border text-xs flex items-center gap-1.5 transition-colors ${
                            darkMode
                              ? "bg-slate-800 border-slate-700 hover:border-teal-500 text-slate-200"
                              : "bg-white border-slate-200 hover:border-teal-500 text-slate-800 shadow-xs"
                          }`}
                        >
                          <Plus className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400 shrink-0" />
                          <span className="font-medium truncate max-w-[200px]">{prod.name}</span>
                          <span className="text-[11px] font-mono opacity-75">
                            {formatMoney(prod.defaultPrice)} RON
                          </span>
                          <span
                            className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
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
                  <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-bold uppercase tracking-wider">
                      Produse / Servicii pe Factură (TVA individual per rând)
                    </span>
                    <button
                      type="button"
                      onClick={handleAddLine}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold text-white flex items-center gap-1.5 shadow-sm transition-colors ${
                        isOptical
                          ? "bg-teal-600 hover:bg-teal-700"
                          : "bg-blue-600 hover:bg-blue-700"
                      }`}
                    >
                      <Plus className="w-3.5 h-3.5" /> Adaugă produs / serviciu
                    </button>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr
                          className={`border-b text-left ${
                            darkMode
                              ? "bg-slate-800/90 border-slate-700 text-slate-300"
                              : "bg-slate-100/90 border-slate-200 text-slate-600"
                          }`}
                        >
                          <th className="py-2 px-2.5 w-8 text-center">#</th>
                          <th className="py-2 px-2.5 min-w-[210px]">Denumire produs / serviciu</th>
                          <th className="py-2 px-2 w-20">U.M.</th>
                          <th className="py-2 px-2 w-20 text-right">Cant.</th>
                          <th className="py-2 px-2 w-28 text-right">
                            {pricesIncludeVat ? "Preț (cu TVA)" : "Preț (fără TVA)"}
                          </th>
                          <th className="py-2 px-2 w-28 text-center">TVA %</th>
                          <th className="py-2 px-2 w-24 text-right">Fără TVA</th>
                          <th className="py-2 px-2 w-20 text-right">TVA</th>
                          <th className="py-2 px-2 w-24 text-right">Total RON</th>
                          <th className="py-2 px-2 w-20 text-center">Acțiuni</th>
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
                              <td className="py-2 px-2 text-center font-semibold opacity-60">
                                {index + 1}
                              </td>
                              <td className="py-2 px-2">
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
                                  className={`w-full px-2.5 py-1.5 rounded-lg border text-xs ${inputCls}`}
                                />
                              </td>
                              <td className="py-2 px-1.5">
                                <select
                                  value={STANDARD_UNITS.includes(line.unit) ? line.unit : "buc"}
                                  onChange={(e) =>
                                    handleUpdateLine(line.id, { unit: e.target.value })
                                  }
                                  className={`w-full px-1.5 py-1.5 rounded-lg border text-xs ${inputCls}`}
                                >
                                  {STANDARD_UNITS.map((u) => (
                                    <option key={u} value={u}>
                                      {u}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="py-2 px-1.5">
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
                                  className={`w-full px-2 py-1.5 rounded-lg border text-xs text-right font-mono ${inputCls}`}
                                />
                              </td>
                              <td className="py-2 px-1.5">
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
                                  className={`w-full px-2 py-1.5 rounded-lg border text-xs text-right font-mono ${inputCls}`}
                                />
                              </td>
                              <td className="py-2 px-1.5">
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
                                    className={`w-full px-1.5 py-1.5 rounded-lg border text-xs font-semibold ${inputCls}`}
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
                                      className={`w-14 px-1.5 py-1.5 rounded-lg border text-xs text-right font-mono ${inputCls}`}
                                    />
                                  )}
                                </div>
                              </td>
                              <td className="py-2 px-2 text-right font-mono opacity-85">
                                {formatMoney(line.netAmount)}
                              </td>
                              <td className="py-2 px-2 text-right font-mono opacity-85">
                                {formatMoney(line.vatAmount)}
                              </td>
                              <td className="py-2 px-2 text-right font-mono font-bold">
                                {formatMoney(line.totalAmount)}
                              </td>
                              <td className="py-2 px-2">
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
                  <div className="px-4 py-2.5 border-t border-slate-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-2 text-xs cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={autoSaveNewProducts}
                        onChange={(e) => setAutoSaveNewProducts(e.target.checked)}
                        className="rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                      />
                      <span className="font-medium">
                        Memorează automat produsele/serviciile noi (cu prețul și TVA-ul lor) pentru
                        facturile viitoare
                      </span>
                    </label>
                    <span className="text-[11px] opacity-65">
                      Seria curentă:{" "}
                      <strong className="font-mono">
                        {formatInvoiceNumber(series, invoiceNumber)}
                      </strong>
                    </span>
                  </div>
                </div>

                {/* Notes + VAT Breakdown + Grand Totals */}
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                  {/* Left: Notes & VAT Breakdown */}
                  <div className="lg:col-span-7 space-y-3">
                    <div>
                      <label className="block text-xs font-semibold mb-1 opacity-80">
                        Observații / Mențiuni pe factură (opțional)
                      </label>
                      <textarea
                        rows={2}
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                        placeholder="ex: Conform comenzii nr..., termen garanție, medic examinator..."
                        className={`w-full px-3 py-2 rounded-xl border text-xs ${inputCls}`}
                      />
                    </div>

                    {totals.vatBreakdown.length > 0 && (
                      <div className={`p-3 rounded-xl border ${subSurfaceCls}`}>
                        <div className="text-[11px] font-bold uppercase tracking-wider opacity-70 mb-2">
                          Defalcare pe cote de TVA
                        </div>
                        <div className="grid grid-cols-4 gap-2 text-[11px] font-semibold opacity-70 pb-1 border-b border-slate-200 dark:border-slate-700">
                          <div>Cotă TVA</div>
                          <div className="text-right">Bază impozabilă</div>
                          <div className="text-right">Valoare TVA</div>
                          <div className="text-right">Total</div>
                        </div>
                        {totals.vatBreakdown.map((vb) => (
                          <div
                            key={vb.rate}
                            className="grid grid-cols-4 gap-2 text-xs py-1 font-mono"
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
                    className={`lg:col-span-5 p-4 rounded-xl border flex flex-col justify-between ${
                      isOptical
                        ? darkMode
                          ? "bg-teal-950/30 border-teal-800"
                          : "bg-teal-50/70 border-teal-200"
                        : darkMode
                          ? "bg-blue-950/30 border-blue-800"
                          : "bg-blue-50/70 border-blue-200"
                    }`}
                  >
                    <div className="space-y-2 text-sm">
                      <div className="flex items-center justify-between">
                        <span className="opacity-75">Total fără TVA:</span>
                        <span className="font-mono font-semibold">
                          {formatMoney(totals.subtotalNet)} RON
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="opacity-75">Total TVA:</span>
                        <span className="font-mono font-semibold">
                          {formatMoney(totals.totalVat)} RON
                        </span>
                      </div>
                      <div className="pt-2.5 mt-2 border-t border-slate-300/70 dark:border-slate-700 flex items-center justify-between">
                        <span className="text-base font-bold">TOTAL DE PLATĂ:</span>
                        <span
                          className={`text-xl font-black font-mono ${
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
                    <div className="mt-4 pt-3 border-t border-slate-300/60 dark:border-slate-700/70 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() => handleSaveInvoice("print")}
                        className={`flex-1 min-w-[160px] px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold text-white flex items-center justify-center gap-2 shadow-sm transition-colors disabled:opacity-50 ${
                          isOptical
                            ? "bg-teal-600 hover:bg-teal-700"
                            : "bg-blue-600 hover:bg-blue-700"
                        }`}
                      >
                        <Printer className="w-4 h-4" />
                        <span>{isSaving ? "Se salvează..." : "Salvează & Printează"}</span>
                      </button>

                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() => handleSaveInvoice("download")}
                        className={`px-3.5 py-2.5 rounded-xl text-xs sm:text-sm font-semibold border flex items-center gap-1.5 transition-colors disabled:opacity-50 ${
                          darkMode
                            ? "bg-slate-800 border-slate-600 hover:bg-slate-700 text-slate-100"
                            : "bg-white border-slate-300 hover:bg-slate-100 text-slate-800"
                        }`}
                      >
                        <Download className="w-4 h-4" /> PDF
                      </button>

                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() => handleSaveInvoice("save")}
                        className={`px-3.5 py-2.5 rounded-xl text-xs sm:text-sm font-semibold border flex items-center gap-1.5 transition-colors disabled:opacity-50 ${
                          darkMode
                            ? "bg-slate-800 border-slate-600 hover:bg-slate-700 text-slate-100"
                            : "bg-white border-slate-300 hover:bg-slate-100 text-slate-800"
                        }`}
                      >
                        <Save className="w-4 h-4" /> Salvează
                      </button>
                    </div>
                  </div>
                </div>
              </>
            )}

            {/* ==================== TAB 2: INVOICES HISTORY ==================== */}
            {activeTab === "history" && (
              <div className="space-y-4">
                {/* KPI Strip */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className={`p-3.5 rounded-xl border ${subSurfaceCls}`}>
                    <div className="text-[11px] font-semibold uppercase opacity-70">
                      Facturi afișate
                    </div>
                    <div className="text-xl font-bold mt-0.5">
                      {historyStats.activeCount}{" "}
                      <span className="text-xs font-normal opacity-65">
                        active din {historyStats.count}
                      </span>
                    </div>
                  </div>
                  <div className={`p-3.5 rounded-xl border ${subSurfaceCls}`}>
                    <div className="text-[11px] font-semibold uppercase opacity-70">
                      Total facturat (activ)
                    </div>
                    <div className="text-xl font-bold font-mono mt-0.5 text-teal-600 dark:text-teal-400">
                      {formatMoney(historyStats.totalIssued)} RON
                    </div>
                  </div>
                  <div className={`p-3.5 rounded-xl border ${subSurfaceCls}`}>
                    <div className="text-[11px] font-semibold uppercase opacity-70">
                      Total încasat
                    </div>
                    <div className="text-xl font-bold font-mono mt-0.5 text-emerald-600 dark:text-emerald-400">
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
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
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

                  <div className="relative w-full sm:w-72">
                    <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 opacity-50" />
                    <input
                      type="text"
                      value={historySearch}
                      onChange={(e) => setHistorySearch(e.target.value)}
                      placeholder="Caută nr. factură, client, CUI, comandă..."
                      className={`w-full pl-9 pr-3 py-1.5 rounded-lg border text-xs ${inputCls}`}
                    />
                  </div>
                </div>

                {/* History Table */}
                <div className={`rounded-xl border overflow-hidden ${subSurfaceCls}`}>
                  {filteredHistory.length === 0 ? (
                    <div className="p-8 text-center text-sm opacity-65">
                      Nu există facturi emise care să corespundă criteriilor selectate.
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead>
                          <tr
                            className={`border-b text-left ${
                              darkMode
                                ? "bg-slate-800 border-slate-700 text-slate-300"
                                : "bg-slate-100 border-slate-200 text-slate-600"
                            }`}
                          >
                            <th className="py-2.5 px-3">Nr. Factură</th>
                            <th className="py-2.5 px-3">Firmă Emitentă</th>
                            <th className="py-2.5 px-3">Data</th>
                            <th className="py-2.5 px-3">Client</th>
                            <th className="py-2.5 px-3 text-right">Total</th>
                            <th className="py-2.5 px-3 text-center">Status</th>
                            <th className="py-2.5 px-3 text-right">Acțiuni</th>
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
                                <td className="py-2.5 px-3 font-mono font-bold whitespace-nowrap">
                                  {inv.invoiceNumberFormatted}
                                  {inv.linkedOrderNumber && (
                                    <div className="text-[10px] font-normal opacity-70">
                                      Cmd: {inv.linkedOrderNumber}
                                    </div>
                                  )}
                                </td>
                                <td className="py-2.5 px-3">
                                  <span
                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold ${
                                      isOpt
                                        ? "bg-teal-100 text-teal-800 dark:bg-teal-900/50 dark:text-teal-200"
                                        : "bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-200"
                                    }`}
                                  >
                                    {isOpt ? (
                                      <Glasses className="w-3 h-3" />
                                    ) : (
                                      <Stethoscope className="w-3 h-3" />
                                    )}
                                    {isOpt ? "Opticenter Style" : "Optinoe Oftalmo"}
                                  </span>
                                </td>
                                <td className="py-2.5 px-3 whitespace-nowrap">
                                  {inv.issueDate
                                    ? inv.issueDate.split("-").reverse().join(".")
                                    : "-"}
                                </td>
                                <td className="py-2.5 px-3">
                                  <div className="font-semibold">{inv.clientName}</div>
                                  {inv.clientCuiOrCnp && (
                                    <div className="text-[11px] opacity-65">
                                      {inv.clientCuiOrCnp}
                                    </div>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono font-bold whitespace-nowrap">
                                  {formatMoney(inv.grandTotal)} RON
                                  <div className="text-[10px] font-normal opacity-65">
                                    TVA: {formatMoney(inv.totalVat)}
                                  </div>
                                </td>
                                <td className="py-2.5 px-3 text-center">
                                  <span
                                    className={`px-2 py-0.5 rounded text-[11px] font-semibold ${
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
                                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-semibold text-slate-500 dark:text-slate-400 mr-1"
                                    >
                                      <Lock className="w-3 h-3" />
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
                                    {inv.status !== "incasata" && inv.status !== "anulata" && (
                                      <button
                                        type="button"
                                        onClick={() => handleUpdateInvoiceStatus(inv, "incasata")}
                                        title="Marchează încasată"
                                        className="p-1.5 rounded-lg text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
                                      >
                                        <CheckCircle2 className="w-4 h-4" />
                                      </button>
                                    )}
                                    {inv.id &&
                                      !inv.spvUploadIndex &&
                                      !["ok", "sent", "validat"].includes(
                                        String(inv.spvStatus || "").toLowerCase(),
                                      ) &&
                                      (confirmDeleteInvId === inv.id ? (
                                        <div className="inline-flex items-center gap-1 ml-1 pl-1 border-l border-slate-300 dark:border-slate-700">
                                          <button
                                            type="button"
                                            disabled={deletingInvId === inv.id}
                                            onClick={() => void handleDeleteInvoice(inv)}
                                            className="px-2 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[10px] font-bold disabled:opacity-50"
                                          >
                                            {deletingInvId === inv.id ? "..." : "Șterge"}
                                          </button>
                                          <button
                                            type="button"
                                            disabled={deletingInvId === inv.id}
                                            onClick={() => setConfirmDeleteInvId(null)}
                                            className="px-1.5 py-1 rounded-lg bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-[10px] font-bold"
                                          >
                                            Nu
                                          </button>
                                        </div>
                                      ) : (
                                        <button
                                          type="button"
                                          onClick={() => setConfirmDeleteInvId(inv.id || null)}
                                          title="Șterge factura (permis temporar pre-ANAF; recalculează automat seria și numărul)"
                                          className="p-1.5 rounded-lg text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                                        >
                                          <Trash2 className="w-4 h-4" />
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
              </div>
            )}

            {/* ==================== TAB 2B: MONITORING & ANAF ==================== */}
            {activeTab === "monitoring" && (
              <InvoiceMonitoringPanel
                darkMode={darkMode}
                primaryInvoices={invoices}
                logoUrl={clinicConfig?.logoUrl}
                triggerPdfPrint={triggerPdfPrint}
                onRefreshPrimary={() => void loadDataFromFirestore()}
                onDeletePrimaryInvoice={handleDeleteInvoice}
                compactHeader
              />
            )}

            {/* ==================== TAB 3: SAVED PRODUCTS CATALOG ==================== */}
            {activeTab === "catalog" && (
              <div className="space-y-4">
                {/* Add / Edit Memorized Product Form */}
                <form
                  onSubmit={handleSaveCatalogProduct}
                  className={`p-4 rounded-xl border ${subSurfaceCls}`}
                >
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-xs font-bold uppercase tracking-wider">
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
                        className="text-xs text-slate-500 hover:underline"
                      >
                        Renunță la editare
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3">
                    <div className="lg:col-span-4">
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
                        Denumire produs / serviciu *
                      </label>
                      <input
                        type="text"
                        value={prodName}
                        onChange={(e) => setProdName(e.target.value)}
                        placeholder="ex: Consultație oftalmologică / Ramă / Spray curățare"
                        className={`w-full px-3 py-1.5 rounded-lg border text-sm ${inputCls}`}
                      />
                    </div>
                    <div className="lg:col-span-2">
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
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
                        className={`w-full px-2.5 py-1.5 rounded-lg border text-sm ${inputCls}`}
                      >
                        <option value="optical">Ochelari (Opticenter)</option>
                        <option value="medical">Consultații (Optinoe)</option>
                        <option value="both">Ambele firme</option>
                      </select>
                    </div>
                    <div className="lg:col-span-1">
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
                        U.M.
                      </label>
                      <select
                        value={prodUnit}
                        onChange={(e) => setProdUnit(e.target.value)}
                        className={`w-full px-2 py-1.5 rounded-lg border text-sm ${inputCls}`}
                      >
                        {STANDARD_UNITS.map((u) => (
                          <option key={u} value={u}>
                            {u}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="lg:col-span-2">
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
                        Preț implicit (RON)
                      </label>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={prodPrice}
                        onChange={(e) => setProdPrice(e.target.value)}
                        placeholder="0.00"
                        className={`w-full px-2.5 py-1.5 rounded-lg border text-sm font-mono ${inputCls}`}
                      />
                    </div>
                    <div className="lg:col-span-1">
                      <label className="block text-[11px] font-semibold mb-1 opacity-80">
                        TVA %
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step="0.5"
                        value={prodVatRate}
                        onChange={(e) => setProdVatRate(e.target.value)}
                        className={`w-full px-2 py-1.5 rounded-lg border text-sm font-mono ${inputCls}`}
                      />
                    </div>
                    <div className="lg:col-span-2 flex items-end">
                      <button
                        type="submit"
                        className="w-full px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-sm font-bold flex items-center justify-center gap-1.5 shadow-sm"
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
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold ${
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

                  <div className="relative w-full sm:w-64">
                    <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 opacity-50" />
                    <input
                      type="text"
                      value={catalogSearch}
                      onChange={(e) => setCatalogSearch(e.target.value)}
                      placeholder="Caută în catalog..."
                      className={`w-full pl-9 pr-3 py-1.5 rounded-lg border text-xs ${inputCls}`}
                    />
                  </div>
                </div>

                {/* Catalog List */}
                <div className={`rounded-xl border overflow-hidden ${subSurfaceCls}`}>
                  {filteredCatalog.length === 0 ? (
                    <div className="p-8 text-center text-sm opacity-65">
                      Nu există produse memorate încă. Puteți adăuga produse aici sau direct în timp
                      ce emiteți o factură.
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead>
                          <tr
                            className={`border-b text-left ${
                              darkMode
                                ? "bg-slate-800 border-slate-700 text-slate-300"
                                : "bg-slate-100 border-slate-200 text-slate-600"
                            }`}
                          >
                            <th className="py-2.5 px-3">Denumire</th>
                            <th className="py-2.5 px-3">Modul</th>
                            <th className="py-2.5 px-3">U.M.</th>
                            <th className="py-2.5 px-3 text-right">Preț implicit</th>
                            <th className="py-2.5 px-3 text-center">Cotă TVA</th>
                            <th className="py-2.5 px-3 text-right">Acțiuni</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200 dark:divide-slate-700/70">
                          {filteredCatalog.map((prod) => (
                            <tr
                              key={prod.id}
                              className={darkMode ? "hover:bg-slate-800/40" : "hover:bg-white"}
                            >
                              <td className="py-2.5 px-3 font-semibold">{prod.name}</td>
                              <td className="py-2.5 px-3">
                                <span
                                  className={`px-2 py-0.5 rounded text-[11px] font-semibold ${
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
                              <td className="py-2.5 px-3 text-right font-mono font-semibold">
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
                                      className="px-2 py-1 rounded bg-rose-600 text-white text-[11px] font-bold"
                                    >
                                      Șterge
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteProdId(null)}
                                      className="px-2 py-1 rounded bg-slate-200 dark:bg-slate-700 text-[11px]"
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
                                      className="px-2 py-1 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-[11px] font-semibold flex items-center gap-1"
                                    >
                                      <Plus className="w-3 h-3" /> Pe factură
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
        </motion.div>
      </div>
    </AnimatePresence>
  );
};
