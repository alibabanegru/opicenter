import React from "react";
import { Glasses, Plus, X } from "lucide-react";
import {
  cn,
  PresentedGlassesExtraPair,
  PresentedGlassesEye,
  PresentedGlassesInfo,
  PresentedGlassesPairLensType,
} from "../appConstants";

export const NO_GLASSES_HISTORY_PDF_TEXT =
  "Pacientul nu a furnizat informații certe privind istoricul dioptriilor sau prescripțiile optice anterioare. În consecință, nu a fost posibilă verificarea și compararea corecției optice actuale cu cea purtată anterior. Acest aspect poate limita evaluarea evoluției refractive și aprecierea toleranței la noua corecție propusă. Rezultatele refracției și recomandarea optică se bazează pe constatările și măsurătorile efectuate în cadrul consultației curente, fără posibilitatea unei comparații cu valorile anterioare documentate.";

const MAX_DIOPTER_FIELD_LEN = 12;
const MAX_PAIR_LABEL_LEN = 40;
const MAX_EXTRA_PAIRS = 4;

const ALLOWED_GLASSES_TYPES: readonly NonNullable<PresentedGlassesInfo["type"]>[] = [
  "monofocal",
  "bifocal",
  "progressive",
  "two_pairs",
  "contact_lens",
];

const ALLOWED_PAIR_LENS_TYPES: readonly PresentedGlassesPairLensType[] = [
  "monofocal",
  "bifocal",
  "progressive",
];

function normalizeGlassesType(
  raw: unknown,
): NonNullable<PresentedGlassesInfo["type"]> {
  return typeof raw === "string" &&
    (ALLOWED_GLASSES_TYPES as readonly string[]).includes(raw)
    ? (raw as NonNullable<PresentedGlassesInfo["type"]>)
    : "monofocal";
}

function normalizePairLensType(raw: unknown): PresentedGlassesPairLensType {
  return typeof raw === "string" &&
    (ALLOWED_PAIR_LENS_TYPES as readonly string[]).includes(raw)
    ? (raw as PresentedGlassesPairLensType)
    : "monofocal";
}

function hasPairAdd(lensType?: PresentedGlassesPairLensType): boolean {
  return lensType === "bifocal" || lensType === "progressive";
}

function pairLensTypeLabel(lensType?: PresentedGlassesPairLensType): string {
  if (lensType === "bifocal") return "Bifocal";
  if (lensType === "progressive") return "Progresiv";
  return "";
}

const OPTICAL_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/;

function sanitizeDiopterInput(raw: string): string {
  const normalized = raw.replace(/,/g, ".").replace(/[^0-9.+-]/g, "");
  let result = "";
  let hasDot = false;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "+" || ch === "-") {
      if (i === 0 && result.length === 0) {
        result += ch;
      }
      continue;
    }
    if (ch === ".") {
      if (!hasDot) {
        hasDot = true;
        result += ch;
      }
      continue;
    }
    result += ch;
  }
  return result.slice(0, MAX_DIOPTER_FIELD_LEN);
}

function parseOpticalNumber(raw?: string | number | null): number | null {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw)
    .trim()
    .replace(",", ".")
    .replace(/°/g, "")
    .replace(/\s+/g, "");
  if (!cleaned) return null;
  if (!OPTICAL_DECIMAL_RE.test(cleaned)) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

interface EyeValidationIssue {
  missingField: "sph" | "cyl" | "axis" | "add";
  message: string;
}

function getEyeValidationIssues(
  eye?: PresentedGlassesEye,
  allowAdd = false,
): EyeValidationIssue[] {
  if (!eye) return [];
  const issues: EyeValidationIssue[] = [];

  const rawSph = String(eye.sph || "").trim().replace(",", ".");
  const rawCyl = String(eye.cyl || "").trim().replace(",", ".");
  const rawAxis = String(eye.axis || "").trim();
  const rawAdd = allowAdd ? String(eye.add || "").trim().replace(",", ".") : "";

  if (rawSph && !OPTICAL_DECIMAL_RE.test(rawSph)) {
    issues.push({
      missingField: "sph",
      message: "Valoare Sph invalidă (ex: -1.50 sau +2.00).",
    });
  }
  const hasInvalidCyl = Boolean(rawCyl && !OPTICAL_DECIMAL_RE.test(rawCyl));
  if (hasInvalidCyl) {
    issues.push({
      missingField: "cyl",
      message: "Valoare Cyl invalidă (ex: -0.75 sau +1.25).",
    });
  }
  if (rawAdd && !OPTICAL_DECIMAL_RE.test(rawAdd)) {
    issues.push({
      missingField: "add",
      message: "Valoare Add invalidă (ex: +1.50).",
    });
  }

  const cylNum = parseOpticalNumber(rawCyl);
  const axisNum = parseOpticalNumber(rawAxis);
  const hasNonZeroCyl = cylNum !== null && Math.abs(cylNum) >= 0.01;
  const hasAxisText = rawAxis.length > 0;
  const hasValidAxis =
    axisNum !== null && /^\d+$/.test(rawAxis) && axisNum >= 0 && axisNum <= 180;

  if (hasNonZeroCyl && !hasAxisText) {
    issues.push({
      missingField: "axis",
      message: "Completați Ax° (0–180) pentru cilindrul introdus.",
    });
  } else if (hasNonZeroCyl && !hasValidAxis) {
    issues.push({
      missingField: "axis",
      message: "Introduceți un Ax° valid între 0 și 180.",
    });
  } else if (!hasNonZeroCyl && hasAxisText && !hasInvalidCyl) {
    issues.push({
      missingField: "cyl",
      message: "Completați Cyl (diferit de 0) pentru axul introdus.",
    });
  } else if (hasAxisText && !hasValidAxis) {
    issues.push({
      missingField: "axis",
      message: "Introduceți un Ax° valid între 0 și 180.",
    });
  }

  return issues;
}

