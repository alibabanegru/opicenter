import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";
import { cleanStr, getImageFormatForPdf } from "../lib/stringUtils";

export type InvoiceModuleType = "optical" | "medical";
export type InvoiceProductScope = "optical" | "medical" | "both";
export type InvoiceStatus = "emisa" | "incasata" | "anulata";
export type InvoicePaymentMethod = "Numerar" | "Card" | "Transfer Bancar" | "Mixt";

export interface SupplierCompanyInfo {
  moduleType: InvoiceModuleType;
  label: string;
  shortLabel: string;
  name: string;
  regCom: string;
  cif: string;
  address: string;
  iban: string;
  bank: string;
  swift?: string;
  phone: string;
  email?: string;
  defaultSeries: string;
  defaultVatRate: number;
  isVatPayer: boolean;
}

export const INVOICE_SUPPLIERS: Record<InvoiceModuleType, SupplierCompanyInfo> = {
  optical: {
    moduleType: "optical",
    label: "Facturare Ochelari — OPTICENTER STYLE S.R.L.",
    shortLabel: "Ochelari (Opticenter Style)",
    name: "OPTICENTER STYLE S.R.L.",
    regCom: "J03/354/2023",
    cif: "RO47605610",
    address:
      "BLD. ION C. BRĂTIANU, NR.54, CARTIER CENTRAL, BL.PR, SC.A, ET.4, AP.22, MUN. PITEŞTI, ARGEŞ",
    iban: "RO95BRDE030SV36635830300",
    bank: "BRD CEAIR",
    phone: "0723814024",
    email: "negreanuovidiu@gmail.com",
    defaultSeries: "OPT",
    defaultVatRate: 19,
    isVatPayer: true,
  },
  medical: {
    moduleType: "medical",
    label: "Facturare Consultații — OPTINOE OFTALMO NEGREANU S.R.L.",
    shortLabel: "Consultații (Optinoe Oftalmo)",
    name: "OPTINOE OFTALMO NEGREANU S.R.L.",
    regCom: "J03/1880/2018",
    cif: "39902033",
    address:
      "CAL. BUCUREŞTI, CARTIER CALEA BUCUREŞTI, CABINET 1, BL.30, SC.A, ET.1, AP.5, MUN. PITEŞTI, ARGEŞ",
    iban: "RO69BRDE030SV93658770300",
    bank: "BANCA ROMANA PENTRU DEZVOLTARE",
    swift: "BRDEROBU",
    phone: "0722633203",
    defaultSeries: "OFT",
    defaultVatRate: 0,
    isVatPayer: false,
  },
};

export const STANDARD_VAT_RATES = [0, 9, 11, 19, 21];
export const STANDARD_UNITS = ["buc", "serv", "per", "set", "cut", "fl"];

export interface InvoiceLineItem {
  id: string;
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
}

export interface InvoiceVatBreakdown {
  rate: number;
  baseNet: number;
  vatAmount: number;
  total: number;
}

