import React, { useMemo, useState } from "react";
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
  Info,
  RotateCcw,
  SlidersHorizontal,
  TrendingUp,
} from "lucide-react";
import { MedicalRecord } from "../appConstants";

export type ParentalMyopiaHistory = "none" | "one" | "both";
export type MyopiaControlScenario =
  | "none"
  | "defocus"
  | "rlrl"
  | "atropine_001"
  | "defocus_rlrl"
  | "defocus_atropine_001"
  | "orthok";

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
  defocus: "Ochelari / lentile cu defocus",
  rlrl: "Terapie cu lumină roșie (RLRL)",
  atropine_001: "Atropină 0,01%",
  defocus_rlrl: "Defocus + RLRL",
  defocus_atropine_001: "Defocus + atropină 0,01%",
  orthok: "Ortokeratologie",
};

const SCENARIO_ORDER: MyopiaControlScenario[] = [
  "none",
  "defocus",
  "rlrl",
  "atropine_001",
  "defocus_rlrl",
  "defocus_atropine_001",
  "orthok",
];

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

interface ChartPoint {
  age: number;
  ageLabel: string;
  uncontrolledSe: number;
  treatedSe?: number;
}

interface MyopiaTrajectorySimulatorProps {
  record: MedicalRecord;
  darkMode?: boolean;
}

function parseLocaleDecimal(raw: string): number {
  const normalized = raw.trim().replace(",", ".");
  if (!normalized || normalized === "-" || normalized === "+") return NaN;
  return Number(normalized);
}

function computeExactYearsAndMonths(
  birthDate?: string,
  fallbackAge?: number,
): { years: number; months: number; decimalAge: number } | null {
  if (birthDate) {
    const birth = new Date(birthDate);
    const now = new Date();
    if (!isNaN(birth.getTime()) && birth <= now) {
      let years = now.getFullYear() - birth.getFullYear();
      let months = now.getMonth() - birth.getMonth();
      if (now.getDate() < birth.getDate()) {
        months -= 1;
      }
      if (months < 0) {
        years -= 1;
        months += 12;
      }
      if (years >= 0 && years <= 120) {
        const decimalAge = Math.round((years + months / 12) * 100) / 100;
        return { years, months, decimalAge };
      }
    }
  }
  if (typeof fallbackAge === "number" && Number.isFinite(fallbackAge) && fallbackAge >= 0) {
    const years = Math.floor(fallbackAge);
    const months = Math.min(11, Math.max(0, Math.round((fallbackAge - years) * 12)));
    const decimalAge = Math.round(fallbackAge * 100) / 100;
    return { years, months, decimalAge };
  }
  return null;
}

