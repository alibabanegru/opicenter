import React from "react";
import { ClipboardList, FileText, X } from "lucide-react";
import { Appointment, cn } from "../appConstants";

interface UnfinishedConsultsModalProps {
  isOpen: boolean;
  onClose: () => void;
  darkMode: boolean;
  appointments: Appointment[];
  getDoctorName: (doctorId: string) => string;
  onOpenRecord: (app: Appointment) => void;
}

const UnfinishedConsultsModal: React.FC<UnfinishedConsultsModalProps> = ({
  isOpen,
  onClose,
  darkMode,
  appointments,
  getDoctorName,
  onOpenRecord,
}) => {
  if (!isOpen) return null;

  const formatTime = (iso?: string) => {
    if (!iso) return "--:--";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "--:--";
    return d.toLocaleTimeString("ro-RO", { hour: "2-digit", minute: "2-digit" });
  };

  return (
    <div className="fixed inset-0 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 z-[85]">
      <div
        className={cn(
          "w-full max-w-xl rounded-2xl border shadow-2xl overflow-hidden flex flex-col max-h-[85vh]",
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
            <div className="p-2 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400">
              <ClipboardList className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-black tracking-tight">
                Consulturi nefinalizate azi ({appointments.length})
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Programări de astăzi fără fișă salvată sau document medical emis.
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

        <div className="p-4 overflow-y-auto space-y-2">
          {appointments.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              Toate consulturile de astăzi până la această oră au fișa salvată.
            </div>
          ) : (
            appointments.map((app) => (
              <div
                key={app.id}
                className={cn(
                  "p-3 rounded-xl border flex items-center justify-between gap-3",
                  darkMode
                    ? "bg-slate-950/60 border-slate-800"
                    : "bg-slate-50 border-slate-200",
                )}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-black px-2 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 shrink-0">
                      {formatTime(app.startTime)}
                    </span>
                    <span className="font-bold text-sm truncate">
                      {app.patientName}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                    {getDoctorName(app.doctorId)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenRecord(app);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold flex items-center gap-1.5 shrink-0 cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>Deschide Fișa</span>
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};

export default UnfinishedConsultsModal;
