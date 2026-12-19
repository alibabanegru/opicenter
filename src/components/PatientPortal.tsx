import React, { useState, useMemo, useEffect, useRef } from "react";
import { 
  format, 
  parseISO, 
  startOfDay, 
  addDays, 
  getDay, 
  isAfter, 
  setHours, 
  setMinutes, 
  addMinutes, 
  isSameDay, 
  differenceInYears
} from "date-fns";
import { 
  Calendar, 
  Clock, 
  Check, 
  Lock, 
  Shield, 
  LogOut, 
  Moon, 
  Sun, 
  Stethoscope, 
  Sparkles,
  AlertTriangle,
  Phone,
  MapPin,
  ExternalLink,
  CheckCircle2,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { collection, doc, runTransaction } from "firebase/firestore";
import SignaturePad from "signature_pad";
import { compressSignatureCanvas } from "../lib/signatureUtils";
import { validateCNP } from "../appConstants";
import { auth } from "../firebase";
import { INVOICE_SUPPLIERS } from "../services/invoiceService";
import {
  LegalComplianceModal,
  CookieConsentBanner,
  LegalModalType,
  CookieConsentPreferences,
  readCookieConsent,
  saveCookieConsent,
} from "./LegalComplianceModals";

const CLINIC_PHONE = "0248223162";
const CLINIC_ADDRESS = "Pitești, str. Mihai Eminescu, bl. 30, sc. A, ap. 2";
const CLINIC_MAPS_URL = "https://maps.app.goo.gl/tMP3rEFGjVSHfYh86";
const CLINIC_APPLE_MAPS_URL =
  "https://maps.apple.com/?q=Clinica+Oftalmologica+Negreanu&address=Strada+Mihai+Eminescu+30,+Pitesti,+Romania";
const CLINIC_LOCATION_IMAGE_URL = "/clinic-mini-map.jpg";
const CLINIC_MAPS_EMBED_URL =
  "https://maps.google.com/maps?q=Pitesti%20Strada%20Mihai%20Eminescu%2030&t=&z=16&ie=UTF8&iwloc=&output=embed";

function ClinicLocationBox({
  darkMode,
  compact = false,
  mapsConsent = false,
}: {
  darkMode: boolean;
  compact?: boolean;
  mapsConsent?: boolean;
}) {
  const [loadMapOnce, setLoadMapOnce] = useState(false);
  const showInteractiveMap = mapsConsent || loadMapOnce;
  const infoTextCls = compact ? "text-xs" : "text-2xl leading-snug";
  const infoIconCls = compact ? "w-3.5 h-3.5" : "w-6 h-6";
  const mapTextCls = compact ? "text-[11px]" : "text-[22px] leading-snug";
  const mapIconCls = compact ? "w-3.5 h-3.5" : "w-5 h-5";

  return (
    <div
      className={`rounded-2xl border text-left ${compact ? "p-3.5 space-y-3" : "p-5 space-y-4"} ${
        darkMode
          ? "bg-slate-950/60 border-slate-800 text-slate-200"
          : "bg-slate-50 border-slate-200 text-slate-800"
      }`}
    >
      <div className={compact ? "space-y-1.5" : "space-y-2.5"}>
        <div className={`flex flex-wrap items-center gap-2 ${infoTextCls}`}>
          <Phone className={`${infoIconCls} text-blue-500 shrink-0`} aria-hidden="true" />
          <span className={darkMode ? "text-slate-300" : "text-slate-600"}>Telefon clinică:</span>
          <a
            href={`tel:${CLINIC_PHONE}`}
            className="font-black text-blue-600 dark:text-blue-400 hover:underline"
          >
            {CLINIC_PHONE}
          </a>
        </div>
        <div className={`flex items-start gap-2 ${infoTextCls}`}>
          <MapPin className={`${infoIconCls} text-rose-500 shrink-0 mt-1`} aria-hidden="true" />
          <div>
            <span className={darkMode ? "text-slate-300" : "text-slate-600"}>Adresa clinicii: </span>
            <span className="font-bold">{CLINIC_ADDRESS}</span>
          </div>
        </div>
      </div>

      <div className={`grid gap-3 ${compact ? "grid-cols-1" : "grid-cols-1 md:grid-cols-2"}`}>
        {/* Card 1: Apple Maps */}
        <a
          href={CLINIC_APPLE_MAPS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className={`group overflow-hidden rounded-xl border flex flex-col justify-between transition-all hover:shadow-md ${
            darkMode ? "border-slate-600 bg-slate-900" : "border-slate-300 bg-white"
          }`}
          title="Apăsați pentru a deschide adresa în Apple Maps"
        >
          <div className={`relative w-full ${compact ? "h-28" : "h-48"}`}>
            <img
              src={CLINIC_LOCATION_IMAGE_URL}
              alt={`Locația Clinicii Oftalmologice Negreanu în Apple Maps — ${CLINIC_ADDRESS}`}
              referrerPolicy="no-referrer"
              className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
            />
            <span
              className={`absolute top-2 left-2 px-2.5 py-1 rounded-lg bg-slate-950/90 text-white font-black uppercase tracking-wide ${
                compact ? "text-[11px]" : "text-lg"
              }`}
            >
              Apple Maps
            </span>
          </div>
          <div
            className={`px-3 py-2 font-black flex items-center justify-center gap-2 border-t transition-colors ${mapTextCls} ${
              darkMode
                ? "border-slate-700 bg-slate-800/80 text-white group-hover:bg-slate-800"
                : "border-slate-200 bg-slate-900 text-white group-hover:bg-slate-800"
            }`}
          >
            <span>Deschide în Apple Maps</span>
            <ExternalLink className={`${mapIconCls} shrink-0`} aria-hidden="true" />
          </div>
        </a>

        {/* Card 2: Google Maps */}
        <div
          className={`overflow-hidden rounded-xl border flex flex-col justify-between ${
            darkMode ? "border-blue-800/70 bg-slate-900" : "border-blue-300 bg-white"
          }`}
        >
          {showInteractiveMap ? (
            <div className={`relative w-full ${compact ? "h-28" : "h-48"}`}>
              <iframe
                title="Hartă Google Maps — Clinica Oftalmologică Negreanu Pitești"
                src={CLINIC_MAPS_EMBED_URL}
                loading="lazy"
                referrerPolicy="no-referrer-when-downgrade"
                className="w-full h-full border-0"
              />
              <span
                className={`pointer-events-none absolute top-2 left-2 px-2.5 py-1 rounded-lg bg-blue-700/95 text-white font-black uppercase tracking-wide ${
                  compact ? "text-[11px]" : "text-lg"
                }`}
              >
                Google Maps
              </span>
            </div>
          ) : (
            <div
              className={`w-full px-3.5 py-3 flex flex-col items-center justify-center text-center gap-2 ${
                compact ? "min-h-28" : "min-h-48"
              } ${darkMode ? "bg-blue-950/30 text-slate-100" : "bg-blue-50/70 text-slate-800"}`}
            >
              <span
                className={`px-2.5 py-0.5 rounded-lg bg-blue-600 text-white font-black uppercase tracking-wide ${
                  compact ? "text-[11px]" : "text-lg"
                }`}
              >
                Google Maps
              </span>
              <p className={mapTextCls}>
                Harta interactivă este blocată implicit (GDPR). La încărcare, Google poate primi adresa IP.
              </p>
              <button
                type="button"
                onClick={() => setLoadMapOnce(true)}
                className={`px-4 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold cursor-pointer transition-colors ${mapTextCls}`}
              >
                Încarcă harta Google
              </button>
            </div>
          )}
          <a
            href={CLINIC_MAPS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className={`px-3 py-2 font-black flex items-center justify-center gap-2 border-t transition-colors ${mapTextCls} ${
              darkMode
                ? "border-blue-800/70 bg-blue-950/50 text-blue-300 hover:bg-blue-900/60"
                : "border-blue-200 bg-blue-50 text-blue-800 hover:bg-blue-100"
            }`}
          >
            <span>Deschide în Google Maps</span>
            <ExternalLink className={`${mapIconCls} shrink-0`} aria-hidden="true" />
          </a>
        </div>
      </div>
    </div>
  );
}

interface PatientPortalProps {
  db: any;
  appointments: any[];
  slotAvailability?: any[];
  configs: any[];
  availableUsers: any[];
  profile: { uid: string; displayName: string; role: string; email?: string } | null;
  onSignOut: () => void;
  darkMode: boolean;
  setDarkMode: (val: boolean) => void;
  clinicConfig: any;
  symptomOptions?: string[];
}

const isValidPhone = (phone: string) => {
  if (!phone) return false;
  let digits = phone.replace(/\D/g, "");
  
  if (digits.startsWith("40") && digits.length > 10) {
    digits = digits.slice(2);
  } else if (digits.startsWith("0040") && digits.length > 10) {
    digits = digits.slice(4);
  }

  if (digits.length === 9 && (digits.startsWith("7") || digits.startsWith("2") || digits.startsWith("3"))) {
    digits = "0" + digits;
  }

  if (digits.length === 10) {
    return true;
  }
  return digits.length >= 10 && digits.length <= 15;
};

const formatPhoneNumber = (value: string) => {
  if (!value) return "";
  let s = value.replace(/\D/g, "");
  
  if (s.startsWith("40") && s.length > 10) {
    s = "0" + s.slice(2);
  } else if (s.startsWith("0040") && s.length > 10) {
    s = "0" + s.slice(4);
  }

  const isSpecial = s.startsWith("07") || s.startsWith("02") || s.startsWith("03");
  const maxLength = isSpecial ? 10 : 15;
  const digits = s.slice(0, maxLength);
  
  const groups = [];
  if (digits.length > 0) groups.push(digits.slice(0, 4));
  if (digits.length > 4) groups.push(digits.slice(4, 7));
  if (digits.length > 7) groups.push(digits.slice(7, 10));
  if (digits.length > 10) groups.push(digits.slice(10, 13));
  if (digits.length > 13) groups.push(digits.slice(13, 16));
  
  return groups.join(" ");
};

export function PatientPortal({
  db,
  appointments,
  slotAvailability,
  configs,
  availableUsers,
  profile,
  onSignOut,
  darkMode,
  setDarkMode,
  clinicConfig,
  symptomOptions,
}: PatientPortalProps) {
  const patientEmail = profile?.email || (profile?.displayName?.includes("@") ? profile.displayName : "");
  const [activeLegalModal, setActiveLegalModal] = useState<LegalModalType>(null);
  const [cookieConsent, setCookieConsent] = useState<CookieConsentPreferences | null>(() =>
    readCookieConsent()
  );

  const handleUpdateCookieConsent = (externalMaps: boolean) => {
    const saved = saveCookieConsent(externalMaps);
    setCookieConsent(saved);
  };

  // Target doctor selector (falls back to public schedule configs if external patient device has no cached users)
  const doctors = useMemo(() => {
    const fromUsers = availableUsers.filter(
      (u) => u.role.startsWith("doctor") || u.role === "doctor1" || u.role === "doctor2" || u.role === "doctor3",
    );
    if (fromUsers.length > 0) return fromUsers;
    const fromConfigs = configs
      .filter((c) => typeof c?.doctorId === "string" && c.doctorId.startsWith("doctor"))
      .map((c, idx) => ({
        id: c.doctorId,
        role: c.doctorId,
        name: `Medic Specialist ${idx + 1}`,
      }));
    if (fromConfigs.length > 0) return fromConfigs;
    return [{ id: "doctor1", role: "doctor1", name: "Medic Specialist" }];
  }, [availableUsers, configs]);

  const [selectedDoctorId, setSelectedDoctorId] = useState<string>(() => {
    return doctors[0]?.role || "doctor1";
  });

  useEffect(() => {
    if (doctors.length > 0 && (!selectedDoctorId || !doctors.some((d) => d.role === selectedDoctorId))) {
      setSelectedDoctorId(doctors[0].role);
    }
  }, [doctors, selectedDoctorId]);

  // Selected date for calendar view
  const [selectedDate, setSelectedDate] = useState<Date>(() => startOfDay(new Date()));

  // Active dates for the slider (Next 14 days)
  const carouselDays = useMemo(() => {
    const days = [];
    const today = startOfDay(new Date());
    for (let i = 0; i < 14; i++) {
      const day = addDays(today, i);
      if (getDay(day) !== 0) { // Exclude Sundays
        days.push(day);
      }
    }
    return days;
  }, []);

  // Set booking modal states
  const [selectedSlotTime, setSelectedSlotTime] = useState<Date | null>(null);
  const [patientName, setPatientName] = useState("");
  const [patientPhone, setPatientPhone] = useState("");
  const [patientConfirmEmail, setPatientConfirmEmail] = useState("");
  const [patientBirthDate, setPatientBirthDate] = useState("");
  const [patientSex, setPatientSex] = useState("");
  const [patientSymptomSelect, setPatientSymptomSelect] = useState("");
  const [patientNotes, setPatientNotes] = useState("");
  const [patientCnp, setPatientCnp] = useState("");

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const signaturePadRef = useRef<SignaturePad | null>(null);

  useEffect(() => {
    if (selectedSlotTime && canvasRef.current) {
      const timer = setTimeout(() => {
        if (canvasRef.current) {
          const canvas = canvasRef.current;
          const ratio = Math.max(window.devicePixelRatio || 1, 1);
          canvas.width = canvas.offsetWidth * ratio;
          canvas.height = canvas.offsetHeight * ratio;
          canvas.getContext("2d")?.scale(ratio, ratio);
          
          signaturePadRef.current = new SignaturePad(canvas, {
            backgroundColor: 'rgba(255, 255, 255, 0)',
            penColor: 'black'
          });
        }
      }, 250);
      return () => clearTimeout(timer);
    }
  }, [selectedSlotTime]);

  useEffect(() => {
    if (patientEmail) {
      setPatientConfirmEmail(patientEmail);
    }
  }, [patientEmail]);
  
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [bookingSuccess, setBookingSuccess] = useState<boolean | null>(null);
  const [bookingMessage, setBookingMessage] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  // Get configuration of selected doctor
  const getDoctorConfig = (doctorId: string) => {
    const config = configs.find((c) => c.doctorId === doctorId);
    if (config) return config;

    // Use a clean fallback schedule matching standard behavior
    const fallbackDayConfigs = Array.from({ length: 7 }, (_, i) => ({
      dayOfWeek: i,
      isAvailable: i >= 1 && i <= 5, // Mon-Fri
      startHour: 9,
      endHour: 15,
      intervalMinutes: 30,
    }));

    return {
      doctorId,
      dayConfigs: fallbackDayConfigs,
      blockedDates: [],
    };
  };

  const slotIntervalMinutes = useMemo(() => {
    const config = getDoctorConfig(selectedDoctorId);
    const dayOfWeek = getDay(selectedDate);
    const dateStr = format(selectedDate, "yyyy-MM-dd");
    const customDate = config.customActiveDates?.find((c) => c.date === dateStr);
    if (customDate && customDate.intervalMinutes > 0) {
      return customDate.intervalMinutes;
    }
    const dayConfig = config.dayConfigs[dayOfWeek];
    return dayConfig?.intervalMinutes && dayConfig.intervalMinutes > 0
      ? dayConfig.intervalMinutes
      : 20;
  }, [selectedDoctorId, selectedDate, configs]);

  // Generate slots for selected date & doctor
  const slots = useMemo(() => {
    const config = getDoctorConfig(selectedDoctorId);
    const dayOfWeek = getDay(selectedDate);
    const dateStr = format(selectedDate, "yyyy-MM-dd");

    if (config.blockedDates?.includes(dateStr)) {
      return [];
    }

    const customDate = config.customActiveDates?.find(
      (c) => c.date === dateStr
    );

    let startHour: number;
    let endHour: number;
    let intervalMinutes: number;

    if (customDate) {
      startHour = customDate.startHour;
      endHour = customDate.endHour;
      intervalMinutes = customDate.intervalMinutes;
    } else {
      const isSpecificallyActive = config.activeSaturdays?.includes(dateStr);

      // Saturday special logic
      if (dayOfWeek === 6 && selectedDoctorId !== "admin") {
        if (!isSpecificallyActive) {
          return [];
        }
      }

      const dayConfig = config.dayConfigs[dayOfWeek];
      if (!isSpecificallyActive && (!dayConfig || !dayConfig.isAvailable || dayConfig.intervalMinutes <= 0)) {
        return [];
      }

      startHour = dayConfig?.startHour || 9;
      endHour = dayConfig?.endHour || 15;
      intervalMinutes = dayConfig?.intervalMinutes && dayConfig.intervalMinutes > 0 ? dayConfig.intervalMinutes : 20;
    }

    const tempSlots = [];
    let current = setMinutes(
      setHours(startOfDay(selectedDate), startHour),
      0
    );
    const end = setMinutes(
      setHours(startOfDay(selectedDate), endHour),
      0
    );

    let iterations = 0;
    while (!isAfter(current, end) && iterations < 100) {
      tempSlots.push(new Date(current));
      current = addMinutes(current, intervalMinutes);
      iterations++;
    }

    return tempSlots.filter(s => isAfter(s, new Date())); // Filter out past slots today
  }, [selectedDoctorId, selectedDate, configs]);

  // Check if a slot overlaps an active appointment using anonymized availability slots (zero extra Firestore reads, zero PII)
  const activeSlotSources = slotAvailability !== undefined ? slotAvailability : appointments;
  const isSlotBooked = (time: Date) => {
    const slotStartMs = time.getTime();
    const slotEndMs = slotStartMs + (slotIntervalMinutes || 20) * 60_000;
    return activeSlotSources.some((app) => {
      if (app.doctorId !== selectedDoctorId) return false;
      if (app.status !== "scheduled" && app.status !== "pending_validation") return false;
      const appStartDate = parseISO(app.startTime);
      const appStartMs = appStartDate.getTime();
      if (isNaN(appStartMs)) return false;
      const rawEndMs = app.endTime ? parseISO(app.endTime).getTime() : NaN;
      const appEndMs =
        !isNaN(rawEndMs) && rawEndMs > appStartMs
          ? rawEndMs
          : appStartMs + 30 * 60_000;
      return slotStartMs < appEndMs && slotEndMs > appStartMs;
    });
  };

  const getDoctorName = (doctorId: string) => {
    const docObj = doctors.find((u) => u.role === doctorId);
    return docObj ? docObj.name : "Medic Specialist";
  };

  const calculateAge = (bday: string) => {
    if (!bday) return "";
    try {
      const birth = new Date(bday);
      if (isNaN(birth.getTime())) return "";
      return differenceInYears(new Date(), birth).toString();
    } catch {
      return "";
    }
  };

  // Book execution
  const handleConfirmBooking = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!selectedSlotTime) return;
    if (!patientName.trim()) {
      setFormError("Vă rugăm să introduceți numele dumneavoastră complet!");
      return;
    }
    if (!patientPhone.trim()) {
      setFormError("Vă rugăm să introduceți numărul dumneavoastră de telefon!");
      return;
    }

    if (!isValidPhone(patientPhone)) {
      setFormError("Numărul de telefon introdus este invalid! Vă rugăm să introduceți un număr de contact valid format din 10 cifre.");
      return;
    }

    const finalEmail = patientConfirmEmail.toLowerCase().trim();
    if (!finalEmail || !finalEmail.includes("@")) {
      setFormError("Vă rugăm să introduceți o adresă de email validă pe care să vă putem contacta.");
      return;
    }

    // GDPR validations (CNP optional, validated only if entered)
    if (patientCnp.trim()) {
      if (patientCnp.trim().length !== 13) {
        setFormError("Dacă este completat, CNP-ul trebuie să aibă exact 13 cifre!");
        return;
      }
      if (!validateCNP(patientCnp)) {
        setFormError("CNP-ul introdus este invalid (nu respectă cifra de control)!");
        return;
      }
    }

    const isPadEmpty = signaturePadRef.current?.isEmpty();
    const canvas = canvasRef.current;
    const signature = isPadEmpty ? "" : compressSignatureCanvas(canvas, isPadEmpty) || "";
    if (!signature) {
      setFormError("Semnătura pe ecran este obligatorie pentru confirmarea acordului GDPR!");
      return;
    }

    setIsSubmitting(true);

    try {
      const authUser = auth.currentUser;
      if (!authUser?.uid || !authUser.emailVerified) {
        setFormError("Sesiunea dvs. nu este validă sau adresa de email nu este verificată. Vă rugăm să vă reconectați cu Google și să reîncercați.");
        setIsSubmitting(false);
        return;
      }
      const currentUid = authUser.uid;
      // 1. Check 1-hour cooldown condition using live patient bookings synced via onSnapshot (0 extra reads)
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
      const hasRecentBooking = appointments.some((app) => {
        if (!app?.createdAt) return false;
        const createdDate = new Date(app.createdAt);
        return !isNaN(createdDate.getTime()) && createdDate > oneHourAgo;
      });

      if (hasRecentBooking) {
        setFormError("Ați înregistrat deja o solicitare de programare în ultima oră. Un reprezentant al clinicii vă va suna pentru validarea programării sau ne puteți contacta la 0248223162.");
        setIsSubmitting(false);
        return;
      }

      // 2. Check overlap using live anonymized slot_availability (0 extra reads; transaction lock guards race conditions)
      const calculatedAge = calculateAge(patientBirthDate);
      const appDuration = slotIntervalMinutes || 30;
      const endTime = addMinutes(selectedSlotTime, appDuration);
      const slotStartMs = selectedSlotTime.getTime();
      const slotEndMs = endTime.getTime();

      const hasOverlap = activeSlotSources.some((data) => {
        if (data.doctorId !== selectedDoctorId) return false;
        if (data.status !== "scheduled" && data.status !== "pending_validation") return false;
        const appStart = new Date(data.startTime).getTime();
        if (isNaN(appStart)) return false;
        const rawEnd = data.endTime ? new Date(data.endTime).getTime() : NaN;
        const appEnd = !isNaN(rawEnd) && rawEnd > appStart ? rawEnd : appStart + 30 * 60_000;
        return slotStartMs < appEnd && slotEndMs > appStart;
      });
      if (hasOverlap) {
        setFormError("Acest interval orar a fost deja rezervat. Vă rugăm să alegeți o altă oră.");
        setIsSubmitting(false);
        return;
      }

      const nowIso = new Date().toISOString();
      const normalizedSex =
        patientSex === "Masculin" ? "M" :
        patientSex === "Feminin" ? "F" :
        patientSex;

      const appData = {
        patientName: patientName.trim(),
        patientAge: calculatedAge ? Number(calculatedAge) : 0,
        patientBirthDate: patientBirthDate || "",
        patientPhone: patientPhone.trim(),
        patientSex: normalizedSex || "",
        patientCnp: patientCnp.trim(),
        gdprSigned: true,
        gdprSignature: signature,
        gdprSignedAt: nowIso,
        patientNotes: `[Programare Portal Pacient] ${patientNotes.trim()}`,
        patientSymptomSelect: patientSymptomSelect || "",
        patientSymptomText: "",
        patientEmail: finalEmail,
        doctorId: selectedDoctorId,
        startTime: selectedSlotTime.toISOString(),
        endTime: endTime.toISOString(),
        status: "pending_validation",
        isOnline: true,
        bookedByUid: currentUid,
        createdAt: nowIso,
      };

      const slotLockId = `${selectedDoctorId}_${format(selectedSlotTime, "yyyy-MM-dd_HH-mm")}`;
      const lockRef = doc(db, "slot_locks", slotLockId);

      await runTransaction(db, async (tx) => {
        const lockSnap = await tx.get(lockRef);
        if (lockSnap.exists()) {
          const existingLock = lockSnap.data() as any;
          const lockAgeMs = existingLock.lockedAt
            ? Date.now() - new Date(existingLock.lockedAt).getTime()
            : Infinity;
          if (lockAgeMs < 5 * 60_000 && existingLock.lockedByUid !== currentUid) {
            throw new Error("SLOT_LOCKED");
          }
        }
        const newAppRef = doc(collection(db, "appointments"));
        tx.set(newAppRef, appData);
        tx.set(doc(db, "slot_availability", newAppRef.id), {
          doctorId: selectedDoctorId,
          startTime: appData.startTime,
          endTime: appData.endTime,
          status: "pending_validation",
        });
        tx.set(lockRef, {
          doctorId: selectedDoctorId,
          slotTime: selectedSlotTime.toISOString(),
          lockedByName: "Rezervare Online",
          lockedByUid: currentUid,
          lockedAt: nowIso,
          lockedAtMs: Date.now(),
        });
      });

      // Trimite email de notificare exclusiv către adresa verificată a contului autentificat
      try {
        const authUserEmail = (auth.currentUser?.email || "").toLowerCase().trim();
        const idToken = await auth.currentUser?.getIdToken().catch(() => "");
        if (authUserEmail && idToken) {
          fetch("/api/notify-booking", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Clinic-App": "1",
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              patientName: appData.patientName,
              patientEmail: authUserEmail,
              patientPhone: appData.patientPhone,
              startTime: appData.startTime,
              doctorName: getDoctorName(appData.doctorId),
            }),
          })
            .then(async (res) => {
              const data = await res.json().catch(() => null);
              if (!res.ok || data?.success === false) {
                console.warn("Avertisment notificare email programare:", data || res.status);
              }
            })
            .catch((e) => {
              console.error("Fetch email booking error:", e);
            });
        }
      } catch (e) {
        console.error("Send email error:", e);
      }

      setBookingSuccess(true);
      setBookingMessage("Solicitarea dumneavoastră de programare a fost înregistrată! Un reprezentant al clinicii vă va suna pentru validarea programării.");
    } catch (err: any) {
      if (err?.message === "SLOT_LOCKED") {
        setFormError("Acest interval orar este în curs de rezervare de către un alt pacient. Vă rugăm să alegeți o altă oră.");
        setIsSubmitting(false);
        return;
      }
      console.error("Booking portal error:", err);
      // Fallback
      setBookingSuccess(false);
      setBookingMessage("A apărut o problemă la înregistrarea programării. Vă rugăm să încercați din nou sau să telefonați clinicii!");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCloseBookingModal = () => {
    setSelectedSlotTime(null);
    setBookingSuccess(null);
    setBookingMessage("");
    setPatientName("");
    setPatientPhone("");
    setPatientBirthDate("");
    setPatientSex("");
    setPatientSymptomSelect("");
    setPatientNotes("");
    setPatientCnp("");
    setFormError(null);
  };

  return (
    <div className="min-h-screen flex flex-col transition-colors duration-300">
      <a href="#portal-main-content" className="skip-to-content">
        Salt la conținutul principal
      </a>
      {/* Portal Header */}
      <header className={`border-b ${darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-100"} sticky top-0 z-40 transition-colors`}>
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            {clinicConfig.logoUrl ? (
              <img
                src={clinicConfig.logoUrl}
                alt="Logo"
                className="h-9 w-auto object-contain"
                referrerPolicy="no-referrer"
              />
            ) : (
              <div className="w-9 h-9 bg-blue-600/10 rounded-xl flex items-center justify-center">
                <Stethoscope className="w-5 h-5 text-blue-500" aria-hidden="true" />
              </div>
            )}
            <div>
              <h1 className={`text-base font-extrabold tracking-tight ${darkMode ? "text-slate-100" : "text-slate-900"}`}>
                {clinicConfig?.clinicName || "Opticenter Style"}
              </h1>
              <span className={`text-[11px] font-black uppercase tracking-widest block -mt-0.5 ${darkMode ? "text-slate-300" : "text-slate-600"}`}>
                Portal Pacienți
              </span>
            </div>
          </div>

          <div className="flex items-center gap-4">
            {/* Dark mode switcher toggle */}
            <button
              type="button"
              onClick={() => setDarkMode(!darkMode)}
              className={`p-2 rounded-xl transition-all border cursor-pointer ${darkMode ? "bg-slate-800 border-slate-700 hover:bg-slate-700 text-amber-400" : "bg-slate-50 border-slate-200 hover:bg-slate-100 text-slate-700"}`}
              title={darkMode ? "Activare Lumină" : "Activare Întuneric"}
              aria-label={darkMode ? "Activează modul luminos" : "Activează modul întunecat"}
            >
              {darkMode ? <Sun className="w-4 h-4" aria-hidden="true" /> : <Moon className="w-4 h-4" aria-hidden="true" />}
            </button>

            {patientEmail && (
              <div className={`hidden md:flex flex-col items-end text-right`}>
                <span className={`text-[11px] font-bold ${darkMode ? "text-slate-300" : "text-slate-600"}`}>Conectat ca:</span>
                <span className="text-xs font-black text-blue-600 dark:text-blue-400 max-w-[150px] truncate">{patientEmail}</span>
              </div>
            )}

            <button
              type="button"
              onClick={onSignOut}
              className={`flex items-center gap-1.5 px-3 py-2 text-xs font-bold rounded-xl outline-none transition-all cursor-pointer ${darkMode ? "bg-rose-950/30 border border-rose-900/30 text-rose-300 hover:bg-rose-950/60" : "bg-rose-50 border border-rose-200 text-rose-700 hover:bg-rose-100"}`}
            >
              <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Ieșire</span>
            </button>
          </div>
        </div>
      </header>

      {/* Portal Main */}
      <main id="portal-main-content" className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-8">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          
          {/* Instructions and Selection Column */}
          <section className="lg:col-span-4 space-y-6">
            <div className={`p-6 rounded-3xl border transition-all ${darkMode ? "bg-slate-900/60 border-slate-800" : "bg-white border-slate-200/80 shadow-sm"}`}>
              <div className="w-10 h-10 bg-blue-500/10 rounded-xl flex items-center justify-center mb-4">
                <Sparkles className="w-5 h-5 text-blue-500" />
              </div>
              <h2 className={`text-lg font-bold mb-2 ${darkMode ? "text-slate-100" : "text-slate-950"}`}>
                Bine ați venit în Portal!
              </h2>
              <p className={`text-xs leading-relaxed ${darkMode ? "text-slate-400" : "text-slate-600"}`}>
                Planificați-vă rapid o consultație oftalmologică sau o programare pentru reţete ochelari. Selectați medicul preferat, data dorită și alegeți un interval orar liber.
              </p>

              <div className="mt-5 pt-5 border-t border-slate-200/10 grid grid-cols-1 gap-3.5 text-left">
                <div className="flex items-start gap-2.5">
                  <div className="w-1.5 h-1.5 rounded-full bg-emerald-500 mt-1.5 shrink-0" />
                  <span className={`text-[11px] font-semibold ${darkMode ? "text-slate-300" : "text-slate-700"}`}>
                    Vizualizați exclusiv orele disponibile, restul fiind protejate.
                  </span>
                </div>
                <div className="flex items-start gap-2.5">
                  <div className="w-1.5 h-1.5 rounded-full bg-blue-500 mt-1.5 shrink-0" />
                  <span className={`text-[11px] font-semibold ${darkMode ? "text-slate-300" : "text-slate-700"}`}>
                    Toate informațiile personale transmise sunt securizate.
                  </span>
                </div>
              </div>
            </div>

            {/* Doctor Select Card */}
            <div className={`p-6 rounded-3xl border transition-all ${darkMode ? "bg-slate-900/60 border-slate-800" : "bg-white border-slate-200/80 shadow-sm"}`}>
              <label className={`text-[11px] font-black uppercase tracking-wider block mb-3.5 ${darkMode ? "text-slate-300" : "text-slate-600"}`}>
                Selectați Medicul Specializat:
              </label>
              
              <div className="space-y-3">
                {doctors.map((docObj) => (
                  <button
                    key={docObj.role}
                    type="button"
                    onClick={() => setSelectedDoctorId(docObj.role)}
                    className={`w-full p-4 rounded-2xl border text-left flex items-center justify-between transition-all outline-none cursor-pointer ${selectedDoctorId === docObj.role ? "bg-blue-600 border-blue-600 text-white shadow-lg shadow-blue-600/10" : darkMode ? "bg-slate-800/50 border-slate-800 text-slate-200 hover:border-slate-700" : "bg-slate-50 border-slate-200 text-slate-800 hover:border-slate-300"}`}
                  >
                    <div className="flex items-center gap-3">
                      <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 ${selectedDoctorId === docObj.role ? "bg-white/20" : "bg-slate-500/10 text-slate-500 dark:text-slate-300"}`}>
                        <Stethoscope className="w-4 h-4" aria-hidden="true" />
                      </div>
                      <div>
                        <span className="text-xs font-black block">{docObj.name}</span>
                        <span className={`text-[11px] block ${selectedDoctorId === docObj.role ? "text-blue-100" : darkMode ? "text-slate-300" : "text-slate-600"}`}>
                          Medic Specialist
                        </span>
                      </div>
                    </div>
                    {selectedDoctorId === docObj.role && <Check className="w-4 h-4 shrink-0" aria-hidden="true" />}
                  </button>
                ))}
              </div>
            </div>

            {appointments.length > 0 && (
              <div className={`p-5 rounded-3xl border transition-all ${darkMode ? "bg-slate-900/60 border-slate-800" : "bg-white border-slate-200/80 shadow-sm"}`}>
                <label className={`text-[11px] font-black uppercase tracking-wider block mb-3 ${darkMode ? "text-slate-300" : "text-slate-600"}`}>
                  Programările & Mesajele Mele
                </label>
                <div className="space-y-3">
                  {[...appointments]
                    .sort((a, b) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime())
                    .slice(0, 5)
                    .map((app, index) => {
                      const appStart = parseISO(app.startTime);
                      const isDateOk = !isNaN(appStart.getTime());
                      const isPending = app.status === "pending_validation";
                      const isValidated = app.status === "scheduled";
                      const statusMeta =
                        isPending
                          ? { label: "Confirmare telefonică", cls: "bg-blue-500/15 text-blue-600 dark:text-blue-400 border-blue-500/25" }
                          : isValidated
                            ? { label: "Programare Validată", cls: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/25" }
                            : app.status === "cancelled"
                              ? { label: "Anulată", cls: "bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/25" }
                              : { label: "Finalizată", cls: "bg-slate-500/15 text-slate-600 dark:text-slate-400 border-slate-500/25" };
                      return (
                        <div
                          key={app.id}
                          className={`p-3.5 rounded-2xl border space-y-2.5 ${
                            isValidated
                              ? darkMode
                                ? "bg-emerald-950/20 border-emerald-800/50"
                                : "bg-emerald-50/70 border-emerald-200"
                              : darkMode
                                ? "bg-slate-950/50 border-slate-800"
                                : "bg-slate-50 border-slate-200/80"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <p className={`text-xs font-black truncate ${darkMode ? "text-slate-100" : "text-slate-900"}`}>
                                {isDateOk ? format(appStart, "dd.MM.yyyy • HH:mm") : "-"}
                              </p>
                              <p className={`text-[11px] font-semibold truncate ${darkMode ? "text-slate-300" : "text-slate-600"}`}>
                                {getDoctorName(app.doctorId)}
                              </p>
                            </div>
                            <span className={`text-[11px] font-black uppercase tracking-wider px-2 py-1 rounded-lg border shrink-0 ${statusMeta.cls}`}>
                              {statusMeta.label}
                            </span>
                          </div>

                          {isPending && (
                            <p className={`text-[11px] font-semibold leading-relaxed ${darkMode ? "text-blue-300" : "text-blue-700"}`}>
                              Un reprezentant al clinicii vă va suna pentru validarea programării.
                            </p>
                          )}

                          {isValidated && (
                            <div className={`flex items-start gap-2 text-[11px] font-bold leading-relaxed ${darkMode ? "text-emerald-300" : "text-emerald-700"}`}>
                              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                              <span>
                                Programare validată! Vă așteptăm la Clinica Oftalmologică Negreanu.
                              </span>
                            </div>
                          )}

                          {(isPending || isValidated) && index === 0 && (
                            <ClinicLocationBox
                              darkMode={darkMode}
                              compact
                              mapsConsent={Boolean(cookieConsent?.externalMaps)}
                            />
                          )}
                        </div>
                      );
                    })}
                </div>
              </div>
            )}
          </section>

          {/* Calendar Slots and Scheduler Column */}
          <section className="lg:col-span-8 space-y-6">
            {/* Quick date selector */}
            <div className={`p-6 rounded-3xl border transition-all ${darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200/80 shadow-sm"}`}>
              <div className="flex items-center justify-between mb-4">
                <h3 className={`text-xs font-black uppercase tracking-widest ${darkMode ? "text-slate-400" : "text-slate-500"}`}>
                  Alegeți Data Consultației:
                </h3>
                <span className={`text-[11px] font-bold ${darkMode ? "text-slate-300" : "text-slate-600"}`}>
                  {format(selectedDate, "eeee, d  MMMM  yyyy")}
                </span>
              </div>

              {/* Slider Carousel for next 14 clinical booking days */}
              <div className="flex gap-2 overflow-x-auto pb-2 scrollbar-none snap-x">
                {carouselDays.map((day) => {
                  const isCurSelected = isSameDay(day, selectedDate);
                  return (
                    <button
                      key={day.toISOString()}
                      onClick={() => setSelectedDate(day)}
                      className={`min-w-[70px] py-3.5 px-3.5 rounded-2xl border flex flex-col items-center justify-center gap-1 transition-all scroll-mx-4 snap-start cursor-pointer outline-none ${isCurSelected ? "bg-blue-600 border-blue-600 text-white shadow-lg shadow-blue-600/10" : darkMode ? "bg-slate-800/60 border-slate-800 text-slate-300 hover:border-slate-700" : "bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100"}`}
                    >
                      <span className={`text-[11px] font-black uppercase tracking-wider ${isCurSelected ? "text-white/90" : darkMode ? "text-slate-300" : "text-slate-600"}`}>
                        {format(day, "eee")}
                      </span>
                      <span className="text-base font-black">
                        {format(day, "d")}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* List of slots with status mask (Busy vs Available, absolutely no customer details) */}
            <div className={`p-6 rounded-3xl border transition-all ${darkMode ? "bg-slate-900 border-slate-800" : "bg-white border-slate-200/80 shadow-sm"}`}>
              <div className="flex items-center gap-2 mb-6">
                <Clock className="w-4 h-4 text-blue-500" />
                <h3 className={`text-sm font-black uppercase tracking-wider ${darkMode ? "text-slate-200" : "text-slate-800"}`}>
                  Intervalul Orar Disponibil la {getDoctorName(selectedDoctorId)}
                </h3>
              </div>

              {slots.length === 0 ? (
                <div className="text-center py-10">
                  <div className="w-12 h-12 bg-slate-500/10 rounded-full flex items-center justify-center mx-auto mb-3">
                    <Calendar className="w-5 h-5 text-slate-400" />
                  </div>
                  <p className={`text-xs font-bold leading-relaxed ${darkMode ? "text-slate-400" : "text-slate-500"}`}>
                    Nu sunt intervale disponibile sau medicul nu are program stabilit în această zi. <br />
                    Vă rugăm să alegeți o altă dată!
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                  {slots.map((slot) => {
                    const booked = isSlotBooked(slot);
                    return (
                      <button
                        key={slot.toISOString()}
                        disabled={booked}
                        onClick={() => setSelectedSlotTime(slot)}
                        className={`p-4 rounded-2xl border text-center transition-all outline-none flex flex-col items-center justify-center gap-1 relative overflow-hidden ${booked ? "bg-slate-100/40 border-slate-200 dark:bg-slate-950/20 dark:border-slate-800 text-slate-400 dark:text-slate-500" : "cursor-pointer hover:scale-[1.02] border-emerald-500/50 hover:border-emerald-500 hover:shadow-md hover:shadow-emerald-500/5 text-emerald-600 dark:text-emerald-400 bg-emerald-500/5"}`}
                      >
                        <span className="text-xs font-black block tracking-tight">
                          {format(slot, "HH:mm")}
                        </span>
                        
                        <div className="flex items-center gap-1 mt-0.5 justify-center">
                          {booked ? (
                            <>
                              <Lock className="w-3 h-3 shrink-0" aria-hidden="true" />
                              <span className="text-[11px] font-black uppercase tracking-wider">Ocupat</span>
                            </>
                          ) : (
                            <>
                              <Check className="w-3 h-3 shrink-0" aria-hidden="true" />
                              <span className="text-[11px] font-black uppercase tracking-wider">Disponibil</span>
                            </>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        </div>
      </main>

      {/* Booking Form Overlay Drawer/Modal */}
      <AnimatePresence>
        {selectedSlotTime && (
          <motion.div
            key="booking-modal-overlay"
            role="dialog"
            aria-modal="true"
            aria-labelledby="booking-modal-title"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4 z-50"
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className={`${bookingSuccess ? "max-w-4xl w-full p-6 space-y-4 max-h-[92vh]" : bookingSuccess === null ? "max-w-6xl w-[96vw] p-4 sm:p-5 space-y-3 max-h-[96vh]" : "max-w-xl w-full p-6 space-y-4 max-h-[90vh]"} rounded-3xl border shadow-2xl ${darkMode ? "bg-slate-900 border-slate-800 text-slate-100" : "bg-white border-slate-200 text-slate-900"} flex flex-col`}
            >
              {bookingSuccess === null ? (
                <>
                  <div className="flex items-center justify-between gap-4 shrink-0">
                    <div className="flex items-center gap-3 flex-wrap">
                      <span className="text-[16px] font-extrabold uppercase tracking-widest text-blue-700 dark:text-blue-300 bg-blue-500/10 px-2.5 py-0.5 rounded-md">Pasul Final</span>
                      <h3 id="booking-modal-title" className="text-2xl font-black leading-none">Confirmare Programare</h3>
                    </div>
                    <button
                      type="button"
                      onClick={handleCloseBookingModal}
                      aria-label="Închide fereastra de programare"
                      className={`w-10 h-10 rounded-xl text-xl font-bold flex items-center justify-center transition-all cursor-pointer shrink-0 ${darkMode ? "hover:bg-slate-800 text-slate-300" : "hover:bg-slate-100 text-slate-700"}`}
                    >
                      ✕
                    </button>
                  </div>

                  <form onSubmit={handleConfirmBooking} className="flex-1 flex flex-col min-h-0 space-y-3">
                    <div className="overflow-y-auto flex-1 pr-1 space-y-3 scrollbar-thin">
                      {/* Summary bar — single row */}
                      <div className={`px-4 py-2.5 rounded-2xl border grid grid-cols-1 md:grid-cols-3 gap-2 md:gap-4 text-[18px] leading-tight shrink-0 ${darkMode ? "bg-slate-950/40 border-slate-800/60" : "bg-slate-50 border-slate-200"}`}>
                        <div className="flex items-center justify-between md:justify-start gap-2 font-bold min-w-0">
                          <span className={darkMode ? "text-slate-400" : "text-slate-600"}>Medic:</span>
                          <span className="font-extrabold truncate">{getDoctorName(selectedDoctorId)}</span>
                        </div>
                        <div className="flex items-center justify-between md:justify-center gap-2 font-bold">
                          <span className={darkMode ? "text-slate-400" : "text-slate-600"}>Data:</span>
                          <span className="font-extrabold">{format(selectedSlotTime, "d MMMM yyyy")}</span>
                        </div>
                        <div className="flex items-center justify-between md:justify-end gap-2 font-bold">
                          <span className={darkMode ? "text-slate-400" : "text-slate-600"}>Ora:</span>
                          <span className="font-extrabold text-blue-600 dark:text-blue-400">{format(selectedSlotTime, "HH:mm")}</span>
                        </div>
                      </div>

                      {/* Side-by-side form fields (1.5x larger text & boxes) */}
                      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 text-left">
                        <div className="space-y-1">
                          <label className="text-[15px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-300 block leading-tight">Nume complet pacient *</label>
                          <input
                            required
                            type="text"
                            placeholder="Numele dumneavoastră"
                            value={patientName}
                            onChange={(e) => setPatientName(e.target.value)}
                            className={`w-full px-3.5 py-2.5 border rounded-xl outline-none focus:ring-2 focus:ring-blue-500 text-[18px] font-bold transition-all ${darkMode ? "bg-slate-950 border-slate-700 text-slate-100" : "bg-white border-slate-300 text-slate-900"}`}
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="text-[15px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-300 block leading-tight">Număr telefon de contact *</label>
                          <input
                            required
                            type="tel"
                            placeholder="Ex: 0722 123 456"
                            value={formatPhoneNumber(patientPhone)}
                            onChange={(e) => setPatientPhone(e.target.value.replace(/\D/g, ""))}
                            className={`w-full px-3.5 py-2.5 border rounded-xl outline-none focus:ring-2 focus:ring-blue-500 text-[18px] font-bold transition-all ${darkMode ? "bg-slate-950 border-slate-700 text-slate-100" : "bg-white border-slate-300 text-slate-900"}`}
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="text-[15px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-300 block leading-tight">Adresă de Email *</label>
                          <input
                            required
                            type="email"
                            placeholder="nume@exemplu.com"
                            value={patientConfirmEmail}
                            onChange={(e) => setPatientConfirmEmail(e.target.value)}
                            className={`w-full px-3.5 py-2.5 border rounded-xl outline-none focus:ring-2 focus:ring-blue-500 text-[18px] font-bold transition-all ${darkMode ? "bg-slate-950 border-slate-700 text-slate-100" : "bg-white border-slate-300 text-slate-900"}`}
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="text-[15px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-300 block leading-tight">Data Nașterii</label>
                          <input
                            type="date"
                            value={patientBirthDate}
                            onChange={(e) => setPatientBirthDate(e.target.value)}
                            className={`w-full px-3.5 py-2.5 border rounded-xl outline-none focus:ring-2 focus:ring-blue-500 text-[18px] font-bold transition-all ${darkMode ? "bg-slate-950 border-slate-700 text-slate-200" : "bg-white border-slate-300 text-slate-900"}`}
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="text-[15px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-300 block leading-tight">Sex (Opțional)</label>
                          <select
                            value={patientSex}
                            onChange={(e) => setPatientSex(e.target.value)}
                            className={`w-full px-3.5 py-2.5 border rounded-xl outline-none focus:ring-2 focus:ring-blue-500 text-[18px] font-bold transition-all ${darkMode ? "bg-slate-950 border-slate-700 text-slate-200" : "bg-white border-slate-300 text-slate-900"}`}
                          >
                            <option value="">Alegeți...</option>
                            <option value="M">Masculin</option>
                            <option value="F">Feminin</option>
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label className="text-[15px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-300 block leading-tight">Simptome / Motiv (Opțional)</label>
                          <select
                            value={patientSymptomSelect}
                            onChange={(e) => setPatientSymptomSelect(e.target.value)}
                            className={`w-full px-3.5 py-2.5 border rounded-xl outline-none focus:ring-2 focus:ring-blue-500 text-[18px] font-bold transition-all ${darkMode ? "bg-slate-950 border-slate-700 text-slate-200" : "bg-white border-slate-300 text-slate-900"}`}
                          >
                            <option value="">Alegeți un motiv din listă...</option>
                            {(symptomOptions || [
                              "Schimbarea de ochelari",
                              "Prescriptie Lentile de contact",
                              "Vedere incetosata",
                              "Scaderea acuitatii vizuale la aproape",
                              "Scaderea acuitatii vizuale la distanta",
                              "Durere de cap (cefalee)",
                              "Durere oculara",
                              "Senzatie de corp strain in ochi",
                              "Ochi rosii",
                              "Lacrimare excesiva",
                              "Mancarime oculara",
                              "Secretii oculare",
                              "Uscaciune oculara",
                              "Umflarea ploapei/lor",
                              "Cadetea ploapei (ptoza)",
                              "Aparitia unor pete negre plutitoare (musculite zburătoare)",
                              "Fulgeratii luminoase (fotopsii)",
                              "Dificultati de focalizare",
                              "Oboseala oculara(astenopie)",
                              "Halouri in jurul luminilor",
                              "Dificultati la diferentierea culorilor",
                              "Traumatisme oculare sau suspiciune de corp strain cornean",
                              "Necesitatea apropierii excesive de obiecte (carti, ecrane)",
                              "Clipit excesiv (blefarospasm)",
                            ]).map((opt) => (
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="space-y-1 md:col-span-2 lg:col-span-2">
                          <label className="text-[15px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-300 block leading-tight">Alte Observații sau detalii (Opțional)</label>
                          <textarea
                            rows={1}
                            placeholder="Ex: Consult periodic ochelari sau trimitere medicală"
                            value={patientNotes}
                            onChange={(e) => setPatientNotes(e.target.value)}
                            className={`w-full px-3.5 py-2.5 border rounded-xl outline-none focus:ring-2 focus:ring-blue-500 text-[18px] font-bold transition-all resize-none ${darkMode ? "bg-slate-950 border-slate-700 text-slate-100" : "bg-white border-slate-300 text-slate-900"}`}
                          />
                        </div>

                        <div className="space-y-1 lg:col-span-1">
                          <label className="text-[15px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-300 block leading-tight">CNP Pacient (opțional)</label>
                          <input
                            type="text"
                            placeholder="Introduceți CNP de 13 cifre"
                            value={patientCnp}
                            onChange={(e) => {
                              const cleaned = e.target.value.replace(/\D/g, '');
                              setPatientCnp(cleaned);
                              if (cleaned.length > 0) {
                                const firstDigit = cleaned.charAt(0);
                                if (["1", "3", "5"].includes(firstDigit)) {
                                  setPatientSex("M");
                                } else if (["2", "4", "6"].includes(firstDigit)) {
                                  setPatientSex("F");
                                }
                              }
                            }}
                            maxLength={13}
                            className={`w-full px-3.5 py-2.5 border rounded-xl outline-none focus:ring-2 focus:ring-blue-500 text-[18px] font-bold transition-all ${darkMode ? "bg-slate-950 border-slate-700 text-slate-100" : "bg-white border-slate-300 text-slate-900"}`}
                          />
                        </div>
                      </div>

                      {/* Full-width GDPR Module at bottom */}
                      <div className={`w-full p-3.5 rounded-2xl border space-y-2.5 ${darkMode ? "bg-slate-950/50 border-slate-800" : "bg-slate-50 border-slate-200"}`}>
                        <div className="flex items-center gap-2 pb-1.5 border-b border-slate-200/60 dark:border-slate-800">
                          <Shield className="w-5 h-5 text-emerald-500 shrink-0" aria-hidden="true" />
                          <h4 className="text-[18px] font-extrabold uppercase tracking-wide">Acord de Confidențialitate (GDPR) *</h4>
                        </div>

                        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-stretch">
                          <div className="lg:col-span-8 bg-white dark:bg-slate-900 p-3 rounded-xl text-[15.5px] text-slate-700 dark:text-slate-200 space-y-1.5 border border-slate-200 dark:border-slate-800 leading-snug text-left">
                            <p><strong>Subsemnatul(a)</strong> {patientName || "_________________"}, <strong>CNP</strong> {patientCnp || "_________________"}, declar că am fost informat(ă) clar și complet cu privire la prelucrarea datelor personale de către cabinetul oftalmologic (identificare, contact și date medicale) pentru servicii medicale, diagnostic, tratament și obligații legale.</p>
                            <ul className="list-disc pl-5 space-y-0.5">
                              <li>datele sunt stocate în siguranță și confidențialitate, fiind comunicate terților autorizați doar în condițiile legii;</li>
                              <li>am dreptul de acces, rectificare, ștergere, restricționare, opoziție, portabilitate, retragere a consimțământului și plângere la autoritatea competentă (ANSPDCP).</li>
                            </ul>
                            <p>Prin semnare, îmi exprim consimțământul liber, specific, informat și neechivoc pentru prelucrarea datelor personale.</p>
                          </div>

                          <div className="lg:col-span-4 flex flex-col gap-1.5 text-left">
                            <div className="flex justify-between items-center gap-2">
                              <label className="text-[15px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-300 leading-tight">Semnătura pe ecran *</label>
                              <button
                                type="button"
                                onClick={() => signaturePadRef.current?.clear()}
                                className="text-[15px] text-red-600 dark:text-red-400 hover:text-red-700 font-bold transition-colors cursor-pointer shrink-0"
                              >
                                Șterge
                              </button>
                            </div>
                            <div className="border-2 border-dashed border-slate-300 dark:border-slate-700 rounded-xl bg-white dark:bg-slate-900 overflow-hidden flex-1 min-h-[130px] relative">
                              <canvas
                                ref={canvasRef}
                                aria-label="Zonă pentru semnătura olografă a pacientului"
                                className="w-full h-full cursor-crosshair touch-none"
                              />
                            </div>
                          </div>
                        </div>

                        <div className="flex items-start gap-2.5 text-left pt-0.5">
                          <input
                            id="gdprAgreeCheckbox"
                            required
                            type="checkbox"
                            className="mt-0.5 w-5 h-5 rounded border-slate-400 text-blue-600 focus:ring-blue-500 shrink-0 cursor-pointer"
                          />
                          <label htmlFor="gdprAgreeCheckbox" className={`text-[16.5px] font-bold leading-snug cursor-pointer select-none ${darkMode ? "text-slate-200" : "text-slate-800"}`}>
                            Sunt de acord cu prelucrarea datelor cu caracter personal conform GDPR și declar că datele introduse sunt corecte și complete. *
                          </label>
                        </div>
                      </div>
                    </div>

                    {formError && (
                      <div role="alert" aria-live="assertive" className="p-3 bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-[18px] font-bold rounded-xl text-left leading-snug flex items-start gap-2 shrink-0">
                        <span className="shrink-0 mt-0.5" aria-hidden="true">⚠️</span>
                        <span>{formError}</span>
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={isSubmitting}
                      className="w-full bg-blue-600 hover:bg-blue-700 text-white text-2xl font-bold py-3 px-5 rounded-xl transition-all shadow-lg shadow-blue-900/10 disabled:opacity-50 flex items-center justify-center gap-2.5 shrink-0 cursor-pointer"
                    >
                      {isSubmitting ? (
                        <span className="w-6 h-6 rounded-full border-2 border-white/20 border-b-white animate-spin"></span>
                      ) : (
                        <>
                          <Check className="w-6 h-6 shrink-0" aria-hidden="true" />
                          <span>Confirmați Rezervarea</span>
                        </>
                      )}
                    </button>
                  </form>
                </>
              ) : bookingSuccess ? (
                <div role="status" aria-live="polite" className="overflow-y-auto pr-1 text-center py-4 space-y-5">
                  <div className="w-20 h-20 rounded-full flex items-center justify-center mx-auto bg-emerald-500">
                    <Check className="w-11 h-11 text-white stroke-[3px]" aria-hidden="true" />
                  </div>
                  
                  <h3 id="booking-modal-title" className="text-4xl font-black text-emerald-700 dark:text-emerald-400 leading-tight">
                    Solicitare Înregistrată!
                  </h3>

                  <p className={`text-2xl font-bold leading-snug ${darkMode ? "text-slate-100" : "text-slate-800"}`}>
                    {bookingMessage}
                  </p>

                  {selectedSlotTime && (
                    <div className={`p-4 rounded-2xl border text-2xl leading-snug flex flex-wrap items-center justify-center gap-x-6 gap-y-2 ${darkMode ? "bg-slate-950/50 border-slate-800 text-slate-200" : "bg-blue-50/70 border-blue-200 text-slate-800"}`}>
                      <span><strong>Medic:</strong> {getDoctorName(selectedDoctorId)}</span>
                      <span><strong>Data:</strong> {format(selectedSlotTime, "dd.MM.yyyy")}</span>
                      <span><strong>Ora:</strong> {format(selectedSlotTime, "HH:mm")}</span>
                    </div>
                  )}

                  <ClinicLocationBox
                    darkMode={darkMode}
                    mapsConsent={Boolean(cookieConsent?.externalMaps)}
                  />

                  <button
                    type="button"
                    onClick={handleCloseBookingModal}
                    className="mt-2 px-8 py-3.5 bg-slate-800 hover:bg-slate-700 text-white text-2xl font-bold rounded-xl transition-all outline-none cursor-pointer"
                  >
                    Închide Fereastra
                  </button>
                </div>
              ) : (
                <div role="alert" aria-live="assertive" className="text-center py-6 space-y-4 shrink-0">
                  <div className="w-16 h-16 rounded-full flex items-center justify-center mx-auto bg-rose-500">
                    <AlertTriangle className="w-9 h-9 text-white stroke-[2.5px]" aria-hidden="true" />
                  </div>

                  <h3 id="booking-modal-title" className="text-lg font-black text-rose-700 dark:text-rose-400">
                    Rezervare Nereușită
                  </h3>

                  <p className={`text-xs leading-relaxed ${darkMode ? "text-slate-200" : "text-slate-700"}`}>
                    {bookingMessage}
                  </p>

                  <div className="flex items-center justify-center gap-3 mt-4">
                    <button
                      type="button"
                      onClick={() => {
                        setBookingSuccess(null);
                        setBookingMessage("");
                      }}
                      className="px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl transition-all outline-none cursor-pointer"
                    >
                      Încearcă din nou
                    </button>
                    <button
                      type="button"
                      onClick={handleCloseBookingModal}
                      className="px-5 py-2.5 bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold rounded-xl transition-all outline-none cursor-pointer"
                    >
                      Închide
                    </button>
                  </div>
                </div>
              )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Legal & Compliance Footer */}
      <footer className={`border-t py-6 text-xs ${darkMode ? "bg-slate-950 border-slate-800 text-slate-300" : "bg-slate-50 border-slate-200 text-slate-700"}`}>
        <div className="max-w-7xl mx-auto px-4 sm:px-6 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-left">
            <div className="space-y-0.5">
              <p className="font-black">{INVOICE_SUPPLIERS.medical.name}</p>
              <p>CIF: {INVOICE_SUPPLIERS.medical.cif} • Reg. Com.: {INVOICE_SUPPLIERS.medical.regCom}</p>
              <p>Recepție / Programări: {CLINIC_ADDRESS} • Tel:{" "}
                <a href={`tel:${CLINIC_PHONE}`} className="font-bold text-blue-700 dark:text-blue-400 underline hover:no-underline">
                  {CLINIC_PHONE}
                </a>
              </p>
            </div>
            <div className="space-y-0.5 md:text-right">
              <p className="font-black">{INVOICE_SUPPLIERS.optical.name}</p>
              <p>CIF: {INVOICE_SUPPLIERS.optical.cif} • Reg. Com.: {INVOICE_SUPPLIERS.optical.regCom}</p>
              <p>Email:{" "}
                <a href={`mailto:${INVOICE_SUPPLIERS.optical.email}`} className="font-bold text-blue-700 dark:text-blue-400 underline hover:no-underline">
                  {INVOICE_SUPPLIERS.optical.email}
                </a>
              </p>
            </div>
          </div>

          <nav aria-label="Informații legale și accesibilitate" className={`pt-3 border-t flex flex-wrap items-center justify-between gap-3 ${darkMode ? "border-slate-800" : "border-slate-200"}`}>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <button
                type="button"
                onClick={() => setActiveLegalModal("privacy")}
                className="font-bold text-blue-700 dark:text-blue-400 hover:underline cursor-pointer"
              >
                Politică de confidențialitate (GDPR)
              </button>
              <button
                type="button"
                onClick={() => setActiveLegalModal("terms")}
                className="font-bold text-blue-700 dark:text-blue-400 hover:underline cursor-pointer"
              >
                Termeni și condiții
              </button>
              <button
                type="button"
                onClick={() => setActiveLegalModal("cookies")}
                className="font-bold text-blue-700 dark:text-blue-400 hover:underline cursor-pointer"
              >
                Cookie-uri și preferințe
              </button>
              <button
                type="button"
                onClick={() => setActiveLegalModal("accessibility")}
                className="font-bold text-blue-700 dark:text-blue-400 hover:underline cursor-pointer"
              >
                Declarație de accesibilitate
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <Shield className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
              <span className="font-bold">Conexiune criptată SSL</span>
            </div>
          </nav>

          <p className={`text-[11px] text-center ${darkMode ? "text-slate-400" : "text-slate-600"}`}>
            © 2026 {clinicConfig?.clinicName || "Opticenter Style"}. Toate drepturile rezervate.
          </p>
        </div>
      </footer>

      {cookieConsent === null && (
        <CookieConsentBanner
          darkMode={darkMode}
          onAcceptAll={() => handleUpdateCookieConsent(true)}
          onAcceptEssential={() => handleUpdateCookieConsent(false)}
          onCustomize={() => setActiveLegalModal("cookies")}
        />
      )}

      <LegalComplianceModal
        activeModal={activeLegalModal}
        onClose={() => setActiveLegalModal(null)}
        darkMode={darkMode}
        clinicName={clinicConfig?.clinicName || "Opticenter Style"}
        clinicPhone={CLINIC_PHONE}
        clinicAddress={CLINIC_ADDRESS}
        cookieConsent={cookieConsent}
        onUpdateCookieConsent={handleUpdateCookieConsent}
      />
    </div>
  );
}
