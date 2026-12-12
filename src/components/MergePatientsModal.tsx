import React, { useMemo, useState } from "react";
import { GitMerge, Search, X, AlertTriangle, Check } from "lucide-react";
import { MedicalRecord, cn } from "../appConstants";

interface MergePatientsModalProps {
  isOpen: boolean;
  onClose: () => void;
  darkMode: boolean;
  medicalRecords: MedicalRecord[];
  onMerge: (primaryId: string, duplicateId: string) => Promise<void>;
  hasLoadedFullArchive?: boolean;
  onLoadFullArchive?: () => Promise<any>;
  initialPrimaryId?: string | null;
}

const MergePatientsModal: React.FC<MergePatientsModalProps> = ({
  isOpen,
  onClose,
  darkMode,
  medicalRecords,
  onMerge,
  hasLoadedFullArchive = false,
  onLoadFullArchive,
  initialPrimaryId = null,
}) => {
  const [queryText, setQueryText] = useState("");
  const [primaryId, setPrimaryId] = useState<string>(initialPrimaryId || "");
  const [duplicateId, setDuplicateId] = useState<string>("");
  const [isMerging, setIsMerging] = useState(false);
  const [isLoadingArchive, setIsLoadingArchive] = useState(false);
  const [error, setError] = useState<string | null>(null);

  React.useEffect(() => {
    if (isOpen) {
      setError(null);
      if (initialPrimaryId) setPrimaryId(initialPrimaryId);
    } else {
      setQueryText("");
      setDuplicateId("");
      setError(null);
    }
  }, [isOpen, initialPrimaryId]);

  const filteredRecords = useMemo(() => {
    const q = queryText.trim().toLowerCase();
    const list = [...(medicalRecords || [])].sort((a, b) =>
      String(b.updatedAt || b.createdAt || "").localeCompare(
        String(a.updatedAt || a.createdAt || ""),
      ),
    );
    if (!q) return list.slice(0, 40);
    return list
      .filter((r) => {
        const name = (r.patientName || "").toLowerCase();
        const phone = (r.patientPhone || "").toLowerCase();
        const cnp = (r.patientCnp || "").toLowerCase();
        return name.includes(q) || phone.includes(q) || cnp.includes(q);
      })
      .slice(0, 40);
  }, [medicalRecords, queryText]);

  const primaryRec = useMemo(
    () => medicalRecords.find((r) => r.id === primaryId) || null,
    [medicalRecords, primaryId],
  );
  const duplicateRec = useMemo(
    () => medicalRecords.find((r) => r.id === duplicateId) || null,
    [medicalRecords, duplicateId],
  );

  if (!isOpen) return null;

  const handleConfirmMerge = async () => {
    if (!primaryRec || !duplicateRec) {
      setError("Selectați atât fișa principală, cât și fișa duplicată.");
      return;
    }
    if (primaryRec.id === duplicateRec.id) {
      setError("Nu puteți uni aceeași fișă cu ea însăși.");
      return;
    }
    setError(null);
    setIsMerging(true);
    try {
      await onMerge(primaryRec.id, duplicateRec.id);
      onClose();
    } catch (e: any) {
      setError(e?.message || "A apărut o eroare la unificarea fișelor.");
    } finally {
      setIsMerging(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 z-[90]">
      <div
        className={cn(
          "w-full max-w-3xl rounded-2xl border shadow-2xl overflow-hidden flex flex-col max-h-[90vh]",
          darkMode
            ? "bg-slate-900 border-slate-800 text-slate-100"
            : "bg-white border-slate-200 text-slate-900",
        )}
      >
        <div
          className={cn(
            "px-5 py-4 border-b flex items-center justify-between gap-3",
            darkMode ? "border-slate-800" : "border-slate-200",
          )}
        >
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-blue-500/15 text-blue-600 dark:text-blue-400">
              <GitMerge className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-black tracking-tight">
                Unește Fișe Duplicate
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Combină consultațiile, comenzile, programările și documentele într-o singură fișă.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={queryText}
                onChange={(e) => setQueryText(e.target.value)}
                placeholder="Caută după nume, telefon sau CNP..."
                className={cn(
                  "w-full pl-9 pr-3 py-2 rounded-xl border text-sm outline-none focus:ring-2 focus:ring-blue-500/30",
                  darkMode
                    ? "bg-slate-950 border-slate-700 text-slate-100"
                    : "bg-slate-50 border-slate-200 text-slate-900",
                )}
              />
            </div>
            {!hasLoadedFullArchive && onLoadFullArchive && (
              <button
                type="button"
                disabled={isLoadingArchive}
                onClick={async () => {
                  setIsLoadingArchive(true);
                  try {
                    await onLoadFullArchive();
                  } finally {
                    setIsLoadingArchive(false);
                  }
                }}
                className={cn(
                  "px-3 py-2 rounded-xl border text-xs font-bold cursor-pointer disabled:opacity-50",
                  darkMode
                    ? "bg-slate-800 border-slate-700 text-blue-400 hover:bg-slate-700"
                    : "bg-blue-50 border-blue-200 text-blue-700 hover:bg-blue-100",
                )}
              >
                {isLoadingArchive ? "Se încarcă..." : "Încarcă toată arhiva"}
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div
              className={cn(
                "p-3 rounded-xl border",
                primaryRec
                  ? "border-emerald-500/50 bg-emerald-500/5"
                  : darkMode
                    ? "border-slate-800 bg-slate-950/50"
                    : "border-slate-200 bg-slate-50",
              )}
            >
              <div className="flex items-center justify-between mb-1">
                <span className="text-[11px] font-black uppercase tracking-wider text-emerald-600 dark:text-emerald-400">
                  1. Fișa Principală (se păstrează)
                </span>
                {primaryRec && (
                  <button
                    type="button"
                    onClick={() => setPrimaryId("")}
                    className="text-[11px] text-slate-400 hover:text-slate-600 cursor-pointer"
                  >
                    Schimbă
                  </button>
                )}
              </div>
              {primaryRec ? (
                <div className="space-y-0.5 text-xs">
                  <p className="font-bold text-sm">{primaryRec.patientName}</p>
                  <p className="text-slate-500 dark:text-slate-400">
                    Tel: {primaryRec.patientPhone || "—"} • CNP: {primaryRec.patientCnp || "—"}
                  </p>
                  <p className="text-slate-500 dark:text-slate-400">
                    {(primaryRec.prescriptionHistory || []).length} consultații •{" "}
                    {(primaryRec.orderHistory || []).length} comenzi
                  </p>
                </div>
              ) : (
                <p className="text-xs text-slate-400">
                  Alege din lista de mai jos fișa principală.
                </p>
              )}
            </div>

            <div
              className={cn(
                "p-3 rounded-xl border",
                duplicateRec
                  ? "border-amber-500/50 bg-amber-500/5"
                  : darkMode
                    ? "border-slate-800 bg-slate-950/50"
                    : "border-slate-200 bg-slate-50",
              )}
            >
              <div className="flex items-center justify-between mb-1">
                <span className="text-[11px] font-black uppercase tracking-wider text-amber-600 dark:text-amber-400">
                  2. Fișa Duplicată (se contopește & șterge)
                </span>
                {duplicateRec && (
                  <button
                    type="button"
                    onClick={() => setDuplicateId("")}
                    className="text-[11px] text-slate-400 hover:text-slate-600 cursor-pointer"
                  >
                    Schimbă
                  </button>
                )}
              </div>
              {duplicateRec ? (
                <div className="space-y-0.5 text-xs">
                  <p className="font-bold text-sm">{duplicateRec.patientName}</p>
                  <p className="text-slate-500 dark:text-slate-400">
                    Tel: {duplicateRec.patientPhone || "—"} • CNP: {duplicateRec.patientCnp || "—"}
                  </p>
                  <p className="text-slate-500 dark:text-slate-400">
                    {(duplicateRec.prescriptionHistory || []).length} consultații •{" "}
                    {(duplicateRec.orderHistory || []).length} comenzi
                  </p>
                </div>
              ) : (
                <p className="text-xs text-slate-400">
                  Alege din lista de mai jos fișa duplicată.
                </p>
              )}
            </div>
          </div>

          <div
            className={cn(
              "rounded-xl border divide-y max-h-64 overflow-y-auto",
              darkMode
                ? "border-slate-800 divide-slate-800 bg-slate-950/40"
                : "border-slate-200 divide-slate-100 bg-white",
            )}
          >
            {filteredRecords.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                Nu s-au găsit fișe care să corespundă căutării.
              </div>
            ) : (
              filteredRecords.map((rec) => {
                const isPrimary = rec.id === primaryId;
                const isDuplicate = rec.id === duplicateId;
                return (
                  <div
                    key={rec.id}
                    className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-bold truncate">{rec.patientName}</p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        Tel: {rec.patientPhone || "—"}
                        {rec.patientCnp ? ` • CNP: ${rec.patientCnp}` : ""}
                        {rec.patientBirthDate ? ` • DN: ${rec.patientBirthDate}` : ""} •{" "}
                        {(rec.prescriptionHistory || []).length} consult. /{" "}
                        {(rec.orderHistory || []).length} comenzi
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setPrimaryId(rec.id);
                          if (duplicateId === rec.id) setDuplicateId("");
                        }}
                        className={cn(
                          "px-2.5 py-1 rounded-lg text-[11px] font-bold border cursor-pointer",
                          isPrimary
                            ? "bg-emerald-600 border-emerald-600 text-white"
                            : darkMode
                              ? "border-slate-700 text-slate-300 hover:bg-slate-800"
                              : "border-slate-200 text-slate-700 hover:bg-slate-100",
                        )}
                      >
                        {isPrimary ? "Principală" : "Setează Principală"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDuplicateId(rec.id);
                          if (primaryId === rec.id) setPrimaryId("");
                        }}
                        className={cn(
                          "px-2.5 py-1 rounded-lg text-[11px] font-bold border cursor-pointer",
                          isDuplicate
                            ? "bg-amber-600 border-amber-600 text-white"
                            : darkMode
                              ? "border-slate-700 text-slate-300 hover:bg-slate-800"
                              : "border-slate-200 text-slate-700 hover:bg-slate-100",
                        )}
                      >
                        {isDuplicate ? "Duplicată" : "Setează Duplicată"}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {primaryRec && duplicateRec && (
            <div className="p-3 rounded-xl border border-amber-500/40 bg-amber-500/10 text-xs flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
              <span>
                Toate consultațiile, comenzile, programările și documentele din{" "}
                <strong>{duplicateRec.patientName}</strong> vor fi mutate în{" "}
                <strong>{primaryRec.patientName}</strong>, iar fișa duplicată va fi ștearsă definitiv.
              </span>
            </div>
          )}

          {error && (
            <p className="text-xs font-bold text-rose-500">{error}</p>
          )}
        </div>

        <div
          className={cn(
            "px-5 py-3.5 border-t flex items-center justify-end gap-2.5",
            darkMode ? "border-slate-800 bg-slate-900/60" : "border-slate-200 bg-slate-50",
          )}
        >
          <button
            type="button"
            onClick={onClose}
            disabled={isMerging}
            className={cn(
              "px-4 py-2 rounded-xl text-xs font-bold border cursor-pointer",
              darkMode
                ? "border-slate-700 text-slate-300 hover:bg-slate-800"
                : "border-slate-200 text-slate-700 hover:bg-slate-100",
            )}
          >
            Anulează
          </button>
          <button
            type="button"
            onClick={handleConfirmMerge}
            disabled={!primaryRec || !duplicateRec || isMerging}
            className="px-4 py-2 rounded-xl text-xs font-bold bg-blue-600 hover:bg-blue-700 text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Check className="w-4 h-4" />
            <span>{isMerging ? "Se unesc fișele..." : "Confirmă și Unește Fișele"}</span>
          </button>
        </div>
      </div>
    </div>
  );
};

export default MergePatientsModal;