export interface InvoiceRecord {
  id?: string;
  moduleType: InvoiceModuleType;
  documentType?: "standard" | "storno";
  isTestSimulation?: boolean;
  series: string;
  number: number;
  invoiceNumberFormatted: string;
  issueDate: string; // YYYY-MM-DD
  dueDate: string; // YYYY-MM-DD
  supplier: SupplierCompanyInfo;
  clientType: "pf" | "pj";
  clientName: string;
  clientCuiOrCnp: string;
  clientRegCom: string;
  clientAddress: string;
  clientPhone: string;
  clientEmail: string;
  items: InvoiceLineItem[];
  pricesIncludeVat: boolean;
  globalDiscountAmount?: number;
  subtotalNet: number;
  totalVat: number;
  grandTotal: number;
  vatBreakdown: InvoiceVatBreakdown[];
  paymentMethod: InvoicePaymentMethod;
  status: InvoiceStatus;
  notes: string;
  originalInvoiceRef?: {
    invoiceId?: string;
    invoiceNumberFormatted: string;
    issueDate: string;
    reason?: string;
  } | null;
  linkedOrderNumber?: string;
  linkedPatientId?: string;
  spvStatus?:
    | "not_sent"
    | "queued"
    | "uploaded"
    | "processing"
    | "sent"
    | "accepted"
    | "ok"
    | "nok"
    | "rejected"
    | "error";
  anafStatus?:
    | "not_sent"
    | "queued"
    | "uploaded"
    | "processing"
    | "sent"
    | "accepted"
    | "ok"
    | "nok"
    | "rejected"
    | "error";
  spvUploadIndex?: string | null;
  spvDownloadId?: string | null;
  spvSentAt?: string | null;
  spvLastCheckedAt?: string | null;
  spvXml?: string | null;
  spvErrorMessage?: string | null;
  anafArchiveAvailable?: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface InvoiceProductTemplate {
  id?: string;
  moduleType: InvoiceProductScope;
  name: string;
  unit: string;
  defaultPrice: number;
  vatRate: number;
  priceIncludesVat: boolean;
  category?: string;
  usageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface InvoicePrefillContext {
  moduleType: InvoiceModuleType;
  clientName?: string;
  clientPhone?: string;
  clientCuiOrCnp?: string;
  clientAddress?: string;
  clientEmail?: string;
  linkedOrderNumber?: string;
  linkedPatientId?: string;
  notes?: string;
  items?: Array<{
    name: string;
    unit?: string;
    quantity?: number;
    unitPrice: number;
    vatRate?: number;
  }>;
}

export const roundMoney = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 100) / 100;
};

export const formatMoney = (value: number): string => {
  return roundMoney(value).toFixed(2);
};

export const computeLineAmounts = (
  quantity: number,
  unitPrice: number,
  vatRate: number,
  pricesIncludeVat: boolean,
): { netAmount: number; vatAmount: number; totalAmount: number; unitNetPrice: number } => {
  const safeQty = Number.isFinite(quantity) && quantity > 0 ? quantity : 0;
  const safePrice = Number.isFinite(unitPrice) && unitPrice >= 0 ? unitPrice : 0;
  const safeVat = Number.isFinite(vatRate) && vatRate >= 0 ? vatRate : 0;

  if (pricesIncludeVat) {
    const totalAmount = roundMoney(safeQty * safePrice);
    const divisor = 1 + safeVat / 100;
    const netAmount = safeVat > 0 ? roundMoney(totalAmount / divisor) : totalAmount;
    const vatAmount = roundMoney(totalAmount - netAmount);
    const unitNetPrice = safeVat > 0 ? roundMoney(safePrice / divisor) : safePrice;
    return { netAmount, vatAmount, totalAmount, unitNetPrice };
  }

  const netAmount = roundMoney(safeQty * safePrice);
  const vatAmount = safeVat > 0 ? roundMoney((netAmount * safeVat) / 100) : 0;
  const totalAmount = roundMoney(netAmount + vatAmount);
  return { netAmount, vatAmount, totalAmount, unitNetPrice: safePrice };
};

export const calculateInvoiceTotals = (
  items: InvoiceLineItem[],
  pricesIncludeVat: boolean,
): {
  computedItems: InvoiceLineItem[];
  subtotalNet: number;
  totalVat: number;
  grandTotal: number;
  vatBreakdown: InvoiceVatBreakdown[];
} => {
  const vatMap = new Map<number, { baseNet: number; vatAmount: number; total: number }>();

  const computedItems = items.map((item) => {
    const { netAmount, vatAmount, totalAmount } = computeLineAmounts(
      item.quantity,
      item.unitPrice,
      item.vatRate,
      pricesIncludeVat,
    );

    const rateKey = roundMoney(Number(item.vatRate) || 0);
    const existing = vatMap.get(rateKey) || { baseNet: 0, vatAmount: 0, total: 0 };
    vatMap.set(rateKey, {
      baseNet: roundMoney(existing.baseNet + netAmount),
      vatAmount: roundMoney(existing.vatAmount + vatAmount),
      total: roundMoney(existing.total + totalAmount),
    });

    return {
      ...item,
      netAmount,
      vatAmount,
      totalAmount,
    };
  });

  const subtotalNet = roundMoney(computedItems.reduce((acc, it) => acc + it.netAmount, 0));
  const totalVat = roundMoney(computedItems.reduce((acc, it) => acc + it.vatAmount, 0));
  const grandTotal = roundMoney(computedItems.reduce((acc, it) => acc + it.totalAmount, 0));

  const vatBreakdown: InvoiceVatBreakdown[] = Array.from(vatMap.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([rate, vals]) => ({
      rate,
      baseNet: vals.baseNet,
      vatAmount: vals.vatAmount,
      total: vals.total,
    }));

  return {
    computedItems,
    subtotalNet,
    totalVat,
    grandTotal,
    vatBreakdown,
  };
};

