import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceDot,
  Label,
} from "recharts";
import {
  AlertTriangle,
  BookOpen,
  Calculator,
  History,
  Info,
  Loader2,
  RotateCcw,
  SlidersHorizontal,
  TrendingUp,
} from "lucide-react";
import { collection, getDocs, limit, query, where } from "firebase/firestore";
import { MedicalRecord } from "../appConstants";
import { db } from "../firebase";
import { safeFormatDate } from "../lib/stringUtils";

export type ParentalMyopiaHistory = "none" | "one" | "both";
export type MyopiaControlScenario =
  | "none"
  | "defocus"
  | "defocus_gen2"
  | "rlrl"
  | "atropine_001"
  | "defocus_rlrl"
  | "defocus_atropine_001"
  | "orthok";

export type EyeKey = "OD" | "OS";
export type EyeSelectionMode = "OD" | "OS" | "BOTH";

export interface AgeBandRateConfig {
  id: string;
  label: string;
  minAge: number;
  maxAge: number;
  baseRatePerYear: number; // negative D/year
}

export interface SimulatorModelParams {
  ageBands: AgeBandRateConfig[];
  parentalAdjustments: Record<ParentalMyopiaHistory, number>;
  scenarioReductions: Record<Exclude<MyopiaControlScenario, "orthok">, number>; // 0..1
}

export const DEFAULT_MODEL_PARAMS: SimulatorModelParams = {
  ageBands: [
    { id: "band_3_6", label: "3 – 6 ani", minAge: 3, maxAge: 6, baseRatePerYear: -0.85 },
    { id: "band_6_12", label: "6 – 12 ani", minAge: 6, maxAge: 12, baseRatePerYear: -0.7 },
    { id: "band_12_16", label: "12 – 16 ani", minAge: 12, maxAge: 16, baseRatePerYear: -0.5 },
    { id: "band_16_20", label: "16 – 20 ani", minAge: 16, maxAge: 20, baseRatePerYear: -0.25 },
  ],
  parentalAdjustments: {
    none: 0.0,
    one: -0.15,
    both: -0.3,
  },
  scenarioReductions: {
    none: 0.0,
    defocus: 0.6,
    defocus_gen2: 0.7,
    rlrl: 0.9,
    atropine_001: 0.15,
    defocus_rlrl: 0.95,
    defocus_atropine_001: 0.65,
  },
};

const PARENTAL_LABELS: Record<ParentalMyopiaHistory, string> = {
  none: "Niciunul",
  one: "Un părinte",
  both: "Ambii părinți",
};

const SCENARIO_LABELS: Record<MyopiaControlScenario, string> = {
  none: "Fără control",
  defocus: "Ochelari / lentile cu defocus — prima generație (MiYOSMART, Stellest, MyoCare)",
  defocus_gen2: "Ochelari/lentile cu defocus Generația 2 (MiYOSMART iQ, Stellest 2.0, ZEISS MyoActive)",
  rlrl: "Terapie cu lumină roșie (RLRL)",
  atropine_001: "Atropină 0,01%",
  defocus_rlrl: "Defocus + RLRL",
  defocus_atropine_001: "Defocus + atropină 0,01%",
  orthok: "Ortokeratologie",
};

function getScenarioKpiLabel(
  scenario: MyopiaControlScenario,
  reduction: number | null,
): string {
  const pct = reduction !== null ? ` (−${Math.round(reduction * 100)}%)` : "";
  switch (scenario) {
    case "none":
      return "Fără control";
    case "defocus":
      return `Defocus Gen. 1${pct}`;
    case "defocus_gen2":
      return `Defocus Gen. 2${pct}`;
    case "rlrl":
      return `Terapie RLRL${pct}`;
    case "atropine_001":
      return `Atropină 0,01%${pct}`;
    case "defocus_rlrl":
      return `Defocus + RLRL${pct}`;
    case "defocus_atropine_001":
      return `Defocus + atropină 0,01%${pct}`;
    case "orthok":
      return "Ortokeratologie";
  }
}

const SCENARIO_ORDER: MyopiaControlScenario[] = [
  "none",
  "defocus",
  "defocus_gen2",
  "rlrl",
  "atropine_001",
  "defocus_rlrl",
  "defocus_atropine_001",
  "orthok",
];

interface EyeRxInputState {
  seMode: "rx" | "direct";
  sph: string;
  cyl: string;
  directSe: string;
  notice: string | null;
}

interface EyeValidationResult {
  eye: EyeKey;
  se: number | null;
  errors: string[];
  eligibilityNotes: string[];
  canSimulate: boolean;
}

interface SimulationStepRow {
  stepLabel: string;
  startAge: number;
  endAge: number;
  durationYears: number;
  bandLabel: string;
  baseRate: number;
  parentalAdj: number;
  uncontrolledAnnualRate: number;
  treatedAnnualRate: number | null;
  uncontrolledSeEnd: number;
  treatedSeEnd: number | null;
}

interface SingleEyeSimulation {
  eye: EyeKey;
  startAge: number;
  startSe: number;
  endUncontrolledSe: number;
  endTreatedSe: number | null;
  hasTreatedCurve: boolean;
  reduction: number | null;
  pointsByAge: Map<number, { uncontrolledSe: number; treatedSe?: number }>;
  steps: SimulationStepRow[];
}

interface CombinedChartPoint {
  age: number;
  ageLabel: string;
  odUncontrolledSe?: number;
  odTreatedSe?: number;
  osUncontrolledSe?: number;
  osTreatedSe?: number;
}

interface MyopiaTrajectorySimulatorProps {
  record: MedicalRecord;
  medicalRecords?: MedicalRecord[];
  activePrescriptionIndex?: number | null;
  isArchiveLoaded?: boolean;
  darkMode?: boolean;
}

function decodeCharCodes(codes: number[]): string {
  return String.fromCharCode(...codes);
}

function parseLocaleDecimal(raw: string): number {
  const normalized = raw.trim().replace(",", ".");
  if (!normalized || normalized === "-" || normalized === "+") return NaN;
  return Number(normalized);
}

function roundAgePrecision(age: number): number {
  const rounded2 = Math.round(age * 100) / 100;
  if (age < 17 && rounded2 >= 17) {
    return Math.min(16.999, Math.floor(age * 1000) / 1000);
  }
  return rounded2;
}

function formatAgeDecimalDisplay(age: number): string {
  if (age < 17 && Math.round(age * 100) / 100 >= 17) {
    return (Math.min(16.999, Math.floor(age * 1000) / 1000)).toFixed(3);
  }
  return age.toFixed(2);
}

function computeExactYearsAndMonths(
  birthDate?: string,
  fallbackAge?: number,
): { years: number; months: number; decimalAge: number } | null {
  if (birthDate) {
    const trimmed = birthDate.trim();
    const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    const birth = isoMatch
      ? new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]))
      : new Date(trimmed);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (!isNaN(birth.getTime()) && birth <= today) {
      let years = today.getFullYear() - birth.getFullYear();
      let months = today.getMonth() - birth.getMonth();
      if (today.getDate() < birth.getDate()) {
        months -= 1;
      }
      if (months < 0) {
        years -= 1;
        months += 12;
      }
      if (years >= 0 && years <= 120) {
        const decimalAge = roundAgePrecision(years + months / 12);
        return { years, months, decimalAge };
      }
    }
  }
  if (typeof fallbackAge === "number" && Number.isFinite(fallbackAge) && fallbackAge >= 0) {
    const years = Math.floor(fallbackAge);
    const months = Math.min(11, Math.max(0, Math.round((fallbackAge - years) * 12)));
    const decimalAge = roundAgePrecision(fallbackAge);
    return { years, months, decimalAge };
  }
  return null;
}

type EyePrefillResult = {
  sphStr: string;
  cylStr: string;
  se: number;
  transposedFromPlusCyl: boolean;
  sourceLabel: string;
};

interface PreviousDioptersLookupResult {
  od: EyePrefillResult | null;
  os: EyePrefillResult | null;
  dateLabel: string;
  lensType?: string;
}

function extractEyeRxForPrefill(
  primary?: { sph?: string; cyl?: string },
  cyclo?: { sph?: string; cyl?: string },
  nonCyclo?: { sph?: string; cyl?: string },
): EyePrefillResult | null {
  const hasPrimary = !!(primary?.sph || "").trim();
  const hasCyclo = !hasPrimary && !!(cyclo?.sph || "").trim();
  const hasNonCyclo = !hasPrimary && !hasCyclo && !!(nonCyclo?.sph || "").trim();
  const eye = hasPrimary ? primary : hasCyclo ? cyclo : hasNonCyclo ? nonCyclo : undefined;
  if (!eye) return null;

  const rawSph = (eye.sph || "").trim();
  if (!rawSph) return null;
  const sph = parseLocaleDecimal(rawSph);
  if (!Number.isFinite(sph)) return null;

  const rawCyl = (eye.cyl || "").trim();
  const cylVal = rawCyl ? parseLocaleDecimal(rawCyl) : 0;
  if (!Number.isFinite(cylVal)) return null;

  let finalSph = sph;
  let finalCyl = cylVal;
  let transposedFromPlusCyl = false;
  if (finalCyl > 0) {
    finalSph = sph + finalCyl;
    finalCyl = -finalCyl;
    transposedFromPlusCyl = true;
  }
  const se = Math.round((finalSph + finalCyl / 2) * 100) / 100;
  return {
    sphStr: finalSph.toFixed(2),
    cylStr: finalCyl.toFixed(2),
    se,
    transposedFromPlusCyl,
    sourceLabel: hasPrimary
      ? "rețetă"
      : hasCyclo
        ? "cicloplegie"
        : "refracție fără cicloplegie",
  };
}

