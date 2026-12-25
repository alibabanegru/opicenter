import React, { useMemo, useState } from "react";
import { Copy, Check, Download, RefreshCw, Search, Table2, X } from "lucide-react";
import { cn } from "../appConstants";
import {
  formatBirthDateRo,
  formatDirectoryTableText,
  searchPatientDirectory,
  type PatientDirectoryEntry,
} from "../utils/patientDirectory";

interface PatientDirectoryModalProps {
  isOpen: boolean;
  onClose: () => void;
  entries: PatientDirectoryEntry[];
  updatedAt?: string;
  isRebuilding: boolean;
  onRebuild: () => void;
  onSelectPatient: (entry: PatientDirectoryEntry) => void;
  darkMode: boolean;
}

const MAX_VISIBLE_ROWS = 200;

export const PatientDirectoryModal: React.FC<PatientDirectoryModalProps> = ({
  isOpen,
  onClose,
  entries,
  updatedAt,
  isRebuilding,
  onRebuild,
  onSelectPatient,
  darkMode,
}) => {
  const [filterQuery, setFilterQuery] = useState("");
  const [copied, setCopied] = useState(false);

  const filtered = useMemo(() => {
    const q = filterQuery.trim();
    if (!q) return entries.slice(0, MAX_VISIBLE_ROWS);
    return searchPatientDirectory(entries, q, MAX_VISIBLE_ROWS);
  }, [entries, filterQuery]);

  if (!isOpen) return null;

  const formattedUpdated = updatedAt
    ? (() => {
        try {
          const d = new Date(updatedAt);
          if (isNaN(d.getTime())) return "";
          return d.toLocaleString("ro-RO", {
            day: "2-digit",
            month: "2-digit",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          });
        } catch {
          return "";
        }
      })()
    : "";

  const handleCopy = async () => {
    try {
      const text = formatDirectoryTableText(entries);
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API may be unavailable inside restricted iframes
    }
  };

  const handleDownloadTxt = () => {
    try {
      const text = formatDirectoryTableText(entries);
      const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `lista_pacienti_${new Date().toISOString().slice(0, 10)}.txt`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      // ignore download error
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Listă internă pacienți"
      className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5 z-[70]"
      onClick={onClose}
    >
      <div
        className={cn(
          "w-full max-w-4xl max-h-[90vh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden",
          darkMode
            ? "bg-slate-900 border-slate-700 text-slate-100"
            : "bg-white border-slate-200 text-slate-900",
        )}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className={cn(
            "px-5 py-4 border-b flex flex-wrap items-center justify-between gap-3",
            darkMode ? "bg-slate-950/60 border-slate-800" : "bg-slate-50 border-slate-200",
          )}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-xl bg-blue-600 text-white shrink-0">
              <Table2 className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-bold leading-tight truncate">
                Listă rapidă pacienți (tabel text intern)
              </h2>
              <p className={cn("text-xs font-medium", darkMode ? "text-slate-400" : "text-slate-500")}>
                {entries.length > 0
                  ? `${entries.length.toLocaleString("ro-RO")} pacienți indexați${formattedUpdated ? ` • actualizat ${formattedUpdated}` : ""}`
                  : "Lista nu a fost încă generată."}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={onRebuild}
              disabled={isRebuilding}
              className={cn(
                "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed",
                "bg-blue-600 hover:bg-blue-700 text-white",
              )}
              title="Citește o singură dată fișele și programările și actualizează lista rapidă pentru toate calculatoarele clinicii"
            >
              <RefreshCw className={cn("w-3.5 h-3.5", isRebuilding && "animate-spin")} />
              <span>{isRebuilding ? "Se actualizează..." : entries.length > 0 ? "Actualizează lista" : "Generează lista"}</span>
            </button>
            {entries.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={handleCopy}
                  className={cn(
                    "flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer",
                    darkMode
                      ? "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
                      : "bg-white border-slate-300 text-slate-700 hover:bg-slate-100",
                  )}
                  title="Copiază lista în format tabelar"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copied ? "Copiat" : "Copiază"}</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadTxt}
                  className={cn(
                    "flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer",
                    darkMode
                      ? "bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700"
                      : "bg-white border-slate-300 text-slate-700 hover:bg-slate-100",
                  )}
                  title="Descarcă ca fișier text tabelar (.txt)"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>.TXT</span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={onClose}
              className={cn(
                "p-1.5 rounded-lg transition-colors cursor-pointer",
                darkMode ? "hover:bg-slate-800 text-slate-400" : "hover:bg-slate-200 text-slate-600",
              )}
              aria-label="Închide"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Search bar inside modal */}
        {entries.length > 0 && (
          <div className={cn("px-5 py-3 border-b", darkMode ? "border-slate-800" : "border-slate-200")}>
            <div className="relative">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <input
                type="text"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                placeholder="Filtrează instant după nume, data nașterii, CNP sau telefon..."
                className={cn(
                  "w-full pl-9 pr-3 py-2 rounded-lg border text-sm font-medium outline-none focus:ring-2 focus:ring-blue-500",
                  darkMode
                    ? "bg-slate-800 border-slate-700 text-slate-100 placeholder-slate-400"
                    : "bg-slate-50 border-slate-200 text-slate-900 placeholder-slate-400",
                )}
              />
            </div>
          </div>
        )}

        {/* Table body */}
        <div className="flex-1 overflow-auto [scrollbar-width:thin]">
          {entries.length === 0 ? (
            <div className="p-10 text-center space-y-3">
              <Table2 className="w-10 h-10 mx-auto text-slate-400 opacity-70" />
              <p className="text-sm font-semibold">
                Apăsați „Generează lista” pentru a crea tabelul text intern cu toți pacienții.
              </p>
              <p className={cn("text-xs max-w-md mx-auto", darkMode ? "text-slate-400" : "text-slate-500")}>
                Căutarea din bara de sus va folosi exclusiv această listă rapidă la tastare, fără interogări repetate în baza de date.
              </p>
            </div>
          ) : filtered.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500 font-medium">
              Niciun rezultat pentru „{filterQuery}”.
            </div>
          ) : (
            <table className="w-full text-left border-collapse text-xs sm:text-sm">
              <thead
                className={cn(
                  "sticky top-0 z-10 text-[11px] uppercase tracking-wider font-bold border-b",
                  darkMode
                    ? "bg-slate-950 border-slate-800 text-slate-400"
                    : "bg-slate-100 border-slate-200 text-slate-600",
                )}
              >
                <tr>
                  <th className="py-2.5 px-4">Nume și prenume</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Data nașterii</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">CNP</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Telefon</th>
                </tr>
              </thead>
              <tbody className={cn("divide-y", darkMode ? "divide-slate-800" : "divide-slate-100")}>
                {filtered.map((entry) => (
                  <tr
                    key={entry.key}
                    onClick={() => onSelectPatient(entry)}
                    className={cn(
                      "cursor-pointer transition-colors",
                      darkMode ? "hover:bg-slate-800/70" : "hover:bg-blue-50/70",
                    )}
                    title="Click pentru a căuta pacientul în bara de sus"
                  >
                    <td className="py-2 px-4 font-bold">{entry.name}</td>
                    <td className="py-2 px-3 tabular-nums whitespace-nowrap">
                      {formatBirthDateRo(entry.birthDate) || "—"}
                    </td>
                    <td className="py-2 px-3 tabular-nums whitespace-nowrap">
                      {entry.cnp || "—"}
                    </td>
                    <td className="py-2 px-4 tabular-nums whitespace-nowrap">
                      {entry.phone || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Footer */}
        {entries.length > 0 && (
          <div
            className={cn(
              "px-5 py-2.5 border-t flex items-center justify-between text-xs font-medium",
              darkMode ? "bg-slate-950/60 border-slate-800 text-slate-400" : "bg-slate-50 border-slate-200 text-slate-500",
            )}
          >
            <span>
              {filterQuery.trim()
                ? `${filtered.length} potriviri afișate`
                : `Se afișează primii ${Math.min(entries.length, MAX_VISIBLE_ROWS)} din ${entries.length.toLocaleString("ro-RO")} pacienți`}
            </span>
            <span>Click pe un rând pentru căutare directă</span>
          </div>
        )}
      </div>
    </div>
  );
};
