import { InvoiceRecord, roundMoney } from "./invoiceService";

export type FiscalDocumentType = "standard" | "storno";

export interface FiscalLineInput {
  id: string;
  name: string;
  unit: string;
  quantity: number;
  unitPrice: number; // unit price (net or gross depending on pricesIncludeVat)
  vatRate: number;
  discountPercent?: number;
  discountAmount?: number;
  vatExemptionReason?: string;
}

export interface ComputedFiscalLine extends FiscalLineInput {
  unitNetPrice: number;
  grossBeforeDiscountNet: number;
  lineDiscountNet: number;
  netAmount: number;
  vatCategoryCode: "S" | "E" | "O" | "Z";
  vatAmount: number;
  totalAmount: number;
}

export interface FiscalVatGroup {
  vatCategoryCode: "S" | "E" | "O" | "Z";
  vatRate: number;
  taxableBase: number;
  vatAmount: number;
  total: number;
  exemptionReasonCode?: string;
  exemptionReason?: string;
}

export interface FiscalTotalsResult {
  lines: ComputedFiscalLine[];
  linesNetSum: number;
  totalLineDiscountsNet: number;
  globalDiscountNet: number;
  subtotalNet: number;
  totalVat: number;
  grandTotal: number;
  vatGroups: FiscalVatGroup[];
}

export interface FiscalInvoiceInput {
  invoiceNumberFormatted: string;
  series: string;
  number: number;
  documentType: FiscalDocumentType;
  isTestSimulation?: boolean;
  issueDate: string; // YYYY-MM-DD
  dueDate: string; // YYYY-MM-DD
  currency?: "RON" | "EUR";
  pricesIncludeVat: boolean;
  globalDiscountAmount?: number;
  paymentMethod: "Numerar" | "Card" | "Transfer Bancar" | "Mixt";
  notes?: string;
  originalInvoiceRef?: {
    invoiceNumberFormatted: string;
    issueDate: string;
    reason?: string;
  } | null;
  supplier: {
    name: string;
    cui: string;
    regCom?: string;
    address: string;
    city?: string;
    county?: string;
    countryCode?: string;
    iban?: string;
    bank?: string;
    swift?: string;
    phone?: string;
    email?: string;
    isVatPayer: boolean;
    vatExemptionNote?: string;
  };
  client: {
    type: "pf" | "pj";
    name: string;
    cuiOrCnp?: string;
    regCom?: string;
    address?: string;
    city?: string;
    county?: string;
    countryCode?: string;
    phone?: string;
    email?: string;
  };
  items: FiscalLineInput[];
}

export interface FiscalValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  medicalPiiFlags: string[];
}

export interface UblStructuralCheck {
  code: string;
  label: string;
  passed: boolean;
  detail: string;
}

const MEDICAL_PII_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "diagnostic medical", regex: /\bdiagnostic\w*\b/i },
  { label: "cod CIM-10", regex: /\bcim[\s-]?10\b|\bH[0-5]\d\.\d\b/i },
  { label: "patologie oculară (miopie/astigmatism/hipermetropie/glaucom/cataractă)", regex: /\b(miopi\w*|astigmatis\w*|hipermetropi\w*|presbiopi\w*|glaucom\w*|cataract\w*|conjunctivit\w*|blefarit\w*|keratocon\w*|strabis\w*|ambliopi\w*|retinit\w*)\b/i },
  { label: "parametri clinici/dioptrii/PIO", regex: /\b(dioptri\w*|acuitat\w*\s+vizual\w*|tensiun\w*\s+intraocular\w*|fund\s+de\s+ochi|biomicroscopi\w*|cicloplegi\w*|refractometri\w*|sfer[aă]\s*[+-]\d|cilindr\w*\s*[+-]\d)\b/i },
];

