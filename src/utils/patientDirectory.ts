import { collection, deleteDoc, doc, getDoc, getDocs, setDoc, type Firestore } from "firebase/firestore";
import type { Appointment, MedicalRecord } from "../appConstants";

export const PATIENT_DIRECTORY_COLLECTION = "patient_directory";
export const PATIENT_DIRECTORY_LOCAL_KEY = "clinic_patient_directory_v1";
const CHUNK_MAX_CHARS = 150_000;
const MAX_CHUNKS = 50;

export interface PatientDirectoryEntry {
  key: string;
  name: string;
  nameNorm: string;
  birthDate: string;
  cnp: string;
  phone: string;
  phoneDigits: string;
  recordId: string;
  sex: string;
  age: string;
  lastDate: string;
}

export interface PatientDirectoryMeta {
  updatedAt: string;
  count: number;
  chunkCount: number;
  builtBy?: string;
}

export interface LocalPatientDirectoryCache {
  updatedAt: string;
  count: number;
  entries: PatientDirectoryEntry[];
}

export function normalizeDirectoryText(input?: string | null): string {
  return String(input || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function cleanCell(raw?: string | number | null): string {
  return String(raw ?? "")
    .replace(/[\t\r\n]+/g, " ")
    .trim();
}

function normalizePhoneDigits(raw?: string | null): string {
  return String(raw || "").replace(/\D/g, "");
}

export function buildDirectoryKey(
  name?: string | null,
  phone?: string | null,
  cnp?: string | null,
): string {
  const normName = normalizeDirectoryText(name).split(" ").filter(Boolean).sort().join(" ");
  const phoneDigits = normalizePhoneDigits(phone);
  const cnpDigits = normalizePhoneDigits(cnp);
  if (normName && phoneDigits) return `${normName}_${phoneDigits}`;
  if (normName && cnpDigits) return `${normName}_cnp_${cnpDigits}`;
  return `${normName}_${phoneDigits}`;
}

export function formatBirthDateRo(raw?: string | null): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return `${isoMatch[3]}.${isoMatch[2]}.${isoMatch[1]}`;
  }
  return s;
}

export function serializeDirectoryLines(entries: PatientDirectoryEntry[]): string {
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name, "ro"));
  return sorted
    .map((e) =>
      [
        cleanCell(e.name),
        cleanCell(e.birthDate),
        cleanCell(e.cnp),
        cleanCell(e.phone),
        cleanCell(e.recordId),
        cleanCell(e.sex),
        cleanCell(e.age),
        cleanCell(e.lastDate),
      ].join("\t"),
    )
    .join("\n");
}

export function parseDirectoryLines(tsv: string): PatientDirectoryEntry[] {
  if (!tsv || typeof tsv !== "string") return [];
  const lines = tsv.split("\n");
  const result: PatientDirectoryEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = line.split("\t");
    const name = (cols[0] || "").trim();
    if (!name) continue;
    const birthDate = (cols[1] || "").trim();
    const cnp = (cols[2] || "").trim();
    const phone = (cols[3] || "").trim();
    const recordId = (cols[4] || "").trim();
    const sex = (cols[5] || "").trim();
    const age = (cols[6] || "").trim();
    const lastDate = (cols[7] || "").trim();
    result.push({
      key: buildDirectoryKey(name, phone, cnp),
      name,
      nameNorm: normalizeDirectoryText(name),
      birthDate,
      cnp,
      phone,
      phoneDigits: normalizePhoneDigits(phone),
      recordId,
      sex,
      age,
      lastDate,
    });
  }
  return result;
}

export function formatDirectoryTableText(entries: PatientDirectoryEntry[]): string {
  const header = "Nume și prenume\tData nașterii\tCNP\tTelefon";
  const body = [...entries]
    .sort((a, b) => a.name.localeCompare(b.name, "ro"))
    .map((e) =>
      [
        cleanCell(e.name),
        formatBirthDateRo(e.birthDate),
        cleanCell(e.cnp),
        cleanCell(e.phone),
      ].join("\t"),
    );
  return [header, ...body].join("\n");
}