export function validatePresentedGlasses(
  info: PresentedGlassesInfo | null | undefined,
): string | null {
  if (!info || info.status !== "presented") return null;
  const type = normalizeGlassesType(info.type);
  const prefix =
    type === "contact_lens" ? "Lentile de contact" : "Ochelari actuali";

  const check = (
    eye: PresentedGlassesEye | undefined,
    label: string,
    allowAdd: boolean,
  ): string | null => {
    const issue = getEyeValidationIssues(eye, allowAdd)[0];
    return issue ? `${prefix} — ${label}: ${issue.message}` : null;
  };

  if (type === "two_pairs") {
    const p1Add = hasPairAdd(normalizePairLensType(info.pair1Type));
    const p2Add = hasPairAdd(normalizePairLensType(info.pair2Type));
    const err =
      check(info.od, "Distanță OD", p1Add) ||
      check(info.os, "Distanță OS", p1Add) ||
      check(info.nearOd, "Aproape OD", p2Add) ||
      check(info.nearOs, "Aproape OS", p2Add);
    if (err) return err;
    if (Array.isArray(info.extraPairs)) {
      for (let i = 0; i < info.extraPairs.length; i++) {
        const pair = info.extraPairs[i];
        const pLabel = pair?.label?.trim() || `Perechea ${i + 3}`;
        const pAdd = hasPairAdd(normalizePairLensType(pair?.lensType));
        const pErr =
          check(pair?.od, `${pLabel} OD`, pAdd) ||
          check(pair?.os, `${pLabel} OS`, pAdd);
        if (pErr) return pErr;
      }
    }
    return null;
  }

  const topAdd =
    type === "bifocal" || type === "progressive" || type === "contact_lens";
  return check(info.od, "OD", topAdd) || check(info.os, "OS", topAdd);
}

function cleanEye(
  eye?: PresentedGlassesEye,
  allowAdd = false,
): PresentedGlassesEye | undefined {
  if (!eye) return undefined;
  const sph = String(eye.sph || "").trim().replace(",", ".").slice(0, MAX_DIOPTER_FIELD_LEN);
  const cyl = String(eye.cyl || "").trim().replace(",", ".").slice(0, MAX_DIOPTER_FIELD_LEN);
  const rawAxis = String(eye.axis || "").trim().slice(0, MAX_DIOPTER_FIELD_LEN);
  const axisNum = parseOpticalNumber(rawAxis);
  const axis =
    axisNum !== null && axisNum >= 0 && axisNum <= 180
      ? String(Math.round(axisNum))
      : rawAxis;
  const add = allowAdd
    ? String(eye.add || "").trim().replace(",", ".").slice(0, MAX_DIOPTER_FIELD_LEN)
    : "";
  if (!sph && !cyl && !axis && !add) return undefined;
  const out: PresentedGlassesEye = {};
  if (sph) out.sph = sph;
  if (cyl) out.cyl = cyl;
  if (axis) out.axis = axis;
  if (add) out.add = add;
  return out;
}

export function stripPresentedGlassesNotes(
  info?: PresentedGlassesInfo | null,
): PresentedGlassesInfo | undefined {
  if (!info) return undefined;
  if (info.status === "none") return { status: "none" };
  const copy: PresentedGlassesInfo = { ...info };
  delete copy.notes;
  return copy;
}

export function mergePresentedGlassesNotes(
  primary?: PresentedGlassesInfo | null,
  fallback?: PresentedGlassesInfo | null,
): PresentedGlassesInfo | undefined {
  if (!primary) return fallback || undefined;
  if (primary.status !== "presented") return primary;
  if (primary.notes && primary.notes.trim()) return primary;
  if (fallback?.status === "presented" && fallback.notes?.trim()) {
    return { ...primary, notes: fallback.notes };
  }
  return primary;
}

export function arePresentedGlassesEqual(
  a?: PresentedGlassesInfo | null,
  b?: PresentedGlassesInfo | null,
): boolean {
  const sa = sanitizePresentedGlasses(a);
  const sb = sanitizePresentedGlasses(b);
  if (!sa && !sb) return true;
  if (!sa || !sb) return false;
  return JSON.stringify(sa) === JSON.stringify(sb);
}

export function sanitizePresentedGlasses(
  info: PresentedGlassesInfo | null | undefined,
): PresentedGlassesInfo | undefined {
  if (!info) return undefined;
  if (info.status === "none") {
    return { status: "none" };
  }
  if (info.status !== "presented") return undefined;
  const type = normalizeGlassesType(info.type);
  const out: PresentedGlassesInfo = {
    status: "presented",
    type,
  };

  if (type === "two_pairs") {
    const p1Type = normalizePairLensType(info.pair1Type);
    const p2Type = normalizePairLensType(info.pair2Type);
    const od = cleanEye(info.od, hasPairAdd(p1Type));
    const os = cleanEye(info.os, hasPairAdd(p1Type));
    const nearOd = cleanEye(info.nearOd, hasPairAdd(p2Type));
    const nearOs = cleanEye(info.nearOs, hasPairAdd(p2Type));
    if (p1Type !== "monofocal") out.pair1Type = p1Type;
    if (p2Type !== "monofocal") out.pair2Type = p2Type;
    if (od) out.od = od;
    if (os) out.os = os;
    if (nearOd) out.nearOd = nearOd;
    if (nearOs) out.nearOs = nearOs;

    if (Array.isArray(info.extraPairs) && info.extraPairs.length > 0) {
      const cleanedExtras: PresentedGlassesExtraPair[] = info.extraPairs
        .slice(0, MAX_EXTRA_PAIRS)
        .map((pair) => {
          const pType = normalizePairLensType(pair?.lensType);
          const pOd = cleanEye(pair?.od, hasPairAdd(pType));
          const pOs = cleanEye(pair?.os, hasPairAdd(pType));
          const label = String(pair?.label || "").trim().slice(0, MAX_PAIR_LABEL_LEN);
          if (!pOd && !pOs && !label && pType === "monofocal") return null;
          const cleaned: PresentedGlassesExtraPair = {};
          if (label) cleaned.label = label;
          if (pType !== "monofocal") cleaned.lensType = pType;
          if (pOd) cleaned.od = pOd;
          if (pOs) cleaned.os = pOs;
          return cleaned;
        })
        .filter((x): x is PresentedGlassesExtraPair => x !== null);
      if (cleanedExtras.length > 0) {
        out.extraPairs = cleanedExtras;
      }
    }
  } else {
    const allowAdd =
      type === "bifocal" || type === "progressive" || type === "contact_lens";
    const od = cleanEye(info.od, allowAdd);
    const os = cleanEye(info.os, allowAdd);
    if (od) out.od = od;
    if (os) out.os = os;
  }

  const notes = String(info.notes || "").trim();
  if (notes) out.notes = notes.slice(0, 300);
  return out;
}

