import React, { useState, useRef, useEffect, useMemo } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { 
  getTeacherSchedulesResult, getTeacherAttendanceLogsResult, getStudentsByClassResult, getTeacherExamSchedulesResult, submitExamReportResult,
  submitStudentAttendanceResult, getTeacherDocumentsResult, saveTeacherDocumentResult,
  deleteTeacherDocumentResult, getCurriculumMasterResult
} from '../../domains/teacher/services';
import { collection, query, where, getDocs, addDoc, deleteDoc, doc, setDoc } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import Papa from 'papaparse';
import { Users, User, FileText, CheckSquare, Award, MessageSquare, AlertCircle, X, Edit2, Eye, Clock, FileDown, RefreshCw, Trash2, Key, Calendar, BookOpen, CheckCircle, Search, Upload, Link as LinkIcon, Sparkles, Copy, Printer, StickyNote, ShieldCheck, LayoutGrid, List, ExternalLink } from 'lucide-react';
import KetersediaanPanel from './KetersediaanPanel';
import TeacherToolsView from './TeacherToolsView';
import PiketPanel from './PiketPanel';
import ProtaPromesPanel from './ProtaPromesPanel';
import WaliKelasPanel from './WaliKelasPanel';
import SupervisiAdministrasiPanel from './SupervisiAdministrasiPanel';
import TeacherTodaySummary from './TeacherTodaySummary';
import TeacherJournalHistoryPanel from './TeacherJournalHistoryPanel';
import TeacherLmsPanel from './TeacherLmsPanel';
import TeacherLegalDocsPanel from './TeacherLegalDocsPanel';
import TeacherStudentEngagementPanel from '../../components/teacher/TeacherStudentEngagementPanel';
import TeacherPersonalAiButton from '../../components/teacher/TeacherPersonalAiModal';
import TeacherSelfPerformanceCard from '../../components/teacher/TeacherSelfPerformanceCard';
import IncomingDispositionInboxWidget from '../../components/legal/IncomingDispositionInboxWidget';
import { exportToCSV } from '../../lib/exportUtils';
import {
  compareClassName,
  comparePersonName,
  compareTextId,
  sortByPersonName,
} from '../../lib/sortUtils';
import { TableSortControl, type TableSortOption } from '../../components/shared/TableSortControl';
import {
  groupConsecutiveScheduleSessions,
  formatSessionOptionLabel,
  isSessionAlreadyLogged,
} from '../../lib/scheduleSessionUtils';
import {
  getEventsOnDate,
  doesEventAffectClass,
  formatAffectedGradesLabel,
  NormalizedCalendarEvent,
} from '../../lib/academicCalendarUtils';
import { getAcademicCalendar, getExamSchedules, getAssessments, saveAssessment, saveGrade } from '../../domains/academic/services';
import { isAcademicFrozen } from '../../domains/academic/freezeService';
import { extractProtaTpOptions, computeStudentSubjectRaport } from '../../domains/academic/raportUtils';
import {
  resolveSemesterKeyFromMaster,
  formatSemesterDisplayName,
  extractProtaChapterOptions,
  type ProtaChapterOption,
} from '../../domains/academic/protaPromesTypes';
import {
  formatProtaTpLabel,
  resolveMatchingTpsForMeetingRange,
} from '../../domains/academic/protaOrderUtils';
import {
  APPRECIATION_BONUS_OPTIONS,
  DISPENSASI_QUICK_REASONS,
} from '../../domains/student/disciplinePointsUtils';
import {
  isDocInActiveAcademicYear,
  isDocArchivedFromOtherYear,
  filterTeacherDocsByArchiveScope,
  extractArchivedYearOptions,
  prepareStructuredRppForNewYear,
  buildClonedDocForActiveYear,
  type TeacherDocArchiveViewScope,
  type TeacherDocRecord,
  type TeacherDocSourceType,
} from '../../domains/academic/teacherDocArchiveUtils';
import {
  INNOVATION_INJECT_QUICK_NAMES,
  INNOVATION_STANDALONE_QUICK_NAMES,
  MIN_INNOVATION_DESIGN_STEPS_LENGTH,
  RPP_INNOVATION_TARGET_STAGE_LABELS,
  validateRppInnovation,
  type RppInnovationMode,
  type RppInnovationTargetStage,
} from '../../domains/academic/rppInnovationUtils';
import { usePeriod } from '../../contexts/PeriodContext';
import { useVirtualMode } from '../../contexts/VirtualModeContext';
import SchoolNotReadyBanner from '../../components/onboarding/SchoolNotReadyBanner';
import { useTenant } from '../../foundation/tenant/TenantContext';
import StructuredRppDocumentModal, {
  StructuredRppDocumentClient,
} from '../../components/academic/StructuredRppDocumentModal';
import StructuredLkpdDocumentModal, {
  StructuredLkpdDocumentClient,
} from '../../components/academic/StructuredLkpdDocumentModal';
import { HybridGeminiBelajarIdModal } from '../../components/academic/HybridGeminiBelajarIdModal';
import { loadSchoolLetterhead } from '../../domains/legal/legalDocumentService';
import { SchoolLetterheadInfo } from '../../domains/legal/legalDocumentTypes';
import { useRegisterTutorTab } from '../../contexts/TutorContext';

const CbtQuestionBankStudio = React.lazy(() => import('../../components/cbt/CbtQuestionBankStudio'));
const StaffProfilePanel = React.lazy(() => import('../../components/shared/StaffProfilePanel'));