export function mergePatientDirectoryEntries(
  base: PatientDirectoryEntry[],
  incoming: Array<{
    name?: string | null;
    birthDate?: string | null;
    cnp?: string | null;
    phone?: string | null;
    recordId?: string | null;
    sex?: string | null;
    age?: string | number | null;
    lastDate?: string | null;
  }>,
): PatientDirectoryEntry[] {
  const map = new Map<string, PatientDirectoryEntry>();
  for (const item of base) {
    if (item?.key && item?.name) {
      map.set(item.key, item);
    }
  }
  for (const raw of incoming) {
    const name = cleanCell(raw.name);
    if (!name) continue;
    const birthDate = cleanCell(raw.birthDate);
    const cnp = cleanCell(raw.cnp);
    const phone = cleanCell(raw.phone);
    const recordId = cleanCell(raw.recordId);
    const sex = cleanCell(raw.sex);
    const age = cleanCell(raw.age);
    const lastDate = cleanCell(raw.lastDate);
    const key = buildDirectoryKey(name, phone, cnp);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, {
        key,
        name,
        nameNorm: normalizeDirectoryText(name),
        birthDate,
        cnp,
        phone,
        phoneDigits: normalizePhoneDigits(phone),
        recordId,
        sex,
        age,
        lastDate,
      });
    } else {
      const nextLastDate =
        lastDate && (!prev.lastDate || lastDate > prev.lastDate)
          ? lastDate
          : prev.lastDate;
      map.set(key, {
        key,
        name: lastDate && (!prev.lastDate || lastDate >= prev.lastDate) ? name : prev.name,
        nameNorm: normalizeDirectoryText(
          lastDate && (!prev.lastDate || lastDate >= prev.lastDate) ? name : prev.name,
        ),
        birthDate: prev.birthDate || birthDate,
        cnp: prev.cnp || cnp,
        phone: prev.phone || phone,
        phoneDigits: prev.phoneDigits || normalizePhoneDigits(phone),
        recordId: prev.recordId || recordId,
        sex: prev.sex || sex,
        age: prev.age || age,
        lastDate: nextLastDate,
      });
    }
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, "ro"));
}

export function buildDirectoryFromClinicData(
  medicalRecords: MedicalRecord[],
  appointments: Appointment[],
): PatientDirectoryEntry[] {
  const incoming: Array<{
    name?: string | null;
    birthDate?: string | null;
    cnp?: string | null;
    phone?: string | null;
    recordId?: string | null;
    sex?: string | null;
    age?: string | number | null;
    lastDate?: string | null;
  }> = [];

  for (const rec of medicalRecords) {
    if (!rec?.patientName) continue;
    incoming.push({
      name: rec.patientName,
      birthDate: rec.patientBirthDate || "",
      cnp: rec.patientCnp || "",
      phone: rec.patientPhone || "",
      recordId: rec.id || "",
      sex: rec.patientSex || "",
      age: rec.patientAge ?? "",
      lastDate: rec.updatedAt || rec.createdAt || rec.prescriptionHistory?.[0]?.date || "",
    });
  }

  for (const app of appointments) {
    if (!app?.patientName) continue;
    incoming.push({
      name: app.patientName,
      birthDate: app.patientBirthDate || "",
      cnp: app.patientCnp || "",
      phone: app.patientPhone || "",
      recordId: app.medicalRecordId || "",
      sex: app.patientSex || "",
      age: app.patientAge ?? "",
      lastDate: app.startTime || app.createdAt || "",
    });
  }

  return mergePatientDirectoryEntries([], incoming);
}