function formatEyeDiopters(eye?: PresentedGlassesEye, showAdd = false): string {
  if (!eye) return "";
  const parts: string[] = [];
  if (eye.sph?.trim()) parts.push(`Sph ${eye.sph.trim()}`);
  if (eye.cyl?.trim()) parts.push(`Cyl ${eye.cyl.trim()}`);
  if (eye.axis?.trim()) parts.push(`Ax ${eye.axis.trim()}°`);
  if (showAdd && eye.add?.trim()) {
    parts.push(`Add +${eye.add.trim().replace(/^\+/, "")}`);
  }
  return parts.join(" • ");
}

export interface PresentedGlassesCylAlert {
  hasAlert: boolean;
  title: string;
}

export interface PresentedGlassesAxisAlert {
  hasAlert: boolean;
  title: string;
  axisDiff?: number;
  threshold?: number;
}

function getCircularAxisDiff(axisA: number, axisB: number): number {
  const raw = Math.abs(axisA - axisB) % 180;
  return Math.min(raw, 180 - raw);
}

interface ReferenceEyeEntry {
  label: string;
  eye: PresentedGlassesEye;
}

function getPresentedEyeReferences(
  info: PresentedGlassesInfo | null | undefined,
  side: "od" | "os",
  zone: "distance" | "near" | "intermediate",
  includeAllFallback = false,
): ReferenceEyeEntry[] {
  if (!info || info.status !== "presented") return [];
  const entries: ReferenceEyeEntry[] = [];
  if (info.type === "two_pairs") {
    const p1 = side === "od" ? info.od : info.os;
    const p2 = side === "od" ? info.nearOd : info.nearOs;
    const extras = Array.isArray(info.extraPairs) ? info.extraPairs : [];

    if (zone === "distance") {
      if (p1) entries.push({ label: "Distanță", eye: p1 });
      if (includeAllFallback) {
        if (p2) entries.push({ label: "Aproape", eye: p2 });
        extras.forEach((p, idx) => {
          const pe = side === "od" ? p.od : p.os;
          if (pe) {
            entries.push({
              label: p.label || `Perechea ${idx + 3}`,
              eye: pe,
            });
          }
        });
      }
    } else if (zone === "near") {
      if (p2) entries.push({ label: "Aproape", eye: p2 });
      else if (p1) entries.push({ label: "Distanță", eye: p1 });
    } else {
      if (p1) entries.push({ label: "Distanță", eye: p1 });
      if (p2) entries.push({ label: "Aproape", eye: p2 });
      extras.forEach((p, idx) => {
        const pe = side === "od" ? p.od : p.os;
        if (pe) {
          entries.push({
            label: p.label || `Perechea ${idx + 3}`,
            eye: pe,
          });
        }
      });
    }
  } else {
    const primary = side === "od" ? info.od : info.os;
    const label =
      info.type === "contact_lens" ? "Lentile de contact" : "Ochelari actuali";
    if (primary) entries.push({ label, eye: primary });
  }
  return entries;
}

export function getPresentedGlassesCylAlert(
  info: PresentedGlassesInfo | null | undefined,
  side: "od" | "os",
  zone: "distance" | "near" | "intermediate",
): PresentedGlassesCylAlert {
  const refs = getPresentedEyeReferences(info, side, zone, zone === "distance");
  const matched: string[] = [];
  for (const ref of refs) {
    const cylNum = parseOpticalNumber(ref.eye.cyl);
    const axisNum = parseOpticalNumber(ref.eye.axis);
    const hasCyl = cylNum !== null && Math.abs(cylNum) >= 0.01;
    const hasAxis =
      axisNum !== null && axisNum >= 0 && axisNum <= 180 && hasCyl
        ? true
        : axisNum !== null &&
          axisNum >= 0 &&
          axisNum <= 180 &&
          (ref.eye.cyl === undefined || ref.eye.cyl.trim() === "");
    if (!hasCyl && !hasAxis) continue;
    const details: string[] = [];
    if (hasCyl && ref.eye.cyl?.trim()) details.push(`Cyl ${ref.eye.cyl.trim()}`);
    if (axisNum !== null && axisNum >= 0 && axisNum <= 180) details.push(`Ax ${Math.round(axisNum)}°`);
    matched.push(`${ref.label}: ${details.join(" / ")}`);
  }
  if (matched.length === 0) return { hasAlert: false, title: "" };
  const eyeLabel = side.toUpperCase();
  const isContact = info?.type === "contact_lens";
  return {
    hasAlert: true,
    title: `Pacientul a purtat ${isContact ? "lentile de contact cu cilindru" : "cilindru"} la ${eyeLabel} (${matched.join("; ")}).`,
  };
}