export const formatInvoiceNumber = (series: string, num: number): string => {
  const cleanSeries = (series || "FAC").trim().toUpperCase();
  const padded = String(Math.max(1, Math.floor(num))).padStart(4, "0");
  return `${cleanSeries}-${padded}`;
};

export const buildPrefillFromGlassesOrder = (
  order: any,
  patient?: any,
): InvoicePrefillContext => {
  const defaultVat = INVOICE_SUPPLIERS.optical.defaultVatRate;
  const items: NonNullable<InvoicePrefillContext["items"]> = [];

  const framePrice = Number(order?.framePrice) || 0;
  const lensRightPrice = Number(order?.lensRightPrice) || 0;
  const lensLeftPrice = Number(order?.lensLeftPrice) || 0;
  const laborPrice = Number(order?.laborPrice) || 0;
  const nearFramePrice = Number(order?.nearFramePrice) || 0;
  const nearLensRightPrice = Number(order?.nearLensRightPrice) || 0;
  const nearLensLeftPrice = Number(order?.nearLensLeftPrice) || 0;
  const nearLaborPrice = Number(order?.nearLaborPrice) || 0;

  if (framePrice > 0) {
    const frameDesc = [order?.frameBrand, order?.frameCode].filter(Boolean).join(" ").trim();
    items.push({
      name: frameDesc ? `Ramă ochelari ${frameDesc}` : "Ramă ochelari",
      unit: "buc",
      quantity: 1,
      unitPrice: framePrice,
      vatRate: defaultVat,
    });
  }

  if (lensRightPrice > 0 && lensLeftPrice > 0 && order?.lensRightName === order?.lensLeftName && lensRightPrice === lensLeftPrice) {
    items.push({
      name: order?.lensRightName ? `Lentile ochelari ${order.lensRightName}` : "Lentile ochelari",
      unit: "buc",
      quantity: 2,
      unitPrice: lensRightPrice,
      vatRate: defaultVat,
    });
  } else {
    if (lensRightPrice > 0) {
      items.push({
        name: order?.lensRightName ? `Lentilă OD ${order.lensRightName}` : "Lentilă ochelari OD",
        unit: "buc",
        quantity: 1,
        unitPrice: lensRightPrice,
        vatRate: defaultVat,
      });
    }
    if (lensLeftPrice > 0) {
      items.push({
        name: order?.lensLeftName ? `Lentilă OS ${order.lensLeftName}` : "Lentilă ochelari OS",
        unit: "buc",
        quantity: 1,
        unitPrice: lensLeftPrice,
        vatRate: defaultVat,
      });
    }
  }

  if (laborPrice > 0) {
    items.push({
      name: "Manoperă montaj ochelari",
      unit: "serv",
      quantity: 1,
      unitPrice: laborPrice,
      vatRate: defaultVat,
    });
  }

  if (nearFramePrice > 0) {
    const nearFrameDesc = [order?.nearFrameBrand, order?.nearFrameCode].filter(Boolean).join(" ").trim();
    items.push({
      name: nearFrameDesc ? `Ramă ochelari aproape ${nearFrameDesc}` : "Ramă ochelari aproape",
      unit: "buc",
      quantity: 1,
      unitPrice: nearFramePrice,
      vatRate: defaultVat,
    });
  }
  if (nearLensRightPrice > 0) {
    items.push({
      name: order?.nearLensRightName ? `Lentilă aproape OD ${order.nearLensRightName}` : "Lentilă aproape OD",
      unit: "buc",
      quantity: 1,
      unitPrice: nearLensRightPrice,
      vatRate: defaultVat,
    });
  }
  if (nearLensLeftPrice > 0) {
    items.push({
      name: order?.nearLensLeftName ? `Lentilă aproape OS ${order.nearLensLeftName}` : "Lentilă aproape OS",
      unit: "buc",
      quantity: 1,
      unitPrice: nearLensLeftPrice,
      vatRate: defaultVat,
    });
  }
  if (nearLaborPrice > 0) {
    items.push({
      name: "Manoperă montaj ochelari aproape",
      unit: "serv",
      quantity: 1,
      unitPrice: nearLaborPrice,
      vatRate: defaultVat,
    });
  }

  const totalOrder = Number(order?.total) || 0;
  if (items.length === 0 && totalOrder > 0) {
    items.push({
      name: order?.orderNumber
        ? `Comandă ochelari nr. ${order.orderNumber}`
        : "Ochelari de vedere",
      unit: "buc",
      quantity: 1,
      unitPrice: totalOrder,
      vatRate: defaultVat,
    });
  }

  return {
    moduleType: "optical",
    clientName: patient?.patientName || order?.patientName || "",
    clientPhone: patient?.patientPhone || order?.patientPhone || "",
    clientCuiOrCnp: patient?.patientCnp || "",
    clientAddress: patient?.patientAddress || "",
    clientEmail: patient?.patientEmail || "",
    linkedOrderNumber: order?.orderNumber || "",
    linkedPatientId: patient?.id || order?.patientId || "",
    notes: order?.orderNumber ? `Conform comenzii de ochelari nr. ${order.orderNumber}` : "",
    items,
  };
};