function normalizeMatchWords(text?: string | null): string[] {
  if (!text) return [];
  return String(text)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

function areNamesMatching(a?: string | null, b?: string | null): boolean {
  const wA = normalizeMatchWords(a);
  const wB = normalizeMatchWords(b);
  if (wA.length === 0 || wB.length === 0) return false;
  return wA.join(" ") === wB.join(" ");
}

function normalizeBirthDateKey(dateStr?: string | null): string {
  if (!dateStr) return "";
  const cleaned = String(dateStr).trim().replace(/[./]/g, "-");
  const parts = cleaned.split("-");
  if (parts.length === 3) {
    if (parts[0].length === 4) {
      return `${parts[2].padStart(2, "0")}-${parts[1].padStart(2, "0")}-${parts[0]}`;
    }
    return `${parts[0].padStart(2, "0")}-${parts[1].padStart(2, "0")}-${parts[2]}`;
  }
  return cleaned;
}

function areBirthDatesCompatible(a?: string | null, b?: string | null): boolean {
  const na = normalizeBirthDateKey(a);
  const nb = normalizeBirthDateKey(b);
  if (!na || !nb) return true;
  return na === nb;
}

function doesRecordBelongToSamePatient(
  candidate: MedicalRecord,
  current: MedicalRecord,
): boolean {
  if (!candidate || candidate.id === current.id) return false;
  if (!areBirthDatesCompatible(candidate.patientBirthDate, current.patientBirthDate)) {
    return false;
  }
  const candCnp = (candidate.patientCnp || "").trim();
  const curCnp = (current.patientCnp || "").trim();
  if (candCnp && curCnp) {
    return candCnp === curCnp;
  }
  const candPhone = (candidate.patientPhone || "").replace(/\D/g, "");
  const curPhone = (current.patientPhone || "").replace(/\D/g, "");
  if (candPhone.length >= 6 && curPhone.length >= 6 && candPhone === curPhone) {
    return areNamesMatching(candidate.patientName, current.patientName);
  }
  return areNamesMatching(candidate.patientName, current.patientName);
}

function matchScenarioFromLensType(lensType?: string): MyopiaControlScenario | null {
  const lt = (lensType || "").toLowerCase();
  if (!lt) return null;
  if (
    lt.includes("miyosmart iq") ||
    lt.includes("stellest 2.0") ||
    lt.includes("myoactive")
  ) {
    return "defocus_gen2";
  }
  if (
    lt.includes("miyosmart") ||
    lt.includes("stellest") ||
    lt.includes("myocare") ||
    lt.includes("optim kids") ||
    lt.includes("miogen")
  ) {
    return "defocus";
  }
  return null;
}

function findPreviousVisitDioptersInMemory(
  currentRecord: MedicalRecord,
  recordsPool: MedicalRecord[],
  activePrescriptionIndex: number | null | undefined,
  needOd: boolean,
  needOs: boolean,
): PreviousDioptersLookupResult | null {
  if (!needOd && !needOs) return null;

  // 1. Check currentRecord.prescriptionHistory (0 Firestore reads)
  const histList = Array.isArray(currentRecord.prescriptionHistory)
    ? currentRecord.prescriptionHistory
    : [];
  const currentVisitDateMs =
    activePrescriptionIndex !== null &&
    activePrescriptionIndex !== undefined &&
    activePrescriptionIndex >= 0 &&
    histList[activePrescriptionIndex]?.date
      ? new Date(histList[activePrescriptionIndex].date).getTime()
      : null;

  const otherHistEntries = histList
    .map((item, idx) => ({
      item,
      idx,
      time: item?.date ? new Date(item.date).getTime() : 0,
      od: extractEyeRxForPrefill(item?.od, item?.cycloplegia?.od, item?.nonCycloplegic?.od),
      os: extractEyeRxForPrefill(item?.os, item?.cycloplegia?.os, item?.nonCycloplegic?.os),
    }))
    .filter(
      (e) =>
        e.idx !== activePrescriptionIndex &&
        ((needOd && e.od !== null) || (needOs && e.os !== null)),
    );

  const earlierHistEntries = otherHistEntries.filter(({ idx, time }) => {
    if (
      activePrescriptionIndex !== null &&
      activePrescriptionIndex !== undefined &&
      activePrescriptionIndex >= 0
    ) {
      if (idx > activePrescriptionIndex) return true;
      if (
        currentVisitDateMs !== null &&
        !isNaN(currentVisitDateMs) &&
        !isNaN(time) &&
        time < currentVisitDateMs
      ) {
        return true;
      }
      return false;
    }
    return true;
  });

  const bestHist = (
    earlierHistEntries.length > 0 ? earlierHistEntries : otherHistEntries
  ).sort((a, b) => (b.time || 0) - (a.time || 0))[0];

  if (bestHist) {
    return {
      od: bestHist.od,
      os: bestHist.os,
      dateLabel: bestHist.item?.date
        ? safeFormatDate(bestHist.item.date, "dd.MM.yyyy", undefined, "fișa anterioară")
        : "fișa anterioară",
      lensType: bestHist.item?.lensType,
    };
  }

  // 2. Check other MedicalRecord documents for the same patient
  const candidates = (recordsPool || [])
    .filter((r) => doesRecordBelongToSamePatient(r, currentRecord))
    .sort((a, b) => {
      const tb = new Date(b.updatedAt || b.createdAt || b.prescriptionHistory?.[0]?.date || 0).getTime();
      const ta = new Date(a.updatedAt || a.createdAt || a.prescriptionHistory?.[0]?.date || 0).getTime();
      return (isNaN(tb) ? 0 : tb) - (isNaN(ta) ? 0 : ta);
    });

  for (const cand of candidates) {
    const topOd = extractEyeRxForPrefill(
      cand.od,
      cand.cycloplegia?.od,
      cand.nonCycloplegic?.od,
    );
    const topOs = extractEyeRxForPrefill(
      cand.os,
      cand.cycloplegia?.os,
      cand.nonCycloplegic?.os,
    );
    if ((needOd && topOd !== null) || (needOs && topOs !== null)) {
      const rawDate = cand.updatedAt || cand.createdAt || cand.prescriptionHistory?.[0]?.date || "";
      return {
        od: topOd,
        os: topOs,
        dateLabel: rawDate
          ? safeFormatDate(rawDate, "dd.MM.yyyy", undefined, "fișa anterioară")
          : "fișa anterioară",
        lensType: cand.lensType,
      };
    }

    const candHist = Array.isArray(cand.prescriptionHistory) ? cand.prescriptionHistory : [];
    const candBestHist = candHist
      .map((item) => ({
        item,
        time: item?.date ? new Date(item.date).getTime() : 0,
        od: extractEyeRxForPrefill(item?.od, item?.cycloplegia?.od, item?.nonCycloplegic?.od),
        os: extractEyeRxForPrefill(item?.os, item?.cycloplegia?.os, item?.nonCycloplegic?.os),
      }))
      .filter((e) => (needOd && e.od !== null) || (needOs && e.os !== null))
      .sort((a, b) => (b.time || 0) - (a.time || 0))[0];

    if (candBestHist) {
      const rawDate = candBestHist.item?.date || cand.updatedAt || cand.createdAt || "";
      return {
        od: candBestHist.od,
        os: candBestHist.os,
        dateLabel: rawDate
          ? safeFormatDate(rawDate, "dd.MM.yyyy", undefined, "fișa anterioară")
          : "fișa anterioară",
        lensType: candBestHist.item?.lensType || cand.lensType,
      };
    }
  }

  return null;
}

function buildInitialEyeState(
  prefill: EyePrefillResult | null,
  fromPreviousDateLabel?: string | null,
): EyeRxInputState {
  if (!prefill) {
    return {
      seMode: "rx",
      sph: "",
      cyl: "0.00",
      directSe: "",
      notice: null,
    };
  }
  if (fromPreviousDateLabel) {
    const transposedNote = prefill.transposedFromPlusCyl
      ? " (cilindrul pozitiv transpus automat)"
      : "";
    return {
      seMode: "rx",
      sph: prefill.sphStr,
      cyl: prefill.cylStr,
      directSe: prefill.se.toFixed(2),
      notice: `Preluat din fișa anterioară (${fromPreviousDateLabel} — ${prefill.sourceLabel})${transposedNote}, deoarece în fișa curentă nu sunt introduse dioptrii.`,
    };
  }
  return {
    seMode: "rx",
    sph: prefill.sphStr,
    cyl: prefill.cylStr,
    directSe: prefill.se.toFixed(2),
    notice: prefill.transposedFromPlusCyl
      ? `Preluat din ${prefill.sourceLabel} (cilindrul pozitiv a fost transpus automat în cilindru minus).`
      : `Preluat automat din fișă (${prefill.sourceLabel}).`,
  };
}

function cloneDefaultParams(): SimulatorModelParams {
  return {
    ageBands: DEFAULT_MODEL_PARAMS.ageBands.map((b) => ({ ...b })),
    parentalAdjustments: { ...DEFAULT_MODEL_PARAMS.parentalAdjustments },
    scenarioReductions: { ...DEFAULT_MODEL_PARAMS.scenarioReductions },
  };
}

function formatDiopter(val: number): string {
  const fixed = val.toFixed(2);
  if (val > 0 && !fixed.startsWith("+")) return `+${fixed} D`;
  return `${fixed} D`;
}

function formatRate(val: number): string {
  const fixed = val.toFixed(2);
  if (val > 0 && !fixed.startsWith("+")) return `+${fixed} D/an`;
  return `${fixed} D/an`;
}

function validateEyeInput(
  eye: EyeKey,
  state: EyeRxInputState,
  ageDecimal: number | null,
  hasValidAge: boolean,
  ageInRange: boolean,
): EyeValidationResult {
  const errors: string[] = [];
  const eligibilityNotes: string[] = [];
  let se: number | null = null;

  if (state.seMode === "direct") {
    if (state.directSe.trim() === "") {
      errors.push(`${eye}: Introduceți echivalentul sferic actual (în dioptrii).`);
    } else {
      const parsed = parseLocaleDecimal(state.directSe);
      if (!Number.isFinite(parsed)) {
        errors.push(`${eye}: Echivalentul sferic introdus nu este un număr valid.`);
      } else if (parsed < -35 || parsed > 20) {
        errors.push(
          `${eye}: Echivalentul sferic este în afara intervalului plauzibil (−35,00 D … +20,00 D).`,
        );
      } else {
        se = Math.round(parsed * 100) / 100;
      }
    }
  } else {
    if (state.sph.trim() === "") {
      errors.push(`${eye}: Introduceți valoarea sferei din rețetă (ex. −2,00 D).`);
    } else {
      const sph = parseLocaleDecimal(state.sph);
      const cyl = state.cyl.trim() === "" ? 0 : parseLocaleDecimal(state.cyl);
      if (!Number.isFinite(sph)) {
        errors.push(`${eye}: Valoarea sferei nu este un număr valid.`);
      } else if (sph < -30 || sph > 20) {
        errors.push(`${eye}: Valoarea sferei este în afara intervalului plauzibil (−30,00 D … +20,00 D).`);
      }
      if (!Number.isFinite(cyl)) {
        errors.push(`${eye}: Valoarea cilindrului nu este un număr valid.`);
      } else if (cyl > 0) {
        errors.push(
          `${eye}: Modelul folosește notația cilindrului minus (cilindru ≤ 0,00 D).`,
        );
      } else if (cyl < -12) {
        errors.push(`${eye}: Valoarea cilindrului este în afara intervalului plauzibil (−12,00 D … 0,00 D).`);
      }
      if (
        Number.isFinite(sph) &&
        sph >= -30 &&
        sph <= 20 &&
        Number.isFinite(cyl) &&
        cyl <= 0 &&
        cyl >= -12
      ) {
        se = Math.round((sph + cyl / 2) * 100) / 100;
      }
    }
  }

  if (se !== null && se > -1.0) {
    eligibilityNotes.push(
      `${eye}: Simularea necesită un echivalent sferic de −1,00 D sau mai miop (valoare actuală: ${formatDiopter(se)}).`,
    );
  }

  const canSimulate =
    errors.length === 0 &&
    eligibilityNotes.length === 0 &&
    se !== null &&
    hasValidAge &&
    ageInRange &&
    ageDecimal !== null;

  return { eye, se, errors, eligibilityNotes, canSimulate };
}

function runEyeSimulation(
  eye: EyeKey,
  startAge: number,
  startSe: number,
  modelParams: SimulatorModelParams,
  parentalHistory: ParentalMyopiaHistory,
  scenario: MyopiaControlScenario,
): SingleEyeSimulation {
  const parentalAdj = modelParams.parentalAdjustments[parentalHistory];
  const hasTreatedCurve = scenario !== "orthok";
  const reduction = hasTreatedCurve ? modelParams.scenarioReductions[scenario] : null;

  const breakpoints: number[] = [startAge];
  let nextInteger = Math.floor(startAge) + 1;
  if (Math.abs(startAge - Math.round(startAge)) < 1e-6) {
    nextInteger = Math.round(startAge) + 1;
  }
  while (nextInteger <= 20) {
    if (nextInteger > startAge + 1e-6) {
      breakpoints.push(nextInteger);
    }
    nextInteger += 1;
  }
  if (breakpoints[breakpoints.length - 1] < 20 - 1e-6) {
    breakpoints.push(20);
  }

  const startAgeRounded = roundAgePrecision(startAge);
  const startSeRounded = Math.round(startSe * 100) / 100;
  const pointsByAge = new Map<number, { uncontrolledSe: number; treatedSe?: number }>();
  pointsByAge.set(startAgeRounded, {
    uncontrolledSe: startSeRounded,
    ...(hasTreatedCurve ? { treatedSe: startSeRounded } : {}),
  });

  const steps: SimulationStepRow[] = [];
  let currentUncontrolledSe = startSe;
  let currentTreatedSe = startSe;

  for (let i = 0; i < breakpoints.length - 1; i += 1) {
    const t0 = breakpoints[i];
    const t1 = breakpoints[i + 1];
    const dt = t1 - t0;
    const midAge = (t0 + t1) / 2;

    const band =
      modelParams.ageBands.find((b) => midAge >= b.minAge && midAge < b.maxAge) ||
      modelParams.ageBands[modelParams.ageBands.length - 1];

    const baseRate = band.baseRatePerYear;
    const uncontrolledAnnualRate = baseRate + parentalAdj;
    currentUncontrolledSe += uncontrolledAnnualRate * dt;

    let treatedAnnualRate: number | null = null;
    if (hasTreatedCurve && reduction !== null) {
      treatedAnnualRate = uncontrolledAnnualRate * (1 - reduction);
      currentTreatedSe += treatedAnnualRate * dt;
    }

    const t0Rounded = i === 0 ? startAgeRounded : Math.round(t0 * 100) / 100;
    const t1Rounded = Math.round(t1 * 100) / 100;
    const isWholeYear = Math.abs(dt - 1) < 1e-4;
    const uncRounded = Math.round(currentUncontrolledSe * 100) / 100;
    const trtRounded = hasTreatedCurve ? Math.round(currentTreatedSe * 100) / 100 : null;

    steps.push({
      stepLabel: isWholeYear
        ? `${Math.round(t0)} → ${Math.round(t1)} ani`
        : `${formatAgeDecimalDisplay(t0Rounded)} → ${formatAgeDecimalDisplay(t1Rounded)} ani`,
      startAge: t0Rounded,
      endAge: t1Rounded,
      durationYears: dt,
      bandLabel: band.label,
      baseRate,
      parentalAdj,
      uncontrolledAnnualRate,
      treatedAnnualRate,
      uncontrolledSeEnd: uncRounded,
      treatedSeEnd: trtRounded,
    });

    pointsByAge.set(t1Rounded, {
      uncontrolledSe: uncRounded,
      ...(trtRounded !== null ? { treatedSe: trtRounded } : {}),
    });
  }

  const endPoint = pointsByAge.get(20);
  return {
    eye,
    startAge: startAgeRounded,
    startSe: startSeRounded,
    endUncontrolledSe: endPoint?.uncontrolledSe ?? startSeRounded,
    endTreatedSe: endPoint?.treatedSe ?? null,
    hasTreatedCurve,
    reduction,
    pointsByAge,
    steps,
  };
}

export const MyopiaTrajectorySimulator: React.FC<MyopiaTrajectorySimulatorProps> = ({
  record,
  medicalRecords = [],
  activePrescriptionIndex = null,
  isArchiveLoaded = false,
  darkMode = false,
}) => {
  const initialAgeData = useMemo(
    () => computeExactYearsAndMonths(record.patientBirthDate, record.patientAge),
    [record.patientBirthDate, record.patientAge],
  );

  const odPrefill = useMemo(
    () => extractEyeRxForPrefill(record.od, record.cycloplegia?.od, record.nonCycloplegic?.od),
    [record.od, record.cycloplegia?.od, record.nonCycloplegic?.od],
  );
  const osPrefill = useMemo(
    () => extractEyeRxForPrefill(record.os, record.cycloplegia?.os, record.nonCycloplegic?.os),
    [record.os, record.cycloplegia?.os, record.nonCycloplegic?.os],
  );

  // Synchronous in-memory fallback (0 Firestore reads) when current visit lacks diopters
  const syncPrevResult = useMemo(
    () =>
      findPreviousVisitDioptersInMemory(
        record,
        medicalRecords,
        activePrescriptionIndex,
        !odPrefill,
        !osPrefill,
      ),
    [record, medicalRecords, activePrescriptionIndex, odPrefill, osPrefill],
  );

  const [asyncPrevResult, setAsyncPrevResult] = useState<PreviousDioptersLookupResult | null>(null);
  const [isSearchingPrevious, setIsSearchingPrevious] = useState(false);
  const [hasCheckedRemoteWithoutMatch, setHasCheckedRemoteWithoutMatch] = useState(false);

  const userEditedEyeRef = useRef<{ OD: boolean; OS: boolean }>({ OD: false, OS: false });
  const userChangedEyeModeRef = useRef(false);
  const userChangedScenarioRef = useRef(false);
  const queriedRecordKeyRef = useRef<string | null>(null);

  const resolvedPrevOd = !odPrefill ? (syncPrevResult?.od || asyncPrevResult?.od || null) : null;
  const resolvedPrevOs = !osPrefill ? (syncPrevResult?.os || asyncPrevResult?.os || null) : null;
  const resolvedPrevDateLabel =
    syncPrevResult?.dateLabel || asyncPrevResult?.dateLabel || "fișa anterioară";

  const [inheritedEyeSource, setInheritedEyeSource] = useState<{
    OD: string | null;
    OS: string | null;
  }>(() => ({
    OD: !odPrefill && syncPrevResult?.od ? syncPrevResult.dateLabel : null,
    OS: !osPrefill && syncPrevResult?.os ? syncPrevResult.dateLabel : null,
  }));

  // Eye selector: OD, OS, or BOTH
  const [eyeMode, setEyeMode] = useState<EyeSelectionMode>(() => {
    const hasOd = Boolean(odPrefill || (!odPrefill && syncPrevResult?.od));
    const hasOs = Boolean(osPrefill || (!osPrefill && syncPrevResult?.os));
    if (hasOd && hasOs) return "BOTH";
    if (hasOs && !hasOd) return "OS";
    return "OD";
  });
  const [activeTableEye, setActiveTableEye] = useState<EyeKey>("OD");

  // Independent state for OD and OS
  const [eyeInputs, setEyeInputs] = useState<Record<EyeKey, EyeRxInputState>>(() => ({
    OD: odPrefill
      ? buildInitialEyeState(odPrefill)
      : buildInitialEyeState(syncPrevResult?.od || null, syncPrevResult?.dateLabel),
    OS: osPrefill
      ? buildInitialEyeState(osPrefill)
      : buildInitialEyeState(syncPrevResult?.os || null, syncPrevResult?.dateLabel),
  }));

  // Age state (years+months vs decimal)
  const [ageInputMode, setAgeInputMode] = useState<"years_months" | "decimal">("years_months");
  const [ageYearsInput, setAgeYearsInput] = useState<string>(() =>
    initialAgeData ? String(initialAgeData.years) : "",
  );
  const [ageMonthsInput, setAgeMonthsInput] = useState<string>(() =>
    initialAgeData ? String(initialAgeData.months) : "0",
  );
  const [ageDecimalInput, setAgeDecimalInput] = useState<string>(() =>
    initialAgeData ? initialAgeData.decimalAge.toFixed(2) : "",
  );

  // History & scenario (auto-match lensType from current or previous patient record when available)
  const [parentalHistory, setParentalHistory] = useState<ParentalMyopiaHistory>("none");
  const [scenario, setScenario] = useState<MyopiaControlScenario>(() => {
    return (
      matchScenarioFromLensType(record.lensType) ||
      matchScenarioFromLensType(syncPrevResult?.lensType) ||
      "defocus"
    );
  });

  // Configurable model parameters (browser-only)
  const [modelParams, setModelParams] = useState<SimulatorModelParams>(() => cloneDefaultParams());
  const [showParamsEditor, setShowParamsEditor] = useState<boolean>(false);

  // Lazy Firestore lookup ONLY while simulator module is open and diopters are missing in both current record and in-memory cache
  useEffect(() => {
    const needOd = !odPrefill && !syncPrevResult?.od;
    const needOs = !osPrefill && !syncPrevResult?.os;
    if (!needOd && !needOs) return;
    if (isArchiveLoaded) return;

    const queryKey = `${record.id || ""}|${record.patientCnp || ""}|${record.patientPhone || ""}|${record.patientName || ""}`;
    if (queriedRecordKeyRef.current === queryKey) return;
    queriedRecordKeyRef.current = queryKey;

    let cancelled = false;

    const runLazyLookup = async () => {
      setIsSearchingPrevious(true);
      setHasCheckedRemoteWithoutMatch(false);
      try {
        const docsMap = new Map<string, MedicalRecord>();
        const tryFindInCollected = (): PreviousDioptersLookupResult | null =>
          findPreviousVisitDioptersInMemory(
            record,
            Array.from(docsMap.values()),
            activePrescriptionIndex,
            needOd,
            needOs,
          );

        let found: PreviousDioptersLookupResult | null = null;
        const cnp = (record.patientCnp || "").trim();
        if (cnp) {
          const snap = await getDocs(
            query(collection(db, "medicalRecords"), where("patientCnp", "==", cnp), limit(10)),
          ).catch(() => null);
          snap?.forEach((d) => docsMap.set(d.id, { id: d.id, ...d.data() } as MedicalRecord));
          found = tryFindInCollected();
        }

        const phone = (record.patientPhone || "").trim();
        if (!found && !cancelled && phone) {
          const snap = await getDocs(
            query(collection(db, "medicalRecords"), where("patientPhone", "==", phone), limit(10)),
          ).catch(() => null);
          snap?.forEach((d) => docsMap.set(d.id, { id: d.id, ...d.data() } as MedicalRecord));
          found = tryFindInCollected();
        }

        const name = (record.patientName || "").trim();
        if (!found && !cancelled && name) {
          const snap = await getDocs(
            query(collection(db, "medicalRecords"), where("patientName", "==", name), limit(10)),
          ).catch(() => null);
          snap?.forEach((d) => docsMap.set(d.id, { id: d.id, ...d.data() } as MedicalRecord));
          found = tryFindInCollected();
        }

        if (cancelled) return;

        if (found) {
          setAsyncPrevResult(found);
          setEyeInputs((prev) => {
            const next = { ...prev };
            if (needOd && found?.od && !userEditedEyeRef.current.OD) {
              next.OD = buildInitialEyeState(found.od, found.dateLabel);
            }
            if (needOs && found?.os && !userEditedEyeRef.current.OS) {
              next.OS = buildInitialEyeState(found.os, found.dateLabel);
            }
            return next;
          });
          setInheritedEyeSource((prev) => ({
            OD: needOd && found?.od && !userEditedEyeRef.current.OD ? found.dateLabel : prev.OD,
            OS: needOs && found?.os && !userEditedEyeRef.current.OS ? found.dateLabel : prev.OS,
          }));
          if (!userChangedEyeModeRef.current) {
            const hasOd = Boolean(odPrefill || syncPrevResult?.od || found.od);
            const hasOs = Boolean(osPrefill || syncPrevResult?.os || found.os);
            if (hasOd && hasOs) setEyeMode("BOTH");
            else if (hasOs && !hasOd) setEyeMode("OS");
            else if (hasOd) setEyeMode("OD");
          }
          if (!record.lensType && found.lensType && !userChangedScenarioRef.current) {
            const matched = matchScenarioFromLensType(found.lensType);
            if (matched) setScenario(matched);
          }
        } else {
          setHasCheckedRemoteWithoutMatch(true);
        }
      } catch (err) {
        console.warn("Lazy lookup for previous myopia diopters failed:", err);
      } finally {
        if (!cancelled) {
          setIsSearchingPrevious(false);
        }
      }
    };

    runLazyLookup();
    return () => {
      cancelled = true;
    };
  }, [
    record,
    activePrescriptionIndex,
    odPrefill,
    osPrefill,
    syncPrevResult,
    isArchiveLoaded,
  ]);

  const handleSwitchAgeMode = (nextMode: "years_months" | "decimal") => {
    if (nextMode === ageInputMode) return;
    if (nextMode === "decimal") {
      const y = parseLocaleDecimal(ageYearsInput);
      const m = ageMonthsInput.trim() === "" ? 0 : parseLocaleDecimal(ageMonthsInput);
      if (Number.isFinite(y) && Number.isFinite(m) && y >= 0 && m >= 0 && m <= 11) {
        const dec = Math.round((y + m / 12) * 100) / 100;
        setAgeDecimalInput(dec.toFixed(2));
      }
    } else {
      const dec = parseLocaleDecimal(ageDecimalInput);
      if (Number.isFinite(dec) && dec >= 0) {
        let y = Math.floor(dec);
        let m = Math.round((dec - y) * 12);
        if (m === 12) {
          if (dec < 17 && y === 16) {
            m = 11;
          } else {
            y += 1;
            m = 0;
          }
        }
        setAgeYearsInput(String(y));
        setAgeMonthsInput(String(m));
      }
    }
    setAgeInputMode(nextMode);
  };

  const updateEyeField = (
    eye: EyeKey,
    patch: Partial<EyeRxInputState>,
    markManualEdit = true,
  ) => {
    if (markManualEdit) {
      userEditedEyeRef.current[eye] = true;
      setInheritedEyeSource((prev) =>
        prev[eye] !== null ? { ...prev, [eye]: null } : prev,
      );
    }
    setEyeInputs((prev) => ({
      ...prev,
      [eye]: { ...prev[eye], ...patch },
    }));
  };

  const handleSwitchEyeSeMode = (eye: EyeKey, nextMode: "rx" | "direct") => {
    const current = eyeInputs[eye];
    if (nextMode === current.seMode) return;
    if (nextMode === "direct") {
      const sph = parseLocaleDecimal(current.sph);
      const cyl = current.cyl.trim() === "" ? 0 : parseLocaleDecimal(current.cyl);
      if (Number.isFinite(sph) && Number.isFinite(cyl) && cyl <= 0) {
        updateEyeField(eye, { seMode: nextMode, directSe: (sph + cyl / 2).toFixed(2) }, false);
        return;
      }
    } else {
      const se = parseLocaleDecimal(current.directSe);
      if (Number.isFinite(se) && current.sph.trim() === "") {
        updateEyeField(eye, { seMode: nextMode, sph: se.toFixed(2), cyl: "0.00" }, false);
        return;
      }
    }
    updateEyeField(eye, { seMode: nextMode }, false);
  };

  const reloadEyeFromRecord = (eye: EyeKey) => {
    const currentPrefill = eye === "OD" ? odPrefill : osPrefill;
    if (currentPrefill) {
      userEditedEyeRef.current[eye] = false;
      setInheritedEyeSource((prev) => ({ ...prev, [eye]: null }));
      updateEyeField(eye, buildInitialEyeState(currentPrefill), false);
      return;
    }
    const prevPrefill = eye === "OD" ? resolvedPrevOd : resolvedPrevOs;
    if (prevPrefill) {
      userEditedEyeRef.current[eye] = false;
      setInheritedEyeSource((prev) => ({ ...prev, [eye]: resolvedPrevDateLabel }));
      updateEyeField(eye, buildInitialEyeState(prevPrefill, resolvedPrevDateLabel), false);
    }
  };

  const resetAgeFromRecord = () => {
    if (!initialAgeData) return;
    setAgeYearsInput(String(initialAgeData.years));
    setAgeMonthsInput(String(initialAgeData.months));
    setAgeDecimalInput(initialAgeData.decimalAge.toFixed(2));
  };

  // Validate shared age + params + active eyes
  const validation = useMemo(() => {
    const ageErrors: string[] = [];
    const ageEligibilityNotes: string[] = [];
    const paramErrors: string[] = [];

    let ageDecimal: number | null = null;
    if (ageInputMode === "years_months") {
      if (ageYearsInput.trim() === "") {
        ageErrors.push("Introduceți vârsta copilului (ani).");
      } else {
        const y = parseLocaleDecimal(ageYearsInput);
        const m = ageMonthsInput.trim() === "" ? 0 : parseLocaleDecimal(ageMonthsInput);
        if (!Number.isFinite(y) || !Number.isInteger(y)) {
          ageErrors.push("Anii trebuie să fie un număr întreg valid.");
        } else if (!Number.isFinite(m) || !Number.isInteger(m) || m < 0 || m > 11) {
          ageErrors.push("Lunile trebuie să fie un număr întreg între 0 și 11.");
        } else if (y < 0 || y > 120) {
          ageErrors.push("Vârsta introdusă este imposibilă (interval valid general: 0–120 ani).");
        } else {
          ageDecimal = Math.round((y + m / 12) * 10000) / 10000;
        }
      }
    } else {
      if (ageDecimalInput.trim() === "") {
        ageErrors.push("Introduceți vârsta zecimală a copilului.");
      } else {
        const dec = parseLocaleDecimal(ageDecimalInput);
        if (!Number.isFinite(dec)) {
          ageErrors.push("Vârsta zecimală introdusă nu este un număr valid.");
        } else if (dec < 0 || dec > 120) {
          ageErrors.push("Vârsta introdusă este imposibilă (interval valid general: 0–120 ani).");
        } else {
          ageDecimal = Math.round(dec * 10000) / 10000;
        }
      }
    }

    const ageInRange = ageDecimal !== null && ageDecimal >= 3 && ageDecimal < 17;
    if (ageDecimal !== null && !ageInRange) {
      ageEligibilityNotes.push(
        `Vârsta trebuie să fie între 3 ani și sub 17 ani (inclusiv 16 ani până la 17 ani fără o zi; valoarea curentă: ${formatAgeDecimalDisplay(ageDecimal)} ani).`,
      );
    }

    for (const band of modelParams.ageBands) {
      if (!Number.isFinite(band.baseRatePerYear) || band.baseRatePerYear > 0 || band.baseRatePerYear < -5) {
        paramErrors.push(`Rata de bază pentru intervalul ${band.label} trebuie să fie între −5,00 și 0,00 D/an.`);
      }
    }
    const parentalAdjVal = modelParams.parentalAdjustments[parentalHistory];
    if (!Number.isFinite(parentalAdjVal) || parentalAdjVal > 0 || parentalAdjVal < -3) {
      paramErrors.push("Ajustarea familială trebuie să fie între −3,00 și 0,00 D/an.");
    }
    if (scenario !== "orthok") {
      const redVal = modelParams.scenarioReductions[scenario];
      if (!Number.isFinite(redVal) || redVal < 0 || redVal > 1) {
        paramErrors.push("Reducerea scenariului trebuie să fie între 0% și 100%.");
      }
    }

    const hasValidAge = ageErrors.length === 0 && ageDecimal !== null;
    const odVal = validateEyeInput("OD", eyeInputs.OD, ageDecimal, hasValidAge, ageInRange);
    const osVal = validateEyeInput("OS", eyeInputs.OS, ageDecimal, hasValidAge, ageInRange);

    const activeEyes: EyeKey[] =
      eyeMode === "BOTH" ? ["OD", "OS"] : eyeMode === "OD" ? ["OD"] : ["OS"];

    const activeValidations = activeEyes.map((e) => (e === "OD" ? odVal : osVal));
    const activeErrors = [
      ...ageErrors,
      ...paramErrors,
      ...activeValidations.flatMap((v) => v.errors),
    ];
    const activeEligibilityNotes = [
      ...ageEligibilityNotes,
      ...activeValidations.flatMap((v) => v.eligibilityNotes),
    ];

    const canRunOd =
      paramErrors.length === 0 && activeEyes.includes("OD") && odVal.canSimulate;
    const canRunOs =
      paramErrors.length === 0 && activeEyes.includes("OS") && osVal.canSimulate;

    return {
      ageDecimal,
      hasValidAge,
      ageInRange,
      od: odVal,
      os: osVal,
      activeErrors,
      activeEligibilityNotes,
      canRunOd,
      canRunOs,
      hasAnySimulation: canRunOd || canRunOs,
    };
  }, [
    ageInputMode,
    ageYearsInput,
    ageMonthsInput,
    ageDecimalInput,
    eyeInputs,
    eyeMode,
    modelParams,
    parentalHistory,
    scenario,
  ]);

  const simulation = useMemo(() => {
    if (!validation.hasAnySimulation || validation.ageDecimal === null) {
      return null;
    }

    const odSim =
      validation.canRunOd && validation.od.se !== null
        ? runEyeSimulation(
            "OD",
            validation.ageDecimal,
            validation.od.se,
            modelParams,
            parentalHistory,
            scenario,
          )
        : null;

    const osSim =
      validation.canRunOs && validation.os.se !== null
        ? runEyeSimulation(
            "OS",
            validation.ageDecimal,
            validation.os.se,
            modelParams,
            parentalHistory,
            scenario,
          )
        : null;

    const allAges = Array.from(
      new Set<number>([
        ...(odSim ? Array.from(odSim.pointsByAge.keys()) : []),
        ...(osSim ? Array.from(osSim.pointsByAge.keys()) : []),
      ]),
    ).sort((a, b) => a - b);

    const chartPoints: CombinedChartPoint[] = allAges.map((age) => {
      const odPt = odSim?.pointsByAge.get(age);
      const osPt = osSim?.pointsByAge.get(age);
      return {
        age,
        ageLabel: Number.isInteger(age) ? `${age} ani` : `${formatAgeDecimalDisplay(age)} ani`,
        ...(odPt ? { odUncontrolledSe: odPt.uncontrolledSe } : {}),
        ...(odPt?.treatedSe !== undefined ? { odTreatedSe: odPt.treatedSe } : {}),
        ...(osPt ? { osUncontrolledSe: osPt.uncontrolledSe } : {}),
        ...(osPt?.treatedSe !== undefined ? { osTreatedSe: osPt.treatedSe } : {}),
      };
    });

    const allValues: number[] = [];
    chartPoints.forEach((p) => {
      if (p.odUncontrolledSe !== undefined) allValues.push(p.odUncontrolledSe);
      if (p.odTreatedSe !== undefined) allValues.push(p.odTreatedSe);
      if (p.osUncontrolledSe !== undefined) allValues.push(p.osUncontrolledSe);
      if (p.osTreatedSe !== undefined) allValues.push(p.osTreatedSe);
    });

    const mostMyopic = allValues.length > 0 ? Math.min(...allValues) : -6;
    const leastMyopic = allValues.length > 0 ? Math.max(...allValues) : -1;
    const yMin = Math.floor((mostMyopic - 0.75) * 2) / 2;
    const yMax = Math.min(0, Math.ceil((leastMyopic + 0.5) * 2) / 2);

    const startAge = roundAgePrecision(validation.ageDecimal);
    const hasTreatedCurve = scenario !== "orthok";
    const showTreatedSeries = hasTreatedCurve && scenario !== "none";
    const reduction = hasTreatedCurve ? modelParams.scenarioReductions[scenario] : null;

    return {
      startAge,
      odSim,
      osSim,
      hasTreatedCurve,
      showTreatedSeries,
      reduction,
      chartPoints,
      yDomain: [yMin, yMax] as [number, number],
    };
  }, [validation, modelParams, parentalHistory, scenario]);

  const effectiveTableSim = useMemo(() => {
    if (!simulation) return null;
    if (simulation.odSim && simulation.osSim) {
      return activeTableEye === "OS" ? simulation.osSim : simulation.odSim;
    }
    return simulation.odSim || simulation.osSim;
  }, [simulation, activeTableEye]);

  const cardSurface = darkMode
    ? "bg-slate-900/80 border-slate-800 text-slate-100"
    : "bg-white border-slate-200 text-slate-900";
  const subtleSurface = darkMode
    ? "bg-slate-950/50 border-slate-800"
    : "bg-slate-50/90 border-slate-200/80";
  const inputSurface = darkMode
    ? "bg-slate-900 border-slate-700 text-slate-100 focus:border-blue-500"
    : "bg-white border-slate-300 text-slate-900 focus:border-blue-500";
  const labelText = darkMode ? "text-slate-300" : "text-slate-700";
  const mutedText = darkMode ? "text-slate-400" : "text-slate-500";

  const renderEyeInputSection = (eye: EyeKey) => {
    const state = eyeInputs[eye];
    const val = eye === "OD" ? validation.od : validation.os;
    const prefill = eye === "OD" ? odPrefill : osPrefill;
    const prevPrefill = eye === "OD" ? resolvedPrevOd : resolvedPrevOs;
    const isInherited = inheritedEyeSource[eye] !== null;
    const isOd = eye === "OD";
    const eyeTitle = isOd ? "OD (Ochi Drept)" : "OS (Ochi Stâng)";
    const accentText = isOd
      ? "text-blue-600 dark:text-blue-400"
      : "text-emerald-600 dark:text-emerald-400";

    const sphParsed = parseLocaleDecimal(state.sph);
    const cylParsed = state.cyl.trim() === "" ? 0 : parseLocaleDecimal(state.cyl);
    const formulaValid =
      state.seMode === "rx" &&
      state.sph.trim() !== "" &&
      Number.isFinite(sphParsed) &&
      Number.isFinite(cylParsed) &&
      cylParsed <= 0;

    return (
      <div
        key={eye}
        className={`p-3.5 rounded-xl border space-y-2.5 ${subtleSurface}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={`text-xs font-bold ${accentText}`}>{eyeTitle}</span>
          <div
            className={`inline-flex p-0.5 rounded-lg border ${
              darkMode ? "bg-slate-900 border-slate-800" : "bg-slate-100 border-slate-200"
            }`}
          >
            <button
              type="button"
              onClick={() => handleSwitchEyeSeMode(eye, "rx")}
              className={`px-2 py-0.5 text-[11px] font-semibold rounded-md transition-colors cursor-pointer ${
                state.seMode === "rx"
                  ? darkMode
                    ? "bg-slate-800 text-white"
                    : "bg-white text-slate-900 shadow-xs"
                  : mutedText
              }`}
            >
              Rețetă (calcul automat SE)
            </button>
            <button
              type="button"
              onClick={() => handleSwitchEyeSeMode(eye, "direct")}
              className={`px-2 py-0.5 text-[11px] font-semibold rounded-md transition-colors cursor-pointer ${
                state.seMode === "direct"
                  ? darkMode
                    ? "bg-slate-800 text-white"
                    : "bg-white text-slate-900 shadow-xs"
                  : mutedText
              }`}
            >
              SE Direct
            </button>
          </div>
        </div>

        {state.seMode === "rx" ? (
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <span className={`block text-[11px] mb-1 ${mutedText}`}>Sferă {eye} (D)</span>
              <input
                type="text"
                inputMode="decimal"
                value={state.sph}
                onChange={(e) =>
                  updateEyeField(eye, {
                    sph: e.target.value.replace(/[^0-9.,+-]/g, ""),
                    notice: null,
                  })
                }
                placeholder="ex: -2.00"
                className={`w-full px-3 py-2 rounded-xl border text-sm font-semibold font-mono tabular-nums outline-none focus:ring-1 focus:ring-blue-500 ${inputSurface}`}
              />
            </div>
            <div>
              <span className={`block text-[11px] mb-1 ${mutedText}`}>Cilindru minus {eye} (D)</span>
              <input
                type="text"
                inputMode="decimal"
                value={state.cyl}
                onChange={(e) =>
                  updateEyeField(eye, {
                    cyl: e.target.value.replace(/[^0-9.,+-]/g, ""),
                    notice: null,
                  })
                }
                placeholder="ex: -0.50"
                className={`w-full px-3 py-2 rounded-xl border text-sm font-semibold font-mono tabular-nums outline-none focus:ring-1 focus:ring-blue-500 ${inputSurface}`}
              />
            </div>
          </div>
        ) : (
          <div>
            <span className={`block text-[11px] mb-1 ${mutedText}`}>
              Echivalent sferic direct {eye} (valoare negativă pentru miopie)
            </span>
            <input
              type="text"
              inputMode="decimal"
              value={state.directSe}
              onChange={(e) =>
                updateEyeField(eye, {
                  directSe: e.target.value.replace(/[^0-9.,+-]/g, ""),
                  notice: null,
                })
              }
              placeholder="ex: -2.25"
              className={`w-full px-3 py-2 rounded-xl border text-sm font-semibold font-mono tabular-nums outline-none focus:ring-1 focus:ring-blue-500 ${inputSurface}`}
            />
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className={`font-mono tabular-nums font-bold ${accentText}`}>
            {val.se !== null
              ? formulaValid
                ? `SE ${eye} automat = ${formatDiopter(val.se)} (${sphParsed.toFixed(2)} + (${cylParsed.toFixed(2)} / 2))`
                : `SE ${eye} = ${formatDiopter(val.se)}`
              : `SE ${eye} nedeterminat`}
          </span>
          {prefill ? (
            <button
              type="button"
              onClick={() => reloadEyeFromRecord(eye)}
              className={`${accentText} hover:underline font-medium cursor-pointer`}
            >
              Preia din fișă ({formatDiopter(prefill.se)})
            </button>
          ) : prevPrefill ? (
            <button
              type="button"
              onClick={() => reloadEyeFromRecord(eye)}
              className="text-amber-600 dark:text-amber-400 hover:underline font-medium cursor-pointer"
            >
              Preia din fișa anterioară ({formatDiopter(prevPrefill.se)})
            </button>
          ) : null}
        </div>

        {state.notice && (
          <p
            className={`text-[11px] leading-snug ${
              isInherited
                ? "text-amber-700 dark:text-amber-300 font-medium"
                : mutedText
            }`}
          >
            {state.notice}
          </p>
        )}
      </div>
    );
  };

  const renderedEyes: EyeKey[] =
    eyeMode === "BOTH" ? ["OD", "OS"] : eyeMode === "OD" ? ["OD"] : ["OS"];

  const activeInheritedEyes = renderedEyes.filter(
    (eye) => inheritedEyeSource[eye] !== null,
  );
  const activeInheritedDateLabel =
    activeInheritedEyes
      .map((eye) => inheritedEyeSource[eye])
      .find((d): d is string => Boolean(d)) || resolvedPrevDateLabel;

  return (
    <div className="space-y-6">
      {/* Header & Non-Clinical Disclaimer */}
      <div className={`p-5 rounded-2xl border ${cardSurface}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1 max-w-3xl">
            <h3 className="text-lg font-bold tracking-tight flex items-center gap-2">
              <TrendingUp className="w-5 h-5 text-blue-600 dark:text-blue-400 shrink-0" />
              <span>Simulator educațional al traiectoriei miopiei</span>
            </h3>
            <div className={`flex flex-wrap items-center gap-2 text-xs ${mutedText}`}>
              <span>Model educațional în browser până la 20 ani</span>
              <span aria-hidden="true">·</span>
              <span>Calcul automat SE (S + C/2) pentru OD și OS</span>
              <span aria-hidden="true">·</span>
              <span>Fără stocare sau transmitere de date</span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowParamsEditor((prev) => !prev)}
            className={`px-3.5 py-2 rounded-xl border text-xs font-semibold flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              showParamsEditor
                ? "bg-blue-600 text-white border-blue-600"
                : darkMode
                  ? "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
                  : "bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100"
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>{showParamsEditor ? "Ascunde parametrii modelului" : "Parametri & metodă de calcul"}</span>
          </button>
        </div>

        <div
          className={`mt-4 p-3.5 rounded-xl border text-xs leading-relaxed flex items-start gap-2.5 ${
            darkMode
              ? "bg-amber-950/30 border-amber-800/60 text-amber-200"
              : "bg-amber-50 border-amber-200 text-amber-900"
          }`}
          role="note"
        >
          <Info className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
          <p className="font-medium">
            Simulare educațională bazată pe parametri publicați; nu reprezintă prognostic clinic
            individual, diagnostic sau recomandare de tratament. Rezultatele trebuie interpretate
            de un specialist.
          </p>
        </div>
      </div>

      {/* Main Two-Zone Sandbox Layout: Controls + Chart */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Controls Column */}
        <div className={`xl:col-span-4 p-5 rounded-2xl border space-y-5 ${cardSurface}`}>
          {/* 1. Age Input */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label className={`text-xs font-bold ${labelText}`}>
                Vârsta actuală a copilului (3 ani – &lt; 17 ani)
              </label>
              <div
                className={`inline-flex p-0.5 rounded-lg border ${
                  darkMode ? "bg-slate-950 border-slate-800" : "bg-slate-100 border-slate-200"
                }`}
              >
                <button
                  type="button"
                  onClick={() => handleSwitchAgeMode("years_months")}
                  className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-colors cursor-pointer ${
                    ageInputMode === "years_months"
                      ? darkMode
                        ? "bg-slate-800 text-white"
                        : "bg-white text-slate-900 shadow-xs"
                      : mutedText
                  }`}
                >
                  Ani & luni
                </button>
                <button
                  type="button"
                  onClick={() => handleSwitchAgeMode("decimal")}
                  className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-colors cursor-pointer ${
                    ageInputMode === "decimal"
                      ? darkMode
                        ? "bg-slate-800 text-white"
                        : "bg-white text-slate-900 shadow-xs"
                      : mutedText
                  }`}
                >
                  Zecimal
                </button>
              </div>
            </div>

            {ageInputMode === "years_months" ? (
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <span className={`block text-[11px] mb-1 ${mutedText}`}>Ani</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={ageYearsInput}
                    onChange={(e) => setAgeYearsInput(e.target.value.replace(/[^\d]/g, ""))}
                    placeholder="ex: 8"
                    className={`w-full px-3 py-2 rounded-xl border text-sm font-semibold font-mono tabular-nums outline-none focus:ring-1 focus:ring-blue-500 ${inputSurface}`}
                  />
                </div>
                <div>
                  <span className={`block text-[11px] mb-1 ${mutedText}`}>Luni (0–11)</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={ageMonthsInput}
                    onChange={(e) => setAgeMonthsInput(e.target.value.replace(/[^\d]/g, ""))}
                    placeholder="ex: 6"
                    className={`w-full px-3 py-2 rounded-xl border text-sm font-semibold font-mono tabular-nums outline-none focus:ring-1 focus:ring-blue-500 ${inputSurface}`}
                  />
                </div>
              </div>
            ) : (
              <div>
                <span className={`block text-[11px] mb-1 ${mutedText}`}>Vârstă zecimală (ani)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={ageDecimalInput}
                  onChange={(e) =>
                    setAgeDecimalInput(e.target.value.replace(/[^0-9.,]/g, ""))
                  }
                  placeholder="ex: 8.50"
                  className={`w-full px-3 py-2 rounded-xl border text-sm font-semibold font-mono tabular-nums outline-none focus:ring-1 focus:ring-blue-500 ${inputSurface}`}
                />
              </div>
            )}

            <div className={`flex items-center justify-between text-[11px] ${mutedText}`}>
              <span className="font-mono tabular-nums">
                {validation.ageDecimal !== null
                  ? `Vârstă calculată: ${formatAgeDecimalDisplay(validation.ageDecimal)} ani`
                  : "Introduceți vârsta"}
              </span>
              {initialAgeData && (
                <button
                  type="button"
                  onClick={resetAgeFromRecord}
                  className="text-blue-600 dark:text-blue-400 hover:underline font-medium cursor-pointer"
                >
                  Preia din fișă ({initialAgeData.years}a {initialAgeData.months}l)
                </button>
              )}
            </div>
          </div>

          {/* 2. Eye Selection (OD / OS / Ambii ochi) & Auto-calculated SE */}
          <div className={`pt-4 border-t ${darkMode ? "border-slate-800" : "border-slate-200"} space-y-3`}>
            <div className="space-y-1.5">
              <label className={`block text-xs font-bold ${labelText}`}>
                Ochi analizat & echivalent sferic (OD / OS)
              </label>
              <div
                className={`grid grid-cols-3 gap-1 p-1 rounded-xl border ${
                  darkMode ? "bg-slate-950 border-slate-800" : "bg-slate-100 border-slate-200"
                }`}
              >
                {(
                  [
                    { key: "OD", label: "OD (Drept)" },
                    { key: "OS", label: "OS (Stâng)" },
                    { key: "BOTH", label: "Ambii (OD+OS)" },
                  ] as { key: EyeSelectionMode; label: string }[]
                ).map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => {
                      userChangedEyeModeRef.current = true;
                      setEyeMode(item.key);
                    }}
                    className={`py-1.5 px-2 rounded-lg text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
                      eyeMode === item.key
                        ? "bg-blue-600 text-white shadow-xs"
                        : darkMode
                          ? "text-slate-400 hover:text-slate-200"
                          : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-3">
              {renderedEyes.map((eye) => renderEyeInputSection(eye))}
            </div>
          </div>

          {/* 3. Parental Myopia History */}
          <div className={`pt-4 border-t ${darkMode ? "border-slate-800" : "border-slate-200"} space-y-2`}>
            <label className={`block text-xs font-bold ${labelText}`}>
              Miopie la părinți
            </label>
            <div className="grid grid-cols-3 gap-1.5">
              {(["none", "one", "both"] as ParentalMyopiaHistory[]).map((key) => {
                const active = parentalHistory === key;
                const adj = modelParams.parentalAdjustments[key];
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setParentalHistory(key)}
                    className={`p-2 rounded-xl border text-left transition-colors cursor-pointer ${
                      active
                        ? "bg-blue-600 border-blue-600 text-white"
                        : darkMode
                          ? "bg-slate-950/60 border-slate-800 text-slate-300 hover:border-slate-700"
                          : "bg-slate-50 border-slate-200 text-slate-700 hover:border-slate-300"
                    }`}
                  >
                    <div className="text-xs font-semibold leading-tight">
                      {PARENTAL_LABELS[key]}
                    </div>
                    <div
                      className={`text-[11px] font-mono tabular-nums mt-0.5 ${
                        active ? "text-blue-100" : mutedText
                      }`}
                    >
                      {formatRate(adj)}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4. Intervention Scenario */}
          <div className={`pt-4 border-t ${darkMode ? "border-slate-800" : "border-slate-200"} space-y-2`}>
            <label
              htmlFor="myopia-sim-scenario"
              className={`block text-xs font-bold ${labelText}`}
            >
              Scenariu comparat cu evoluția fără control
            </label>
            <select
              id="myopia-sim-scenario"
              value={scenario}
              onChange={(e) => {
                userChangedScenarioRef.current = true;
                setScenario(e.target.value as MyopiaControlScenario);
              }}
              className={`w-full px-3 py-2.5 rounded-xl border text-sm font-semibold outline-none focus:ring-1 focus:ring-blue-500 ${inputSurface}`}
            >
              {SCENARIO_ORDER.map((sc) => (
                <option key={sc} value={sc}>
                  {sc === "orthok"
                    ? `${SCENARIO_LABELS[sc]} (fără coeficient dioptric)`
                    : `${SCENARIO_LABELS[sc]} (−${Math.round(modelParams.scenarioReductions[sc] * 100)}%)`}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Visualization & Results Column */}
        <div className="xl:col-span-8 space-y-6">
          {/* Lazy lookup status & Previous-Visit Diopters Specification */}
          {isSearchingPrevious && (
            <div
              className={`p-3.5 rounded-2xl border text-xs flex items-center gap-2.5 ${
                darkMode
                  ? "bg-blue-950/30 border-blue-800/60 text-blue-200"
                  : "bg-blue-50 border-blue-200 text-blue-900"
              }`}
              role="status"
            >
              <Loader2 className="w-4 h-4 animate-spin shrink-0 text-blue-600 dark:text-blue-400" />
              <span className="font-medium">
                În fișa curentă nu sunt introduse dioptrii — se caută ultima consultație anterioară a pacientului...
              </span>
            </div>
          )}

          {activeInheritedEyes.length > 0 && (
            <div
              className={`p-4 rounded-2xl border text-xs leading-relaxed flex items-start gap-3 ${
                darkMode
                  ? "bg-amber-950/30 border-amber-700/70 text-amber-100"
                  : "bg-amber-50 border-amber-300 text-amber-950"
              }`}
              role="status"
            >
              <History className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-bold">
                  Grafic realizat cu dioptriile din fișa anterioară ({activeInheritedDateLabel})
                </p>
                <p>
                  Deoarece în fișa curentă nu sunt introduse dioptrii pentru{" "}
                  <strong>
                    {activeInheritedEyes.length === 2
                      ? "ambii ochi (OD și OS)"
                      : activeInheritedEyes[0]}
                  </strong>
                  , simulatorul a preluat automat valorile din ultima fișă anterioară disponibilă (
                  {activeInheritedDateLabel}).
                </p>
              </div>
            </div>
          )}

          {/* Validation / Eligibility Messages */}
          {(validation.activeErrors.length > 0 || validation.activeEligibilityNotes.length > 0) && (
            <div className={`p-5 rounded-2xl border space-y-3 ${cardSurface}`}>
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-2">
                  <h4 className="text-sm font-bold">
                    {validation.hasAnySimulation
                      ? "Notă pentru unul dintre ochii selectați"
                      : "Simularea nu este disponibilă pentru datele curente"}
                  </h4>
                  <ul className="text-xs space-y-1.5 list-disc pl-4 leading-relaxed">
                    {validation.activeErrors.map((err, i) => (
                      <li key={`err-${i}`} className="text-red-600 dark:text-red-400 font-medium">
                        {err}
                      </li>
                    ))}
                    {validation.activeEligibilityNotes.map((note, i) => (
                      <li key={`elig-${i}`} className={labelText}>
                        {note}
                      </li>
                    ))}
                  </ul>
                  {hasCheckedRemoteWithoutMatch && !odPrefill && !osPrefill && (
                    <p className={`text-xs font-medium ${mutedText}`}>
                      Nu s-au găsit dioptrii nici în fișele anterioare ale acestui pacient.
                    </p>
                  )}
                  <p className={`text-xs ${mutedText}`}>
                    Câmpurile rămân editabile: ajustați vârsta (3 ani – sub 17 ani, inclusiv 16 ani
                    până la 17 ani fără o zi) și echivalentul sferic (≤ −1,00 D) pentru a afișa
                    graficul și tabelul până la 20 de ani.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Orthokeratology Notice & Separate Observational Study Reference */}
          {scenario === "orthok" && (
            <div className="space-y-4">
              <div
                className={`p-4 rounded-2xl border text-xs leading-relaxed flex items-start gap-3 ${
                  darkMode
                    ? "bg-slate-900 border-amber-700/70 text-slate-200"
                    : "bg-amber-50/70 border-amber-300 text-slate-800"
                }`}
                role="status"
              >
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="font-bold">
                    Ortokeratologie — coeficient dioptric: null (nu se aplică procent de reducere)
                  </p>
                  <p>
                    Pentru ortokeratologie nu se aplică niciun procent de reducere asupra traiectoriei
                    dioptrice (coeficientul este păstrat <code className="font-mono font-semibold">null</code>).
                    Graficul și tabelul de mai jos afișează exclusiv traiectoria fără control ca referință.
                  </p>
                </div>
              </div>

              <div className={`p-4 rounded-2xl border text-xs leading-relaxed space-y-3 ${cardSurface}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-bold">
                    <BookOpen className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                    <span>Studiu observațional separat: Ortokeratologie vs. DIMS (valori medii de grup)</span>
                  </div>
                  <span
                    data-nosnippet=""
                    className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold ${subtleSurface} ${mutedText}`}
                  >
                    {decodeCharCodes([
                      68,117,114,97,116,259,58,32,49,50,32,108,117,110,105,32,183,32,83,117,114,115,259,58,32,76,117,111,32,101,116,32,97,108,46,32,50,48,50,53,32,40,77,121,111,112,105,97,46,119,101,98,115,105,116,101,41
                    ])}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className={`p-3 rounded-xl border ${subtleSurface}`}>
                    <div className={`text-[11px] ${mutedText}`}>
                      Ortokeratologie · schimbare medie a refracției la 12 luni
                    </div>
                    <div className="text-base font-bold font-mono tabular-nums mt-0.5">
                      −0,346 D
                    </div>
                  </div>
                  <div className={`p-3 rounded-xl border ${subtleSurface}`}>
                    <div className={`text-[11px] ${mutedText}`}>
                      DIMS · schimbare medie a refracției la 12 luni
                    </div>
                    <div className="text-base font-bold font-mono tabular-nums mt-0.5">
                      −0,229 D
                    </div>
                  </div>
                </div>

                <div className={`space-y-1.5 ${labelText}`}>
                  <p>
                    <strong>Context metodologic:</strong> Diferența dintre grupul de ortokeratologie
                    și grupul DIMS <strong>nu a fost semnificativă statistic</strong>, iar copiii din
                    grupul de ortokeratologie purtaseră lentilele în noaptea dinaintea măsurării.
                  </p>
                  <p className="font-semibold text-amber-700 dark:text-amber-300">
                    Avertisment: Aceste valori reprezintă exclusiv medii de grup din studiul
                    observațional și nu sunt transformate în procent de eficacitate. Ele nu constituie
                    un coeficient dioptric de încetinire a miopiei și nu reprezintă o predicție
                    individuală pentru acest pacient.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Chart & KPIs when simulation is valid */}
          {simulation && (
            <>
              <div className={`p-5 rounded-2xl border space-y-5 ${cardSurface}`}>
                {/* KPI Summary Cards */}
                <div
                  className={`grid gap-3 ${
                    simulation.odSim && simulation.osSim
                      ? "grid-cols-1 md:grid-cols-2"
                      : "grid-cols-1"
                  }`}
                >
                  {[simulation.odSim, simulation.osSim]
                    .filter((s): s is SingleEyeSimulation => s !== null)
                    .map((eyeSim) => (
                      <div
                        key={eyeSim.eye}
                        className={`p-3.5 rounded-xl border space-y-2 ${subtleSurface}`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={`text-xs font-bold ${
                              eyeSim.eye === "OD"
                                ? "text-blue-600 dark:text-blue-400"
                                : "text-emerald-600 dark:text-emerald-400"
                            }`}
                          >
                            {eyeSim.eye === "OD" ? "OD · Ochi Drept" : "OS · Ochi Stâng"}
                          </span>
                          <span className={`text-[11px] font-mono tabular-nums ${mutedText}`}>
                            Inițial ({formatAgeDecimalDisplay(simulation.startAge)} ani):{" "}
                            <strong className={labelText}>
                              {formatDiopter(eyeSim.startSe)}
                            </strong>
                            {inheritedEyeSource[eyeSim.eye] && (
                              <span className="font-sans font-semibold text-amber-600 dark:text-amber-400 ml-1">
                                (fișă ant. · {inheritedEyeSource[eyeSim.eye]})
                              </span>
                            )}
                          </span>
                        </div>
                        <div className="space-y-1.5 pt-1">
                          <div className="flex items-center justify-between gap-3">
                            <div className={`text-xs ${mutedText} min-w-0 truncate`}>
                              20 ani · Fără control
                            </div>
                            <div className="text-base font-bold font-mono tabular-nums text-red-600 dark:text-red-400 shrink-0">
                              {formatDiopter(eyeSim.endUncontrolledSe)}
                            </div>
                          </div>
                          <div className="flex items-center justify-between gap-3">
                            <div
                              className={`text-xs ${mutedText} min-w-0 truncate`}
                              title={`20 ani · ${SCENARIO_LABELS[scenario]}`}
                            >
                              20 ani · {getScenarioKpiLabel(scenario, simulation.reduction)}
                            </div>
                            {eyeSim.hasTreatedCurve && eyeSim.endTreatedSe !== null ? (
                              <div
                                className={`text-base font-bold font-mono tabular-nums shrink-0 ${
                                  scenario === "none"
                                    ? "text-red-600 dark:text-red-400"
                                    : eyeSim.eye === "OD"
                                      ? "text-blue-600 dark:text-blue-400"
                                      : "text-emerald-600 dark:text-emerald-400"
                                }`}
                              >
                                {formatDiopter(eyeSim.endTreatedSe)}
                              </div>
                            ) : (
                              <div
                                className={`text-[11px] font-semibold shrink-0 whitespace-nowrap ${mutedText}`}
                                title="Coeficient null (referință fără control)"
                              >
                                Coeficient null (referință)
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                </div>

                {/* Legend */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-4">
                    {simulation.odSim && (
                      <>
                        <span className="inline-flex items-center gap-2 font-semibold">
                          <span className="w-4 h-0.5 bg-red-600 inline-block" />
                          <span>OD Fără control</span>
                        </span>
                        {simulation.showTreatedSeries && (
                          <span className="inline-flex items-center gap-2 font-semibold">
                            <span className="w-4 h-0.5 bg-blue-600 inline-block" />
                            <span>
                              OD {SCENARIO_LABELS[scenario]} (−{Math.round((simulation.reduction ?? 0) * 100)}%)
                            </span>
                          </span>
                        )}
                      </>
                    )}
                    {simulation.osSim && (
                      <>
                        <span className="inline-flex items-center gap-2 font-semibold">
                          <span
                            className={
                              simulation.odSim
                                ? "w-4 h-0.5 border-t-2 border-dashed border-red-600 inline-block"
                                : "w-4 h-0.5 bg-red-600 inline-block"
                            }
                          />
                          <span>OS Fără control</span>
                        </span>
                        {simulation.showTreatedSeries && (
                          <span className="inline-flex items-center gap-2 font-semibold">
                            <span
                              className={
                                simulation.odSim
                                  ? "w-4 h-0.5 border-t-2 border-dashed border-emerald-600 inline-block"
                                  : "w-4 h-0.5 bg-emerald-600 inline-block"
                              }
                            />
                            <span>
                              OS {SCENARIO_LABELS[scenario]} (−{Math.round((simulation.reduction ?? 0) * 100)}%)
                            </span>
                          </span>
                        )}
                      </>
                    )}
                  </div>
                  <span className={mutedText}>
                    Axa Y orientată cu valorile mai miopice în sus
                  </span>
                </div>

                {/* Recharts Trajectory Graph */}
                <div className="w-full h-[380px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart
                      data={simulation.chartPoints}
                      margin={{ top: 28, right: 32, left: 16, bottom: 24 }}
                    >
                      <CartesianGrid
                        strokeDasharray="3 3"
                        stroke={darkMode ? "#1e293b" : "#e2e8f0"}
                      />
                      <XAxis
                        dataKey="age"
                        type="number"
                        domain={[simulation.startAge, 20]}
                        tickFormatter={(val) => `${Number(val).toFixed(0)}`}
                        stroke={darkMode ? "#94a3b8" : "#64748b"}
                        tick={{ fontSize: 12 }}
                      >
                        <Label
                          value="Vârsta (ani)"
                          position="insideBottom"
                          offset={-14}
                          style={{
                            fill: darkMode ? "#cbd5e1" : "#334155",
                            fontSize: 12,
                            fontWeight: 600,
                          }}
                        />
                      </XAxis>
                      <YAxis
                        domain={simulation.yDomain}
                        reversed={true}
                        tickFormatter={(val) => `${Number(val).toFixed(1)} D`}
                        stroke={darkMode ? "#94a3b8" : "#64748b"}
                        tick={{ fontSize: 12 }}
                        width={64}
                      >
                        <Label
                          value="Echivalent sferic (D)"
                          angle={-90}
                          position="insideLeft"
                          offset={-4}
                          style={{
                            fill: darkMode ? "#cbd5e1" : "#334155",
                            fontSize: 12,
                            fontWeight: 600,
                            textAnchor: "middle",
                          }}
                        />
                      </YAxis>
                      <Tooltip
                        contentStyle={{
                          backgroundColor: darkMode ? "#0f172a" : "#ffffff",
                          borderColor: darkMode ? "#334155" : "#cbd5e1",
                          borderRadius: "12px",
                          fontSize: "12px",
                          color: darkMode ? "#f8fafc" : "#0f172a",
                        }}
                        labelFormatter={(ageVal) => `Vârsta: ${formatAgeDecimalDisplay(Number(ageVal))} ani`}
                        formatter={(value: any, name: string) => {
                          const labelMap: Record<string, string> = {
                            odUncontrolledSe: "OD Fără control",
                            odTreatedSe: `OD ${SCENARIO_LABELS[scenario]}`,
                            osUncontrolledSe: "OS Fără control",
                            osTreatedSe: `OS ${SCENARIO_LABELS[scenario]}`,
                          };
                          return [`${Number(value).toFixed(2)} D`, labelMap[name] || name];
                        }}
                      />

                      {/* OD Lines */}
                      {simulation.odSim && (
                        <Line
                          type="monotone"
                          dataKey="odUncontrolledSe"
                          name="odUncontrolledSe"
                          stroke="#dc2626"
                          strokeWidth={2.5}
                          dot={{ r: 3, fill: "#dc2626" }}
                          activeDot={{ r: 5 }}
                          isAnimationActive={false}
                        />
                      )}
                      {simulation.odSim && simulation.showTreatedSeries && (
                        <Line
                          type="monotone"
                          dataKey="odTreatedSe"
                          name="odTreatedSe"
                          stroke="#2563eb"
                          strokeWidth={2.5}
                          dot={{ r: 3, fill: "#2563eb" }}
                          activeDot={{ r: 5 }}
                          isAnimationActive={false}
                        />
                      )}

                      {/* OS Lines */}
                      {simulation.osSim && (
                        <Line
                          type="monotone"
                          dataKey="osUncontrolledSe"
                          name="osUncontrolledSe"
                          stroke="#dc2626"
                          strokeWidth={2.5}
                          strokeDasharray={simulation.odSim ? "6 4" : undefined}
                          dot={{ r: 3, fill: "#dc2626" }}
                          activeDot={{ r: 5 }}
                          isAnimationActive={false}
                        />
                      )}
                      {simulation.osSim && simulation.showTreatedSeries && (
                        <Line
                          type="monotone"
                          dataKey="osTreatedSe"
                          name="osTreatedSe"
                          stroke="#059669"
                          strokeWidth={2.5}
                          strokeDasharray={simulation.odSim ? "6 4" : undefined}
                          dot={{ r: 3, fill: "#059669" }}
                          activeDot={{ r: 5 }}
                          isAnimationActive={false}
                        />
                      )}

                      {/* Initial & Age-20 Markers for OD */}
                      {simulation.odSim && (
                        <>
                          <ReferenceDot
                            x={simulation.odSim.startAge}
                            y={simulation.odSim.startSe}
                            r={5.5}
                            fill={simulation.showTreatedSeries ? "#2563eb" : "#dc2626"}
                            stroke="#ffffff"
                            strokeWidth={2}
                          >
                            <Label
                              value={`OD inițial: ${simulation.odSim.startSe.toFixed(2)} D`}
                              position="top"
                              style={{
                                fill: simulation.showTreatedSeries ? "#2563eb" : "#dc2626",
                                fontSize: 11,
                                fontWeight: 700,
                              }}
                            />
                          </ReferenceDot>
                          <ReferenceDot
                            x={20}
                            y={simulation.odSim.endUncontrolledSe}
                            r={5.5}
                            fill="#dc2626"
                            stroke="#ffffff"
                            strokeWidth={2}
                          >
                            <Label
                              value={`OD 20a: ${simulation.odSim.endUncontrolledSe.toFixed(2)} D`}
                              position="left"
                              style={{
                                fill: "#dc2626",
                                fontSize: 11,
                                fontWeight: 700,
                              }}
                            />
                          </ReferenceDot>
                          {simulation.showTreatedSeries &&
                            simulation.odSim.endTreatedSe !== null && (
                              <ReferenceDot
                                x={20}
                                y={simulation.odSim.endTreatedSe}
                                r={5.5}
                                fill="#2563eb"
                                stroke="#ffffff"
                                strokeWidth={2}
                              >
                                <Label
                                  value={`OD 20a (sc): ${simulation.odSim.endTreatedSe.toFixed(2)} D`}
                                  position="left"
                                  style={{
                                    fill: "#2563eb",
                                    fontSize: 11,
                                    fontWeight: 700,
                                  }}
                                />
                              </ReferenceDot>
                            )}
                        </>
                      )}

                      {/* Initial & Age-20 Markers for OS */}
                      {simulation.osSim && (
                        <>
                          <ReferenceDot
                            x={simulation.osSim.startAge}
                            y={simulation.osSim.startSe}
                            r={5}
                            fill={simulation.showTreatedSeries ? "#059669" : "#dc2626"}
                            stroke="#ffffff"
                            strokeWidth={2}
                          >
                            <Label
                              value={`OS inițial: ${simulation.osSim.startSe.toFixed(2)} D`}
                              position={
                                simulation.odSim &&
                                Math.abs(simulation.odSim.startSe - simulation.osSim.startSe) < 0.4
                                  ? "bottom"
                                  : "top"
                              }
                              style={{
                                fill: simulation.showTreatedSeries ? "#059669" : "#dc2626",
                                fontSize: 11,
                                fontWeight: 700,
                              }}
                            />
                          </ReferenceDot>
                          <ReferenceDot
                            x={20}
                            y={simulation.osSim.endUncontrolledSe}
                            r={5}
                            fill="#dc2626"
                            stroke="#ffffff"
                            strokeWidth={2}
                          >
                            <Label
                              value={`OS 20a: ${simulation.osSim.endUncontrolledSe.toFixed(2)} D`}
                              position="left"
                              dy={
                                simulation.odSim &&
                                Math.abs(
                                  simulation.odSim.endUncontrolledSe -
                                    simulation.osSim.endUncontrolledSe,
                                ) < 0.4
                                  ? 14
                                  : 0
                              }
                              style={{
                                fill: "#dc2626",
                                fontSize: 11,
                                fontWeight: 700,
                              }}
                            />
                          </ReferenceDot>
                          {simulation.showTreatedSeries &&
                            simulation.osSim.endTreatedSe !== null && (
                              <ReferenceDot
                                x={20}
                                y={simulation.osSim.endTreatedSe}
                                r={5}
                                fill="#059669"
                                stroke="#ffffff"
                                strokeWidth={2}
                              >
                                <Label
                                  value={`OS 20a (sc): ${simulation.osSim.endTreatedSe.toFixed(2)} D`}
                                  position="left"
                                  dy={
                                    simulation.odSim?.endTreatedSe !== null &&
                                    simulation.odSim?.endTreatedSe !== undefined &&
                                    Math.abs(
                                      simulation.odSim.endTreatedSe -
                                        simulation.osSim.endTreatedSe,
                                    ) < 0.4
                                      ? 14
                                      : 0
                                  }
                                  style={{
                                    fill: "#059669",
                                    fontSize: 11,
                                    fontWeight: 700,
                                  }}
                                />
                              </ReferenceDot>
                            )}
                        </>
                      )}
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>

              {/* Annual / Fractional Step Table */}
              {effectiveTableSim && (
                <div className={`p-5 rounded-2xl border space-y-3 ${cardSurface}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-3">
                      <h4 className="text-sm font-bold">
                        Tabel evoluție pas cu pas ({effectiveTableSim.eye}, până la 20 ani)
                      </h4>
                      {simulation.odSim && simulation.osSim && (
                        <div
                          className={`inline-flex p-0.5 rounded-lg border ${
                            darkMode
                              ? "bg-slate-950 border-slate-800"
                              : "bg-slate-100 border-slate-200"
                          }`}
                        >
                          {(["OD", "OS"] as EyeKey[]).map((eKey) => (
                            <button
                              key={eKey}
                              type="button"
                              onClick={() => setActiveTableEye(eKey)}
                              className={`px-2.5 py-1 text-xs font-bold rounded-md transition-colors cursor-pointer ${
                                effectiveTableSim.eye === eKey
                                  ? eKey === "OD"
                                    ? "bg-blue-600 text-white"
                                    : "bg-emerald-600 text-white"
                                  : mutedText
                              }`}
                            >
                              {eKey}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <span className={`text-xs ${mutedText}`}>
                      {effectiveTableSim.steps.length} intervale simulate
                    </span>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-xs border-collapse font-mono tabular-nums">
                      <thead>
                        <tr
                          className={`border-b text-left font-sans ${
                            darkMode
                              ? "border-slate-800 text-slate-400"
                              : "border-slate-200 text-slate-500"
                          }`}
                        >
                          <th className="py-2 pr-3 font-semibold">Interval vârstă</th>
                          <th className="py-2 pr-3 font-semibold">Durată</th>
                          <th className="py-2 pr-3 font-semibold">Bandă</th>
                          <th className="py-2 pr-3 font-semibold text-right">Rată fără control</th>
                          <th className="py-2 pr-3 font-semibold text-right">SE fără control</th>
                          <th className="py-2 pr-3 font-semibold text-right">Rată scenariu</th>
                          <th className="py-2 font-semibold text-right">SE scenariu</th>
                        </tr>
                      </thead>
                      <tbody>
                        {effectiveTableSim.steps.map((row, idx) => (
                          <tr
                            key={`${effectiveTableSim.eye}-${row.startAge}-${row.endAge}-${idx}`}
                            className={`border-b last:border-b-0 ${
                              darkMode ? "border-slate-800/70" : "border-slate-100"
                            }`}
                          >
                            <td className="py-2 pr-3 font-sans font-medium">{row.stepLabel}</td>
                            <td className="py-2 pr-3">{row.durationYears.toFixed(2)} ani</td>
                            <td className={`py-2 pr-3 font-sans ${mutedText}`}>{row.bandLabel}</td>
                            <td className="py-2 pr-3 text-right text-red-600 dark:text-red-400">
                              {row.uncontrolledAnnualRate.toFixed(2)} D/an
                            </td>
                            <td className="py-2 pr-3 text-right font-semibold text-red-600 dark:text-red-400">
                              {row.uncontrolledSeEnd.toFixed(2)} D
                            </td>
                            <td
                              className={`py-2 pr-3 text-right ${
                                scenario === "none"
                                  ? "text-red-600 dark:text-red-400"
                                  : effectiveTableSim.eye === "OS"
                                    ? "text-emerald-600 dark:text-emerald-400"
                                    : "text-blue-600 dark:text-blue-400"
                              }`}
                            >
                              {row.treatedAnnualRate !== null
                                ? `${row.treatedAnnualRate.toFixed(2)} D/an`
                                : "—"}
                            </td>
                            <td
                              className={`py-2 text-right font-semibold ${
                                scenario === "none"
                                  ? "text-red-600 dark:text-red-400"
                                  : effectiveTableSim.eye === "OS"
                                    ? "text-emerald-600 dark:text-emerald-400"
                                    : "text-blue-600 dark:text-blue-400"
                              }`}
                            >
                              {row.treatedSeEnd !== null
                                ? `${row.treatedSeEnd.toFixed(2)} D`
                                : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Expandable Transparent Model Parameters & Method */}
      {showParamsEditor && (
        <div className={`p-5 rounded-2xl border space-y-5 ${cardSurface}`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h4 className="text-sm font-bold flex items-center gap-2">
                <Calculator className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <span>Parametri model și metodă de calcul (verificabili și ajustabili local)</span>
              </h4>
              <p className={`text-xs mt-0.5 ${mutedText}`}>
                Modificările se aplică imediat în browser și nu sunt transmise sau salvate permanent.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setModelParams(cloneDefaultParams())}
              className={`px-3 py-1.5 rounded-xl border text-xs font-semibold flex items-center gap-1.5 cursor-pointer ${
                darkMode
                  ? "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
                  : "bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100"
              }`}
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Resetează la valorile implicite</span>
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            {/* Age bands */}
            <div className={`p-4 rounded-xl border space-y-3 ${subtleSurface}`}>
              <h5 className="text-xs font-bold">Rate de bază pe intervale de vârstă (D/an)</h5>
              <div className="space-y-2">
                {modelParams.ageBands.map((band, idx) => (
                  <div key={band.id} className="flex items-center justify-between gap-3 text-xs">
                    <span className={labelText}>{band.label}</span>
                    <input
                      type="number"
                      step="0.05"
                      max="0"
                      min="-5"
                      value={band.baseRatePerYear}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setModelParams((prev) => ({
                          ...prev,
                          ageBands: prev.ageBands.map((b, bIdx) =>
                            bIdx === idx
                              ? { ...b, baseRatePerYear: Number.isFinite(val) ? val : 0 }
                              : b,
                          ),
                        }));
                      }}
                      className={`w-24 px-2.5 py-1 rounded-lg border text-right font-mono tabular-nums text-xs ${inputSurface}`}
                    />
                  </div>
                ))}
              </div>
            </div>

            {/* Parental adjustment */}
            <div className={`p-4 rounded-xl border space-y-3 ${subtleSurface}`}>
              <h5 className="text-xs font-bold">Ajustare anuală istoric familial (D/an)</h5>
              <div className="space-y-2">
                {(["none", "one", "both"] as ParentalMyopiaHistory[]).map((key) => (
                  <div key={key} className="flex items-center justify-between gap-3 text-xs">
                    <span className={labelText}>{PARENTAL_LABELS[key]}</span>
                    <input
                      type="number"
                      step="0.05"
                      max="0"
                      min="-3"
                      value={modelParams.parentalAdjustments[key]}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setModelParams((prev) => ({
                          ...prev,
                          parentalAdjustments: {
                            ...prev.parentalAdjustments,
                            [key]: Number.isFinite(val) ? val : 0,
                          },
                        }));
                      }}
                      className={`w-24 px-2.5 py-1 rounded-lg border text-right font-mono tabular-nums text-xs ${inputSurface}`}
                    />
                  </div>
                ))}
              </div>
            </div>

            {/* Scenario reductions */}
            <div className={`p-4 rounded-xl border space-y-3 ${subtleSurface}`}>
              <h5 className="text-xs font-bold">Reducere modelată pe scenariu (%)</h5>
              <div className="space-y-2">
                {(
                  [
                    "none",
                    "defocus",
                    "defocus_gen2",
                    "rlrl",
                    "atropine_001",
                    "defocus_rlrl",
                    "defocus_atropine_001",
                  ] as Exclude<MyopiaControlScenario, "orthok">[]
                ).map((sc) => (
                  <div key={sc} className="flex items-center justify-between gap-3 text-xs">
                    <span className={labelText}>{SCENARIO_LABELS[sc]}</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        step="1"
                        min="0"
                        max="100"
                        value={Math.round(modelParams.scenarioReductions[sc] * 100)}
                        onChange={(e) => {
                          const pct = Number(e.target.value);
                          setModelParams((prev) => ({
                            ...prev,
                            scenarioReductions: {
                              ...prev.scenarioReductions,
                              [sc]: Number.isFinite(pct) ? pct / 100 : 0,
                            },
                          }));
                        }}
                        className={`w-20 px-2.5 py-1 rounded-lg border text-right font-mono tabular-nums text-xs ${inputSurface}`}
                      />
                      <span className={mutedText}>%</span>
                    </div>
                  </div>
                ))}
                <div className={`pt-2 border-t text-[11px] flex items-center justify-between gap-2 ${darkMode ? "border-slate-800" : "border-slate-200"}`}>
                  <span className={labelText}>Ortokeratologie</span>
                  <span className={`font-mono font-semibold ${mutedText}`}>null (fără %)</span>
                </div>
              </div>
            </div>
          </div>

          <div className={`p-3.5 rounded-xl border text-xs leading-relaxed space-y-1 ${subtleSurface}`}>
            <p className="font-semibold">Metoda de calcul:</p>
            <p className="font-mono text-[11px]">
              SE = Sferă + Cilindru / 2 (notație cilindru minus) · Rată fără control(interval) = Rată bază(interval) + Ajustare părinți · Rată tratată = Rată fără control × (1 − Reducere scenariu)
            </p>
            <p className={mutedText}>
              Fiecare an sau fracțiune de an de la vârsta introdusă până la 20 de ani este integrată
              proporțional cu timpul petrecut în fiecare interval de vârstă.
            </p>
          </div>
        </div>
      )}

      {/* Manufacturer-reported clinical data footer for Defocus Gen 1 & Gen 2 */}
      <div className={`p-5 rounded-2xl border space-y-4 ${cardSurface}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
            <h4 className="text-xs font-bold uppercase tracking-wide">
              Date raportate de producători — Ochelari / lentile cu defocus
            </h4>
          </div>
          <span className={`text-[11px] ${mutedText}`}>
            Notă informativă · calculul simulatorului folosește coeficientul scenariului selectat (−60% Gen. 1 / −70% Gen. 2)
          </span>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs leading-relaxed">
          {/* Gen 1 */}
          <div
            className={`p-4 rounded-xl border space-y-2.5 ${
              scenario === "defocus"
                ? darkMode
                  ? "bg-blue-950/30 border-blue-700/70"
                  : "bg-blue-50/50 border-blue-300"
                : subtleSurface
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold">
                Generația 1 (coeficient model: −60%)
              </span>
              {scenario === "defocus" && (
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-blue-600 text-white">
                  Scenariu activ
                </span>
              )}
            </div>
            <div className="space-y-2">
              <div>
                <p className="font-semibold">
                  MiYOSMART (HOYA) · <span className={mutedText}>D.I.M.S.</span>
                </p>
                <p className={labelText}>
                  Încetinește progresia miopiei în medie cu 60% la nivelul dioptriilor (și cu 62%
                  la nivelul alungirii globului ocular). La 21,5% dintre copii, miopia nu a progresat
                  deloc în primii 2 ani.
                </p>
              </div>
              <div>
                <p className="font-semibold">
                  Stellest (Essilor) · <span className={mutedText}>H.A.L.T.</span>
                </p>
                <p className={labelText}>
                  Încetinește progresia miopiei în medie cu 67% (cu aproape 1,00 D mai puțină
                  creștere în 2 ani) atunci când sunt purtate minimum 12 ore pe zi.
                </p>
              </div>
              <div>
                <p className="font-semibold">
                  ZEISS MyoCare (ZEISS) · <span className={mutedText}>C.A.R.E.</span>
                </p>
                <p className={labelText}>
                  Încetinește progresia cu aproximativ 46% în studiile pe 1–2 ani și reduce la
                  aproape jumătate riscul de progresie rapidă (doar ~21% dintre purtători au crescut
                  cu ≥ 0,50 D/an, față de ~40% la lentilele normale).
                </p>
              </div>
            </div>
          </div>

          {/* Gen 2 */}
          <div
            className={`p-4 rounded-xl border space-y-2.5 ${
              scenario === "defocus_gen2"
                ? darkMode
                  ? "bg-blue-950/30 border-blue-700/70"
                  : "bg-blue-50/50 border-blue-300"
                : subtleSurface
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold">
                Generația 2 (coeficient model: −70%)
              </span>
              {scenario === "defocus_gen2" && (
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-blue-600 text-white">
                  Scenariu activ
                </span>
              )}
            </div>
            <div className="space-y-2">
              <div>
                <p className="font-semibold">
                  MiYOSMART iQ (HOYA) · <span className={mutedText}>D.I.M.S. + Triple Enhanced Design (TED)</span>
                </p>
                <p className={labelText}>
                  Oprește progresia miopiei la 9 din 10 copii (90%) pe parcursul primelor 12 luni
                  (eficacitate raportată de peste 100% în medie la nivel de dioptrii).
                </p>
              </div>
              <div>
                <p className="font-semibold">
                  Stellest 2.0 (Essilor) · <span className={mutedText}>H.A.L.T. MAX</span>
                </p>
                <p className={labelText}>
                  Încetinește creșterea globului ocular de 1,88 ori mai mult decât prima generație
                  (care avea o eficacitate medie de 67–71%), reducând progresia cu 0,51 D în doar 6
                  luni față de lentilele standard.
                </p>
              </div>
              <div>
                <p className="font-semibold">
                  ZEISS MyoActive (ZEISS) · <span className={mutedText}>M.O.V.E. (Dynamic Signal Theory)</span>
                </p>
                <p className={labelText}>
                  Încetinește progresia miopiei în medie cu 73% (cu 0,60 D mai puțină progresie la
                  12 luni față de lentilele normale), menținând o creștere oculară 100% similară cu
                  a unui ochi fără miopie.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Simulator Reference Footer (non-indexed) */}
      <div
        data-nosnippet=""
        className={`px-5 py-3.5 rounded-2xl border text-xs flex flex-wrap items-center justify-between gap-3 ${subtleSurface}`}
      >
        <div className="flex items-center gap-2">
          <BookOpen className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
          <span className="font-semibold">
            {decodeCharCodes([65,116,114,105,98,117,105,114,101,32,38,32,115,117,114,115,101,58])}
          </span>
          <span className={labelText}>
            {decodeCharCodes([
              65,120,105,97,108,32,76,101,110,103,116,104,32,76,97,98,32,183,32,77,121,111,112,105,97,46,119,101,98,115,105,116,101
            ])}
          </span>
        </div>
        <div className={`flex flex-wrap items-center gap-2 ${mutedText}`}>
          <span>{decodeCharCodes([73,77,73,32,50,48,50,53])}</span>
          <span aria-hidden="true">·</span>
          <span>
            {decodeCharCodes([
              67,111,99,104,114,97,110,101,32,108,105,118,105,110,103,32,114,101,118,105,101,119,32,50,48,50,53
            ])}
          </span>
          <span aria-hidden="true">·</span>
          <span>{decodeCharCodes([76,117,111,32,101,116,32,97,108,46,32,50,48,50,53])}</span>
        </div>
      </div>
    </div>
  );
};

export default MyopiaTrajectorySimulator;