export function getPresentedGlassesAxisAlert(
  info: PresentedGlassesInfo | null | undefined,
  side: "od" | "os",
  zone: "distance" | "near" | "intermediate",
  currentCylRaw?: string | number | null,
  currentAxisRaw?: string | number | null,
): PresentedGlassesAxisAlert {
  const currentCyl = parseOpticalNumber(currentCylRaw);
  if (currentCyl === null || Math.abs(currentCyl) < 0.01) {
    return { hasAlert: false, title: "" };
  }
  const currentAxis = parseOpticalNumber(currentAxisRaw);
  if (currentAxis === null || currentAxis < 0 || currentAxis > 180) {
    return { hasAlert: false, title: "" };
  }

  const refs = getPresentedEyeReferences(info, side, zone, false);
  const candidates = refs
    .map((ref) => {
      const refAxis = parseOpticalNumber(ref.eye.axis);
      if (refAxis === null || refAxis < 0 || refAxis > 180) return null;
      const refCyl = parseOpticalNumber(ref.eye.cyl);
      const absRefCyl = refCyl !== null && Math.abs(refCyl) >= 0.01 ? Math.abs(refCyl) : 0;
      const effectiveCyl = absRefCyl > 0 ? absRefCyl : Math.abs(currentCyl);
      const diff = getCircularAxisDiff(currentAxis, refAxis);
      const isHighCyl = effectiveCyl > 1.5;
      const threshold = isHighCyl ? 5 : 10;
      const exceeds = isHighCyl ? diff >= 5 : diff > 10;
      return { ref, refAxis, refCyl, diff, threshold, exceeds };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  if (candidates.length === 0) return { hasAlert: false, title: "" };

  const best = candidates.reduce((prev, curr) => (curr.diff < prev.diff ? curr : prev));
  if (!best.exceeds) return { hasAlert: false, title: "" };

  const eyeLabel = side.toUpperCase();
  const prevCylStr = best.ref.eye.cyl?.trim() ? `Cyl ${best.ref.eye.cyl.trim()}, ` : "";
  const ruleText = best.threshold === 5 ? "≥5° pentru cyl ≥±1.75" : ">10° pentru cyl ≤±1.50";
  const isContact = info?.type === "contact_lens";
  return {
    hasAlert: true,
    axisDiff: Math.round(best.diff),
    threshold: best.threshold,
    title: `Ax diferit la ${eyeLabel} față de ${isContact ? "lentilele de contact actuale" : "ochelarii actuali"} (${best.ref.label}: ${prevCylStr}Ax ${Math.round(best.refAxis)}° vs. introdus ${Math.round(currentAxis)}° — Δ ${Math.round(best.diff)}°, prag ${ruleText}). Atenționare vizuală, nu blochează prescrierea.`,
  };
}

interface PresentedGlassesToggleButtonsProps {
  value: PresentedGlassesInfo | null;
  onChange: (next: PresentedGlassesInfo | null) => void;
  darkMode: boolean;
  compact?: boolean;
}

export const PresentedGlassesToggleButtons: React.FC<
  PresentedGlassesToggleButtonsProps
> = ({ value, onChange, darkMode, compact = false }) => {
  const isRedActive = value?.status === "none";
  const isGreenActive = value?.status === "presented";

  const handleRedClick = () => {
    if (isRedActive) {
      onChange(null);
    } else {
      onChange({ status: "none" });
    }
  };

  const handleGreenClick = () => {
    if (isGreenActive) {
      onChange(null);
    } else {
      onChange({
        status: "presented",
        type: normalizeGlassesType(value?.type),
        od: value?.od || {},
        os: value?.os || {},
        nearOd: value?.nearOd || {},
        nearOs: value?.nearOs || {},
        pair1Type: normalizePairLensType(value?.pair1Type),
        pair2Type: normalizePairLensType(value?.pair2Type),
        extraPairs: value?.extraPairs || [],
        notes: value?.notes || "",
      });
    }
  };

  return (
    <div
      className={cn(
        "flex flex-col justify-center shrink-0",
        compact ? "gap-1.5" : "gap-2",
      )}
      role="group"
      aria-label="Istoric ochelari pacient"
    >
      <button
        type="button"
        onClick={handleRedClick}
        aria-pressed={isRedActive}
        title="A purtat ochelari anterior, dar i-a pierdut / rupt / uitat (nu i-a prezentat la examinare)"
        className={cn(
          "flex flex-col items-center justify-center rounded-xl border-2 transition-all cursor-pointer select-none",
          compact ? "px-2.5 py-2 min-w-[66px]" : "px-3.5 py-3 min-w-[88px]",
          isRedActive
            ? "bg-red-600 border-red-700 text-white shadow-md shadow-red-600/30 ring-2 ring-red-400/40"
            : darkMode
              ? "bg-slate-800 border-red-500/40 text-red-400 hover:bg-red-950/40"
              : "bg-red-50 border-red-200 text-red-600 hover:bg-red-100",
        )}
      >
        <Glasses className={compact ? "w-5 h-5" : "w-7 h-7"} />
        <span
          className={cn(
            "font-black uppercase tracking-wide leading-tight mt-0.5 text-center",
            compact ? "text-[9px]" : "text-[10px]",
          )}
        >
          Fără ochelari
        </span>
      </button>

      <button
        type="button"
        onClick={handleGreenClick}
        aria-pressed={isGreenActive}
        title="Pacientul prezintă ochelari actuali sau lentile de contact — introduceți dioptriile"
        className={cn(
          "flex flex-col items-center justify-center rounded-xl border-2 transition-all cursor-pointer select-none",
          compact ? "px-2.5 py-2 min-w-[66px]" : "px-3.5 py-3 min-w-[88px]",
          isGreenActive
            ? "bg-emerald-600 border-emerald-700 text-white shadow-md shadow-emerald-600/30 ring-2 ring-emerald-400/40"
            : darkMode
              ? "bg-slate-800 border-emerald-500/40 text-emerald-400 hover:bg-emerald-950/40"
              : "bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100",
        )}
      >
        <Glasses className={compact ? "w-5 h-5" : "w-7 h-7"} />
        <span
          className={cn(
            "font-black uppercase tracking-wide leading-tight mt-0.5 text-center",
            compact ? "text-[9px]" : "text-[10px]",
          )}
        >
          Cu ochelari
        </span>
      </button>
    </div>
  );
};

interface PresentedGlassesDioptersPanelProps {
  value: PresentedGlassesInfo | null;
  onChange: (next: PresentedGlassesInfo) => void;
  darkMode: boolean;
  compact?: boolean;
}

const EYE_FIELDS_BASE: { key: keyof PresentedGlassesEye; label: string; placeholder: string }[] = [
  { key: "sph", label: "Sph", placeholder: "±0.00" },
  { key: "cyl", label: "Cyl", placeholder: "±0.00" },
  { key: "axis", label: "Ax°", placeholder: "0-180" },
];

const EYE_FIELD_ADD: { key: keyof PresentedGlassesEye; label: string; placeholder: string } = {
  key: "add",
  label: "Add",
  placeholder: "+0.00",
};

const PAIR_LENS_OPTIONS: { id: PresentedGlassesPairLensType; label: string }[] = [
  { id: "monofocal", label: "Monofocal" },
  { id: "bifocal", label: "Bifocal" },
  { id: "progressive", label: "Progresiv" },
];

export const PresentedGlassesDioptersPanel: React.FC<
  PresentedGlassesDioptersPanelProps
> = ({ value, onChange, darkMode, compact = false }) => {
  if (!value) return null;

  if (value.status === "none") {
    return (
      <div
        className={cn(
          "rounded-xl border-2 flex items-center gap-2.5",
          compact ? "px-3 py-2 text-xs" : "px-4 py-2.5 text-sm",
          darkMode
            ? "bg-red-950/30 border-red-500/40 text-red-300"
            : "bg-red-50 border-red-200 text-red-700",
        )}
      >
        <Glasses className="w-4 h-4 shrink-0" />
        <span className="font-bold">
          Nu se cunoaște istoric de ochelari (pacientul nu i-a prezentat la examinare).
        </span>
      </div>
    );
  }

  if (value.status !== "presented") return null;

  const glassesType = normalizeGlassesType(value.type);
  const topShowAdd =
    glassesType === "bifocal" ||
    glassesType === "progressive" ||
    glassesType === "contact_lens";
  const pair1Type = normalizePairLensType(value.pair1Type);
  const pair2Type = normalizePairLensType(value.pair2Type);
  const extraPairs = Array.isArray(value.extraPairs) ? value.extraPairs : [];

  const updateEye = (
    group: "od" | "os" | "nearOd" | "nearOs",
    field: keyof PresentedGlassesEye,
    val: string,
  ) => {
    let nextVal = val.slice(0, MAX_DIOPTER_FIELD_LEN);
    if (field === "axis") {
      nextVal = nextVal.replace(/\D/g, "");
      if (nextVal !== "" && parseInt(nextVal, 10) > 180) {
        nextVal = "180";
      }
    } else {
      nextVal = sanitizeDiopterInput(val);
    }
    onChange({
      ...value,
      type: glassesType,
      [group]: {
        ...(value[group] || {}),
        [field]: nextVal,
      },
    });
  };

  const updateExtraPair = (
    index: number,
    updates: Partial<PresentedGlassesExtraPair>,
  ) => {
    const next = extraPairs.map((pair, idx) =>
      idx === index ? { ...pair, ...updates } : pair,
    );
    onChange({
      ...value,
      type: "two_pairs",
      extraPairs: next,
    });
  };

  const updateExtraPairEye = (
    index: number,
    side: "od" | "os",
    field: keyof PresentedGlassesEye,
    val: string,
  ) => {
    let nextVal = val.slice(0, MAX_DIOPTER_FIELD_LEN);
    if (field === "axis") {
      nextVal = nextVal.replace(/\D/g, "");
      if (nextVal !== "" && parseInt(nextVal, 10) > 180) {
        nextVal = "180";
      }
    } else {
      nextVal = sanitizeDiopterInput(val);
    }
    const target = extraPairs[index] || {};
    updateExtraPair(index, {
      [side]: {
        ...(target[side] || {}),
        [field]: nextVal,
      },
    });
  };

  const addExtraPair = () => {
    if (extraPairs.length >= MAX_EXTRA_PAIRS) return;
    onChange({
      ...value,
      type: "two_pairs",
      extraPairs: [
        ...extraPairs,
        { label: `Perechea ${extraPairs.length + 3}`, lensType: "monofocal", od: {}, os: {} },
      ],
    });
  };

  const removeExtraPair = (index: number) => {
    onChange({
      ...value,
      type: "two_pairs",
      extraPairs: extraPairs.filter((_, idx) => idx !== index),
    });
  };

  const inputClassName = cn(
    "w-full rounded-xl border-2 font-black text-center tabular-nums outline-none focus:ring-2 focus:ring-emerald-500 transition-all",
    compact ? "px-2 py-2.5 text-lg sm:text-xl" : "px-2.5 py-3 text-xl sm:text-[22px]",
    darkMode
      ? "bg-slate-900 border-slate-700 text-slate-100 placeholder:text-slate-600 placeholder:text-sm placeholder:font-semibold"
      : "bg-white border-emerald-200 text-slate-900 placeholder:text-slate-400 placeholder:text-sm placeholder:font-semibold",
  );

  const renderPairLensSelector = (
    currentType: PresentedGlassesPairLensType,
    onSelect: (nextType: PresentedGlassesPairLensType) => void,
  ) => (
    <div className="flex flex-wrap items-center gap-1 shrink-0">
      {PAIR_LENS_OPTIONS.map((opt) => (
        <button
          key={opt.id}
          type="button"
          onClick={() => onSelect(opt.id)}
          aria-pressed={currentType === opt.id}
          className={cn(
            "rounded-lg border font-bold transition-all cursor-pointer whitespace-nowrap px-2 py-1 text-[10px] uppercase tracking-wider",
            currentType === opt.id
              ? "bg-emerald-600 border-emerald-700 text-white shadow-sm"
              : darkMode
                ? "bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700"
                : "bg-white border-emerald-200 text-emerald-800 hover:bg-emerald-100",
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );

  const renderEyeRow = (
    label: string,
    eyeVal: PresentedGlassesEye | undefined,
    onFieldChange: (field: keyof PresentedGlassesEye, val: string) => void,
    accentClass: string,
    keyPrefix: string,
    rowShowAdd: boolean,
  ) => {
    const rowFields = rowShowAdd
      ? [...EYE_FIELDS_BASE, EYE_FIELD_ADD]
      : EYE_FIELDS_BASE;
    const issues = getEyeValidationIssues(eyeVal, rowShowAdd);
    const invalidFields = new Set(issues.map((i) => i.missingField));

    return (
      <div className="space-y-1">
        <div className="flex items-end gap-2">
          <span
            className={cn(
              "font-black uppercase shrink-0 pb-3",
              compact ? "text-sm w-8" : "text-base w-9",
              accentClass,
            )}
          >
            {label}
          </span>
          <div
            className={cn(
              "grid gap-2 flex-1",
              rowShowAdd ? "grid-cols-4" : "grid-cols-3",
            )}
          >
            {rowFields.map((f) => {
              const isMissingRequired = invalidFields.has(f.key);
              return (
                <div key={`${keyPrefix}-${f.key}`} className="flex flex-col">
                  <label
                    className={cn(
                      "text-[11px] font-black uppercase tracking-wider mb-1 text-center",
                      isMissingRequired
                        ? "text-red-600 dark:text-red-400"
                        : darkMode
                          ? "text-slate-300"
                          : "text-slate-600",
                    )}
                  >
                    {f.label}
                    {isMissingRequired ? " *" : ""}
                  </label>
                  <input
                    type="text"
                    inputMode={f.key === "axis" ? "numeric" : "decimal"}
                    maxLength={MAX_DIOPTER_FIELD_LEN}
                    value={eyeVal?.[f.key] || ""}
                    onChange={(e) => onFieldChange(f.key, e.target.value)}
                    placeholder={f.placeholder}
                    aria-invalid={isMissingRequired || undefined}
                    className={cn(
                      inputClassName,
                      isMissingRequired &&
                        "border-red-500 ring-1 ring-red-400/50 focus:ring-red-500",
                    )}
                  />
                </div>
              );
            })}
          </div>
        </div>
        {issues.length > 0 && (
          <p
            className={cn(
              "text-xs font-bold",
              compact ? "pl-10" : "pl-11",
              darkMode ? "text-red-400" : "text-red-600",
            )}
          >
            {issues[0].message}
          </p>
        )}
      </div>
    );
  };

  return (
    <div
      className={cn(
        "rounded-2xl border-2 space-y-4 h-full flex flex-col",
        compact ? "p-4" : "p-5",
        darkMode
          ? "bg-emerald-950/25 border-emerald-500/40"
          : "bg-emerald-50/70 border-emerald-300",
      )}
    >
      <div className="space-y-2.5">
        <div
          className={cn(
            "flex items-center gap-2 font-black uppercase tracking-wider",
            compact ? "text-xs" : "text-sm",
            darkMode ? "text-emerald-300" : "text-emerald-800",
          )}
        >
          <Glasses className="w-5 h-5 shrink-0" />
          <span>
            {glassesType === "contact_lens"
              ? "Dioptrii lentile de contact"
              : "Dioptrii ochelari actuali"}
          </span>
        </div>

        <div className="grid grid-cols-5 gap-1.5">
          {(
            [
              { id: "monofocal", label: "Monofocali", line1: "Monofocali", line2: "" },
              { id: "bifocal", label: "Bifocali", line1: "Bifocali", line2: "" },
              { id: "progressive", label: "Progresivi", line1: "Progresivi", line2: "" },
              { id: "two_pairs", label: "Mai multe perechi", line1: "Mai multe", line2: "perechi" },
              { id: "contact_lens", label: "Lentile de contact", line1: "Lentile de", line2: "contact" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => onChange({ ...value, status: "presented", type: opt.id })}
              aria-pressed={glassesType === opt.id}
              className={cn(
                "rounded-xl border-2 font-bold transition-all cursor-pointer flex flex-col items-center justify-center text-center leading-tight min-h-[42px]",
                compact ? "px-1 py-1.5 text-[10px]" : "px-1.5 py-1.5 text-[11px]",
                glassesType === opt.id
                  ? "bg-emerald-600 border-emerald-700 text-white shadow-sm"
                  : darkMode
                    ? "bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700"
                    : "bg-white border-emerald-200 text-emerald-800 hover:bg-emerald-100",
              )}
            >
              <span>{opt.line1}</span>
              {opt.line2 && <span>{opt.line2}</span>}
            </button>
          ))}
        </div>
      </div>

      {glassesType === "two_pairs" ? (
        <div className="space-y-4">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p
                className={cn(
                  "text-xs font-black uppercase tracking-wider",
                  darkMode ? "text-emerald-300" : "text-emerald-700",
                )}
              >
                Perechea 1 — Distanță
              </p>
              {renderPairLensSelector(pair1Type, (nextType) =>
                onChange({ ...value, type: "two_pairs", pair1Type: nextType }),
              )}
            </div>
            {renderEyeRow(
              "OD",
              value.od,
              (f, v) => updateEye("od", f, v),
              "text-blue-600 dark:text-blue-400",
              "od",
              hasPairAdd(pair1Type),
            )}
            {renderEyeRow(
              "OS",
              value.os,
              (f, v) => updateEye("os", f, v),
              "text-indigo-600 dark:text-indigo-400",
              "os",
              hasPairAdd(pair1Type),
            )}
          </div>
          <div
            className={cn(
              "pt-3 border-t-2 space-y-2.5",
              darkMode ? "border-emerald-800/60" : "border-emerald-200",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p
                className={cn(
                  "text-xs font-black uppercase tracking-wider",
                  darkMode ? "text-emerald-300" : "text-emerald-700",
                )}
              >
                Perechea 2 — Aproape
              </p>
              {renderPairLensSelector(pair2Type, (nextType) =>
                onChange({ ...value, type: "two_pairs", pair2Type: nextType }),
              )}
            </div>
            {renderEyeRow(
              "OD",
              value.nearOd,
              (f, v) => updateEye("nearOd", f, v),
              "text-blue-600 dark:text-blue-400",
              "nearOd",
              hasPairAdd(pair2Type),
            )}
            {renderEyeRow(
              "OS",
              value.nearOs,
              (f, v) => updateEye("nearOs", f, v),
              "text-indigo-600 dark:text-indigo-400",
              "nearOs",
              hasPairAdd(pair2Type),
            )}
          </div>

          {extraPairs.map((pair, idx) => {
            const extraType = normalizePairLensType(pair.lensType);
            const extraShowAdd = hasPairAdd(extraType);
            return (
              <div
                key={`extra-pair-${idx}`}
                className={cn(
                  "pt-3 border-t-2 space-y-2.5",
                  darkMode ? "border-emerald-800/60" : "border-emerald-200",
                )}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    maxLength={MAX_PAIR_LABEL_LEN}
                    value={pair.label || ""}
                    onChange={(e) => updateExtraPair(idx, { label: e.target.value })}
                    placeholder={`Perechea ${idx + 3} (ex. Calculator)`}
                    className={cn(
                      "flex-1 min-w-[140px] rounded-lg border-2 px-2.5 py-1.5 text-xs font-bold uppercase tracking-wider outline-none focus:ring-2 focus:ring-emerald-500",
                      darkMode
                        ? "bg-slate-900 border-slate-700 text-emerald-300 placeholder:text-slate-600"
                        : "bg-white border-emerald-200 text-emerald-800 placeholder:text-slate-400",
                    )}
                  />
                  {renderPairLensSelector(extraType, (nextType) =>
                    updateExtraPair(idx, { lensType: nextType }),
                  )}
                  <button
                    type="button"
                    onClick={() => removeExtraPair(idx)}
                    title="Șterge această pereche"
                    className="p-1.5 rounded-lg text-red-500 hover:bg-red-500/15 transition-colors cursor-pointer shrink-0"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                {renderEyeRow(
                  "OD",
                  pair.od,
                  (f, v) => updateExtraPairEye(idx, "od", f, v),
                  "text-blue-600 dark:text-blue-400",
                  `extra-${idx}-od`,
                  extraShowAdd,
                )}
                {renderEyeRow(
                  "OS",
                  pair.os,
                  (f, v) => updateExtraPairEye(idx, "os", f, v),
                  "text-indigo-600 dark:text-indigo-400",
                  `extra-${idx}-os`,
                  extraShowAdd,
                )}
              </div>
            );
          })}

          {extraPairs.length < MAX_EXTRA_PAIRS && (
            <button
              type="button"
              onClick={addExtraPair}
              className={cn(
                "w-full py-2.5 rounded-xl border-2 border-dashed font-bold text-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer",
                darkMode
                  ? "border-emerald-600/60 text-emerald-300 hover:bg-emerald-900/30"
                  : "border-emerald-400 text-emerald-700 hover:bg-emerald-100/70",
              )}
            >
              <Plus className="w-4 h-4" />
              <span>Adaugă încă o pereche</span>
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {renderEyeRow(
            "OD",
            value.od,
            (f, v) => updateEye("od", f, v),
            "text-blue-600 dark:text-blue-400",
            "od",
            topShowAdd,
          )}
          {renderEyeRow(
            "OS",
            value.os,
            (f, v) => updateEye("os", f, v),
            "text-indigo-600 dark:text-indigo-400",
            "os",
            topShowAdd,
          )}
        </div>
      )}

      <div className="pt-1 mt-auto">
        <label
          className={cn(
            "block text-[11px] font-bold uppercase tracking-wider mb-1 ml-0.5",
            darkMode ? "text-slate-400" : "text-slate-600",
          )}
        >
          {glassesType === "contact_lens"
            ? "Observații lentile de contact"
            : "Observații ochelari actuali"}
        </label>
        <textarea
          maxLength={300}
          rows={2}
          value={value.notes || ""}
          onChange={(e) => onChange({ ...value, notes: e.target.value })}
          placeholder="Opțional (ex. zgâriați, montură veche, marcă lentile)..."
          className={cn(
            "w-full rounded-xl border-2 outline-none focus:ring-2 focus:ring-emerald-500 transition-all font-medium resize-none",
            compact ? "px-3 py-2 text-xs sm:text-sm" : "px-3.5 py-2.5 text-sm sm:text-base",
            darkMode
              ? "bg-slate-900 border-slate-700 text-slate-100 placeholder:text-slate-600"
              : "bg-white border-emerald-200 text-slate-900 placeholder:text-slate-400",
          )}
        />
      </div>
    </div>
  );
};

interface PresentedGlassesBannerProps {
  info?: PresentedGlassesInfo | null;
  darkMode: boolean;
  updatedAt?: string;
}

function formatShortDate(iso?: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}.${d.getFullYear()}`;
  } catch {
    return "";
  }
}

export const PresentedGlassesBanner: React.FC<PresentedGlassesBannerProps> = ({
  info,
  darkMode,
  updatedAt,
}) => {
  if (!info || (info.status !== "none" && info.status !== "presented")) {
    return null;
  }

  if (info.status === "none") {
    const dateLabel = formatShortDate(updatedAt);
    return (
      <div
        className={cn(
          "mb-2 px-3.5 py-2 rounded-xl border-2 flex flex-wrap items-center gap-2.5",
          darkMode
            ? "bg-red-950/35 border-red-500/50 text-red-200"
            : "bg-red-50 border-red-300 text-red-800",
        )}
      >
        <div className="p-1.5 rounded-lg bg-red-600 text-white shrink-0">
          <Glasses className="w-4 h-4" />
        </div>
        <span className="text-xs sm:text-sm font-bold leading-snug">
          Nu se cunoaște istoric de ochelari (pacientul nu i-a prezentat la examinare).
        </span>
        {dateLabel && (
          <span className="text-[11px] font-bold opacity-80 ml-auto">
            din {dateLabel}
          </span>
        )}
      </div>
    );
  }

  const normalizedType = normalizeGlassesType(info.type);
  const typeLabel =
    normalizedType === "bifocal"
      ? "Bifocali"
      : normalizedType === "progressive"
        ? "Progresivi"
        : normalizedType === "two_pairs"
          ? "Mai multe perechi"
          : normalizedType === "contact_lens"
            ? "Lentile de contact"
            : "Monofocali";
  const dateLabel = formatShortDate(updatedAt);
  const pair1Type = normalizePairLensType(info.pair1Type);
  const pair2Type = normalizePairLensType(info.pair2Type);
  const showAdd =
    normalizedType === "two_pairs"
      ? hasPairAdd(pair1Type)
      : normalizedType === "bifocal" ||
        normalizedType === "progressive" ||
        normalizedType === "contact_lens";
  const odText = formatEyeDiopters(info.od, showAdd);
  const osText = formatEyeDiopters(info.os, showAdd);
  const nearOdText = formatEyeDiopters(info.nearOd, hasPairAdd(pair2Type));
  const nearOsText = formatEyeDiopters(info.nearOs, hasPairAdd(pair2Type));
  const extraPairs = Array.isArray(info.extraPairs) ? info.extraPairs : [];
  const hasAnyExtraDiopters = extraPairs.some((p) => {
    const pShowAdd = hasPairAdd(normalizePairLensType(p.lensType));
    return Boolean(formatEyeDiopters(p.od, pShowAdd) || formatEyeDiopters(p.os, pShowAdd));
  });
  const hasAnyDiopters = Boolean(
    odText || osText || nearOdText || nearOsText || hasAnyExtraDiopters,
  );
  const p1Badge = pairLensTypeLabel(pair1Type);
  const p2Badge = pairLensTypeLabel(pair2Type);

  return (
    <div
      className={cn(
        "mb-2 px-3.5 py-2.5 rounded-xl border-2 flex flex-col gap-1.5",
        darkMode
          ? "bg-emerald-950/35 border-emerald-500/50 text-emerald-100"
          : "bg-emerald-50 border-emerald-300 text-emerald-900",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="p-1.5 rounded-lg bg-emerald-600 text-white shrink-0">
          <Glasses className="w-4 h-4" />
        </div>
        <span className="text-xs sm:text-sm font-black">
          {normalizedType === "contact_lens"
            ? "Pacientul s-a prezentat cu lentile de contact la examinare"
            : "Pacientul s-a prezentat cu ochelari la examinare"}
        </span>
        <span
          className={cn(
            "px-2 py-0.5 rounded-md text-[10px] font-black uppercase tracking-wider border",
            darkMode
              ? "bg-emerald-900/60 border-emerald-500/50 text-emerald-200"
              : "bg-emerald-600/15 border-emerald-500/40 text-emerald-800",
          )}
        >
          {typeLabel}
        </span>
        {dateLabel && (
          <span className="text-[11px] font-bold opacity-80 ml-auto">
            din {dateLabel}
          </span>
        )}
      </div>

      {hasAnyDiopters && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pl-9 text-xs font-bold">
          {normalizedType === "two_pairs" ? (
            <>
              {(odText || osText) && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="uppercase text-[10px] font-black opacity-80">
                    Distanță{p1Badge ? ` (${p1Badge})` : ""}:
                  </span>
                  {odText && <span>OD: {odText}</span>}
                  {osText && <span>OS: {osText}</span>}
                </div>
              )}
              {(nearOdText || nearOsText) && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="uppercase text-[10px] font-black opacity-80">
                    Aproape{p2Badge ? ` (${p2Badge})` : ""}:
                  </span>
                  {nearOdText && <span>OD: {nearOdText}</span>}
                  {nearOsText && <span>OS: {nearOsText}</span>}
                </div>
              )}
              {extraPairs.map((pair, idx) => {
                const pType = normalizePairLensType(pair.lensType);
                const pShowAdd = hasPairAdd(pType);
                const pBadge = pairLensTypeLabel(pType);
                const pOd = formatEyeDiopters(pair.od, pShowAdd);
                const pOs = formatEyeDiopters(pair.os, pShowAdd);
                if (!pOd && !pOs) return null;
                return (
                  <div key={`banner-extra-${idx}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="uppercase text-[10px] font-black opacity-80">
                      {pair.label || `Perechea ${idx + 3}`}
                      {pBadge ? ` (${pBadge})` : ""}:
                    </span>
                    {pOd && <span>OD: {pOd}</span>}
                    {pOs && <span>OS: {pOs}</span>}
                  </div>
                );
              })}
            </>
          ) : (
            <>
              {odText && <span>OD: {odText}</span>}
              {osText && <span>OS: {osText}</span>}
            </>
          )}
        </div>
      )}

      {info.notes && (
        <p className="pl-9 text-xs italic opacity-90">{info.notes}</p>
      )}
    </div>
  );
};