export function matchesBirthDateQuery(
  rawBirthDate?: string | null,
  rawQuery?: string | null,
): boolean {
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q || q.length < 4) return false;
  const birth = String(rawBirthDate || "").trim().toLowerCase();
  if (!birth) return false;
  const ro = formatBirthDateRo(birth).toLowerCase();
  if (birth.includes(q) || ro.includes(q)) return true;
  const qDigits = q.replace(/\D/g, "");
  if (qDigits.length >= 4 && !/[a-z]/.test(q)) {
    const birthDigits = birth.replace(/\D/g, "");
    const roDigits = ro.replace(/\D/g, "");
    return birthDigits.includes(qDigits) || roDigits.includes(qDigits);
  }
  return false;
}

export function searchPatientDirectory(
  entries: PatientDirectoryEntry[],
  rawQuery: string,
  maxResults = 12,
): PatientDirectoryEntry[] {
  const trimmed = rawQuery.trim();
  if (trimmed.length < 2 || entries.length === 0) return [];
  const qNorm = normalizeDirectoryText(trimmed);
  const qWords = qNorm.split(" ").filter(Boolean);
  const qDigits = trimmed.replace(/\D/g, "");
  const isNumericQuery = qDigits.length >= 3 && !/[a-zA-ZăâîșțĂÂÎȘȚ]/.test(trimmed);

  const hits: PatientDirectoryEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    let matched = false;

    if (qWords.length > 0 && !isNumericQuery) {
      matched = qWords.every((w) => e.nameNorm.includes(w));
    }
    if (!matched && qDigits.length >= 3) {
      if (e.phoneDigits && e.phoneDigits.includes(qDigits)) {
        matched = true;
      } else if (e.cnp && e.cnp.replace(/\D/g, "").includes(qDigits)) {
        matched = true;
      } else if (qDigits.length >= 4 && matchesBirthDateQuery(e.birthDate, trimmed)) {
        matched = true;
      }
    }
    if (!matched && trimmed.length >= 4 && matchesBirthDateQuery(e.birthDate, trimmed)) {
      matched = true;
    }

    if (matched) {
      hits.push(e);
      if (hits.length >= maxResults) break;
    }
  }
  return hits;
}

export function loadLocalPatientDirectory(): LocalPatientDirectoryCache | null {
  try {
    const raw = localStorage.getItem(PATIENT_DIRECTORY_LOCAL_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      updatedAt?: string;
      count?: number;
      tsv?: string;
    };
    if (!parsed || typeof parsed.tsv !== "string") return null;
    const entries = parseDirectoryLines(parsed.tsv);
    return {
      updatedAt: String(parsed.updatedAt || ""),
      count: entries.length,
      entries,
    };
  } catch {
    return null;
  }
}

export function saveLocalPatientDirectory(
  updatedAt: string,
  entries: PatientDirectoryEntry[],
): boolean {
  try {
    const tsv = serializeDirectoryLines(entries);
    const payload = JSON.stringify({
      updatedAt,
      count: entries.length,
      tsv,
    });
    localStorage.setItem(PATIENT_DIRECTORY_LOCAL_KEY, payload);
    return true;
  } catch {
    return false;
  }
}

export function clearLocalPatientDirectory(): void {
  try {
    localStorage.removeItem(PATIENT_DIRECTORY_LOCAL_KEY);
  } catch {
    // ignore storage errors
  }
}

export function splitTsvIntoChunks(tsv: string): string[] {
  if (!tsv) return [];
  const lines = tsv.split("\n");
  const chunks: string[] = [];
  let current: string[] = [];
  let currentLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (currentLen > 0 && currentLen + line.length + 1 > CHUNK_MAX_CHARS) {
      chunks.push(current.join("\n"));
      current = [];
      currentLen = 0;
    }
    current.push(line);
    currentLen += line.length + 1;
  }
  if (current.length > 0) {
    chunks.push(current.join("\n"));
  }
  return chunks.slice(0, MAX_CHUNKS);
}