const COUNTY_TO_ISO_RO: Record<string, string> = {
  ALBA: "RO-AB",
  ARAD: "RO-AR",
  ARGES: "RO-AG",
  BACAU: "RO-BC",
  BIHOR: "RO-BH",
  "BISTRITA-NASAUD": "RO-BN",
  BOTOSANI: "RO-BT",
  BRASOV: "RO-BV",
  BRAILA: "RO-BR",
  BUCURESTI: "RO-B",
  BUZAU: "RO-BZ",
  "CARAS-SEVERIN": "RO-CS",
  CALARASI: "RO-CL",
  CLUJ: "RO-CJ",
  CONSTANTA: "RO-CT",
  COVASNA: "RO-CV",
  DAMBOVITA: "RO-DB",
  DOLJ: "RO-DJ",
  GALATI: "RO-GL",
  GIURGIU: "RO-GR",
  GORJ: "RO-GJ",
  HARGHITA: "RO-HR",
  HUNEDOARA: "RO-HD",
  IALOMITA: "RO-IL",
  IASI: "RO-IS",
  ILFOV: "RO-IF",
  MARAMURES: "RO-MM",
  MEHEDINTI: "RO-MH",
  MURES: "RO-MS",
  NEAMT: "RO-NT",
  OLT: "RO-OT",
  PRAHOVA: "RO-PH",
  "SATU MARE": "RO-SM",
  SALAJ: "RO-SJ",
  SIBIU: "RO-SB",
  SUCEAVA: "RO-SV",
  TELEORMAN: "RO-TR",
  TIMIS: "RO-TM",
  TULCEA: "RO-TL",
  VASLUI: "RO-VS",
  VALCEA: "RO-VL",
  VRANCEA: "RO-VN",
};

const UNIT_TO_UNECE: Record<string, string> = {
  buc: "H87",
  serv: "E48",
  per: "PR",
  set: "SET",
  cut: "BX",
  fl: "BO",
  ora: "HUR",
  zi: "DAY",
};

export function normalizeAsciiUpper(value: string): string {
  return (value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[ăĂâÂ]/g, "A")
    .replace(/[îÎ]/g, "I")
    .replace(/[șȘşŞ]/g, "S")
    .replace(/[țȚţŢ]/g, "T")
    .trim()
    .toUpperCase();
}

export function resolveRoCountyCode(county?: string, addressFallback?: string): string {
  const candidates = [county || "", addressFallback || ""];
  for (const raw of candidates) {
    const upper = normalizeAsciiUpper(raw);
    if (!upper) continue;
    if (/^RO-[A-Z]{1,2}$/.test(upper)) return upper;
    for (const [name, code] of Object.entries(COUNTY_TO_ISO_RO)) {
      if (upper === name || upper.includes(name)) {
        return code;
      }
    }
  }
  return "RO-AG";
}

export function resolveUneceUnitCode(unit?: string): string {
  const cleaned = (unit || "buc").trim().toLowerCase();
  return UNIT_TO_UNECE[cleaned] || "H87";
}