export const buildPrefillFromConsultation = (
  record: any,
  doctorName?: string,
): InvoicePrefillContext => {
  const defaultVat = INVOICE_SUPPLIERS.medical.defaultVatRate;
  return {
    moduleType: "medical",
    clientName: record?.patientName || "",
    clientPhone: record?.patientPhone || "",
    clientCuiOrCnp: record?.patientCnp || "",
    clientAddress: record?.patientAddress || "",
    clientEmail: record?.patientEmail || "",
    linkedPatientId: record?.id || "",
    notes: doctorName ? `Medic examinator: ${doctorName}` : "",
    items: [
      {
        name: "Consultație oftalmologică",
        unit: "serv",
        quantity: 1,
        unitPrice: 0,
        vatRate: defaultVat,
      },
    ],
  };
};

export const generateInvoicePdf = (
  invoice: InvoiceRecord,
  triggerPdfPrint: (doc: jsPDF, filename?: string, shouldDownload?: boolean) => void,
  options?: { shouldDownload?: boolean; logoUrl?: string },
) => {
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 14;
  const contentWidth = pageWidth - margin * 2;

  const isOptical = invoice.moduleType === "optical";
  const accentColor: [number, number, number] = isOptical ? [16, 118, 110] : [30, 64, 175];
  const lightAccent: [number, number, number] = isOptical ? [240, 253, 250] : [239, 246, 255];

  // Top Header Band
  doc.setFillColor(...accentColor);
  doc.rect(0, 0, pageWidth, 26, "F");

  let headerTextLeft = margin;
  if (options?.logoUrl) {
    try {
      const fmt = getImageFormatForPdf(options.logoUrl);
      doc.setFillColor(255, 255, 255);
      doc.roundedRect(margin, 4, 18, 18, 2, 2, "F");
      doc.addImage(options.logoUrl, fmt, margin + 1, 5, 16, 16, undefined, "FAST");
      headerTextLeft = margin + 22;
    } catch {
      // Skip logo if invalid
    }
  }

  doc.setTextColor(255, 255, 255);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(17);
  doc.text(cleanStr("FACTURĂ"), headerTextLeft, 12.5);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.text(cleanStr(invoice.supplier.name), headerTextLeft, 19);

  // Invoice Number & Dates on right side of header
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.text(
    cleanStr(`Seria ${invoice.series}  Nr. ${String(invoice.number).padStart(4, "0")}`),
    pageWidth - margin,
    11,
    { align: "right" },
  );
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  const issueFormatted = invoice.issueDate
    ? invoice.issueDate.split("-").reverse().join(".")
    : "-";
  const dueFormatted = invoice.dueDate
    ? invoice.dueDate.split("-").reverse().join(".")
    : issueFormatted;
  doc.text(
    cleanStr(`Data emiterii: ${issueFormatted}  |  Scadență: ${dueFormatted}`),
    pageWidth - margin,
    17.5,
    { align: "right" },
  );
  doc.text(
    cleanStr(`Monedă: RON  |  Plată: ${invoice.paymentMethod || "Numerar"}`),
    pageWidth - margin,
    22.5,
    { align: "right" },
  );

  // Cancelled Watermark if status === anulata
  if (invoice.status === "anulata") {
    doc.setTextColor(220, 38, 38);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(42);
    doc.text("ANULATA", pageWidth / 2, pageHeight / 2, { align: "center", angle: 30 });
  }

  // Supplier & Client Cards
  const cardsY = 32;
  const colGap = 6;
  const colW = (contentWidth - colGap) / 2;

  const supplierLines: string[] = [
    invoice.supplier.name,
    `Reg. com.: ${invoice.supplier.regCom}`,
    `CIF: ${invoice.supplier.cif}`,
    `Adresa: ${invoice.supplier.address}`,
    `IBAN (RON): ${invoice.supplier.iban}`,
    `Banca: ${invoice.supplier.bank}`,
  ];
  if (invoice.supplier.swift) {
    supplierLines.push(`SWIFT: ${invoice.supplier.swift}`);
  }
  if (invoice.supplier.phone) {
    supplierLines.push(`Tel.: ${invoice.supplier.phone}`);
  }
  if (invoice.supplier.email) {
    supplierLines.push(`Email: ${invoice.supplier.email}`);
  }

  const clientLines: string[] = [
    invoice.clientName || "-",
    `Tip: ${invoice.clientType === "pj" ? "Persoana Juridica" : "Persoana Fizica"}`,
  ];
  if (invoice.clientCuiOrCnp) {
    clientLines.push(
      `${invoice.clientType === "pj" ? "CIF / CUI" : "CNP"}: ${invoice.clientCuiOrCnp}`,
    );
  }
  if (invoice.clientRegCom) {
    clientLines.push(`Reg. com.: ${invoice.clientRegCom}`);
  }
  if (invoice.clientAddress) {
    clientLines.push(`Adresa: ${invoice.clientAddress}`);
  }
  if (invoice.clientPhone) {
    clientLines.push(`Tel.: ${invoice.clientPhone}`);
  }
  if (invoice.clientEmail) {
    clientLines.push(`Email: ${invoice.clientEmail}`);
  }
  if (invoice.linkedOrderNumber) {
    clientLines.push(`Comanda nr.: ${invoice.linkedOrderNumber}`);
  }

  doc.setFontSize(8.2);
  const measureCardHeight = (lines: string[]) => {
    let h = 11;
    lines.forEach((line, idx) => {
      doc.setFont("helvetica", idx === 0 ? "bold" : "normal");
      const wrapped = doc.splitTextToSize(cleanStr(line), colW - 8);
      h += wrapped.length * 4 + (idx === 0 ? 1.5 : 0.4);
    });
    return h + 4;
  };

  const cardH = Math.max(measureCardHeight(supplierLines), measureCardHeight(clientLines), 44);

  // Draw Supplier Box
  doc.setFillColor(...lightAccent);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(margin, cardsY, colW, cardH, 2.5, 2.5, "FD");
  doc.setTextColor(...accentColor);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.text("FURNIZOR", margin + 4, cardsY + 6);
  doc.setDrawColor(...accentColor);
  doc.setLineWidth(0.3);
  doc.line(margin + 4, cardsY + 7.5, margin + colW - 4, cardsY + 7.5);

  let curY = cardsY + 12;
  doc.setTextColor(15, 23, 42);
  supplierLines.forEach((line, idx) => {
    doc.setFont("helvetica", idx === 0 ? "bold" : "normal");
    doc.setFontSize(idx === 0 ? 9.2 : 7.9);
    const wrapped = doc.splitTextToSize(cleanStr(line), colW - 8);
    doc.text(wrapped, margin + 4, curY);
    curY += wrapped.length * 3.9 + (idx === 0 ? 1.2 : 0.4);
  });

  // Draw Client Box
  const clientX = margin + colW + colGap;
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(clientX, cardsY, colW, cardH, 2.5, 2.5, "FD");
  doc.setTextColor(30, 41, 59);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.text(cleanStr("CUMPĂRĂTOR / CLIENT"), clientX + 4, cardsY + 6);
  doc.setDrawColor(148, 163, 184);
  doc.line(clientX + 4, cardsY + 7.5, clientX + colW - 4, cardsY + 7.5);

  curY = cardsY + 12;
  doc.setTextColor(15, 23, 42);
  clientLines.forEach((line, idx) => {
    doc.setFont("helvetica", idx === 0 ? "bold" : "normal");
    doc.setFontSize(idx === 0 ? 9.2 : 8.1);
    const wrapped = doc.splitTextToSize(cleanStr(line), colW - 8);
    doc.text(wrapped, clientX + 4, curY);
    curY += wrapped.length * 4 + (idx === 0 ? 1.2 : 0.4);
  });

  // Items Table
  const tableStartY = cardsY + cardH + 7;
  const tableBody = invoice.items.map((item, idx) => {
    const unitNet = item.quantity > 0 ? roundMoney(item.netAmount / item.quantity) : 0;
    return [
      String(idx + 1),
      cleanStr(item.name),
      cleanStr(item.unit || "buc"),
      String(item.quantity),
      formatMoney(unitNet),
      formatMoney(item.netAmount),
      `${roundMoney(item.vatRate)}%`,
      formatMoney(item.vatAmount),
      formatMoney(item.totalAmount),
    ];
  });

  autoTable(doc, {
    startY: tableStartY,
    margin: { left: margin, right: margin },
    head: [
      [
        "Nr.",
        cleanStr("Denumire produs / serviciu"),
        "U.M.",
        "Cant.",
        cleanStr("Preț unit. fără TVA"),
        cleanStr("Valoare fără TVA"),
        "TVA %",
        "Valoare TVA",
        "Total (RON)",
      ],
    ],
    body: tableBody,
    theme: "grid",
    headStyles: {
      fillColor: accentColor,
      textColor: [255, 255, 255],
      fontSize: 7.5,
      fontStyle: "bold",
      halign: "center",
      valign: "middle",
      cellPadding: 2.2,
    },
    bodyStyles: {
      fontSize: 8,
      textColor: [15, 23, 42],
      cellPadding: 2.3,
      valign: "middle",
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252],
    },
    columnStyles: {
      0: { halign: "center", cellWidth: 9 },
      1: { halign: "left" },
      2: { halign: "center", cellWidth: 12 },
      3: { halign: "right", cellWidth: 12 },
      4: { halign: "right", cellWidth: 23 },
      5: { halign: "right", cellWidth: 23 },
      6: { halign: "center", cellWidth: 14 },
      7: { halign: "right", cellWidth: 20 },
      8: { halign: "right", cellWidth: 23, fontStyle: "bold" },
    },
  });

  const finalTableY = ((doc as any).lastAutoTable?.finalY || tableStartY + 30) + 6;

  // Bottom Summary: Left = VAT breakdown & Notes, Right = Totals Box
  const totalsBoxW = 72;
  const leftSummaryW = contentWidth - totalsBoxW - 6;

  // VAT Breakdown table on left
  let leftY = finalTableY;
  if (invoice.vatBreakdown && invoice.vatBreakdown.length > 0) {
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(51, 65, 85);
    doc.text(cleanStr("Defalcare pe cote de TVA:"), margin, leftY + 3);

    autoTable(doc, {
      startY: leftY + 5,
      margin: { left: margin, right: pageWidth - margin - leftSummaryW },
      head: [["Cotă TVA", cleanStr("Bază impozabilă"), "TVA (RON)", "Total (RON)"]],
      body: invoice.vatBreakdown.map((v) => [
        `${v.rate}%`,
        formatMoney(v.baseNet),
        formatMoney(v.vatAmount),
        formatMoney(v.total),
      ]),
      theme: "grid",
      headStyles: {
        fillColor: [226, 232, 240],
        textColor: [30, 41, 59],
        fontSize: 7.2,
        fontStyle: "bold",
        cellPadding: 1.5,
      },
      bodyStyles: {
        fontSize: 7.5,
        textColor: [15, 23, 42],
        cellPadding: 1.5,
      },
      columnStyles: {
        0: { halign: "center" },
        1: { halign: "right" },
        2: { halign: "right" },
        3: { halign: "right", fontStyle: "bold" },
      },
    });
    leftY = ((doc as any).lastAutoTable?.finalY || leftY + 22) + 4;
  }

  // Right Totals Box
  const totalsX = pageWidth - margin - totalsBoxW;
  const totalsH = 29;
  doc.setFillColor(...lightAccent);
  doc.setDrawColor(...accentColor);
  doc.setLineWidth(0.35);
  doc.roundedRect(totalsX, finalTableY, totalsBoxW, totalsH, 2.5, 2.5, "FD");

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(51, 65, 85);
  doc.text(cleanStr("Total fără TVA:"), totalsX + 4, finalTableY + 7);
  doc.text(`${formatMoney(invoice.subtotalNet)} RON`, totalsX + totalsBoxW - 4, finalTableY + 7, {
    align: "right",
  });

  doc.text("Total TVA:", totalsX + 4, finalTableY + 13);
  doc.text(`${formatMoney(invoice.totalVat)} RON`, totalsX + totalsBoxW - 4, finalTableY + 13, {
    align: "right",
  });

  doc.setDrawColor(...accentColor);
  doc.line(totalsX + 4, finalTableY + 16.5, totalsX + totalsBoxW - 4, finalTableY + 16.5);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(...accentColor);
  doc.text(cleanStr("TOTAL DE PLATĂ:"), totalsX + 4, finalTableY + 24);
  doc.text(`${formatMoney(invoice.grandTotal)} RON`, totalsX + totalsBoxW - 4, finalTableY + 24, {
    align: "right",
  });

  // Notes & Legal Disclaimer
  let footerY = Math.max(leftY, finalTableY + totalsH + 6);
  if (invoice.notes && invoice.notes.trim()) {
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(51, 65, 85);
    doc.text(cleanStr("Observații / Mențiuni:"), margin, footerY);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(30, 41, 59);
    const notesWrapped = doc.splitTextToSize(cleanStr(invoice.notes), contentWidth);
    doc.text(notesWrapped, margin, footerY + 4.5);
    footerY += 5 + notesWrapped.length * 4;
  }

  if (!invoice.supplier.isVatPayer && invoice.totalVat === 0) {
    doc.setFont("helvetica", "italic");
    doc.setFontSize(7.8);
    doc.setTextColor(71, 85, 105);
    doc.text(
      cleanStr("Societate neplătitoare de TVA / Operațiuni scutite de TVA conform Codului Fiscal."),
      margin,
      footerY + 3,
    );
    footerY += 7;
  }

  const effectiveSpvStatus = invoice.spvStatus || invoice.anafStatus;
  const isSpvSubmitted =
    Boolean(invoice.spvUploadIndex) ||
    effectiveSpvStatus === "sent" ||
    effectiveSpvStatus === "uploaded" ||
    effectiveSpvStatus === "accepted" ||
    effectiveSpvStatus === "ok";
  if (isSpvSubmitted) {
    const spvParts = ["e-Factura ANAF SPV: Trimisa"];
    if (invoice.spvUploadIndex) {
      spvParts.push(`Index incarcare: ${invoice.spvUploadIndex}`);
    }
    if (invoice.spvSentAt) {
      spvParts.push(`Data: ${invoice.spvSentAt.slice(0, 16).replace("T", " ")}`);
    }
    doc.setFont("helvetica", "bold");
    doc.setFontSize(7.8);
    doc.setTextColor(5, 122, 85);
    doc.text(cleanStr(spvParts.join("  |  ")), margin, footerY + 3);
    footerY += 7;
  }

  if (invoice.documentType === "storno" && invoice.originalInvoiceRef?.invoiceNumberFormatted) {
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(180, 83, 9);
    doc.text(
      cleanStr(
        `DOCUMENT STORNARE / CORECTIE - Referinta factura originala: ${invoice.originalInvoiceRef.invoiceNumberFormatted} din ${invoice.originalInvoiceRef.issueDate}${invoice.originalInvoiceRef.reason ? ` (${invoice.originalInvoiceRef.reason})` : ""}`,
      ),
      margin,
      footerY + 3,
    );
    footerY += 7;
  }

  // Signatures block at bottom
  const sigY = Math.min(Math.max(footerY + 10, pageHeight - 36), pageHeight - 26);
  doc.setDrawColor(203, 213, 225);
  doc.line(margin, sigY - 4, pageWidth - margin, sigY - 4);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8);
  doc.setTextColor(51, 65, 85);
  doc.text(cleanStr("Întocmit de:"), margin, sigY + 1);
  doc.setFont("helvetica", "normal");
  doc.text(cleanStr(invoice.createdBy || invoice.supplier.name), margin, sigY + 6);

  doc.setFont("helvetica", "bold");
  doc.text(cleanStr("Semnătură de primire:"), pageWidth - margin - 55, sigY + 1);
  doc.setFont("helvetica", "normal");
  doc.text("__________________________", pageWidth - margin - 55, sigY + 8);

  doc.setFont("helvetica", "italic");
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text(
    cleanStr(
      invoice.isTestSimulation
        ? "SIMULARE TEST - DOCUMENT FARA VALOARE FISCALA - NU SE TRANSMITE CATRE ANAF SAU OBLIO."
        : "Factură valabilă fără semnătură și ștampilă conform art. 319 alin. (29) din Legea nr. 227/2015 privind Codul Fiscal.",
    ),
    pageWidth / 2,
    pageHeight - 8,
    { align: "center" },
  );

  // Prominent TEST watermark when generated in Simulation Mode
  if (invoice.isTestSimulation) {
    doc.setFillColor(220, 38, 38);
    doc.rect(margin, 4, contentWidth, 7.5, "F");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(9.5);
    doc.setTextColor(255, 255, 255);
    doc.text(
      "TEST - FARA VALOARE FISCALA (SIMULARE INTERNA - NU SE TRANSMITE LA ANAF)",
      pageWidth / 2,
      9,
      { align: "center" },
    );

    doc.setFont("helvetica", "bold");
    doc.setFontSize(34);
    doc.setTextColor(239, 68, 68);
    try {
      const GState = (doc as any).GState;
      if (typeof GState === "function") {
        doc.saveGraphicsState();
        doc.setGState(new GState({ opacity: 0.16 }));
        doc.text("TEST - FARA VALOARE FISCALA", pageWidth / 2, pageHeight / 2 + 12, {
          align: "center",
          angle: 35,
        });
        doc.restoreGraphicsState();
      } else {
        doc.text("TEST - FARA VALOARE FISCALA", pageWidth / 2, pageHeight / 2 + 12, {
          align: "center",
          angle: 35,
        });
      }
    } catch {
      doc.text("TEST - FARA VALOARE FISCALA", pageWidth / 2, pageHeight / 2 + 12, {
        align: "center",
        angle: 35,
      });
    }
  }

  const safeClient = cleanStr(invoice.clientName || "Client").replace(/[^a-zA-Z0-9_-]+/g, "_");
  const prefix = invoice.isTestSimulation ? "TEST_SIMULARE_" : "Factura_";
  const filename = `${prefix}${invoice.invoiceNumberFormatted}_${safeClient}.pdf`;
  triggerPdfPrint(doc, filename, options?.shouldDownload ?? false);
};
