import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Compass,
  HelpCircle,
  Lightbulb,
  Loader2,
  MessageSquare,
  Search,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useAuth, type UserRole } from '../../contexts/AuthContext';
import { useTutor } from '../../contexts/TutorContext';
import { useTenant } from '../../foundation/tenant/TenantContext';
import type { TutorGuideItem } from '../../domains/help/eduosHelpCatalog';
import { TUTOR_AI_DAILY_LIMIT } from '../../domains/help/tutorAiUtils';
import {
  getContextualGuides,
  loadCompletedGuideIds,
  saveCompletedGuideIds,
  searchRoleGuides,
} from '../../domains/help/tutorEngine';

interface AiTutorMessage {
  id: string;
  sender: 'user' | 'assistant';
  text: string;
  suggestedTabId?: string;
  suggestedGuideId?: string;
  model?: string;
}

const AI_CHAT_SESSION_PREFIX = 'eduos_tutor_ai_chat_v1_';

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

function getQuickStarterPrompts(role: UserRole | null | undefined): string[] {
  switch (role) {
    case 'admin':
      return [
        'Bagaimana cara 1-klik ACC disposisi surat masuk?',
        'Cara memasukkan tugas tambahan 12 JTM di SK Mengajar?',
        'Kenapa SK yang sudah dicabut tidak bisa dihapus permanen?',
      ];
    case 'tu':
      return [
        'Cara foto surat masuk langsung dari HP lalu dibaca AI?',
        'Bagaimana agar lampiran surat tebal tidak memenuhi disk server?',
        'Cara membuat undangan raport massal untuk seluruh siswa?',
      ];
    case 'curriculum':
      return [
        'Urutan menyusun beban mengajar sampai jadwal otomatis?',
        'Bagaimana kaitan Kalender Akademik dengan nilai RPP guru?',
        'Cara mengisi KOSP/CP agar AI RPP guru sesuai sekolah?',
      ];
    case 'teacher':
      return [
        'Kenapa RPP yang baru saya buat belum muncul di daftar arsip?',
        'Cara cetak LJK grid kotak untuk Matematika & kirim ke TU?',
        'Bagaimana cara input nilai UAS dari ujian luar seperti UAMNU?',
      ];
    case 'bendahara':
      return [
        'Cara menyetujui bukti pembayaran SPP siswa?',
        'Di mana melihat daftar tunggakan siswa per kelas?',
      ];
    case 'super_admin':
      return [
        'Kapan akun duplikat boleh dihapus permanen?',
        'Di mana memasang Kunci API Gemini (BYOK) sekolah?',
      ];
    case 'student':
      return [
        'Di mana saya bisa melihat tugas dan buku interaktif guru?',
        'Cara mengunggah bukti pembayaran SPP?',
      ];
    default:
      return [
        'Menu utama apa saja yang tersedia untuk peran saya?',
        'Bagaimana cara mencari panduan fitur dengan cepat?',
      ];
  }
}