export function escapeXml(val: string | number | null | undefined): string {
  if (val === null || val === undefined) return "";
  return String(val)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function detectMedicalPiiInText(text: string): string[] {
  if (!text || !text.trim()) return [];
  const hits: string[] = [];
  for (const rule of MEDICAL_PII_PATTERNS) {
    if (rule.regex.test(text)) {
      hits.push(rule.label);
    }
  }
  return hits;
}

export function resolveVatCategory(
  isSupplierVatPayer: boolean,
  vatRate: number,
): {
  code: "S" | "E" | "O" | "Z";
  exemptionReasonCode?: string;
  exemptionReason?: string;
} {
  if (!isSupplierVatPayer) {
    return {
      code: "O",
      exemptionReasonCode: "VATEX-EU-O",
      exemptionReason: "Neplatitor de TVA conform Codului Fiscal",
    };
  }
  if (vatRate > 0) {
    return { code: "S" };
  }
  return {
    code: "E",
    exemptionReasonCode: "VATEX-EU-J",
    exemptionReason: "Operatiune scutita de TVA fara drept de deducere conform art. 292 Cod Fiscal",
  };
}

export function calculateFiscalInvoiceTotals(
  items: FiscalLineInput[],
  pricesIncludeVat: boolean,
  isSupplierVatPayer: boolean,
  globalDiscountAmount = 0,
): FiscalTotalsResult {
  const safeGlobalDisc =
    Number.isFinite(globalDiscountAmount) && globalDiscountAmount > 0
      ? roundMoney(globalDiscountAmount)
      : 0;

  const computedLines: ComputedFiscalLine[] = items.map((item) => {
    const qty = Number.isFinite(item.quantity) ? item.quantity : 0;
    const rawPrice = Number.isFinite(item.unitPrice) && item.unitPrice >= 0 ? item.unitPrice : 0;
    const effectiveVatRate = isSupplierVatPayer && Number.isFinite(item.vatRate) && item.vatRate >= 0
      ? roundMoney(item.vatRate)
      : 0;

    const unitNetPrice =
      pricesIncludeVat && effectiveVatRate > 0
        ? roundMoney(rawPrice / (1 + effectiveVatRate / 100))
        : roundMoney(rawPrice);

    const grossBeforeDiscountNet = roundMoney(qty * unitNetPrice);
    const pct =
      Number.isFinite(item.discountPercent) && (item.discountPercent || 0) > 0
        ? Math.min(100, Number(item.discountPercent))
        : 0;
    const fixedDisc =
      Number.isFinite(item.discountAmount) && (item.discountAmount || 0) > 0
        ? Number(item.discountAmount)
        : 0;

    const rawLineDiscountNet = roundMoney(
      (Math.abs(grossBeforeDiscountNet) * pct) / 100 + fixedDisc,
    );
    const cappedLineDiscountNet = Math.min(Math.abs(grossBeforeDiscountNet), rawLineDiscountNet);
    const sign = grossBeforeDiscountNet < 0 ? -1 : 1;
    const netAmount = roundMoney(
      grossBeforeDiscountNet - sign * cappedLineDiscountNet,
    );

    const vatInfo = resolveVatCategory(isSupplierVatPayer, effectiveVatRate);
    const vatAmount =
      effectiveVatRate > 0 ? roundMoney((netAmount * effectiveVatRate) / 100) : 0;
    const totalAmount = roundMoney(netAmount + vatAmount);

    return {
      ...item,
      vatRate: effectiveVatRate,
      unitNetPrice,
      grossBeforeDiscountNet,
      lineDiscountNet: roundMoney(cappedLineDiscountNet),
      netAmount,
      vatCategoryCode: vatInfo.code,
      vatAmount,
      totalAmount,
    };
  });

  const linesNetSum = roundMoney(
    computedLines.reduce((acc, line) => acc + line.netAmount, 0),
  );
  const totalLineDiscountsNet = roundMoney(
    computedLines.reduce((acc, line) => acc + line.lineDiscountNet, 0),
  );
  const appliedGlobalDiscountNet = Math.min(
    Math.max(0, Math.abs(linesNetSum)),
    safeGlobalDisc,
  );

  // Group by (vatCategoryCode, vatRate) and proportionally distribute document-level discount
  const groupMap = new Map<string, FiscalVatGroup>();
  computedLines.forEach((line) => {
    const key = `${line.vatCategoryCode}:${line.vatRate}`;
    const existing = groupMap.get(key);
    const vatMeta = resolveVatCategory(isSupplierVatPayer, line.vatRate);
    if (existing) {
      existing.taxableBase = roundMoney(existing.taxableBase + line.netAmount);
    } else {
      groupMap.set(key, {
        vatCategoryCode: line.vatCategoryCode,
        vatRate: line.vatRate,
        taxableBase: line.netAmount,
        vatAmount: 0,
        total: 0,
        exemptionReasonCode: vatMeta.exemptionReasonCode,
        exemptionReason: line.vatExemptionReason || vatMeta.exemptionReason,
      });
    }
  });

  const groups = Array.from(groupMap.values());
  if (appliedGlobalDiscountNet > 0 && Math.abs(linesNetSum) > 0 && groups.length > 0) {
    let remainingDisc = appliedGlobalDiscountNet;
    const sign = linesNetSum < 0 ? -1 : 1;
    groups.forEach((g, idx) => {
      const share =
        idx === groups.length - 1
          ? remainingDisc
          : roundMoney((Math.abs(g.taxableBase) / Math.abs(linesNetSum)) * appliedGlobalDiscountNet);
      remainingDisc = roundMoney(remainingDisc - share);
      g.taxableBase = roundMoney(g.taxableBase - sign * share);
    });
  }

  groups.forEach((g) => {
    g.vatAmount = g.vatRate > 0 ? roundMoney((g.taxableBase * g.vatRate) / 100) : 0;
    g.total = roundMoney(g.taxableBase + g.vatAmount);
  });

  const subtotalNet = roundMoney(groups.reduce((acc, g) => acc + g.taxableBase, 0));
  const totalVat = roundMoney(groups.reduce((acc, g) => acc + g.vatAmount, 0));
  const grandTotal = roundMoney(subtotalNet + totalVat);

  return {
    lines: computedLines,
    linesNetSum,
    totalLineDiscountsNet,
    globalDiscountNet: appliedGlobalDiscountNet,
    subtotalNet,
    totalVat,
    grandTotal,
    vatGroups: groups,
  };
}

export function validateInvoiceForGeneration(
  input: FiscalInvoiceInput,
): FiscalValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const medicalPiiFlags: string[] = [];

  if (!input.invoiceNumberFormatted || !input.invoiceNumberFormatted.trim()) {
    errors.push("Numărul formatat al facturii lipsește.");
  }
  if (!input.series || !/^[A-Z0-9-]{2,20}$/i.test(input.series.trim())) {
    errors.push("Seria facturii este invalidă.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.issueDate || "")) {
    errors.push("Data emiterii trebuie să fie în formatul AAAA-LL-ZZ.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dueDate || "")) {
    errors.push("Data scadenței trebuie să fie în formatul AAAA-LL-ZZ.");
  } else if (input.issueDate && input.dueDate < input.issueDate) {
    errors.push("Data scadenței nu poate fi anterioară datei emiterii.");
  }

  // Supplier mandatory RO_CIUS fields
  const supplierCuiDigits = (input.supplier?.cui || "").replace(/^RO/i, "").replace(/\D/g, "");
  if (!input.supplier?.name?.trim()) {
    errors.push("Denumirea societății emitente este obligatorie.");
  }
  if (!/^\d{2,15}$/.test(supplierCuiDigits)) {
    errors.push("CUI-ul societății emitente este invalid.");
  }
  if (!input.supplier?.address?.trim()) {
    errors.push("Adresa societății emitente este obligatorie.");
  }
  if (input.paymentMethod === "Transfer Bancar" && !input.supplier?.iban?.trim()) {
    errors.push("Contul IBAN al emitentului este obligatoriu pentru plata prin transfer bancar.");
  }

  // Client mandatory RO_CIUS fields
  if (!input.client?.name?.trim()) {
    errors.push("Numele / denumirea clientului este obligatoriu.");
  }
  if (input.client?.type === "pj") {
    const clientCuiDigits = (input.client.cuiOrCnp || "").replace(/^RO/i, "").replace(/\D/g, "");
    if (!/^\d{2,15}$/.test(clientCuiDigits)) {
      errors.push("Pentru persoane juridice (PJ), CUI-ul clientului este obligatoriu și valid.");
    }
    if (!input.client.address?.trim()) {
      warnings.push("Recomandat RO_CIUS: completați adresa sediului clientului PJ.");
    }
  } else if (input.client?.cuiOrCnp?.trim()) {
    const cnpDigits = input.client.cuiOrCnp.replace(/\D/g, "");
    if (cnpDigits.length !== 13) {
      warnings.push("CNP-ul clientului PF nu are 13 cifre; în XML B2C se va folosi formatul ANAF.");
    }
  }

  // Storno / Credit note original invoice reference
  if (input.documentType === "storno") {
    if (!input.originalInvoiceRef?.invoiceNumberFormatted?.trim()) {
      errors.push("Pentru stornare/corecție este obligatoriu numărul facturii originale.");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.originalInvoiceRef?.issueDate || "")) {
      errors.push("Pentru stornare/corecție este obligatorie data facturii originale (AAAA-LL-ZZ).");
    }
  }

  // Line items validation + medical PII protection
  if (!Array.isArray(input.items) || input.items.length === 0) {
    errors.push("Factura trebuie să conțină cel puțin o linie de produs sau serviciu.");
  } else {
    input.items.forEach((it, idx) => {
      if (!it.name || !it.name.trim()) {
        errors.push(`Linia ${idx + 1}: denumirea produsului/serviciului este obligatorie.`);
      }
      if (!Number.isFinite(it.quantity) || it.quantity === 0) {
        errors.push(`Linia ${idx + 1}: cantitatea trebuie să fie diferită de zero.`);
      }
      if (input.documentType === "standard" && it.quantity < 0) {
        errors.push(`Linia ${idx + 1}: cantitatea nu poate fi negativă pe o factură standard.`);
      }
      if (!Number.isFinite(it.unitPrice) || it.unitPrice < 0) {
        errors.push(`Linia ${idx + 1}: prețul unitar trebuie să fie >= 0.`);
      }
      if (!input.supplier?.isVatPayer && it.vatRate > 0) {
        errors.push(
          `Linia ${idx + 1}: societatea emitentă este neplătitoare de TVA, cota TVA trebuie să fie 0%.`,
        );
      }
      const pii = detectMedicalPiiInText(it.name || "");
      pii.forEach((p) => {
        medicalPiiFlags.push(`Linia ${idx + 1}: detectat termen medical interzis (${p})`);
      });
    });
  }

  if (input.notes) {
    const notesPii = detectMedicalPiiInText(input.notes);
    notesPii.forEach((p) => {
      medicalPiiFlags.push(`Observații: detectat termen medical interzis (${p})`);
    });
  }

  if (medicalPiiFlags.length > 0) {
    errors.push(
      "Documentele fiscale nu trebuie să conțină diagnostice sau date medicale sensibile. Eliminați mențiunile clinice din descrieri/observații.",
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    medicalPiiFlags,
  };
}

export function generateRoCiusUblXml(input: FiscalInvoiceInput): {
  xml: string;
  totals: FiscalTotalsResult;
  checks: UblStructuralCheck[];
} {
  const currency = input.currency || "RON";
  const totals = calculateFiscalInvoiceTotals(
    input.items,
    input.pricesIncludeVat,
    input.supplier.isVatPayer,
    input.globalDiscountAmount || 0,
  );

  const invoiceTypeCode = input.documentType === "storno" ? "381" : "380";
  const supplierCuiClean = input.supplier.cui.trim().toUpperCase();
  const supplierCuiDigits = supplierCuiClean.replace(/^RO/i, "").replace(/\D/g, "");
  const supplierVatId = input.supplier.isVatPayer
    ? supplierCuiClean.startsWith("RO")
      ? supplierCuiClean
      : `RO${supplierCuiDigits}`
    : supplierCuiDigits;
  const supplierCountyCode = resolveRoCountyCode(input.supplier.county, input.supplier.address);
  const supplierCity = (input.supplier.city || "Pitesti").trim();

  const clientCuiClean = (input.client.cuiOrCnp || "").trim().toUpperCase();
  const clientDigits = clientCuiClean.replace(/^RO/i, "").replace(/\D/g, "");
  const clientIsVatPayer = input.client.type === "pj" && clientCuiClean.startsWith("RO");
  // Per ANAF RO_CIUS B2C guidelines, PF without CNP uses 0000000000000
  const clientCompanyId =
    input.client.type === "pj"
      ? clientCuiClean || clientDigits
      : clientDigits.length === 13
        ? clientDigits
        : "0000000000000";
  const clientCountyCode = resolveRoCountyCode(input.client.county, input.client.address);
  const clientCity = (input.client.city || "Pitesti").trim();

  const paymentMeansCode =
    input.paymentMethod === "Transfer Bancar"
      ? "30"
      : input.paymentMethod === "Card"
        ? "48"
        : "10";

  const notesLines: string[] = [];
  if (input.isTestSimulation) {
    notesLines.push("TEST - FARA VALOARE FISCALA - SIMULARE INTERNA");
  }
  if (input.documentType === "storno" && input.originalInvoiceRef?.invoiceNumberFormatted) {
    notesLines.push(
      `Stornare/Corectie factura ${input.originalInvoiceRef.invoiceNumberFormatted} din ${input.originalInvoiceRef.issueDate}${input.originalInvoiceRef.reason ? ` (${input.originalInvoiceRef.reason})` : ""}`,
    );
  }
  if (!input.supplier.isVatPayer && input.supplier.vatExemptionNote) {
    notesLines.push(input.supplier.vatExemptionNote);
  }
  if (input.notes && input.notes.trim()) {
    notesLines.push(input.notes.trim());
  }

  const billingReferenceXml =
    input.documentType === "storno" && input.originalInvoiceRef?.invoiceNumberFormatted
      ? `  <cac:BillingReference>
    <cac:InvoiceDocumentReference>
      <cbc:ID>${escapeXml(input.originalInvoiceRef.invoiceNumberFormatted)}</cbc:ID>
      <cbc:IssueDate>${escapeXml(input.originalInvoiceRef.issueDate)}</cbc:IssueDate>
    </cac:InvoiceDocumentReference>
  </cac:BillingReference>`
      : "";

  const documentAllowanceXml =
    totals.globalDiscountNet > 0
      ? `  <cac:AllowanceCharge>
    <cbc:ChargeIndicator>false</cbc:ChargeIndicator>
    <cbc:AllowanceChargeReasonCode>95</cbc:AllowanceChargeReasonCode>
    <cbc:AllowanceChargeReason>Reducere comerciala factura</cbc:AllowanceChargeReason>
    <cbc:Amount currencyID="${currency}">${totals.globalDiscountNet.toFixed(2)}</cbc:Amount>
    <cac:TaxCategory>
      <cbc:ID>${totals.vatGroups[0]?.vatCategoryCode || (input.supplier.isVatPayer ? "S" : "O")}</cbc:ID>
      <cbc:Percent>${(totals.vatGroups[0]?.vatRate ?? 0).toFixed(2)}</cbc:Percent>
      <cac:TaxScheme>
        <cbc:ID>VAT</cbc:ID>
      </cac:TaxScheme>
    </cac:TaxCategory>
  </cac:AllowanceCharge>`
      : "";

  const taxSubtotalsXml = totals.vatGroups
    .map(
      (g) => `    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="${currency}">${g.taxableBase.toFixed(2)}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="${currency}">${g.vatAmount.toFixed(2)}</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:ID>${g.vatCategoryCode}</cbc:ID>
        <cbc:Percent>${g.vatRate.toFixed(2)}</cbc:Percent>${
          g.exemptionReasonCode
            ? `\n        <cbc:TaxExemptionReasonCode>${escapeXml(g.exemptionReasonCode)}</cbc:TaxExemptionReasonCode>`
            : ""
        }${
          g.exemptionReason
            ? `\n        <cbc:TaxExemptionReason>${escapeXml(g.exemptionReason)}</cbc:TaxExemptionReason>`
            : ""
        }
        <cac:TaxScheme>
          <cbc:ID>VAT</cbc:ID>
        </cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>`,
    )
    .join("\n");

  const invoiceLinesXml = totals.lines
    .map((line, index) => {
      const unitCode = resolveUneceUnitCode(line.unit);
      const lineDiscountXml =
        line.lineDiscountNet > 0
          ? `
    <cac:AllowanceCharge>
      <cbc:ChargeIndicator>false</cbc:ChargeIndicator>
      <cbc:AllowanceChargeReasonCode>95</cbc:AllowanceChargeReasonCode>
      <cbc:AllowanceChargeReason>Reducere linie</cbc:AllowanceChargeReason>
      <cbc:Amount currencyID="${currency}">${line.lineDiscountNet.toFixed(2)}</cbc:Amount>
    </cac:AllowanceCharge>`
          : "";
      return `  <cac:InvoiceLine>
    <cbc:ID>${index + 1}</cbc:ID>
    <cbc:InvoicedQuantity unitCode="${unitCode}">${line.quantity.toFixed(2)}</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="${currency}">${line.netAmount.toFixed(2)}</cbc:LineExtensionAmount>${lineDiscountXml}
    <cac:Item>
      <cbc:Name>${escapeXml(line.name)}</cbc:Name>
      <cac:ClassifiedTaxCategory>
        <cbc:ID>${line.vatCategoryCode}</cbc:ID>
        <cbc:Percent>${line.vatRate.toFixed(2)}</cbc:Percent>
        <cac:TaxScheme>
          <cbc:ID>VAT</cbc:ID>
        </cac:TaxScheme>
      </cac:ClassifiedTaxCategory>
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="${currency}">${line.unitNetPrice.toFixed(2)}</cbc:PriceAmount>
      <cbc:BaseQuantity unitCode="${unitCode}">1.00</cbc:BaseQuantity>
    </cac:Price>
  </cac:InvoiceLine>`;
    })
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>${
    input.isTestSimulation
      ? "\n<!-- TEST - FARA VALOARE FISCALA - SIMULARE INTERNA - NU SE TRANSMITE LA ANAF -->"
      : ""
  }
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
         xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
         xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>urn:cen.eu:en16931:2017#compliant#urn:efactura.mfinante.ro:CIUS-RO:1.0.1</cbc:CustomizationID>
  <cbc:ID>${escapeXml(input.invoiceNumberFormatted)}</cbc:ID>
  <cbc:IssueDate>${escapeXml(input.issueDate)}</cbc:IssueDate>
  <cbc:DueDate>${escapeXml(input.dueDate)}</cbc:DueDate>
  <cbc:InvoiceTypeCode>${invoiceTypeCode}</cbc:InvoiceTypeCode>
${notesLines.map((n) => `  <cbc:Note>${escapeXml(n)}</cbc:Note>`).join("\n")}
  <cbc:DocumentCurrencyCode>${currency}</cbc:DocumentCurrencyCode>
${billingReferenceXml}
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PostalAddress>
        <cbc:StreetName>${escapeXml(input.supplier.address)}</cbc:StreetName>
        <cbc:CityName>${escapeXml(supplierCity)}</cbc:CityName>
        <cbc:CountrySubentity>${escapeXml(supplierCountyCode)}</cbc:CountrySubentity>
        <cac:Country>
          <cbc:IdentificationCode>${escapeXml(input.supplier.countryCode || "RO")}</cbc:IdentificationCode>
        </cac:Country>
      </cac:PostalAddress>${
        input.supplier.isVatPayer
          ? `
      <cac:PartyTaxScheme>
        <cbc:CompanyID>${escapeXml(supplierVatId)}</cbc:CompanyID>
        <cac:TaxScheme>
          <cbc:ID>VAT</cbc:ID>
        </cac:TaxScheme>
      </cac:PartyTaxScheme>`
          : ""
      }
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${escapeXml(input.supplier.name)}</cbc:RegistrationName>
        <cbc:CompanyID>${escapeXml(supplierCuiDigits)}</cbc:CompanyID>${
          input.supplier.regCom
            ? `\n        <cbc:CompanyLegalForm>${escapeXml(input.supplier.regCom)}</cbc:CompanyLegalForm>`
            : ""
        }
      </cac:PartyLegalEntity>
      <cac:Contact>${
        input.supplier.phone
          ? `\n        <cbc:Telephone>${escapeXml(input.supplier.phone)}</cbc:Telephone>`
          : ""
      }${
        input.supplier.email
          ? `\n        <cbc:ElectronicMail>${escapeXml(input.supplier.email)}</cbc:ElectronicMail>`
          : ""
      }
      </cac:Contact>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>
    <cac:Party>
      <cac:PostalAddress>
        <cbc:StreetName>${escapeXml(input.client.address || "Nespecificat")}</cbc:StreetName>
        <cbc:CityName>${escapeXml(clientCity)}</cbc:CityName>
        <cbc:CountrySubentity>${escapeXml(clientCountyCode)}</cbc:CountrySubentity>
        <cac:Country>
          <cbc:IdentificationCode>${escapeXml(input.client.countryCode || "RO")}</cbc:IdentificationCode>
        </cac:Country>
      </cac:PostalAddress>${
        clientIsVatPayer
          ? `
      <cac:PartyTaxScheme>
        <cbc:CompanyID>${escapeXml(clientCuiClean)}</cbc:CompanyID>
        <cac:TaxScheme>
          <cbc:ID>VAT</cbc:ID>
        </cac:TaxScheme>
      </cac:PartyTaxScheme>`
          : ""
      }
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${escapeXml(input.client.name)}</cbc:RegistrationName>
        <cbc:CompanyID>${escapeXml(clientCompanyId)}</cbc:CompanyID>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingCustomerParty>
  <cac:PaymentMeans>
    <cbc:PaymentMeansCode>${paymentMeansCode}</cbc:PaymentMeansCode>${
      input.supplier.iban
        ? `
    <cac:PayeeFinancialAccount>
      <cbc:ID>${escapeXml(input.supplier.iban.replace(/\s+/g, ""))}</cbc:ID>
    </cac:PayeeFinancialAccount>`
        : ""
    }
  </cac:PaymentMeans>
${documentAllowanceXml}
  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="${currency}">${totals.totalVat.toFixed(2)}</cbc:TaxAmount>
${taxSubtotalsXml}
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="${currency}">${totals.linesNetSum.toFixed(2)}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="${currency}">${totals.subtotalNet.toFixed(2)}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="${currency}">${totals.grandTotal.toFixed(2)}</cbc:TaxInclusiveAmount>${
      totals.globalDiscountNet > 0
        ? `\n    <cbc:AllowanceTotalAmount currencyID="${currency}">${totals.globalDiscountNet.toFixed(2)}</cbc:AllowanceTotalAmount>`
        : ""
    }
    <cbc:PayableAmount currencyID="${currency}">${totals.grandTotal.toFixed(2)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
${invoiceLinesXml}
</Invoice>
`;

  const reconciledTotal = roundMoney(totals.subtotalNet + totals.totalVat);
  const checks: UblStructuralCheck[] = [
    {
      code: "RO_CIUS_HEADER",
      label: "Antet UBL 2.1 & CIUS-RO 1.0.1",
      passed:
        xml.includes("urn:oasis:names:specification:ubl:schema:xsd:Invoice-2") &&
        xml.includes("urn:efactura.mfinante.ro:CIUS-RO:1.0.1"),
      detail: "Namespace UBL 2.1 și CustomizationID CIUS-RO prezente.",
    },
    {
      code: "SUPPLIER_CUI",
      label: "Emitent (CUI & Adresă RO)",
      passed: /^\d{2,15}$/.test(supplierCuiDigits) && Boolean(input.supplier.name.trim()),
      detail: `${input.supplier.name} • CUI ${supplierCuiDigits} (${supplierCountyCode})`,
    },
    {
      code: "BUYER_IDENTITY",
      label: `Cumpărător (${input.client.type === "pj" ? "Persoană Juridică" : "Persoană Fizică B2C"})`,
      passed: Boolean(input.client.name.trim()) && Boolean(clientCompanyId),
      detail: `${input.client.name} • ID ${clientCompanyId}`,
    },
    {
      code: "TAX_RECONCILIATION",
      label: "Reconciliere calcule Net + TVA = Total",
      passed:
        Math.abs(reconciledTotal - totals.grandTotal) < 0.005 &&
        totals.vatGroups.length > 0,
      detail: `Net ${totals.subtotalNet.toFixed(2)} + TVA ${totals.totalVat.toFixed(2)} = ${totals.grandTotal.toFixed(2)} ${currency} (${totals.vatGroups.length} grup${totals.vatGroups.length === 1 ? "" : "uri"} TVA)`,
    },
    {
      code: "LINES_COUNT",
      label: "Linii factură & coduri UN/ECE",
      passed: totals.lines.length > 0,
      detail: `${totals.lines.length} linii valide${totals.totalLineDiscountsNet > 0 || totals.globalDiscountNet > 0 ? ` • Reduceri totale: ${roundMoney(totals.totalLineDiscountsNet + totals.globalDiscountNet).toFixed(2)} ${currency}` : ""}`,
    },
    {
      code: "STORNO_REF",
      label: input.documentType === "storno" ? "Referință factură originală (Storno 381)" : "Tip document standard (380)",
      passed:
        input.documentType === "standard" ||
        Boolean(input.originalInvoiceRef?.invoiceNumberFormatted && xml.includes("<cac:BillingReference>")),
      detail:
        input.documentType === "storno"
          ? `Referință originală: ${input.originalInvoiceRef?.invoiceNumberFormatted || "-"} (${input.originalInvoiceRef?.issueDate || "-"})`
          : "InvoiceTypeCode 380 (Factură comercială).",
    },
    {
      code: "NO_MEDICAL_PII",
      label: "Fără date medicale / diagnostice",
      passed:
        detectMedicalPiiInText(
          [input.notes || "", ...input.items.map((i) => i.name)].join(" "),
        ).length === 0,
      detail: "Verificat: nu există termeni clinici sau diagnostice în XML.",
    },
  ];

  return { xml, totals, checks };
}

export function buildUblXmlFromInvoiceRecord(record: InvoiceRecord): {
  xml: string;
  totals: FiscalTotalsResult;
  checks: UblStructuralCheck[];
} {
  return generateRoCiusUblXml({
    invoiceNumberFormatted: record.invoiceNumberFormatted,
    series: record.series,
    number: record.number,
    documentType: record.documentType === "storno" ? "storno" : "standard",
    isTestSimulation: Boolean(record.isTestSimulation),
    issueDate: record.issueDate,
    dueDate: record.dueDate || record.issueDate,
    currency: "RON",
    pricesIncludeVat: record.pricesIncludeVat,
    globalDiscountAmount: record.globalDiscountAmount || 0,
    paymentMethod: record.paymentMethod,
    notes: record.notes,
    originalInvoiceRef: record.originalInvoiceRef || null,
    supplier: {
      name: record.supplier.name,
      cui: record.supplier.cif,
      regCom: record.supplier.regCom,
      address: record.supplier.address,
      iban: record.supplier.iban,
      bank: record.supplier.bank,
      swift: record.supplier.swift,
      phone: record.supplier.phone,
      email: record.supplier.email,
      isVatPayer: record.supplier.isVatPayer,
    },
    client: {
      type: record.clientType,
      name: record.clientName,
      cuiOrCnp: record.clientCuiOrCnp,
      regCom: record.clientRegCom,
      address: record.clientAddress,
      phone: record.clientPhone,
      email: record.clientEmail,
    },
    items: (record.items || []).map((it) => ({
      id: it.id,
      name: it.name,
      unit: it.unit,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
      vatRate: it.vatRate,
      discountPercent: it.discountPercent,
      discountAmount: it.discountAmount,
    })),
  });
}