export default function TeacherDashboard() {
  const { profile } = useAuth();
  const { activeTenant } = useTenant();
  const { isVirtualMode, vSchedules } = useVirtualMode();
  const [activeTab, setActiveTab] = useState('absensi');
  useRegisterTutorTab(activeTab, setActiveTab);
  const [frozen, setFrozen] = useState(false);
  const [homeroomClass, setHomeroomClass] = useState<string | null>(null);

  React.useEffect(() => { 
    let cancelled = false;
    setHomeroomClass(null);
    (async () => { 
      const {isAcademicFrozen} = await import('../../domains/academic/freezeService'); 
      const isFrz = await isAcademicFrozen();
      if (cancelled) return;
      setFrozen(isFrz); 
      
      const masterRes = await getCurriculumMasterResult();
      if (cancelled) return;
      const homerooms = masterRes.isSuccess && Array.isArray(masterRes.getValue()?.homeroomTeachers)
        ? masterRes.getValue()!.homeroomTeachers!
        : [];
      const ht = homerooms.find((h: any) => h.teacherId === profile?.uid);
      const nextHomeroom = ht?.className || null;
      setHomeroomClass(nextHomeroom);
      if (!nextHomeroom) {
        setActiveTab((prev) => (prev === 'walikelas' ? 'absensi' : prev));
      }
    })(); 
    return () => {
      cancelled = true;
    };
  }, [profile?.uid, isVirtualMode]);

  const tabs = [
    { id: 'absensi', label: 'Absensi & Jurnal', icon: <Users className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'interaksi', label: 'Siswa & Ekskul', icon: <MessageSquare className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'piket', label: 'Guru Piket', icon: <AlertCircle className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    ...(homeroomClass ? [{ id: 'walikelas', label: 'Wali Kelas', icon: <Users className="w-4 h-4 shrink-0" strokeWidth={1.5} /> }] : []),
    { id: 'promes', label: 'Prota & Promes', icon: <BookOpen className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'materi', label: 'RPP & LKPD', icon: <FileText className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'lms', label: 'Kelas Digital (LMS)', icon: <CheckSquare className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'cbt_bank', label: 'Bank Soal CBT', icon: <BookOpen className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'nilai', label: 'Input Nilai', icon: <Award className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'supervisi', label: 'Supervisi Admin', icon: <CheckCircle className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'legal', label: 'Berkas Legal', icon: <ShieldCheck className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'profil', label: 'Profil & Rekam Jejak', icon: <User className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'catatan', label: 'Catatan Khusus', icon: <MessageSquare className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'ketersediaan', label: 'Ketersediaan Waktu', icon: <Clock className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'tools', label: 'Alat Guru', icon: <Key className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
  ];

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-2xl shadow-[0_1px_2px_rgba(0,0,0,0.04)] border border-neutral-900/[0.08] p-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-xl sm:text-2xl font-semibold tracking-[-0.015em] text-neutral-900">
            Dashboard Guru
          </h2>
          <p className="text-neutral-500 text-sm mt-1">
            Kelola kelas, absensi, materi, bank soal, dan nilai siswa
          </p>
        </div>
        <TeacherPersonalAiButton />
      </div>

      <SchoolNotReadyBanner roleLabel="Guru" />

      <TeacherTodaySummary profile={profile} frozen={frozen} onNavigateTab={setActiveTab} />

      <TeacherSelfPerformanceCard tenantId={activeTenant?.id} onNavigateTab={setActiveTab} />

      <IncomingDispositionInboxWidget />

      <div className="bg-white rounded-2xl shadow-[0_1px_2px_rgba(0,0,0,0.04)] border border-neutral-900/[0.08] overflow-hidden">
        <div className="px-4 sm:px-5 py-2.5 bg-neutral-50/80 border-b border-neutral-900/[0.06]">
          <nav className="flex items-center gap-1 overflow-x-auto lg:flex-wrap lg:overflow-visible" aria-label="Navigasi Dashboard Guru">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                data-tour={`tour-tab-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                className={`whitespace-nowrap px-3 py-1.5 rounded-lg border font-medium text-xs sm:text-[13px] flex items-center gap-2 transition-colors duration-150 ${
                  activeTab === tab.id
                    ? 'bg-white text-neutral-900 border-neutral-900/[0.08] shadow-[0_1px_2px_rgba(0,0,0,0.05)]'
                    : 'border-transparent text-neutral-600 hover:text-neutral-900 hover:bg-neutral-200/50'
                }`}
              >
                <span className={activeTab === tab.id ? 'text-blue-700' : 'text-neutral-500'}>
                  {tab.icon}
                </span>
                <span>{tab.label}</span>
              </button>
            ))}
          </nav>
        </div>

        <div className="p-6">
          {activeTab === 'absensi' && <AbsensiPanel profile={profile} frozen={frozen} />}
          {activeTab === 'interaksi' && <TeacherStudentEngagementPanel profile={profile} homeroomClass={homeroomClass} frozen={frozen} />}
          {activeTab === 'piket' && <PiketPanel profile={profile} frozen={frozen} />}
          {activeTab === 'walikelas' && homeroomClass && <WaliKelasPanel profile={profile} className={homeroomClass} frozen={frozen} />}
          {activeTab === 'promes' && <ProtaPromesPanel />}
          {activeTab === 'materi' && <MateriPanel profile={profile} frozen={frozen} />}
          {activeTab === 'lms' && <TeacherLmsPanel profile={profile} frozen={frozen} />}
          {activeTab === 'cbt_bank' && (
            <React.Suspense
              fallback={
                <div className="py-12 text-center text-sm text-gray-500">
                  Memuat Studio Bank Soal CBT...
                </div>
              }
            >
              <CbtQuestionBankStudio mode="teacher" />
            </React.Suspense>
          )}
          {activeTab === 'nilai' && <NilaiPanel profile={profile} frozen={frozen} />}
          {activeTab === 'supervisi' && <SupervisiAdministrasiPanel />}
          {activeTab === 'legal' && <TeacherLegalDocsPanel profile={profile} />}
          {activeTab === 'profil' && (
            <React.Suspense
              fallback={
                <div className="py-12 text-center text-sm text-gray-500">
                  Memuat Profil &amp; Rekam Jejak Penugasan...
                </div>
              }
            >
              <StaffProfilePanel />
            </React.Suspense>
          )}
          {activeTab === 'catatan' && <CatatanPanel profile={profile} frozen={frozen} />}
          {activeTab === 'ketersediaan' && <KetersediaanPanel />}
          {activeTab === 'tools' && <TeacherToolsView />}
        </div>
      </div>
    </div>
  );
}

function AbsensiPanel({ profile, frozen }: any) {
  const { activeTenant } = useTenant();
  const { activeYear, viewingYear } = usePeriod();
  const effectiveYearId = (viewingYear || activeYear)?.id || '';
  const { isVirtualMode, vSchedules } = useVirtualMode();
  const [absensiSubTab, setAbsensiSubTab] = useState<'form' | 'history'>('form');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [status, setStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const [waNote, setWaNote] = useState<string>('');
  const [pertemuan, setPertemuan] = useState('1');
  const [tanggal, setTanggal] = useState(new Date().toISOString().split('T')[0]);
  const [materi, setMateri] = useState('');
  const [lastTaughtNote, setLastTaughtNote] = useState('');
  const [classCondition, setClassCondition] = useState('Kondusif');
  const [targetAchieved, setTargetAchieved] = useState(true);
  const [homework, setHomework] = useState('');
  const [classDocs, setClassDocs] = useState<any[]>([]);
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>([]);
  const [showSaveConfirmModal, setShowSaveConfirmModal] = useState(false);
  const [quickNoteStudent, setQuickNoteStudent] = useState<any | null>(null);
  const [quickNoteText, setQuickNoteText] = useState('');
  const [quickNoteSaving, setQuickNoteSaving] = useState(false);
  const [quickNoteSavedMsg, setQuickNoteSavedMsg] = useState('');
  
  const [students, setStudents] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [attendanceViewMode, setAttendanceViewMode] = useState<'grid' | 'list'>(() => {
    try {
      return localStorage.getItem('teacher_attendance_view_mode') === 'list' ? 'list' : 'grid';
    } catch {
      return 'grid';
    }
  });
  const [studentSearch, setStudentSearch] = useState('');
  const [showReminder, setShowReminder] = useState(true);
  const [holidayName, setHolidayName] = useState<string | null>(null);
  const [todayCalendarEvents, setTodayCalendarEvents] = useState<NormalizedCalendarEvent[]>([]);
  
  const [todaySchedules, setTodaySchedules] = useState<any[]>([]);
  const [todayExamSchedules, setTodayExamSchedules] = useState<any[]>([]);
  const [mergedTimeline, setMergedTimeline] = useState<any[]>([]);
  const [todayAttendanceLogs, setTodayAttendanceLogs] = useState<any[]>([]);
  const [selectedScheduleId, setSelectedScheduleId] = useState<string>('');
  const [selectedClass, setSelectedClass] = useState<string>('');
  const [selectedSubject, setSelectedSubject] = useState<string>('');
  const [isClassSelected, setIsClassSelected] = useState(false);
  const activeTimelineSession = mergedTimeline.find(s => s.id === selectedScheduleId) || null;
  const isExamMode = activeTimelineSession?.isExam || false;

  const refreshTodayAttendanceLogs = async (targetDate: string) => {
    if (!profile?.uid) return;
    try {
      const snap = await getDocs(query(collection(db, 'attendance_logs'), where('teacherId', '==', profile.uid)));
      const logs = snap.docs
        .map((d) => ({ id: d.id, ...(d.data() as any) }))
        .filter((l) => String(l.tanggal || l.date || '') === targetDate);
      setTodayAttendanceLogs(logs);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    refreshTodayAttendanceLogs(tanggal);
  }, [profile?.uid, tanggal]);
  
  const [lastSessionInfo, setLastSessionInfo] = useState<{
    pertemuan: number;
    materi: string;
    lastTaughtNote?: string;
    targetAchieved?: boolean;
    linkedDocs?: any[];
    linkedDocIds?: string[];
    tanggal?: string;
  } | null>(null);

  React.useEffect(() => {
    if (!profile?.uid) return;
    const fetchSchedulesAndDetect = async () => {
      try {
        const curr = new Date();
        const yyyy = curr.getFullYear();
        const mm = String(curr.getMonth() + 1).padStart(2, '0');
        const dd = String(curr.getDate()).padStart(2, '0');
        const dateStr = `${yyyy}-${mm}-${dd}`;

        // 1. Cek kalender akademik (4 tipe agenda + cakupan tingkat kelas)
        let activeCalEvents: NormalizedCalendarEvent[] = [];
        const calRes = await getAcademicCalendar(activeTenant?.id);
        if (calRes.isSuccess && Array.isArray(calRes.getValue()?.academic_calendar)) {
          activeCalEvents = getEventsOnDate(calRes.getValue()!.academic_calendar, dateStr);
        }
        setTodayCalendarEvents(activeCalEvents);

        const holidayEv = activeCalEvents.find((ev) => ev.eventType === 'HOLIDAY');
        if (holidayEv) {
          setHolidayName(holidayEv.description || 'Hari Libur Resmi');
          setTodaySchedules([]);
          setTodayExamSchedules([]);
          setMergedTimeline([]);
          setIsClassSelected(false);
          setLoading(false);
          return;
        } else {
          setHolidayName(null);
        }

        let scheds: any[] = [];
        let examScheds: any[] = [];

        if (isVirtualMode) {
          scheds = vSchedules.filter(s => s.teacherId === profile.uid);
        } else {
          const res = await getTeacherSchedulesResult(profile.uid);
          if (res.isSuccess) scheds = res.getValue();
        }

        // Load published exam supervisor schedules in BOTH Live & Virtual Mode
        const examRes = await getTeacherExamSchedulesResult(profile.uid);
        if (examRes.isSuccess) {
          examScheds = (examRes.getValue() || []).filter((e: any) => e.date === dateStr && e.status === 'published');
        }
        
        // 2. Detect current day (0 = Senin, 1 = Selasa...)
        const dayMap = [6, 0, 1, 2, 3, 4, 5]; // Date.getDay() 0=Sunday, 1=Monday
        const todayIdx = dayMap[new Date().getDay()];
        
        // Match today's regular schedules, suspending ONLY classes covered by EXAM / ACTIVITY (suspendKbm) blocks
        const suspendingBlocks = activeCalEvents.filter((ev) => ev.suspendKbm);
        const todayScheds = scheds.filter((s: any) => {
          if (s.dayIndex !== todayIdx) return false;
          const suspendedForClass = suspendingBlocks.some((ev) => doesEventAffectClass(ev, s.className));
          return !suspendedForClass;
        });

        // Group consecutive JP slots of the same class & subject into ONE teaching session (e.g., Jam ke-1–2 = 2 JP)
        const groupedSessions = groupConsecutiveScheduleSessions(todayScheds);

        // Merge grouped regular KBM sessions with published exam supervisor sessions and sort chronologically
        const timeline = [
          ...groupedSessions,
          ...examScheds.map(e => ({ ...e, isExam: true, displayTime: e.startTime || '00:00' }))
        ].sort((a: any, b: any) => {
          const aKey = a.startTime || String(a.periodIndex ?? 0).padStart(2, '0');
          const bKey = b.startTime || String(b.periodIndex ?? 0).padStart(2, '0');
          return String(aKey).localeCompare(String(bKey));
        });
        
        setTodaySchedules(groupedSessions);
        setTodayExamSchedules(examScheds);
        setMergedTimeline(timeline);

        if (timeline.length > 0) {
          handleScheduleSelect(timeline[0], timeline[0].id);
        } else {
          setIsClassSelected(false);
          setLoading(false);
        }
      } catch (e) {
        console.error(e);
        setLoading(false);
      }
    };
    fetchSchedulesAndDetect();
  }, [profile?.uid, activeTenant?.id, isVirtualMode, vSchedules]);

  const handleScheduleSelect = async (schedule: any, scheduleId: string) => {
    setSelectedScheduleId(scheduleId);
    setSelectedClass(schedule.className || schedule.roomName);
    setSelectedSubject(schedule.subject);
    setIsClassSelected(true);
    setMateri('');
    setLastTaughtNote('');
    setSelectedDocIds([]);
    
    if (schedule.isExam) {
      setClassDocs([]);
      setLoading(true);
      try {
        const { getExamRooms } = await import('../../domains/academic/services');
        const rooms = await getExamRooms();
        const room = rooms.find((r: any) => r.id === schedule.roomId);
        if (room) {
          setStudents(
            sortByPersonName(
              room.students.map((s: any) => ({
                ...s,
                uid: s.uid || s.id,
                status: 'H',
              })),
              (s: any) => s.name,
              'asc'
            )
          );
        }
      } catch (e) {
        console.error(e);
      } finally {
        setLoading(false);
      }
    } else {
      const [_, lastMeta] = await Promise.all([
        fetchStudentsForClass(schedule.className),
        fetchLastSession(schedule.className, schedule.subject)
      ]);
      await fetchDocsForClassSubject(
        schedule.className,
        schedule.subject,
        lastMeta.nextPertemuan,
        lastMeta.prevSession
      );
    }
  };

  const fetchLastSession = async (className: string, subject: string) => {
    try {
      const res = await (await import('../../domains/teacher/services')).getLastSessionResult(profile!.uid, className, subject);
      if (res.isSuccess && res.getValue()) {
        const lastLog = res.getValue();
        const lastPertemuan = Number(lastLog.pertemuan) || 0;
        const nextP = lastPertemuan + 1;
        const info = {
          pertemuan: lastPertemuan,
          materi: lastLog.materi || '-',
          lastTaughtNote: lastLog.lastTaughtNote || '',
          targetAchieved: lastLog.targetAchieved,
          linkedDocs: Array.isArray(lastLog.linkedDocs) ? lastLog.linkedDocs : [],
          linkedDocIds: Array.isArray(lastLog.linkedDocIds) ? lastLog.linkedDocIds : [],
          tanggal: lastLog.tanggal || lastLog.date || '',
        };
        setPertemuan(String(nextP));
        setLastSessionInfo(info);
        setShowReminder(true);
        return { nextPertemuan: nextP, prevSession: info };
      } else {
        setPertemuan('1');
        setLastSessionInfo(null);
        return { nextPertemuan: 1, prevSession: null };
      }
    } catch (error) {
      console.error("Error fetching last session:", error);
      setPertemuan('1');
      setLastSessionInfo(null);
      return { nextPertemuan: 1, prevSession: null };
    }
  };

  const fetchDocsForClassSubject = async (
    className: string,
    subject: string,
    currentPertemuanNum: number,
    prevSession: { targetAchieved?: boolean; linkedDocIds?: string[] } | null
  ) => {
    if (!profile?.uid) return;
    try {
      const docRes = await getTeacherDocumentsResult(profile.uid);
      if (!docRes.isSuccess) {
        setClassDocs([]);
        return;
      }
      const normCls = String(className || '').trim().toLowerCase();
      const normSubj = String(subject || '').trim().toLowerCase();
      const scoped = (docRes.getValue() || [])
        .filter((d: any) => {
          const tenantOk = !d.tenantId || !activeTenant?.id || d.tenantId === activeTenant.id;
          const yearOk = isDocInActiveAcademicYear(d, effectiveYearId || null);
          const clsOk = String(d.className || '').trim().toLowerCase() === normCls;
          const subjOk = String(d.subject || '').trim().toLowerCase() === normSubj;
          return tenantOk && yearOk && clsOk && subjOk;
        })
        .map((d: any) => {
          const startP = Number(d.pertemuan) || 1;
          const endP = Number(d.pertemuanAkhir || d.pertemuan) || startP;
          const matchesPertemuan = currentPertemuanNum >= startP && currentPertemuanNum <= endP;
          return { ...d, startP, endP, matchesPertemuan };
        })
        .sort((a: any, b: any) => {
          if (a.matchesPertemuan !== b.matchesPertemuan) return a.matchesPertemuan ? -1 : 1;
          return a.startP - b.startP;
        });

      setClassDocs(scoped);

      // Auto-preselect: continue same RPP/LKPD if previous session was not finished, else docs matching this meeting range
      const validIds = new Set(scoped.map((d: any) => d.id));
      let preselect: string[] = [];
      if (prevSession && prevSession.targetAchieved === false && Array.isArray(prevSession.linkedDocIds)) {
        preselect = prevSession.linkedDocIds.filter((id) => validIds.has(id));
      }
      if (preselect.length === 0) {
        preselect = scoped.filter((d: any) => d.matchesPertemuan).map((d: any) => d.id);
      }
      setSelectedDocIds(preselect);
    } catch (err) {
      console.error('Error loading related RPP/LKPD:', err);
      setClassDocs([]);
    }
  };

  const toggleDocSelection = (docId: string) => {
    setSelectedDocIds((prev) => (prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId]));
  };

  const fetchStudentsForClass = async (className: string) => {
    setLoading(true);
    try {
      const res = await (await import('../../domains/teacher/services')).getStudentsByClassResult(className);
      const data = res.isSuccess
        ? sortByPersonName(
            res.getValue().map((u: any) => ({ ...u, uid: u.id, status: 'H' })),
            (u: any) => u.name,
            'asc'
          )
        : [];
      setStudents(data);
    } catch (error) {
      console.error("Error fetching students:", error);
    } finally {
      setLoading(false);
    }
  };

  const setStudentStatus = (id: string, newStatus: string) => {
    if (frozen) return;
    setStudents((prev) =>
      prev.map((s) =>
        s.uid === id
          ? {
              ...s,
              status: newStatus,
              dispNote: newStatus === 'D' ? s.dispNote || 'Tugas OSIS / Sekolah' : '',
            }
          : s
      )
    );
  };

  const setStudentDispNote = (id: string, dispNote: string) => {
    if (frozen) return;
    setStudents((prev) => prev.map((s) => (s.uid === id ? { ...s, dispNote } : s)));
  };

  const handleSwitchAttendanceView = (mode: 'grid' | 'list') => {
    setAttendanceViewMode(mode);
    try {
      localStorage.setItem('teacher_attendance_view_mode', mode);
    } catch {
      // ignore
    }
  };

  const ATTENDANCE_STATUS_OPTIONS = [
    {
      id: 'H',
      label: 'Hadir Tepat Waktu (+4 Poin)',
      shortLabel: 'Hadir',
      bar: 'bg-emerald-500',
      badge: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      activeBtn: 'bg-emerald-600 text-white shadow-2xs',
      idleBtn: 'bg-white text-slate-500 border border-slate-200/80 hover:bg-emerald-50 hover:text-emerald-700 hover:border-emerald-200',
      cardRing: '',
    },
    {
      id: 'D',
      label: 'Dispensasi / Tugas Sekolah — OSIS, Lomba, Panitia (+4 Poin Setara Hadir)',
      shortLabel: 'Dispen',
      bar: 'bg-teal-500',
      badge: 'bg-teal-50 text-teal-800 border-teal-200',
      activeBtn: 'bg-teal-600 text-white shadow-2xs',
      idleBtn: 'bg-white text-slate-500 border border-slate-200/80 hover:bg-teal-50 hover:text-teal-700 hover:border-teal-200',
      cardRing: 'ring-1 ring-teal-300/80',
    },
    {
      id: 'T',
      label: 'Terlambat (+2 Poin)',
      shortLabel: 'Telat',
      bar: 'bg-amber-500',
      badge: 'bg-amber-50 text-amber-800 border-amber-200',
      activeBtn: 'bg-amber-500 text-white shadow-2xs',
      idleBtn: 'bg-white text-slate-500 border border-slate-200/80 hover:bg-amber-50 hover:text-amber-700 hover:border-amber-200',
      cardRing: 'ring-1 ring-amber-300/80',
    },
    {
      id: 'I',
      label: 'Izin Pribadi (+1 Poin)',
      shortLabel: 'Izin',
      bar: 'bg-sky-500',
      badge: 'bg-sky-50 text-sky-700 border-sky-200',
      activeBtn: 'bg-sky-600 text-white shadow-2xs',
      idleBtn: 'bg-white text-slate-500 border border-slate-200/80 hover:bg-sky-50 hover:text-sky-700 hover:border-sky-200',
      cardRing: 'ring-1 ring-sky-300/80',
    },
    {
      id: 'S',
      label: 'Sakit (+2 Poin)',
      shortLabel: 'Sakit',
      bar: 'bg-violet-500',
      badge: 'bg-violet-50 text-violet-700 border-violet-200',
      activeBtn: 'bg-violet-600 text-white shadow-2xs',
      idleBtn: 'bg-white text-slate-500 border border-slate-200/80 hover:bg-violet-50 hover:text-violet-700 hover:border-violet-200',
      cardRing: 'ring-1 ring-violet-300/80',
    },
    {
      id: 'A',
      label: 'Alfa / Tanpa Keterangan (0 Poin)',
      shortLabel: 'Alfa',
      bar: 'bg-rose-500',
      badge: 'bg-rose-50 text-rose-700 border-rose-200',
      activeBtn: 'bg-rose-600 text-white shadow-2xs',
      idleBtn: 'bg-white text-slate-500 border border-slate-200/80 hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200',
      cardRing: 'ring-1 ring-rose-300/80',
    },
  ] as const;

  const [attendanceSort, setAttendanceSort] = useState<'name_asc' | 'name_desc' | 'nisn_asc'>('name_asc');
  const attendanceSortOptions: readonly TableSortOption<'name_asc' | 'name_desc' | 'nisn_asc'>[] = [
    { value: 'name_asc', label: 'Nama A → Z' },
    { value: 'name_desc', label: 'Nama Z → A' },
    { value: 'nisn_asc', label: 'NISN' },
  ];

  const filteredStudents = useMemo(() => {
    const q = studentSearch.trim().toLowerCase();
    const list = !q
      ? students
      : students.filter((s) => {
          const name = String(s.name || '').toLowerCase();
          const nisn = String(s.nisn || s.nis || '').toLowerCase();
          return name.includes(q) || nisn.includes(q);
        });
    return [...list].sort((a, b) => {
      if (attendanceSort === 'name_desc') return comparePersonName(a.name, b.name, 'desc');
      if (attendanceSort === 'nisn_asc') return compareTextId(a.nisn || a.nis, b.nisn || b.nis, 'asc');
      return comparePersonName(a.name, b.name, 'asc');
    });
  }, [students, studentSearch, attendanceSort]);

  const getLoggedRecordForSession = (session: any) => {
    if (!session || session.isExam) return null;
    const samePairCount = mergedTimeline.filter(
      (t) =>
        !t.isExam &&
        String(t.className || '').trim().toLowerCase() === String(session.className || '').trim().toLowerCase() &&
        String(t.subject || '').trim().toLowerCase() === String(session.subject || '').trim().toLowerCase()
    ).length;
    return isSessionAlreadyLogged(session, samePairCount, todayAttendanceLogs);
  };

  const activeSessionLoggedRecord = getLoggedRecordForSession(activeTimelineSession);

  const handleRequestSave = () => {
    if (frozen) {
      alert('Periode akademik sedang dikunci (Frozen). Absensi tidak dapat diubah.');
      return;
    }
    if (isExamMode) {
      executeSaveAttendance();
      return;
    }
    if (activeSessionLoggedRecord) {
      const rangeText = activeTimelineSession?.periodRangeLabel || 'sesi ini';
      const proceed = window.confirm(
        `Perhatian: ${rangeText} (${selectedClass} — ${selectedSubject}) sudah tercatat diabsen hari ini pada Pertemuan ke-${activeSessionLoggedRecord.pertemuan || '-'}.\n\nApakah Anda yakin tetap ingin menyimpan absensi/jurnal tambahan lagi? (Tekan Batal agar tidak terjadi absen ganda)`
      );
      if (!proceed) return;
    }
    // Pre-fill lastTaughtNote gently if empty and materi is filled
    if (!lastTaughtNote.trim() && materi.trim()) {
      setLastTaughtNote(materi.trim());
    }
    setShowSaveConfirmModal(true);
  };

  const executeSaveAttendance = async () => {
    if (frozen) {
      alert('Periode akademik sedang dikunci (Frozen). Absensi tidak dapat diubah.');
      return;
    }
    setShowSaveConfirmModal(false);
    setIsSubmitting(true);
    setStatus('idle');
    setWaNote('');
    try {
      const hadirCount = students.filter(s => s.status === 'H').length;
      const dispensasiCount = students.filter(s => s.status === 'D').length;
      const terlambatCount = students.filter(s => s.status === 'T').length;
      const sakitCount = students.filter(s => s.status === 'S').length;
      const izinCount = students.filter(s => s.status === 'I').length;
      const alfaCount = students.filter(s => s.status === 'A').length;

      const perStudentRecords = students.map(s => ({
        uid: s.uid,
        name: s.name || 'Siswa',
        nis: s.nis || s.nisn || '',
        status: s.status || 'H',
        ...(s.status === 'D' ? { dispNote: String(s.dispNote || 'Tugas Sekolah').trim().slice(0, 180) } : {}),
      }));

      if (isExamMode) {
        const examReportRes = await submitExamReportResult({
          tenantId: activeTenant?.id,
          examScheduleId: selectedScheduleId,
          teacherId: profile.uid,
          teacherName: profile.name,
          roomName: selectedClass,
          subject: selectedSubject,
          date: tanggal,
          notes: materi,
          students: perStudentRecords,
          stats: { hadir: hadirCount, terlambat: terlambatCount, sakit: sakitCount, izin: izinCount, alfa: alfaCount },
        });
        if (examReportRes.isFailure) throw new Error(examReportRes.getError());
      } else {
        const chosenDocs = classDocs
          .filter((d) => selectedDocIds.includes(d.id))
          .map((d) => ({
            id: d.id,
            jenis: d.jenis || 'RPP',
            judul: d.judul || '',
            pertemuan: String(d.pertemuan || ''),
            pertemuanAkhir: String(d.pertemuanAkhir || d.pertemuan || ''),
            fileUrl: d.fileUrl || d.link || '',
          }));
        const hasLinkedRpp = chosenDocs.some((d) => /rpp|modul/i.test(String(d.jenis || '')));

        const log = {
          tenantId: activeTenant?.id,
          teacherId: profile.uid,
          teacherName: profile.name,
          className: selectedClass,
          subject: selectedSubject,
          pertemuan: Number(pertemuan),
          jpCount: activeTimelineSession?.jpCount || 1,
          periodRange: activeTimelineSession?.periodRangeLabel || `Jam ke-${Number(activeTimelineSession?.periodIndex ?? 0) + 1}`,
          sessionKey: activeTimelineSession?.sessionKey || '',
          slotIds: activeTimelineSession?.slotIds || [],
          materi: materi.trim(),
          lastTaughtNote: lastTaughtNote.trim() || materi.trim() || null,
          linkedDocIds: chosenDocs.map((d) => d.id),
          linkedDocs: chosenDocs,
          rppCompliance: hasLinkedRpp ? 'WITH_RPP' : 'WITHOUT_RPP',
          classCondition,
          targetAchieved,
          homework: homework.trim() || null,
          tanggal: tanggal,
          date: tanggal,
          students: perStudentRecords,
          stats: {
            hadir: hadirCount,
            dispensasi: dispensasiCount,
            terlambat: terlambatCount,
            sakit: sakitCount,
            izin: izinCount,
            alfa: alfaCount
          }
        };

        const res = await submitStudentAttendanceResult({ log, studentsToUpdate: [] });
        if (res.isFailure) throw new Error(res.getError());
        const savedLogId = String(res.getValue() || `att_${Date.now()}`);

        // Deterministic, race-free server ledger sync for Student Discipline Points
        await fetch('/api/discipline-points/sync-attendance', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            tenantId: activeTenant?.id,
            logId: savedLogId,
            date: tanggal,
            subject: selectedSubject,
            className: selectedClass,
            records: perStudentRecords,
          }),
        }).catch(() => null);

        // Refetch last session info, today's logged sessions, & refresh RPP/LKPD relation for next meeting
        const [nextMeta] = await Promise.all([
          fetchLastSession(selectedClass, selectedSubject),
          refreshTodayAttendanceLogs(tanggal),
        ]);
        await fetchDocsForClassSubject(selectedClass, selectedSubject, nextMeta.nextPertemuan, nextMeta.prevSession);
        setLastTaughtNote('');
      }

      // Database save succeeded! Mark success immediately before optional WA send.
      setStatus('success');

      const now = new Date();
      const timeString = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
      const [year, month, day] = tanggal.split('-');
      const formattedDateTime = `${day}/${month}/${year} ${timeString}`;

      let rekapAbsensi = `✅ Hadir: ${hadirCount}`;
      if (terlambatCount > 0) rekapAbsensi += `\n🕒 Terlambat: ${terlambatCount}`;
      if (sakitCount > 0) rekapAbsensi += `\n🤒 Sakit: ${sakitCount}`;
      if (izinCount > 0) rekapAbsensi += `\n💌 Izin: ${izinCount}`;
      if (alfaCount > 0) rekapAbsensi += `\n❌ Alfa: ${alfaCount}`;

      const sessionRangeLine = activeTimelineSession?.periodRangeLabel
        ? `\n⏱️ Sesi: ${activeTimelineSession.periodRangeLabel} (${activeTimelineSession.jpCount || 1} JP)`
        : '';
      const reportMessage = `*LAPORAN AKTIVITAS GURU*
📁 Kelas: ${selectedClass} (${selectedSubject})${sessionRangeLine}
📅 ${formattedDateTime}
📚 Pertemuan ke: ${pertemuan}
📝 Materi: ${materi || '-'}

*Rekap Absensi:*
${rekapAbsensi}

Sistem Administrasi Sekolah 🚀`;

      try {
        const response = await fetch('/api/send-wa', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            tenantId: activeTenant?.id,
            message: reportMessage,
          }),
        });
        const data = await response.json().catch(() => ({ success: false }));
        if (!data.success) {
          setWaNote(data.code === 'WA_TOKEN_NOT_CONFIGURED'
            ? 'Absensi tersimpan. (Notifikasi WA grup tidak dikirim karena Fonnte sekolah belum diatur)'
            : `Absensi tersimpan. (WA gagal: ${data.error || 'cek integrasi WA'})`);
        }
      } catch {
        setWaNote('Absensi tersimpan. (Notifikasi WA grup dilewati)');
      }
    } catch (error) {
      console.error(error);
      setStatus('error');
    } finally {
      setIsSubmitting(false);
      setTimeout(() => setStatus('idle'), 6000);
    }
  };

  const handleQuickNoteSave = async (noteLabel: string, categoryLabel = 'Perkembangan Belajar') => {
    if (!quickNoteStudent || !noteLabel.trim()) return;
    setQuickNoteSaving(true);
    try {
      await addDoc(collection(db, 'student_cases'), {
        tenantId: activeTenant?.id || null,
        studentId: quickNoteStudent.uid,
        studentName: quickNoteStudent.name,
        className: selectedClass,
        teacherId: profile?.uid || '',
        teacherName: profile?.name || profile?.email || 'Guru',
        category: categoryLabel,
        notes: `[${selectedSubject || 'KBM'} - ${tanggal}] ${noteLabel.trim()}`,
        source: 'attendance_quick_note',
        createdAt: Date.now(),
      });
      setQuickNoteSavedMsg(`Catatan cepat untuk ${quickNoteStudent.name} tersimpan!`);
      setQuickNoteStudent(null);
      setQuickNoteText('');
      setTimeout(() => setQuickNoteSavedMsg(''), 4000);
    } catch (err) {
      console.error('Quick note error:', err);
      alert('Gagal menyimpan catatan cepat.');
    } finally {
      setQuickNoteSaving(false);
    }
  };

  if (absensiSubTab === 'history') {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 pb-4">
          <h3 className="text-lg font-bold text-gray-900">Absensi &amp; Jurnal KBM</h3>
          <div className="inline-flex bg-gray-100 p-1 rounded-lg">
            <button
              onClick={() => setAbsensiSubTab('form')}
              className="px-3.5 py-1.5 rounded-md text-xs font-semibold text-gray-600 hover:text-gray-900"
            >
              Isi Absensi &amp; Jurnal
            </button>
            <button
              onClick={() => setAbsensiSubTab('history')}
              className="px-3.5 py-1.5 rounded-md text-xs font-semibold bg-white text-blue-700 shadow-2xs"
            >
              Riwayat Jurnal KBM Saya
            </button>
          </div>
        </div>
        <TeacherJournalHistoryPanel profile={profile} />
      </div>
    );
  }

  const todayExamCalendarEvent = todayCalendarEvents.find((ev) => ev.eventType === 'EXAM' && ev.suspendKbm);
  const todayActivityCalendarEvent = todayCalendarEvents.find((ev) => ev.eventType === 'ACTIVITY' && ev.suspendKbm);

  if (!isClassSelected && !loading) {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 pb-4">
          <h3 className="text-lg font-bold text-gray-900">Absensi &amp; Jurnal KBM</h3>
          <div className="inline-flex bg-gray-100 p-1 rounded-lg">
            <button
              onClick={() => setAbsensiSubTab('form')}
              className="px-3.5 py-1.5 rounded-md text-xs font-semibold bg-white text-blue-700 shadow-2xs"
            >
              Isi Absensi &amp; Jurnal
            </button>
            <button
              onClick={() => setAbsensiSubTab('history')}
              className="px-3.5 py-1.5 rounded-md text-xs font-semibold text-gray-600 hover:text-gray-900"
            >
              Riwayat Jurnal KBM Saya
            </button>
          </div>
        </div>
        <div
          className={`p-10 rounded-2xl border text-center ${
            todayExamCalendarEvent
              ? 'bg-amber-50/70 border-amber-200'
              : todayActivityCalendarEvent
                ? 'bg-indigo-50/70 border-indigo-200'
                : 'bg-gray-50 border-gray-200'
          }`}
        >
          <Clock
            className={`w-14 h-14 mx-auto mb-3 ${
              todayExamCalendarEvent
                ? 'text-amber-500'
                : todayActivityCalendarEvent
                  ? 'text-indigo-500'
                  : 'text-gray-300'
            }`}
          />
          <h3 className="text-xl font-bold text-gray-900 mb-2">
            {holidayName
              ? `Hari Libur Resmi: ${holidayName}`
              : todayExamCalendarEvent
                ? `Pekan Ujian Aktif: ${todayExamCalendarEvent.description}`
                : todayActivityCalendarEvent
                  ? `Agenda Sekolah: ${todayActivityCalendarEvent.description}`
                  : 'Tidak Ada Jadwal Mengajar Hari Ini'}
          </h3>
          <p className="text-gray-600 text-sm max-w-xl mx-auto">
            {holidayName
              ? 'Kegiatan belajar mengajar diliburkan sesuai Kalender Akademik sekolah.'
              : todayExamCalendarEvent
                ? `KBM reguler ditangguhkan (${formatAffectedGradesLabel(todayExamCalendarEvent.affectedGrades)}) selama pelaksanaan ujian, dan Anda tidak terjadwal sebagai pengawas ujian pada hari ini.`
                : todayActivityCalendarEvent
                  ? `KBM reguler tatap muka ditangguhkan (${formatAffectedGradesLabel(todayActivityCalendarEvent.affectedGrades)}) untuk agenda sekolah.`
                  : 'Anda tidak memiliki jadwal KBM pada hari ini berdasarkan kurikulum sistem.'}{' '}
            Anda tetap dapat melihat riwayat jurnal mengajar di tab <strong>Riwayat Jurnal KBM Saya</strong>.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap justify-between items-center gap-3 mb-2 border-b border-gray-100 pb-4">
        <h3 className="text-lg font-bold text-gray-900">Absensi &amp; Jurnal KBM (Otomatis)</h3>
        <div className="inline-flex bg-gray-100 p-1 rounded-lg">
          <button
            onClick={() => setAbsensiSubTab('form')}
            className="px-3.5 py-1.5 rounded-md text-xs font-semibold bg-white text-blue-700 shadow-2xs"
          >
            Isi Absensi &amp; Jurnal
          </button>
          <button
            onClick={() => setAbsensiSubTab('history')}
            className="px-3.5 py-1.5 rounded-md text-xs font-semibold text-gray-600 hover:text-gray-900"
          >
            Riwayat Jurnal KBM Saya
          </button>
        </div>
      </div>

      {quickNoteSavedMsg && (
        <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-semibold flex items-center gap-2">
          <CheckCircle className="w-4 h-4 text-emerald-600" />
          <span>{quickNoteSavedMsg}</span>
        </div>
      )}

      <div className="bg-indigo-50 border border-indigo-200 p-5 rounded-xl shadow-sm mb-6">
        <h3 className="text-lg font-bold text-indigo-900 flex items-center mb-2">
          <Clock className="w-5 h-5 mr-2" />
          Jadwal Mengajar Anda Hari Ini
        </h3>
        <p className="text-sm text-indigo-800 mb-4">
          Sistem otomatis mengarahkan Anda ke kelas yang sesuai dengan jadwal kurikulum.
        </p>
        
        {mergedTimeline.length > 1 ? (
          <div className="flex flex-col sm:flex-row sm:items-center gap-3">
            <select 
              value={selectedScheduleId}
              onChange={(e) => {
                const schedule = mergedTimeline.find(s => s.id === e.target.value);
                if (schedule) handleScheduleSelect(schedule, e.target.value);
              }}
              className="border border-indigo-300 rounded-lg px-4 py-2 outline-none focus:border-indigo-500 w-full sm:w-auto bg-white font-medium text-gray-800 shadow-sm"
            >
              {mergedTimeline.map((s) => {
                const logged = getLoggedRecordForSession(s);
                return (
                  <option key={s.id} value={s.id}>
                    {formatSessionOptionLabel(s)}{logged ? '  ✓ Sudah Diabsen' : ''}
                  </option>
                );
              })}
            </select>
            {activeSessionLoggedRecord && (
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-100 text-emerald-800 border border-emerald-200 text-xs font-bold">
                <CheckCircle className="w-3.5 h-3.5 text-emerald-600" />
                Sudah Diabsen (Pertemuan ke-{activeSessionLoggedRecord.pertemuan || '-'})
              </span>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <div className="bg-white px-4 py-2.5 rounded-lg border border-indigo-100 inline-flex flex-wrap items-center gap-2 shadow-2xs">
              {activeTimelineSession && !activeTimelineSession.isExam && (
                <span className="px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 border border-indigo-200 text-xs font-bold">
                  {activeTimelineSession.periodRangeLabel} ({activeTimelineSession.jpCount || 1} JP)
                </span>
              )}
              <span className="font-bold text-gray-900 text-sm">Kelas: {selectedClass}</span>
              <span className="text-gray-300">|</span>
              <span className="text-gray-700 font-medium text-sm">{selectedSubject}</span>
            </div>
            {activeSessionLoggedRecord && (
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-100 text-emerald-800 border border-emerald-200 text-xs font-bold">
                <CheckCircle className="w-3.5 h-3.5 text-emerald-600" />
                Sudah Diabsen Hari Ini (Pertemuan ke-{activeSessionLoggedRecord.pertemuan || '-'})
              </span>
            )}
          </div>
        )}
      </div>

      {showReminder && isClassSelected && lastSessionInfo && (
        <div className="bg-blue-50 border border-blue-200 text-blue-900 p-4 rounded-xl mb-6 text-sm flex items-start shadow-sm relative pr-10">
          <div className="mr-3 mt-0.5"><AlertCircle className="w-5 h-5 text-blue-600" /></div>
          <div className="space-y-1 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-bold">Pengingat Pertemuan Terakhir (Pertemuan ke-{lastSessionInfo.pertemuan})</span>
              {lastSessionInfo.tanggal && (
                <span className="text-xs text-blue-600 font-medium">({lastSessionInfo.tanggal})</span>
              )}
              {lastSessionInfo.targetAchieved === false && (
                <span className="text-[11px] font-bold bg-amber-100 text-amber-800 border border-amber-200 px-2 py-0.5 rounded-full">
                  Belum Tuntas — Lanjut Bab/Materi Kemarin
                </span>
              )}
            </div>
            <div>
              <span className="text-blue-700">Materi kemarin:</span>{' '}
              <span className="italic font-medium">{lastSessionInfo.materi}</span>
            </div>
            {lastSessionInfo.lastTaughtNote && (
              <div className="bg-white/80 border border-blue-200 rounded-lg px-3 py-2 text-xs text-blue-950">
                <strong className="text-blue-700">Batas terakhir Anda menerangkan:</strong>{' '}
                {lastSessionInfo.lastTaughtNote}
              </div>
            )}
            {Array.isArray(lastSessionInfo.linkedDocs) && lastSessionInfo.linkedDocs.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <span className="text-xs text-blue-700 font-semibold">RPP/LKPD kemarin:</span>
                {lastSessionInfo.linkedDocs.map((d: any) => (
                  <span
                    key={d.id}
                    className="inline-flex items-center gap-1 text-xs bg-white border border-blue-200 text-blue-800 px-2 py-0.5 rounded-md font-medium"
                  >
                    <FileText className="w-3 h-3" />
                    [{d.jenis}] {d.judul}
                  </span>
                ))}
              </div>
            )}
            <span className="text-blue-700 font-semibold text-xs pt-0.5 inline-block">
              Sistem menyiapkan sesi hari ini sebagai Pertemuan ke-{pertemuan}.
            </span>
          </div>
          <button 
            onClick={() => setShowReminder(false)}
            className="absolute top-4 right-4 text-blue-400 hover:text-blue-600"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      )}

      {isClassSelected ? (
        <>
          <div className="flex flex-col md:flex-row gap-4">
        {isExamMode ? (
          <>
            <div className="flex flex-col space-y-2">
              <label className="text-sm font-semibold text-gray-700">Tanggal Ujian</label>
              <input 
                type="date" 
                value={tanggal}
                onChange={(e) => setTanggal(e.target.value)}
                className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500 w-full sm:w-auto bg-gray-50" 
                readOnly
              />
            </div>
            <div className="flex-1 flex flex-col space-y-2">
              <label className="text-sm font-semibold text-gray-700">Catatan Berita Acara Ujian</label>
              <input 
                type="text" 
                placeholder="Tulis catatan ujian (contoh: Semua peserta hadir dan tertib)..." 
                value={materi}
                onChange={(e) => setMateri(e.target.value)}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-red-500"
              />
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-col space-y-2">
              <label className="text-sm font-semibold text-gray-700">Pertemuan Ke:</label>
              <input 
                type="number"
                min="1"
                value={pertemuan}
                onChange={(e) => setPertemuan(e.target.value)}
                className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500 w-full sm:w-32 bg-gray-50 font-semibold"
                readOnly
              />
              <span className="text-xs text-gray-500">Otomatis dari sistem</span>
            </div>
            <div className="flex flex-col space-y-2">
              <label className="text-sm font-semibold text-gray-700">Tanggal</label>
              <input 
                type="date" 
                value={tanggal}
                onChange={(e) => setTanggal(e.target.value)}
                className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500 w-full sm:w-auto" 
              />
            </div>
            <div className="flex-1 flex flex-col space-y-2">
              <div className="flex items-center mt-7">
                <span className="bg-blue-600 text-white px-3 py-2 rounded-l-lg font-medium text-sm">MATERI</span>
                <input 
                  type="text" 
                  placeholder="Tulis Topik / Materi Pembelajaran Hari Ini..." 
                  value={materi}
                  onChange={(e) => setMateri(e.target.value)}
                  className="flex-1 border border-gray-300 border-l-0 rounded-r-lg px-3 py-2 outline-none focus:border-blue-500"
                />
              </div>
            </div>
          </>
        )}
      </div>

      {/* RELASI RPP / LKPD / MATERI (1 BAB UNTUK MULTI-PERTEMUAN) */}
      {!isExamMode && (
        <div className="bg-indigo-50/60 border border-indigo-200 rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-xs font-bold text-indigo-950 uppercase tracking-wider flex items-center gap-1.5">
                <BookOpen className="w-4 h-4 text-indigo-600" />
                RPP / Modul Ajar &amp; LKPD Terkait ({selectedClass} • {selectedSubject})
              </h4>
              <p className="text-xs text-indigo-700 mt-0.5">
                1 RPP/Modul Ajar Bab dapat ditautkan ke beberapa pertemuan. Centang dokumen yang dipakai pada Pertemuan ke-{pertemuan}:
              </p>
            </div>
            {selectedDocIds.length > 0 && (
              <span className="text-xs font-bold bg-indigo-600 text-white px-2.5 py-1 rounded-full">
                {selectedDocIds.length} Dokumen Tertaut
              </span>
            )}
          </div>

          {classDocs.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {classDocs.map((docItem) => {
                const checked = selectedDocIds.includes(docItem.id);
                const rangeLabel =
                  docItem.endP > docItem.startP
                    ? `Pertemuan ${docItem.startP}–${docItem.endP}`
                    : `Pertemuan ${docItem.startP}`;
                return (
                  <div
                    key={docItem.id}
                    className={`flex items-start justify-between gap-2 p-3 rounded-lg border transition-colors ${
                      checked
                        ? 'bg-white border-indigo-400 ring-1 ring-indigo-200'
                        : 'bg-white/80 border-indigo-100 hover:border-indigo-300'
                    }`}
                  >
                    <label className="flex items-start gap-2.5 cursor-pointer flex-1 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleDocSelection(docItem.id)}
                        className="mt-1 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
                      />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800">
                            {docItem.jenis}
                          </span>
                          <span className="text-[10px] font-semibold text-gray-500">{rangeLabel}</span>
                          {docItem.matchesPertemuan && (
                            <span className="text-[10px] font-bold text-emerald-700 bg-emerald-100 px-1.5 py-0.5 rounded">
                              Sesuai Pertemuan Ini
                            </span>
                          )}
                        </div>
                        <p className="text-xs font-semibold text-gray-900 mt-1 line-clamp-1">{docItem.judul}</p>
                      </div>
                    </label>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          if (!checked) toggleDocSelection(docItem.id);
                          setMateri(docItem.judul);
                        }}
                        className="text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 px-2 py-1 rounded-md border border-indigo-200"
                        title="Isi kolom Materi dengan judul dokumen ini"
                      >
                        Pakai Topik
                      </button>
                      {(docItem.fileUrl || docItem.link) && (
                        <a
                          href={docItem.fileUrl || docItem.link}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="p-1.5 text-blue-600 hover:bg-blue-50 rounded-md"
                          title="Buka dokumen RPP/LKPD"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </a>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="text-xs text-indigo-800 bg-white/80 border border-dashed border-indigo-200 rounded-lg p-3">
              Belum ada RPP/LKPD terunggah untuk <strong>{selectedClass} • {selectedSubject}</strong>. Anda dapat mengunggah 1 Modul Ajar/RPP Bab untuk beberapa pertemuan di tab <strong>RPP &amp; LKPD</strong> agar otomatis muncul di sini.
            </div>
          )}
        </div>
      )}

      {/* JURNAL KBM 1-KLIK: KONDISI KELAS, KETERCAPAIAN, & PR/TUGAS */}
      {!isExamMode && (
        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="space-y-1.5">
              <span className="text-xs font-bold text-slate-700 uppercase tracking-wider block">Kondisi Kelas (1-Klik)</span>
              <div className="flex flex-wrap gap-1.5">
                {['Kondusif', 'Kurang Fokus', 'Kendala Sarana', 'Perlu Perhatian'].map((cond) => (
                  <button
                    key={cond}
                    type="button"
                    onClick={() => setClassCondition(cond)}
                    className={`px-3 py-1 rounded-full text-xs font-semibold border transition-colors ${
                      classCondition === cond
                        ? 'bg-blue-600 text-white border-blue-600'
                        : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-100'
                    }`}
                  >
                    {cond}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-bold text-slate-700 uppercase tracking-wider block">Ketercapaian Materi</span>
              <div className="inline-flex bg-white border border-slate-300 rounded-lg p-0.5">
                <button
                  type="button"
                  onClick={() => setTargetAchieved(true)}
                  className={`px-3 py-1 rounded-md text-xs font-semibold transition-colors ${
                    targetAchieved ? 'bg-emerald-600 text-white' : 'text-slate-600'
                  }`}
                >
                  Tuntas
                </button>
                <button
                  type="button"
                  onClick={() => setTargetAchieved(false)}
                  className={`px-3 py-1 rounded-md text-xs font-semibold transition-colors ${
                    !targetAchieved ? 'bg-amber-600 text-white' : 'text-slate-600'
                  }`}
                >
                  Lanjut Pertemuan Berikutnya
                </button>
              </div>
            </div>
          </div>

          <div>
            <label className="text-xs font-bold text-slate-700 block mb-1">
              Tugas / PR Rumah (Opsional — tampil di jurnal KBM &amp; info belajar)
            </label>
            <input
              type="text"
              value={homework}
              onChange={(e) => setHomework(e.target.value)}
              placeholder="Contoh: Kerjakan LKS halaman 32 nomor 1–5 (dikumpulkan pertemuan berikutnya)..."
              className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white outline-none focus:border-blue-500"
            />
          </div>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center p-12">
          <div className="animate-spin h-8 w-8 border-4 border-blue-500 rounded-full border-t-transparent"></div>
        </div>
      ) : students.length === 0 ? (
        <div className="bg-gray-50 p-8 rounded-xl border border-gray-200 text-center">
          <Users className="w-12 h-12 text-gray-400 mx-auto mb-3" />
          <p className="text-gray-500 font-medium">Belum ada data siswa terdaftar di sistem.</p>
          <p className="text-sm text-gray-400 mt-1">Grid kartu absensi akan muncul otomatis setelah siswa membuat akun.</p>
        </div>
      ) : (
        <div className="space-y-4 mb-24">
          {/* Corporate Roster Toolbar */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-50/90 border border-slate-200/80 rounded-xl px-4 py-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="text-sm font-bold text-slate-800">
                Daftar Siswa <span className="text-slate-500 font-medium">({filteredStudents.length}/{students.length})</span>
              </div>
              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={studentSearch}
                  onChange={(e) => setStudentSearch(e.target.value)}
                  placeholder="Cari nama atau NISN siswa..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                />
              </div>
              <TableSortControl
                compact
                value={attendanceSort}
                onChange={setAttendanceSort}
                options={attendanceSortOptions}
              />
            </div>

            <div className="flex items-center gap-2 self-end sm:self-auto">
              {!frozen && (
                <button
                  type="button"
                  onClick={() => setStudents((prev) => prev.map((s) => ({ ...s, status: 'H' })))}
                  className="px-2.5 py-1.5 rounded-lg text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 transition-colors"
                >
                  Semua Hadir
                </button>
              )}
              <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 shadow-2xs">
                <button
                  type="button"
                  onClick={() => handleSwitchAttendanceView('grid')}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                    attendanceViewMode === 'grid'
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <LayoutGrid className="w-3.5 h-3.5" />
                  <span>Pas Foto 3×4</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleSwitchAttendanceView('list')}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                    attendanceViewMode === 'list'
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <List className="w-3.5 h-3.5" />
                  <span>Ringkas</span>
                </button>
              </div>
            </div>
          </div>

          {filteredStudents.length === 0 ? (
            <div className="bg-white border border-dashed border-slate-300 rounded-xl p-8 text-center text-sm text-slate-500">
              Tidak ada siswa yang cocok dengan pencarian &ldquo;{studentSearch}&rdquo;.
            </div>
          ) : attendanceViewMode === 'grid' ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
              {filteredStudents.map((student, idx) => {
                const statusMeta =
                  ATTENDANCE_STATUS_OPTIONS.find((opt) => opt.id === student.status) || ATTENDANCE_STATUS_OPTIONS[0];
                const nisDisplay = student.nisn || student.nis || '';
                const initials = String(student.name || 'S')
                  .trim()
                  .split(/\s+/)
                  .slice(0, 2)
                  .map((w: string) => w[0]?.toUpperCase() || '')
                  .join('');

                return (
                  <div
                    key={student.uid}
                    className={`rounded-xl overflow-hidden bg-white border border-slate-200/90 shadow-2xs hover:shadow-md transition-all flex flex-col ${statusMeta.cardRing}`}
                  >
                    {/* Subtle corporate status accent stripe */}
                    <div className={`h-1.5 w-full ${statusMeta.bar}`} />

                    {/* Portrait 3:4 Pas-Foto Frame (natural framing, zero tinting) */}
                    <div className="aspect-[3/4] w-full bg-slate-100 relative overflow-hidden border-b border-slate-100">
                      {student.photoUrl ? (
                        <img
                          src={student.photoUrl}
                          alt={student.name}
                          loading="lazy"
                          className="w-full h-full object-cover object-[50%_20%]"
                        />
                      ) : (
                        <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-b from-slate-50 to-slate-100 text-slate-400">
                          <div className="w-14 h-14 rounded-full bg-slate-200/80 text-slate-600 font-bold text-lg flex items-center justify-center tracking-wide">
                            {initials || 'S'}
                          </div>
                          <span className="text-[10px] text-slate-400 mt-2 font-medium">Belum ada pas foto</span>
                        </div>
                      )}

                      {/* Roll-call index badge */}
                      <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-slate-900/60 backdrop-blur-xs text-white text-[10px] font-mono font-semibold">
                        #{idx + 1}
                      </span>

                      {/* Clean status badge in bottom-left */}
                      <span
                        className={`absolute bottom-2 left-2 px-2 py-0.5 rounded-full text-[10px] font-bold border shadow-2xs ${statusMeta.badge}`}
                      >
                        {statusMeta.shortLabel}
                      </span>
                    </div>

                    {/* Identity & Quick Note Row */}
                    <div className="px-3 pt-2.5 pb-2 flex-1 flex flex-col justify-between gap-1.5">
                      <h4
                        className="font-bold text-slate-900 text-[13px] leading-snug line-clamp-2 min-h-[2.25rem]"
                        title={student.name}
                      >
                        {student.name}
                      </h4>

                      <div className="flex items-center justify-between gap-1.5 pt-0.5">
                        <span
                          className="text-[11px] font-mono text-slate-500 truncate"
                          title={nisDisplay ? `NISN/NIS: ${nisDisplay}` : 'NISN belum diisi'}
                        >
                          {nisDisplay || 'NISN —'}
                        </span>
                        {!frozen && (
                          <button
                            type="button"
                            onClick={() => {
                              setQuickNoteStudent(student);
                              setQuickNoteText('');
                            }}
                            className="p-1 rounded-md text-slate-400 hover:text-amber-700 hover:bg-amber-50 border border-transparent hover:border-amber-200 transition-colors shrink-0"
                            title="Tambah Catatan Cepat Siswa"
                          >
                            <StickyNote className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Corporate Segmented Attendance Pill Bar */}
                    <div className="p-1.5 bg-slate-50/90 border-t border-slate-100 grid grid-cols-6 gap-1">
                      {ATTENDANCE_STATUS_OPTIONS.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          disabled={frozen}
                          onClick={() => setStudentStatus(student.uid, s.id)}
                          title={s.label}
                          className={`py-1.5 rounded-md text-xs font-bold transition-colors disabled:opacity-60 ${
                            student.status === s.id ? s.activeBtn : s.idleBtn
                          }`}
                        >
                          {s.id}
                        </button>
                      ))}
                    </div>
                    {student.status === 'D' && (
                      <div className="px-2.5 pb-2.5 pt-1.5 bg-teal-50/70 border-t border-teal-100 space-y-1.5">
                        <div className="flex flex-wrap gap-1">
                          {DISPENSASI_QUICK_REASONS.map((reason) => (
                            <button
                              key={reason}
                              type="button"
                              disabled={frozen}
                              onClick={() => setStudentDispNote(student.uid, reason)}
                              className={`text-[10px] px-1.5 py-0.5 rounded border font-semibold transition-colors ${
                                student.dispNote === reason
                                  ? 'bg-teal-600 text-white border-teal-600'
                                  : 'bg-white text-teal-800 border-teal-200 hover:bg-teal-100'
                              }`}
                            >
                              {reason}
                            </button>
                          ))}
                        </div>
                        <input
                          type="text"
                          disabled={frozen}
                          value={student.dispNote || ''}
                          onChange={(e) => setStudentDispNote(student.uid, e.target.value)}
                          placeholder="Keterangan tugas sekolah (mis: OSIS / Lomba)..."
                          className="w-full text-[11px] px-2 py-1 rounded border border-teal-200 bg-white outline-none focus:border-teal-500"
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            /* Corporate Compact Table Mode (Ideal for large 36+ classes) */
            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-2xs">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      <th className="py-3 px-4 w-12">No</th>
                      <th className="py-3 px-4">Siswa</th>
                      <th className="py-3 px-4 text-center">Status Kehadiran</th>
                      <th className="py-3 px-4 w-24 text-right">Catatan</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-sm">
                    {filteredStudents.map((student, idx) => {
                      const nisDisplay = student.nisn || student.nis || 'NISN —';
                      const initials = String(student.name || 'S')
                        .trim()
                        .split(/\s+/)
                        .slice(0, 2)
                        .map((w: string) => w[0]?.toUpperCase() || '')
                        .join('');
                      return (
                        <tr key={student.uid} className="hover:bg-slate-50/70 transition-colors">
                          <td className="py-2.5 px-4 font-mono text-xs text-slate-400">{idx + 1}</td>
                          <td className="py-2.5 px-4">
                            <div className="flex items-center gap-3">
                              <div className="w-9 h-12 rounded-md overflow-hidden border border-slate-200 bg-slate-100 shrink-0 flex items-center justify-center">
                                {student.photoUrl ? (
                                  <img
                                    src={student.photoUrl}
                                    alt={student.name}
                                    loading="lazy"
                                    className="w-full h-full object-cover object-[50%_20%]"
                                  />
                                ) : (
                                  <span className="text-xs font-bold text-slate-500">{initials || 'S'}</span>
                                )}
                              </div>
                              <div className="min-w-0">
                                <div className="font-semibold text-slate-900 leading-tight">{student.name}</div>
                                <div className="text-xs font-mono text-slate-500 mt-0.5">{nisDisplay}</div>
                                {student.status === 'D' && (
                                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                                    <input
                                      type="text"
                                      disabled={frozen}
                                      value={student.dispNote || ''}
                                      onChange={(e) => setStudentDispNote(student.uid, e.target.value)}
                                      placeholder="Alasan dispensasi (OSIS / Lomba)..."
                                      className="text-[11px] px-2 py-0.5 rounded border border-teal-300 bg-teal-50/70 text-teal-950 outline-none focus:border-teal-500 w-48"
                                    />
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>
                          <td className="py-2.5 px-4">
                            <div className="flex items-center justify-center gap-1.5">
                              {ATTENDANCE_STATUS_OPTIONS.map((s) => (
                                <button
                                  key={s.id}
                                  type="button"
                                  disabled={frozen}
                                  onClick={() => setStudentStatus(student.uid, s.id)}
                                  title={s.label}
                                  className={`px-2.5 py-1.5 rounded-lg text-xs font-bold transition-colors disabled:opacity-60 ${
                                    student.status === s.id ? s.activeBtn : s.idleBtn
                                  }`}
                                >
                                  <span className="hidden md:inline">{s.shortLabel}</span>
                                  <span className="md:hidden">{s.id}</span>
                                </button>
                              ))}
                            </div>
                          </td>
                          <td className="py-2.5 px-4 text-right">
                            {!frozen && (
                              <button
                                type="button"
                                onClick={() => {
                                  setQuickNoteStudent(student);
                                  setQuickNoteText('');
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-amber-700 bg-amber-50 hover:bg-amber-100 border border-amber-200 transition-colors"
                                title="Tambah Catatan Cepat"
                              >
                                <StickyNote className="w-3.5 h-3.5" />
                                <span className="hidden sm:inline">Catat</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
      
      {students.length > 0 && (
        <div className="fixed bottom-0 left-0 right-0 bg-white border-t border-gray-200 p-4 shadow-[0_-4px_6px_-1px_rgba(0,0,0,0.05)] z-10">
          <div className="max-w-7xl mx-auto flex items-center justify-between">
            <div className="hidden sm:block text-sm font-medium text-gray-500">
              <span className="text-green-600 font-bold">{students.filter(s => s.status === 'H').length}</span> Hadir | 
              <span className="text-teal-600 font-bold ml-2">{students.filter(s => s.status === 'D').length}</span> Dispen | 
              <span className="text-yellow-600 font-bold ml-2">{students.filter(s => s.status === 'T').length}</span> Terlambat | 
              <span className="text-purple-600 font-bold ml-2">{students.filter(s => s.status === 'S').length}</span> Sakit | 
              <span className="text-blue-600 font-bold ml-2">{students.filter(s => s.status === 'I').length}</span> Izin | 
              <span className="text-red-600 font-bold ml-2">{students.filter(s => s.status === 'A').length}</span> Alfa
            </div>
            
            <div className="flex w-full sm:w-auto items-center space-x-3">
              {status === 'success' && (
                <span className="text-green-600 font-medium text-sm flex items-center">
                  <CheckSquare className="w-4 h-4 mr-1" />
                  Tersimpan
                </span>
              )}
              {waNote && <span className="text-xs text-amber-700 max-w-xs truncate" title={waNote}>{waNote}</span>}
              {status === 'error' && <span className="text-red-600 font-medium text-sm">Gagal Menyimpan</span>}
              <button
                onClick={handleRequestSave}
                disabled={isSubmitting || frozen}
                className={`flex-1 sm:flex-none flex items-center justify-center px-6 py-2.5 rounded-xl text-white font-medium shadow-sm transition-all ${
                  isSubmitting || frozen ? 'bg-blue-400 cursor-not-allowed' : 'bg-blue-600 hover:bg-blue-700 hover:shadow active:scale-95'
                }`}
              >
                {isSubmitting ? (
                  <>
                    <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white mr-2"></div>
                    Memproses...
                  </>
                ) : (
                  <>
                    Simpan &amp; Update
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
      </>
      ) : null}

      {/* MODAL PENGINGAT MATERI TERAKHIR SEBELUM SIMPAN ABSENSI */}
      {showSaveConfirmModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl w-full max-w-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="px-6 py-4 bg-blue-50 border-b border-blue-200 flex items-center justify-between">
              <div>
                <h4 className="font-bold text-blue-950 text-base flex items-center gap-2">
                  <AlertCircle className="w-5 h-5 text-blue-600" />
                  Konfirmasi &amp; Pengingat Batas Materi ({selectedClass} • {selectedSubject})
                </h4>
                <p className="text-xs text-blue-800 mt-0.5">
                  Pastikan posisi terakhir Anda menerangkan tercatat agar pertemuan berikutnya tidak lupa kelanjutan Bab.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowSaveConfirmModal(false)}
                className="text-blue-600 hover:text-blue-900 p-1 rounded-full hover:bg-blue-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-4 overflow-y-auto">
              {/* Pengingat pertemuan sebelumnya */}
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-sm space-y-1.5">
                <div className="text-xs font-bold uppercase tracking-wider text-amber-800">
                  Pengingat Pertemuan Sebelumnya
                </div>
                {lastSessionInfo ? (
                  <>
                    <p className="text-amber-950">
                      <strong>Pertemuan ke-{lastSessionInfo.pertemuan}</strong>
                      {lastSessionInfo.tanggal ? ` (${lastSessionInfo.tanggal})` : ''} — Materi:{' '}
                      <span className="italic font-medium">{lastSessionInfo.materi}</span>
                    </p>
                    <p className="text-xs text-amber-900 bg-white/80 border border-amber-200 rounded-lg p-2.5">
                      <strong>Batas terakhir menerangkan sebelumnya:</strong>{' '}
                      {lastSessionInfo.lastTaughtNote || lastSessionInfo.materi || '-'}
                    </p>
                    {Array.isArray(lastSessionInfo.linkedDocs) && lastSessionInfo.linkedDocs.length > 0 && (
                      <p className="text-xs text-amber-800">
                        <strong>RPP/LKPD sebelumnya:</strong>{' '}
                        {lastSessionInfo.linkedDocs.map((d: any) => `[${d.jenis}] ${d.judul}`).join(', ')}
                      </p>
                    )}
                  </>
                ) : (
                  <p className="text-xs text-amber-900">
                    Belum ada riwayat pertemuan sebelumnya — sesi ini akan dicatat sebagai <strong>Pertemuan ke-1</strong>.
                  </p>
                )}
              </div>

              {/* Ringkasan sesi hari ini */}
              <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-gray-800">
                    Sesi Hari Ini: Pertemuan ke-{pertemuan} ({tanggal})
                  </span>
                  <span className="font-mono text-gray-700">
                    H:{students.filter((s) => s.status === 'H').length} | T:{students.filter((s) => s.status === 'T').length} | S:{students.filter((s) => s.status === 'S').length} | I:{students.filter((s) => s.status === 'I').length} | A:{students.filter((s) => s.status === 'A').length}
                  </span>
                </div>
                <div>
                  <span className="text-gray-500">Topik / Materi Hari Ini:</span>{' '}
                  <strong className="text-gray-900">{materi.trim() || '(Belum diisi)'}</strong>
                </div>
                <div>
                  <span className="text-gray-500">RPP / LKPD Tertaut Hari Ini:</span>{' '}
                  {selectedDocIds.length > 0 ? (
                    <>
                      <strong className="text-indigo-700">
                        {classDocs
                          .filter((d) => selectedDocIds.includes(d.id))
                          .map((d) => `[${d.jenis}] ${d.judul}`)
                          .join(', ')}
                      </strong>
                      {!classDocs
                        .filter((d) => selectedDocIds.includes(d.id))
                        .some((d) => /rpp|modul/i.test(String(d.jenis || ''))) && (
                        <div className="mt-1 text-amber-700 font-medium">
                          Belum ada RPP/Modul Ajar tertaut — sesi tetap tersimpan sebagai Tanpa RPP di rekap KS.
                        </div>
                      )}
                    </>
                  ) : (
                    <span className="text-amber-700 font-medium">
                      Belum ada RPP tertaut — sesi tetap tersimpan sebagai Tanpa RPP di rekap KS.
                    </span>
                  )}
                </div>
              </div>

              {/* Input posisi terakhir menerangkan hari ini */}
              <div className="space-y-2">
                <label className="block text-sm font-bold text-gray-800">
                  Sampai Mana Anda Menerangkan Hari Ini? <span className="text-xs font-normal text-gray-500">(Pengingat pertemuan depan)</span>
                </label>
                <textarea
                  value={lastTaughtNote}
                  onChange={(e) => setLastTaughtNote(e.target.value)}
                  placeholder="Contoh: Selesai menjelaskan Hukum Newton II + contoh soal no. 1-3; pertemuan depan lanjut gaya gesek & LKPD 2..."
                  className="w-full border border-gray-300 rounded-xl px-3.5 py-2.5 text-sm h-24 resize-none outline-none focus:border-blue-500"
                />
                <div className="flex flex-wrap gap-1.5">
                  {[
                    {
                      label: 'Lanjut sub-bab berikutnya',
                      text: `${materi.trim() ? `${materi.trim()} — ` : ''}Belum selesai 1 Bab, pertemuan depan lanjut sub-bab berikutnya.`,
                      done: false,
                    },
                    {
                      label: 'Lanjut latihan / LKPD',
                      text: `${materi.trim() ? `${materi.trim()} — ` : ''}Teori selesai, pertemuan depan lanjut latihan soal / LKPD.`,
                      done: false,
                    },
                    {
                      label: 'Bab tuntas (pindah bab / ulangan)',
                      text: `${materi.trim() ? `${materi.trim()} — ` : ''}Bab tuntas, pertemuan depan masuk bab baru / penilaian.`,
                      done: true,
                    },
                  ].map((chip) => (
                    <button
                      key={chip.label}
                      type="button"
                      onClick={() => {
                        setLastTaughtNote(chip.text);
                        setTargetAchieved(chip.done);
                      }}
                      className="text-xs font-semibold px-2.5 py-1 rounded-lg bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100"
                    >
                      + {chip.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="px-6 py-4 bg-gray-50 border-t border-gray-200 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setShowSaveConfirmModal(false)}
                className="px-4 py-2 rounded-xl border border-gray-300 bg-white text-gray-700 text-sm font-medium hover:bg-gray-50"
              >
                Kembali Edit
              </button>
              <button
                type="button"
                onClick={executeSaveAttendance}
                disabled={isSubmitting}
                className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold shadow-sm disabled:opacity-50"
              >
                Konfirmasi &amp; Simpan Absensi
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL CATATAN CEPAT 1-KLIK LANGSUNG DARI KARTU SISWA */}
      {quickNoteStudent && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 bg-amber-50 border-b border-amber-200 flex items-center justify-between">
              <div>
                <h4 className="font-bold text-amber-950 text-sm">Catatan Cepat — {quickNoteStudent.name}</h4>
                <p className="text-[11px] text-amber-800">Kelas {selectedClass} • Langsung tersimpan ke Catatan Khusus &amp; Wali Kelas</p>
              </div>
              <button onClick={() => setQuickNoteStudent(null)} className="text-amber-700 hover:text-amber-950 p-1">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <div>
                <span className="text-xs font-bold text-gray-600 block mb-2">Pilih Cepat (1-Klik Langsung Simpan):</span>
                <div className="flex flex-wrap gap-2">
                  {[
                    { label: 'Aktif & Membantu di Kelas', cat: 'Prestasi / Apresiasi', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100' },
                    { label: 'Tidak Membawa Tugas / PR', cat: 'Perkembangan Belajar', cls: 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100' },
                    { label: 'Izin ke UKS Saat KBM', cat: 'Bimbingan / Konseling', cls: 'bg-blue-50 text-blue-800 border-blue-200 hover:bg-blue-100' },
                    { label: 'Kurang Fokus / Mengantuk', cat: 'Perkembangan Belajar', cls: 'bg-orange-50 text-orange-800 border-orange-200 hover:bg-orange-100' },
                    { label: 'Perlu Bimbingan Tambahan', cat: 'Bimbingan / Konseling', cls: 'bg-purple-50 text-purple-800 border-purple-200 hover:bg-purple-100' },
                  ].map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      disabled={quickNoteSaving}
                      onClick={() => handleQuickNoteSave(preset.label, preset.cat)}
                      className={`text-xs font-semibold px-3 py-1.5 rounded-lg border transition-colors ${preset.cls}`}
                    >
                      + {preset.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="pt-3 border-t border-gray-100 space-y-2">
                <label className="text-xs font-bold text-gray-600 block">Atau Tulis Catatan Singkat Sendiri:</label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={quickNoteText}
                    onChange={(e) => setQuickNoteText(e.target.value)}
                    placeholder="Tulis catatan singkat..."
                    className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm outline-none focus:border-blue-500"
                  />
                  <button
                    type="button"
                    disabled={quickNoteSaving || !quickNoteText.trim()}
                    onClick={() => handleQuickNoteSave(quickNoteText, 'Perkembangan Belajar')}
                    className="bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-bold px-4 py-2 rounded-lg"
                  >
                    Simpan
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
function MateriPanel({ profile, frozen }: any) {
  const { activeTenant } = useTenant();
  const { activeYear, viewingYear, activeSemester, viewingSemester, isReadOnly } = usePeriod();
  const effectiveYear = viewingYear || activeYear;
  const effectiveSemester = viewingSemester || activeSemester;
  const activeYearId = effectiveYear?.id || '';
  const activeYearName = effectiveYear?.name || '';
  const activeSemesterId = effectiveSemester?.id || '';
  const activeSemKey = resolveSemesterKeyFromMaster(effectiveSemester as any);
  const activeSemesterName =
    formatSemesterDisplayName(effectiveSemester as any) ||
    (activeSemKey === 'genap' ? 'Genap' : 'Ganjil');
  const isPeriodLocked = Boolean(frozen || isReadOnly);
  const { isVirtualMode, vSchedules } = useVirtualMode();
  const [showForm, setShowForm] = useState(false);
  const [documents, setDocuments] = useState<TeacherDocRecord[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [archiveScope, setArchiveScope] = useState<TeacherDocArchiveViewScope>('active');
  const [archiveYearFilter, setArchiveYearFilter] = useState('');
  const [cloningDocId, setCloningDocId] = useState<string | null>(null);
  const [reusingFromDoc, setReusingFromDoc] = useState<{ id: string; academicYearName?: string } | null>(null);
  const [pendingDocSourceType, setPendingDocSourceType] = useState<TeacherDocSourceType | null>(null);

  const [pertemuan, setPertemuan] = useState('1');
  const [pertemuanAkhir, setPertemuanAkhir] = useState('1');
  const [jenis, setJenis] = useState('RPP');
  const [judul, setJudul] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [link, setLink] = useState('');
  const [uploadMode, setUploadMode] = useState<'file' | 'link'>('file');

  const [teacherAssignments, setTeacherAssignments] = useState<{ className: string; subject: string }[]>([]);
  const [loadingAssignments, setLoadingAssignments] = useState(true);
  const [selectedClass, setSelectedClass] = useState('');
  const [selectedSubject, setSelectedSubject] = useState('');
  const [filterClass, setFilterClass] = useState('');
  const [aiDraftText, setAiDraftText] = useState('');
  const [aiDraftLoading, setAiDraftLoading] = useState(false);
  const [aiDraftError, setAiDraftError] = useState('');
  const [aiDraftGrounding, setAiDraftGrounding] = useState<any | null>(null);
  const [allMyPromes, setAllMyPromes] = useState<any[]>([]);
  const [selectedPromesChapter, setSelectedPromesChapter] = useState<ProtaChapterOption | null>(null);
  const [rppTpManualOverride, setRppTpManualOverride] = useState<boolean>(false);

  // RPP Specialist Skill Engine state (Default: GASING × BBL × Deep Learning + PPA 2025 + Verbatim BSKAP 046/2025)
  const [rppStyle, setRppStyle] = useState<'gasing_bbl_dl' | 'ppa_standard'>('gasing_bbl_dl');
  const [rppFormat, setRppFormat] = useState<'rpm_deep_learning' | 'rpp_ringkas'>('rpm_deep_learning');
  const [rppModel, setRppModel] = useState<
    'pbl' | 'pjbl' | 'discovery' | 'praktikum' | 'kolaboratif' | 'ctl_stem' | 'game_based' | 'genre_based'
  >('pbl');
  const [rppFacility, setRppFacility] = useState<'offline_papan' | 'proyektor_digital' | 'lab_praktik'>('proyektor_digital');
  const [rppDiff, setRppDiff] = useState<'heterogen_3_level' | 'reguler'>('heterogen_3_level');
  const [rppJpCount, setRppJpCount] = useState<number>(2);
  const [rppSelectedTp, setRppSelectedTp] = useState<string>('');
  const [rppTeacherNotes, setRppTeacherNotes] = useState<string>('');
  const [rppInnovationMode, setRppInnovationMode] = useState<RppInnovationMode>('none');
  const [rppInnovationName, setRppInnovationName] = useState<string>('');
  const [rppInnovationTargetStage, setRppInnovationTargetStage] = useState<RppInnovationTargetStage>('ALL');
  const [rppInnovationDesignSteps, setRppInnovationDesignSteps] = useState<string>('');
  const [rppInnovationMedia, setRppInnovationMedia] = useState<string>('');
  const [structuredRpp, setStructuredRpp] = useState<StructuredRppDocumentClient | null>(null);
  const [structuredRppModel, setStructuredRppModel] = useState<string>('');
  const [showRppModal, setShowRppModal] = useState(false);
  const [structuredLkpd, setStructuredLkpd] = useState<StructuredLkpdDocumentClient | null>(null);
  const [structuredLkpdModel, setStructuredLkpdModel] = useState<string>('');
  const [structuredLkpdSourceDocId, setStructuredLkpdSourceDocId] = useState<string | null>(null);
  const [showLkpdModal, setShowLkpdModal] = useState(false);
  const [generatingSyncedLkpd, setGeneratingSyncedLkpd] = useState(false);
  const [savingRppArchive, setSavingRppArchive] = useState(false);
  const [savingLkpdArchive, setSavingLkpdArchive] = useState(false);
  const [schoolLetterhead, setSchoolLetterhead] = useState<SchoolLetterheadInfo | null>(null);
  const [hybridMode, setHybridMode] = useState<'rpp' | 'lkpd' | null>(null);
  const [hybridPromptText, setHybridPromptText] = useState('');
  const [hybridPromptLoading, setHybridPromptLoading] = useState(false);
  const [hybridImporting, setHybridImporting] = useState(false);
  const [hybridError, setHybridError] = useState('');
  const [hybridTargetRpp, setHybridTargetRpp] = useState<StructuredRppDocumentClient | null>(null);
  const [hybridSourceDocId, setHybridSourceDocId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const rppInnovationValidation = useMemo(
    () =>
      validateRppInnovation({
        mode: rppInnovationMode,
        name: rppInnovationName,
        targetStage: rppInnovationTargetStage,
        designSteps: rppInnovationDesignSteps,
        mediaOrOutput: rppInnovationMedia,
      }),
    [
      rppInnovationMode,
      rppInnovationName,
      rppInnovationTargetStage,
      rppInnovationDesignSteps,
      rppInnovationMedia,
    ]
  );
  const isRppInnovationBlocked =
    rppInnovationMode !== 'none' && !rppInnovationValidation.valid;

  const buildCurrentRppPayload = () => {
    const tpLines = rppSelectedTp
      ? rppSelectedTp
          .split(/\r?\n+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    return {
      tenantId: activeTenant?.id,
      subject: selectedSubject,
      className: selectedClass,
      topic: judul.trim(),
      pertemuan: Math.max(1, Number(pertemuan) || 1),
      pertemuanAkhir: Math.max(
        Math.max(1, Number(pertemuan) || 1),
        Number(pertemuanAkhir || pertemuan) || 1
      ),
      jpCount: rppJpCount,
      semester: activeSemesterName || 'Ganjil',
      academicYear: activeYearName || '2026/2027',
      format: rppFormat,
      pedagogicalStyle: rppStyle,
      pedagogicalModel: rppModel,
      classroomMode: rppFacility,
      differentiationMode: rppDiff,
      selectedTp: rppSelectedTp || undefined,
      selectedTps: tpLines.length > 0 ? tpLines : undefined,
      linkedPromesTitle: selectedPromesChapter?.title,
      linkedPromesJP: selectedPromesChapter?.targetJP,
      linkedPromesCpElement: selectedPromesChapter?.cpElement,
      teacherNotes: rppTeacherNotes.trim() || undefined,
      pedagogicalInnovation: rppInnovationValidation.normalized,
      teacherNameOverride: profile?.name || profile?.displayName || undefined,
    };
  };

  const handleOpenHybridRpp = async () => {
    if (!selectedClass || !selectedSubject || !judul.trim()) {
      setAiDraftError('Pilih Kelas, Mata Pelajaran penugasan Anda, dan isi Judul Topik terlebih dahulu.');
      return;
    }
    if (isRppInnovationBlocked) {
      setAiDraftError(
        rppInnovationValidation.error ||
          'Lengkapi nama inovasi dan langkah/desain pembelajaran terlebih dahulu.'
      );
      return;
    }
    setAiDraftError('');
    setHybridMode('rpp');
    setHybridTargetRpp(null);
    setHybridSourceDocId(null);
    setHybridPromptText('');
    setHybridError('');
    setHybridPromptLoading(true);
    try {
      const [lh, res] = await Promise.all([
        schoolLetterhead
          ? Promise.resolve(schoolLetterhead)
          : loadSchoolLetterhead(activeTenant?.id || 'default', activeTenant?.name || 'Satuan Pendidikan'),
        fetch('/api/ai/teacher/prepare-rpp-prompt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify(buildCurrentRppPayload()),
        }),
      ]);
      if (lh && !schoolLetterhead) setSchoolLetterhead(lh);
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.prompt) {
        setHybridError(json?.error || 'Gagal menyiapkan prompt RPP untuk Gemini belajar.id.');
        return;
      }
      setHybridPromptText(json.prompt);
      setAiDraftGrounding(json.grounding || null);
    } catch {
      setHybridError('Gagal terhubung ke server saat menyiapkan prompt.');
    } finally {
      setHybridPromptLoading(false);
    }
  };

  const handleOpenHybridLkpd = async (
    rppDoc: StructuredRppDocumentClient,
    linkedRppDocId?: string
  ) => {
    setHybridMode('lkpd');
    setHybridTargetRpp(rppDoc);
    setHybridSourceDocId(linkedRppDocId || null);
    setHybridPromptText('');
    setHybridError('');
    setHybridPromptLoading(true);
    try {
      const [lh, res] = await Promise.all([
        schoolLetterhead
          ? Promise.resolve(schoolLetterhead)
          : loadSchoolLetterhead(activeTenant?.id || 'default', activeTenant?.name || 'Satuan Pendidikan'),
        fetch('/api/ai/teacher/prepare-lkpd-prompt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            tenantId: activeTenant?.id,
            rpp: rppDoc,
            teacherNotes: rppTeacherNotes.trim() || undefined,
          }),
        }),
      ]);
      if (lh && !schoolLetterhead) setSchoolLetterhead(lh);
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.prompt) {
        setHybridError(json?.error || 'Gagal menyiapkan prompt LKPD untuk Gemini belajar.id.');
        return;
      }
      setHybridPromptText(json.prompt);
    } catch {
      setHybridError('Gagal terhubung ke server saat menyiapkan prompt LKPD.');
    } finally {
      setHybridPromptLoading(false);
    }
  };

  const handleImportHybridJson = async (rawJsonText: string) => {
    if (!hybridMode) return;
    setHybridImporting(true);
    setHybridError('');
    try {
      if (hybridMode === 'rpp') {
        const res = await fetch('/api/ai/teacher/import-rpp-json', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            ...buildCurrentRppPayload(),
            rawJsonText,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success || !json?.rpp) {
          setHybridError(json?.error || 'Gagal memproses JSON RPP dari Gemini belajar.id.');
          return;
        }
        setStructuredRpp(json.rpp);
        setStructuredRppModel(json.model || 'Hybrid Gemini belajar.id');
        setAiDraftGrounding(json.grounding || null);
        setHybridMode(null);
        setShowRppModal(true);
      } else {
        const res = await fetch('/api/ai/teacher/import-lkpd-json', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            tenantId: activeTenant?.id,
            rpp: hybridTargetRpp,
            rawJsonText,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success || !json?.lkpd) {
          setHybridError(json?.error || 'Gagal memproses JSON LKPD dari Gemini belajar.id.');
          return;
        }
        setStructuredLkpd(json.lkpd);
        setStructuredLkpdModel(json.model || 'Hybrid Gemini belajar.id');
        setStructuredLkpdSourceDocId(hybridSourceDocId);
        setHybridMode(null);
        setShowRppModal(false);
        setShowLkpdModal(true);
      }
    } catch {
      setHybridError('Gagal terhubung ke server saat mengimpor JSON.');
    } finally {
      setHybridImporting(false);
    }
  };

  const handleGenerateStructuredRpp = async () => {
    const finalSubject = selectedSubject;
    if (!selectedClass || !finalSubject || !judul.trim()) {
      setAiDraftError('Pilih Kelas, Mata Pelajaran penugasan Anda, dan isi Judul Topik terlebih dahulu.');
      return;
    }
    if (isRppInnovationBlocked) {
      setAiDraftError(
        rppInnovationValidation.error ||
          'Lengkapi nama inovasi dan langkah/desain pembelajaran terlebih dahulu.'
      );
      return;
    }
    setAiDraftLoading(true);
    setAiDraftError('');
    setAiDraftGrounding(null);
    try {
      const [lh, res] = await Promise.all([
        schoolLetterhead
          ? Promise.resolve(schoolLetterhead)
          : loadSchoolLetterhead(activeTenant?.id || 'default', activeTenant?.name || 'Satuan Pendidikan'),
        fetch('/api/ai/teacher/generate-rpp-structured', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            ...buildCurrentRppPayload(),
            subject: finalSubject,
          }),
        }),
      ]);
      if (lh && !schoolLetterhead) setSchoolLetterhead(lh);
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.rpp) {
        setAiDraftError(json?.error || 'Gagal menyusun RPP Pembelajaran Mendalam dengan AI.');
        return;
      }
      setStructuredRpp(json.rpp);
      setStructuredRppModel(json.model || '');
      setAiDraftGrounding(json.grounding || null);
      setShowRppModal(true);
    } catch {
      setAiDraftError('Gagal terhubung ke server AI.');
    } finally {
      setAiDraftLoading(false);
    }
  };

  const handleAttachStructuredRppHtml = async (
    htmlString: string,
    docObj: StructuredRppDocumentClient,
  ) => {
    if (isPeriodLocked || frozen) {
      alert('Periode akademik sedang dikunci atau berada di mode lihat arsip. Beralih ke Tahun Ajaran Aktif terlebih dahulu.');
      return;
    }

    const existingDoc = editingId ? documents.find((d) => d.id === editingId) : null;
    const fallbackClassFromRpp = String(docObj.identitas?.kelas || '').split('/')[0].trim();
    const finalClass = (selectedClass || existingDoc?.className || fallbackClassFromRpp).trim();
    const finalSubject = (selectedSubject || existingDoc?.subject || docObj.identitas?.mataPelajaran || '').trim();
    if (!finalClass || !finalSubject) {
      alert('Pilih Kelas dan Mata Pelajaran penugasan resmi terlebih dahulu sebelum mengarsipkan RPP.');
      return;
    }

    setSavingRppArchive(true);
    try {
      const blob = new Blob([htmlString], { type: 'text/html' });
      const safeTitle = (docObj.judulRpp || judul || 'RPP').replace(/[^a-zA-Z0-9_\-]+/g, '_').slice(0, 48);
      const fileName = `RPP_DeepLearning_${safeTitle}.html`;
      const virtualFile = new File([blob], fileName, { type: 'text/html' });

      const tenantFolder = activeTenant?.id || 'default';
      const storagePath = `teacher-docs/${tenantFolder}/${profile.uid}/${Date.now()}_${fileName}`;
      const formData = new FormData();
      formData.append('file', virtualFile);
      formData.append('path', storagePath);

      const uploadRes = await fetch('/api/storage/upload', {
        method: 'POST',
        credentials: 'include',
        body: formData,
      });
      const uploadJson = await uploadRes.json().catch(() => null);
      if (!uploadRes.ok || !uploadJson?.success || !uploadJson?.url) {
        throw new Error(uploadJson?.error || 'Gagal mengunggah file arsip RPP ke server sekolah.');
      }

      const syncedStructuredRpp = prepareStructuredRppForNewYear(docObj, {
        academicYearName: activeYearName || undefined,
        semesterName: activeSemesterName || undefined,
        className: finalClass,
        subject: finalSubject,
      });

      const parsedStart = Math.max(1, Number(pertemuan) || Number(docObj.identitas?.pertemuanKe) || 1);
      const parsedEnd = Math.max(
        parsedStart,
        Number(pertemuanAkhir || pertemuan) || Number(docObj.identitas?.pertemuanAkhir) || parsedStart
      );
      const nowMs = Date.now();
      const persistedAiSetup = {
        format: rppFormat,
        pedagogicalStyle: rppStyle,
        pedagogicalModel: rppModel,
        classroomMode: rppFacility,
        differentiationMode: rppDiff,
        jpCount: rppJpCount,
        selectedTp: rppSelectedTp || undefined,
        linkedPromesTitle: selectedPromesChapter?.title,
        linkedPromesJP: selectedPromesChapter?.targetJP,
        teacherNotes: rppTeacherNotes.trim() || undefined,
        pedagogicalInnovation: rppInnovationValidation.normalized,
        modelUsed: structuredRppModel || undefined,
      };

      const savedRppDoc: TeacherDocRecord = {
        id: editingId || `tdoc_${nowMs}`,
        tenantId: activeTenant?.id,
        teacherId: profile?.uid || '',
        pertemuan: String(parsedStart),
        pertemuanAkhir: String(parsedEnd),
        jenis: 'RPP',
        judul: (judul.trim() || docObj.judulRpp || 'RPP Pembelajaran Mendalam').trim(),
        link: uploadJson.url,
        fileName,
        fileUrl: uploadJson.url,
        className: finalClass,
        subject: finalSubject,
        academicYearId: existingDoc?.academicYearId || activeYearId || '',
        academicYearName: existingDoc?.academicYearName || activeYearName || docObj.identitas?.tahunPelajaran || '',
        semesterId: existingDoc?.semesterId || activeSemesterId || '',
        semesterKey: existingDoc?.semesterKey || activeSemKey,
        semesterName: existingDoc?.semesterName || activeSemesterName || docObj.identitas?.semester || '',
        sourceType: 'ai_structured',
        aiSetup: persistedAiSetup,
        structuredRpp: syncedStructuredRpp,
        ...(reusingFromDoc
          ? {
              clonedFromDocId: reusingFromDoc.id,
              clonedFromAcademicYearName: reusingFromDoc.academicYearName || 'Arsip Sebelumnya',
            }
          : existingDoc?.clonedFromDocId
            ? {
                clonedFromDocId: existingDoc.clonedFromDocId,
                clonedFromAcademicYearName: existingDoc.clonedFromAcademicYearName,
              }
            : {}),
        createdAt: existingDoc?.createdAt || nowMs,
        updatedAt: nowMs,
      };

      const saveRes = await saveTeacherDocumentResult(savedRppDoc);
      if (saveRes.isFailure) throw new Error(saveRes.getError());

      setStructuredRpp(syncedStructuredRpp as StructuredRppDocumentClient);
      setDocuments((prev) => {
        const exists = prev.some((d) => d.id === savedRppDoc.id);
        const nextList = exists
          ? prev.map((d) => (d.id === savedRppDoc.id ? savedRppDoc : d))
          : [...prev, savedRppDoc];
        return nextList.sort((a, b) => parseInt(a.pertemuan || '0') - parseInt(b.pertemuan || '0'));
      });
      setArchiveScope('active');
      setShowRppModal(false);
      resetForm();
      alert(
        editingId
          ? 'Perubahan arsip RPP resmi ber-kop sekolah berhasil disimpan!'
          : 'RPP resmi ber-kop sekolah (beserta blueprint AI lintas tahun) berhasil diarsipkan dan masuk ke daftar Dokumen Pembelajaran!'
      );
    } catch (err: any) {
      console.error('Error archiving structured RPP:', err);
      alert(err?.message || 'Gagal mengarsipkan dokumen RPP ke server sekolah.');
    } finally {
      setSavingRppArchive(false);
    }
  };

  const handleGenerateSyncedLkpd = async (
    rppDoc: StructuredRppDocumentClient,
    linkedRppDocId?: string,
  ) => {
    if (isPeriodLocked) {
      alert('Periode akademik sedang dikunci atau berada di mode lihat arsip. Beralih ke Tahun Ajaran Aktif terlebih dahulu.');
      return;
    }
    setGeneratingSyncedLkpd(true);
    setAiDraftError('');
    try {
      const [lh, res] = await Promise.all([
        schoolLetterhead
          ? Promise.resolve(schoolLetterhead)
          : loadSchoolLetterhead(activeTenant?.id || 'default', activeTenant?.name || 'Satuan Pendidikan'),
        fetch('/api/ai/teacher/generate-lkpd-synced', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            tenantId: activeTenant?.id,
            rpp: rppDoc,
            teacherNotes: rppTeacherNotes.trim() || undefined,
          }),
        }),
      ]);
      if (lh && !schoolLetterhead) setSchoolLetterhead(lh);
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.lkpd) {
        const msg = json?.error || 'Gagal menyusun LKPD tersinkron dengan AI.';
        setAiDraftError(msg);
        alert(msg);
        return;
      }
      setStructuredLkpd(json.lkpd);
      setStructuredLkpdModel(json.model || '');
      setStructuredLkpdSourceDocId(linkedRppDocId || null);
      setShowRppModal(false);
      setShowLkpdModal(true);
    } catch {
      const msg = 'Gagal terhubung ke server AI saat menyusun LKPD tersinkron.';
      setAiDraftError(msg);
      alert(msg);
    } finally {
      setGeneratingSyncedLkpd(false);
    }
  };

  const handleSaveSyncedLkpdToArchive = async (
    studentHtmlString: string,
    lkpdDoc: StructuredLkpdDocumentClient,
  ) => {
    if (isPeriodLocked) {
      alert('Periode akademik sedang dikunci. Tidak dapat menyimpan LKPD ke arsip.');
      return;
    }
    setSavingLkpdArchive(true);
    try {
      const blob = new Blob([studentHtmlString], { type: 'text/html' });
      const safeTitle = (lkpdDoc.judulLkpd || 'LKPD_Sinkron').replace(/[^a-zA-Z0-9_\-]+/g, '_').slice(0, 48);
      const fileName = `LKPD_Sinkron_${safeTitle}.html`;
      const virtualFile = new File([blob], fileName, { type: 'text/html' });

      const tenantFolder = activeTenant?.id || 'default';
      const storagePath = `teacher-docs/${tenantFolder}/${profile.uid}/${Date.now()}_${fileName}`;
      const formData = new FormData();
      formData.append('file', virtualFile);
      formData.append('path', storagePath);

      const uploadRes = await fetch('/api/storage/upload', {
        method: 'POST',
        credentials: 'include',
        body: formData,
      });
      const uploadJson = await uploadRes.json().catch(() => null);
      if (!uploadRes.ok || !uploadJson?.success || !uploadJson?.url) {
        throw new Error(uploadJson?.error || 'Gagal mengunggah file LKPD ke server sekolah.');
      }

      const nowMs = Date.now();
      const pStart = Math.max(1, Number(lkpdDoc.identitas?.pertemuanKe) || 1);
      const pEnd = Math.max(pStart, Number(lkpdDoc.identitas?.pertemuanAkhir) || pStart);
      const newLkpdDoc: TeacherDocRecord = {
        id: `tdoc_${nowMs}`,
        tenantId: activeTenant?.id,
        teacherId: profile?.uid || '',
        pertemuan: String(pStart),
        pertemuanAkhir: String(pEnd),
        jenis: 'LKPD',
        judul: lkpdDoc.judulLkpd || `LKPD Tersinkron: ${lkpdDoc.linkedRppTitle}`,
        link: uploadJson.url,
        fileName,
        fileUrl: uploadJson.url,
        className: lkpdDoc.identitas?.kelas || selectedClass || '',
        subject: lkpdDoc.identitas?.mataPelajaran || selectedSubject || '',
        academicYearId: activeYearId || '',
        academicYearName: activeYearName || lkpdDoc.identitas?.tahunPelajaran || '',
        semesterId: activeSemesterId || '',
        semesterKey: activeSemKey,
        semesterName: activeSemesterName || lkpdDoc.identitas?.semester || '',
        sourceType: 'ai_lkpd_synced',
        structuredLkpd: lkpdDoc,
        ...(structuredLkpdSourceDocId ? { linkedRppDocId: structuredLkpdSourceDocId } : {}),
        createdAt: nowMs,
        updatedAt: nowMs,
      };

      const saveRes = await saveTeacherDocumentResult(newLkpdDoc);
      if (saveRes.isFailure) throw new Error(saveRes.getError());

      setDocuments((prev) =>
        [...prev, newLkpdDoc].sort((a, b) => parseInt(a.pertemuan || '0') - parseInt(b.pertemuan || '0'))
      );
      setArchiveScope('active');
      setShowLkpdModal(false);
      alert('LKPD Tersinkron (Versi Siswa siap cetak + Kunci & Rubrik Pegangan Guru) berhasil disimpan ke Arsip Tahun Ajaran Aktif!');
    } catch (err: any) {
      console.error('Error saving synced LKPD:', err);
      alert(err?.message || 'Gagal menyimpan LKPD tersinkron ke arsip.');
    } finally {
      setSavingLkpdArchive(false);
    }
  };

  const handleOpenSavedStructuredLkpd = async (docItem: TeacherDocRecord) => {
    if (!docItem.structuredLkpd) return;
    if (!schoolLetterhead) {
      const lh = await loadSchoolLetterhead(
        activeTenant?.id || 'default',
        activeTenant?.name || 'Satuan Pendidikan',
      ).catch(() => null);
      if (lh) setSchoolLetterhead(lh);
    }
    setStructuredLkpd(docItem.structuredLkpd as StructuredLkpdDocumentClient);
    setStructuredLkpdModel('');
    setStructuredLkpdSourceDocId(docItem.linkedRppDocId || null);
    setShowLkpdModal(true);
  };

  const handleGenerateAiDraft = async () => {
    const finalSubject = selectedSubject;
    if (!selectedClass || !finalSubject || !judul.trim()) {
      setAiDraftError('Pilih Kelas, Mata Pelajaran penugasan Anda, dan isi Judul Topik terlebih dahulu.');
      return;
    }
    setAiDraftLoading(true);
    setAiDraftError('');
    setAiDraftGrounding(null);
    try {
      const res = await fetch('/api/ai/teacher/draft-document', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          tenantId: activeTenant?.id,
          jenis,
          subject: finalSubject,
          className: selectedClass,
          topic: judul.trim(),
          pertemuan,
          linkedPromesTitle: selectedPromesChapter?.title,
          linkedPromesJP: selectedPromesChapter?.targetJP,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setAiDraftError(json?.error || 'Gagal menyusun draft dengan AI.');
        return;
      }
      setAiDraftText(json.draft || '');
      setAiDraftGrounding(json.grounding || null);
    } catch {
      setAiDraftError('Gagal terhubung ke server AI.');
    } finally {
      setAiDraftLoading(false);
    }
  };

  const handleAttachAiDraftAsFile = () => {
    if (!aiDraftText.trim()) return;
    const htmlContent = `<!DOCTYPE html><html lang="id"><head><meta charset="utf-8"><title>${judul}</title><style>body{font-family:system-ui,sans-serif;max-width:800px;margin:32px auto;padding:0 20px;line-height:1.6;color:#111}pre{white-space:pre-wrap;font-family:inherit}</style></head><body><h1>${jenis}: ${judul}</h1><p><strong>Kelas:</strong> ${selectedClass || '-'} | <strong>Pertemuan:</strong> Ke-${pertemuan}</p><hr/><pre>${aiDraftText.replace(/</g, '&lt;')}</pre></body></html>`;
    const blob = new Blob([htmlContent], { type: 'text/html' });
    const safeTitle = (judul || jenis).replace(/[^a-zA-Z0-9_\-]+/g, '_').slice(0, 40);
    const virtualFile = new File([blob], `${jenis}_${safeTitle}_AI.html`, { type: 'text/html' });
    setPendingDocSourceType('ai_draft');
    setUploadMode('file');
    setSelectedFile(virtualFile);
    alert('Draft AI telah dilampirkan sebagai file dokumen! Klik "Upload & Simpan" untuk menyimpan ke arsip sekolah.');
  };

  useEffect(() => {
    if (!profile?.uid) {
      setLoadingAssignments(false);
      return;
    }
    const fetchSchedulesAndDocs = async () => {
      setLoadingAssignments(true);
      try {
        let scheds: any[] = [];
        if (isVirtualMode) {
          scheds = vSchedules.filter((s) => s.teacherId === profile.uid);
        } else {
          const res = await getTeacherSchedulesResult(profile.uid);
          if (res.isSuccess) scheds = res.getValue();
        }

        // Strict RBAC Scoping: collect ONLY official (className, subject) pairs assigned by Waka Kurikulum
        // via published `schedules` OR `curriculum_data.teachingLoads` for this teacher UID.
        const pairMap = new Map<string, { className: string; subject: string }>();
        scheds.forEach((s: any) => {
          if (s?.className && s?.subject) {
            pairMap.set(`${s.className}::${s.subject}`, { className: String(s.className), subject: String(s.subject) });
          }
        });

        const currRes = await getCurriculumMasterResult();
        if (currRes.isSuccess && Array.isArray(currRes.getValue()?.teachingLoads)) {
          const myLoads = currRes.getValue().teachingLoads.filter((l: any) => l.teacherId === profile.uid);
          myLoads.forEach((l: any) => {
            if (l?.className && l?.subject) {
              pairMap.set(`${l.className}::${l.subject}`, { className: String(l.className), subject: String(l.subject) });
            }
          });
        }

        const pairs = Array.from(pairMap.values()).sort(
          (a, b) => a.className.localeCompare(b.className) || a.subject.localeCompare(b.subject)
        );
        setTeacherAssignments(pairs);

        const docRes = await getTeacherDocumentsResult(profile.uid);
        if (docRes.isSuccess) {
          const allDocs = docRes.getValue();
          const scoped = allDocs.filter((d: any) => !d.tenantId || !activeTenant?.id || d.tenantId === activeTenant.id);
          setDocuments(scoped.sort((a: any, b: any) => parseInt(a.pertemuan || '0') - parseInt(b.pertemuan || '0')));
        }

        // Load teacher's saved Prota/Promes chapters for 1-click RPP/LKPD linkage
        try {
          const ppSnap = await getDocs(query(collection(db, 'prota_promes'), where('teacherId', '==', profile.uid)));
          const ppDocs = ppSnap.docs
            .map((d) => ({ id: d.id, ...(d.data() as any) }))
            .filter((p) => !activeTenant?.id || !p.tenantId || p.tenantId === activeTenant.id);
          setAllMyPromes(ppDocs);
        } catch {
          // ignore optional linkage error
        }
      } catch (e) {
        console.error('Error fetching docs', e);
      } finally {
        setLoadingAssignments(false);
      }
    };
    fetchSchedulesAndDocs();
  }, [profile?.uid, activeTenant?.id, isVirtualMode]);

  const uniqueClasses = useMemo(() => {
    return Array.from(new Set(teacherAssignments.map((p) => p.className))) as string[];
  }, [teacherAssignments]);

  const subjectsForSelectedClass = useMemo(() => {
    return Array.from(
      new Set(teacherAssignments.filter((p) => p.className === selectedClass).map((p) => p.subject))
    ) as string[];
  }, [teacherAssignments, selectedClass]);

  const promesChaptersForSelection = useMemo(() => {
    const activeSubj = selectedSubject.trim().toLowerCase();
    const activeCls = selectedClass.trim().toLowerCase();
    if (!activeSubj && !activeCls) return [];
    const matched = allMyPromes.filter((p) => {
      const clsMatch = !activeCls || String(p.className || '').trim().toLowerCase() === activeCls;
      const subjMatch = !activeSubj || String(p.subject || '').trim().toLowerCase() === activeSubj;
      return clsMatch && subjMatch;
    });
    return extractProtaChapterOptions(matched, activeSemKey);
  }, [allMyPromes, selectedClass, selectedSubject, subjectsForSelectedClass, activeSemKey]);

  const promesTpOptionsForSelection = useMemo(() => {
    const activeSubj = selectedSubject.trim().toLowerCase();
    const activeCls = selectedClass.trim().toLowerCase();
    if (!activeSubj && !activeCls) return [];
    const matched = allMyPromes.filter((p) => {
      const clsMatch = !activeCls || String(p.className || '').trim().toLowerCase() === activeCls;
      const subjMatch = !activeSubj || String(p.subject || '').trim().toLowerCase() === activeSubj;
      return clsMatch && subjMatch;
    });
    const out: string[] = [];
    matched.forEach((p) => {
      extractProtaTpOptions(p).forEach((item) => {
        if (item?.tp && !out.includes(item.tp)) out.push(item.tp);
      });
    });
    return out;
  }, [allMyPromes, selectedClass, selectedSubject]);

  const handleClassChange = (cls: string) => {
    setSelectedClass(cls);
    const subs = Array.from(
      new Set(teacherAssignments.filter((p) => p.className === cls).map((p) => p.subject))
    ) as string[];
    setSelectedSubject(subs[0] || '');
    setSelectedPromesChapter(null);
    setRppSelectedTp('');
    setRppTpManualOverride(false);
  };

  const syncTpForChapterAndRange = (
    chapter: ProtaChapterOption | null,
    startVal: number,
    endVal: number
  ) => {
    if (!chapter) return;
    const resolved = resolveMatchingTpsForMeetingRange(chapter, startVal, endVal);
    setRppSelectedTp(resolved.combinedTp);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (frozen) {
      alert('Periode akademik sedang dikunci (Frozen). Dokumen tidak dapat diubah.');
      return;
    }

    const finalSubject = selectedSubject;
    const isAssigned = teacherAssignments.some((p) => p.className === selectedClass && p.subject === finalSubject);
    if (!selectedClass || !finalSubject || !isAssigned) {
      alert('Pilih Kelas dan Mata Pelajaran sesuai penugasan resmi Waka Kurikulum Anda.');
      return;
    }
    if (!judul.trim()) return;

    setIsUploading(true);
    try {
      let finalUrl = link.trim();
      let finalFileName = documents.find((d) => d.id === editingId)?.fileName || '';

      if (uploadMode === 'file' && selectedFile) {
        const tenantFolder = activeTenant?.id || 'default';
        const safeName = selectedFile.name.replace(/[^a-zA-Z0-9._\-]/g, '_');
        const storagePath = `teacher-docs/${tenantFolder}/${profile.uid}/${Date.now()}_${safeName}`;
        const formData = new FormData();
        formData.append('file', selectedFile);
        formData.append('path', storagePath);

        const uploadRes = await fetch('/api/storage/upload', {
          method: 'POST',
          credentials: 'include',
          body: formData,
        });
        const uploadJson = await uploadRes.json().catch(() => null);
        if (!uploadRes.ok || !uploadJson?.success || !uploadJson?.url) {
          throw new Error(uploadJson?.error || 'Gagal mengunggah file ke server sekolah.');
        }
        finalUrl = uploadJson.url;
        finalFileName = selectedFile.name;
      } else if (uploadMode === 'link') {
        if (!finalUrl || !/^https?:\/\//i.test(finalUrl)) {
          throw new Error('Masukkan URL tautan yang valid (diawali https:// atau http://).');
        }
        finalFileName = 'Tautan Eksternal';
      } else if (!editingId || !finalUrl) {
        throw new Error('Pilih file atau masukkan tautan dokumen terlebih dahulu.');
      }

      const parsedStart = Math.max(1, Number(pertemuan) || 1);
      const parsedEnd = Math.max(parsedStart, Number(pertemuanAkhir || pertemuan) || parsedStart);
      const existingDoc = editingId ? documents.find((d) => d.id === editingId) : null;

      const resolvedSourceType: TeacherDocSourceType =
        pendingDocSourceType ||
        existingDoc?.sourceType ||
        (uploadMode === 'link' ? 'link' : 'upload');

      const shouldPersistStructuredRpp =
        Boolean(structuredRpp) &&
        (pendingDocSourceType === 'ai_structured' || existingDoc?.sourceType === 'ai_structured');

      const syncedStructuredRpp = shouldPersistStructuredRpp && structuredRpp
        ? prepareStructuredRppForNewYear(structuredRpp, {
            academicYearName: activeYearName || undefined,
            semesterName: activeSemesterName || undefined,
            className: selectedClass,
            subject: finalSubject,
          })
        : existingDoc?.structuredRpp;

      const persistedAiSetup =
        shouldPersistStructuredRpp || pendingDocSourceType === 'ai_draft'
          ? {
              format: rppFormat,
              pedagogicalStyle: rppStyle,
              pedagogicalModel: rppModel,
              classroomMode: rppFacility,
              differentiationMode: rppDiff,
              jpCount: rppJpCount,
              selectedTp: rppSelectedTp || undefined,
              linkedPromesTitle: selectedPromesChapter?.title,
              linkedPromesJP: selectedPromesChapter?.targetJP,
              teacherNotes: rppTeacherNotes.trim() || undefined,
              pedagogicalInnovation: rppInnovationValidation.normalized,
              modelUsed: structuredRppModel || undefined,
            }
          : existingDoc?.aiSetup;

      const nowMs = Date.now();
      const newDoc: TeacherDocRecord = {
        id: editingId || `tdoc_${nowMs}`,
        tenantId: activeTenant?.id,
        teacherId: profile?.uid || '',
        pertemuan: String(parsedStart),
        pertemuanAkhir: String(parsedEnd),
        jenis,
        judul: judul.trim(),
        link: finalUrl,
        fileName: finalFileName,
        fileUrl: finalUrl,
        className: selectedClass,
        subject: finalSubject,
        academicYearId: existingDoc?.academicYearId || activeYearId || '',
        academicYearName: existingDoc?.academicYearName || activeYearName || '',
        semesterId: existingDoc?.semesterId || activeSemesterId || '',
        semesterKey: existingDoc?.semesterKey || activeSemKey,
        semesterName: existingDoc?.semesterName || activeSemesterName || '',
        sourceType: resolvedSourceType,
        ...(persistedAiSetup ? { aiSetup: persistedAiSetup } : {}),
        ...(syncedStructuredRpp ? { structuredRpp: syncedStructuredRpp } : {}),
        ...(reusingFromDoc
          ? {
              clonedFromDocId: reusingFromDoc.id,
              clonedFromAcademicYearName: reusingFromDoc.academicYearName || 'Arsip Sebelumnya',
            }
          : existingDoc?.clonedFromDocId
            ? {
                clonedFromDocId: existingDoc.clonedFromDocId,
                clonedFromAcademicYearName: existingDoc.clonedFromAcademicYearName,
              }
            : {}),
        createdAt: existingDoc?.createdAt || nowMs,
        updatedAt: nowMs,
      };

      const res = await saveTeacherDocumentResult(newDoc);
      if (res.isFailure) throw new Error(res.getError());

      if (editingId) {
        setDocuments(documents.map((d) => (d.id === editingId ? newDoc : d)).sort((a, b) => parseInt(a.pertemuan || '0') - parseInt(b.pertemuan || '0')));
      } else {
        setDocuments([...documents, newDoc].sort((a, b) => parseInt(a.pertemuan || '0') - parseInt(b.pertemuan || '0')));
        setArchiveScope('active');
      }

      alert(
        editingId
          ? 'Perubahan dokumen berhasil disimpan!'
          : reusingFromDoc
            ? `Dokumen berhasil direvisi & disimpan ke Tahun Ajaran ${activeYearName || 'Aktif'}! Arsip tahun sebelumnya tetap utuh.`
            : 'Dokumen pembelajaran berhasil diunggah & diarsipkan untuk tahun ajaran berjalan!'
      );
      resetForm();
    } catch (error: any) {
      console.error('Error saving teacher document:', error);
      alert(error?.message || 'Gagal menyimpan dokumen pembelajaran.');
    } finally {
      setIsUploading(false);
    }
  };

  const resetForm = () => {
    setShowForm(false);
    setEditingId(null);
    setPertemuan('1');
    setPertemuanAkhir('1');
    setJudul('');
    setLink('');
    setSelectedFile(null);
    setSelectedPromesChapter(null);
    setRppSelectedTp('');
    setRppTpManualOverride(false);
    setRppInnovationMode('none');
    setRppInnovationName('');
    setRppInnovationTargetStage('ALL');
    setRppInnovationDesignSteps('');
    setRppInnovationMedia('');
    setAiDraftGrounding(null);
    setReusingFromDoc(null);
    setPendingDocSourceType(null);
    setIsUploading(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleEdit = (docItem: TeacherDocRecord) => {
    if (isPeriodLocked) return;
    setEditingId(docItem.id);
    setReusingFromDoc(null);
    setPendingDocSourceType(docItem.sourceType || null);
    setPertemuan(docItem.pertemuan || '1');
    setPertemuanAkhir(docItem.pertemuanAkhir || docItem.pertemuan || '1');
    setJenis(docItem.jenis || 'RPP');
    setJudul(docItem.judul || '');
    setLink(docItem.link || '');
    setUploadMode(docItem.link && /^https?:\/\//i.test(docItem.link) ? 'link' : 'file');
    setSelectedClass(docItem.className || '');
    setSelectedSubject(docItem.subject || '');
    if (docItem.aiSetup) {
      setRppStyle(docItem.aiSetup.pedagogicalStyle || 'gasing_bbl_dl');
      setRppFormat(docItem.aiSetup.format || 'rpm_deep_learning');
      setRppModel(docItem.aiSetup.pedagogicalModel || 'pbl');
      setRppFacility(docItem.aiSetup.classroomMode || 'proyektor_digital');
      setRppDiff(docItem.aiSetup.differentiationMode || 'heterogen_3_level');
      setRppJpCount(docItem.aiSetup.jpCount || 2);
      setRppSelectedTp(docItem.aiSetup.selectedTp || '');
      setRppTeacherNotes(docItem.aiSetup.teacherNotes || '');
      const savedInnov = docItem.aiSetup.pedagogicalInnovation;
      if (savedInnov && savedInnov.mode !== 'none') {
        setRppInnovationMode(savedInnov.mode);
        setRppInnovationName(savedInnov.name || '');
        setRppInnovationTargetStage(savedInnov.targetStage || 'ALL');
        setRppInnovationDesignSteps(savedInnov.designSteps || '');
        setRppInnovationMedia(savedInnov.mediaOrOutput || '');
      } else {
        setRppInnovationMode('none');
        setRppInnovationName('');
        setRppInnovationTargetStage('ALL');
        setRppInnovationDesignSteps('');
        setRppInnovationMedia('');
      }
    }
    if (docItem.structuredRpp) {
      setStructuredRpp(docItem.structuredRpp as StructuredRppDocumentClient);
      setStructuredRppModel(docItem.aiSetup?.modelUsed || '');
    }
    setSelectedFile(null);
    setShowForm(true);
  };

  /**
   * Re-opens a saved AI RPP (from archive or active year) with its full AI setup + structured RPP JSON
   * updated automatically to the currently active Academic Year & Semester, ready for manual edit (0 AI quota)
   * or AI re-generation with updated classroom notes. Never overwrites the original archived copy.
   */
  const handleReuseAiRppForActiveYear = async (docItem: TeacherDocRecord) => {
    if (isPeriodLocked) {
      alert('Beralih ke Tahun Ajaran Aktif di Mesin Waktu terlebih dahulu untuk menyalin/merevisi dokumen.');
      return;
    }
    const matchingPair =
      teacherAssignments.find(
        (p) =>
          p.className === docItem.className &&
          p.subject.toLowerCase() === String(docItem.subject || '').toLowerCase(),
      ) ||
      teacherAssignments.find(
        (p) => p.subject.toLowerCase() === String(docItem.subject || '').toLowerCase(),
      ) ||
      teacherAssignments[0];

    const targetCls = matchingPair?.className || docItem.className || '';
    const targetSubj = matchingPair?.subject || docItem.subject || '';

    setEditingId(null); // Always create a fresh copy in active year so archive stays intact!
    setReusingFromDoc({ id: docItem.id, academicYearName: docItem.academicYearName || 'Arsip Lama' });
    setPendingDocSourceType(docItem.structuredRpp ? 'ai_structured' : 'ai_draft');
    setPertemuan(docItem.pertemuan || '1');
    setPertemuanAkhir(docItem.pertemuanAkhir || docItem.pertemuan || '1');
    setJenis(docItem.jenis || 'RPP');
    setJudul(docItem.judul || '');
    setSelectedClass(targetCls);
    setSelectedSubject(targetSubj);
    setSelectedFile(null);
    setLink('');

    if (docItem.aiSetup) {
      setRppStyle(docItem.aiSetup.pedagogicalStyle || 'gasing_bbl_dl');
      setRppFormat(docItem.aiSetup.format || 'rpm_deep_learning');
      setRppModel(docItem.aiSetup.pedagogicalModel || 'pbl');
      setRppFacility(docItem.aiSetup.classroomMode || 'proyektor_digital');
      setRppDiff(docItem.aiSetup.differentiationMode || 'heterogen_3_level');
      setRppJpCount(docItem.aiSetup.jpCount || 2);
      setRppSelectedTp(docItem.aiSetup.selectedTp || '');
      setRppTeacherNotes(docItem.aiSetup.teacherNotes || '');
      const savedInnov = docItem.aiSetup.pedagogicalInnovation;
      if (savedInnov && savedInnov.mode !== 'none') {
        setRppInnovationMode(savedInnov.mode);
        setRppInnovationName(savedInnov.name || '');
        setRppInnovationTargetStage(savedInnov.targetStage || 'ALL');
        setRppInnovationDesignSteps(savedInnov.designSteps || '');
        setRppInnovationMedia(savedInnov.mediaOrOutput || '');
      } else {
        setRppInnovationMode('none');
        setRppInnovationName('');
        setRppInnovationTargetStage('ALL');
        setRppInnovationDesignSteps('');
        setRppInnovationMedia('');
      }
    }

    setShowForm(true);

    if (docItem.structuredRpp) {
      const clonedRpp = prepareStructuredRppForNewYear(docItem.structuredRpp, {
        academicYearName: activeYearName || undefined,
        semesterName: activeSemesterName || undefined,
        className: targetCls || undefined,
        subject: targetSubj || undefined,
      }) as StructuredRppDocumentClient;
      setStructuredRpp(clonedRpp);
      setStructuredRppModel(docItem.aiSetup?.modelUsed || '');
      if (!schoolLetterhead) {
        const lh = await loadSchoolLetterhead(
          activeTenant?.id || 'default',
          activeTenant?.name || 'Satuan Pendidikan',
        ).catch(() => null);
        if (lh) setSchoolLetterhead(lh);
      }
      setShowRppModal(true);
    }
  };

  /**
   * Zero-disk-duplication clone of an archived uploaded PDF/DOCX/Link document into the active Academic Year.
   */
  const handleCloneUploadDocToActiveYear = async (docItem: TeacherDocRecord) => {
    if (isPeriodLocked) {
      alert('Beralih ke Tahun Ajaran Aktif di Mesin Waktu terlebih dahulu untuk menyalin dokumen.');
      return;
    }
    const matchingPair =
      teacherAssignments.find(
        (p) =>
          p.className === docItem.className &&
          p.subject.toLowerCase() === String(docItem.subject || '').toLowerCase(),
      ) ||
      teacherAssignments.find(
        (p) => p.subject.toLowerCase() === String(docItem.subject || '').toLowerCase(),
      );

    setCloningDocId(docItem.id);
    try {
      const cloned = buildClonedDocForActiveYear(
        {
          ...docItem,
          className: matchingPair?.className || docItem.className,
          subject: matchingPair?.subject || docItem.subject,
        },
        {
          newId: `tdoc_${Date.now()}`,
          targetYearId: activeYearId,
          targetYearName: activeYearName,
          targetSemesterId: activeSemesterId,
          targetSemesterKey: activeSemKey,
          targetSemesterName: activeSemesterName,
        },
      );
      const res = await saveTeacherDocumentResult(cloned);
      if (res.isFailure) throw new Error(res.getError());
      setDocuments((prev) =>
        [...prev, cloned].sort((a, b) => parseInt(a.pertemuan || '0') - parseInt(b.pertemuan || '0')),
      );
      setArchiveScope('active');
      alert(
        `"${docItem.judul}" berhasil disalin ke TA ${activeYearName || 'Aktif'} (tanpa menggandakan file di server). Anda bisa langsung memakainya atau klik Edit bila ingin mengganti file revisi.`,
      );
    } catch (e: any) {
      console.error(e);
      alert(e?.message || 'Gagal menyalin dokumen ke tahun ajaran aktif.');
    } finally {
      setCloningDocId(null);
    }
  };

  const handleDelete = async (id: string) => {
    if (isPeriodLocked) return;
    if (confirm('Apakah Anda yakin ingin menghapus dokumen ini?')) {
      try {
        const res = await deleteTeacherDocumentResult(id);
        if (res.isFailure) throw new Error(res.getError());
        setDocuments(documents.filter((d) => d.id !== id));
      } catch (e) {
        console.error(e);
        alert('Gagal menghapus dokumen dari database.');
      }
    }
  };

  const archivedYearOptions = useMemo(
    () => extractArchivedYearOptions(documents, activeYearId || null),
    [documents, activeYearId],
  );
  const activeDocsCount = useMemo(
    () => documents.filter((d) => isDocInActiveAcademicYear(d, activeYearId || null)).length,
    [documents, activeYearId],
  );
  const archivedDocsCount = useMemo(
    () => documents.filter((d) => isDocArchivedFromOtherYear(d, activeYearId || null)).length,
    [documents, activeYearId],
  );
  const filteredDocs = useMemo(
    () =>
      filterTeacherDocsByArchiveScope(documents, {
        scope: archiveScope,
        activeYearId: activeYearId || null,
        archiveYearFilter,
        classFilter: filterClass,
      }),
    [documents, archiveScope, activeYearId, archiveYearFilter, filterClass],
  );

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center mb-6">
        <div>
          <h3 className="text-lg font-bold text-gray-900">Materi, RPP &amp; LKPD</h3>
          <p className="text-xs text-gray-500 mt-0.5">File disimpan langsung di penyimpanan sekolah Anda (atau via tautan eksternal).</p>
        </div>
        <button
          onClick={() => {
            if (showForm) resetForm();
            else {
              if (uniqueClasses.length > 0 && !selectedClass) {
                handleClassChange(uniqueClasses[0]);
              }
              setShowForm(true);
            }
          }}
          disabled={frozen || uniqueClasses.length === 0}
          className="bg-blue-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-50 transition-colors"
        >
          {showForm ? 'Batal' : 'Upload Dokumen'}
        </button>
      </div>

      {!loadingAssignments && uniqueClasses.length === 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-5 flex items-start gap-3 text-sm text-amber-900">
          <AlertCircle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <p className="font-bold">Belum Ada Penugasan Kelas &amp; Mata Pelajaran dari Waka Kurikulum</p>
            <p className="text-xs text-amber-800 mt-1">
              Sesuai kebijakan RBAC, unggah RPP/LKPD/Materi terkunci ketat hanya untuk kelas dan mata pelajaran yang ditetapkan Waka Kurikulum pada Beban Mengajar atau Jadwal KBM untuk akun Anda.
            </p>
          </div>
        </div>
      )}

      {showForm && (
        <div className="bg-white p-6 rounded-xl border border-gray-200 shadow-sm mb-6">
          <h4 className="font-bold text-gray-900 mb-4">
            {editingId ? 'Edit Dokumen Pembelajaran' : 'Upload Dokumen Pembelajaran'}
          </h4>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="flex flex-col space-y-1">
                <label className="text-sm font-semibold text-gray-700">Pilih Kelas:</label>
                <select
                  value={selectedClass}
                  onChange={(e) => handleClassChange(e.target.value)}
                  className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500 bg-white"
                  required
                >
                  <option value="" disabled>-- Pilih Kelas --</option>
                  {uniqueClasses.map((cls) => (
                    <option key={cls} value={cls}>{cls}</option>
                  ))}
                </select>
              </div>
              <div className="flex flex-col space-y-1">
                <label className="text-sm font-semibold text-gray-700">Mata Pelajaran (Penugasan Resmi):</label>
                <select
                  value={selectedSubject}
                  onChange={(e) => {
                    setSelectedSubject(e.target.value);
                    setSelectedPromesChapter(null);
                    setRppSelectedTp('');
                    setRppTpManualOverride(false);
                  }}
                  className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500 bg-white"
                  required
                >
                  <option value="" disabled>-- Pilih Mapel --</option>
                  {subjectsForSelectedClass.map((sub) => (
                    <option key={sub} value={sub}>{sub}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="flex flex-col space-y-1">
                <label className="text-sm font-semibold text-gray-700">Dari Pertemuan Ke:</label>
                <input
                  type="number"
                  min="1"
                  value={pertemuan}
                  onChange={(e) => {
                    const v = e.target.value;
                    setPertemuan(v);
                    const parsedStart = Math.max(1, Number(v) || 1);
                    const nextEnd = Math.max(parsedStart, Number(pertemuanAkhir || 0) || parsedStart);
                    if (Number(pertemuanAkhir || 0) < parsedStart) {
                      setPertemuanAkhir(String(parsedStart));
                    }
                    if (selectedPromesChapter && !rppTpManualOverride) {
                      syncTpForChapterAndRange(selectedPromesChapter, parsedStart, nextEnd);
                    }
                  }}
                  className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500"
                  required
                />
              </div>
              <div className="flex flex-col space-y-1">
                <label className="text-sm font-semibold text-gray-700">Sampai Pertemuan Ke:</label>
                <input
                  type="number"
                  min={Math.max(1, Number(pertemuan) || 1)}
                  value={pertemuanAkhir}
                  onChange={(e) => {
                    const v = e.target.value;
                    setPertemuanAkhir(v);
                    const parsedStart = Math.max(1, Number(pertemuan) || 1);
                    const parsedEnd = Math.max(parsedStart, Number(v) || parsedStart);
                    if (selectedPromesChapter && !rppTpManualOverride) {
                      syncTpForChapterAndRange(selectedPromesChapter, parsedStart, parsedEnd);
                    }
                  }}
                  className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500"
                  required
                />
                <span className="text-[11px] text-gray-500">1 RPP Bab bisa dipakai beberapa pertemuan (otomatis muncul di Absensi).</span>
              </div>
              <div className="flex flex-col space-y-1">
                <label className="text-sm font-semibold text-gray-700">Jenis Dokumen:</label>
                <select
                  value={jenis}
                  onChange={(e) => setJenis(e.target.value)}
                  className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500 bg-white"
                >
                  <option value="RPP">RPP (Modul Ajar)</option>
                  <option value="LKPD">LKPD (Lembar Kerja)</option>
                  <option value="Materi">Materi Tambahan (Slide/PDF)</option>
                </select>
              </div>
            </div>

            {promesChaptersForSelection.length > 0 && (
              <div className="bg-blue-50/70 border border-blue-200 rounded-xl p-3.5 flex flex-col sm:flex-row sm:items-center gap-2.5">
                <div className="flex items-center gap-1.5 text-xs font-bold text-blue-900 shrink-0">
                  <BookOpen className="w-4 h-4 text-blue-600" />
                  <span>Ambil Bab dari Prota/Promes Saya:</span>
                </div>
                <select
                  value={selectedPromesChapter?.title || ''}
                  onChange={(e) => {
                    const ch = promesChaptersForSelection.find((c) => c.title === e.target.value);
                    if (ch) {
                      setSelectedPromesChapter(ch);
                      setRppTpManualOverride(false);
                      setJudul(ch.title);
                      let nextStart = Math.max(1, Number(pertemuan) || 1);
                      let nextEnd = nextStart;
                      if (ch.startMeeting && ch.endMeeting && ch.endMeeting >= ch.startMeeting) {
                        nextStart = ch.startMeeting;
                        nextEnd = ch.endMeeting;
                        setPertemuan(String(nextStart));
                        setPertemuanAkhir(String(nextEnd));
                      } else if (ch.meetings && ch.meetings >= 1) {
                        nextEnd = nextStart + ch.meetings - 1;
                        setPertemuanAkhir(String(nextEnd));
                      }
                      if (ch.jpPerMeeting && ch.jpPerMeeting >= 1) {
                        setRppJpCount(Math.min(6, Math.max(1, Math.round(ch.jpPerMeeting))));
                      }
                      syncTpForChapterAndRange(ch, nextStart, nextEnd);
                    } else {
                      setSelectedPromesChapter(null);
                      setRppSelectedTp('');
                      setRppTpManualOverride(false);
                    }
                  }}
                  className="flex-1 border border-blue-200 rounded-lg px-3 py-1.5 text-xs bg-white outline-none focus:border-blue-500"
                >
                  <option value="">-- Pilih Bab Prota/Promes (Opsional) --</option>
                  {(() => {
                    const primarySem = activeSemKey;
                    const otherSem = activeSemKey === 'genap' ? 'ganjil' : 'genap';
                    const primaryList = promesChaptersForSelection.filter((c) => c.semester === primarySem);
                    const otherList = promesChaptersForSelection.filter((c) => c.semester === otherSem);
                    const legacyList = promesChaptersForSelection.filter((c) => !c.semester);
                    const renderOpt = (ch: typeof promesChaptersForSelection[number]) => (
                      <option key={ch.id} value={ch.title}>
                        {ch.title} ({ch.targetJP} JP{ch.cpElement ? ` • ${ch.cpElement}` : ''})
                      </option>
                    );
                    return (
                      <>
                        {primaryList.length > 0 && (
                          <optgroup label={`Semester ${primarySem === 'genap' ? 'Genap' : 'Ganjil'} (Aktif di Mesin Waktu)`}>
                            {primaryList.map(renderOpt)}
                          </optgroup>
                        )}
                        {otherList.length > 0 && (
                          <optgroup label={`Semester ${otherSem === 'genap' ? 'Genap' : 'Ganjil'}`}>
                            {otherList.map(renderOpt)}
                          </optgroup>
                        )}
                        {legacyList.length > 0 && legacyList.map(renderOpt)}
                      </>
                    );
                  })()}
                </select>
              </div>
            )}

            <div className="flex flex-col space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-sm font-semibold text-gray-700">Judul Topik / Dokumen:</label>
                {jenis === 'RPP' ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {structuredRpp && (
                      <button
                        type="button"
                        onClick={() => setShowRppModal(true)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-2.5 py-1 rounded-lg"
                      >
                        <Eye className="w-3.5 h-3.5" /> Buka Pratinjau RPP
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleOpenHybridRpp()}
                      disabled={aiDraftLoading || isRppInnovationBlocked}
                      title={
                        isRppInnovationBlocked
                          ? rppInnovationValidation.error || 'Lengkapi langkah desain inovasi pembelajaran terlebih dahulu.'
                          : 'Gunakan akun Gemini belajar.id Anda (salin prompt standar sekolah lalu tempel hasil JSON — Rp 0 kuota API sekolah)'
                      }
                      className="inline-flex items-center gap-1.5 text-xs font-bold text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-300 px-3 py-1.5 rounded-lg disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      Mode Gemini belajar.id
                    </button>
                    <button
                      type="button"
                      onClick={handleGenerateStructuredRpp}
                      disabled={aiDraftLoading || isRppInnovationBlocked}
                      title={
                        isRppInnovationBlocked
                          ? rppInnovationValidation.error || 'Lengkapi langkah desain inovasi pembelajaran terlebih dahulu.'
                          : undefined
                      }
                      className="inline-flex items-center gap-1.5 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 px-3 py-1.5 rounded-lg disabled:opacity-50 disabled:cursor-not-allowed shadow-2xs"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      {aiDraftLoading ? 'Menyusun RPP PPA 2025...' : 'Buat RPP Pembelajaran Mendalam (AI Skill)'}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={handleGenerateAiDraft}
                    disabled={aiDraftLoading}
                    className="inline-flex items-center gap-1.5 text-xs font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 px-3 py-1 rounded-lg disabled:opacity-50"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    {aiDraftLoading ? 'Menyusun Draft AI...' : `Buat Draft ${jenis} dengan AI`}
                  </button>
                )}
              </div>
              <input
                type="text"
                value={judul}
                onChange={(e) => setJudul(e.target.value)}
                placeholder="Contoh: Modul Ajar Fisika Bab 2: Dinamika Gerak"
                className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500"
                required
              />
            </div>

            {jenis === 'RPP' && (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-indigo-600" />
                    Pengaturan Skill RPP (PPA Revisi 2025 + CP Verbatim BSKAP 046/2025 + MIPA v2.0)
                  </span>
                  {(() => {
                    const pStart = Math.max(1, Number(pertemuan) || 1);
                    const pEnd = Math.max(pStart, Number(pertemuanAkhir || pertemuan) || pStart);
                    const mCount = Math.min(6, pEnd - pStart + 1);
                    const totalJp = mCount * rppJpCount;
                    return mCount >= 2 ? (
                      <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-indigo-100 text-indigo-900 border border-indigo-200">
                        Modul Ajar Multi-Pertemuan: Ke-{pStart} s.d. {pStart + mCount - 1} ({mCount} Pertemuan × {rppJpCount} JP = {totalJp} JP • Berjenjang SOLO)
                      </span>
                    ) : (
                      <span className="text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-slate-200/80 text-slate-700">
                        Mode RPP 1 Pertemuan (Ke-{pStart} • {rppJpCount} JP)
                      </span>
                    );
                  })()}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 text-xs">
                  <div>
                    <label className="block font-semibold text-slate-600 mb-1">Gaya Pedagogi</label>
                    <select
                      value={rppStyle}
                      onChange={(e) => setRppStyle(e.target.value as 'gasing_bbl_dl' | 'ppa_standard')}
                      className="w-full border border-indigo-300 rounded-lg px-2.5 py-1.5 bg-indigo-50/50 font-semibold text-indigo-950"
                    >
                      <option value="gasing_bbl_dl">GASING × BBL × DL (Default)</option>
                      <option value="ppa_standard">RPM Standar PPA 2025</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-600 mb-1">Format RPP</label>
                    <select
                      value={rppFormat}
                      onChange={(e) => setRppFormat(e.target.value as 'rpm_deep_learning' | 'rpp_ringkas')}
                      className="w-full border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white"
                    >
                      <option value="rpm_deep_learning">RPM Deep Learning Lengkap</option>
                      <option value="rpp_ringkas">RPP Ringkas (1–2 Hal)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-600 mb-1">
                      Model Pembelajaran {rppInnovationMode === 'standalone' ? '(Diganti Inovasi)' : ''}
                    </label>
                    <select
                      value={rppModel}
                      disabled={rppInnovationMode === 'standalone'}
                      onChange={(e) => setRppModel(e.target.value as any)}
                      className="w-full border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white disabled:bg-slate-100 disabled:text-slate-400"
                    >
                      <option value="pbl">Problem-Based Learning (PBL)</option>
                      <option value="pjbl">Project-Based Learning (PjBL)</option>
                      <option value="discovery">Discovery / Inquiry Learning</option>
                      <option value="praktikum">Praktikum / Percobaan Ilmiah</option>
                      <option value="kolaboratif">Kolaboratif &amp; Studi Kasus</option>
                      <option value="ctl_stem">Kontekstual (CTL) &amp; STEM</option>
                      <option value="game_based">Berbasis Permainan (Game-Based)</option>
                      <option value="genre_based">Berbasis Genre (Bahasa)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-600 mb-1">JP / Pertemuan</label>
                    <select
                      value={rppJpCount}
                      onChange={(e) => setRppJpCount(Number(e.target.value) || 2)}
                      className="w-full border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white"
                    >
                      {[1, 2, 3, 4, 5, 6].map((jp) => (
                        <option key={jp} value={jp}>{jp} JP / Pertemuan</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-600 mb-1">Sarana Kelas</label>
                    <select
                      value={rppFacility}
                      onChange={(e) => setRppFacility(e.target.value as any)}
                      className="w-full border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white"
                    >
                      <option value="proyektor_digital">Proyektor / Digital</option>
                      <option value="offline_papan">Papan Tulis (Luring)</option>
                      <option value="lab_praktik">Lab / Perangkat Murid</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-600 mb-1">Diferensiasi</label>
                    <select
                      value={rppDiff}
                      onChange={(e) => setRppDiff(e.target.value as any)}
                      className="w-full border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white"
                    >
                      <option value="heterogen_3_level">3 Level Kesiapan Murid</option>
                      <option value="reguler">Adaptif Reguler</option>
                    </select>
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                  {(promesTpOptionsForSelection.length > 0 || (selectedPromesChapter?.tps?.length || 0) > 0) && (() => {
                    const pStart = Math.max(1, Number(pertemuan) || 1);
                    const pEnd = Math.max(pStart, Number(pertemuanAkhir || pertemuan) || pStart);
                    const autoResolved = selectedPromesChapter
                      ? resolveMatchingTpsForMeetingRange(selectedPromesChapter, pStart, pEnd)
                      : null;
                    const chapterTps = selectedPromesChapter?.tps || [];
                    const chapterTpLabels = chapterTps.map((tp) => formatProtaTpLabel(tp));
                    const chapterTpSet = new Set(chapterTpLabels.map((s) => s.toLowerCase()));
                    const otherTps = promesTpOptionsForSelection.filter(
                      (tpText) => !chapterTpSet.has(tpText.trim().toLowerCase())
                    );
                    const isAutoSynced = Boolean(
                      autoResolved &&
                        autoResolved.combinedTp &&
                        rppSelectedTp.trim() === autoResolved.combinedTp.trim()
                    );
                    return (
                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-1 mb-1">
                          <label className="block font-semibold text-slate-600">
                            Tautkan TP dari Prota/Promes
                          </label>
                          {isAutoSynced && autoResolved ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-[10px] font-bold text-emerald-800">
                              ✓ Sinkron Prota ({autoResolved.codesSummary} • Pert. {pStart === pEnd ? pStart : `${pStart}–${pEnd}`})
                            </span>
                          ) : selectedPromesChapter && autoResolved?.combinedTp ? (
                            <button
                              type="button"
                              onClick={() => {
                                setRppTpManualOverride(false);
                                setRppSelectedTp(autoResolved.combinedTp);
                              }}
                              className="text-[10px] font-bold text-indigo-600 hover:underline"
                            >
                              ↺ Sinkronkan otomatis ke {autoResolved.codesSummary}
                            </button>
                          ) : null}
                        </div>
                        <select
                          value={rppSelectedTp}
                          onChange={(e) => {
                            const val = e.target.value;
                            setRppSelectedTp(val);
                            setRppTpManualOverride(
                              !(autoResolved && val.trim() === autoResolved.combinedTp.trim())
                            );
                          }}
                          className={`w-full border rounded-lg px-2.5 py-1.5 bg-white ${
                            rppSelectedTp ? 'border-emerald-400 text-slate-900 font-medium' : 'border-slate-300'
                          }`}
                        >
                          <option value="">-- Biarkan AI menurunkan TP dari CP BSKAP 046/2025 --</option>
                          {autoResolved && autoResolved.formattedTps.length > 1 && (
                            <option value={autoResolved.combinedTp}>
                              ★ Semua TP Sesuai Pertemuan ({autoResolved.codesSummary} • {autoResolved.formattedTps.length} TP Utuh)
                            </option>
                          )}
                          {chapterTps.length > 0 && (
                            <optgroup label={`TP Bab Terpilih (${selectedPromesChapter?.title || 'Prota'})`}>
                              {chapterTps.map((tp) => {
                                const val = formatProtaTpLabel(tp);
                                const rangeLabel =
                                  tp.startMeeting === tp.endMeeting
                                    ? `Pert. ${tp.startMeeting}`
                                    : `Pert. ${tp.startMeeting}–${tp.endMeeting}`;
                                return (
                                  <option key={tp.id} value={val}>
                                    [{rangeLabel}] {val}
                                  </option>
                                );
                              })}
                            </optgroup>
                          )}
                          {otherTps.length > 0 && (
                            <optgroup label={chapterTps.length > 0 ? 'TP Bab Lain di Prota/Promes' : 'Daftar TP Prota/Promes'}>
                              {otherTps.map((tpText, idx) => (
                                <option key={idx} value={tpText}>{tpText}</option>
                              ))}
                            </optgroup>
                          )}
                        </select>
                      </div>
                    );
                  })()}
                  <div className={promesTpOptionsForSelection.length > 0 || (selectedPromesChapter?.tps?.length || 0) > 0 ? '' : 'md:col-span-2'}>
                    <label className="block font-semibold text-slate-600 mb-1">Catatan Khusus Guru (Opsional)</label>
                    <input
                      type="text"
                      value={rppTeacherNotes}
                      onChange={(e) => setRppTeacherNotes(e.target.value)}
                      placeholder="Misal: Kaitkan dengan konteks pertanian lokal, siapkan 2 soal cerita berbasis eksperimen..."
                      className="w-full border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white"
                    />
                  </div>
                </div>

                {/* Panel Inovasi Pembelajaran Guru (Mode Injeksi atau Berdiri Sendiri — Wajib Desain Langkah) */}
                <div className="pt-2.5 border-t border-slate-200/90 space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-indigo-600" />
                      Inovasi Model Pembelajaran Guru (Variasi Injeksi / Model Mandiri)
                    </span>
                    <div className="inline-flex rounded-lg border border-slate-300 bg-white p-0.5">
                      {(
                        [
                          { id: 'none', label: 'Standar PPA' },
                          { id: 'inject', label: 'Injeksi ke Model Utama' },
                          { id: 'standalone', label: 'Model Inovasi Mandiri' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setRppInnovationMode(opt.id)}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                            rppInnovationMode === opt.id
                              ? 'bg-indigo-600 text-white'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {rppInnovationMode !== 'none' && (
                    <div className="bg-white border border-indigo-200 rounded-xl p-3.5 space-y-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-medium text-slate-500">Inspirasi nama cepat:</span>
                        {(rppInnovationMode === 'inject'
                          ? INNOVATION_INJECT_QUICK_NAMES
                          : INNOVATION_STANDALONE_QUICK_NAMES
                        ).map((presetName) => (
                          <button
                            key={presetName}
                            type="button"
                            onClick={() => setRppInnovationName(presetName)}
                            className={`px-2 py-0.5 rounded-md border text-[11px] transition-colors ${
                              rppInnovationName === presetName
                                ? 'bg-indigo-50 border-indigo-400 text-indigo-800 font-semibold'
                                : 'bg-slate-50 border-slate-200 text-slate-600 hover:border-indigo-300'
                            }`}
                          >
                            {presetName}
                          </button>
                        ))}
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">
                            Nama {rppInnovationMode === 'inject' ? 'Teknik / Variasi Injeksi' : 'Model Inovasi Mandiri'} *
                          </label>
                          <input
                            type="text"
                            value={rppInnovationName}
                            onChange={(e) => setRppInnovationName(e.target.value)}
                            placeholder={
                              rppInnovationMode === 'inject'
                                ? 'Mis. Gallery Walk, Jigsaw, Simulasi Pasar...'
                                : 'Mis. Design Thinking, Flipped Classroom, Model 4M Lokal...'
                            }
                            className="w-full border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white focus:border-indigo-500 outline-none"
                          />
                        </div>

                        {rppInnovationMode === 'inject' ? (
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Sisipkan pada Tahap Pembelajaran
                            </label>
                            <select
                              value={rppInnovationTargetStage}
                              onChange={(e) =>
                                setRppInnovationTargetStage(e.target.value as RppInnovationTargetStage)
                              }
                              className="w-full border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white"
                            >
                              {(
                                Object.entries(RPP_INNOVATION_TARGET_STAGE_LABELS) as Array<
                                  [RppInnovationTargetStage, string]
                                >
                              ).map(([code, label]) => (
                                <option key={code} value={code}>
                                  {label}
                                </option>
                              ))}
                            </select>
                          </div>
                        ) : (
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Media / Produk Utama Inovasi (Opsional)
                            </label>
                            <input
                              type="text"
                              value={rppInnovationMedia}
                              onChange={(e) => setRppInnovationMedia(e.target.value)}
                              placeholder="Mis. Video pra-kelas 5 menit, purwarupa karton, kartu misi..."
                              className="w-full border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white"
                            />
                          </div>
                        )}
                      </div>

                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-1 mb-1">
                          <label className="block font-semibold text-slate-800">
                            Langkah / Desain Pembelajaran Inovasi Guru *{' '}
                            <span className="font-normal text-rose-700">(Wajib diisi)</span>
                          </label>
                          <span
                            className={`text-[11px] font-mono ${
                              rppInnovationDesignSteps.trim().replace(/\s+/g, ' ').length >=
                              MIN_INNOVATION_DESIGN_STEPS_LENGTH
                                ? 'text-emerald-700 font-semibold'
                                : 'text-amber-700'
                            }`}
                          >
                            {rppInnovationDesignSteps.trim().replace(/\s+/g, ' ').length} / min.{' '}
                            {MIN_INNOVATION_DESIGN_STEPS_LENGTH} karakter
                          </span>
                        </div>
                        <textarea
                          rows={3}
                          value={rppInnovationDesignSteps}
                          onChange={(e) => setRppInnovationDesignSteps(e.target.value)}
                          placeholder={
                            rppInnovationMode === 'inject'
                              ? 'Tuliskan alur konkret injeksi Anda, misal:\n1. Tiap kelompok menempel hasil penyelidikan di dinding kelas.\n2. 2 anggota berkunjung ke pos lain (5 menit/pos) memberi catatan kritik & pertanyaan.\n3. Kelompok merevisi solusi berdasarkan umpan balik kunjungan.'
                              : 'Tuliskan urutan sintaks / desain pembelajaran model mandiri Anda, misal:\n1. Empathize: siswa mewawancarai masalah nyata di lingkungan sekitar.\n2. Define: merumuskan akar masalah dalam 1 kalimat.\n3. Ideate & Prototype: merancang solusi kreatif.\n4. Test: uji coba & refleksi umpan balik.'
                          }
                          className={`w-full border rounded-lg px-2.5 py-2 bg-white outline-none leading-relaxed ${
                            isRppInnovationBlocked
                              ? 'border-amber-400 focus:border-amber-500'
                              : 'border-emerald-400 focus:border-indigo-500'
                          }`}
                        />
                      </div>

                      {rppInnovationMode === 'inject' && (
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">
                            Media / Alat Bantu Khusus Inovasi (Opsional)
                          </label>
                          <input
                            type="text"
                            value={rppInnovationMedia}
                            onChange={(e) => setRppInnovationMedia(e.target.value)}
                            placeholder="Mis. Kertas plano, sticky notes 2 warna, kartu peran..."
                            className="w-full border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white"
                          />
                        </div>
                      )}

                      {isRppInnovationBlocked ? (
                        <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-300 text-amber-900 text-[11px] flex items-start gap-2">
                          <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                          <span>{rppInnovationValidation.error}</span>
                        </div>
                      ) : (
                        <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 text-[11px] flex items-start gap-2">
                          <CheckCircle className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                          <span>
                            Desain inovasi siap! AI akan menerapkan langkah rancangan Anda secara konkret ke{' '}
                            <strong>RPP</strong> sekaligus menyinkronkan ruang kerjanya ke <strong>LKPD</strong>{' '}
                            tanpa melanggar aturan PPA 2025 &amp; TP Prota.
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {aiDraftError && (
              <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700">
                {aiDraftError}
              </div>
            )}

            {aiDraftText && (
              <div className="bg-indigo-50/50 border border-indigo-200 rounded-xl p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-indigo-950 flex items-center gap-1.5">
                    <Sparkles className="w-4 h-4 text-indigo-600" />
                    Draft {jenis} Hasil AI (Bisa Diedit Sebelum Disimpan)
                  </span>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard?.writeText(aiDraftText);
                        alert('Draft berhasil disalin ke clipboard.');
                      }}
                      className="inline-flex items-center gap-1 text-xs font-semibold bg-white border border-indigo-200 text-indigo-700 px-2.5 py-1 rounded-lg hover:bg-indigo-50"
                    >
                      <Copy className="w-3.5 h-3.5" /> Salin
                    </button>
                    <button
                      type="button"
                      onClick={handleAttachAiDraftAsFile}
                      className="inline-flex items-center gap-1 text-xs font-bold bg-indigo-600 text-white px-3 py-1 rounded-lg hover:bg-indigo-700"
                    >
                      <Upload className="w-3.5 h-3.5" /> Jadikan File Lampiran
                    </button>
                    <button
                      type="button"
                      onClick={() => { setAiDraftText(''); setAiDraftGrounding(null); }}
                      className="text-xs text-gray-500 hover:text-gray-700 px-2 py-1"
                    >
                      Tutup
                    </button>
                  </div>
                </div>
                {aiDraftGrounding && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    <span className="font-semibold">Berbasis Standar Resmi:</span>
                    <span>
                      {aiDraftGrounding.framework === 'K13'
                        ? 'Kurikulum 2013'
                        : aiDraftGrounding.framework === 'MADRASAH_KMA'
                          ? 'Kurikulum Merdeka Madrasah'
                          : 'Kurikulum Merdeka (Permendikbudristek 16/2022)'}
                    </span>
                    {aiDraftGrounding.phase && <span>• Fase {aiDraftGrounding.phase}</span>}
                    {aiDraftGrounding.nationalCpMatched && <span>• CP BSKAP 2024</span>}
                    {aiDraftGrounding.schoolKbApplied && <span>• KOSP/ATP Sekolah</span>}
                    {selectedPromesChapter && <span>• Tautan Promes ({selectedPromesChapter.targetJP} JP)</span>}
                  </div>
                )}
                <textarea
                  value={aiDraftText}
                  onChange={(e) => setAiDraftText(e.target.value)}
                  rows={9}
                  className="w-full border border-indigo-200 rounded-lg p-3 text-xs font-sans bg-white outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
            )}

            <div className="pt-2 space-y-3">
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setUploadMode('file')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border ${
                    uploadMode === 'file' ? 'bg-blue-50 border-blue-300 text-blue-700' : 'bg-white border-gray-200 text-gray-600'
                  }`}
                >
                  <Upload className="w-3.5 h-3.5" /> Unggah File ke Server Sekolah
                </button>
                <button
                  type="button"
                  onClick={() => setUploadMode('link')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border ${
                    uploadMode === 'link' ? 'bg-blue-50 border-blue-300 text-blue-700' : 'bg-white border-gray-200 text-gray-600'
                  }`}
                >
                  <LinkIcon className="w-3.5 h-3.5" /> Tautan Eksternal (Drive / Canva)
                </button>
              </div>

              {uploadMode === 'file' ? (
                <div className="flex flex-col space-y-1.5">
                  {selectedFile && (
                    <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-900">
                      <span className="font-semibold truncate">
                        ✓ File siap diunggah: {selectedFile.name} ({Math.max(1, Math.round(selectedFile.size / 1024))} KB)
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedFile(null);
                          if (fileInputRef.current) fileInputRef.current.value = '';
                        }}
                        className="text-emerald-700 hover:text-rose-700 font-bold shrink-0"
                      >
                        Hapus
                      </button>
                    </div>
                  )}
                  <input
                    type="file"
                    ref={fileInputRef}
                    accept=".pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.jpg,.jpeg,.png,.html"
                    onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
                    className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500 text-sm file:mr-4 file:py-2 file:px-4 file:rounded-full file:border-0 file:text-sm file:font-semibold file:bg-blue-50 file:text-blue-700 hover:file:bg-blue-100"
                    required={!editingId && !selectedFile}
                  />
                  {editingId && !selectedFile && (
                    <span className="text-xs text-gray-500">Biarkan kosong jika tidak ingin mengganti file saat ini.</span>
                  )}
                  <p className="text-xs text-gray-500">Maksimal 20 MB (PDF, Word, PPT, Excel, HTML, atau Gambar). Tersimpan aman di folder sekolah ini.</p>
                </div>
              ) : (
                <div className="flex flex-col space-y-1">
                  <input
                    type="url"
                    value={link}
                    onChange={(e) => setLink(e.target.value)}
                    placeholder="https://drive.google.com/file/d/..."
                    className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500 text-sm"
                    required
                  />
                  <p className="text-xs text-gray-500">Pastikan akses tautan disetel ke "Siapa saja yang memiliki tautan dapat melihat".</p>
                </div>
              )}
            </div>

            <div className="flex justify-end pt-2 space-x-3">
              <button
                type="button"
                onClick={resetForm}
                className="bg-gray-100 text-gray-700 px-6 py-2 rounded-lg font-medium hover:bg-gray-200 transition-colors"
                disabled={isUploading}
              >
                Batal
              </button>
              <button
                type="submit"
                className="bg-blue-600 text-white px-6 py-2 rounded-lg font-medium hover:bg-blue-700 transition-colors flex items-center"
                disabled={isUploading}
              >
                {isUploading ? (
                  <span className="flex items-center">
                    <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                    Menyimpan...
                  </span>
                ) : (
                  editingId && !selectedFile ? 'Simpan Perubahan' : 'Upload & Simpan'
                )}
              </button>
            </div>
          </form>
        </div>
      )}

      {reusingFromDoc && showForm && (
        <div className="p-3.5 rounded-xl bg-indigo-50 border border-indigo-200 text-xs text-indigo-900 flex flex-wrap items-center justify-between gap-2">
          <div>
            <strong>Mode Revisi / Pakai Ulang dari Arsip ({reusingFromDoc.academicYearName}):</strong> Tahun Ajaran otomatis diarahkan ke{' '}
            <strong>TA {activeYearName || 'Aktif'} ({activeSemesterName})</strong>. Anda bisa langsung edit manual di Editor RPP (0 kuota AI) atau klik <em>Susun RPP dengan AI</em> setelah memperbarui Catatan Khusus Guru. Arsip tahun lama tetap aman.
          </div>
          {structuredRpp && (
            <button
              type="button"
              onClick={() => setShowRppModal(true)}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white font-bold hover:bg-indigo-700 shrink-0"
            >
              Buka Editor RPP
            </button>
          )}
        </div>
      )}

      {documents.length > 0 ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {/* Active Year vs Previous Years Archive Tabs */}
            <div className="inline-flex flex-wrap bg-gray-100 p-1 rounded-xl text-xs font-semibold">
              <button
                type="button"
                onClick={() => {
                  setArchiveScope('active');
                  setArchiveYearFilter('');
                }}
                className={`px-3 py-1.5 rounded-lg transition-colors ${
                  archiveScope === 'active'
                    ? 'bg-white text-blue-700 shadow-2xs'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                TA Aktif {activeYearName ? `(${activeYearName})` : ''} · {activeDocsCount}
              </button>
              <button
                type="button"
                onClick={() => setArchiveScope('archive')}
                className={`px-3 py-1.5 rounded-lg transition-colors ${
                  archiveScope === 'archive'
                    ? 'bg-white text-indigo-700 shadow-2xs'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                Arsip Tahun Lalu · {archivedDocsCount}
              </button>
              <button
                type="button"
                onClick={() => {
                  setArchiveScope('all');
                  setArchiveYearFilter('');
                }}
                className={`px-3 py-1.5 rounded-lg transition-colors ${
                  archiveScope === 'all'
                    ? 'bg-white text-gray-900 shadow-2xs'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                Semua · {documents.length}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {archiveScope === 'archive' && archivedYearOptions.length > 0 && (
                <select
                  value={archiveYearFilter}
                  onChange={(e) => setArchiveYearFilter(e.target.value)}
                  className="border border-indigo-200 rounded-lg px-3 py-2 outline-none focus:border-indigo-500 text-xs font-semibold bg-white text-indigo-900"
                >
                  <option value="">Semua Tahun Arsip</option>
                  {archivedYearOptions.map((opt) => (
                    <option key={opt.yearId} value={opt.yearId}>
                      Arsip TA {opt.yearName} ({opt.count})
                    </option>
                  ))}
                </select>
              )}
              <select
                value={filterClass}
                onChange={(e) => setFilterClass(e.target.value)}
                className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500 text-sm bg-white"
              >
                <option value="">Semua Kelas</option>
                {Array.from(new Set([...uniqueClasses, ...documents.map((d) => d.className).filter(Boolean) as string[]])).map((cls) => (
                  <option key={cls} value={cls}>Filter: Kelas {cls}</option>
                ))}
              </select>
            </div>
          </div>

          {filteredDocs.length === 0 ? (
            <div className="bg-gray-50 border border-gray-200 border-dashed rounded-xl p-8 text-center">
              <FileText className="w-10 h-10 text-gray-300 mx-auto mb-2" />
              <h4 className="text-gray-800 font-semibold text-sm">
                {archiveScope === 'archive'
                  ? 'Belum ada arsip RPP/LKPD dari tahun ajaran sebelumnya.'
                  : `Belum ada dokumen pada TA ${activeYearName || 'Aktif'}${filterClass ? ` untuk Kelas ${filterClass}` : ''}.`}
              </h4>
              {archiveScope === 'active' && archivedDocsCount > 0 && (
                <p className="text-xs text-indigo-700 mt-1">
                  Anda memiliki {archivedDocsCount} dokumen di tab <strong>Arsip Tahun Lalu</strong> yang bisa dipakai ulang &amp; direvisi dalam 1 klik.
                </p>
              )}
            </div>
          ) : (
            <div className="bg-white border border-gray-200 rounded-xl overflow-hidden shadow-sm overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-gray-50 border-b border-gray-200">
                  <tr>
                    <th className="px-6 py-3 font-semibold text-gray-600">Kelas / Mapel</th>
                    <th className="px-6 py-3 font-semibold text-gray-600">Pertemuan</th>
                    <th className="px-6 py-3 font-semibold text-gray-600">Jenis, Judul &amp; Arsip TA</th>
                    <th className="px-6 py-3 font-semibold text-gray-600">File</th>
                    <th className="px-6 py-3 font-semibold text-gray-600 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {filteredDocs.map((docItem) => {
                    const isArchived = isDocArchivedFromOtherYear(docItem, activeYearId || null);
                    const hasAiBlueprint = Boolean(docItem.structuredRpp || docItem.aiSetup);
                    const hasSyncedLkpd = Boolean(docItem.structuredLkpd);
                    return (
                      <tr key={docItem.id} className="hover:bg-gray-50">
                        <td className="px-6 py-4">
                          <div className="font-bold text-gray-900">{docItem.className || '-'}</div>
                          <div className="text-xs text-gray-500">{docItem.subject || '-'}</div>
                        </td>
                        <td className="px-6 py-4 font-medium text-gray-900 whitespace-nowrap">
                          {docItem.pertemuanAkhir && Number(docItem.pertemuanAkhir) > Number(docItem.pertemuan)
                            ? `Ke-${docItem.pertemuan} s/d ${docItem.pertemuanAkhir}`
                            : `Ke-${docItem.pertemuan}`}
                        </td>
                        <td className="px-6 py-4">
                          <div className="flex flex-wrap items-center gap-1.5 mb-0.5">
                            <span className="font-semibold text-gray-900">{docItem.jenis}</span>
                            {docItem.academicYearName ? (
                              <span
                                className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                                  isArchived
                                    ? 'bg-slate-100 text-slate-700 border-slate-200'
                                    : 'bg-blue-50 text-blue-700 border-blue-200'
                                }`}
                              >
                                TA {docItem.academicYearName}
                                {docItem.semesterName ? ` • ${docItem.semesterName}` : ''}
                              </span>
                            ) : (
                              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600 border border-gray-200">
                                Arsip Umum
                              </span>
                            )}
                            {hasAiBlueprint && (
                              <span className="inline-flex items-center gap-0.5 text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                                <Sparkles className="w-2.5 h-2.5" /> RPP AI
                              </span>
                            )}
                            {hasSyncedLkpd && (
                              <span className="inline-flex items-center gap-0.5 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                                <Sparkles className="w-2.5 h-2.5" /> LKPD Sinkron
                              </span>
                            )}
                            {docItem.clonedFromAcademicYearName && (
                              <span className="text-[10px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                                Dari TA {docItem.clonedFromAcademicYearName}
                              </span>
                            )}
                          </div>
                          <div className="text-gray-600">{docItem.judul}</div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <a
                            href={docItem.link}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-blue-600 hover:text-blue-800 inline-flex items-center underline"
                          >
                            <Eye className="w-4 h-4 mr-1" />
                            Buka
                          </a>
                        </td>
                        <td className="px-6 py-4 text-right whitespace-nowrap">
                          <div className="flex items-center justify-end gap-2">
                            {hasSyncedLkpd && (
                              <button
                                type="button"
                                onClick={() => void handleOpenSavedStructuredLkpd(docItem)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200 text-xs font-bold"
                                title="Buka LKPD Versi Siswa & Pegangan Guru (Kunci + Rubrik 4 Level)"
                              >
                                <Eye className="w-3.5 h-3.5" />
                                Siswa &amp; Kunci
                              </button>
                            )}
                            {docItem.structuredRpp && (
                              <button
                                type="button"
                                onClick={() =>
                                  void handleGenerateSyncedLkpd(
                                    docItem.structuredRpp as StructuredRppDocumentClient,
                                    docItem.id,
                                  )
                                }
                                disabled={isPeriodLocked || generatingSyncedLkpd}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-teal-50 text-teal-800 hover:bg-teal-100 border border-teal-200 text-xs font-bold disabled:opacity-40"
                                title="Susun LKPD Tersinkron 1-to-1 (STAGE_1..STAGE_5) langsung dari RPP ini"
                              >
                                <Sparkles className="w-3.5 h-3.5" />
                                {generatingSyncedLkpd ? 'Menyusun...' : 'Buat LKPD'}
                              </button>
                            )}
                            {hasAiBlueprint ? (
                              <button
                                type="button"
                                onClick={() => void handleReuseAiRppForActiveYear(docItem)}
                                disabled={isPeriodLocked}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-700 hover:bg-indigo-100 border border-indigo-200 text-xs font-bold disabled:opacity-40"
                                title="Buka ulang setup AI & struktur RPP ini untuk direvisi ke Tahun Ajaran Aktif (arsip lama tetap utuh)"
                              >
                                <Sparkles className="w-3.5 h-3.5" />
                                {isArchived ? 'Revisi ke TA Aktif' : 'Pakai Ulang AI'}
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void handleCloneUploadDocToActiveYear(docItem)}
                                disabled={isPeriodLocked || cloningDocId === docItem.id}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200 text-xs font-bold disabled:opacity-40"
                                title="Salin dokumen ini ke Tahun Ajaran Aktif tanpa menggandakan file di server"
                              >
                                <Copy className="w-3.5 h-3.5" />
                                {cloningDocId === docItem.id
                                  ? 'Menyalin...'
                                  : isArchived
                                    ? 'Salin ke TA Aktif'
                                    : 'Duplikat'}
                              </button>
                            )}
                            {!isArchived && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleEdit(docItem)}
                                  disabled={isPeriodLocked}
                                  className="text-gray-400 hover:text-blue-600 disabled:opacity-40"
                                  title="Edit dokumen"
                                >
                                  <Edit2 className="w-4 h-4" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDelete(docItem.id)}
                                  disabled={isPeriodLocked}
                                  className="text-gray-400 hover:text-red-600 disabled:opacity-40"
                                  title="Hapus dokumen"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        <div className="bg-gray-50 border border-gray-200 border-dashed rounded-xl p-8 text-center">
          <FileText className="w-12 h-12 text-gray-300 mx-auto mb-3" />
          <h4 className="text-gray-900 font-medium mb-1">
            Belum ada dokumen {filterClass ? `untuk Kelas ${filterClass}` : ''}
          </h4>
          <p className="text-gray-500 text-sm">Upload RPP, LKPD, atau materi tambahan untuk diarsipkan.</p>
        </div>
      )}

      {showRppModal && structuredRpp && (
        <StructuredRppDocumentModal
          rpp={structuredRpp}
          letterhead={
            schoolLetterhead || {
              schoolName: activeTenant?.name || structuredRpp.identitas.satuanPendidikan,
              principalName: structuredRpp.identitas.kepalaSekolah,
            }
          }
          modelUsed={structuredRppModel}
          savingArchive={savingRppArchive}
          generatingSyncedLkpd={generatingSyncedLkpd}
          onGenerateSyncedLkpd={(rppDoc) => void handleGenerateSyncedLkpd(rppDoc, editingId || undefined)}
          onOpenHybridLkpd={(rppDoc) => void handleOpenHybridLkpd(rppDoc, editingId || undefined)}
          onChange={setStructuredRpp}
          onAttachOfficialHtml={handleAttachStructuredRppHtml}
          onClose={() => setShowRppModal(false)}
        />
      )}

      {hybridMode && (
        <HybridGeminiBelajarIdModal
          mode={hybridMode}
          titleContext={
            hybridMode === 'rpp'
              ? `${selectedSubject || 'Mapel'} • Kelas ${selectedClass || '-'} • ${judul.trim()}`
              : `${hybridTargetRpp?.identitas?.mataPelajaran || selectedSubject || 'Mapel'} • ${hybridTargetRpp?.judulRpp || judul.trim()}`
          }
          promptText={hybridPromptText}
          loadingPrompt={hybridPromptLoading}
          importing={hybridImporting}
          errorMessage={hybridError}
          onImportJson={handleImportHybridJson}
          onClose={() => setHybridMode(null)}
        />
      )}

      {showLkpdModal && structuredLkpd && (
        <StructuredLkpdDocumentModal
          lkpd={structuredLkpd}
          letterhead={
            schoolLetterhead || {
              schoolName: activeTenant?.name || structuredLkpd.identitas.satuanPendidikan,
              principalName: structuredLkpd.identitas.kepalaSekolah,
            }
          }
          modelUsed={structuredLkpdModel}
          savingArchive={savingLkpdArchive}
          onChange={setStructuredLkpd}
          onSaveToArchive={(htmlStr, lkpdDoc) => void handleSaveSyncedLkpdToArchive(htmlStr, lkpdDoc)}
          onClose={() => setShowLkpdModal(false)}
        />
      )}
    </div>
  );
}

function NilaiPanel({ profile, frozen }: any) {
  const { activeTenant } = useTenant();
  const { isVirtualMode, vSchedules } = useVirtualMode();
  const [jenis, setJenis] = useState('Formatif');
  const [ke, setKe] = useState('1');

  const [grades, setGrades] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingAssignments, setLoadingAssignments] = useState(true);
  const [teacherAssignments, setTeacherAssignments] = useState<{ className: string; subject: string }[]>([]);
  const [classes, setClasses] = useState<string[]>([]);
  const [selectedClass, setSelectedClass] = useState('');
  const [selectedSubject, setSelectedSubject] = useState('');
  const [examAlerts, setExamAlerts] = useState<any[]>([]);
  const [existingAssessmentId, setExistingAssessmentId] = useState<string | null>(null);
  const [isFinalizing, setIsFinalizing] = useState(false);
  const [kkm, setKkm] = useState<number>(75);
  const [importFeedback, setImportFeedback] = useState<string>('');
  const csvInputRef = useRef<HTMLInputElement>(null);

  // Prota TP link & Subject Raport Competency Description preview/override
  const [protaDoc, setProtaDoc] = useState<any | null>(null);
  const [selectedTpId, setSelectedTpId] = useState<string>('');
  const [customTpText, setCustomTpText] = useState<string>('');
  const [showRaportDesc, setShowRaportDesc] = useState(false);
  const [allClassSubjectAssessments, setAllClassSubjectAssessments] = useState<any[]>([]);
  const [allClassSubjectGrades, setAllClassSubjectGrades] = useState<any[]>([]);
  const [descOverrides, setDescOverrides] = useState<Record<string, string>>({});
  const [savingDesc, setSavingDesc] = useState(false);
  const [descSavedMsg, setDescSavedMsg] = useState('');

  const protaTpOptions = useMemo(() => extractProtaTpOptions(protaDoc), [protaDoc]);

  useEffect(() => {
    if (!profile?.uid) {
      setLoadingAssignments(false);
      return;
    }
    const fetchTeacherClasses = async () => {
      setLoadingAssignments(true);
      try {
        let scheds: any[] = [];
        if (isVirtualMode) {
          scheds = vSchedules.filter((s) => s.teacherId === profile.uid);
        } else {
          const res = await getTeacherSchedulesResult(profile.uid);
          if (res.isSuccess) scheds = res.getValue();
        }

        // Strict RBAC Scoping: ONLY (className, subject) assigned by Waka Kurikulum
        // via `schedules` OR `curriculum_data.teachingLoads` for this teacher UID.
        const pairMap = new Map<string, { className: string; subject: string }>();
        scheds.forEach((s: any) => {
          if (s?.className && s?.subject) {
            pairMap.set(`${s.className}::${s.subject}`, { className: String(s.className), subject: String(s.subject) });
          }
        });

        const currRes = await getCurriculumMasterResult();
        if (currRes.isSuccess && Array.isArray(currRes.getValue()?.teachingLoads)) {
          const myLoads = currRes.getValue().teachingLoads.filter((l: any) => l.teacherId === profile.uid);
          myLoads.forEach((l: any) => {
            if (l?.className && l?.subject) {
              pairMap.set(`${l.className}::${l.subject}`, { className: String(l.className), subject: String(l.subject) });
            }
          });
        }

        const pairs = Array.from(pairMap.values()).sort(
          (a, b) => a.className.localeCompare(b.className) || a.subject.localeCompare(b.subject)
        );
        setTeacherAssignments(pairs);

        const uniqueClasses = Array.from(new Set(pairs.map((p) => p.className)));
        setClasses(uniqueClasses);
        if (uniqueClasses.length > 0) {
          setSelectedClass(uniqueClasses[0]);
          const subs = pairs.filter((p) => p.className === uniqueClasses[0]).map((p) => p.subject);
          setSelectedSubject(subs[0] || '');
        } else {
          setSelectedClass('');
          setSelectedSubject('');
        }
      } catch (e) {
        console.error(e);
      } finally {
        setLoadingAssignments(false);
      }
    };
    fetchTeacherClasses();
  }, [profile?.uid, isVirtualMode]);

  const subjectOptions = useMemo(() => {
    return Array.from(
      new Set(teacherAssignments.filter((p) => p.className === selectedClass).map((p) => p.subject))
    ) as string[];
  }, [teacherAssignments, selectedClass]);

  useEffect(() => {
    if (subjectOptions.length > 0 && !subjectOptions.includes(selectedSubject)) {
      setSelectedSubject(subjectOptions[0]);
    } else if (subjectOptions.length === 0) {
      setSelectedSubject('');
    }
  }, [subjectOptions, selectedSubject]);

  const effectiveSubject = selectedSubject;

  // Load students AND any already-saved grades for (selectedClass, effectiveSubject, jenis, ke)
  useEffect(() => {
    if (!selectedClass) return;
    const fetchStudentsAndSavedGrades = async () => {
      setLoading(true);
      try {
        const res = await getStudentsByClassResult(selectedClass);
        const studentsList = res.isSuccess ? res.getValue() : [];

        let savedScoreMap = new Map<string, number>();
        let matchedAssId: string | null = null;
        let matchedAssObj: any = null;

        if (effectiveSubject) {
          const [assessmentsRes, protaSnap, overrideSnap] = await Promise.all([
            getAssessments(),
            getDocs(query(collection(db, 'prota_promes'), where('className', '==', selectedClass))).catch(() => null),
            getDocs(query(collection(db, 'raport_subject_overrides'), where('className', '==', selectedClass))).catch(() => null),
          ]);

          const allMatchingProtas = protaSnap
            ? protaSnap.docs
                .map((d) => ({ id: d.id, ...(d.data() as any) }))
                .filter(
                  (p) =>
                    String(p.subject || '').trim().toLowerCase() === effectiveSubject.trim().toLowerCase() &&
                    (!p.tenantId || !activeTenant?.id || p.tenantId === activeTenant.id)
                )
            : [];
          const myMatchingProtas = allMatchingProtas.filter((p) => p.teacherId === profile?.uid);
          const resolvedProtas = myMatchingProtas.length > 0 ? myMatchingProtas : allMatchingProtas;
          setProtaDoc(resolvedProtas.length > 0 ? resolvedProtas : null);

          const ovMap: Record<string, string> = {};
          if (overrideSnap) {
            overrideSnap.docs.forEach((d) => {
              const ov = d.data() as any;
              if (
                String(ov.subject || '').trim().toLowerCase() === effectiveSubject.trim().toLowerCase() &&
                (!ov.tenantId || !activeTenant?.id || ov.tenantId === activeTenant.id) &&
                ov.studentId &&
                typeof ov.description === 'string'
              ) {
                ovMap[ov.studentId] = ov.description;
              }
            });
          }
          setDescOverrides(ovMap);

          const allAss = assessmentsRes.isSuccess ? assessmentsRes.getValue() : [];
          const subjAss = allAss.filter(
            (a: any) =>
              a.className === selectedClass &&
              a.subject === effectiveSubject &&
              (!a.tenantId || !activeTenant?.id || a.tenantId === activeTenant.id)
          );
          setAllClassSubjectAssessments(subjAss);

          // Load all grades for this (className, subject) to power real-time TP Raport preview
          const allGrSnap = await getDocs(
            query(collection(db, 'academic_grades'), where('className', '==', selectedClass))
          ).catch(() => null);
          const subjAssIds = new Set(subjAss.map((a: any) => a.id));
          const subjGrades = allGrSnap
            ? allGrSnap.docs
                .map((d) => ({ id: d.id, ...(d.data() as any) }))
                .filter(
                  (g) =>
                    (subjAssIds.has(g.assessmentId) ||
                      String(g.subject || '').trim().toLowerCase() === effectiveSubject.trim().toLowerCase()) &&
                    (!g.tenantId || !activeTenant?.id || g.tenantId === activeTenant.id)
                )
            : [];
          setAllClassSubjectGrades(subjGrades);

          const expectedTitle = `Nilai ${jenis} ${ke}`;
          const matchedAss = subjAss.find((a: any) => a.title === expectedTitle);

          if (matchedAss?.id) {
            matchedAssId = matchedAss.id;
            matchedAssObj = matchedAss;
            subjGrades
              .filter((g) => g.assessmentId === matchedAss.id)
              .forEach((g) => {
                if (g.studentId && typeof g.score === 'number') {
                  savedScoreMap.set(g.studentId, g.score);
                }
              });
          }
        } else {
          setProtaDoc(null);
          setAllClassSubjectAssessments([]);
          setAllClassSubjectGrades([]);
          setDescOverrides({});
        }

        setSelectedTpId(matchedAssObj?.tpId || '');
        setCustomTpText(matchedAssObj?.tpId ? '' : matchedAssObj?.tpText || '');
        setExistingAssessmentId(matchedAssId);
        setGrades(
          studentsList.map((u: any) => {
            const uid = u.uid || u.id;
            return {
              ...u,
              uid,
              score: savedScoreMap.has(uid) ? savedScoreMap.get(uid)! : null,
              isEditing: false,
            };
          })
        );
      } catch (error) {
        console.error('Error fetching students/grades:', error);
      } finally {
        setLoading(false);
      }
    };
    fetchStudentsAndSavedGrades();
  }, [selectedClass, effectiveSubject, jenis, ke, activeTenant?.id]);

  // Real exam deadline alerts (no hardcoded daysLeft)
  useEffect(() => {
    if (!profile?.uid) return;
    const checkExams = async () => {
      try {
        const examsRes = await getExamSchedules();
        const assessmentsRes = await getAssessments();
        const assessments = assessmentsRes.isSuccess ? assessmentsRes.getValue() : [];

        const teacherSubjects = Array.from(new Set(teacherAssignments.map((s) => s.subject)));
        const relevantExams = examsRes.filter((ex: any) => ex.status === 'published' && teacherSubjects.includes(ex.subject));

        const alerts: any[] = [];
        const nowMs = Date.now();
        for (const ex of relevantExams) {
          const examMs = Date.parse(ex.date);
          if (Number.isNaN(examMs) || examMs > nowMs) continue;

          const uniqueSubjClasses = Array.from(new Set(teacherAssignments.filter((s) => s.subject === ex.subject).map((s) => s.className)));
          for (const cls of uniqueSubjClasses) {
            const existingAss = assessments.find(
              (a: any) => a.subject === ex.subject && a.className === cls && a.date === ex.date && a.type === 'Ujian'
            );
            if (!existingAss) {
              const deadlineMs = examMs + 7 * 24 * 60 * 60 * 1000;
              const daysLeft = Math.max(0, Math.ceil((deadlineMs - nowMs) / (24 * 60 * 60 * 1000)));
              alerts.push({ id: ex.id, subject: ex.subject, className: cls, date: ex.date, daysLeft });
            }
          }
        }
        setExamAlerts(alerts);
      } catch (e) {
        console.error('Error checking exams:', e);
      }
    };
    checkExams();
  }, [profile?.uid, teacherAssignments]);

  const handleFinalizeGrades = async () => {
    if (frozen) {
      alert('Periode akademik sedang dikunci (Frozen). Nilai tidak dapat diubah.');
      return;
    }
    const isAssigned = teacherAssignments.some((p) => p.className === selectedClass && p.subject === effectiveSubject);
    if (!selectedClass || !effectiveSubject || !jenis || !isAssigned) {
      alert('Akses ditolak: Anda hanya dapat menginput nilai untuk kelas dan mata pelajaran yang ditugaskan Waka Kurikulum.');
      return;
    }
    if (!confirm(`Simpan & finalisasi Nilai ${jenis} Sesi ${ke} untuk Mapel ${effectiveSubject} (Kelas ${selectedClass})?`)) {
      return;
    }

    setIsFinalizing(true);
    try {
      const todayIso = new Date().toISOString().split('T')[0];
      const chosenTp = selectedTpId ? protaTpOptions.find((o) => o.id === selectedTpId) : null;
      const effectiveTpText = chosenTp ? chosenTp.tp : customTpText.trim();
      const assessmentData: any = {
        ...(existingAssessmentId ? { id: existingAssessmentId } : {}),
        tenantId: activeTenant?.id,
        className: selectedClass,
        subject: effectiveSubject,
        teacherId: profile.uid,
        teacherName: profile.name || profile.email,
        title: `Nilai ${jenis} ${ke}`,
        type: jenis.includes('Sumatif') ? 'Ujian' : 'Harian',
        date: todayIso,
        tpId: chosenTp?.id || (effectiveTpText ? `custom_${jenis}_${ke}` : null),
        tpBab: chosenTp?.bab || null,
        tpText: effectiveTpText || null,
        jpWeight: chosenTp?.jp || 1,
      };

      const savedAssRes = await saveAssessment(assessmentData);
      if (savedAssRes.isFailure) throw new Error(savedAssRes.getError());

      const savedAss = savedAssRes.getValue();
      const assId = savedAss.id || existingAssessmentId;
      const savedGradeDocs: any[] = [];
      for (const g of grades) {
        if (g.score !== null) {
          const gradePayload: any = {
            id: `${assId}_${g.uid}`,
            tenantId: activeTenant?.id,
            className: selectedClass,
            subject: effectiveSubject,
            studentId: g.uid,
            studentName: g.name,
            assessmentId: assId!,
            score: Number(g.score),
            date: todayIso,
          };
          await saveGrade(gradePayload);
          savedGradeDocs.push(gradePayload);
        }
      }

      setExistingAssessmentId(assId || null);
      setAllClassSubjectAssessments((prev) => {
        const next = prev.filter((a) => a.id !== assId);
        return [...next, { ...assessmentData, id: assId }];
      });
      setAllClassSubjectGrades((prev) => {
        const next = prev.filter((g) => g.assessmentId !== assId);
        return [...next, ...savedGradeDocs];
      });
      setExamAlerts((prev) => prev.filter((a) => !(a.subject === effectiveSubject && a.className === selectedClass)));
      alert(`Nilai ${effectiveSubject} Kelas ${selectedClass} berhasil disimpan & difinalisasi!`);
    } catch (e: any) {
      console.error(e);
      alert(e?.message || 'Terjadi kesalahan saat memfinalisasi nilai.');
    } finally {
      setIsFinalizing(false);
    }
  };

  const handleScoreChangeDirect = (uid: string, rawValue: string) => {
    if (frozen) return;
    if (rawValue === '') {
      setGrades((prev) => prev.map((g) => (g.uid === uid ? { ...g, score: null } : g)));
      return;
    }
    const num = Number(rawValue);
    if (Number.isNaN(num)) return;
    const clamped = Math.max(0, Math.min(100, num));
    setGrades((prev) => prev.map((g) => (g.uid === uid ? { ...g, score: clamped } : g)));
  };

  const handleImportCsv = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportFeedback('');
    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: (results: any) => {
        const rows = Array.isArray(results.data) ? results.data : [];
        let matched = 0;
        setGrades((prev) =>
          prev.map((student) => {
            const found = rows.find((r: any) => {
              const rUid = String(r.UID || r.uid || '').trim();
              const rNisn = String(r.NISN || r.nisn || '').trim();
              const rName = String(r['Nama Siswa'] || r.Nama || r.nama || '').trim().toLowerCase();
              if (rUid && rUid === student.uid) return true;
              if (rNisn && rNisn !== '-' && student.nisn && rNisn === String(student.nisn).trim()) return true;
              if (rName && rName === String(student.name || '').trim().toLowerCase()) return true;
              return false;
            });
            if (!found) return student;
            const rawVal = found.Nilai ?? found.nilai ?? found.Score ?? found.score;
            if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') return student;
            const num = Number(rawVal);
            if (Number.isNaN(num) || num < 0 || num > 100) return student;
            matched++;
            return { ...student, score: num };
          })
        );
        setImportFeedback(`Impor CSV selesai: ${matched} nilai siswa berhasil diisi otomatis. Klik "Finalisasi & Simpan Nilai" untuk menyimpan ke database.`);
        if (csvInputRef.current) csvInputRef.current.value = '';
      },
      error: () => {
        alert('Gagal membaca file CSV. Pastikan menggunakan format CSV standar.');
      },
    });
  };

  const gradeStats = useMemo(() => {
    const scored = grades.filter((g) => typeof g.score === 'number');
    if (scored.length === 0) return null;
    const values = scored.map((g) => Number(g.score));
    const avg = Math.round(values.reduce((s, v) => s + v, 0) / values.length);
    const max = Math.max(...values);
    const min = Math.min(...values);
    const passed = values.filter((v) => v >= kkm).length;
    const remedial = values.length - passed;
    return { avg, max, min, passed, remedial, count: values.length };
  }, [grades, kkm]);

  const raportDescRows = useMemo(() => {
    if (!effectiveSubject) return [];
    return grades.map((st) => {
      const computed = computeStudentSubjectRaport({
        studentId: st.uid,
        subject: effectiveSubject,
        assessments: allClassSubjectAssessments,
        grades: allClassSubjectGrades,
        protaDoc,
        kktp: kkm,
        teacherDescriptionOverride: descOverrides[st.uid],
      });
      return {
        uid: st.uid,
        name: st.name,
        nisn: st.nisn,
        computed,
      };
    });
  }, [grades, effectiveSubject, allClassSubjectAssessments, allClassSubjectGrades, protaDoc, kkm, descOverrides]);

  const handleSaveRaportDescriptions = async () => {
    if (frozen || !selectedClass || !effectiveSubject) return;
    setSavingDesc(true);
    setDescSavedMsg('');
    try {
      const tenantKey = activeTenant?.id || 'default';
      const safeSubj = effectiveSubject.replace(/[^a-zA-Z0-9]+/g, '_');
      for (const row of raportDescRows) {
        const text = (descOverrides[row.uid] ?? row.computed?.description ?? '').trim();
        if (!text) continue;
        const docId = `${tenantKey}_${selectedClass}_${safeSubj}_${row.uid}`;
        await setDoc(
          doc(db, 'raport_subject_overrides', docId),
          {
            id: docId,
            tenantId: activeTenant?.id || null,
            className: selectedClass,
            subject: effectiveSubject,
            studentId: row.uid,
            studentName: row.name,
            teacherId: profile.uid,
            description: text,
            updatedAt: Date.now(),
          },
          { merge: true }
        );
      }
      setDescSavedMsg('Deskripsi capaian kompetensi berhasil disimpan ke E-Raport Wali Kelas.');
    } catch (e) {
      console.error('Error saving raport descriptions:', e);
      alert('Gagal menyimpan deskripsi capaian kompetensi.');
    } finally {
      setSavingDesc(false);
    }
  };

  const handleDownloadTemplate = () => {
    if (grades.length === 0) return;
    exportToCSV(
      grades.map((g, idx) => ({
        No: idx + 1,
        NISN: g.nisn || '-',
        'Nama Siswa': g.name,
        Kelas: selectedClass,
        'Mata Pelajaran': effectiveSubject || '-',
        'Jenis Penilaian': jenis,
        Sesi: ke,
        Nilai: g.score ?? '',
      })),
      `Template_Nilai_${selectedClass}_${effectiveSubject || 'Mapel'}_${jenis}_Sesi${ke}.csv`
    );
  };

  if (loadingAssignments) {
    return (
      <div className="flex justify-center items-center p-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" />
      </div>
    );
  }

  if (classes.length === 0) {
    return (
      <div className="bg-amber-50 border border-amber-200 rounded-xl p-8 text-center space-y-2">
        <Award className="w-12 h-12 text-amber-500 mx-auto" />
        <h3 className="text-lg font-bold text-amber-950">Belum Ada Penugasan Kelas &amp; Mapel dari Waka Kurikulum</h3>
        <p className="text-amber-800 text-sm max-w-xl mx-auto">
          Sesuai aturan RBAC, panel Input Nilai hanya menampilkan kelas dan mata pelajaran yang secara resmi ditugaskan kepada akun Anda pada menu <strong>Beban Mengajar</strong> atau <strong>Jadwal KBM</strong> oleh Waka Kurikulum.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {examAlerts.length > 0 && (
        <div className="space-y-3">
          {examAlerts.map((alertItem, idx) => (
            <div key={idx} className="flex items-start gap-3 p-4 bg-red-50 text-red-700 border border-red-200 rounded-xl shadow-sm">
              <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
              <div className="flex-1 text-sm">
                <p className="font-bold">Peringatan Input Nilai Ujian</p>
                <p>
                  Nilai ujian <strong>{alertItem.subject}</strong> untuk <strong>Kelas {alertItem.className}</strong> belum difinalisasi (pelaksanaan: {alertItem.date}).
                </p>
              </div>
              <div className="text-xs font-bold bg-red-100 px-3 py-1.5 rounded-lg border border-red-200 whitespace-nowrap">
                {alertItem.daysLeft > 0 ? `Tenggat: ${alertItem.daysLeft} Hari Lagi` : 'Melewati Tenggat'}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-4">
        <div className="flex items-center gap-2">
          <h3 className="text-lg font-bold text-gray-900">Input Nilai Siswa</h3>
          {existingAssessmentId && (
            <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
              Sudah Tersimpan
            </span>
          )}
        </div>
        <div className="flex flex-wrap gap-2.5">
          <select
            value={selectedClass}
            onChange={(e) => setSelectedClass(e.target.value)}
            className="border border-gray-300 rounded-lg text-sm px-3 py-2 bg-white outline-none focus:border-blue-500 font-medium text-gray-700"
          >
            {classes.length === 0 ? <option value="">Belum ada kelas</option> : classes.map((cls) => <option key={cls} value={cls}>Kelas {cls}</option>)}
          </select>

          <select
            value={selectedSubject}
            onChange={(e) => setSelectedSubject(e.target.value)}
            className="border border-gray-300 rounded-lg text-sm px-3 py-2 bg-white outline-none focus:border-blue-500 font-medium text-gray-700"
          >
            {subjectOptions.map((sub) => <option key={sub} value={sub}>{sub}</option>)}
          </select>

          <select
            value={jenis}
            onChange={(e) => setJenis(e.target.value)}
            className="border border-gray-300 rounded-lg text-sm px-3 py-2 bg-white outline-none focus:border-blue-500 font-medium text-gray-700"
          >
            <option value="Formatif">Formatif (Tugas / Observasi)</option>
            <option value="Sumatif Lingkup Materi">Sumatif Lingkup (Ulangan Harian)</option>
            <option value="Sumatif Tengah Semester">Sumatif Tengah Semester (STS)</option>
            <option value="Sumatif Akhir Semester">Sumatif Akhir Semester (SAS)</option>
            <option value="Proyek P5">Proyek P5</option>
          </select>

          <div className="flex items-center space-x-2 bg-white border border-gray-300 rounded-lg px-3 py-1.5 focus-within:border-blue-500">
            <span className="text-sm font-medium text-gray-600">Sesi ke:</span>
            <input
              type="number"
              min="1"
              value={ke}
              onChange={(e) => setKe(e.target.value)}
              className="text-sm w-12 outline-none font-semibold text-gray-900"
            />
          </div>

          <button
            onClick={() =>
              exportToCSV(
                grades.map((g) => ({
                  UID: g.uid,
                  'Nama Siswa': g.name,
                  NISN: g.nisn || '-',
                  'Mata Pelajaran': effectiveSubject || '-',
                  'Jenis Penilaian': jenis,
                  Sesi: ke,
                  Nilai: g.score ?? 'Belum Dinilai',
                })),
                `Nilai_${effectiveSubject || 'Mapel'}_${jenis}_Sesi${ke}_Kelas_${selectedClass}`
              )
            }
            disabled={grades.length === 0}
            className="bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-bold shadow hover:bg-emerald-700 disabled:opacity-50 transition-colors flex items-center"
          >
            <FileDown className="w-4 h-4 mr-2" />
            <span>Ekspor CSV</span>
          </button>
        </div>
      </div>

      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden shadow-sm">
        {/* Tautan Tujuan Pembelajaran (TP) dari Prota/Promes untuk Deskripsi Rapor Otomatis */}
        <div className="px-4 py-3 bg-indigo-50/50 border-b border-indigo-100 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex-1 flex flex-col sm:flex-row sm:items-center gap-2">
            <label className="text-xs font-bold text-indigo-900 whitespace-nowrap">
              Tautkan TP (Rapor):
            </label>
            {protaTpOptions.length > 0 ? (
              <select
                value={selectedTpId}
                onChange={(e) => {
                  setSelectedTpId(e.target.value);
                  if (e.target.value) setCustomTpText('');
                }}
                disabled={frozen}
                className="flex-1 border border-indigo-200 rounded-lg px-3 py-1.5 text-xs bg-white text-gray-800 outline-none focus:border-indigo-500"
              >
                <option value="">-- Pilih Tujuan Pembelajaran (TP) dari Prota/Promes --</option>
                {protaTpOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.semester ? `[${opt.semester}] ` : ''}
                    {opt.label.length > 110 ? `${opt.label.slice(0, 110)}...` : opt.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={customTpText}
                onChange={(e) => setCustomTpText(e.target.value)}
                disabled={frozen}
                placeholder="Isi ringkasan TP penilaian ini (atau susun Prota/Promes agar TP muncul otomatis)..."
                className="flex-1 border border-indigo-200 rounded-lg px-3 py-1.5 text-xs bg-white text-gray-800 outline-none focus:border-indigo-500"
              />
            )}
          </div>
          <button
            type="button"
            onClick={() => setShowRaportDesc((prev) => !prev)}
            className={`inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors whitespace-nowrap ${
              showRaportDesc
                ? 'bg-indigo-600 text-white border-indigo-600'
                : 'bg-white text-indigo-700 border-indigo-200 hover:bg-indigo-50'
            }`}
          >
            <FileText className="w-3.5 h-3.5" />
            <span>{showRaportDesc ? 'Tutup Deskripsi Rapor' : 'Deskripsi Rapor (TP Tertinggi/Terendah)'}</span>
          </button>
        </div>

        <div className="p-4 bg-gray-50 border-b border-gray-200 flex flex-wrap justify-between items-center gap-3">
          <h4 className="text-sm font-semibold text-gray-700 flex items-center">
            <Award className="w-4 h-4 mr-2 text-blue-600" />
            Grid Cepat: {effectiveSubject || 'Pilih Mapel'} • {jenis} {ke && `- Sesi ${ke}`}
          </h4>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1.5 bg-white border border-gray-300 rounded-lg px-2.5 py-1 text-xs">
              <span className="font-semibold text-gray-600">KKM:</span>
              <input
                type="number"
                min="0"
                max="100"
                value={kkm}
                onChange={(e) => setKkm(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
                className="w-12 font-bold text-gray-900 outline-none text-center"
              />
            </div>
            <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 px-3 py-1.5 rounded-lg cursor-pointer">
              <Upload className="w-3.5 h-3.5" />
              <span>Impor CSV</span>
              <input
                ref={csvInputRef}
                type="file"
                accept=".csv"
                onChange={handleImportCsv}
                disabled={frozen || grades.length === 0}
                className="hidden"
              />
            </label>
            <button
              type="button"
              onClick={handleDownloadTemplate}
              disabled={grades.length === 0}
              className="text-xs text-blue-600 hover:text-blue-800 disabled:opacity-40 font-semibold"
            >
              Download Template CSV
            </button>
          </div>
        </div>

        {importFeedback && (
          <div className="mx-4 mt-3 p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 font-medium">
            {importFeedback}
          </div>
        )}

        {gradeStats && (
          <div className="px-4 py-2.5 bg-blue-50/40 border-b border-gray-100 flex flex-wrap items-center gap-4 text-xs">
            <span>Rata-Rata: <strong className="text-blue-700">{gradeStats.avg}</strong></span>
            <span>Tertinggi: <strong className="text-emerald-700">{gradeStats.max}</strong></span>
            <span>Terendah: <strong className="text-rose-700">{gradeStats.min}</strong></span>
            <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-bold">
              Tuntas (≥{kkm}): {gradeStats.passed}
            </span>
            {gradeStats.remedial > 0 && (
              <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 font-bold">
                Remedial (&lt;{kkm}): {gradeStats.remedial}
              </span>
            )}
          </div>
        )}

        <div className="overflow-x-auto">
          {loading ? (
            <div className="flex items-center justify-center p-12">
              <div className="animate-spin h-8 w-8 border-4 border-blue-500 rounded-full border-t-transparent"></div>
            </div>
          ) : grades.length === 0 ? (
            <div className="p-8 text-center text-gray-500">
              Belum ada data siswa terdaftar di kelas {selectedClass || 'ini'}.
            </div>
          ) : (
            <table className="min-w-full divide-y divide-gray-200">
              <thead className="bg-white">
                <tr>
                  <th className="px-5 py-3 text-left text-xs font-bold text-gray-500 uppercase tracking-wider w-12">No</th>
                  <th className="px-5 py-3 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">Nama Siswa</th>
                  <th className="px-5 py-3 text-center text-xs font-bold text-gray-500 uppercase tracking-wider w-36">Nilai (0-100)</th>
                  <th className="px-5 py-3 text-center text-xs font-bold text-gray-500 uppercase tracking-wider w-36">Status Ketuntasan</th>
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-gray-100">
                {grades.map((grade, idx) => {
                  const hasScore = typeof grade.score === 'number';
                  const isPassed = hasScore && grade.score >= kkm;
                  return (
                    <tr key={grade.uid} className="hover:bg-gray-50 transition-colors">
                      <td className="px-5 py-3 text-xs text-gray-400 font-medium">{idx + 1}</td>
                      <td className="px-5 py-3 whitespace-nowrap text-sm font-medium text-gray-900">
                        <div>{grade.name}</div>
                        {grade.nisn && <div className="text-[11px] text-gray-400 font-mono">NISN: {grade.nisn}</div>}
                      </td>
                      <td className="px-5 py-3 whitespace-nowrap text-center">
                        <input
                          type="number"
                          min="0"
                          max="100"
                          disabled={frozen}
                          id={`fast-score-${idx}`}
                          value={grade.score ?? ''}
                          onChange={(e) => handleScoreChangeDirect(grade.uid, e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === 'ArrowDown') {
                              e.preventDefault();
                              document.getElementById(`fast-score-${idx + 1}`)?.focus();
                            } else if (e.key === 'ArrowUp') {
                              e.preventDefault();
                              document.getElementById(`fast-score-${idx - 1}`)?.focus();
                            }
                          }}
                          placeholder="-"
                          className="border border-gray-300 focus:border-blue-500 focus:ring-2 focus:ring-blue-100 rounded-lg px-3 py-1.5 w-24 outline-none text-center font-bold text-gray-900 bg-white disabled:bg-gray-100"
                        />
                      </td>
                      <td className="px-5 py-3 whitespace-nowrap text-center">
                        {!hasScore ? (
                          <span className="text-xs text-gray-300" title="Isi nilai siswa untuk melihat status Tuntas / Remedial">
                            —
                          </span>
                        ) : isPassed ? (
                          <span className="inline-flex px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800">
                            Tuntas
                          </span>
                        ) : (
                          <span className="inline-flex px-2.5 py-0.5 rounded-full text-xs font-bold bg-rose-100 text-rose-800">
                            Remedial
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        <div className="flex flex-col sm:flex-row justify-between items-center gap-3 p-4 border-t border-gray-100 bg-gray-50/50">
          <div className="text-xs text-gray-500">
            Terisi: <strong>{grades.filter((g) => g.score !== null).length}/{grades.length}</strong> siswa. {!effectiveSubject && <span className="text-amber-700 font-semibold">• Isi nama Mata Pelajaran untuk menyimpan.</span>}
          </div>
          <button
            onClick={handleFinalizeGrades}
            disabled={isFinalizing || frozen || !effectiveSubject || grades.every((g) => g.score === null) || grades.length === 0}
            className={`flex items-center space-x-2 px-6 py-2.5 rounded-xl font-bold transition-colors ${
              frozen || !effectiveSubject || grades.every((g) => g.score === null) || grades.length === 0
                ? 'bg-gray-200 text-gray-400 cursor-not-allowed'
                : 'bg-indigo-600 hover:bg-indigo-700 text-white shadow-sm'
            }`}
          >
            {isFinalizing ? (
              <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
            ) : (
              <CheckSquare className="w-5 h-5" />
            )}
            <span>{existingAssessmentId ? 'Perbarui Nilai Tersimpan' : 'Finalisasi & Simpan Nilai'}</span>
          </button>
        </div>
      </div>

      {/* Pratinjau & Editor Deskripsi Capaian Kompetensi Mapel (Otomatis dari TP Tertinggi & Terendah) */}
      {showRaportDesc && (
        <div className="bg-white border border-indigo-200 rounded-xl overflow-hidden shadow-sm">
          <div className="p-4 bg-indigo-50 border-b border-indigo-100 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h4 className="text-sm font-bold text-indigo-950">
                Capaian Kompetensi Rapor — {effectiveSubject} ({selectedClass})
              </h4>
              <p className="text-xs text-indigo-800/80">
                Disusun otomatis dari TP dengan nilai tertinggi &amp; terendah ({allClassSubjectAssessments.length} penilaian tersimpan). Edit bila perlu lalu simpan.
              </p>
            </div>
            <button
              type="button"
              onClick={handleSaveRaportDescriptions}
              disabled={savingDesc || frozen}
              className="inline-flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-bold px-4 py-2 rounded-lg"
            >
              <CheckSquare className="w-3.5 h-3.5" />
              <span>{savingDesc ? 'Menyimpan...' : 'Simpan Deskripsi ke Rapor'}</span>
            </button>
          </div>
          {descSavedMsg && (
            <div className="px-4 py-2 bg-emerald-50 border-b border-emerald-200 text-xs font-semibold text-emerald-800">
              {descSavedMsg}
            </div>
          )}
          <div className="divide-y divide-gray-100">
            {raportDescRows.map((row) => (
              <div key={row.uid} className="p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-start">
                <div className="md:col-span-4 space-y-1">
                  <div className="font-semibold text-sm text-gray-900">{row.name}</div>
                  {row.computed ? (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-800 font-bold">
                        Nilai Akhir: {row.computed.finalScore}
                      </span>
                      {row.computed.highestTp && (
                        <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700">
                          Tertinggi: {row.computed.highestTp.avgScore}
                        </span>
                      )}
                      {row.computed.lowestTp &&
                        row.computed.lowestTp.tpId !== row.computed.highestTp?.tpId && (
                          <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800">
                            Terendah: {row.computed.lowestTp.avgScore}
                          </span>
                        )}
                    </div>
                  ) : (
                    <span className="text-xs text-gray-400">Belum ada nilai tersimpan</span>
                  )}
                </div>
                <div className="md:col-span-8">
                  <textarea
                    rows={2}
                    disabled={frozen || !row.computed}
                    value={descOverrides[row.uid] ?? row.computed?.description ?? ''}
                    onChange={(e) =>
                      setDescOverrides((prev) => ({
                        ...prev,
                        [row.uid]: e.target.value,
                      }))
                    }
                    placeholder="Simpan minimal 1 penilaian untuk membentuk deskripsi capaian otomatis..."
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-xs text-gray-800 outline-none focus:border-indigo-500 disabled:bg-gray-50"
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function CatatanPanel({ profile, frozen }: { profile: any; frozen?: boolean }) {
  const { activeTenant } = useTenant();
  const [showForm, setShowForm] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [allStudents, setAllStudents] = useState<{ id: string; name: string; className: string; nisn?: string }[]>([]);
  const [catatanList, setCatatanList] = useState<any[]>([]);

  // Autocomplete search states
  const [studentQuery, setStudentQuery] = useState('');
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [selectedStudent, setSelectedStudent] = useState<{ id: string; name: string; className: string; nisn?: string } | null>(null);
  const [category, setCategory] = useState('Perkembangan Belajar');
  const [bonusPoints, setBonusPoints] = useState<number>(0);
  const [newCatatan, setNewCatatan] = useState('');
  const [filterSearch, setFilterSearch] = useState('');
  const [aiPolishing, setAiPolishing] = useState(false);
  const [aiPolishError, setAiPolishError] = useState('');
  const [aiEvidenceSummary, setAiEvidenceSummary] = useState<{
    attendancePercent?: number | null;
    totalSessions?: number;
    subjectCount?: number;
    overallAvg?: number | null;
    notesCount?: number;
  } | null>(null);

  const handleAiPolishNote = async () => {
    if (!selectedStudent) {
      setAiPolishError('Pilih siswa terlebih dahulu.');
      return;
    }
    setAiPolishing(true);
    setAiPolishError('');
    setAiEvidenceSummary(null);
    try {
      const res = await fetch('/api/ai/teacher/draft-student-note', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          tenantId: activeTenant?.id,
          mode: 'note',
          studentId: selectedStudent.id,
          studentName: selectedStudent.name,
          className: selectedStudent.className,
          category,
          bulletPoints: newCatatan.trim() || `Catatan kategori ${category}`,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setAiPolishError(json?.error || 'Gagal merangkai catatan dengan AI.');
        return;
      }
      if (json.text) setNewCatatan(json.text);
      if (json.evidenceSummary) setAiEvidenceSummary(json.evidenceSummary);
    } catch {
      setAiPolishError('Gagal terhubung ke server AI.');
    } finally {
      setAiPolishing(false);
    }
  };

  useEffect(() => {
    const loadStudentsAndNotes = async () => {
      setLoading(true);
      try {
        const [usersSnap, notesSnap] = await Promise.all([
          getDocs(query(collection(db, 'users'), where('role', '==', 'student'))),
          getDocs(collection(db, 'student_cases')),
        ]);

        const tenantId = activeTenant?.id;
        const studentsData = usersSnap.docs
          .map((d) => ({ id: d.id, ...(d.data() as any) }))
          .filter((u) => !tenantId || !u.tenantId || u.tenantId === tenantId)
          .map((u) => ({
            id: u.uid || u.id,
            name: u.name || u.displayName || u.email || 'Siswa',
            className: u.className || 'Belum Ada Kelas',
            nisn: u.nisn || u.nis || '',
          }))
          .sort((a, b) => compareClassName(a.className, b.className, 'asc') || comparePersonName(a.name, b.name, 'asc'));

        setAllStudents(studentsData);

        const notesData = notesSnap.docs
          .map((d) => ({ id: d.id, ...(d.data() as any) }))
          .filter((c) => !tenantId || !c.tenantId || c.tenantId === tenantId)
          .filter((c) => !profile?.uid || !c.teacherId || c.teacherId === profile.uid)
          .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

        setCatatanList(notesData);
      } catch (err) {
        console.error('Error loading catatan khusus:', err);
      } finally {
        setLoading(false);
      }
    };
    loadStudentsAndNotes();
  }, [activeTenant?.id, profile?.uid]);

  const matchingStudents = useMemo(() => {
    const q = studentQuery.trim().toLowerCase();
    if (!q) return allStudents.slice(0, 12);
    return allStudents
      .filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.className.toLowerCase().includes(q) ||
          (s.nisn && s.nisn.toLowerCase().includes(q))
      )
      .slice(0, 15);
  }, [allStudents, studentQuery]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (frozen) {
      alert('Periode akademik sedang dikunci (Frozen).');
      return;
    }
    if (!selectedStudent) {
      alert('Pilih nama siswa dari daftar pencarian terlebih dahulu.');
      return;
    }
    if (!newCatatan.trim()) return;

    setSaving(true);
    try {
      const safeBonusPoints = Math.max(0, Math.min(20, Number(bonusPoints) || 0));
      const payload = {
        tenantId: activeTenant?.id || null,
        studentId: selectedStudent.id,
        studentName: selectedStudent.name,
        className: selectedStudent.className,
        teacherId: profile?.uid || '',
        teacherName: profile?.name || profile?.displayName || profile?.email || 'Guru',
        category,
        bonusPoints: safeBonusPoints,
        notes: newCatatan.trim(),
        source: 'teacher_special_note',
        createdAt: Date.now(),
      };

      const docRef = await addDoc(collection(db, 'student_cases'), payload);
      if (safeBonusPoints > 0) {
        await fetch('/api/discipline-points/award-note', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            tenantId: activeTenant?.id,
            caseId: docRef.id,
            studentUid: selectedStudent.id,
            studentName: selectedStudent.name,
            className: selectedStudent.className,
            points: safeBonusPoints,
            category,
            note: newCatatan.trim(),
          }),
        }).catch(() => null);
      }
      setCatatanList((prev) => [{ id: docRef.id, ...payload }, ...prev]);
      setSelectedStudent(null);
      setStudentQuery('');
      setNewCatatan('');
      setBonusPoints(0);
      setAiEvidenceSummary(null);
      setCategory('Perkembangan Belajar');
      setShowForm(false);
    } catch (err) {
      console.error('Failed saving catatan khusus:', err);
      alert('Gagal menyimpan catatan ke database.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteNote = async (id: string) => {
    if (frozen) return;
    if (!confirm('Hapus catatan khusus ini?')) return;
    try {
      const target = catatanList.find((c) => c.id === id);
      await deleteDoc(doc(db, 'student_cases', id));
      if (target && Number(target.bonusPoints || 0) > 0 && target.studentId) {
        await fetch(
          `/api/discipline-points/note/${encodeURIComponent(id)}?tenantId=${encodeURIComponent(activeTenant?.id || '')}&studentUid=${encodeURIComponent(target.studentId)}`,
          { method: 'DELETE', credentials: 'include' }
        ).catch(() => null);
      }
      setCatatanList((prev) => prev.filter((c) => c.id !== id));
    } catch (err) {
      console.error('Failed deleting note:', err);
      alert('Gagal menghapus catatan.');
    }
  };

  const visibleNotes = useMemo(() => {
    const q = filterSearch.trim().toLowerCase();
    if (!q) return catatanList;
    return catatanList.filter(
      (c) =>
        String(c.studentName || '').toLowerCase().includes(q) ||
        String(c.className || '').toLowerCase().includes(q) ||
        String(c.notes || '').toLowerCase().includes(q) ||
        String(c.category || '').toLowerCase().includes(q)
    );
  }, [catatanList, filterSearch]);

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-bold text-gray-900">Catatan Khusus Siswa</h3>
          <p className="text-xs text-gray-500 mt-0.5">
            Tersimpan permanen di database &amp; dapat dilihat langsung oleh Orang Tua di Portal Wali Murid. Ringkasan % performa 1 bulan + tautan web dikirim otomatis via WA tiap tanggal 1.
          </p>
        </div>
        <button
          onClick={() => setShowForm(!showForm)}
          disabled={frozen}
          className="bg-blue-600 text-white px-4 py-2 rounded-lg text-sm font-semibold hover:bg-blue-700 disabled:opacity-50 transition-colors whitespace-nowrap self-start sm:self-auto"
        >
          {showForm ? 'Batal' : '+ Tambah Catatan'}
        </button>
      </div>

      {showForm && (
        <form onSubmit={handleAdd} className="bg-white p-6 border border-gray-200 rounded-xl shadow-sm space-y-4">
          <h4 className="font-bold text-gray-900">Buat Catatan Baru</h4>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* REAL STUDENT AUTOCOMPLETE */}
            <div className="flex flex-col space-y-1 relative">
              <label className="text-sm font-semibold text-gray-700">
                Cari &amp; Pilih Siswa ({allStudents.length} siswa terdaftar)
              </label>

              {selectedStudent ? (
                <div className="flex items-center justify-between px-3.5 py-2.5 rounded-lg bg-blue-50 border border-blue-200 text-sm">
                  <div>
                    <span className="font-bold text-blue-950">{selectedStudent.name}</span>
                    <span className="ml-2 text-xs font-semibold px-2 py-0.5 rounded bg-blue-100 text-blue-700">
                      Kelas {selectedStudent.className}
                    </span>
                    {selectedStudent.nisn && (
                      <span className="ml-2 text-xs text-blue-600 font-mono">NISN: {selectedStudent.nisn}</span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedStudent(null);
                      setStudentQuery('');
                      setDropdownOpen(true);
                    }}
                    className="text-blue-600 hover:text-blue-900 p-1"
                    title="Ganti siswa"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              ) : (
                <div className="relative">
                  <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                  <input
                    type="text"
                    value={studentQuery}
                    onFocus={() => setDropdownOpen(true)}
                    onChange={(e) => {
                      setStudentQuery(e.target.value);
                      setDropdownOpen(true);
                    }}
                    placeholder="Ketik nama siswa, kelas, atau NISN..."
                    className="w-full border border-gray-300 rounded-lg pl-9 pr-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                    autoComplete="off"
                  />

                  {dropdownOpen && (
                    <div className="absolute z-20 left-0 right-0 mt-1 bg-white border border-gray-200 rounded-xl shadow-lg max-h-60 overflow-y-auto divide-y divide-gray-100">
                      {matchingStudents.length === 0 ? (
                        <div className="px-4 py-3 text-xs text-gray-500">
                          {allStudents.length === 0
                            ? 'Belum ada data siswa di sekolah ini.'
                            : `Tidak ditemukan siswa dengan kata kunci "${studentQuery}".`}
                        </div>
                      ) : (
                        matchingStudents.map((st) => (
                          <button
                            key={st.id}
                            type="button"
                            onClick={() => {
                              setSelectedStudent(st);
                              setStudentQuery(st.name);
                              setDropdownOpen(false);
                            }}
                            className="w-full text-left px-4 py-2.5 hover:bg-blue-50 transition-colors flex items-center justify-between gap-2"
                          >
                            <div>
                              <div className="text-sm font-semibold text-gray-900">{st.name}</div>
                              {st.nisn && <div className="text-[11px] text-gray-500 font-mono">NISN: {st.nisn}</div>}
                            </div>
                            <span className="text-xs font-semibold px-2 py-0.5 rounded bg-slate-100 text-slate-700 shrink-0">
                              {st.className}
                            </span>
                          </button>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-col space-y-1">
              <label className="text-sm font-semibold text-gray-700">Kategori Catatan</label>
              <select
                value={category}
                onChange={(e) => {
                  const nextCat = e.target.value;
                  setCategory(nextCat);
                  if (nextCat === 'Prestasi / Apresiasi' && bonusPoints === 0) {
                    setBonusPoints(5);
                  } else if (nextCat === 'Kedisiplinan') {
                    setBonusPoints(0);
                  }
                }}
                className="border border-gray-300 rounded-lg px-3 py-2.5 text-sm bg-white outline-none focus:ring-2 focus:ring-blue-500"
              >
                <option value="Perkembangan Belajar">Perkembangan Belajar</option>
                <option value="Prestasi / Apresiasi">Prestasi / Apresiasi</option>
                <option value="Bimbingan / Konseling">Bimbingan / Konseling</option>
                <option value="Kedisiplinan">Kedisiplinan / Pelanggaran</option>
              </select>
            </div>
          </div>

          {category !== 'Kedisiplinan' && (
            <div className="rounded-xl bg-emerald-50/70 border border-emerald-200 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <div className="text-xs font-bold text-emerald-900 flex items-center gap-1.5">
                  <Award className="w-4 h-4 text-emerald-600" />
                  Bonus Poin Reward Kedisiplinan / Apresiasi (Opsional)
                </div>
                <p className="text-[11px] text-emerald-800/80">
                  Masuk otomatis ke Total Poin, Riwayat Poin, dan Papan Peringkat Top 5 Siswa.
                </p>
              </div>
              <select
                value={bonusPoints}
                onChange={(e) => setBonusPoints(Number(e.target.value) || 0)}
                className="border border-emerald-300 rounded-lg px-3 py-1.5 text-xs font-semibold bg-white text-emerald-950 outline-none focus:ring-2 focus:ring-emerald-400"
              >
                {APPRECIATION_BONUS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="flex flex-col space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-sm font-semibold text-gray-700">Catatan / Evaluasi Guru</label>
              <button
                type="button"
                onClick={handleAiPolishNote}
                disabled={aiPolishing || !selectedStudent}
                className="inline-flex items-center gap-1.5 text-xs font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 px-3 py-1 rounded-lg disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {aiPolishing ? 'Merangkai...' : 'Rangkai Bahasa Santun (AI)'}
              </button>
            </div>
            {aiPolishError && (
              <div className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg p-2">
                {aiPolishError}
              </div>
            )}
            {aiEvidenceSummary && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                <span className="font-semibold">Berbasis data nyata siswa:</span>
                <span>
                  {aiEvidenceSummary.totalSessions
                    ? `Kehadiran ${aiEvidenceSummary.attendancePercent}% (${aiEvidenceSummary.totalSessions} sesi)`
                    : 'Belum ada log absensi'}
                </span>
                <span>•</span>
                <span>
                  {aiEvidenceSummary.subjectCount
                    ? `${aiEvidenceSummary.subjectCount} mapel (rata-rata ${aiEvidenceSummary.overallAvg ?? '-'})`
                    : 'Belum ada nilai mapel'}
                </span>
                <span>•</span>
                <span>{aiEvidenceSummary.notesCount || 0} catatan sebelumnya</span>
              </div>
            )}
            <textarea
              value={newCatatan}
              onChange={(e) => setNewCatatan(e.target.value)}
              placeholder="Ketik poin singkat (misal: aktif diskusi, perlu latihan soal pecahan) lalu klik 'Rangkai Bahasa Santun (AI)', atau tulis catatan langsung..."
              className="border border-gray-300 rounded-lg px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-blue-500 h-24 resize-none"
              required
            />
          </div>

          <div className="flex items-center justify-between pt-2 gap-3">
            <p className="text-xs text-gray-500">
              Detail catatan langsung tampil di Portal Orang Tua &amp; rekap Wali Kelas.
            </p>
            <button
              type="submit"
              disabled={saving || !selectedStudent || !newCatatan.trim()}
              className="bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white px-6 py-2 rounded-lg text-sm font-bold transition-colors"
            >
              {saving ? 'Menyimpan...' : 'Simpan Catatan'}
            </button>
          </div>
        </form>
      )}

      {catatanList.length > 0 && (
        <div className="relative max-w-sm">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            type="text"
            value={filterSearch}
            onChange={(e) => setFilterSearch(e.target.value)}
            placeholder="Filter riwayat catatan (nama / kelas / isi)..."
            className="w-full border border-gray-300 rounded-lg pl-9 pr-3 py-2 text-sm bg-white outline-none focus:border-blue-500"
          />
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center p-10">
          <div className="animate-spin h-7 w-7 border-4 border-blue-500 rounded-full border-t-transparent"></div>
        </div>
      ) : visibleNotes.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {visibleNotes.map((cat) => (
            <div key={cat.id} className="bg-white p-4 border border-gray-200 rounded-xl shadow-sm flex items-start justify-between gap-3">
              <div className="flex items-start space-x-3.5 min-w-0">
                <div className="p-2.5 bg-orange-100 text-orange-600 rounded-lg shrink-0">
                  <MessageSquare className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="font-bold text-gray-900">{cat.studentName}</h4>
                    {cat.className && (
                      <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-blue-50 text-blue-700">
                        {cat.className}
                      </span>
                    )}
                    <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
                      {cat.category || 'Catatan Guru'}
                    </span>
                    {Number(cat.bonusPoints || 0) > 0 && (
                      <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200">
                        +{cat.bonusPoints} Poin Apresiasi
                      </span>
                    )}
                  </div>
                  <p className="text-gray-700 text-sm mt-1.5 whitespace-pre-line">{cat.notes}</p>
                  <span className="text-xs text-gray-400 mt-2 block">
                    {cat.createdAt ? new Date(cat.createdAt).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' }) : '-'}
                    {cat.teacherName ? ` • oleh ${cat.teacherName}` : ''}
                  </span>
                </div>
              </div>
              {!frozen && (
                <button
                  onClick={() => handleDeleteNote(cat.id)}
                  className="text-gray-400 hover:text-red-600 p-1 shrink-0"
                  title="Hapus catatan"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
            </div>
          ))}
        </div>
      ) : (
        <div className="bg-gray-50 p-8 rounded-xl border border-gray-200 text-center">
          <MessageSquare className="w-12 h-12 text-gray-400 mx-auto mb-3" />
          <p className="text-gray-600 font-medium">
            {filterSearch ? 'Tidak ada catatan yang cocok dengan pencarian.' : 'Belum ada catatan khusus siswa.'}
          </p>
          <p className="text-sm text-gray-400 mt-1">
            Catatan tersimpan permanen untuk dilihat Orang Tua di web, sementara ringkasan performa 1 bulan dikirim otomatis lewat WA setiap tanggal 1.
          </p>
        </div>
      )}
    </div>
  );
}