export async function fetchPatientDirectoryFromFirestore(
  db: Firestore,
  localUpdatedAt?: string,
): Promise<LocalPatientDirectoryCache | null> {
  const metaRef = doc(db, PATIENT_DIRECTORY_COLLECTION, "meta");
  const metaSnap = await getDoc(metaRef);
  if (!metaSnap.exists()) return null;
  const meta = metaSnap.data() as Partial<PatientDirectoryMeta>;
  const remoteUpdatedAt = String(meta.updatedAt || "");
  const chunkCount = Number(meta.chunkCount || 0);
  if (!remoteUpdatedAt || chunkCount <= 0 || chunkCount > MAX_CHUNKS) return null;
  if (localUpdatedAt && localUpdatedAt === remoteUpdatedAt) return null;

  const chunkPromises = Array.from({ length: chunkCount }, (_, idx) =>
    getDoc(doc(db, PATIENT_DIRECTORY_COLLECTION, `chunk_${idx}`)),
  );
  const snaps = await Promise.all(chunkPromises);
  const parts: string[] = [];
  for (const snap of snaps) {
    if (snap.exists()) {
      const data = snap.data() as { data?: string };
      if (typeof data.data === "string" && data.data.length > 0) {
        parts.push(data.data);
      }
    }
  }
  const entries = parseDirectoryLines(parts.join("\n"));
  saveLocalPatientDirectory(remoteUpdatedAt, entries);
  return {
    updatedAt: remoteUpdatedAt,
    count: entries.length,
    entries,
  };
}

export async function publishPatientDirectoryToFirestore(
  db: Firestore,
  entries: PatientDirectoryEntry[],
  builtBy: string,
): Promise<PatientDirectoryMeta> {
  const updatedAt = new Date().toISOString();
  const tsv = serializeDirectoryLines(entries);
  const chunks = splitTsvIntoChunks(tsv);

  const prevMetaSnap = await getDoc(doc(db, PATIENT_DIRECTORY_COLLECTION, "meta"));
  const prevChunkCount = prevMetaSnap.exists()
    ? Number((prevMetaSnap.data() as Partial<PatientDirectoryMeta>).chunkCount || 0)
    : 0;

  await Promise.all(
    chunks.map((data, idx) =>
      setDoc(doc(db, PATIENT_DIRECTORY_COLLECTION, `chunk_${idx}`), {
        idx,
        data,
        updatedAt,
      }),
    ),
  );

  if (prevChunkCount > chunks.length) {
    await Promise.all(
      Array.from({ length: prevChunkCount - chunks.length }, (_, offset) =>
        deleteDoc(
          doc(db, PATIENT_DIRECTORY_COLLECTION, `chunk_${chunks.length + offset}`),
        ).catch(() => {}),
      ),
    );
  }

  const meta: PatientDirectoryMeta = {
    updatedAt,
    count: entries.length,
    chunkCount: chunks.length,
    builtBy: (builtBy || "staff").slice(0, 120),
  };
  await setDoc(doc(db, PATIENT_DIRECTORY_COLLECTION, "meta"), meta);
  saveLocalPatientDirectory(updatedAt, entries);
  return meta;
}

export async function rebuildFullPatientDirectory(
  db: Firestore,
  builtBy: string,
  existingMeds?: MedicalRecord[] | null,
  existingApps?: Appointment[] | null,
): Promise<{ entries: PatientDirectoryEntry[]; meta: PatientDirectoryMeta }> {
  let meds = existingMeds || null;
  let apps = existingApps || null;
  if (!meds) {
    const medSnap = await getDocs(collection(db, "medicalRecords"));
    meds = medSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as MedicalRecord);
  }
  if (!apps) {
    const appSnap = await getDocs(collection(db, "appointments"));
    apps = appSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as Appointment);
  }
  const entries = buildDirectoryFromClinicData(meds, apps);
  const meta = await publishPatientDirectoryToFirestore(db, entries, builtBy);
  return { entries, meta };
}