function extractEyeRxForPrefill(eye?: { sph?: string; cyl?: string }): {
  sphStr: string;
  cylStr: string;
  se: number;
  transposedFromPlusCyl: boolean;
} | null {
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

export const MyopiaTrajectorySimulator: React.FC<MyopiaTrajectorySimulatorProps> = ({
  record,
  darkMode = false,
}) => {
  const initialAgeData = useMemo(
    () => computeExactYearsAndMonths(record.patientBirthDate, record.patientAge),
    [record.patientBirthDate, record.patientAge],
  );

  const odPrefill = useMemo(() => extractEyeRxForPrefill(record.od), [record.od]);
  const osPrefill = useMemo(() => extractEyeRxForPrefill(record.os), [record.os]);
  const defaultEyePrefill = useMemo(() => {
    if (odPrefill && osPrefill) {
      return osPrefill.se < odPrefill.se ? osPrefill : odPrefill;
    }
    return odPrefill || osPrefill;
  }, [odPrefill, osPrefill]);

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

  // Spherical equivalent input (direct vs Rx sphere + minus cylinder)
  const [seInputMode, setSeInputMode] = useState<"direct" | "rx">(() =>
    defaultEyePrefill ? "rx" : "direct",
  );
  const [directSeInput, setDirectSeInput] = useState<string>(() =>
    defaultEyePrefill ? defaultEyePrefill.se.toFixed(2) : "",
  );
  const [rxSphereInput, setRxSphereInput] = useState<string>(() =>
    defaultEyePrefill ? defaultEyePrefill.sphStr : "",
  );
  const [rxCylinderInput, setRxCylinderInput] = useState<string>(() =>
    defaultEyePrefill ? defaultEyePrefill.cylStr : "0.00",
  );
  const [prefillNotice, setPrefillNotice] = useState<string | null>(() =>
    defaultEyePrefill?.transposedFromPlusCyl
      ? "Cilindrul pozitiv din fișă a fost transpus automat în notație cu cilindru minus."
      : null,
  );

  // History & scenario
  const [parentalHistory, setParentalHistory] = useState<ParentalMyopiaHistory>("none");
  const [scenario, setScenario] = useState<MyopiaControlScenario>("defocus");

  // Configurable model parameters (browser-only)
  const [modelParams, setModelParams] = useState<SimulatorModelParams>(() => cloneDefaultParams());
  const [showParamsEditor, setShowParamsEditor] = useState<boolean>(false);

  // Synchronized age mode switching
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
          y += 1;
          m = 0;
        }
        setAgeYearsInput(String(y));
        setAgeMonthsInput(String(m));
      }
    }
    setAgeInputMode(nextMode);
  };

  // Synchronized SE mode switching
  const handleSwitchSeMode = (nextMode: "direct" | "rx") => {
    if (nextMode === seInputMode) return;
    if (nextMode === "direct") {
      const sph = parseLocaleDecimal(rxSphereInput);
      const cyl = rxCylinderInput.trim() === "" ? 0 : parseLocaleDecimal(rxCylinderInput);
      if (Number.isFinite(sph) && Number.isFinite(cyl) && cyl <= 0) {
        setDirectSeInput((sph + cyl / 2).toFixed(2));
      }
    } else {
      const se = parseLocaleDecimal(directSeInput);
      if (Number.isFinite(se) && rxSphereInput.trim() === "") {
        setRxSphereInput(se.toFixed(2));
        setRxCylinderInput("0.00");
      }
    }
    setSeInputMode(nextMode);
  };

  const applyRecordEyePrefill = (eyeLabel: "OD" | "OS") => {
    const src = eyeLabel === "OD" ? odPrefill : osPrefill;
    if (!src) return;
    setRxSphereInput(src.sphStr);
    setRxCylinderInput(src.cylStr);
    setDirectSeInput(src.se.toFixed(2));
    setPrefillNotice(
      src.transposedFromPlusCyl
        ? `Valori preluate pentru ${eyeLabel} (cilindrul pozitiv a fost transpus automat în cilindru minus).`
        : `Valori preluate din fișa curentă (${eyeLabel}).`,
    );
  };

  const resetAgeFromRecord = () => {
    if (!initialAgeData) return;
    setAgeYearsInput(String(initialAgeData.years));
    setAgeMonthsInput(String(initialAgeData.months));
    setAgeDecimalInput(initialAgeData.decimalAge.toFixed(2));
  };

  // Validate inputs cleanly without blocking typing
  const validation = useMemo(() => {
    const errors: string[] = [];
    const eligibilityNotes: string[] = [];

    // 1. Validate age
    let ageDecimal: number | null = null;
    if (ageInputMode === "years_months") {
      if (ageYearsInput.trim() === "") {
        errors.push("Introduceți vârsta copilului (ani).");
      } else {
        const y = parseLocaleDecimal(ageYearsInput);
        const m = ageMonthsInput.trim() === "" ? 0 : parseLocaleDecimal(ageMonthsInput);
        if (!Number.isFinite(y) || !Number.isInteger(y)) {
          errors.push("Anii trebuie să fie un număr întreg valid.");
        } else if (!Number.isFinite(m) || !Number.isInteger(m) || m < 0 || m > 11) {
          errors.push("Lunile trebuie să fie un număr întreg între 0 și 11.");
        } else if (y < 0 || y > 120) {
          errors.push("Vârsta introdusă este imposibilă (interval valid general: 0–120 ani).");
        } else {
          ageDecimal = Math.round((y + m / 12) * 10000) / 10000;
        }
      }
    } else {
      if (ageDecimalInput.trim() === "") {
        errors.push("Introduceți vârsta zecimală a copilului.");
      } else {
        const dec = parseLocaleDecimal(ageDecimalInput);
        if (!Number.isFinite(dec)) {
          errors.push("Vârsta zecimală introdusă nu este un număr valid.");
        } else if (dec < 0 || dec > 120) {
          errors.push("Vârsta introdusă este imposibilă (interval valid general: 0–120 ani).");
        } else {
          ageDecimal = Math.round(dec * 10000) / 10000;
        }
      }
    }

    // 2. Validate spherical equivalent / Rx
    let sphericalEquivalent: number | null = null;
    if (seInputMode === "direct") {
      if (directSeInput.trim() === "") {
        errors.push("Introduceți echivalentul sferic actual (în dioptrii).");
      } else {
        const se = parseLocaleDecimal(directSeInput);
        if (!Number.isFinite(se)) {
          errors.push("Echivalentul sferic introdus nu este un număr valid.");
        } else if (se < -35 || se > 20) {
          errors.push("Echivalentul sferic introdus este în afara intervalului plauzibil (−35,00 D … +20,00 D).");
        } else {
          sphericalEquivalent = Math.round(se * 100) / 100;
        }
      }
    } else {
      if (rxSphereInput.trim() === "") {
        errors.push("Introduceți valoarea sferei din rețetă (ex. −2,00 D).");
      } else {
        const sph = parseLocaleDecimal(rxSphereInput);
        const cyl = rxCylinderInput.trim() === "" ? 0 : parseLocaleDecimal(rxCylinderInput);
        if (!Number.isFinite(sph)) {
          errors.push("Valoarea sferei nu este un număr valid.");
        } else if (sph < -30 || sph > 20) {
          errors.push("Valoarea sferei este în afara intervalului plauzibil (−30,00 D … +20,00 D).");
        }
        if (!Number.isFinite(cyl)) {
          errors.push("Valoarea cilindrului nu este un număr valid.");
        } else if (cyl > 0) {
          errors.push(
            "Modelul folosește notația cilindrului minus (cilindru ≤ 0,00 D). Introduceți o valoare negativă sau 0.",
          );
        } else if (cyl < -12) {
          errors.push("Valoarea cilindrului este în afara intervalului plauzibil (−12,00 D … 0,00 D).");
        }
        if (
          Number.isFinite(sph) &&
          sph >= -30 &&
          sph <= 20 &&
          Number.isFinite(cyl) &&
          cyl <= 0 &&
          cyl >= -12
        ) {
          sphericalEquivalent = Math.round((sph + cyl / 2) * 100) / 100;
        }
      }
    }

    // 3. Model parameter sanity checks
    for (const band of modelParams.ageBands) {
      if (!Number.isFinite(band.baseRatePerYear) || band.baseRatePerYear > 0 || band.baseRatePerYear < -5) {
        errors.push(`Rata de bază pentru intervalul ${band.label} trebuie să fie între −5,00 și 0,00 D/an.`);
      }
    }
    const parentalAdjVal = modelParams.parentalAdjustments[parentalHistory];
    if (!Number.isFinite(parentalAdjVal) || parentalAdjVal > 0 || parentalAdjVal < -3) {
      errors.push("Ajustarea familială trebuie să fie între −3,00 și 0,00 D/an.");
    }
    if (scenario !== "orthok") {
      const redVal = modelParams.scenarioReductions[scenario];
      if (!Number.isFinite(redVal) || redVal < 0 || redVal > 1) {
        errors.push("Reducerea scenariului trebuie să fie între 0% și 100%.");
      }
    }

    // 4. Eligibility criteria (Rule 8): 3 <= age <= 16 AND SE <= -1.00 D
    if (ageDecimal !== null && (ageDecimal < 3 || ageDecimal > 16)) {
      eligibilityNotes.push(
        `Vârsta trebuie să fie între 3 și 16 ani pentru acest model (valoarea curentă: ${ageDecimal.toFixed(2)} ani).`,
      );
    }
    if (sphericalEquivalent !== null && sphericalEquivalent > -1.0) {
      eligibilityNotes.push(
        `Simularea se aplică doar pentru echivalent sferic de −1,00 D sau mai miop (valoarea curentă: ${formatDiopter(sphericalEquivalent)}).`,
      );
    }

    const canSimulate =
      errors.length === 0 &&
      eligibilityNotes.length === 0 &&
      ageDecimal !== null &&
      sphericalEquivalent !== null;

    return {
      errors,
      eligibilityNotes,
      ageDecimal,
      sphericalEquivalent,
      canSimulate,
    };
  }, [
    ageInputMode,
    ageYearsInput,
    ageMonthsInput,
    ageDecimalInput,
    seInputMode,
    directSeInput,
    rxSphereInput,
    rxCylinderInput,
    modelParams,
    parentalHistory,
    scenario,
  ]);

  // Run pure client-side simulation up to age 20
  const simulation = useMemo(() => {
    if (
      !validation.canSimulate ||
      validation.ageDecimal === null ||
      validation.sphericalEquivalent === null
    ) {
      return null;
    }

    const startAge = validation.ageDecimal;
    const startSe = validation.sphericalEquivalent;
    const parentalAdj = modelParams.parentalAdjustments[parentalHistory];
    const hasTreatedCurve = scenario !== "orthok";
    const reduction = hasTreatedCurve ? modelParams.scenarioReductions[scenario] : null;

    // Build exact breakpoints: startAge -> next whole year (if fractional) -> each integer year up to 20,
    // automatically respecting age band boundaries (6, 12, 16, 20 are integers).
    const breakpoints: number[] = [startAge];
    let nextInteger = Math.floor(startAge) + 1;
    // Handle tiny floating point drift if startAge is already exact integer (e.g. 6.0000)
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

    const chartPoints: ChartPoint[] = [
      {
        age: Math.round(startAge * 100) / 100,
        ageLabel: `${startAge.toFixed(2)} ani`,
        uncontrolledSe: Math.round(startSe * 100) / 100,
        ...(hasTreatedCurve ? { treatedSe: Math.round(startSe * 100) / 100 } : {}),
      },
    ];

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
      const uncontrolledDelta = uncontrolledAnnualRate * dt;
      currentUncontrolledSe += uncontrolledDelta;

      let treatedAnnualRate: number | null = null;
      if (hasTreatedCurve && reduction !== null) {
        treatedAnnualRate = uncontrolledAnnualRate * (1 - reduction);
        currentTreatedSe += treatedAnnualRate * dt;
      }

      const t0Rounded = Math.round(t0 * 100) / 100;
      const t1Rounded = Math.round(t1 * 100) / 100;
      const isWholeYear = Math.abs(dt - 1) < 1e-4;

      steps.push({
        stepLabel: isWholeYear
          ? `${Math.round(t0)} → ${Math.round(t1)} ani`
          : `${t0Rounded.toFixed(2)} → ${t1Rounded.toFixed(2)} ani`,
        startAge: t0Rounded,
        endAge: t1Rounded,
        durationYears: dt,
        bandLabel: band.label,
        baseRate,
        parentalAdj,
        uncontrolledAnnualRate,
        treatedAnnualRate,
        uncontrolledSeEnd: Math.round(currentUncontrolledSe * 100) / 100,
        treatedSeEnd: hasTreatedCurve ? Math.round(currentTreatedSe * 100) / 100 : null,
      });

      chartPoints.push({
        age: t1Rounded,
        ageLabel: Number.isInteger(t1Rounded) ? `${t1Rounded} ani` : `${t1Rounded.toFixed(2)} ani`,
        uncontrolledSe: Math.round(currentUncontrolledSe * 100) / 100,
        ...(hasTreatedCurve ? { treatedSe: Math.round(currentTreatedSe * 100) / 100 } : {}),
      });
    }

    const lastPoint = chartPoints[chartPoints.length - 1];
    const allSeValues = chartPoints.flatMap((p) =>
      p.treatedSe !== undefined ? [p.uncontrolledSe, p.treatedSe] : [p.uncontrolledSe],
    );
    const mostMyopic = Math.min(...allSeValues);
    const leastMyopic = Math.max(...allSeValues);
    const yMin = Math.floor((mostMyopic - 0.75) * 2) / 2; // most negative (visually TOP)
    const yMax = Math.min(0, Math.ceil((leastMyopic + 0.5) * 2) / 2); // least negative (visually BOTTOM)

    return {
      startAge: Math.round(startAge * 100) / 100,
      startSe: Math.round(startSe * 100) / 100,
      endUncontrolledSe: lastPoint.uncontrolledSe,
      endTreatedSe: lastPoint.treatedSe ?? null,
      hasTreatedCurve,
      reduction,
      chartPoints,
      steps,
      yDomain: [yMin, yMax] as [number, number],
    };
  }, [validation, modelParams, parentalHistory, scenario]);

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
              <span>Fără stocare sau transmitere de date</span>
              <span aria-hidden="true">·</span>
              <span>Calcul exclusiv orientativ</span>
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
                Vârsta actuală a copilului (3–16 ani)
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
                  ? `Vârstă calculată: ${validation.ageDecimal.toFixed(2)} ani`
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

          {/* 2. Spherical Equivalent / Rx Input */}
          <div className={`pt-4 border-t ${darkMode ? "border-slate-800" : "border-slate-200"} space-y-2.5`}>
            <div className="flex items-center justify-between gap-2">
              <label className={`text-xs font-bold ${labelText}`}>
                Echivalent sferic actual (SE)
              </label>
              <div
                className={`inline-flex p-0.5 rounded-lg border ${
                  darkMode ? "bg-slate-950 border-slate-800" : "bg-slate-100 border-slate-200"
                }`}
              >
                <button
                  type="button"
                  onClick={() => handleSwitchSeMode("rx")}
                  className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-colors cursor-pointer ${
                    seInputMode === "rx"
                      ? darkMode
                        ? "bg-slate-800 text-white"
                        : "bg-white text-slate-900 shadow-xs"
                      : mutedText
                  }`}
                >
                  Rețetă (S + C/2)
                </button>
                <button
                  type="button"
                  onClick={() => handleSwitchSeMode("direct")}
                  className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-colors cursor-pointer ${
                    seInputMode === "direct"
                      ? darkMode
                        ? "bg-slate-800 text-white"
                        : "bg-white text-slate-900 shadow-xs"
                      : mutedText
                  }`}
                >
                  Direct (D)
                </button>
              </div>
            </div>

            {seInputMode === "rx" ? (
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <span className={`block text-[11px] mb-1 ${mutedText}`}>Sferă (D)</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={rxSphereInput}
                    onChange={(e) => {
                      setPrefillNotice(null);
                      setRxSphereInput(e.target.value.replace(/[^0-9.,+-]/g, ""));
                    }}
                    placeholder="ex: -2.00"
                    className={`w-full px-3 py-2 rounded-xl border text-sm font-semibold font-mono tabular-nums outline-none focus:ring-1 focus:ring-blue-500 ${inputSurface}`}
                  />
                </div>
                <div>
                  <span className={`block text-[11px] mb-1 ${mutedText}`}>Cilindru minus (D)</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={rxCylinderInput}
                    onChange={(e) => {
                      setPrefillNotice(null);
                      setRxCylinderInput(e.target.value.replace(/[^0-9.,+-]/g, ""));
                    }}
                    placeholder="ex: -0.50"
                    className={`w-full px-3 py-2 rounded-xl border text-sm font-semibold font-mono tabular-nums outline-none focus:ring-1 focus:ring-blue-500 ${inputSurface}`}
                  />
                </div>
              </div>
            ) : (
              <div>
                <span className={`block text-[11px] mb-1 ${mutedText}`}>
                  Echivalent sferic direct (valoare negativă pentru miopie)
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={directSeInput}
                  onChange={(e) => {
                    setPrefillNotice(null);
                    setDirectSeInput(e.target.value.replace(/[^0-9.,+-]/g, ""));
                  }}
                  placeholder="ex: -2.25"
                  className={`w-full px-3 py-2 rounded-xl border text-sm font-semibold font-mono tabular-nums outline-none focus:ring-1 focus:ring-blue-500 ${inputSurface}`}
                />
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className={`font-mono tabular-nums font-semibold ${labelText}`}>
                {validation.sphericalEquivalent !== null
                  ? `SE = ${formatDiopter(validation.sphericalEquivalent)}`
                  : "SE nedeterminat"}
              </span>
              {(odPrefill || osPrefill) && (
                <div className="flex items-center gap-2">
                  {odPrefill && (
                    <button
                      type="button"
                      onClick={() => applyRecordEyePrefill("OD")}
                      className="text-blue-600 dark:text-blue-400 hover:underline font-medium cursor-pointer"
                    >
                      Preia OD ({formatDiopter(odPrefill.se)})
                    </button>
                  )}
                  {osPrefill && (
                    <button
                      type="button"
                      onClick={() => applyRecordEyePrefill("OS")}
                      className="text-emerald-600 dark:text-emerald-400 hover:underline font-medium cursor-pointer"
                    >
                      Preia OS ({formatDiopter(osPrefill.se)})
                    </button>
                  )}
                </div>
              )}
            </div>

            {prefillNotice && (
              <p className={`text-[11px] ${mutedText}`}>{prefillNotice}</p>
            )}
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
              onChange={(e) => setScenario(e.target.value as MyopiaControlScenario)}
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
          {/* Validation / Eligibility Messages */}
          {(validation.errors.length > 0 || validation.eligibilityNotes.length > 0) && (
            <div className={`p-5 rounded-2xl border space-y-3 ${cardSurface}`}>
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-2">
                  <h4 className="text-sm font-bold">
                    Simularea nu este disponibilă pentru datele curente
                  </h4>
                  <ul className="text-xs space-y-1.5 list-disc pl-4 leading-relaxed">
                    {validation.errors.map((err, i) => (
                      <li key={`err-${i}`} className="text-red-600 dark:text-red-400 font-medium">
                        {err}
                      </li>
                    ))}
                    {validation.eligibilityNotes.map((note, i) => (
                      <li key={`elig-${i}`} className={labelText}>
                        {note}
                      </li>
                    ))}
                  </ul>
                  <p className={`text-xs ${mutedText}`}>
                    Câmpurile rămân editabile: ajustați vârsta (3–16 ani) și echivalentul sferic (≤ −1,00 D) pentru a afișa graficul și tabelul până la 20 de ani.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Orthokeratology Notice */}
          {simulation && scenario === "orthok" && (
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
                  Ortokeratologie — nu există coeficient dioptric configurat în acest model
                </p>
                <p>
                  Acest model nu inventează un procent de reducere a progresiei în dioptrii pentru
                  ortokeratologie (remodelarea corneană modifică refracția măsurată), astfel că
                  scenariul nu poate genera o traiectorie tratată validă. Mai jos este afișată
                  traiectoria fără control ca referință.
                </p>
              </div>
            </div>
          )}

          {/* Chart & KPIs when simulation is valid */}
          {simulation && (
            <>
              <div className={`p-5 rounded-2xl border space-y-5 ${cardSurface}`}>
                {/* KPI Summary Row */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className={`p-3.5 rounded-xl border ${subtleSurface}`}>
                    <div className={`text-xs ${mutedText}`}>
                      Valoare inițială ({simulation.startAge.toFixed(2)} ani)
                    </div>
                    <div className="text-xl font-bold font-mono tabular-nums mt-1">
                      {formatDiopter(simulation.startSe)}
                    </div>
                  </div>
                  <div className={`p-3.5 rounded-xl border ${subtleSurface}`}>
                    <div className={`text-xs ${mutedText}`}>
                      Estimat la 20 ani · Fără control
                    </div>
                    <div className="text-xl font-bold font-mono tabular-nums text-red-600 dark:text-red-400 mt-1">
                      {formatDiopter(simulation.endUncontrolledSe)}
                    </div>
                  </div>
                  <div className={`p-3.5 rounded-xl border ${subtleSurface}`}>
                    <div className={`text-xs ${mutedText}`}>
                      Estimat la 20 ani · {SCENARIO_LABELS[scenario]}
                    </div>
                    {simulation.hasTreatedCurve && simulation.endTreatedSe !== null ? (
                      <div className="text-xl font-bold font-mono tabular-nums text-blue-600 dark:text-blue-400 mt-1">
                        {formatDiopter(simulation.endTreatedSe)}
                      </div>
                    ) : (
                      <div className={`text-sm font-semibold mt-1.5 ${mutedText}`}>
                        Indisponibil (fără coeficient dioptric)
                      </div>
                    )}
                  </div>
                </div>

                {/* Legend */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-4">
                    <span className="inline-flex items-center gap-2 font-semibold">
                      <span className="w-4 h-0.5 bg-red-600 inline-block" />
                      <span>Fără control (referință)</span>
                    </span>
                    {simulation.hasTreatedCurve && (
                      <span className="inline-flex items-center gap-2 font-semibold">
                        <span className="w-4 h-0.5 bg-blue-600 inline-block" />
                        <span>
                          {SCENARIO_LABELS[scenario]} (reducere {Math.round((simulation.reduction ?? 0) * 100)}%)
                        </span>
                      </span>
                    )}
                  </div>
                  <span className={mutedText}>
                    Axa Y orientată cu valorile mai miopice în sus
                  </span>
                </div>

                {/* Recharts Trajectory Graph */}
                <div className="w-full h-[360px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart
                      data={simulation.chartPoints}
                      margin={{ top: 24, right: 32, left: 16, bottom: 24 }}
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
                        labelFormatter={(ageVal) => `Vârsta: ${Number(ageVal).toFixed(2)} ani`}
                        formatter={(value: any, name: string) => [
                          `${Number(value).toFixed(2)} D`,
                          name === "uncontrolledSe"
                            ? "Fără control"
                            : SCENARIO_LABELS[scenario],
                        ]}
                      />
                      <Line
                        type="monotone"
                        dataKey="uncontrolledSe"
                        name="uncontrolledSe"
                        stroke="#dc2626"
                        strokeWidth={2.5}
                        dot={{ r: 3, fill: "#dc2626" }}
                        activeDot={{ r: 5 }}
                        isAnimationActive={false}
                      />
                      {simulation.hasTreatedCurve && (
                        <Line
                          type="monotone"
                          dataKey="treatedSe"
                          name="treatedSe"
                          stroke="#2563eb"
                          strokeWidth={2.5}
                          dot={{ r: 3, fill: "#2563eb" }}
                          activeDot={{ r: 5 }}
                          isAnimationActive={false}
                        />
                      )}

                      {/* Initial Point Marker */}
                      <ReferenceDot
                        x={simulation.startAge}
                        y={simulation.startSe}
                        r={6}
                        fill="#0f172a"
                        stroke="#ffffff"
                        strokeWidth={2}
                      >
                        <Label
                          value={`Inițial: ${simulation.startSe.toFixed(2)} D`}
                          position="top"
                          style={{
                            fill: darkMode ? "#f8fafc" : "#0f172a",
                            fontSize: 11,
                            fontWeight: 700,
                          }}
                        />
                      </ReferenceDot>

                      {/* Age 20 Uncontrolled Endpoint Marker */}
                      <ReferenceDot
                        x={20}
                        y={simulation.endUncontrolledSe}
                        r={6}
                        fill="#dc2626"
                        stroke="#ffffff"
                        strokeWidth={2}
                      >
                        <Label
                          value={`20a: ${simulation.endUncontrolledSe.toFixed(2)} D`}
                          position="left"
                          style={{
                            fill: "#dc2626",
                            fontSize: 11,
                            fontWeight: 700,
                          }}
                        />
                      </ReferenceDot>

                      {/* Age 20 Treated Endpoint Marker */}
                      {simulation.hasTreatedCurve &&
                        simulation.endTreatedSe !== null &&
                        scenario !== "none" && (
                          <ReferenceDot
                            x={20}
                            y={simulation.endTreatedSe}
                            r={6}
                            fill="#2563eb"
                            stroke="#ffffff"
                            strokeWidth={2}
                          >
                            <Label
                              value={`20a: ${simulation.endTreatedSe.toFixed(2)} D`}
                              position="left"
                              style={{
                                fill: "#2563eb",
                                fontSize: 11,
                                fontWeight: 700,
                              }}
                            />
                          </ReferenceDot>
                        )}
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>

              {/* Annual / Fractional Step Table */}
              <div className={`p-5 rounded-2xl border space-y-3 ${cardSurface}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-sm font-bold">
                    Tabel evoluție pas cu pas (până la 20 ani)
                  </h4>
                  <span className={`text-xs ${mutedText}`}>
                    {simulation.steps.length} intervale simulate
                  </span>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-xs border-collapse font-mono tabular-nums">
                    <thead>
                      <tr
                        className={`border-b text-left font-sans ${
                          darkMode ? "border-slate-800 text-slate-400" : "border-slate-200 text-slate-500"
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
                      {simulation.steps.map((row, idx) => (
                        <tr
                          key={`${row.startAge}-${row.endAge}-${idx}`}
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
                          <td className="py-2 pr-3 text-right text-blue-600 dark:text-blue-400">
                            {row.treatedAnnualRate !== null
                              ? `${row.treatedAnnualRate.toFixed(2)} D/an`
                              : "—"}
                          </td>
                          <td className="py-2 text-right font-semibold text-blue-600 dark:text-blue-400">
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
                            bIdx === idx ? { ...b, baseRatePerYear: Number.isFinite(val) ? val : 0 } : b,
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

      {/* Attribution & Sources Footer */}
      <div className={`px-5 py-3.5 rounded-2xl border text-xs flex flex-wrap items-center justify-between gap-3 ${subtleSurface}`}>
        <div className="flex items-center gap-2">
          <BookOpen className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
          <span className="font-semibold">Atribuire & surse:</span>
          <span className={labelText}>Axial Length Lab · Myopia.website</span>
        </div>
        <div className={`flex flex-wrap items-center gap-2 ${mutedText}`}>
          <span>IMI 2025</span>
          <span aria-hidden="true">·</span>
          <span>Cochrane living review 2025</span>
          <span aria-hidden="true">·</span>
          <span>Luo et al. 2025</span>
        </div>
      </div>
    </div>
  );
};

export default MyopiaTrajectorySimulator;
