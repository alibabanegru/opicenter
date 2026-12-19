import {
  doc,
  setDoc,
  updateDoc,
  deleteDoc,
  type Firestore,
} from "firebase/firestore";

export type OfflineSyncCollection =
  | "appointments"
  | "medicalRecords"
  | "medicalDocuments"
  | "slot_availability";

export type OfflineSyncOpType = "set" | "merge" | "update" | "delete";

export interface OfflineQueueItem {
  key: string; // `${collection}::${docId}`
  collection: OfflineSyncCollection;
  docId: string;
  op: OfflineSyncOpType;
  data?: Record<string, any>;
  createdAt: number;
  updatedAt: number;
  label?: string;
}

export interface OfflineFlushResult {
  syncedCount: number;
  failedCount: number;
  remainingCount: number;
  stoppedByQuota: boolean;
  stoppedByNetwork: boolean;
  lastError: string | null;
}

const DB_NAME = "opticenter_offline_sync_db";
const DB_VERSION = 1;
const STORE_QUEUE = "queue";
const STORE_SNAPSHOTS = "local_snapshots";
const STORE_META = "meta";

const LS_QUEUE_COUNT_KEY = "opticenter_offline_queue_count";
const LS_QUOTA_FLAG_KEY = "opticenter_offline_quota_active";

const queueListeners = new Set<(count: number) => void>();

export function isQuotaOrRateLimitError(err: unknown): boolean {
  if (!err) return false;
  const code = String((err as any)?.code || "").toLowerCase();
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    code.includes("resource-exhausted") ||
    msg.includes("quota") ||
    msg.includes("resource-exhausted") ||
    msg.includes("resource exhausted") ||
    msg.includes("429") ||
    msg.includes("too many requests") ||
    msg.includes("rate limit") ||
    msg.includes("exceeded")
  );
}

export function isNetworkOrOfflineError(err: unknown): boolean {
  if (!err) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  const code = String((err as any)?.code || "").toLowerCase();
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    code.includes("unavailable") ||
    code.includes("failed-precondition") ||
    msg.includes("offline") ||
    msg.includes("unavailable") ||
    msg.includes("network") ||
    msg.includes("failed to fetch") ||
    msg.includes("timeout") ||
    msg.includes("client is offline")
  );
}

export function isQuotaOrOfflineError(err: unknown): boolean {
  return isQuotaOrRateLimitError(err) || isNetworkOrOfflineError(err);
}

export function getOfflineQuotaFlag(): boolean {
  try {
    return localStorage.getItem(LS_QUOTA_FLAG_KEY) === "1";
  } catch {
    return false;
  }
}

export function setOfflineQuotaFlag(active: boolean): void {
  try {
    if (active) {
      localStorage.setItem(LS_QUOTA_FLAG_KEY, "1");
    } else {
      localStorage.removeItem(LS_QUOTA_FLAG_KEY);
    }
  } catch {}
}

export function getCachedOfflineQueueCount(): number {
  try {
    const val = Number(localStorage.getItem(LS_QUEUE_COUNT_KEY) || "0");
    return Number.isFinite(val) && val > 0 ? val : 0;
  } catch {
    return 0;
  }
}

function notifyQueueListeners(count: number): void {
  try {
    localStorage.setItem(LS_QUEUE_COUNT_KEY, String(count));
  } catch {}
  queueListeners.forEach((cb) => {
    try {
      cb(count);
    } catch {}
  });
}

export function subscribeOfflineQueue(cb: (count: number) => void): () => void {
  queueListeners.add(cb);
  const handleStorage = (e: StorageEvent) => {
    if (e.key === LS_QUEUE_COUNT_KEY) {
      const next = Number(e.newValue || "0");
      cb(Number.isFinite(next) && next > 0 ? next : 0);
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", handleStorage);
  }
  return () => {
    queueListeners.delete(cb);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", handleStorage);
    }
  };
}

function stripUndefinedDeep(value: any): any {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value
      .map((v) => stripUndefinedDeep(v))
      .filter((v) => v !== undefined);
  }
  // Skip Firestore sentinel objects (e.g., deleteField()) if any
  if (typeof value._methodName === "string") return undefined;
  const out: Record<string, any> = {};
  Object.keys(value).forEach((k) => {
    const cleaned = stripUndefinedDeep(value[k]);
    if (cleaned !== undefined) {
      out[k] = cleaned;
    }
  });
  return out;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openOfflineDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB nu este disponibil în acest browser."));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_QUEUE)) {
        db.createObjectStore(STORE_QUEUE, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
        const snapStore = db.createObjectStore(STORE_SNAPSHOTS, { keyPath: "key" });
        snapStore.createIndex("by_collection", "collection", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error("Nu s-a putut deschide baza de date locală."));
    };
  });
  return dbPromise;
}

