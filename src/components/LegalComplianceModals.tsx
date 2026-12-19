import React, { useEffect, useState } from "react";
import {
  Shield,
  FileText,
  Cookie,
  Accessibility,
  X,
  ExternalLink,
  Check,
} from "lucide-react";
import { INVOICE_SUPPLIERS } from "../services/invoiceService";

export type LegalModalType = "privacy" | "terms" | "cookies" | "accessibility" | null;

export interface CookieConsentPreferences {
  essential: true;
  externalMaps: boolean;
  decidedAt: string;
}

const COOKIE_CONSENT_KEY = "opticenter_cookie_consent_v1";

export function readCookieConsent(): CookieConsentPreferences | null {
  try {
    const raw = localStorage.getItem(COOKIE_CONSENT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.externalMaps !== "boolean") return null;
    return {
      essential: true,
      externalMaps: parsed.externalMaps,
      decidedAt: typeof parsed.decidedAt === "string" ? parsed.decidedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveCookieConsent(externalMaps: boolean): CookieConsentPreferences {
  const prefs: CookieConsentPreferences = {
    essential: true,
    externalMaps,
    decidedAt: new Date().toISOString(),
  };
  try {
    localStorage.setItem(COOKIE_CONSENT_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
  return prefs;
}

interface CookieConsentBannerProps {
  darkMode: boolean;
  onAcceptAll: () => void;
  onAcceptEssential: () => void;
  onCustomize: () => void;
}

export function CookieConsentBanner({
  darkMode,
  onAcceptAll,
  onAcceptEssential,
  onCustomize,
}: CookieConsentBannerProps) {
  return (
    <div
      role="region"
      aria-label="Preferințe privind modulele cookie și confidențialitatea"
      className={`fixed bottom-4 inset-x-4 z-50 max-w-4xl mx-auto rounded-2xl border p-4 sm:p-5 shadow-2xl ${
        darkMode
          ? "bg-slate-900 border-slate-700 text-slate-100"
          : "bg-white border-slate-300 text-slate-900"
      }`}
    >
      <div className="flex flex-col md:flex-row md:items-center gap-4">
        <div className="flex items-start gap-3 flex-1 min-w-0">
          <div className="p-2 rounded-xl bg-blue-600/10 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5">
            <Cookie className="w-5 h-5" aria-hidden="true" />
          </div>
          <div className="space-y-1 text-left">
            <h2 className="text-sm font-black">
              Preferințe cookie-uri și conținut extern
            </h2>
            <p className={`text-xs leading-relaxed ${darkMode ? "text-slate-300" : "text-slate-700"}`}>
              Folosim stocare locală strict necesară pentru autentificare, preferința de temă și securitatea programărilor. Harta interactivă Google Maps se încarcă doar cu acordul dumneavoastră.{" "}
              <button
                type="button"
                onClick={onCustomize}
                className="font-bold text-blue-700 dark:text-blue-400 underline hover:no-underline cursor-pointer"
              >
                Personalizează preferințele
              </button>
            </p>
          </div>
        </div>
        <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onAcceptEssential}
            className={`px-3.5 py-2 rounded-xl border text-xs font-bold cursor-pointer transition-colors ${
              darkMode
                ? "border-slate-600 bg-slate-800 text-slate-100 hover:bg-slate-700"
                : "border-slate-300 bg-slate-100 text-slate-900 hover:bg-slate-200"
            }`}
          >
            Doar esențiale
          </button>
          <button
            type="button"
            onClick={onAcceptAll}
            className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold cursor-pointer transition-colors"
          >
            Acceptă toate
          </button>
        </div>
      </div>
    </div>
  );
}

interface LegalComplianceModalProps {
  activeModal: LegalModalType;
  onClose: () => void;
  darkMode: boolean;
  clinicName?: string;
  clinicPhone: string;
  clinicAddress: string;
  cookieConsent: CookieConsentPreferences | null;
  onUpdateCookieConsent: (externalMaps: boolean) => void;
}

export function LegalComplianceModal({
  activeModal,
  onClose,
  darkMode,
  clinicName = "Opticenter Style",
  clinicPhone,
  clinicAddress,
  cookieConsent,
  onUpdateCookieConsent,
}: LegalComplianceModalProps) {
  const [mapsEnabledDraft, setMapsEnabledDraft] = useState<boolean>(
    Boolean(cookieConsent?.externalMaps)
  );
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setMapsEnabledDraft(Boolean(cookieConsent?.externalMaps));
    setSavedNotice(false);
  }, [activeModal, cookieConsent?.externalMaps]);

  useEffect(() => {
    if (!activeModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeModal, onClose]);

  if (!activeModal) return null;

  const medical = INVOICE_SUPPLIERS.medical;
  const optical = INVOICE_SUPPLIERS.optical;

  const meta = {
    privacy: {
      title: "Politică de Confidențialitate (GDPR)",
      icon: Shield,
      accent: "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10",
    },
    terms: {
      title: "Termeni și Condiții de Utilizare",
      icon: FileText,
      accent: "text-blue-600 dark:text-blue-400 bg-blue-500/10",
    },
    cookies: {
      title: "Politică Cookie-uri și Preferințe",
      icon: Cookie,
      accent: "text-amber-600 dark:text-amber-400 bg-amber-500/10",
    },
    accessibility: {
      title: "Declarație de Accesibilitate",
      icon: Accessibility,
      accent: "text-indigo-600 dark:text-indigo-400 bg-indigo-500/10",
    },
  }[activeModal];

  const Icon = meta.icon;
  const sectionHeadingCls = `text-sm font-black mt-4 mb-1.5 ${darkMode ? "text-slate-100" : "text-slate-900"}`;
  const bodyCls = `text-xs leading-relaxed ${darkMode ? "text-slate-300" : "text-slate-700"}`;
  const listCls = `list-disc pl-5 space-y-1 text-xs leading-relaxed ${darkMode ? "text-slate-300" : "text-slate-700"}`;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="legal-modal-title"
      className="fixed inset-0 z-[100] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className={`w-full max-w-2xl max-h-[88vh] flex flex-col rounded-2xl border shadow-2xl overflow-hidden ${
          darkMode
            ? "bg-slate-900 border-slate-700 text-slate-100"
            : "bg-white border-slate-200 text-slate-900"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className={`flex items-center justify-between gap-3 px-5 py-4 border-b shrink-0 ${darkMode ? "border-slate-800" : "border-slate-200"}`}>
          <div className="flex items-center gap-3 min-w-0">
            <div className={`p-2 rounded-xl shrink-0 ${meta.accent}`}>
              <Icon className="w-5 h-5" aria-hidden="true" />
            </div>
            <h2 id="legal-modal-title" className="text-base sm:text-lg font-black truncate">
              {meta.title}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Închide fereastra"
            className={`p-2 rounded-xl border cursor-pointer transition-colors shrink-0 ${
              darkMode
                ? "border-slate-700 text-slate-300 hover:bg-slate-800"
                : "border-slate-200 text-slate-700 hover:bg-slate-100"
            }`}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto px-5 py-4 text-left space-y-2">
          {activeModal === "privacy" && (
            <>
              <p className={bodyCls}>
                Această notă de informare explică modul în care <strong>{clinicName}</strong> prelucrează datele cu caracter personal ale pacienților și vizitatorilor, în conformitate cu Regulamentul (UE) 2016/679 (GDPR) și legislația națională aplicabilă.
              </p>

              <h3 className={sectionHeadingCls}>1. Operatorii de date</h3>
              <ul className={listCls}>
                <li>
                  <strong>{medical.name}</strong> — CIF: {medical.cif}, Reg. Com.: {medical.regCom}, sediu: {medical.address}, tel.: {medical.phone}.
                </li>
                <li>
                  <strong>{optical.name}</strong> — CIF: {optical.cif}, Reg. Com.: {optical.regCom}, sediu: {optical.address}, tel.: {optical.phone}, email: {optical.email}.
                </li>
                <li>
                  Punct de lucru / recepție clinică: <strong>{clinicAddress}</strong>, telefon programări: <strong>{clinicPhone}</strong>.
                </li>
              </ul>

              <h3 className={sectionHeadingCls}>2. Date prelucrate și scopuri</h3>
              <ul className={listCls}>
                <li>Date de identificare și contact (nume, prenume, telefon, email, opțional data nașterii, sex și CNP) pentru efectuarea și confirmarea programărilor.</li>
                <li>Date privind starea de sănătate (motive de prezentare, simptome, observații medicale, prescripții) pentru acordarea asistenței medicale oftalmologice și întocmirea fișei pacientului.</li>
                <li>Semnătura electronică olografă pe ecran și consimțământul exprimat pentru dovada acordului informat.</li>
              </ul>

              <h3 className={sectionHeadingCls}>3. Temeiuri legale (Art. 6 și Art. 9 GDPR)</h3>
              <p className={bodyCls}>
                Prelucrarea se realizează în temeiul consimțământului dumneavoastră explicit (Art. 6 alin. 1 lit. a și Art. 9 alin. 2 lit. a), pentru furnizarea serviciilor medicale și executarea programării (Art. 6 alin. 1 lit. b și Art. 9 alin. 2 lit. h), precum și pentru îndeplinirea obligațiilor legale fiscale și medicale (Art. 6 alin. 1 lit. c).
              </p>

              <h3 className={sectionHeadingCls}>4. Destinatari și servicii terțe</h3>
              <p className={bodyCls}>
                Pentru funcționarea sigură a platformei utilizăm infrastructură cloud securizată (Google Firebase Authentication și Cloud Firestore) și protecție împotriva abuzurilor (Google reCAPTCHA Enterprise). Harta interactivă Google Maps este încărcată exclusiv la cererea sau cu acordul dumneavoastră. Linkurile externe către WhatsApp se deschid doar dacă decideți să ne contactați pe acest canal. În cadrul aplicației interne a personalului sunt interogate servicii fără date personale ale pacienților pentru prognoza meteo (Open-Meteo) și cursul valutar (Frankfurter / ExchangeRate API).
              </p>

              <h3 className={sectionHeadingCls}>5. Durata de stocare</h3>
              <p className={bodyCls}>
                Datele medicale și documentele fiscale sunt păstrate pe perioadele impuse de legislația română în domeniul sănătății și fiscalității. Datele aferente solicitărilor de programare neonorate sau anulate sunt păstrate doar pe durata necesară gestionării și evidenței administrative.
              </p>

              <h3 className={sectionHeadingCls}>6. Drepturile dumneavoastră</h3>
              <p className={bodyCls}>
                Aveți dreptul de acces, rectificare, ștergere (în limitele legale), restricționare a prelucrării, opoziție, portabilitate a datelor și retragerea consimțământului. Pentru exercitarea acestor drepturi ne puteți contacta la <strong>{optical.email}</strong> sau telefonic la <strong>{clinicPhone}</strong>.
              </p>
              <p className={bodyCls}>
                De asemenea, aveți dreptul de a depune o plângere la Autoritatea Națională de Supraveghere a Prelucrării Datelor cu Caracter Personal (ANSPDCP):{" "}
                <a
                  href="https://www.dataprotection.ro/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-bold text-blue-700 dark:text-blue-400 underline inline-flex items-center gap-1"
                >
                  www.dataprotection.ro
                  <ExternalLink className="w-3 h-3" aria-hidden="true" />
                </a>
              </p>
            </>
          )}

          {activeModal === "terms" && (
            <>
              <p className={bodyCls}>
                Prezentul document stabilește condițiile de utilizare a portalului online de programări al <strong>{clinicName}</strong> ({medical.name} și {optical.name}).
              </p>

              <h3 className={sectionHeadingCls}>1. Scopul portalului</h3>
              <p className={bodyCls}>
                Portalul permite pacienților autentificați să vizualizeze intervalele orare disponibile și să transmită solicitări de programare pentru consultații oftalmologice sau servicii de optică medicală. Portalul afișează doar disponibilitatea orară, fără a dezvălui datele altor pacienți.
              </p>

              <h3 className={sectionHeadingCls}>2. Confirmarea și anularea programărilor</h3>
              <p className={bodyCls}>
                O solicitare trimisă prin portal devine programare confirmată după validarea telefonică de către recepția clinicii ({clinicPhone}). În situația în care nu puteți ajunge, vă rugăm să ne anunțați telefonic cu cel puțin 24 de ore înainte.
              </p>

              <h3 className={sectionHeadingCls}>3. Obligațiile utilizatorului</h3>
              <ul className={listCls}>
                <li>Furnizarea de date reale, corecte și actualizate (nume, telefon, adresă de email).</li>
                <li>Utilizarea responsabilă a contului de acces și păstrarea confidențialității credențialelor.</li>
                <li>Neutilizarea portalului pentru urgențe medicale majore — în caz de urgență oftalmologică severă, apelați 112 sau prezentați-vă la camera de gardă.</li>
              </ul>

              <h3 className={sectionHeadingCls}>4. Răspundere și lege aplicabilă</h3>
              <p className={bodyCls}>
                Informațiile afișate au caracter organizatoric și nu înlocuiesc consultul medical de specialitate. Orice diferend se soluționează pe cale amiabilă, iar în subsidiar potrivit legislației din România.
              </p>
            </>
          )}

          {activeModal === "cookies" && (
            <>
              <p className={bodyCls}>
                Portalul {clinicName} respectă principiul minimizării datelor și utilizează exclusiv stocare locală tehnică necesară funcționării. Nu folosim cookie-uri de publicitate sau de profilare comportamentală.
              </p>

              <h3 className={sectionHeadingCls}>Preferințele dumneavoastră</h3>
              <div className="space-y-3 mt-2">
                <div className={`p-3.5 rounded-xl border ${darkMode ? "bg-slate-950/60 border-slate-800" : "bg-slate-50 border-slate-200"}`}>
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-xs font-black">Stocare strict necesară</p>
                      <p className={`text-xs mt-0.5 ${darkMode ? "text-slate-300" : "text-slate-600"}`}>
                        Sesiunea de autentificare (Firebase), protecție anti-bot (reCAPTCHA Enterprise), preferința de mod luminos/întunecat și salvarea acestei alegeri.
                      </p>
                    </div>
                    <span className="text-[11px] font-black uppercase px-2.5 py-1 rounded-lg bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 shrink-0">
                      Mereu activ
                    </span>
                  </div>
                </div>

                <label className={`flex items-start justify-between gap-3 p-3.5 rounded-xl border cursor-pointer ${darkMode ? "bg-slate-950/60 border-slate-800" : "bg-slate-50 border-slate-200"}`}>
                  <div>
                    <span className="text-xs font-black block">Conținut extern — Hartă Google Maps</span>
                    <span className={`text-xs mt-0.5 block ${darkMode ? "text-slate-300" : "text-slate-600"}`}>
                      Permite încărcarea automată a hărții interactive încorporate din Google Maps. La încărcare, adresa IP și date tehnice ale browserului pot fi transmise către Google LLC.
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={mapsEnabledDraft}
                    onChange={(e) => {
                      setMapsEnabledDraft(e.target.checked);
                      setSavedNotice(false);
                    }}
                    className="mt-1 h-4 w-4 rounded border-slate-400 text-blue-600 focus:ring-blue-500 shrink-0 cursor-pointer"
                  />
                </label>

                <div className="flex items-center justify-between gap-3 pt-1">
                  <div className="text-xs font-bold text-emerald-700 dark:text-emerald-400" role="status" aria-live="polite">
                    {savedNotice && (
                      <span className="inline-flex items-center gap-1">
                        <Check className="w-4 h-4" aria-hidden="true" />
                        Preferințele au fost salvate.
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onUpdateCookieConsent(mapsEnabledDraft);
                      setSavedNotice(true);
                    }}
                    className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold cursor-pointer transition-colors"
                  >
                    Salvează preferințele
                  </button>
                </div>
              </div>
            </>
          )}

          {activeModal === "accessibility" && (
            <>
              <p className={bodyCls}>
                <strong>{clinicName}</strong> își propune să ofere un portal digital accesibil tuturor pacienților, inclusiv persoanelor cu dizabilități, în conformitate cu principiile <strong>Directiva (UE) 2019/882 (European Accessibility Act)</strong> și standardul <strong>WCAG 2.1 nivel AA</strong>.
              </p>

              <h3 className={sectionHeadingCls}>Măsuri de accesibilitate implementate</h3>
              <ul className={listCls}>
                <li>Limbajul paginii este declarat corect în limba română (<code>lang="ro"</code>) pentru cititoarele de ecran.</li>
                <li>Link rapid de tip <em>„Salt la conținutul principal”</em> și indicator vizual clar de focalizare la navigarea cu tastatura (<code>:focus-visible</code>).</li>
                <li>Respectarea setării sistemului de operare pentru reducerea mișcării (<code>prefers-reduced-motion</code>), cu eliminarea animațiilor de clipire.</li>
                <li>Suport pentru mod luminos și mod întunecat cu contrast îmbunătățit, dimensiuni de text lizibile și etichete descriptive pe controalele interactive și ferestrele modale.</li>
                <li>Încărcarea fonturilor local, fără dependență de servere externe care pot întârzia afișarea textului.</li>
              </ul>

              <h3 className={sectionHeadingCls}>Sesizarea problemelor de accesibilitate</h3>
              <p className={bodyCls}>
                Lucrăm constant la îmbunătățirea accesibilității aplicației și a portalului. Dacă întâmpinați dificultăți în accesarea unei informații sau în efectuarea unei programări, ne puteți contacta telefonic la <strong>{clinicPhone}</strong> sau prin email la <strong>{optical.email}</strong>, iar echipa noastră vă va asista cu prioritate.
              </p>
            </>
          )}
        </div>

        {/* Footer */}
        <div className={`px-5 py-3 border-t flex justify-end shrink-0 ${darkMode ? "border-slate-800 bg-slate-950/40" : "border-slate-200 bg-slate-50"}`}>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold cursor-pointer transition-colors"
          >
            Închide
          </button>
        </div>
      </div>
    </div>
  );
}