function loadSessionChat(role: UserRole | null | undefined): AiTutorMessage[] {
  if (!role || typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage.getItem(`${AI_CHAT_SESSION_PREFIX}${role}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(-16) : [];
  } catch {
    return [];
  }
}

function saveSessionChat(role: UserRole | null | undefined, msgs: AiTutorMessage[]): void {
  if (!role || typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(`${AI_CHAT_SESSION_PREFIX}${role}`, JSON.stringify(msgs.slice(-16)));
  } catch {
    // ignore storage errors
  }
}

export default function TutorDrawer() {
  const { activeRole } = useAuth();
  const { activeTenant } = useTenant();
  const {
    isOpen,
    closeTutor,
    activeTab,
    canNavigateTabs,
    navigateToTab,
    startTour,
  } = useTutor();

  const [drawerMode, setDrawerMode] = useState<'guides' | 'ai'>('guides');
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [completedIds, setCompletedIds] = useState<string[]>(() =>
    loadCompletedGuideIds(activeRole)
  );

  // Lapis-3 AI Chat State (client sessionStorage only — 0 KB MySQL!)
  const [aiMessages, setAiMessages] = useState<AiTutorMessage[]>(() =>
    loadSessionChat(activeRole)
  );
  const [aiInput, setAiInput] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState('');
  const [remainingQuota, setRemainingQuota] = useState<number | null>(null);
  const [dailyLimit, setDailyLimit] = useState<number>(TUTOR_AI_DAILY_LIMIT);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setCompletedIds(loadCompletedGuideIds(activeRole));
    setAiMessages(loadSessionChat(activeRole));
    setQuery('');
    setAiError('');
  }, [activeRole]);

  const { currentTabGuides, allRoleGuides } = useMemo(
    () => getContextualGuides(activeRole, activeTab),
    [activeRole, activeTab]
  );

  const guideById = useMemo(
    () => new Map<string, TutorGuideItem>(allRoleGuides.map((g) => [g.id, g])),
    [allRoleGuides]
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

  useEffect(() => {
    if (drawerMode === 'ai') {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [aiMessages, aiLoading, drawerMode]);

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

  const askAiTutor = async (rawQuestion: string) => {
    const cleanQ = rawQuestion.trim();
    if (!cleanQ || aiLoading) return;
    setAiError('');
    setDrawerMode('ai');

    const userMsg: AiTutorMessage = {
      id: `u_${Date.now()}`,
      sender: 'user',
      text: cleanQ,
    };
    const nextHistory = [...aiMessages, userMsg];
    setAiMessages(nextHistory);
    saveSessionChat(activeRole, nextHistory);
    setAiInput('');
    setAiLoading(true);

    try {
      const res = await fetch('/api/ai/tutor/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          tenantId: activeTenant?.id || 'default',
          activeRole,
          activeTab,
          question: cleanQ,
          history: aiMessages.slice(-3).map((m) => ({
            sender: m.sender,
            text: m.text,
          })),
        }),
      });
      const json = await res.json().catch(() => null);
      if (typeof json?.remainingToday === 'number') {
        setRemainingQuota(json.remainingToday);
      }
      if (typeof json?.dailyLimit === 'number') {
        setDailyLimit(json.dailyLimit);
      }

      if (!res.ok || !json?.success) {
        throw new Error(
          json?.error ||
            'Asisten AI belum bisa merespons saat ini. Pastikan Kunci API AI (BYOK) sekolah sudah aktif atau gunakan tab Panduan & Tur.'
        );
      }

      const botMsg: AiTutorMessage = {
        id: `a_${Date.now()}`,
        sender: 'assistant',
        text: String(json.answer || '').trim(),
        suggestedTabId: json.suggestedTabId || undefined,
        suggestedGuideId: json.suggestedGuideId || undefined,
        model: json.model || undefined,
      };
      const updated = [...nextHistory, botMsg];
      setAiMessages(updated);
      saveSessionChat(activeRole, updated);
    } catch (err: any) {
      setAiError(
        err?.message ||
          'Gagal menghubungi Asisten AI. Silakan gunakan tab Panduan & Tur (0 kuota AI).'
      );
    } finally {
      setAiLoading(false);
    }
  };

  const clearAiChat = () => {
    setAiMessages([]);
    setAiError('');
    saveSessionChat(activeRole, []);
  };

  if (!isOpen) return null;

  const totalGuides = allRoleGuides.length;
  const doneCount = allRoleGuides.filter((g) => completedIds.includes(g.id)).length;
  const progressPct = totalGuides > 0 ? Math.round((doneCount / totalGuides) * 100) : 0;
  const starterPrompts = getQuickStarterPrompts(activeRole);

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
    <div
      className="fixed inset-0 z-[60] flex justify-end print:hidden"
      role="dialog"
      aria-modal="true"
      aria-label="Asisten Panduan EduOS"
    >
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

        {/* 2-Tab Mode Switcher: Lapis 1-2 (Instant Local) vs Lapis 3 (BYOK AI Fallback) */}
        <div className="bg-white border-b border-slate-200 px-4 pt-2 pb-2.5">
          <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-100">
            <button
              type="button"
              onClick={() => setDrawerMode('guides')}
              className={`inline-flex items-center justify-center gap-1.5 py-1.5 px-2.5 rounded-lg text-xs font-bold transition-all ${
                drawerMode === 'guides'
                  ? 'bg-white text-blue-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <BookOpen className="w-3.5 h-3.5" />
              Panduan &amp; Tur
            </button>
            <button
              type="button"
              onClick={() => setDrawerMode('ai')}
              className={`inline-flex items-center justify-center gap-1.5 py-1.5 px-2.5 rounded-lg text-xs font-bold transition-all ${
                drawerMode === 'ai'
                  ? 'bg-white text-indigo-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Bot className="w-3.5 h-3.5" />
              Tanya AI (BYOK)
            </button>
          </div>
        </div>

        {drawerMode === 'guides' ? (
          <>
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
                    <div className="rounded-xl bg-white border border-slate-200 p-5 text-center space-y-3">
                      <BookOpen className="w-6 h-6 text-slate-400 mx-auto" />
                      <div className="space-y-1">
                        <p className="text-xs font-bold text-slate-700">
                          Panduan "{trimmedQuery}" belum ada di daftar cepat {getRoleDisplayName(activeRole)}.
                        </p>
                        <p className="text-[11px] text-slate-500">
                          Anda bisa langsung menanyakannya ke Asisten AI Tutor khusus peran Anda.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void askAiTutor(trimmedQuery)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-xs"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        Tanyakan ke Asisten AI
                      </button>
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
          </>
        ) : (
          /* =============================================================
           * LAPIS 3: TANYA ASISTEN AI (BYOK, ROLE-SCOPED, DAILY QUOTA)
           * ============================================================= */
          <>
            <div className="bg-indigo-50/70 border-b border-indigo-100 px-4 py-2 flex items-center justify-between gap-2 text-[11px]">
              <span className="text-indigo-900 font-semibold">
                {remainingQuota !== null
                  ? `Sisa kuota hemat hari ini: ${remainingQuota}/${dailyLimit}`
                  : `Kuota hemat: maks ${dailyLimit} tanya/hari`}
              </span>
              {aiMessages.length > 0 && (
                <button
                  type="button"
                  onClick={clearAiChat}
                  className="inline-flex items-center gap-1 text-slate-500 hover:text-rose-600 font-semibold"
                  title="Hapus riwayat sesi chat ini"
                >
                  <Trash2 className="w-3 h-3" />
                  Bersihkan
                </button>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {aiMessages.length === 0 && (
                <div className="space-y-3">
                  <div className="rounded-xl bg-white border border-indigo-100 p-3.5 space-y-1.5">
                    <div className="flex items-center gap-2 text-indigo-700 font-bold text-xs">
                      <MessageSquare className="w-4 h-4" />
                      Asisten AI Khusus {getRoleDisplayName(activeRole)}
                    </div>
                    <p className="text-[11px] text-slate-600 leading-relaxed">
                      Gunakan tab ini bila pertanyaan Anda belum terjawab di <strong>Panduan &amp; Tur</strong>.
                      AI hanya membaca peta menu peran Anda sehingga sangat hemat token, dan riwayat hanya tersimpan sementara di browser ini.
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                      Contoh Pertanyaan Cepat
                    </p>
                    <div className="flex flex-col gap-1.5">
                      {starterPrompts.map((promptText, idx) => (
                        <button
                          key={idx}
                          type="button"
                          disabled={aiLoading}
                          onClick={() => void askAiTutor(promptText)}
                          className="text-left px-3 py-2 rounded-xl bg-white hover:bg-indigo-50 border border-slate-200 hover:border-indigo-300 text-xs text-slate-700 hover:text-indigo-900 font-medium transition-colors"
                        >
                          “{promptText}”
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {aiMessages.map((msg) => {
                const matchedGuide = msg.suggestedGuideId
                  ? guideById.get(msg.suggestedGuideId)
                  : undefined;
                const targetTabId = msg.suggestedTabId || matchedGuide?.tabId;
                const canJumpTab = Boolean(canNavigateTabs && targetTabId && targetTabId !== activeTab);

                return (
                  <div
                    key={msg.id}
                    className={`flex ${msg.sender === 'user' ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`max-w-[90%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed space-y-2 ${
                        msg.sender === 'user'
                          ? 'bg-blue-600 text-white rounded-br-sm'
                          : 'bg-white border border-slate-200 text-slate-800 rounded-bl-sm shadow-xs'
                      }`}
                    >
                      <div className="whitespace-pre-line">{msg.text}</div>

                      {msg.sender === 'assistant' && (canJumpTab || matchedGuide) && (
                        <div className="pt-2 border-t border-slate-100 flex flex-wrap gap-1.5">
                          {matchedGuide?.tourSteps && matchedGuide.tourSteps.length > 0 && (
                            <button
                              type="button"
                              onClick={() => startTour(matchedGuide.tourSteps!)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-bold"
                            >
                              <Compass className="w-3 h-3" />
                              Tunjukkan di Layar
                            </button>
                          )}
                          {canJumpTab && targetTabId && (
                            <button
                              type="button"
                              onClick={() => {
                                navigateToTab(targetTabId);
                                closeTutor();
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[11px] font-bold"
                            >
                              Buka Menu {matchedGuide?.tabLabel || ''}
                              <ArrowRight className="w-3 h-3" />
                            </button>
                          )}
                          {matchedGuide && (
                            <button
                              type="button"
                              onClick={() => {
                                setExpandedId(matchedGuide.id);
                                setQuery('');
                                setDrawerMode('guides');
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700 text-[11px] font-semibold"
                            >
                              <BookOpen className="w-3 h-3" />
                              Baca Panduan
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {aiLoading && (
                <div className="flex justify-start">
                  <div className="inline-flex items-center gap-2 rounded-2xl bg-white border border-indigo-200 px-3.5 py-2.5 text-xs text-indigo-700 font-semibold shadow-xs">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    Menyusun panduan singkat...
                  </div>
                </div>
              )}

              {aiError && (
                <div className="rounded-xl bg-rose-50 border border-rose-200 p-3 text-[11px] text-rose-800 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <div className="space-y-1.5">
                    <p>{aiError}</p>
                    <button
                      type="button"
                      onClick={() => setDrawerMode('guides')}
                      className="font-bold underline text-rose-900"
                    >
                      Kembali ke Panduan &amp; Tur (0 Kuota)
                    </button>
                  </div>
                </div>
              )}
              <div ref={chatEndRef} />
            </div>

            {/* Chat Composer */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void askAiTutor(aiInput);
              }}
              className="bg-white border-t border-slate-200 p-3 flex items-center gap-2"
            >
              <input
                type="text"
                value={aiInput}
                maxLength={400}
                disabled={aiLoading || remainingQuota === 0}
                onChange={(e) => setAiInput(e.target.value)}
                placeholder={
                  remainingQuota === 0
                    ? 'Kuota AI hari ini habis — pakai tab Panduan & Tur'
                    : 'Tanya cara pakai menu EduOS...'
                }
                className="flex-1 px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={!aiInput.trim() || aiLoading || remainingQuota === 0}
                className="inline-flex items-center justify-center w-9 h-9 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-45 text-white shrink-0 shadow-xs"
                title="Kirim pertanyaan ke AI"
              >
                <Send className="w-4 h-4" />
              </button>
            </form>
          </>
        )}
      </aside>
    </div>
  );
}