function makeKey(collection: OfflineSyncCollection, docId: string): string {
  return `${collection}::${docId}`;
}

export async function getOfflineQueueItems(): Promise<OfflineQueueItem[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise<OfflineQueueItem[]>((resolve, reject) => {
      const tx = db.transaction(STORE_QUEUE, "readonly");
      const store = tx.objectStore(STORE_QUEUE);
      const req = store.getAll();
      req.onsuccess = () => {
        const items = (req.result || []) as OfflineQueueItem[];
        items.sort((a, b) => a.createdAt - b.createdAt);
        resolve(items);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function getOfflineQueueCount(): Promise<number> {
  try {
    const db = await openOfflineDb();
    const count = await new Promise<number>((resolve, reject) => {
      const tx = db.transaction(STORE_QUEUE, "readonly");
      const store = tx.objectStore(STORE_QUEUE);
      const req = store.count();
      req.onsuccess = () => resolve(Number(req.result || 0));
      req.onerror = () => reject(req.error);
    });
    notifyQueueListeners(count);
    return count;
  } catch {
    return getCachedOfflineQueueCount();
  }
}

export async function enqueueOfflineOp(params: {
  collection: OfflineSyncCollection;
  docId: string;
  op: OfflineSyncOpType;
  data?: Record<string, any>;
  label?: string;
}): Promise<number> {
  const { collection, docId, op, data, label } = params;
  const key = makeKey(collection, docId);
  const now = Date.now();
  const cleanData = data ? stripUndefinedDeep(data) : undefined;

  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_QUEUE, STORE_SNAPSHOTS], "readwrite");
    const qStore = tx.objectStore(STORE_QUEUE);
    const sStore = tx.objectStore(STORE_SNAPSHOTS);

    const existingReq = qStore.get(key);
    existingReq.onsuccess = () => {
      const existing = existingReq.result as OfflineQueueItem | undefined;
      let nextItem: OfflineQueueItem;

      if (op === "delete") {
        nextItem = {
          key,
          collection,
          docId,
          op: "delete",
          createdAt: existing?.createdAt || now,
          updatedAt: now,
          label: label || existing?.label,
        };
        sStore.put({
          key,
          collection,
          docId,
          deleted: true,
          updatedAt: now,
        });
      } else {
        const mergedData =
          op === "set"
            ? cleanData || {}
            : { ...(existing?.data || {}), ...(cleanData || {}) };
        const nextOp: OfflineSyncOpType =
          existing?.op === "set" && (op === "merge" || op === "update")
            ? "set"
            : op === "set"
              ? "set"
              : "merge";
        nextItem = {
          key,
          collection,
          docId,
          op: nextOp,
          data: mergedData,
          createdAt: existing?.createdAt || now,
          updatedAt: now,
          label: label || existing?.label,
        };
        sStore.put({
          key,
          collection,
          docId,
          deleted: false,
          data: { id: docId, ...mergedData },
          updatedAt: now,
        });
      }

      qStore.put(nextItem);
    };
    existingReq.onerror = () => reject(existingReq.error);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  return await getOfflineQueueCount();
}

export async function getOfflineSnapshotsByCollection<T = any>(
  collection: OfflineSyncCollection
): Promise<{ upserts: T[]; deletedIds: Set<string> }> {
  const upserts: T[] = [];
  const deletedIds = new Set<string>();
  try {
    const db = await openOfflineDb();
    const rows = await new Promise<any[]>((resolve, reject) => {
      const tx = db.transaction(STORE_SNAPSHOTS, "readonly");
      const store = tx.objectStore(STORE_SNAPSHOTS);
      const index = store.index("by_collection");
      const req = index.getAll(collection);
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    rows.forEach((r) => {
      if (r.deleted) {
        deletedIds.add(String(r.docId));
      } else if (r.data) {
        upserts.push({ id: r.docId, ...r.data } as T);
      }
    });
  } catch {}
  return { upserts, deletedIds };
}

export async function allocateOfflineTempDocNumber(dateStr: string): Promise<string> {
  try {
    const db = await openOfflineDb();
    const nextNum = await new Promise<number>((resolve, reject) => {
      const tx = db.transaction(STORE_META, "readwrite");
      const store = tx.objectStore(STORE_META);
      const req = store.get("local_doc_counter");
      let allocated = 1;
      req.onsuccess = () => {
        const cur = Number(req.result?.value || 0);
        allocated = (Number.isFinite(cur) && cur > 0 ? cur : 0) + 1;
        store.put({ key: "local_doc_counter", value: allocated, updatedAt: Date.now() });
      };
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => resolve(allocated);
      tx.onerror = () => reject(tx.error);
    });
    return `OFF-${dateStr}-${nextNum}`;
  } catch {
    return `OFF-${dateStr}-${Date.now().toString().slice(-4)}`;
  }
}

async function removeSyncedItemFromLocalDb(key: string): Promise<void> {
  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_QUEUE, STORE_SNAPSHOTS], "readwrite");
    tx.objectStore(STORE_QUEUE).delete(key);
    tx.objectStore(STORE_SNAPSHOTS).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

let isFlushingInProgress = false;

export async function flushOfflineSyncQueue(
  firestoreDb: Firestore,
  onProgress?: (syncedSoFar: number, total: number) => void
): Promise<OfflineFlushResult> {
  if (isFlushingInProgress) {
    const remaining = await getOfflineQueueCount();
    return {
      syncedCount: 0,
      failedCount: 0,
      remainingCount: remaining,
      stoppedByQuota: false,
      stoppedByNetwork: false,
      lastError: "Sincronizarea este deja în desfășurare.",
    };
  }

  isFlushingInProgress = true;
  let syncedCount = 0;
  let failedCount = 0;
  let stoppedByQuota = false;
  let stoppedByNetwork = false;
  let lastError: string | null = null;

  try {
    const items = await getOfflineQueueItems();
    const total = items.length;
    if (total === 0) {
      setOfflineQuotaFlag(false);
      notifyQueueListeners(0);
      return {
        syncedCount: 0,
        failedCount: 0,
        remainingCount: 0,
        stoppedByQuota: false,
        stoppedByNetwork: false,
        lastError: null,
      };
    }

    // Prioritize records -> appointments -> slot_availability -> medicalDocuments
    const priority: Record<OfflineSyncCollection, number> = {
      medicalRecords: 1,
      appointments: 2,
      slot_availability: 3,
      medicalDocuments: 4,
    };
    const ordered = [...items].sort((a, b) => {
      const pa = priority[a.collection] ?? 9;
      const pb = priority[b.collection] ?? 9;
      if (pa !== pb) return pa - pb;
      return a.createdAt - b.createdAt;
    });

    for (const item of ordered) {
      try {
        const ref = doc(firestoreDb, item.collection, item.docId);
        if (item.op === "delete") {
          await deleteDoc(ref);
        } else {
          const payload = stripUndefinedDeep({
            ...(item.data || {}),
            syncedFromOfflineAt: new Date().toISOString(),
          });
          if (item.op === "update") {
            try {
              await updateDoc(ref, payload);
            } catch (upErr: any) {
              const code = String(upErr?.code || "").toLowerCase();
              if (code.includes("not-found")) {
                await setDoc(ref, payload, { merge: true });
              } else {
                throw upErr;
              }
            }
          } else {
            await setDoc(ref, payload, { merge: true });
          }
        }

        // Delete from local IndexedDB ONLY after Firestore confirmed success
        await removeSyncedItemFromLocalDb(item.key);
        syncedCount += 1;
        onProgress?.(syncedCount, total);
      } catch (err: any) {
        failedCount += 1;
        lastError = err instanceof Error ? err.message : String(err);
        if (isQuotaOrRateLimitError(err)) {
          stoppedByQuota = true;
          setOfflineQuotaFlag(true);
          break;
        }
        if (isNetworkOrOfflineError(err)) {
          stoppedByNetwork = true;
          break;
        }
        // Keep failed item locally so no clinical data is lost
      }
    }

    const remainingCount = await getOfflineQueueCount();
    if (remainingCount === 0 && !stoppedByQuota && !stoppedByNetwork) {
      setOfflineQuotaFlag(false);
    }

    return {
      syncedCount,
      failedCount,
      remainingCount,
      stoppedByQuota,
      stoppedByNetwork,
      lastError,
    };
  } finally {
    isFlushingInProgress = false;
  }
}
