import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Compass,
  HelpCircle,
  Lightbulb,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { useAuth, type UserRole } from '../../contexts/AuthContext';
import { useTutor } from '../../contexts/TutorContext';
import type { TutorGuideItem } from '../../domains/help/eduosHelpCatalog';
import {
  getContextualGuides,
  loadCompletedGuideIds,
  saveCompletedGuideIds,
  searchRoleGuides,
} from '../../domains/help/tutorEngine';

function getRoleDisplayName(role: UserRole | null | undefined): string {
  switch (role) {
    case 'admin':
      return 'Kepala Sekolah';
    case 'tu':
      return 'Tata Usaha';
    case 'curriculum':
      return 'Waka Kurikulum';
    case 'teacher':
      return 'Guru';
    case 'bendahara':
      return 'Bendahara';
    case 'student':
      return 'Siswa';
    case 'super_admin':
      return 'Admin Sekolah';
    case 'exam_committee':
      return 'Panitia Ujian';
    case 'admission_staff':
      return 'Panitia PPDB';
    case 'parent':
      return 'Orang Tua';
    default:
      return 'Pengguna EduOS';
  }
}

export default function TutorDrawer() {
  const { activeRole } = useAuth();
  const {
    isOpen,
    closeTutor,
    activeTab,
    canNavigateTabs,
    navigateToTab,
    startTour,
  } = useTutor();

  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [completedIds, setCompletedIds] = useState<string[]>(() =>
    loadCompletedGuideIds(activeRole)
  );

  useEffect(() => {
    setCompletedIds(loadCompletedGuideIds(activeRole));
    setQuery('');
  }, [activeRole]);

  const { currentTabGuides, allRoleGuides } = useMemo(
    () => getContextualGuides(activeRole, activeTab),
    [activeRole, activeTab]
  );

  // Auto-expand the first contextual guide for the current tab when opened
  useEffect(() => {
    if (!isOpen) return;
    if (currentTabGuides.length > 0) {
      setExpandedId(currentTabGuides[0].id);
    } else if (allRoleGuides.length > 0) {
      setExpandedId(allRoleGuides[0].id);
    }
  }, [isOpen, activeTab, currentTabGuides, allRoleGuides]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeTutor();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, closeTutor]);

  const searchHits = useMemo(
    () => searchRoleGuides(activeRole, query, activeTab),
    [activeRole, query, activeTab]
  );

  const toggleCompleted = (guideId: string) => {
    setCompletedIds((prev) => {
      const next = prev.includes(guideId)
        ? prev.filter((id) => id !== guideId)
        : [...prev, guideId];
      saveCompletedGuideIds(activeRole, next);
      return next;
    });
  };

  if (!isOpen) return null;

  const totalGuides = allRoleGuides.length;
  const doneCount = allRoleGuides.filter((g) => completedIds.includes(g.id)).length;
  const progressPct = totalGuides > 0 ? Math.round((doneCount / totalGuides) * 100) : 0;

  const renderGuideCard = (item: TutorGuideItem, highlightCurrent = false) => {
    const isExpanded = expandedId === item.id;
    const isDone = completedIds.includes(item.id);
    const isOnDifferentTab = Boolean(canNavigateTabs && item.tabId && item.tabId !== activeTab);

    return (
      <div
        key={item.id}
        className={`rounded-xl border transition-all ${
          highlightCurrent
            ? 'border-blue-300 bg-blue-50/40 shadow-xs'
            : 'border-slate-200 bg-white hover:border-slate-300'
        }`}
      >
        <button
          type="button"
          onClick={() => setExpandedId(isExpanded ? null : item.id)}
          className="w-full text-left p-3.5 flex items-start justify-between gap-2.5"
        >
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full ${
                  highlightCurrent
                    ? 'bg-blue-600 text-white'
                    : 'bg-slate-100 text-slate-600'
                }`}
              >
                {highlightCurrent ? `Halaman Aktif · ${item.tabLabel}` : item.tabLabel}
              </span>
              {isDone && (
                <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-full">
                  <CheckCircle2 className="w-3 h-3" />
                  Dipahami
                </span>
              )}
            </div>
            <h4 className="text-xs sm:text-[13px] font-bold text-slate-900 leading-snug">
              {item.title}
            </h4>
            <p className="text-[11px] text-slate-600 leading-relaxed">{item.summary}</p>
          </div>
          <span className="text-slate-400 mt-1 shrink-0">
            {isExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </span>
        </button>

        {isExpanded && (
          <div className="px-3.5 pb-3.5 pt-1 border-t border-slate-100 space-y-3">
            <ol className="space-y-2 text-xs text-slate-700">
              {item.steps.map((stepText, idx) => (
                <li key={idx} className="flex items-start gap-2 leading-relaxed">
                  <span className="w-5 h-5 rounded-full bg-blue-100 text-blue-700 font-bold text-[11px] flex items-center justify-center shrink-0 mt-0.5">
                    {idx + 1}
                  </span>
                  <span>{stepText}</span>
                </li>
              ))}
            </ol>

            {item.tip && (
              <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-[11px] text-amber-900 flex items-start gap-2">
                <Lightbulb className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                <span>{item.tip}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex flex-wrap items-center gap-1.5">
                {item.tourSteps && item.tourSteps.length > 0 && (
                  <button
                    type="button"
                    onClick={() => startTour(item.tourSteps!)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-bold shadow-xs"
                  >
                    <Compass className="w-3.5 h-3.5" />
                    Tunjukkan di Layar
                  </button>
                )}
                {isOnDifferentTab && (
                  <button
                    type="button"
                    onClick={() => {
                      navigateToTab(item.tabId);
                      closeTutor();
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 text-[11px] font-bold"
                  >
                    Buka Menunya
                    <ArrowRight className="w-3 h-3" />
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => toggleCompleted(item.id)}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-colors ${
                  isDone
                    ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                    : 'text-slate-500 hover:bg-slate-100 hover:text-slate-800'
                }`}
              >
                {isDone ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                ) : (
                  <Circle className="w-3.5 h-3.5" />
                )}
                {isDone ? 'Sudah Paham' : 'Tandai Paham'}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  const trimmedQuery = query.trim();

  return (
    <div className="fixed inset-0 z-[60] flex justify-end print:hidden" role="dialog" aria-modal="true" aria-label="Asisten Panduan EduOS">
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-slate-900/35 backdrop-blur-[1px]"
        onClick={closeTutor}
      />

      {/* Slide-over Panel */}
      <aside className="relative z-[61] w-full max-w-md bg-slate-50 h-full shadow-2xl border-l border-slate-200 flex flex-col">
        {/* Header */}
        <div className="bg-white border-b border-slate-200 px-4 py-3.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-blue-600 text-white flex items-center justify-center shrink-0 shadow-xs">
              <HelpCircle className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 leading-tight truncate">
                Asisten Panduan EduOS
              </h3>
              <p className="text-[11px] text-blue-700 font-semibold truncate">
                Mode Peran: {getRoleDisplayName(activeRole)}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={closeTutor}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
            title="Tutup (Esc)"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Search + Progress */}
        <div className="bg-white border-b border-slate-200 px-4 py-3 space-y-2.5">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Cari panduan cepat (mis. LJK, disposisi, RPP, SK)..."
              className="w-full pl-9 pr-8 py-2 text-xs bg-slate-50 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {totalGuides > 0 && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-slate-600">
                  Progres Penguasaan Menu ({doneCount}/{totalGuides})
                </span>
                <span className="font-bold text-emerald-700">{progressPct}%</span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
                <div
                  className="h-full bg-emerald-500 transition-all duration-300"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>
          )}
        </div>

        {/* Guide List */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {trimmedQuery ? (
            <div className="space-y-2.5">
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                Hasil Pencarian ({searchHits.length})
              </p>
              {searchHits.length === 0 ? (
                <div className="rounded-xl bg-white border border-slate-200 p-5 text-center space-y-1.5">
                  <BookOpen className="w-6 h-6 text-slate-400 mx-auto" />
                  <p className="text-xs font-bold text-slate-700">
                    Panduan untuk "{trimmedQuery}" belum ditemukan pada peran {getRoleDisplayName(activeRole)}.
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Coba kata kunci lebih singkat (mis. "surat", "RPP", "LJK", "jadwal", atau "SK").
                  </p>
                </div>
              ) : (
                searchHits.map((hit) => renderGuideCard(hit.item, hit.isCurrentTab))
              )}
            </div>
          ) : (
            <>
              {currentTabGuides.length > 0 && (
                <div className="space-y-2">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-blue-700 flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5" />
                    Panduan untuk Halaman Ini
                  </p>
                  {currentTabGuides.map((g) => renderGuideCard(g, true))}
                </div>
              )}

              <div className="space-y-2">
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  Semua Panduan {getRoleDisplayName(activeRole)}
                </p>
                {allRoleGuides
                  .filter((g) => !currentTabGuides.some((c) => c.id === g.id))
                  .map((g) => renderGuideCard(g, false))}
              </div>
            </>
          )}
        </div>

        {/* Footer Resource-Safe Indicator */}
        <div className="bg-white border-t border-slate-200 px-4 py-2.5 flex items-center justify-between text-[11px] text-slate-500">
          <span>Mode Cepat &amp; Hemat Resource</span>
          <span className="font-semibold text-emerald-700">100% Lokal · 0 Kuota AI</span>
        </div>
      </aside>
    </div>
  );
}
