import React, { useState, useEffect, useRef } from 'react';
import { Calendar, Save, X, Clock, BookOpen, Settings, Plus, FileText, Trash2, CheckCircle2, AlertCircle, CalendarDays, RefreshCw, Edit, Edit2, UserCircle, Upload, Image as ImageIcon, FileDown, Sparkles, Search, Lock, ClipboardCheck, Moon, Users, Unlink, RotateCcw } from 'lucide-react';
import { collection, addDoc, doc, getDoc, deleteDoc } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { 
  getMasterCurriculumConfig, updateMasterCurriculumConfig,
  getAcademicCalendar, updateAcademicCalendar,
  replaceAllSchedules, getUsersByRoles, getStudents,
  createUser, updateUser, updateUserClassName, batchUpdateUsersClassName, getSchedules
} from '../../domains/academic/services';
import { useVirtualMode } from '../../contexts/VirtualModeContext';
import { useAuth } from '../../contexts/AuthContext';
import { usePeriod } from '../../contexts/PeriodContext';
import { getCurriculumConfig, updateCurriculumConfig } from '../../domains/academic/services';
import { mergeCurriculumConfig } from '../../domains/academic/curriculumConfigUtils';
import { useOnboarding } from '../../contexts/OnboardingContext';
import {
  reconcileRestAreaItems,
  sanitizeRestAreaItems,
  canShareTeacherSlot,
  cleanupOrphanCombinedGroups,
  attachCombinedMetadataToSchedules,
  sortSchoolClassNames,
  sortRestAreaItems,
  ScheduleRestAreaItem,
} from '../../domains/academic/scheduleBatchUtils';
import { generateSchedule } from '../../lib/scheduleGenerator';
import {
  compareClassName,
  comparePersonName,
  compareTextId,
  sortByPersonName,
  sortClassNames,
} from '../../lib/sortUtils';
import { TableSortControl, type TableSortOption } from '../../components/shared/TableSortControl';
import ExamManagementPanel from './ExamManagementPanel';
import ScheduleRolloverPanel from './ScheduleRolloverPanel';
import CurriculumKbPanel from './CurriculumKbPanel';
import ProtaVerificationPanel from './ProtaVerificationPanel';
import CurriculumExtracurricularTalentPanel from './CurriculumExtracurricularTalentPanel';
import SupervisorDashboardTab from '../admin/supervision/SupervisorDashboardTab';
import { exportToCSV } from '../../lib/exportUtils';
import SetupChecklistWidget from '../../components/onboarding/SetupChecklistWidget';
import IncomingDispositionInboxWidget from '../../components/legal/IncomingDispositionInboxWidget';
import { useRegisterTutorTab } from '../../contexts/TutorContext';
import { useTenant } from '../../foundation/tenant/TenantContext';
import {
  CalendarEventType,
  CALENDAR_EVENT_TYPE_META,
  GRADE_SCOPE_OPTIONS,
  formatCalendarDateToIndonesian,
  normalizeCalendarDateToIso,
  normalizeCalendarEvent,
} from '../../lib/academicCalendarUtils';
import {
  SpecialTimeModeConfig,
  createRamadhanPreset,
  resolveEffectiveBellConfig,
  buildDayBellTimeline,
  getPeriodClockRange,
  shouldInsertBreakAfterPeriod,
} from '../../lib/bellScheduleUtils';

interface Teacher {
  uid: string;
  name: string;
  maxHours: number;
  timeOff: string[]; // Format: "dayIndex-periodIndex" e.g., "0-1" (Senin jam ke 1)
  isVirtual?: boolean;
}

interface TeachingLoad {
  id: string;
  className: string;
  subject: string;
  teacherId: string;
  hours: number;
  combinedGroupId?: string;
  combinedNote?: string;
}

export default function CurriculumDashboard() {
  const { profile, activeRole } = useAuth();
  const { activeTenant } = useTenant();
  const { viewingYear, viewingSemester, isReadOnly } = usePeriod();
  const { syncReadiness } = useOnboarding();
  const activeYearId = viewingYear?.id || 'master';
  const tenantId = activeTenant?.id || '';
  const { isVirtualMode: isTestingMode, vMaster, setVMaster, vUsers, setVUsers, vSchedules, setVSchedules } = useVirtualMode();

  const [activeTab, setActiveTab] = useState('waktu');
  useRegisterTutorTab(activeTab, setActiveTab);
  const [schoolProfile, setSchoolProfile] = useState<{
    schoolName: string;
    principalName: string;
    address: string;
  }>({
    schoolName: activeTenant?.name || 'Portal Sekolah',
    principalName: 'Kepala Sekolah',
    address: '',
  });
  
  // States Parameter Master
  const [daysPerWeek, setDaysPerWeek] = useState(6);
  const [periodsPerDay, setPeriodsPerDay] = useState(6);
  const [classes, setClasses] = useState<string[]>(['X', 'XI-IPA', 'XII-IPA', 'XI-IPS', 'XII-IPS']);
  const [homeroomTeachers, setHomeroomTeachers] = useState<{className: string; teacherId: string; teacherName: string;}[]>([]);
  const [piketTeachers, setPiketTeachers] = useState<{dayIndex: number; teacherId: string; teacherName: string;}[]>([]);

  // States Struktur Waktu
  const [startTime, setStartTime] = useState('07:00');
  const [periodDuration, setPeriodDuration] = useState(45);
  const [breakCount, setBreakCount] = useState(2);
  const [breakDuration, setBreakDuration] = useState(15);
  const [break1AfterPeriod, setBreak1AfterPeriod] = useState(4);
  const [break2AfterPeriod, setBreak2AfterPeriod] = useState(6);
  const [fridayStartTime, setFridayStartTime] = useState('07:00');
  const [fridayPeriodDuration, setFridayPeriodDuration] = useState(35);
  const [fridayBreakCount, setFridayBreakCount] = useState(2);
  const [fridayBreakDuration, setFridayBreakDuration] = useState(15);
  const [fridayBreak1AfterPeriod, setFridayBreak1AfterPeriod] = useState(4);
  const [fridayBreak2AfterPeriod, setFridayBreak2AfterPeriod] = useState(6);
  const [specialTimeMode, setSpecialTimeMode] = useState<SpecialTimeModeConfig | null>(null);
  const [isTimeOffSubmissionOpen, setIsTimeOffSubmissionOpen] = useState(false);
  
  // States Guru
  const [teachers, setTeachers] = useState<Teacher[]>([]);
  const [loadingTeachers, setLoadingTeachers] = useState(true);

  // States Beban Mengajar
  const [teachingLoads, setTeachingLoads] = useState<TeachingLoad[]>([]);
  const [scheduleRestArea, setScheduleRestArea] = useState<ScheduleRestAreaItem[]>([]);
  const [loadingData, setLoadingData] = useState(true);

  // Normalize legacy 1..6 piket dayIndex to canonical 0..5 (0=Senin .. 5=Sabtu)
  const normalizePiketTeachers = (raw: any[]) => {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const usesLegacy1To6 =
      raw.some((p) => Number(p.dayIndex) === 6) ||
      (!raw.some((p) => Number(p.dayIndex) === 0) && raw.every((p) => Number(p.dayIndex) >= 1 && Number(p.dayIndex) <= 6));
    if (usesLegacy1To6) {
      return raw.map((p) => ({ ...p, dayIndex: Math.max(0, Number(p.dayIndex) - 1) }));
    }
    return raw.map((p) => ({ ...p, dayIndex: Number(p.dayIndex) }));
  };

  useEffect(() => {
    const loadSchoolProfile = async () => {
      let name = activeTenant?.name || '';
      let principal = '';
      let address = '';
      try {
        if (tenantId) {
          const spSnap = await getDoc(doc(db, 'school_profiles', tenantId));
          if (spSnap.exists()) {
            const d = spSnap.data() as any;
            name = d.schoolName || d.name || name;
            principal = d.principalName || d.headmasterName || principal;
            address = d.city || d.address || address;
          }
        }
        const gSnap = await getDoc(doc(db, 'settings', 'global'));
        if (gSnap.exists()) {
          const gd = gSnap.data() as any;
          if (!name && gd.schoolName) name = gd.schoolName;
          if (!principal && gd.principalName) principal = gd.principalName;
        }
      } catch {
        // ignore
      }
      setSchoolProfile({
        schoolName: name || 'Portal Sekolah',
        principalName: principal || 'Kepala Sekolah',
        address: address || '',
      });
    };
    loadSchoolProfile();
  }, [tenantId, activeTenant?.name]);

  useEffect(() => {
    const fetchMasterData = async () => {
      setLoadingData(true);
      try {
        let data: any = null;
        if (isTestingMode && vMaster) {
          data = vMaster;
        } else if (activeYearId && activeYearId !== 'master') {
          const [res, fallbackMaster] = await Promise.all([
            getCurriculumConfig(activeYearId),
            getCurriculumConfig('master'),
          ]);
          data = mergeCurriculumConfig(
            res.isSuccess ? res.getValue() : null,
            fallbackMaster.isSuccess ? fallbackMaster.getValue() : null,
          );
        } else {
          const masterRes = await getMasterCurriculumConfig();
          if (masterRes.isSuccess && masterRes.getValue()) {
            data = masterRes.getValue();
          } else {
            const fallbackMaster = await getCurriculumConfig('master');
            if (fallbackMaster.isSuccess) data = fallbackMaster.getValue();
          }
        }
        
        if (data) {
          if (data.daysPerWeek) setDaysPerWeek(data.daysPerWeek);
          if (data.periodsPerDay) setPeriodsPerDay(data.periodsPerDay);
          if (data.classes) setClasses(sortClassNames(data.classes));
          if (data.homeroomTeachers) setHomeroomTeachers(data.homeroomTeachers);
          if (data.piketTeachers) setPiketTeachers(normalizePiketTeachers(data.piketTeachers));
          if (data.teachingLoads) setTeachingLoads(data.teachingLoads);
          if (data.startTime) setStartTime(data.startTime);
          if (data.periodDuration) setPeriodDuration(data.periodDuration);
          if (data.breakCount !== undefined) setBreakCount(data.breakCount);
          if (data.breakDuration !== undefined) setBreakDuration(data.breakDuration);
          if (data.break1AfterPeriod) setBreak1AfterPeriod(data.break1AfterPeriod);
          if (data.break2AfterPeriod) setBreak2AfterPeriod(data.break2AfterPeriod);
          if (data.fridayStartTime) setFridayStartTime(data.fridayStartTime);
          if (data.fridayPeriodDuration) setFridayPeriodDuration(data.fridayPeriodDuration);
          if (data.fridayBreakCount !== undefined) setFridayBreakCount(data.fridayBreakCount);
          if (data.fridayBreakDuration !== undefined) setFridayBreakDuration(data.fridayBreakDuration);
          if (data.fridayBreak1AfterPeriod !== undefined) setFridayBreak1AfterPeriod(data.fridayBreak1AfterPeriod);
          if (data.fridayBreak2AfterPeriod !== undefined) setFridayBreak2AfterPeriod(data.fridayBreak2AfterPeriod);
          if (data.specialTimeMode !== undefined) setSpecialTimeMode(data.specialTimeMode || null);
          if (data.isTimeOffSubmissionOpen !== undefined) setIsTimeOffSubmissionOpen(data.isTimeOffSubmissionOpen);
          setScheduleRestArea(Array.isArray(data.scheduleRestArea) ? sanitizeRestAreaItems(data.scheduleRestArea) : []);
        } else {
          setScheduleRestArea([]);
        }
      } catch (error) {
        console.error("Error fetching master data", error);
      } finally {
        setLoadingData(false);
      }
    };
    fetchMasterData();
  }, [activeYearId, isTestingMode, tenantId]);

  useEffect(() => {
    const fetchTeachers = async () => {
      setLoadingTeachers(true);
      try {
        let docs = [];
        if (isTestingMode) {
          docs = vUsers.filter(u => ['teacher', 'admin', 'super_admin', 'curriculum', 'tu'].includes(u.role)).map(u => ({ id: u.uid, data: () => u }));
        } else {
          const res = await getUsersByRoles(['teacher', 'admin', 'super_admin', 'curriculum', 'tu'], tenantId || undefined);
          if (res.isSuccess) {
            docs = res.getValue().map(u => ({ id: u.uid || u.id, data: () => u }));
          } else {
            docs = [];
          }
        }
        
        const t = docs.map(doc => ({
          uid: doc.id,
          name: doc.data().name || doc.data().displayName || doc.data().email || 'Guru',
          maxHours: doc.data().maxHours || 24,
          timeOff: doc.data().timeOff || [],
          isVirtual: Boolean(doc.data().isVirtual),
        }));
        setTeachers(sortByPersonName(t as Teacher[], (x) => x.name, 'asc'));
      } catch (error) {
        console.error("Error fetching teachers", error);
      } finally {
        setLoadingTeachers(false);
      }
    };
    fetchTeachers();
  }, [isTestingMode, tenantId]);

  const updateMasterData = async (updates: any) => {
    if (isReadOnly) {
      alert('Periode akademik yang sedang dilihat berstatus Read-Only / Arsip. Beralih ke periode aktif untuk mengubah data.');
      return;
    }
    if (updates.daysPerWeek !== undefined) setDaysPerWeek(updates.daysPerWeek);
    if (updates.periodsPerDay !== undefined) setPeriodsPerDay(updates.periodsPerDay);
    if (updates.classes !== undefined) setClasses(sortClassNames(updates.classes));
    if (updates.homeroomTeachers !== undefined) setHomeroomTeachers(updates.homeroomTeachers);
    if (updates.piketTeachers !== undefined) setPiketTeachers(updates.piketTeachers);
    if (updates.teachingLoads !== undefined) setTeachingLoads(updates.teachingLoads);
    if (updates.startTime !== undefined) setStartTime(updates.startTime);
    if (updates.periodDuration !== undefined) setPeriodDuration(updates.periodDuration);
    if (updates.breakCount !== undefined) setBreakCount(updates.breakCount);
    if (updates.breakDuration !== undefined) setBreakDuration(updates.breakDuration);
    if (updates.break1AfterPeriod !== undefined) setBreak1AfterPeriod(updates.break1AfterPeriod);
    if (updates.break2AfterPeriod !== undefined) setBreak2AfterPeriod(updates.break2AfterPeriod);
    if (updates.fridayStartTime !== undefined) setFridayStartTime(updates.fridayStartTime);
    if (updates.fridayPeriodDuration !== undefined) setFridayPeriodDuration(updates.fridayPeriodDuration);
    if (updates.fridayBreakCount !== undefined) setFridayBreakCount(updates.fridayBreakCount);
    if (updates.fridayBreakDuration !== undefined) setFridayBreakDuration(updates.fridayBreakDuration);
    if (updates.fridayBreak1AfterPeriod !== undefined) setFridayBreak1AfterPeriod(updates.fridayBreak1AfterPeriod);
    if (updates.fridayBreak2AfterPeriod !== undefined) setFridayBreak2AfterPeriod(updates.fridayBreak2AfterPeriod);
    if (updates.specialTimeMode !== undefined) setSpecialTimeMode(updates.specialTimeMode || null);
    if (updates.isTimeOffSubmissionOpen !== undefined) setIsTimeOffSubmissionOpen(updates.isTimeOffSubmissionOpen);
    if (updates.scheduleRestArea !== undefined) setScheduleRestArea(sanitizeRestAreaItems(updates.scheduleRestArea));

    if (isTestingMode) {
      if (setVMaster) {
        setVMaster({ ...(vMaster || {}), ...updates });
      }
      return;
    }

    try {
      const payload = tenantId ? { ...updates, tenantId } : updates;
      const res =
        activeYearId && activeYearId !== 'master'
          ? await updateCurriculumConfig(activeYearId, payload)
          : await updateMasterCurriculumConfig(payload);
      if (res.isFailure) throw new Error(res.getError());
      void syncReadiness();
    } catch (error) {
      console.error("Error updating master data", error);
    }
  };

  const tabs = [
    { id: 'waktu', label: 'Struktur Waktu', icon: <Clock className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'master', label: 'Parameter Kelas', icon: <CalendarDays className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'kalender', label: 'Kalender Akademik', icon: <Calendar className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'siswa', label: 'Manajemen Siswa', icon: <UserCircle className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'guru', label: 'Ketersediaan Guru', icon: <Clock className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'beban', label: 'Beban Mengajar', icon: <BookOpen className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'otomatisasi', label: 'Otomatisasi Jadwal', icon: <Settings className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'exam', label: 'Manajemen Ujian', icon: <FileText className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'prota_verif', label: 'Verifikasi Prota/Promes', icon: <ClipboardCheck className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'ekskul_minat', label: 'Ekskul & Minat', icon: <Users className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'supervisi', label: 'Supervisi Guru', icon: <CheckCircle2 className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'kb_kurikulum', label: 'Basis Pengetahuan AI (KOSP & CP)', icon: <BookOpen className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
    { id: 'rollover', label: 'Rollover Jadwal', icon: <RefreshCw className="w-4 h-4 shrink-0" strokeWidth={1.5} /> },
  ];

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-2xl shadow-[0_1px_2px_rgba(0,0,0,0.04)] border border-neutral-900/[0.08] p-6">
        <h2 className="text-xl sm:text-2xl font-semibold tracking-[-0.015em] text-neutral-900">
          Dashboard Kurikulum
        </h2>
        <p className="text-neutral-500 text-sm mt-1">
          Pusat kendali struktur waktu, rombel, kalender, jadwal KBM, ujian, verifikasi Prota/Promes, dan basis pengetahuan sekolah
        </p>
      </div>

      {isReadOnly && (
        <div className="bg-amber-50 border border-amber-200/90 rounded-xl p-4 flex items-center gap-3 text-sm text-amber-900">
          <Lock className="w-4 h-4 text-amber-700 shrink-0" strokeWidth={1.5} />
          <div>
            <strong className="font-semibold">Mode arsip (hanya baca):</strong> Anda sedang meninjau periode{' '}
            <span className="font-mono tabular-nums font-medium">{viewingYear?.name || 'historis'}</span>. Perubahan data dinonaktifkan untuk menjaga integritas arsip akademik.
          </div>
        </div>
      )}

      <SetupChecklistWidget
        currentRole="curriculum"
        onNavigateTab={setActiveTab}
        supportedTabs={['waktu', 'master', 'kalender', 'siswa', 'guru', 'beban', 'otomatisasi', 'exam', 'prota_verif', 'ekskul_minat', 'supervisi', 'kb_kurikulum', 'rollover']}
      />

      <IncomingDispositionInboxWidget />

      <div className="bg-white rounded-2xl shadow-[0_1px_2px_rgba(0,0,0,0.04)] border border-neutral-900/[0.08] overflow-hidden">
        <div className="px-4 sm:px-5 py-2.5 bg-neutral-50/80 border-b border-neutral-900/[0.06]">
          <nav className="flex items-center gap-1 overflow-x-auto lg:flex-wrap lg:overflow-visible" aria-label="Navigasi Dashboard Kurikulum">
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
          {activeTab === 'waktu' && (
            <StrukturWaktuPanel 
              startTime={startTime} periodDuration={periodDuration} breakCount={breakCount}
              breakDuration={breakDuration} break1AfterPeriod={break1AfterPeriod} break2AfterPeriod={break2AfterPeriod}
              fridayStartTime={fridayStartTime} fridayPeriodDuration={fridayPeriodDuration}
              fridayBreakCount={fridayBreakCount} fridayBreakDuration={fridayBreakDuration}
              fridayBreak1AfterPeriod={fridayBreak1AfterPeriod} fridayBreak2AfterPeriod={fridayBreak2AfterPeriod}
              specialTimeMode={specialTimeMode} periodsPerDay={periodsPerDay}
              piketTeachers={piketTeachers} teachers={teachers}
              updateMasterData={updateMasterData} loading={loadingData} isReadOnly={isReadOnly}
            />
          )}
          {activeTab === 'master' && (
            <ParameterMasterPanel 
              days={daysPerWeek} periods={periodsPerDay}
              classes={classes} homeroomTeachers={homeroomTeachers} piketTeachers={piketTeachers} teachers={teachers}
              teachingLoads={teachingLoads}
              isTestingMode={isTestingMode}
              isReadOnly={isReadOnly}
              tenantId={tenantId}
              activeYearId={activeYearId}
              vUsers={vUsers} setVUsers={setVUsers}
              vSchedules={vSchedules} setVSchedules={setVSchedules}
              updateMasterData={updateMasterData}
              loading={loadingData}
            />
          )}
          {activeTab === 'kalender' && <KalenderAkademikPanel isReadOnly={isReadOnly} />}
          {activeTab === 'siswa' && (
            <ManajemenSiswaPanel 
              classes={classes}
              isTestingMode={isTestingMode}
              isReadOnly={isReadOnly}
              tenantId={tenantId}
              actor={profile}
            />
          )}
          {activeTab === 'guru' && (
            <KetersediaanGuruPanel 
              teachers={teachers} setTeachers={setTeachers} 
              loading={loadingTeachers} 
              daysPerWeek={daysPerWeek} periodsPerDay={periodsPerDay}
              isTestingMode={isTestingMode}
              isReadOnly={isReadOnly}
              tenantId={tenantId}
              teachingLoads={teachingLoads}
              startTime={startTime} periodDuration={periodDuration}
              breakCount={breakCount} breakDuration={breakDuration}
              break1AfterPeriod={break1AfterPeriod} break2AfterPeriod={break2AfterPeriod}
              fridayStartTime={fridayStartTime} fridayPeriodDuration={fridayPeriodDuration}
              fridayBreakCount={fridayBreakCount} fridayBreakDuration={fridayBreakDuration}
              fridayBreak1AfterPeriod={fridayBreak1AfterPeriod} fridayBreak2AfterPeriod={fridayBreak2AfterPeriod}
              specialTimeMode={specialTimeMode}
              isTimeOffSubmissionOpen={isTimeOffSubmissionOpen}
              updateMasterData={updateMasterData}
            />
          )}
          {activeTab === 'beban' && (
            <BebanMengajarPanel 
              classes={classes} teachers={teachers} 
              loads={teachingLoads} updateMasterData={updateMasterData}
              daysPerWeek={daysPerWeek} periodsPerDay={periodsPerDay}
              isReadOnly={isReadOnly}
              loading={loadingData}
            />
          )}
          {activeTab === 'otomatisasi' && (
            <OtomatisasiPanel 
              classes={classes} teachers={teachers} loads={teachingLoads}
              daysPerWeek={daysPerWeek} periodsPerDay={periodsPerDay}
              isTestingMode={isTestingMode}
              isReadOnly={isReadOnly}
              tenantId={tenantId}
              activeYearId={activeYearId}
              viewingYear={viewingYear}
              viewingSemester={viewingSemester}
              schoolProfile={schoolProfile}
              loadingMasterData={loadingData}
              savedRestArea={scheduleRestArea}
              onScheduleRestAreaSaved={setScheduleRestArea}
              updateMasterData={updateMasterData}
              break1AfterPeriod={break1AfterPeriod}
              break2AfterPeriod={break2AfterPeriod}
              breakCount={breakCount}
              fridayBreak1AfterPeriod={fridayBreak1AfterPeriod}
              fridayBreak2AfterPeriod={fridayBreak2AfterPeriod}
              fridayBreakCount={fridayBreakCount}
              startTime={startTime} periodDuration={periodDuration} breakDuration={breakDuration}
              fridayStartTime={fridayStartTime} fridayPeriodDuration={fridayPeriodDuration} fridayBreakDuration={fridayBreakDuration}
              specialTimeMode={specialTimeMode}
            />
          )}
          {activeTab === 'exam' && (
            <ExamManagementPanel 
              classes={classes} 
              teachers={teachers} 
              teachingLoads={teachingLoads} 
            />
          )}
          {activeTab === 'prota_verif' && <ProtaVerificationPanel isReadOnly={isReadOnly} />}
          {activeTab === 'ekskul_minat' && (
            <CurriculumExtracurricularTalentPanel
              teachers={teachers.map((t) => ({ uid: t.uid, name: t.name }))}
              isReadOnly={isReadOnly}
            />
          )}
          {activeTab === 'supervisi' && <SupervisorDashboardTab roleMode="curriculum" />}
          {activeTab === 'kb_kurikulum' && (
            <CurriculumKbPanel
              knownSubjects={Array.from(new Set(teachingLoads.map((l) => l.subject).filter(Boolean)))}
              isReadOnly={isReadOnly}
            />
          )}
          {activeTab === 'rollover' && <ScheduleRolloverPanel isReadOnly={isReadOnly} />}
        </div>
      </div>
    </div>
  );
}

// 0. PANEL STRUKTUR WAKTU
function StrukturWaktuPanel({ 
  startTime, periodDuration, breakCount, breakDuration, 
  break1AfterPeriod, break2AfterPeriod,
  fridayStartTime, fridayPeriodDuration, fridayBreakCount, fridayBreakDuration, fridayBreak1AfterPeriod, fridayBreak2AfterPeriod,
  specialTimeMode, periodsPerDay, updateMasterData, loading, isReadOnly
}: any) {
  const buildDefaultSpecial = (): SpecialTimeModeConfig => ({
    ...createRamadhanPreset({
      startTime, periodDuration, breakCount, breakDuration, break1AfterPeriod, break2AfterPeriod,
      fridayStartTime, fridayPeriodDuration, fridayBreakCount, fridayBreakDuration, fridayBreak1AfterPeriod, fridayBreak2AfterPeriod,
    }),
    mode: 'off',
  });

  const [localState, setLocalState] = useState({
    startTime, periodDuration, breakCount, breakDuration, break1AfterPeriod, break2AfterPeriod, fridayStartTime, fridayPeriodDuration, fridayBreakCount, fridayBreakDuration, fridayBreak1AfterPeriod, fridayBreak2AfterPeriod
  });
  const [localSpecial, setLocalSpecial] = useState<SpecialTimeModeConfig>(
    specialTimeMode ? { ...buildDefaultSpecial(), ...specialTimeMode } : buildDefaultSpecial()
  );

  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setLocalState({ startTime, periodDuration, breakCount, breakDuration, break1AfterPeriod, break2AfterPeriod, fridayStartTime, fridayPeriodDuration, fridayBreakCount, fridayBreakDuration, fridayBreak1AfterPeriod, fridayBreak2AfterPeriod });
  }, [startTime, periodDuration, breakCount, breakDuration, break1AfterPeriod, break2AfterPeriod, fridayStartTime, fridayPeriodDuration, fridayBreakCount, fridayBreakDuration, fridayBreak1AfterPeriod, fridayBreak2AfterPeriod]);

  useEffect(() => {
    setLocalSpecial(
      specialTimeMode ? { ...buildDefaultSpecial(), ...specialTimeMode } : buildDefaultSpecial()
    );
  }, [specialTimeMode]);

  const handleApplyRamadhanPreset = () => {
    const preset = createRamadhanPreset(localState);
    setLocalSpecial((prev) => ({
      ...preset,
      mode: prev.mode === 'off' ? 'date_range' : prev.mode,
      startDate: prev.startDate || '',
      endDate: prev.endDate || '',
    }));
  };

  const handleSave = async () => {
    if (localSpecial.mode === 'date_range') {
      if (!localSpecial.startDate || !localSpecial.endDate) {
        alert('Isi Tanggal Mulai dan Tanggal Selesai untuk aktivasi otomatis Mode Waktu Khusus.');
        return;
      }
      if (localSpecial.startDate > localSpecial.endDate) {
        alert('Tanggal Mulai tidak boleh lebih besar dari Tanggal Selesai.');
        return;
      }
    }
    setSaving(true);
    await updateMasterData({
      ...localState,
      specialTimeMode: localSpecial,
    });
    setSaving(false);
  };

  const effectivePreview = resolveEffectiveBellConfig({ ...localState, specialTimeMode: localSpecial });
  const forcedSpecialPreview = resolveEffectiveBellConfig(
    { ...localState, specialTimeMode: localSpecial },
    { forceMode: 'special' }
  );
  const samplePeriods = Number(periodsPerDay) || 8;
  const normalRegTimeline = buildDayBellTimeline(localState, { isFriday: false, periodsPerDay: samplePeriods });
  const specialRegTimeline = buildDayBellTimeline(forcedSpecialPreview.bell, { isFriday: false, periodsPerDay: samplePeriods });
  const normalFriTimeline = buildDayBellTimeline(localState, { isFriday: true, periodsPerDay: samplePeriods });
  const specialFriTimeline = buildDayBellTimeline(forcedSpecialPreview.bell, { isFriday: true, periodsPerDay: samplePeriods });

  if (loading) {
    return <div className="text-center py-10"><div className="animate-spin w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full mx-auto"></div></div>;
  }

  return (
    <div className="space-y-6">
      <div className="flex justify-between items-center mb-4">
        <h3 className="text-lg font-bold text-gray-900">Inisialisasi Jam Pelajaran</h3>
        <button 
          onClick={handleSave} disabled={saving || isReadOnly}
          className="bg-blue-600 text-white px-4 py-2 rounded-lg font-medium hover:bg-blue-700 disabled:opacity-50"
        >
          {saving ? 'Menyimpan...' : 'Simpan Pengaturan'}
        </button>
      </div>
      
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="bg-gray-50 p-5 rounded-xl border border-gray-200 space-y-4">
          <h4 className="font-semibold text-gray-800 border-b pb-2">Hari Reguler (Senin - Kamis & Sabtu)</h4>
          
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Jam Masuk Sekolah</label>
            <input 
              type="time" 
              value={localState.startTime} 
              onChange={(e) => setLocalState({ ...localState, startTime: e.target.value })}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 bg-white outline-none focus:border-blue-500"
            />
          </div>
          
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Durasi 1 Jam Pelajaran (Menit)</label>
            <input 
              type="number" min="15" max="120"
              value={localState.periodDuration} 
              onChange={(e) => setLocalState({ ...localState, periodDuration: Number(e.target.value) })}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 bg-white outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Jumlah Istirahat per Hari</label>
            <input 
              type="number" min="0" max="5"
              value={localState.breakCount} 
              onChange={(e) => setLocalState({ ...localState, breakCount: Number(e.target.value) })}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 bg-white outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Durasi per Istirahat (Menit)</label>
            <input 
              type="number" min="0" max="60"
              value={localState.breakDuration} 
              onChange={(e) => setLocalState({ ...localState, breakDuration: Number(e.target.value) })}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 bg-white outline-none focus:border-blue-500"
            />
          </div>

          {localState.breakCount > 0 && (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Letak Istirahat 1 (Setelah Jam Ke-)</label>
              <input 
                type="number" min="1" max="10"
                value={localState.break1AfterPeriod} 
                onChange={(e) => setLocalState({ ...localState, break1AfterPeriod: Number(e.target.value) })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 bg-white outline-none focus:border-blue-500"
              />
            </div>
          )}

          {localState.breakCount > 1 && (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Letak Istirahat 2 (Setelah Jam Ke-)</label>
              <input 
                type="number" min="1" max="10"
                value={localState.break2AfterPeriod} 
                onChange={(e) => setLocalState({ ...localState, break2AfterPeriod: Number(e.target.value) })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 bg-white outline-none focus:border-blue-500"
              />
            </div>
          )}
        </div>

        <div className="bg-blue-50 p-5 rounded-xl border border-blue-200 space-y-4">
          <h4 className="font-semibold text-blue-900 border-b border-blue-200 pb-2">Kondisi Khusus: Hari Jumat</h4>
          <p className="text-sm text-blue-700">Penyesuaian waktu untuk ibadah atau kegiatan khusus.</p>
          
          <div>
            <label className="block text-sm font-medium text-blue-900 mb-1">Jam Masuk Sekolah (Jumat)</label>
            <input 
              type="time" 
              value={localState.fridayStartTime} 
              onChange={(e) => setLocalState({ ...localState, fridayStartTime: e.target.value })}
              className="w-full border border-blue-300 rounded-lg px-3 py-2 bg-white outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-blue-900 mb-1">Jumlah Istirahat per Hari (Jumat)</label>
            <input 
              type="number" min="0" max="5"
              value={localState.fridayBreakCount ?? 2} 
              onChange={(e) => setLocalState({ ...localState, fridayBreakCount: Number(e.target.value) })}
              className="w-full border border-blue-300 rounded-lg px-3 py-2 bg-white outline-none focus:border-blue-500"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-blue-900 mb-1">Durasi per Istirahat (Menit) (Jumat)</label>
            <input 
              type="number" min="0" max="60"
              value={localState.fridayBreakDuration ?? 15} 
              onChange={(e) => setLocalState({ ...localState, fridayBreakDuration: Number(e.target.value) })}
              className="w-full border border-blue-300 rounded-lg px-3 py-2 bg-white outline-none focus:border-blue-500"
            />
          </div>
          {(localState.fridayBreakCount ?? 2) > 0 && (
            <div>
              <label className="block text-sm font-medium text-blue-900 mb-1">Letak Istirahat 1 (Setelah Jam Ke-) (Jumat)</label>
              <input 
                type="number" min="1" max="10"
                value={localState.fridayBreak1AfterPeriod ?? 4} 
                onChange={(e) => setLocalState({ ...localState, fridayBreak1AfterPeriod: Number(e.target.value) })}
                className="w-full border border-blue-300 rounded-lg px-3 py-2 bg-white outline-none focus:border-blue-500"
              />
            </div>
          )}
          {(localState.fridayBreakCount ?? 2) > 1 && (
            <div>
              <label className="block text-sm font-medium text-blue-900 mb-1">Letak Istirahat 2 (Setelah Jam Ke-) (Jumat)</label>
              <input 
                type="number" min="1" max="10"
                value={localState.fridayBreak2AfterPeriod ?? 6} 
                onChange={(e) => setLocalState({ ...localState, fridayBreak2AfterPeriod: Number(e.target.value) })}
                className="w-full border border-blue-300 rounded-lg px-3 py-2 bg-white outline-none focus:border-blue-500"
              />
            </div>
          )}
          <div>
            <label className="block text-sm font-medium text-blue-900 mb-1">Durasi 1 Jam Pelajaran Jumat (Menit)</label>
            <input 
              type="number" min="15" max="120"
              value={localState.fridayPeriodDuration} 
              onChange={(e) => setLocalState({ ...localState, fridayPeriodDuration: Number(e.target.value) })}
              className="w-full border border-blue-300 rounded-lg px-3 py-2 bg-white outline-none focus:border-blue-500"
            />
          </div>
        </div>
      </div>

      {/* Mode Waktu Khusus: Ramadhan / Pengurangan Durasi JP & Pergeseran Istirahat */}
      <div className="bg-emerald-50/60 p-5 rounded-xl border border-emerald-200 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-emerald-200 pb-3">
          <div className="flex items-start gap-2.5">
            <div className="p-2 rounded-lg bg-emerald-100 text-emerald-700 shrink-0">
              <Moon className="w-5 h-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="font-semibold text-emerald-950">Mode Waktu Khusus (Ramadhan / Pengurangan Jam)</h4>
                <span
                  className={`text-[11px] font-bold px-2.5 py-0.5 rounded-full ${
                    effectivePreview.isSpecialActive
                      ? 'bg-emerald-600 text-white'
                      : localSpecial.mode === 'date_range'
                        ? 'bg-amber-100 text-amber-800 border border-amber-200'
                        : 'bg-gray-200 text-gray-600'
                  }`}
                >
                  {effectivePreview.isSpecialActive
                    ? 'Aktif Hari Ini'
                    : localSpecial.mode === 'date_range'
                      ? 'Terjadwal Otomatis'
                      : 'Nonaktif'}
                </span>
              </div>
              <p className="text-xs text-emerald-800 mt-0.5">
                Jumlah JP per hari &amp; susunan jadwal utama tetap aman. Hanya mengurangi durasi menit per JP serta mengatur jam masuk &amp; letak/durasi istirahat.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isReadOnly}
            onClick={handleApplyRamadhanPreset}
            className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-white border border-emerald-300 text-emerald-800 hover:bg-emerald-100 transition-colors disabled:opacity-50"
          >
            Isi Preset Ramadhan
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-semibold text-emerald-950 mb-1">Status Aktivasi</label>
            <select
              value={localSpecial.mode}
              disabled={isReadOnly}
              onChange={(e) => setLocalSpecial({ ...localSpecial, mode: e.target.value as any })}
              className="w-full border border-emerald-300 rounded-lg px-3 py-2 text-sm bg-white outline-none focus:border-emerald-600"
            >
              <option value="off">Nonaktif (Gunakan Jam Normal)</option>
              <option value="date_range">Otomatis Sesuai Rentang Tanggal</option>
              <option value="manual">Aktifkan Manual Sekarang</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-emerald-950 mb-1">Nama Mode / Kejadian</label>
            <input
              type="text"
              disabled={isReadOnly}
              value={localSpecial.label}
              onChange={(e) => setLocalSpecial({ ...localSpecial, label: e.target.value })}
              placeholder="Contoh: Mode Ramadhan 1448 H"
              className="w-full border border-emerald-300 rounded-lg px-3 py-2 text-sm bg-white outline-none focus:border-emerald-600"
            />
          </div>

          {localSpecial.mode === 'date_range' ? (
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs font-semibold text-emerald-950 mb-1">Mulai Tanggal</label>
                <input
                  type="date"
                  disabled={isReadOnly}
                  value={localSpecial.startDate || ''}
                  onChange={(e) => setLocalSpecial({ ...localSpecial, startDate: e.target.value })}
                  className="w-full border border-emerald-300 rounded-lg px-2.5 py-2 text-xs bg-white outline-none focus:border-emerald-600"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-emerald-950 mb-1">Sampai Tanggal</label>
                <input
                  type="date"
                  disabled={isReadOnly}
                  value={localSpecial.endDate || ''}
                  onChange={(e) => setLocalSpecial({ ...localSpecial, endDate: e.target.value })}
                  className="w-full border border-emerald-300 rounded-lg px-2.5 py-2 text-xs bg-white outline-none focus:border-emerald-600"
                />
              </div>
            </div>
          ) : (
            <div className="flex items-end">
              <div className="w-full text-xs text-emerald-900 bg-white/80 border border-emerald-200 rounded-lg px-3 py-2">
                {localSpecial.mode === 'manual'
                  ? 'Mode ini langsung aktif di PDF Jadwal, Dashboard Guru, dan Dashboard Siswa hingga dinonaktifkan.'
                  : 'Pengaturan di bawah tetap tersimpan dan bisa dicetak lebih awal melalui Pratinjau Jadwal.'}
              </div>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {/* Special Regular Days */}
          <div className="bg-white p-4 rounded-xl border border-emerald-200 space-y-3">
            <h5 className="text-sm font-bold text-gray-800 border-b border-gray-100 pb-1.5">
              Hari Reguler Khusus (Senin - Kamis &amp; Sabtu)
            </h5>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Jam Masuk</label>
                <input
                  type="time"
                  disabled={isReadOnly}
                  value={localSpecial.startTime || localState.startTime}
                  onChange={(e) => setLocalSpecial({ ...localSpecial, startTime: e.target.value })}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Durasi 1 JP (Menit)</label>
                <input
                  type="number" min="10" max="120"
                  disabled={isReadOnly}
                  value={localSpecial.periodDuration ?? 30}
                  onChange={(e) => setLocalSpecial({ ...localSpecial, periodDuration: Number(e.target.value) })}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Jumlah Istirahat</label>
                <input
                  type="number" min="0" max="2"
                  disabled={isReadOnly}
                  value={localSpecial.breakCount ?? 1}
                  onChange={(e) => setLocalSpecial({ ...localSpecial, breakCount: Number(e.target.value) })}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Durasi Istirahat (Menit)</label>
                <input
                  type="number" min="0" max="60"
                  disabled={isReadOnly}
                  value={localSpecial.breakDuration ?? 10}
                  onChange={(e) => setLocalSpecial({ ...localSpecial, breakDuration: Number(e.target.value) })}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white"
                />
              </div>
              {(localSpecial.breakCount ?? 1) >= 1 && (
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Istirahat 1 (Setelah JP Ke-)</label>
                  <input
                    type="number" min="1" max="12"
                    disabled={isReadOnly}
                    value={localSpecial.break1AfterPeriod ?? 4}
                    onChange={(e) => setLocalSpecial({ ...localSpecial, break1AfterPeriod: Number(e.target.value) })}
                    className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white"
                  />
                </div>
              )}
              {(localSpecial.breakCount ?? 1) >= 2 && (
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Istirahat 2 (Setelah JP Ke-)</label>
                  <input
                    type="number" min="1" max="12"
                    disabled={isReadOnly}
                    value={localSpecial.break2AfterPeriod ?? 6}
                    onChange={(e) => setLocalSpecial({ ...localSpecial, break2AfterPeriod: Number(e.target.value) })}
                    className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white"
                  />
                </div>
              )}
            </div>
          </div>

          {/* Special Friday */}
          <div className="bg-white p-4 rounded-xl border border-emerald-200 space-y-3">
            <h5 className="text-sm font-bold text-blue-900 border-b border-gray-100 pb-1.5">
              Hari Jumat Khusus
            </h5>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Jam Masuk (Jumat)</label>
                <input
                  type="time"
                  disabled={isReadOnly}
                  value={localSpecial.fridayStartTime || localState.fridayStartTime}
                  onChange={(e) => setLocalSpecial({ ...localSpecial, fridayStartTime: e.target.value })}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Durasi 1 JP Jumat (Menit)</label>
                <input
                  type="number" min="10" max="120"
                  disabled={isReadOnly}
                  value={localSpecial.fridayPeriodDuration ?? 25}
                  onChange={(e) => setLocalSpecial({ ...localSpecial, fridayPeriodDuration: Number(e.target.value) })}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Jumlah Istirahat (Jumat)</label>
                <input
                  type="number" min="0" max="2"
                  disabled={isReadOnly}
                  value={localSpecial.fridayBreakCount ?? 1}
                  onChange={(e) => setLocalSpecial({ ...localSpecial, fridayBreakCount: Number(e.target.value) })}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Durasi Istirahat (Menit)</label>
                <input
                  type="number" min="0" max="60"
                  disabled={isReadOnly}
                  value={localSpecial.fridayBreakDuration ?? 10}
                  onChange={(e) => setLocalSpecial({ ...localSpecial, fridayBreakDuration: Number(e.target.value) })}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white"
                />
              </div>
              {(localSpecial.fridayBreakCount ?? 1) >= 1 && (
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Istirahat 1 (Setelah JP Ke-)</label>
                  <input
                    type="number" min="1" max="12"
                    disabled={isReadOnly}
                    value={localSpecial.fridayBreak1AfterPeriod ?? 4}
                    onChange={(e) => setLocalSpecial({ ...localSpecial, fridayBreak1AfterPeriod: Number(e.target.value) })}
                    className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white"
                  />
                </div>
              )}
              {(localSpecial.fridayBreakCount ?? 1) >= 2 && (
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Istirahat 2 (Setelah JP Ke-)</label>
                  <input
                    type="number" min="1" max="12"
                    disabled={isReadOnly}
                    value={localSpecial.fridayBreak2AfterPeriod ?? 6}
                    onChange={(e) => setLocalSpecial({ ...localSpecial, fridayBreak2AfterPeriod: Number(e.target.value) })}
                    className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white"
                  />
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Live Dismissal Comparison Preview */}
        <div className="bg-white/90 border border-emerald-200 rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-950">
          <div className="font-semibold flex items-center gap-1.5">
            <Clock className="w-4 h-4 text-emerald-600" />
            <span>Estimasi Jam Pulang ({samplePeriods} JP):</span>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <span>
              Reguler: <span className="text-gray-500 line-through">{normalRegTimeline.endTime}</span>{' '}
              <strong className="text-emerald-700">{specialRegTimeline.endTime}</strong>
            </span>
            <span>
              Jumat: <span className="text-gray-500 line-through">{normalFriTimeline.endTime}</span>{' '}
              <strong className="text-emerald-700">{specialFriTimeline.endTime}</strong>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

// 1. PANEL PARAMETER MASTER
function ParameterMasterPanel({
  days, periods, classes, homeroomTeachers, piketTeachers, teachers,
  teachingLoads, isTestingMode, isReadOnly, tenantId, activeYearId, vUsers, setVUsers, vSchedules, setVSchedules,
  updateMasterData, loading
}: any) {
  const [newClass, setNewClass] = useState('');
  const [selectedHomeroomTeacher, setSelectedHomeroomTeacher] = useState('');
  
  const [editingClass, setEditingClass] = useState<string | null>(null);
  const [editClassName, setEditClassName] = useState('');
  const [editTeacher, setEditTeacher] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const addClass = (e: React.FormEvent) => {
    e.preventDefault();
    if(newClass.trim() && !classes.includes(newClass.trim())) {
      const clsName = newClass.trim();
      
      // Validation: 1 teacher = 1 class check
      if (selectedHomeroomTeacher) {
        const alreadyAssigned = homeroomTeachers?.find((ht: any) => ht.teacherId === selectedHomeroomTeacher);
        if (alreadyAssigned) {
          alert(`Guru tersebut sudah menjadi wali kelas untuk kelas ${alreadyAssigned.className}. Satu guru hanya boleh memegang satu kelas.`);
          return;
        }
      }

      const newClasses = [...classes, clsName];
      const updates: any = { classes: newClasses };
      
      if (selectedHomeroomTeacher) {
        const teacher = teachers.find((t: any) => t.uid === selectedHomeroomTeacher);
        if (teacher) {
          const newHTs = [...(homeroomTeachers || []), { className: clsName, teacherId: teacher.uid, teacherName: teacher.name }];
          updates.homeroomTeachers = newHTs;
        }
      }
      
      updateMasterData(updates);
      setNewClass('');
      setSelectedHomeroomTeacher('');
    }
  };

  const removeClass = async (clsToRemove: string) => {
    if (isReadOnly) return;
    const affectedLoads = (teachingLoads || []).filter((l: any) => l.className === clsToRemove).length;
    let affectedStudents = 0;
    if (!isTestingMode) {
      try {
        const sRes = await getStudents(tenantId || undefined);
        if (sRes.isSuccess) {
          affectedStudents = (sRes.getValue() || []).filter((s: any) => s.className === clsToRemove).length;
        }
      } catch {
        // ignore
      }
    }
    const warningParts: string[] = [];
    if (affectedStudents > 0) warningParts.push(`${affectedStudents} siswa masih terdaftar di kelas ini`);
    if (affectedLoads > 0) warningParts.push(`${affectedLoads} entri beban mengajar akan ikut dihapus`);
    const warningMsg =
      warningParts.length > 0
        ? `PERINGATAN untuk Kelas "${clsToRemove}":\n- ${warningParts.join('\n- ')}\n\nTetap hapus kelas ini?`
        : `Yakin ingin menghapus kelas "${clsToRemove}"?`;
    if (!window.confirm(warningMsg)) return;

    const newClasses = classes.filter((c: string) => c !== clsToRemove);
    const updates: any = { classes: newClasses };
    if (homeroomTeachers) {
      updates.homeroomTeachers = homeroomTeachers.filter((ht: any) => ht.className !== clsToRemove);
    }
    if (affectedLoads > 0 && Array.isArray(teachingLoads)) {
      updates.teachingLoads = cleanupOrphanCombinedGroups(
        teachingLoads.filter((l: any) => l.className !== clsToRemove)
      );
    }
    updateMasterData(updates);
  };

  const saveEditClass = async (oldName: string) => {
    const trimmedName = editClassName.trim();
    if (!trimmedName) {
      alert('Nama kelas tidak boleh kosong.');
      return;
    }

    const isDuplicate = classes.some(
      (c: string) => c !== oldName && c.toLowerCase() === trimmedName.toLowerCase()
    );
    if (isDuplicate) {
      alert(`Kelas "${trimmedName}" sudah ada. Gunakan nama kelas lain.`);
      return;
    }

    // Check if new teacher is already assigned to another class
    if (editTeacher) {
      const alreadyAssigned = homeroomTeachers?.find(
        (ht: any) => ht.teacherId === editTeacher && ht.className !== oldName
      );
      if (alreadyAssigned) {
        alert(`Guru tersebut sudah menjadi wali kelas untuk kelas ${alreadyAssigned.className}.`);
        return;
      }
    }

    setSavingEdit(true);
    try {
      const isRenamed = trimmedName !== oldName;
      const newClasses = isRenamed
        ? classes.map((c: string) => (c === oldName ? trimmedName : c))
        : classes;

      let newHTs = [...(homeroomTeachers || [])].filter(
        (h: any) => h.className !== oldName && h.className !== trimmedName
      );
      if (editTeacher) {
        const teacher = teachers.find((t: any) => t.uid === editTeacher);
        if (teacher) {
          newHTs.push({ className: trimmedName, teacherId: teacher.uid, teacherName: teacher.name });
        }
      }

      const updates: any = {
        classes: newClasses,
        homeroomTeachers: newHTs,
      };

      if (isRenamed && Array.isArray(teachingLoads) && teachingLoads.length > 0) {
        updates.teachingLoads = teachingLoads.map((l: any) => {
          const updated = { ...l };
          if (updated.className === oldName) updated.className = trimmedName;
          if (updated.class === oldName) updated.class = trimmedName;
          return updated;
        });
      }

      await updateMasterData(updates);

      // Sync existing students & schedules if the class name changed
      if (isRenamed) {
        if (isTestingMode) {
          if (Array.isArray(vUsers) && setVUsers) {
            setVUsers(vUsers.map((u: any) => (u.className === oldName ? { ...u, className: trimmedName } : u)));
          }
          if (Array.isArray(vSchedules) && setVSchedules) {
            setVSchedules(vSchedules.map((s: any) => (s.className === oldName ? { ...s, className: trimmedName } : s)));
          }
        } else {
          try {
            const studentsRes = await getStudents(tenantId || undefined);
            if (studentsRes.isSuccess) {
              const affectedStudents = (studentsRes.getValue() || []).filter(
                (s: any) => s.className === oldName && (s.uid || s.id)
              );
              const affectedUids = affectedStudents.map((s: any) => s.uid || s.id);
              const syncRes = await batchUpdateUsersClassName(affectedUids, trimmedName);
              if (syncRes.isFailure) {
                throw new Error(syncRes.getError());
              }
            }
          } catch (err) {
            console.warn('Failed to sync renamed class to students:', err);
          }

          try {
            const schedulesRes = await getSchedules(tenantId || undefined, activeYearId && activeYearId !== 'master' ? activeYearId : undefined);
            if (schedulesRes.isSuccess) {
              const allSchedules = schedulesRes.getValue() || [];
              if (allSchedules.some((s: any) => s.className === oldName)) {
                const updatedSchedules = allSchedules.map((s: any) =>
                  s.className === oldName ? { ...s, className: trimmedName } : s
                );
                await replaceAllSchedules(updatedSchedules, {
                  tenantId: tenantId || undefined,
                  academicYearId: activeYearId && activeYearId !== 'master' ? activeYearId : undefined,
                });
              }
            }
          } catch (err) {
            console.warn('Failed to sync renamed class to schedules:', err);
          }
        }
      }

      setEditingClass(null);
      setEditClassName('');
    } finally {
      setSavingEdit(false);
    }
  };

  const localPiket = piketTeachers || [];

  if (loading) {
    return <div className="text-center py-10"><div className="animate-spin w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full mx-auto"></div></div>;
  }

  return (
    <div className="space-y-8">
      <div>
        <h3 className="text-lg font-bold text-gray-900 mb-4">Parameter Waktu Efektif</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="bg-gray-50 p-4 rounded-xl border border-gray-200">
            <label className="block text-sm font-medium text-gray-700 mb-2">Jumlah Hari Efektif / Minggu</label>
            <select 
              value={days} onChange={(e) => updateMasterData({ daysPerWeek: Number(e.target.value) })}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 bg-white"
            >
              <option value={5}>5 Hari (Senin - Jumat)</option>
              <option value={6}>6 Hari (Senin - Sabtu)</option>
            </select>
          </div>
          <div className="bg-gray-50 p-4 rounded-xl border border-gray-200">
            <label className="block text-sm font-medium text-gray-700 mb-2">Maksimal Jam Pelajaran / Hari</label>
            <input 
              type="number" min="1" max="12"
              value={periods} onChange={(e) => updateMasterData({ periodsPerDay: Number(e.target.value) })}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 bg-white"
            />
          </div>
        </div>
      </div>

      <div className="bg-orange-50 p-5 rounded-xl border border-orange-200">
        <h4 className="font-semibold text-orange-900 border-b border-orange-200 pb-2 mb-4">Penugasan Guru Piket Harian</h4>
        <p className="text-sm text-orange-800 mb-4">Atur guru piket untuk setiap harinya (Senin–Sabtu). Terhubung langsung dengan papan rotasi Guru Piket &amp; Ringkasan Hari Ini di Role Guru.</p>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {[0, 1, 2, 3, 4, 5].map(dayIdx => {
            const dayNames = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
            if (dayIdx >= days) return null;
            
            const currentAssignment = localPiket.find((p: any) => Number(p.dayIndex) === dayIdx);
            return (
              <div key={dayIdx} className="bg-white p-3 rounded border border-orange-200">
                <label className="block text-sm font-medium text-orange-900 mb-2">{dayNames[dayIdx]}</label>
                <select
                  disabled={isReadOnly}
                  value={currentAssignment?.teacherId || ''}
                  onChange={(e) => {
                    const tId = e.target.value;
                    const teacher = teachers?.find((t: any) => t.uid === tId);
                    let newPiket = localPiket.filter((p: any) => Number(p.dayIndex) !== dayIdx);
                    if (tId && teacher) {
                      newPiket.push({ dayIndex: dayIdx, teacherId: tId, teacherName: teacher.name });
                    }
                    updateMasterData({ piketTeachers: newPiket });
                  }}
                  className="w-full border border-orange-300 rounded px-2 py-1 bg-white text-sm disabled:opacity-60"
                >
                  <option value="">-- Pilih Guru Piket --</option>
                  {teachers?.map((t: any) => (
                    <option key={t.uid} value={t.uid}>{t.name}</option>
                  ))}
                </select>
              </div>
            );
          })}
        </div>
      </div>

      <div>
        <h3 className="text-lg font-bold text-gray-900 mb-4">Daftar Kelas (Ruang)</h3>
        <form onSubmit={addClass} className="flex flex-col md:flex-row space-y-3 md:space-y-0 md:space-x-3 mb-4">
          <input 
            type="text" value={newClass} onChange={(e) => setNewClass(e.target.value)}
            placeholder="Masukkan nama kelas (Contoh: X-A)" 
            className="flex-1 border border-gray-300 rounded-lg px-4 py-2" required
          />
          <select
            value={selectedHomeroomTeacher}
            onChange={(e) => setSelectedHomeroomTeacher(e.target.value)}
            className="flex-1 border border-gray-300 rounded-lg px-4 py-2 bg-white"
          >
            <option value="">-- Pilih Wali Kelas (Opsional) --</option>
            {teachers.map((t: any) => (
              <option key={t.uid} value={t.uid}>{t.name}</option>
            ))}
          </select>
          <button type="submit" className="bg-blue-600 text-white px-4 py-2 rounded-lg font-medium hover:bg-blue-700 flex items-center justify-center md:justify-start">
            <Plus className="w-4 h-4 mr-2" /> Tambah Kelas
          </button>
        </form>

        {classes.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {classes.map((cls: string, idx: number) => {
              const ht = homeroomTeachers?.find((h: any) => h.className === cls);
              const isEditing = editingClass === cls;
              return (
              <div key={idx} className="bg-white border border-gray-200 rounded-lg p-4 shadow-sm flex flex-col relative group">
                <div className="flex justify-between items-start mb-2">
                  {!isEditing ? (
                    <span className="font-bold text-gray-900 text-lg">{cls}</span>
                  ) : (
                    <span className="text-xs font-semibold text-blue-600 uppercase tracking-wide">Edit Kelas</span>
                  )}
                  <div className="flex space-x-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingClass(cls);
                        setEditClassName(cls);
                        setEditTeacher(ht?.teacherId || '');
                      }}
                      className="text-gray-500 hover:bg-gray-100 p-1 rounded transition-colors"
                      title="Edit nama kelas & wali kelas"
                    >
                      <Edit2 className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => removeClass(cls)}
                      className="text-red-500 hover:bg-red-50 p-1 rounded transition-colors"
                      title="Hapus kelas"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
                
                {isEditing ? (
                  <div className="mt-1 flex flex-col space-y-2.5">
                    <div>
                      <label className="block text-xs font-medium text-gray-500 mb-1">Nama Kelas</label>
                      <input
                        type="text"
                        value={editClassName}
                        onChange={(e) => setEditClassName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            saveEditClass(cls);
                          } else if (e.key === 'Escape') {
                            setEditingClass(null);
                            setEditClassName('');
                          }
                        }}
                        autoFocus
                        placeholder="Contoh: XI-IPA-1"
                        className="w-full border border-blue-300 rounded px-2.5 py-1.5 text-sm font-semibold text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-500 mb-1">Wali Kelas</label>
                      <select
                        value={editTeacher}
                        onChange={(e) => setEditTeacher(e.target.value)}
                        className="w-full border border-gray-300 rounded text-sm px-2 py-1.5 bg-white"
                      >
                        <option value="">-- Pilih Wali Kelas --</option>
                        {teachers.map((t: any) => (
                          <option key={t.uid} value={t.uid}>{t.name}</option>
                        ))}
                      </select>
                    </div>
                    <div className="flex space-x-2 pt-1">
                      <button
                        type="button"
                        disabled={savingEdit}
                        onClick={() => saveEditClass(cls)}
                        className="bg-blue-600 text-white text-xs font-semibold px-3 py-1.5 rounded hover:bg-blue-700 disabled:opacity-50"
                      >
                        {savingEdit ? 'Menyimpan...' : 'Simpan'}
                      </button>
                      <button
                        type="button"
                        disabled={savingEdit}
                        onClick={() => {
                          setEditingClass(null);
                          setEditClassName('');
                        }}
                        className="bg-gray-200 text-gray-700 text-xs font-semibold px-3 py-1.5 rounded hover:bg-gray-300 disabled:opacity-50"
                      >
                        Batal
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="text-sm text-gray-600 mt-1">
                    <span className="block font-medium text-xs text-gray-400 mb-1">Wali Kelas:</span>
                    {ht ? <span className="text-blue-700 font-medium">{ht.teacherName}</span> : <span className="italic text-gray-400">Belum diatur</span>}
                  </div>
                )}
              </div>
            )})}
          </div>
        ) : (
          <div className="text-center py-8 bg-gray-50 rounded-xl border border-dashed border-gray-300">
            <p className="text-gray-500">Belum ada kelas yang didaftarkan.</p>
          </div>
        )}
      </div>
    </div>
  );
}

// 2. PANEL KETERSEDIAAN GURU (TIME-OFF)
function KetersediaanGuruPanel({ 
  teachers, setTeachers, loading, daysPerWeek, periodsPerDay, isTestingMode, isReadOnly, tenantId, teachingLoads,
  startTime, periodDuration, breakCount, breakDuration, break1AfterPeriod, break2AfterPeriod, fridayStartTime, fridayPeriodDuration,
  fridayBreakCount, fridayBreakDuration, fridayBreak1AfterPeriod, fridayBreak2AfterPeriod,
  specialTimeMode, isTimeOffSubmissionOpen, updateMasterData
}: any) {
  const [editingTeacher, setEditingTeacher] = useState<Teacher | null>(null);
  const [tempMaxHours, setTempMaxHours] = useState(24);
  const [tempTimeOff, setTempTimeOff] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [showVirtualTeacherModal, setShowVirtualTeacherModal] = useState(false);
  const [virtualTeacherName, setVirtualTeacherName] = useState('');
  const [addingVirtualTeacher, setAddingVirtualTeacher] = useState(false);

  const handleAddVirtualTeacher = async () => {
    if (!virtualTeacherName.trim()) {
      alert("Nama guru wajib diisi.");
      return;
    }
    setAddingVirtualTeacher(true);
    try {
      const uid = "virtual_" + Date.now();
      const newTeacher = {
        uid,
        name: virtualTeacherName.trim().toUpperCase(),
        role: 'teacher',
        isVirtual: true,
        ...(tenantId ? { tenantId } : {}),
        maxHours: 24,
        timeOff: [],
        createdAt: Date.now()
      };
      
      if (!isTestingMode) {
        const res = await createUser(uid, newTeacher);
        if (res.isFailure) throw new Error(res.getError());
      }
      
      setTeachers([...teachers, newTeacher]);
      setShowVirtualTeacherModal(false);
      setVirtualTeacherName('');
    } catch (error) {
      console.error("Error adding virtual teacher", error);
      alert("Terjadi kesalahan saat menambahkan guru.");
    } finally {
      setAddingVirtualTeacher(false);
    }
  };

  const handleDeleteVirtualTeacher = async (teacher: Teacher) => {
    if (isReadOnly || !teacher.isVirtual) return;
    const assignedLoads = (teachingLoads || []).filter((l: any) => l.teacherId === teacher.uid).length;
    if (assignedLoads > 0) {
      alert(`Guru virtual "${teacher.name}" masih memiliki ${assignedLoads} entri beban mengajar. Hapus beban mengajarnya terlebih dahulu.`);
      return;
    }
    if (!window.confirm(`Hapus guru virtual "${teacher.name}"?`)) return;
    try {
      if (!isTestingMode) {
        await deleteDoc(doc(db, 'users', teacher.uid));
      }
      setTeachers(teachers.filter((t: Teacher) => t.uid !== teacher.uid));
    } catch (err) {
      console.error('Failed deleting virtual teacher:', err);
      alert('Gagal menghapus guru virtual.');
    }
  };

  const days = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'].slice(0, daysPerWeek);

  const effectiveBell = resolveEffectiveBellConfig({
    startTime, periodDuration, breakCount, breakDuration, break1AfterPeriod, break2AfterPeriod,
    fridayStartTime, fridayPeriodDuration, fridayBreakCount, fridayBreakDuration, fridayBreak1AfterPeriod, fridayBreak2AfterPeriod,
    specialTimeMode,
  });

  const getTimeRange = (dayName: string, periodIdx: number) =>
    getPeriodClockRange(effectiveBell.bell, {
      isFriday: dayName === 'Jumat',
      startPeriodIndex: periodIdx,
    });

  const openEditor = (teacher: Teacher) => {
    setEditingTeacher(teacher);
    setTempMaxHours(teacher.maxHours);
    setTempTimeOff([...teacher.timeOff]);
  };

  const toggleTimeOff = (dayIdx: number, periodIdx: number) => {
    const key = `${dayIdx}-${periodIdx}`;
    if (tempTimeOff.includes(key)) {
      setTempTimeOff(tempTimeOff.filter(k => k !== key));
    } else {
      setTempTimeOff([...tempTimeOff, key]);
    }
  };

  const saveConfig = async () => {
    if(!editingTeacher) return;
    setSaving(true);
    try {
      if (!isTestingMode) {
        const res = await updateUser(editingTeacher.uid, { maxHours: tempMaxHours, timeOff: tempTimeOff });
        if (res.isFailure) throw new Error(res.getError());
      }
      setTeachers(teachers.map((t: Teacher) => 
        t.uid === editingTeacher.uid ? { ...t, maxHours: tempMaxHours, timeOff: tempTimeOff } : t
      ));
      setEditingTeacher(null);
    } catch (error) {
      console.error(error);
      alert("Gagal menyimpan ke database.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 mb-4">
        <div>
          <h3 className="text-lg font-bold text-gray-900">Konfigurasi Ketersediaan Guru</h3>
          <p className="text-sm text-gray-500">Atur ketersediaan waktu dan batasan jam mengajar guru.</p>
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          <button 
            onClick={() => setShowVirtualTeacherModal(true)}
            className="flex items-center px-3 py-2 bg-blue-50 text-blue-700 rounded-lg text-sm font-medium hover:bg-blue-100 transition-colors"
          >
            <UserCircle className="w-4 h-4 mr-1.5" />
            Tambah Guru (Virtual)
          </button>
          <div className="bg-white border border-gray-200 rounded-lg p-3 flex items-center space-x-4 shadow-sm">
          <div>
            <p className="text-sm font-semibold text-gray-800">Buka Akses Pengisian (Mandiri)</p>
            <p className="text-xs text-gray-500">Guru dapat mengisi Time-Off di dashboard mereka.</p>
          </div>
          <button
            onClick={() => updateMasterData({ isTimeOffSubmissionOpen: !isTimeOffSubmissionOpen })}
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
              isTimeOffSubmissionOpen ? 'bg-blue-600' : 'bg-gray-300'
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                isTimeOffSubmissionOpen ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="text-center py-10"><div className="animate-spin w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full mx-auto"></div></div>
      ) : teachers.length > 0 ? (
        <div className="overflow-x-auto bg-white border border-gray-200 rounded-xl">
          <table className="w-full text-left text-sm">
            <thead className="bg-gray-50 border-b border-gray-200">
              <tr>
                <th className="px-4 py-3 font-semibold text-gray-600">Nama Guru</th>
                <th className="px-4 py-3 font-semibold text-gray-600 text-center">Maks Jam/Minggu</th>
                <th className="px-4 py-3 font-semibold text-gray-600 text-center">Titik Jam Diblokir</th>
                <th className="px-4 py-3 font-semibold text-gray-600 text-right">Aksi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {teachers.map((t: Teacher) => (
                <tr key={t.uid} className="hover:bg-gray-50">
                  <td className="px-4 py-3 font-medium text-gray-900">{t.name}</td>
                  <td className="px-4 py-3 text-center">{t.maxHours} Jam</td>
                  <td className="px-4 py-3 text-center">
                    {t.timeOff.length > 0 ? (
                      <span className="bg-red-100 text-red-700 px-2 py-1 rounded text-xs font-bold">{t.timeOff.length} Titik</span>
                    ) : (
                      <span className="text-gray-400 text-xs">Kosong (Bebas)</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right space-x-2">
                    <button
                      disabled={isReadOnly}
                      onClick={() => openEditor(t)}
                      className="text-blue-600 hover:text-blue-800 bg-blue-50 px-3 py-1.5 rounded-lg font-medium inline-flex items-center disabled:opacity-50"
                    >
                      <Edit className="w-4 h-4 mr-1" /> Atur Time-Off
                    </button>
                    {t.isVirtual && !isReadOnly && (
                      <button
                        type="button"
                        onClick={() => handleDeleteVirtualTeacher(t)}
                        className="text-red-600 hover:text-red-800 bg-red-50 px-2.5 py-1.5 rounded-lg font-medium inline-flex items-center"
                        title="Hapus guru virtual"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="text-center py-12 bg-gray-50 rounded-xl border border-dashed border-gray-300">
          <Clock className="w-10 h-10 text-gray-400 mx-auto mb-2" />
          <p className="text-gray-500 font-medium">Belum ada akun Guru yang terdaftar di sistem.</p>
          <button 
            onClick={() => setShowVirtualTeacherModal(true)}
            className="mt-4 flex items-center px-4 py-2 mx-auto bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 transition-colors"
          >
            <UserCircle className="w-4 h-4 mr-1.5" />
            Tambah Guru Secara Manual
          </button>
        </div>
      )}

      {/* Modal Tambah Guru Virtual */}
      {showVirtualTeacherModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl shadow-xl max-w-md w-full overflow-hidden">
            <div className="p-6 border-b border-gray-100 flex justify-between items-center">
              <h3 className="text-lg font-bold text-gray-900">Tambah Guru Virtual</h3>
              <button onClick={() => setShowVirtualTeacherModal(false)} className="text-gray-400 hover:text-gray-600">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <div className="bg-blue-50 p-3 rounded-lg flex items-start text-sm text-blue-800">
                <AlertCircle className="w-5 h-5 mr-2 flex-shrink-0 mt-0.5" />
                <p>Fitur ini digunakan jika ada guru yang belum mendaftar, namun Admin/Kurikulum ingin mendaftarkan namanya ke dalam sistem agar bisa dijadwalkan.</p>
              </div>
              
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Nama Lengkap Guru</label>
                <input 
                  type="text"
                  value={virtualTeacherName}
                  onChange={(e) => setVirtualTeacherName(e.target.value)}
                  placeholder="Contoh: BUDI SANTOSO, S.Pd"
                  className="w-full uppercase border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
                />
              </div>
            </div>
            <div className="p-4 border-t border-gray-100 bg-gray-50 flex justify-end space-x-3">
              <button 
                onClick={() => setShowVirtualTeacherModal(false)}
                className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50"
              >
                Batal
              </button>
              <button 
                onClick={handleAddVirtualTeacher}
                disabled={!virtualTeacherName.trim() || addingVirtualTeacher}
                className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 flex items-center"
              >
                {addingVirtualTeacher ? 'Menyimpan...' : 'Simpan Guru'}
              </button>
            </div>
          </div>
        </div>
      )}

      {editingTeacher && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl p-6 w-full max-w-4xl max-h-[90vh] overflow-y-auto shadow-2xl">
            <h3 className="text-xl font-bold text-gray-900 mb-1">Atur Ketersediaan: {editingTeacher.name}</h3>
            <p className="text-sm text-gray-500 mb-6">Tentukan jam maksimal dan blokir jadwal di mana guru tidak bisa mengajar (Time-Off).</p>
            
            <div className="mb-6">
              <label className="block text-sm font-bold text-gray-700 mb-2">Maksimal Jam Mengajar / Minggu</label>
              <input 
                type="number" min="1" value={tempMaxHours} onChange={e => setTempMaxHours(Number(e.target.value))}
                className="border border-gray-300 rounded-lg px-3 py-2 w-32 outline-none focus:border-blue-500"
              />
            </div>

            <div className="mb-6">
              <label className="block text-sm font-bold text-gray-700 mb-2">Peta Ketersediaan (Grid Time-Off)</label>
              <p className="text-xs text-gray-500 mb-3">Klik kotak untuk memblokir jadwal (Warna merah = Guru tidak bisa mengajar).</p>
              <div className="overflow-x-auto border border-gray-200 rounded-lg">
                <table className="w-full text-center text-sm">
                  <thead className="bg-gray-100 border-b border-gray-200">
                    <tr>
                      <th className="py-2 border-r border-gray-200 font-semibold w-24 text-gray-600">Jam Ke-</th>
                      {days.map(d => <th key={d} className="py-2 border-r border-gray-200 font-semibold text-gray-600">{d}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {Array.from({ length: periodsPerDay }).map((_, periodIdx) => (
                      <tr key={periodIdx} className="border-b border-gray-200">
                        <td className="py-2 px-1 border-r border-gray-200 font-medium bg-gray-50 align-top">
                          <div className="flex flex-col items-center justify-center space-y-1 h-full pt-1">
                            <span>Jam {periodIdx + 1}</span>
                            <span className="text-[11px] text-blue-600 font-bold tracking-tight">{getTimeRange('Senin', periodIdx)}</span>
                          </div>
                        </td>
                        {days.map((dayName, dayIdx) => {
                          const isOff = tempTimeOff.includes(`${dayIdx}-${periodIdx}`);
                          
                          return (
                            <td 
                              key={dayIdx} 
                              onClick={() => toggleTimeOff(dayIdx, periodIdx)}
                              className={`border-r border-gray-200 cursor-pointer transition-colors p-1 align-top ${isOff ? 'bg-red-50 hover:bg-red-100' : 'bg-white hover:bg-gray-50'}`}
                            >
                              <div className="flex flex-col space-y-1 h-full">
                                {dayName === 'Jumat' && (
                                  <span className="text-[10px] text-gray-500 font-mono tracking-tighter">{getTimeRange('Jumat', periodIdx)}</span>
                                )}
                                <div className={`w-full h-12 rounded flex flex-col items-center justify-center transition-all ${isOff ? 'bg-red-500 text-white shadow-inner scale-95' : 'border border-gray-200 text-gray-300'}`}>
                                  {isOff && <span className="text-xs font-bold">BLOKIR</span>}
                                </div>
                              </div>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="flex justify-end space-x-3 pt-4 border-t border-gray-100">
              <button onClick={() => setEditingTeacher(null)} className="px-4 py-2 border border-gray-300 text-gray-700 rounded-lg font-medium hover:bg-gray-50">
                Batal
              </button>
              <button onClick={saveConfig} disabled={saving} className="px-4 py-2 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 disabled:opacity-50 flex items-center">
                {saving ? 'Menyimpan...' : 'Simpan Ketersediaan'}
              </button>
            </div>
          </div>
          
      </div>
      )}
    </div>
  );
}

// 3. PANEL BEBAN MENGAJAR (TEACHING LOAD)
function BebanMengajarPanel({ classes, teachers, loads, updateMasterData, daysPerWeek = 6, periodsPerDay = 6, isReadOnly = false, loading }: any) {
  const [formData, setFormData] = useState({ className: '', subject: '', teacherId: '', hours: 2 });
  const [isCombinedMode, setIsCombinedMode] = useState(false);
  const [selectedClasses, setSelectedClasses] = useState<string[]>([]);
  const [combinedNote, setCombinedNote] = useState('');
  const [selectedLoadIds, setSelectedLoadIds] = useState<string[]>([]);
  const [filterClass, setFilterClass] = useState('');
  const [filterTeacher, setFilterTeacher] = useState('');

  const maxSlotsPerClass = Math.max(1, Number(daysPerWeek) * Number(periodsPerDay));

  const teacherLoadTotals: Record<string, number> = {};
  const classLoadTotals: Record<string, number> = {};
  const combinedGroupClasses: Record<string, string[]> = {};
  (loads || []).forEach((l: TeachingLoad) => {
    teacherLoadTotals[l.teacherId] = (teacherLoadTotals[l.teacherId] || 0) + Number(l.hours || 0);
    classLoadTotals[l.className] = (classLoadTotals[l.className] || 0) + Number(l.hours || 0);
    if (l.combinedGroupId) {
      if (!combinedGroupClasses[l.combinedGroupId]) combinedGroupClasses[l.combinedGroupId] = [];
      if (!combinedGroupClasses[l.combinedGroupId].includes(l.className)) {
        combinedGroupClasses[l.combinedGroupId].push(l.className);
      }
    }
  });

  const toggleClassSelection = (cls: string) => {
    setSelectedClasses((prev) =>
      prev.includes(cls) ? prev.filter((c) => c !== cls) : [...prev, cls]
    );
  };

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    if (isReadOnly) return;
    const cleanSubj = formData.subject.trim();
    if (!cleanSubj || !formData.teacherId || formData.hours <= 0) return;

    const targetClasses = isCombinedMode ? selectedClasses : (formData.className ? [formData.className] : []);
    if (isCombinedMode && targetClasses.length < 2) {
      alert('Untuk Kelas Gabungan, pilih minimal 2 kelas.');
      return;
    }
    if (targetClasses.length === 0) return;

    const dupClasses = targetClasses.filter((cls) =>
      loads.some(
        (l: TeachingLoad) =>
          l.className === cls &&
          l.subject.trim().toLowerCase() === cleanSubj.toLowerCase() &&
          l.teacherId === formData.teacherId
      )
    );
    if (dupClasses.length > 0) {
      alert(`Beban mengajar "${cleanSubj}" di kelas ${dupClasses.join(', ')} untuk guru ini sudah ada. Anda bisa langsung mengubah jam atau menggabungkannya pada daftar di bawah.`);
      return;
    }

    const teacherObj = teachers.find((t: Teacher) => t.uid === formData.teacherId);
    const nextTeacherHours = (teacherLoadTotals[formData.teacherId] || 0) + Number(formData.hours) * targetClasses.length;
    if (teacherObj && nextTeacherHours > (teacherObj.maxHours || 24)) {
      if (!window.confirm(`Peringatan: Total jam ${teacherObj.name} akan menjadi ${nextTeacherHours} JP (melebihi batas ${teacherObj.maxHours || 24} JP/minggu). Tetap tambahkan?`)) {
        return;
      }
    }

    const overCapClasses = targetClasses.filter(
      (cls) => (classLoadTotals[cls] || 0) + Number(formData.hours) > maxSlotsPerClass
    );
    if (overCapClasses.length > 0) {
      if (!window.confirm(`Peringatan: Total jam kelas ${overCapClasses.join(', ')} akan melebihi kapasitas ${maxSlotsPerClass} slot/minggu. Tetap tambahkan?`)) {
        return;
      }
    }

    const nowBase = Date.now();
    const cleanNote = combinedNote.trim();
    const groupId = isCombinedMode ? `comb-${nowBase}-${Math.random().toString(36).slice(2, 6)}` : undefined;

    const newEntries: TeachingLoad[] = targetClasses.map((cls, idx) => ({
      id: `${nowBase}-${idx}`,
      className: cls,
      subject: cleanSubj,
      teacherId: formData.teacherId,
      hours: Number(formData.hours),
      ...(groupId ? { combinedGroupId: groupId } : {}),
      ...(groupId && cleanNote ? { combinedNote: cleanNote } : {}),
    }));

    updateMasterData({ teachingLoads: [...loads, ...newEntries] });
    setFormData({ ...formData, subject: '', hours: 2 });
    if (isCombinedMode) {
      setSelectedClasses([]);
      setCombinedNote('');
    }
  };

  const handleInlineHoursChange = (loadId: string, newHours: number) => {
    if (isReadOnly || newHours < 1 || newHours > 20) return;
    updateMasterData({
      teachingLoads: loads.map((l: TeachingLoad) => (l.id === loadId ? { ...l, hours: newHours } : l)),
    });
  };

  const handleDeleteLoad = (loadId: string) => {
    if (isReadOnly) return;
    const nextLoads = cleanupOrphanCombinedGroups(loads.filter((l: TeachingLoad) => l.id !== loadId));
    setSelectedLoadIds((prev) => prev.filter((id) => id !== loadId));
    updateMasterData({ teachingLoads: nextLoads });
  };

  const handleUngroupLoad = (loadId: string) => {
    if (isReadOnly) return;
    const nextLoads = cleanupOrphanCombinedGroups(
      loads.map((l: TeachingLoad) => {
        if (l.id !== loadId) return l;
        const copy = { ...l };
        delete copy.combinedGroupId;
        delete copy.combinedNote;
        return copy;
      })
    );
    updateMasterData({ teachingLoads: nextLoads });
  };

  const handleEditGroupNote = (groupId: string, currentNote: string) => {
    if (isReadOnly) return;
    const nextNote = window.prompt('Keterangan Kelas Gabungan (opsional, mis. Gabung di Aula / Lab Seni):', currentNote || '');
    if (nextNote === null) return;
    const trimmed = nextNote.trim();
    updateMasterData({
      teachingLoads: loads.map((l: TeachingLoad) => {
        if (l.combinedGroupId !== groupId) return l;
        const copy = { ...l };
        if (trimmed) copy.combinedNote = trimmed;
        else delete copy.combinedNote;
        return copy;
      }),
    });
  };

  const selectedLoads = (loads || []).filter((l: TeachingLoad) => selectedLoadIds.includes(l.id));
  const canCombineSelected = (() => {
    if (selectedLoads.length < 2) return false;
    const first = selectedLoads[0];
    const distinctClasses = new Set(selectedLoads.map((l: TeachingLoad) => l.className.trim().toLowerCase()));
    if (distinctClasses.size < 2) return false;
    return selectedLoads.every(
      (l: TeachingLoad) =>
        l.teacherId === first.teacherId &&
        l.subject.trim().toLowerCase() === first.subject.trim().toLowerCase()
    );
  })();

  const handleCombineSelected = () => {
    if (isReadOnly || !canCombineSelected) return;
    const existingGroupId = selectedLoads.find((l: TeachingLoad) => l.combinedGroupId)?.combinedGroupId;
    const existingNote = selectedLoads.find((l: TeachingLoad) => l.combinedNote)?.combinedNote || '';
    const noteInput = window.prompt(
      `Tandai ${selectedLoads.map((l: TeachingLoad) => l.className).join(' + ')} (${selectedLoads[0].subject}) sebagai Kelas Gabungan.\n\nMasukkan keterangan opsional (mis. Ruang Aula / Keterbatasan Kelas):`,
      existingNote
    );
    if (noteInput === null) return;
    const cleanNote = noteInput.trim();
    const targetGroupId = existingGroupId || `comb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const idSet = new Set(selectedLoadIds);

    const nextLoads = cleanupOrphanCombinedGroups(
      loads.map((l: TeachingLoad) => {
        if (!idSet.has(l.id)) return l;
        const copy: TeachingLoad = { ...l, combinedGroupId: targetGroupId };
        if (cleanNote) copy.combinedNote = cleanNote;
        else delete copy.combinedNote;
        return copy;
      })
    );
    updateMasterData({ teachingLoads: nextLoads });
    setSelectedLoadIds([]);
  };

  const teacherNameById = new Map<string, string>(
    (teachers || []).map((t: Teacher) => [t.uid, t.name || ''])
  );
  const filteredLoads = [...(loads || [])]
    .filter((l: TeachingLoad) => {
      if (filterClass && l.className !== filterClass) return false;
      if (filterTeacher && l.teacherId !== filterTeacher) return false;
      return true;
    })
    .sort((a: TeachingLoad, b: TeachingLoad) => {
      const clsCmp = compareClassName(a.className, b.className, 'asc');
      if (clsCmp !== 0) return clsCmp;
      const subjCmp = compareTextId(a.subject, b.subject, 'asc');
      if (subjCmp !== 0) return subjCmp;
      return comparePersonName(
        teacherNameById.get(a.teacherId) || a.teacherId,
        teacherNameById.get(b.teacherId) || b.teacherId,
        'asc'
      );
    });

  if (loading) {
    return <div className="text-center py-10"><div className="animate-spin w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full mx-auto"></div></div>;
  }

  return (
    <div className="space-y-6">
      {/* Capacity Summary Strip */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="bg-white border border-gray-200 rounded-xl p-4">
          <div className="text-xs font-bold text-gray-700 uppercase tracking-wide mb-2">
            Kapasitas Slot per Kelas (Maks {maxSlotsPerClass} JP/mgg)
          </div>
          <div className="flex flex-wrap gap-2">
            {classes.map((cls: string) => {
              const used = classLoadTotals[cls] || 0;
              const over = used > maxSlotsPerClass;
              return (
                <span
                  key={cls}
                  className={`text-xs font-semibold px-2.5 py-1 rounded-full border ${
                    over
                      ? 'bg-red-50 text-red-700 border-red-200'
                      : used === maxSlotsPerClass
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : 'bg-slate-50 text-slate-700 border-slate-200'
                  }`}
                >
                  {cls}: {used}/{maxSlotsPerClass} JP {over ? '⚠' : ''}
                </span>
              );
            })}
          </div>
        </div>

        <div className="bg-white border border-gray-200 rounded-xl p-4">
          <div className="text-xs font-bold text-gray-700 uppercase tracking-wide mb-2">
            Beban Guru Aktif vs Maks Jam/Minggu
          </div>
          <div className="flex flex-wrap gap-2 max-h-24 overflow-y-auto">
            {teachers
              .filter((t: Teacher) => (teacherLoadTotals[t.uid] || 0) > 0)
              .map((t: Teacher) => {
                const used = teacherLoadTotals[t.uid] || 0;
                const over = used > (t.maxHours || 24);
                return (
                  <span
                    key={t.uid}
                    className={`text-xs font-semibold px-2.5 py-1 rounded-full border ${
                      over
                        ? 'bg-red-50 text-red-700 border-red-200'
                        : 'bg-blue-50 text-blue-700 border-blue-200'
                    }`}
                  >
                    {t.name}: {used}/{t.maxHours || 24} JP {over ? '⚠' : ''}
                  </span>
                );
              })}
            {Object.keys(teacherLoadTotals).length === 0 && (
              <span className="text-xs text-gray-400 italic">Belum ada beban guru tercatat.</span>
            )}
          </div>
        </div>
      </div>

      <div className="bg-blue-50/50 p-6 rounded-xl border border-blue-100 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <h3 className="text-lg font-bold text-gray-900">Tambah Beban Mengajar (Teaching Load)</h3>
          <label className="inline-flex items-center gap-2 text-sm font-semibold text-indigo-800 bg-indigo-50 border border-indigo-200 px-3 py-1.5 rounded-lg cursor-pointer select-none">
            <input
              type="checkbox"
              disabled={isReadOnly}
              checked={isCombinedMode}
              onChange={(e) => {
                setIsCombinedMode(e.target.checked);
                setSelectedClasses([]);
                setCombinedNote('');
              }}
              className="rounded border-indigo-300 text-indigo-600 focus:ring-indigo-500"
            />
            <Users className="w-4 h-4 text-indigo-600" />
            <span>Mode Kelas Gabungan (Mapel Umum / Ruang Terbatas)</span>
          </label>
        </div>

        <form onSubmit={handleAdd} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-5 gap-4 items-end">
            {!isCombinedMode && (
              <div className="space-y-1 md:col-span-1">
                <label className="text-sm font-medium text-gray-700">Kelas</label>
                <select disabled={isReadOnly} required value={formData.className} onChange={e => setFormData({...formData, className: e.target.value})} className="w-full border border-gray-300 rounded-lg px-3 py-2 bg-white disabled:opacity-60">
                  <option value="">Pilih...</option>
                  {classes.map((c: string) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
            )}
            <div className={`space-y-1 ${isCombinedMode ? 'md:col-span-2' : 'md:col-span-1'}`}>
              <label className="text-sm font-medium text-gray-700">Mata Pelajaran</label>
              <input disabled={isReadOnly} required type="text" value={formData.subject} onChange={e => setFormData({...formData, subject: e.target.value})} placeholder={isCombinedMode ? 'Misal: ASWAJA / Seni Budaya / PAI' : 'Misal: Fisika'} className="w-full border border-gray-300 rounded-lg px-3 py-2 bg-white disabled:opacity-60" />
            </div>
            <div className="space-y-1 md:col-span-2">
              <label className="text-sm font-medium text-gray-700">Guru Pengampu</label>
              <select disabled={isReadOnly} required value={formData.teacherId} onChange={e => setFormData({...formData, teacherId: e.target.value})} className="w-full border border-gray-300 rounded-lg px-3 py-2 bg-white disabled:opacity-60">
                <option value="">Pilih Guru...</option>
                {teachers.map((t: Teacher) => (
                  <option key={t.uid} value={t.uid}>
                    {t.name} ({teacherLoadTotals[t.uid] || 0}/{t.maxHours || 24} JP)
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1 md:col-span-1">
              <label className="text-sm font-medium text-gray-700">Jam/Mgg</label>
              <div className="flex space-x-2">
                <input disabled={isReadOnly} required type="number" min="1" max="20" value={formData.hours} onChange={e => setFormData({...formData, hours: Number(e.target.value)})} className="w-full border border-gray-300 rounded-lg px-3 py-2 bg-white disabled:opacity-60" />
                <button disabled={isReadOnly} type="submit" className="bg-green-600 text-white px-4 py-2 rounded-lg font-medium hover:bg-green-700 disabled:opacity-50">Add</button>
              </div>
            </div>
          </div>

          {isCombinedMode && (
            <div className="bg-indigo-50/70 border border-indigo-200 rounded-xl p-4 space-y-3">
              <div>
                <label className="text-xs font-bold text-indigo-900 uppercase tracking-wide block mb-2">
                  Pilih Minimal 2 Kelas yang Digabung ({selectedClasses.length} dipilih)
                </label>
                <div className="flex flex-wrap gap-2">
                  {classes.map((cls: string) => {
                    const active = selectedClasses.includes(cls);
                    return (
                      <button
                        key={cls}
                        type="button"
                        disabled={isReadOnly}
                        onClick={() => toggleClassSelection(cls)}
                        className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                          active
                            ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
                            : 'bg-white text-gray-700 border-gray-300 hover:border-indigo-400'
                        }`}
                      >
                        {active ? '✓ ' : ''}{cls}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-center">
                <div>
                  <label className="text-xs font-semibold text-indigo-900 block mb-1">
                    Keterangan Gabungan (Opsional)
                  </label>
                  <input
                    type="text"
                    disabled={isReadOnly}
                    value={combinedNote}
                    onChange={(e) => setCombinedNote(e.target.value)}
                    placeholder="Misal: Gabung di Aula / Keterbatasan Ruang Kelas"
                    className="w-full border border-indigo-200 rounded-lg px-3 py-1.5 text-sm bg-white disabled:opacity-60"
                  />
                </div>
                <p className="text-xs text-indigo-800 leading-relaxed">
                  Hitungan JP guru dan absensi tetap normal per rombel. Penanda <strong>Kelas Gabungan</strong> memberi tahu matriks jadwal &amp; generator otomatis bahwa guru ini diizinkan mengajar kelas-kelas tersebut pada hari &amp; jam yang sama.
                </p>
              </div>
            </div>
          )}
        </form>
      </div>

      <div>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
          <div>
            <h3 className="text-lg font-bold text-gray-900">Daftar Beban Mengajar ({filteredLoads.length})</h3>
            <p className="text-xs text-gray-500">Centang 2+ baris dengan Mapel &amp; Guru yang sama untuk menandainya sebagai Kelas Gabungan.</p>
          </div>
          <div className="flex flex-wrap gap-2 items-center">
            {selectedLoadIds.length > 0 && !isReadOnly && (
              <div className="flex items-center gap-2 bg-indigo-50 border border-indigo-200 px-3 py-1.5 rounded-lg">
                <span className="text-xs font-semibold text-indigo-900">{selectedLoadIds.length} dipilih</span>
                <button
                  type="button"
                  disabled={!canCombineSelected}
                  onClick={handleCombineSelected}
                  title={canCombineSelected ? 'Gabungkan baris terpilih' : 'Pilih minimal 2 kelas berbeda dengan Mata Pelajaran dan Guru yang sama'}
                  className="bg-indigo-600 text-white px-2.5 py-1 rounded text-xs font-bold hover:bg-indigo-700 disabled:opacity-40 inline-flex items-center gap-1"
                >
                  <Users className="w-3.5 h-3.5" />
                  Gabungkan
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedLoadIds([])}
                  className="text-xs text-indigo-700 hover:text-indigo-900 font-medium"
                >
                  Batal
                </button>
              </div>
            )}
            <select
              value={filterClass}
              onChange={(e) => setFilterClass(e.target.value)}
              className="border border-gray-300 rounded-lg px-3 py-1.5 text-xs bg-white outline-none focus:border-blue-500"
            >
              <option value="">Semua Kelas</option>
              {classes.map((c: string) => <option key={c} value={c}>Kelas {c}</option>)}
            </select>
            <select
              value={filterTeacher}
              onChange={(e) => setFilterTeacher(e.target.value)}
              className="border border-gray-300 rounded-lg px-3 py-1.5 text-xs bg-white outline-none focus:border-blue-500"
            >
              <option value="">Semua Guru</option>
              {teachers.map((t: Teacher) => <option key={t.uid} value={t.uid}>{t.name}</option>)}
            </select>
          </div>
        </div>
        {filteredLoads.length > 0 ? (
          <div className="overflow-x-auto bg-white border border-gray-200 rounded-xl">
            <table className="w-full text-left text-sm">
              <thead className="bg-gray-50 border-b border-gray-200">
                <tr>
                  {!isReadOnly && <th className="px-3 py-3 w-10 text-center font-semibold text-gray-500">Pilih</th>}
                  <th className="px-4 py-3 font-semibold text-gray-600">Kelas</th>
                  <th className="px-4 py-3 font-semibold text-gray-600">Mata Pelajaran</th>
                  <th className="px-4 py-3 font-semibold text-gray-600">Guru</th>
                  <th className="px-4 py-3 font-semibold text-gray-600 text-center">Jam/Minggu</th>
                  <th className="px-4 py-3 font-semibold text-gray-600 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {filteredLoads.map((load: TeachingLoad) => {
                  const isChecked = selectedLoadIds.includes(load.id);
                  const partners = load.combinedGroupId
                    ? (combinedGroupClasses[load.combinedGroupId] || []).filter((c) => c !== load.className)
                    : [];
                  return (
                  <tr key={load.id} className={`hover:bg-gray-50 ${load.combinedGroupId ? 'bg-indigo-50/20' : ''}`}>
                    {!isReadOnly && (
                      <td className="px-3 py-3 text-center">
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() =>
                            setSelectedLoadIds((prev) =>
                              prev.includes(load.id) ? prev.filter((id) => id !== load.id) : [...prev, load.id]
                            )
                          }
                          className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
                        />
                      </td>
                    )}
                    <td className="px-4 py-3 font-bold text-gray-900">
                      <div>{load.className}</div>
                      {load.combinedGroupId && partners.length > 0 && (
                        <div className="mt-1 inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 border border-indigo-200">
                          <Users className="w-3 h-3" />
                          <span>Gabung + {partners.join(', ')}</span>
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-gray-700">
                      <div className="font-medium">{load.subject}</div>
                      {load.combinedGroupId && load.combinedNote && (
                        <div className="text-xs text-indigo-700 italic mt-0.5">Ket: {load.combinedNote}</div>
                      )}
                    </td>
                    <td className="px-4 py-3 font-medium text-blue-700">{teachers.find((t: Teacher) => t.uid === load.teacherId)?.name || 'Unknown'}</td>
                    <td className="px-4 py-3 text-center">
                      <input
                        type="number"
                        min={1}
                        max={20}
                        disabled={isReadOnly}
                        value={load.hours}
                        onChange={(e) => handleInlineHoursChange(load.id, Number(e.target.value))}
                        className="w-16 text-center font-bold text-gray-700 border border-gray-200 rounded px-2 py-1 bg-white disabled:opacity-60"
                      />
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      {!isReadOnly && (
                        <div className="inline-flex items-center gap-1">
                          {load.combinedGroupId && (
                            <>
                              <button
                                type="button"
                                onClick={() => handleEditGroupNote(load.combinedGroupId!, load.combinedNote || '')}
                                title="Ubah Keterangan Gabungan"
                                className="text-indigo-600 hover:text-indigo-800 p-1"
                              >
                                <Edit2 className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleUngroupLoad(load.id)}
                                title="Lepas dari Kelas Gabungan"
                                className="text-amber-600 hover:text-amber-800 p-1"
                              >
                                <Unlink className="w-4 h-4" />
                              </button>
                            </>
                          )}
                          <button onClick={() => handleDeleteLoad(load.id)} title="Hapus Beban Mengajar" className="text-red-500 hover:text-red-700 p-1">
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="text-center py-10 bg-gray-50 rounded-xl border border-dashed border-gray-300 text-gray-500">
            Belum ada beban mengajar yang sesuai filter.
          </div>
        )}
      </div>
    </div>
  );
}

// 4. PANEL OTOMATISASI JADWAL
function OtomatisasiPanel({ classes, teachers, loads, daysPerWeek, periodsPerDay, isTestingMode, isReadOnly, tenantId, activeYearId, viewingYear, viewingSemester, schoolProfile, loadingMasterData, savedRestArea, onScheduleRestAreaSaved, updateMasterData, break1AfterPeriod, break2AfterPeriod, breakCount, fridayBreak1AfterPeriod, fridayBreak2AfterPeriod, fridayBreakCount, startTime, periodDuration, breakDuration, fridayStartTime, fridayPeriodDuration, fridayBreakDuration, specialTimeMode }: any) {
  const { vSchedules, setVSchedules } = useVirtualMode();
  const [status, setStatus] = useState<'idle' | 'loading' | 'success'>('idle');
  const [schedule, setSchedule] = useState<any[]>([]);
  const [scheduleLoaded, setScheduleLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [restAreaItems, setRestAreaItems] = useState<any[]>([]);
  const [draggedItem, setDraggedItem] = useState<any>(null);
  const [dragWarning, setDragWarning] = useState<string>('');
  const [dragInfo, setDragInfo] = useState<string>('');
  const [restAreaClassFilter, setRestAreaClassFilter] = useState<string>('ALL');
  const [printTimeMode, setPrintTimeMode] = useState<'auto' | 'normal' | 'special'>('auto');
  const hasUserEditedRef = useRef(false);
  const rawLoadedScheduleRef = useRef<any[]>([]);
  const unplacedCount = restAreaItems.length;
  const sortedClasses = sortSchoolClassNames(classes);
  const isReady = sortedClasses.length > 0 && teachers.length > 0 && loads.length > 0;
  const isManualEmptyTemplate = schedule.length === 0 && restAreaItems.length > 0;

  const combinedGroupClassesMap: Record<string, string[]> = {};
  (loads || []).forEach((l: TeachingLoad) => {
    if (l?.combinedGroupId && l.className) {
      if (!combinedGroupClassesMap[l.combinedGroupId]) combinedGroupClassesMap[l.combinedGroupId] = [];
      if (!combinedGroupClassesMap[l.combinedGroupId].includes(l.className)) {
        combinedGroupClassesMap[l.combinedGroupId].push(l.className);
      }
    }
  });

  const resolvedPrintSchedule = resolveEffectiveBellConfig(
    {
      startTime, periodDuration, breakCount, breakDuration, break1AfterPeriod, break2AfterPeriod,
      fridayStartTime, fridayPeriodDuration, fridayBreakCount, fridayBreakDuration, fridayBreak1AfterPeriod, fridayBreak2AfterPeriod,
      specialTimeMode,
    },
    { forceMode: printTimeMode === 'auto' ? undefined : printTimeMode }
  );
  const printBell = resolvedPrintSchedule.bell;
  const regularPrintTimeline = buildDayBellTimeline(printBell, { isFriday: false, periodsPerDay, separator: '.' });
  const fridayPrintTimeline = buildDayBellTimeline(printBell, { isFriday: true, periodsPerDay, separator: '.' });

  useEffect(() => {
    let cancelled = false;
    hasUserEditedRef.current = false;
    rawLoadedScheduleRef.current = [];
    setScheduleLoaded(false);

    const fetchInitialData = async () => {
      if (isTestingMode) {
        if (!cancelled) {
          const loaded = Array.isArray(vSchedules) ? vSchedules : [];
          rawLoadedScheduleRef.current = loaded;
          setSchedule(loaded);
          setScheduleLoaded(true);
        }
        return;
      }
      try {
        const res = await getSchedules(tenantId || undefined, activeYearId && activeYearId !== 'master' ? activeYearId : undefined);
        if (!cancelled) {
          const loaded = res.isSuccess && Array.isArray(res.getValue()) ? res.getValue() : [];
          rawLoadedScheduleRef.current = loaded;
          setSchedule(loaded);
          setScheduleLoaded(true);
        }
      } catch (error) {
        console.error("Error loading schedules", error);
        if (!cancelled) {
          rawLoadedScheduleRef.current = [];
          setSchedule([]);
          setScheduleLoaded(true);
        }
      }
    };
    fetchInitialData();
    return () => {
      cancelled = true;
    };
  }, [isTestingMode, tenantId, activeYearId]);

  useEffect(() => {
    if (!scheduleLoaded || loadingMasterData || hasUserEditedRef.current) return;
    const rawLoaded = rawLoadedScheduleRef.current;
    const enrichedSchedule = attachCombinedMetadataToSchedules(rawLoaded, loads);
    const cleanSaved = sanitizeRestAreaItems(savedRestArea);

    if (enrichedSchedule.length > 0 || cleanSaved.length > 0) {
      const reconciled = reconcileRestAreaItems({
        loads,
        schedule: enrichedSchedule,
        savedRestArea: cleanSaved,
      });
      setSchedule(enrichedSchedule);
      setRestAreaItems(reconciled);
      setStatus('success');
    } else if (isReady) {
      // Mode Manual Template Awal: matriks kosong langsung tampil dengan seluruh beban mengajar siap di Rest Area
      const allInRestArea = reconcileRestAreaItems({
        loads,
        schedule: [],
        savedRestArea: [],
      });
      setSchedule([]);
      setRestAreaItems(allInRestArea);
      setStatus('success');
    } else {
      setSchedule([]);
      setRestAreaItems([]);
      setStatus('idle');
    }
  }, [scheduleLoaded, loadingMasterData, loads, savedRestArea, isReady]);

  const handleDragStart = (e: any, item: any, source: string) => {
    setDraggedItem({ ...item, source });
  };

  const handleDropToRestArea = (e: any) => {
    e.preventDefault();
    if (isReadOnly) return;
    if (draggedItem && draggedItem.source !== 'restArea') {
      hasUserEditedRef.current = true;
      setDragWarning('');
      setDragInfo('');
      setSchedule(schedule.filter((s: any) => s.id !== draggedItem.id));
      if (!restAreaItems.find(r => r.id === draggedItem.id)) {
        const { source: _ignoredSource, dayIndex: _ignoredDay, periodIndex: _ignoredPeriod, ...cleanDragged } = draggedItem;
        setRestAreaItems([...restAreaItems, cleanDragged]);
      }
      setDraggedItem(null);
    }
  };

  const handleDropToCell = (e: any, d: number, p: number, cls: string) => {
    e.preventDefault();
    if (!draggedItem || isReadOnly) return;
    setDragWarning('');
    setDragInfo('');

    const dayLabels = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
    const existingItem = schedule.find((s: any) => s.className === cls && s.dayIndex === d && s.periodIndex === p);
    const candidateDragged = { ...draggedItem, className: cls };

    // 1. Check teacher double-booking conflict at target slot (d, p)
    // Combined-class peers sharing identical combinedGroupId + teacherId + subject are explicitly permitted.
    const sameTeacherAtTarget = schedule.filter(
      (s: any) =>
        s.id !== draggedItem.id &&
        (!existingItem || s.id !== existingItem.id) &&
        s.teacherId === draggedItem.teacherId &&
        s.dayIndex === d &&
        s.periodIndex === p
    );
    const doubleBooked = sameTeacherAtTarget.find((s: any) => !canShareTeacherSlot(candidateDragged, s));
    const sharedCombinedPeers = sameTeacherAtTarget.filter((s: any) => canShareTeacherSlot(candidateDragged, s));

    if (doubleBooked) {
      const tName = teachers.find((t: any) => t.uid === draggedItem.teacherId)?.name || 'Guru';
      const sameSubjectHint =
        String(doubleBooked.subject || '').trim().toLowerCase() === String(draggedItem.subject || '').trim().toLowerCase()
          ? ' (Jika kelas ini memang digabung, tandai sebagai Kelas Gabungan di tab Beban Mengajar.)'
          : '';
      setDragWarning(
        `BENTROK DICEGAH: ${tName} sudah mengajar ${doubleBooked.subject} di kelas ${doubleBooked.className} pada ${dayLabels[d] || 'Hari ' + (d + 1)} Jam ke-${p + 1}.${sameSubjectHint}`
      );
      setDraggedItem(null);
      return;
    }

    // 2. If swapping with existingItem, also verify existingItem's teacher doesn't double-book at draggedItem's old slot
    if (existingItem && draggedItem.source !== 'restArea') {
      const candidateExisting = { ...existingItem, className: draggedItem.className };
      const swapDoubleBooked = schedule.find(
        (s: any) =>
          s.id !== existingItem.id &&
          s.id !== draggedItem.id &&
          s.teacherId === existingItem.teacherId &&
          s.dayIndex === draggedItem.dayIndex &&
          s.periodIndex === draggedItem.periodIndex &&
          !canShareTeacherSlot(candidateExisting, s)
      );
      if (swapDoubleBooked) {
        const tName = teachers.find((t: any) => t.uid === existingItem.teacherId)?.name || 'Guru';
        setDragWarning(
          `BENTROK TUKAR DICEGAH: ${tName} sudah mengajar ${swapDoubleBooked.subject} di kelas ${swapDoubleBooked.className} pada slot asal.`
        );
        setDraggedItem(null);
        return;
      }
    }

    // 3. Warn if violating teacher Time-Off
    const draggedTeacher = teachers.find((t: any) => t.uid === draggedItem.teacherId);
    if (draggedTeacher?.timeOff?.includes(`${d}-${p}`)) {
      const proceed = window.confirm(
        `Perhatian: ${draggedTeacher.name} memblokir (Time-Off) jadwal ${dayLabels[d] || 'Hari ' + (d + 1)} Jam ke-${p + 1}. Tetap pindahkan ke slot ini?`
      );
      if (!proceed) {
        setDraggedItem(null);
        return;
      }
      setDragWarning(`Catatan: ${draggedTeacher.name} ditempatkan di slot Time-Off (${dayLabels[d]} Jam ${p + 1}).`);
    }

    if (sharedCombinedPeers.length > 0) {
      const peerList = Array.from(new Set([...sharedCombinedPeers.map((x: any) => x.className), cls])).join(' + ');
      const noteText = draggedItem.combinedNote ? ` — ${draggedItem.combinedNote}` : '';
      setDragInfo(
        `Kelas Gabungan dikenali: ${draggedItem.subject} (${peerList}) pada ${dayLabels[d] || 'Hari ' + (d + 1)} Jam ke-${p + 1}${noteText}.`
      );
    }

    hasUserEditedRef.current = true;
    if (draggedItem.source === 'restArea') {
      let newSchedule = [...schedule];
      let newRestArea = restAreaItems.filter(r => r.id !== draggedItem.id);
      if (existingItem) {
        newSchedule = newSchedule.filter(s => s.id !== existingItem.id);
        const { source: _es, dayIndex: _ed, periodIndex: _ep, ...cleanExisting } = existingItem;
        newRestArea.push(cleanExisting);
      }
      const { source: _ds, ...cleanDragged } = draggedItem;
      newSchedule.push({ ...cleanDragged, dayIndex: d, periodIndex: p, className: cls });
      setSchedule(newSchedule);
      setRestAreaItems(newRestArea);
    } else {
      if (existingItem) {
        let newSchedule = schedule.map((s: any) => {
          if (s.id === draggedItem.id) return { ...s, dayIndex: d, periodIndex: p, className: cls };
          if (s.id === existingItem.id) return { ...s, dayIndex: draggedItem.dayIndex, periodIndex: draggedItem.periodIndex, className: draggedItem.className };
          return s;
        });
        setSchedule(newSchedule);
      } else {
        let newSchedule = schedule.map((s: any) => {
          if (s.id === draggedItem.id) return { ...s, dayIndex: d, periodIndex: p, className: cls };
          return s;
        });
        setSchedule(newSchedule);
      }
    }
    setDraggedItem(null);
  };

  const totalHours = loads.reduce((acc: number, curr: any) => acc + curr.hours, 0);

  
  const daysName = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'].slice(0, daysPerWeek);

  const uniqueSubjects = Array.from(new Set(loads.map((l: any) => l.subject))).sort();
  const subjectCodes: Record<string, number> = {};
  uniqueSubjects.forEach((sub: any, index: number) => {
    subjectCodes[sub] = index + 1;
  });

  const activeTeachers = teachers.filter((t: any) => loads.some((l: any) => l.teacherId === t.uid)).sort((a: any, b: any) => a.name.localeCompare(b.name));
  const getTeacherCode = (index: number) => {
     let c = '';
     let num = index;
     while (num >= 0) {
        c = String.fromCharCode(65 + (num % 26)) + c;
        num = Math.floor(num / 26) - 1;
     }
     return c;
  };
  const teacherCodes: Record<string, string> = {};
  activeTeachers.forEach((t: any, index: number) => {
     teacherCodes[t.uid] = getTeacherCode(index);
  });

  const sortedRestAreaItems = sortRestAreaItems(restAreaItems, teacherCodes, subjectCodes);
  const restAreaGroupsByClass: Array<{ className: string; items: any[] }> = [];
  const restAreaGroupMap = new Map<string, any[]>();
  sortedRestAreaItems.forEach((item) => {
    const cls = String(item.className || 'Lainnya');
    if (!restAreaGroupMap.has(cls)) {
      const bucket: any[] = [];
      restAreaGroupMap.set(cls, bucket);
      restAreaGroupsByClass.push({ className: cls, items: bucket });
    }
    restAreaGroupMap.get(cls)!.push(item);
  });
  const effectiveRestAreaFilter =
    restAreaClassFilter !== 'ALL' && restAreaGroupMap.has(restAreaClassFilter)
      ? restAreaClassFilter
      : 'ALL';
  const visibleRestAreaGroups =
    effectiveRestAreaFilter === 'ALL'
      ? restAreaGroupsByClass
      : restAreaGroupsByClass.filter((g) => g.className === effectiveRestAreaFilter);

  const handleGenerate = () => {
    if (isReadOnly) {
      alert('Mode Read-Only / Arsip: jadwal tidak dapat diubah.');
      return;
    }
    if (schedule.length > 0) {
      const ok = window.confirm(
        'Jadwal pada matriks saat ini akan disusun ulang secara otomatis oleh AI/algoritma. Lanjutkan?'
      );
      if (!ok) return;
    }
    hasUserEditedRef.current = true;
    setDragWarning('');
    setDragInfo('');
    setStatus('loading');
    setTimeout(() => {
      try {
        const generated = generateSchedule(loads, teachers, daysPerWeek, periodsPerDay);
        setSchedule(generated);
        console.log("=== GENERATED SCHEDULE ===");
        console.log("Loads:", loads);
        console.log("Teachers:", teachers);
        console.log("Days:", daysPerWeek, "Periods:", periodsPerDay);
        console.log("Output Schedule Length:", generated.length);
        console.log("Output Schedule:", generated);

        const unplaced = reconcileRestAreaItems({
          loads,
          schedule: generated,
          savedRestArea: [],
        });
        setRestAreaItems(unplaced);
        setStatus('success');
      } catch (err: any) {
        console.error(err);
        setStatus('idle');
        alert("Gagal menggenerate jadwal: " + err.message);
      }
    }, 1500); // Simulate some thought time
  };

  const handleResetToManualTemplate = () => {
    if (isReadOnly) return;
    if (schedule.length > 0 && !window.confirm('Kosongkan semua slot pada matriks dan kembalikan seluruh mata pelajaran ke Rest Area (belum mengubah database sampai Anda klik Simpan)?')) {
      return;
    }
    hasUserEditedRef.current = true;
    setDragWarning('');
    setDragInfo('');
    setSchedule([]);
    setRestAreaItems(reconcileRestAreaItems({ loads, schedule: [], savedRestArea: [] }));
    setStatus('success');
  };

  const handleSave = async () => {
    if (isReadOnly) {
      alert('Mode Read-Only / Arsip: jadwal tidak dapat diubah.');
      return;
    }
    const cleanRestArea = sanitizeRestAreaItems(restAreaItems);
    if (isTestingMode) {
      if (setVSchedules) setVSchedules(schedule);
      if (updateMasterData) await updateMasterData({ scheduleRestArea: cleanRestArea });
      else if (onScheduleRestAreaSaved) onScheduleRestAreaSaved(cleanRestArea);
      alert('Jadwal & Rest Area disimpan di Mode Virtual (Database Live tetap aman).');
      return;
    }
    setSaving(true);
    try {
      const res = await replaceAllSchedules(schedule, {
        tenantId: tenantId || undefined,
        academicYearId: activeYearId && activeYearId !== 'master' ? activeYearId : undefined,
        semesterId: viewingSemester?.id || undefined,
        restAreaItems: cleanRestArea,
      });
      if (res.isFailure) throw new Error(res.getError());
      if (onScheduleRestAreaSaved) onScheduleRestAreaSaved(cleanRestArea);
      // Broadcast schedule publication notification to teachers (non-blocking)
      if (!isTestingMode && schedule.length > 0) {
        void fetch('/api/notifications/schedule-published', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            tenantId: tenantId || 'default',
            kind: 'kbm',
            summary:
              cleanRestArea.length === 0
                ? `Jadwal KBM terbaru (${schedule.length} slot pelajaran) telah dipublikasikan oleh Waka Kurikulum.`
                : `Jadwal KBM diperbarui (${schedule.length} slot tersusun). Silakan cek jadwal mengajar Anda.`,
          }),
        }).catch(() => null);
      }
      alert(
        cleanRestArea.length > 0
          ? `Jadwal berhasil disimpan! (${cleanRestArea.length} mata pelajaran belum terdistribusi di Rest Area juga tersimpan dan dapat dilanjutkan kapan saja.)`
          : "Jadwal berhasil disimpan & dipublikasikan ke Role Guru!"
      );
    } catch (e: any) {
      console.error(e);
      alert("Gagal menyimpan jadwal: " + (e?.message || ''));
    } finally {
      setSaving(false);
    }
  };

  const buildItemTooltip = (item: any) => {
    const teacherName = teachers.find((t: any) => t.uid === item.teacherId)?.name || 'Guru';
    const base = `${item.className} — ${item.subject} (${teacherName})`;
    if (!item.combinedGroupId) return base;
    const peers = (combinedGroupClassesMap[item.combinedGroupId] || []).join(' + ');
    const note = item.combinedNote ? ` • Ket: ${item.combinedNote}` : '';
    return `${base} | Kelas Gabungan${peers ? `: ${peers}` : ''}${note}`;
  };

  return (
    <>
    <div className="space-y-6 print:hidden">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
        <div className="bg-white border border-gray-200 p-4 rounded-xl shadow-sm text-center">
          <p className="text-gray-500 text-sm font-medium">Total Kelas</p>
          <h4 className={`text-3xl font-bold mt-1 ${classes.length > 0 ? 'text-gray-900' : 'text-red-500'}`}>{classes.length}</h4>
        </div>
        <div className="bg-white border border-gray-200 p-4 rounded-xl shadow-sm text-center">
          <p className="text-gray-500 text-sm font-medium">Total Guru</p>
          <h4 className={`text-3xl font-bold mt-1 ${teachers.length > 0 ? 'text-gray-900' : 'text-red-500'}`}>{teachers.length}</h4>
        </div>
        <div className="bg-white border border-gray-200 p-4 rounded-xl shadow-sm text-center">
          <p className="text-gray-500 text-sm font-medium">Total Beban Mengajar (Jam)</p>
          <h4 className={`text-3xl font-bold mt-1 ${totalHours > 0 ? 'text-blue-600' : 'text-red-500'}`}>{totalHours}</h4>
        </div>
      </div>

      {(!scheduleLoaded || loadingMasterData) && status === 'idle' && (
        <div className="bg-gray-50 p-10 rounded-xl border border-gray-200 text-center">
          <div className="animate-spin w-10 h-10 border-4 border-blue-500 border-t-transparent rounded-full mx-auto mb-3"></div>
          <p className="text-gray-500 font-medium text-sm">Memuat jadwal dan data Rest Area dari database...</p>
        </div>
      )}

      {scheduleLoaded && !loadingMasterData && !isReady && status === 'idle' && (
        <div className="bg-red-50 p-4 rounded-xl border border-red-200 flex items-start space-x-3 text-red-700">
          <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
          <div>
            <h4 className="font-bold">Data Parameter Belum Lengkap!</h4>
            <p className="text-sm mt-1">Anda harus mengisi setidaknya 1 Kelas, 1 Guru, dan 1 Beban Mengajar sebelum menyusun atau meng-generate jadwal.</p>
          </div>
        </div>
      )}

      {status === 'loading' && (
        <div className="bg-gray-50 p-10 rounded-xl border border-gray-200 text-center">
          <div className="animate-spin w-12 h-12 border-4 border-blue-500 border-t-transparent rounded-full mx-auto mb-4"></div>
          <h4 className="text-gray-900 font-bold text-lg mb-2">Mengeksekusi Algoritma Penjadwalan Otomatis...</h4>
          <p className="text-gray-500 font-medium text-sm">Sedang mengevaluasi slot terbaik, batasan Time-Off guru, dan penyelarasan Kelas Gabungan. Mohon tunggu.</p>
        </div>
      )}

      {status === 'success' && (
        <div className={`${isManualEmptyTemplate ? 'bg-blue-50/70 border-blue-200' : 'bg-green-50 border-green-200'} p-6 sm:p-8 rounded-xl border text-center`}>
          <div className={`w-14 h-14 ${isManualEmptyTemplate ? 'bg-blue-600' : 'bg-green-500'} text-white rounded-full flex items-center justify-center mx-auto mb-3 shadow-sm`}>
            {isManualEmptyTemplate ? <Settings className="w-7 h-7" /> : <CheckCircle2 className="w-7 h-7" />}
          </div>
          <h4 className={`${isManualEmptyTemplate ? 'text-blue-900' : 'text-green-900'} font-bold text-xl mb-2`}>
            {isManualEmptyTemplate ? 'Mode Manual — Matriks Template Siap Susun' : 'Jadwal Ditampilkan'}
          </h4>
          {isManualEmptyTemplate ? (
            <p className="text-blue-800 font-medium mb-6 text-sm max-w-2xl mx-auto">
              Seluruh beban mengajar ({restAreaItems.length} JP) sudah disiapkan di <strong>Rest Area</strong>. Anda dapat langsung menyusun jadwal secara <strong>Manual</strong> (drag &amp; drop ke matriks lalu simpan), atau klik <strong>Generate Otomatis (AI)</strong> untuk membiarkan sistem menyusunnya secara otomatis.
            </p>
          ) : unplacedCount > 0 ? (
            <div className="bg-red-100 text-red-800 p-3 rounded-lg mb-6 max-w-2xl mx-auto border border-red-200 text-sm">
              <span className="font-bold">Peringatan:</span> Terdapat {unplacedCount} jam pelajaran yang belum terdistribusi di Rest Area (gagal dijadwalkan otomatis atau belum dipasang manual). Silakan geser blok dari Rest Area ke kolom yang kosong, lalu klik <strong>Simpan ke Database</strong>.
            </div>
          ) : (
            <p className="text-green-700 font-medium mb-6 text-sm">Semua beban mengajar sudah terdistribusi pada matriks jadwal. Anda tetap dapat menggeser blok atau mencetak hasilnya.</p>
          )}
          <div className="flex flex-wrap justify-center gap-3">
            <button
              onClick={handleGenerate}
              disabled={saving || isReadOnly || !isReady}
              className="bg-blue-600 text-white px-5 py-2.5 rounded-lg font-bold hover:bg-blue-700 transition-colors shadow-sm flex items-center disabled:opacity-50"
            >
              <Sparkles className="w-4 h-4 mr-2" />
              Generate Otomatis (AI)
            </button>
            <button onClick={handleSave} disabled={saving || isReadOnly} className="bg-white border-2 border-green-600 text-green-700 px-5 py-2.5 rounded-lg font-bold hover:bg-green-50 transition-colors disabled:opacity-50">
              {saving ? "Menyimpan..." : isTestingMode ? "Simpan (Mode Virtual)" : "Simpan ke Database"}
            </button>
            <button 
              onClick={() => {
                const days = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'].slice(0, daysPerWeek);
                const csvData = schedule.map(s => {
                  const teacher = teachers.find((t: any) => t.uid === s.teacherId);
                  const groupPeers = s.combinedGroupId ? (combinedGroupClassesMap[s.combinedGroupId] || []).join(' + ') : '';
                  const noteLabel = s.combinedGroupId
                    ? `Kelas Gabungan${groupPeers ? ` (${groupPeers})` : ''}${s.combinedNote ? ` - ${s.combinedNote}` : ''}`
                    : '';
                  return {
                    'Kelas': s.className,
                    'Hari': days[s.dayIndex] || `Hari ${s.dayIndex + 1}`,
                    'Jam ke-': s.periodIndex + 1,
                    'Mata Pelajaran': s.subject,
                    'Guru': teacher ? teacher.name : 'Unknown',
                    'Keterangan': noteLabel,
                  };
                });
                exportToCSV(csvData, 'Jadwal_Pelajaran_Lengkap');
              }}
              className="bg-emerald-600 text-white px-5 py-2.5 rounded-lg font-bold hover:bg-emerald-700 transition-colors shadow-sm flex items-center"
            >
              <FileDown className="w-4 h-4 mr-2" />
              Ekspor CSV
            </button>
            {specialTimeMode && (
              <select
                value={printTimeMode}
                onChange={(e) => setPrintTimeMode(e.target.value as any)}
                title="Pilih struktur waktu untuk Cetak PDF"
                className="bg-emerald-50 border-2 border-emerald-300 text-emerald-900 px-3 py-2.5 rounded-lg text-sm font-semibold outline-none"
              >
                <option value="auto">
                  PDF: Otomatis ({resolvedPrintSchedule.isSpecialActive ? resolvedPrintSchedule.activeLabel : 'Jam Normal'})
                </option>
                <option value="normal">PDF: Jam Normal</option>
                <option value="special">PDF: {specialTimeMode.label || 'Mode Ramadhan'}</option>
              </select>
            )}
            <button 
              onClick={() => window.print()}
              className="bg-white border-2 border-blue-600 text-blue-700 px-5 py-2.5 rounded-lg font-bold hover:bg-blue-50 transition-colors"
            >
              Cetak PDF
            </button>
            <button 
              onClick={handleResetToManualTemplate}
              disabled={saving || isReadOnly || schedule.length === 0}
              className="bg-gray-100 text-gray-700 border-2 border-gray-200 px-4 py-2.5 rounded-lg font-bold hover:bg-gray-200 transition-colors disabled:opacity-50 inline-flex items-center"
            >
              <RotateCcw className="w-4 h-4 mr-1.5" />
              Kosongkan Grid ke Rest Area
            </button>
            <button 
              disabled={saving || isReadOnly}
              onClick={async () => {
                if (window.confirm("Apakah Anda yakin ingin menghapus jadwal periode ini dari database?")) {
                  hasUserEditedRef.current = true;
                  const resetRestArea = isReady ? reconcileRestAreaItems({ loads, schedule: [], savedRestArea: [] }) : [];
                  if (isTestingMode) {
                    setSchedule([]);
                    setRestAreaItems(resetRestArea);
                    setStatus(isReady ? 'success' : 'idle');
                    if (setVSchedules) setVSchedules([]);
                    if (updateMasterData) await updateMasterData({ scheduleRestArea: [] });
                    else if (onScheduleRestAreaSaved) onScheduleRestAreaSaved([]);
                    alert("Jadwal Mode Virtual berhasil dihapus!");
                    return;
                  }
                  setSaving(true);
                  try {
                    const res = await replaceAllSchedules([], {
                      tenantId: tenantId || undefined,
                      academicYearId: activeYearId && activeYearId !== 'master' ? activeYearId : undefined,
                      semesterId: viewingSemester?.id || undefined,
                      restAreaItems: [],
                    });
                    if (res.isFailure) throw new Error(res.getError());
                    if (onScheduleRestAreaSaved) onScheduleRestAreaSaved([]);
                    
                    setSchedule([]);
                    setRestAreaItems(resetRestArea);
                    setStatus(isReady ? 'success' : 'idle');
                    alert("Jadwal berhasil dihapus dari database!");
                  } catch (e) {
                    console.error(e);
                    alert("Gagal menghapus jadwal.");
                  } finally {
                    setSaving(false);
                  }
                }
              }}
              className="bg-red-50 text-red-600 border-2 border-red-200 px-5 py-2.5 rounded-lg font-bold hover:bg-red-100 hover:border-red-300 transition-colors disabled:opacity-50"
            >
              Hapus Jadwal
            </button>
          </div>
          
          <div className="mt-8 text-left">
            <h5 className="font-bold text-gray-900 mb-4 text-center text-xl">Pratinjau Jadwal (Drag &amp; Drop untuk Edit)</h5>

            {dragWarning && (
              <div className="mb-4 p-3.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 text-sm font-medium flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AlertCircle className="w-5 h-5 text-amber-600 shrink-0" />
                  <span>{dragWarning}</span>
                </div>
                <button type="button" onClick={() => setDragWarning('')} className="text-amber-700 hover:text-amber-900">
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {dragInfo && (
              <div className="mb-4 p-3.5 rounded-xl bg-indigo-50 border border-indigo-300 text-indigo-900 text-sm font-medium flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Users className="w-5 h-5 text-indigo-600 shrink-0" />
                  <span>{dragInfo}</span>
                </div>
                <button type="button" onClick={() => setDragInfo('')} className="text-indigo-700 hover:text-indigo-900">
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            <div className="bg-blue-50 p-4 border-2 border-dashed border-blue-300 rounded-xl mb-8">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
                <h6 className="font-bold text-blue-900 flex items-center flex-wrap gap-2">
                  <span className="inline-flex items-center">
                    <Settings className="w-4 h-4 mr-2" /> Rest Area (Terurut otomatis: Kelas → Kode Guru → Kode Mapel)
                  </span>
                  {restAreaItems.length > 0 && (
                    <span className="px-2.5 py-0.5 text-xs rounded-full bg-amber-100 text-amber-800 border border-amber-300 font-bold">
                      {restAreaItems.length} JP belum terdistribusi
                    </span>
                  )}
                </h6>
                {restAreaGroupsByClass.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setRestAreaClassFilter('ALL')}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-bold border transition-colors cursor-pointer ${
                        effectiveRestAreaFilter === 'ALL'
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white text-blue-800 border-blue-200 hover:bg-blue-100'
                      }`}
                    >
                      Semua ({restAreaItems.length})
                    </button>
                    {restAreaGroupsByClass.map((group) => (
                      <button
                        key={group.className}
                        type="button"
                        onClick={() => setRestAreaClassFilter(group.className)}
                        className={`px-2.5 py-1 rounded-full text-[11px] font-bold border transition-colors cursor-pointer ${
                          effectiveRestAreaFilter === group.className
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'bg-white text-blue-800 border-blue-200 hover:bg-blue-100'
                        }`}
                      >
                        {group.className} ({group.items.length})
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div 
                className="min-h-[120px] max-h-[340px] overflow-y-auto bg-white p-3 rounded-lg border border-blue-100 space-y-2.5"
                onDragOver={(e) => e.preventDefault()}
                onDrop={handleDropToRestArea}
              >
                {visibleRestAreaGroups.map((group) => (
                  <div key={group.className} className="flex flex-col sm:flex-row sm:items-start gap-2 pb-2.5 last:pb-0 border-b last:border-b-0 border-slate-100">
                    <div className="sm:w-24 shrink-0 pt-0.5">
                      <span className="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-extrabold bg-slate-100 text-slate-800 border border-slate-200">
                        {group.className}
                        <span className="ml-1 text-[10px] font-semibold text-slate-500">({group.items.length})</span>
                      </span>
                    </div>
                    <div className="flex flex-wrap items-start content-start gap-2 flex-1">
                      {group.items.map(item => {
                        const isCombined = Boolean(item.combinedGroupId);
                        return (
                        <div 
                          key={item.id} 
                          draggable={!isReadOnly}
                          title={buildItemTooltip(item)}
                          onDragStart={(e) => handleDragStart(e, item, 'restArea')} 
                          className={`px-3 py-1.5 rounded cursor-move text-xs font-bold shadow-sm inline-flex items-center gap-1.5 ${
                            isCombined
                              ? 'bg-indigo-50 border-2 border-indigo-500 text-indigo-800'
                              : 'bg-white border-2 border-blue-500 text-blue-800'
                          }`}
                        >
                          <span>{item.className} | {teacherCodes[item.teacherId] || '?'}{subjectCodes[item.subject] || '?'}</span>
                          {isCombined && (
                            <span className="px-1 py-0.5 text-[10px] leading-none rounded bg-indigo-600 text-white font-bold">
                              Gab
                            </span>
                          )}
                        </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
                {restAreaItems.length === 0 && (
                  <div className="min-h-[96px] flex items-center justify-center text-gray-400 text-sm italic">
                    Kosong. Tarik blok jadwal ke area ini...
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-col xl:flex-row gap-6 items-start">
              {/* Kolom Kiri: KODE MATPEL */}
              <div className="w-full xl:w-56 flex-shrink-0 bg-white p-4 rounded-xl border border-gray-200 shadow-sm sticky top-6">
                <h6 className="font-bold text-gray-800 mb-4 border-b pb-2 flex justify-between">
                  <span>KODE MATPEL</span>
                </h6>
                <div>
                  <table className="w-full text-sm text-left border-collapse">
                     <tbody>
                       {uniqueSubjects.map((sub: any) => (
                         <tr key={sub} className="hover:bg-gray-50">
                           <td className="border-b border-gray-200 p-2 font-bold w-12 text-center text-emerald-700 bg-emerald-50 rounded-l-md">{subjectCodes[sub]}</td>
                           <td className="border-b border-gray-200 p-2 text-gray-800">{sub}</td>
                         </tr>
                       ))}
                     </tbody>
                  </table>
                </div>
              </div>

              {/* Kolom Tengah: Tabel Jadwal */}
              <div className="flex-1 grid grid-cols-1 lg:grid-cols-2 gap-6 w-full min-w-0">
                {daysName.map((dayName, d) => (
                  <div key={d} className="bg-white p-4 border border-gray-200 rounded-xl shadow-sm overflow-x-auto w-full">
                    <h6 className="font-bold text-center bg-green-200 text-green-900 py-2 mb-2 uppercase rounded">{dayName}</h6>
                    <table className="w-full text-xs text-center border-collapse">
                      <thead>
                        <tr className="bg-green-100 text-green-900">
                          <th className="border border-gray-300 p-2 w-12">JAM</th>
                          {sortedClasses.map((cls: string) => (
                            <th key={cls} className="border border-gray-300 p-2">{cls}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {Array.from({length: periodsPerDay}).map((_, p) => {
                          const pIndex = p + 1;
                          const isBreak = shouldInsertBreakAfterPeriod(printBell, {
                            isFriday: d === 4,
                            periodNumber: pIndex,
                            periodsPerDay,
                          });
                          const isBreak2 = false;
                          return (
                            <React.Fragment key={p}>
                              <tr>
                                <td className="border border-gray-300 p-2 font-bold bg-gray-50">{p + 1}</td>
                                {sortedClasses.map((cls: string) => { 
                                  const item = schedule.find((s: any) => s.className === cls && s.dayIndex === d && s.periodIndex === p);
                                  const isCombined = Boolean(item?.combinedGroupId);
                                  return (
                                    <td 
                                      key={cls} 
                                      className={`border border-gray-300 p-1 transition-colors ${draggedItem ? 'hover:bg-blue-50' : ''}`}
                                      onDragOver={(e) => e.preventDefault()}
                                      onDrop={(e) => handleDropToCell(e, d, p, cls)}
                                    >
                                      {item ? (
                                        <div 
                                          draggable={!isReadOnly}
                                          title={buildItemTooltip(item)}
                                          onDragStart={(e) => handleDragStart(e, item, 'cell')}
                                          className={`py-1 px-1 sm:px-2 rounded cursor-move font-bold shadow-sm whitespace-nowrap inline-flex items-center justify-center gap-1 ${
                                            isCombined
                                              ? 'bg-indigo-50 border border-indigo-300 text-indigo-800'
                                              : 'bg-white border border-blue-200 text-blue-700'
                                          }`}
                                        >
                                          <span>{teacherCodes[item.teacherId] || '?'}{subjectCodes[item.subject] || '?'}</span>
                                          {isCombined && (
                                            <span className="text-[9px] leading-none px-1 py-0.5 rounded bg-indigo-600 text-white">Gab</span>
                                          )}
                                        </div>
                                      ) : (
                                        <div className="h-6 w-full flex items-center justify-center text-gray-300 text-xs">
                                          -
                                        </div>
                                      )}
                                    </td>
                                  );
                                })}
                              </tr>
                              {(isBreak || isBreak2) && (
                                <tr>
                                  <td colSpan={sortedClasses.length + 1} className="bg-orange-100 text-orange-800 font-bold py-1 border border-gray-300 tracking-widest text-center">
                                    ISTIRAHAT
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ))}
              </div>

              {/* Kolom Kanan: KODE GURU */}
              <div className="w-full xl:w-56 flex-shrink-0 bg-white p-4 rounded-xl border border-gray-200 shadow-sm sticky top-6">
                <h6 className="font-bold text-gray-800 mb-4 border-b pb-2 flex justify-between">
                  <span>KODE GURU</span>
                </h6>
                <div>
                  <table className="w-full text-sm text-left border-collapse">
                     <tbody>
                       {activeTeachers.map((t: any) => (
                         <tr key={t.uid} className="hover:bg-gray-50">
                           <td className="border-b border-gray-200 p-2 font-bold w-12 text-center text-blue-700 bg-blue-50 rounded-l-md">{teacherCodes[t.uid]}</td>
                           <td className="border-b border-gray-200 p-2 text-gray-800">{t.name}</td>
                         </tr>
                       ))}
                     </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>

          {/* HIDE IN SCREEN, SHOW IN PRINT */}
          <style>{`
            @media print {
              * {
                -webkit-print-color-adjust: exact !important;
                print-color-adjust: exact !important;
              }
              body * {
                visibility: hidden;
              }
              #print-section, #print-section * {
                visibility: visible;
              }
              #print-section {
                position: absolute;
                left: 0;
                top: 0;
                width: 100%;
              }
              @page {
                size: 330mm 210mm; /* F4 Landscape */
                margin: 10mm;
              }
            }
          `}</style>
          
          <div id="print-section" className="hidden print:block font-serif text-black bg-white min-h-screen text-[10px]">
            <div className="text-center mb-4">
              <h1 className="font-bold text-xl uppercase tracking-wider leading-tight">
                Jadwal Pelajaran {(viewingSemester?.type || (viewingSemester as any)?.name) ? `Semester ${viewingSemester?.type || (viewingSemester as any)?.name}` : 'Semester Aktif'}
              </h1>
              <h2 className="font-bold text-xl uppercase tracking-wider leading-tight">
                {(schoolProfile?.schoolName || 'PORTAL SEKOLAH').toUpperCase()}
              </h2>
              <h3 className="font-bold text-lg uppercase tracking-wider leading-tight">
                Tahun Pelajaran {viewingYear?.name || new Date().getFullYear()}
                {resolvedPrintSchedule.isSpecialActive ? ` • ${resolvedPrintSchedule.activeLabel.toUpperCase()}` : ''}
              </h3>
            </div>
            
            <div className="flex flex-row gap-4">
              <div className="flex-[2]">
                <div className="grid grid-cols-3 gap-2">
                  {['Senin', 'Selasa', 'Rabu', 'Kamis', "Jum'at", 'Sabtu'].slice(0, daysPerWeek).map((dayName, d) => {
                    const isJumat = d === 4;
                    
                    return (
                      <div key={d} className="border-2 border-black p-0.5">
                        <div className="bg-green-200 border-b-2 border-black font-bold text-center py-0.5 uppercase text-[11px]">{dayName}</div>
                        <table className="w-full text-[9px] text-center border-collapse">
                          <thead>
                            <tr className="bg-green-100 border-b border-black">
                              <th className="border-r border-black p-0.5 w-5">JAM</th>
                              {sortedClasses.map((cls) => (
                                <th key={cls} className="border-r border-black p-0.5 last:border-r-0">{cls}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {Array.from({length: periodsPerDay}).map((_, p) => {
                              const pIndex = p + 1;
                              const isBreak = shouldInsertBreakAfterPeriod(printBell, {
                                isFriday: isJumat,
                                periodNumber: pIndex,
                                periodsPerDay,
                              });
                              const isBreak2 = false;
                              
                              return (
                                <React.Fragment key={p}>
                                  <tr>
                                    <td className="border border-black p-0.5 font-bold">{p + 1}</td>
                                    {sortedClasses.map((cls) => { 
                                      const item = schedule.find((s) => s.className === cls && s.dayIndex === d && s.periodIndex === p);
                                      return (
                                        <td key={cls} className="border border-black p-0.5 font-bold">
                                          {item ? (
                                            <>{teacherCodes[item.teacherId] || '?'}{subjectCodes[item.subject] || '?'}</>
                                          ) : (
                                            <span className="text-gray-300">-</span>
                                          )}
                                        </td>
                                      );
                                    })}
                                  </tr>
                                  {(isBreak || isBreak2) && (
                                    <tr>
                                      <td colSpan={sortedClasses.length + 1} className="bg-yellow-100 font-bold py-0.5 border border-black text-center text-[9px] tracking-widest italic">
                                        ISTIRAHAT
                                      </td>
                                    </tr>
                                  )}
                                </React.Fragment>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    );
                  })}
                </div>
                
                <div className="mt-1 text-left text-[10px] italic font-medium">
                  * Catatan: Khusus Pend. Agama Non Muslim, di hari Jum'at/Sabtu.
                </div>
                
                <div className="mt-8 flex flex-row gap-4">
                  <div className="flex-1">
                    <div className="text-[12px] mt-2">
                      <p>
                        {schoolProfile?.address ? `${schoolProfile.address.split(',')[0]}, ` : ''}
                        {new Date().toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })}
                      </p>
                      <p>Kepala {schoolProfile?.schoolName || 'Sekolah'}</p>
                      <div className="h-16"></div>
                      <p className="font-bold underline">{schoolProfile?.principalName || 'Kepala Sekolah'}</p>
                    </div>
                  </div>
                </div>
              </div>
              
              <div className="flex-[1] flex flex-col gap-2">
                <div className="flex gap-2">
                  <div className="flex-1">
                    <table className="w-full text-[9px] border-collapse border-2 border-black">
                      <thead>
                        <tr><th colSpan={2} className="border-b-2 border-black text-left pl-1 bg-gray-100 py-0.5">KODE GURU</th></tr>
                      </thead>
                      <tbody>
                        {teachers.filter((t) => loads.some((l) => l.teacherId === t.uid)).sort((a, b) => a.name.localeCompare(b.name)).map((t) => (
                          <tr key={t.uid}>
                            <td className="border border-black text-center font-bold w-5">{teacherCodes[t.uid]}</td>
                            <td className="border border-black pl-1">{t.name}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="flex-1">
                    <table className="w-full text-[9px] border-collapse border-2 border-black">
                      <thead>
                        <tr><th colSpan={2} className="border-b-2 border-black text-left pl-1 bg-gray-100 py-0.5">KODE MATPEL</th></tr>
                      </thead>
                      <tbody>
                        {Array.from(new Set(loads.map((l) => l.subject))).sort().map((sub) => (
                          <tr key={String(sub)}>
                            <td className="border border-black text-center font-bold w-5">{subjectCodes[String(sub)]}</td>
                            <td className="border border-black pl-1">{String(sub)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
                
                <div className="flex gap-2 mt-2">
                  <div className="flex-1">
                    <table className="w-full text-[9px] border-collapse border-2 border-black">
                      <thead>
                        <tr>
                          <th colSpan={2} className="border-b border-black bg-green-200 py-0.5">
                            WAKTU (SENIN-KAMIS){resolvedPrintSchedule.isSpecialActive ? ` • ${printBell.periodDuration}M` : ''}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {regularPrintTimeline.rows.map((row, idx) =>
                          row.type === 'period' ? (
                            <tr key={`reg-p-${row.periodNumber}`}>
                              <td className="border border-black text-center font-bold w-6">{row.periodNumber}</td>
                              <td className="border border-black text-center">{row.startTime} - {row.endTime}</td>
                            </tr>
                          ) : (
                            <tr key={`reg-b-${idx}`} className="bg-yellow-100">
                              <td className="border border-black text-center font-bold">IST</td>
                              <td className="border border-black text-center">{row.startTime} - {row.endTime}</td>
                            </tr>
                          )
                        )}
                      </tbody>
                    </table>
                  </div>
                  <div className="flex-1">
                    <table className="w-full text-[9px] border-collapse border-2 border-black">
                      <thead>
                        <tr>
                          <th colSpan={2} className="border-b border-black bg-green-200 py-0.5">
                            WAKTU (JUM'AT){resolvedPrintSchedule.isSpecialActive ? ` • ${printBell.fridayPeriodDuration}M` : ''}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {fridayPrintTimeline.rows.map((row, idx) =>
                          row.type === 'period' ? (
                            <tr key={`fri-p-${row.periodNumber}`}>
                              <td className="border border-black text-center font-bold w-6">{row.periodNumber}</td>
                              <td className="border border-black text-center">{row.startTime} - {row.endTime}</td>
                            </tr>
                          ) : (
                            <tr key={`fri-b-${idx}`} className="bg-yellow-100">
                              <td className="border border-black text-center font-bold">IST</td>
                              <td className="border border-black text-center">{row.startTime} - {row.endTime}</td>
                            </tr>
                          )
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          </div>
    </>
  );
}

// 5. PANEL MANAJEMEN SISWA
interface StudentData {
  uid: string;
  name: string;
  className?: string;
  nisn?: string;
}

function ManajemenSiswaPanel({ classes, isTestingMode, isReadOnly, tenantId, actor }: { classes: string[], isTestingMode: boolean, isReadOnly?: boolean, tenantId?: string, actor?: any }) {
  const [students, setStudents] = useState<StudentData[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterClass, setFilterClass] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [savingId, setSavingId] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [editingNisnId, setEditingNisnId] = useState<string | null>(null);
  const [editNisnValue, setEditNisnValue] = useState<string>('');
  
  const [showPromotionModal, setShowPromotionModal] = useState(false);
  const [promotionSourceClass, setPromotionSourceClass] = useState('');
  const [promotionTargetClass, setPromotionTargetClass] = useState('');
  const [isPromoting, setIsPromoting] = useState(false);
  const itemsPerPage = 10;

  useEffect(() => {
    fetchStudents();
  }, [tenantId]);

  const fetchStudents = async () => {
    setLoading(true);
    try {
      const res = await getStudents(tenantId || undefined);
      if (res.isFailure) throw new Error(res.getError());
      const s = res.getValue().map((u: any) => ({
        uid: u.uid || u.id,
        name: u.name,
        className: u.className,
        nisn: u.nisn
      }));
      setStudents(s as StudentData[]);
    } catch (error) {
      console.error("Error fetching students", error);
    } finally {
      setLoading(false);
    }
  };

  const handleSaveNisn = async (uid: string) => {
    if (isTestingMode) {
      setStudents(students.map(s => s.uid === uid ? { ...s, nisn: editNisnValue } : s));
      setEditingNisnId(null);
      return;
    }
    
    setSavingId(uid);
    try {
      const res = await updateUser(uid, { nisn: editNisnValue });
      if (res.isFailure) throw new Error(res.getError());
      setStudents(students.map(s => s.uid === uid ? { ...s, nisn: editNisnValue } : s));
    } catch (error) {
      console.error("Error updating student NISN", error);
      alert("Gagal memperbarui NISN siswa");
    } finally {
      setSavingId(null);
      setEditingNisnId(null);
    }
  };

  const handleMassPromotion = async () => {
    if (!promotionSourceClass || !promotionTargetClass) {
      alert("Pilih kelas asal dan kelas tujuan.");
      return;
    }
    
    if (promotionSourceClass === promotionTargetClass) {
      alert("Kelas asal dan tujuan tidak boleh sama.");
      return;
    }

    const studentsToPromote = students.filter(s => s.className === promotionSourceClass);
    if (studentsToPromote.length === 0) {
      alert("Tidak ada siswa di kelas asal.");
      return;
    }

    if (!confirm(`Anda yakin ingin memindahkan ${studentsToPromote.length} siswa dari ${promotionSourceClass} ke ${promotionTargetClass === 'LULUS' ? 'Status Lulus/Alumni' : promotionTargetClass}?`)) {
      return;
    }

    setIsPromoting(true);
    try {
      if (isTestingMode) {
        setStudents(students.map(s => s.className === promotionSourceClass ? { ...s, className: promotionTargetClass === 'LULUS' ? undefined : promotionTargetClass } : s));
      } else {
        const promoteRes = await batchUpdateUsersClassName(
          studentsToPromote.map((s) => s.uid),
          promotionTargetClass === 'LULUS' ? null : promotionTargetClass
        );
        if (promoteRes.isFailure) {
          throw new Error(promoteRes.getError());
        }
        // Record promotion audit trail for corporate RBAC traceability
        try {
          const now = Date.now();
          const auditPayload = {
            tenantId: tenantId || null,
            sourceClass: promotionSourceClass,
            targetClass: promotionTargetClass,
            studentCount: studentsToPromote.length,
            studentIds: studentsToPromote.map((s) => s.uid),
            actorUid: actor?.uid || '',
            actorName: actor?.name || actor?.email || 'Waka Kurikulum',
            source: 'curriculum_mass_promotion',
            createdAt: now,
            timestamp: now,
          };
          await Promise.all([
            addDoc(collection(db, 'promotion_audits'), auditPayload),
            addDoc(collection(db, 'audit_logs'), {
              tenantId: tenantId || null,
              action: 'CURRICULUM_MASS_PROMOTION',
              module: 'academic_curriculum',
              actorUid: actor?.uid || '',
              actorName: actor?.name || actor?.email || 'Waka Kurikulum',
              details: `Kenaikan kelas massal ${studentsToPromote.length} siswa dari ${promotionSourceClass} ke ${promotionTargetClass}.`,
              createdAt: now,
              timestamp: now,
            }),
          ]);
        } catch {
          // non-blocking audit warning
        }
        setStudents(students.map(s => s.className === promotionSourceClass ? { ...s, className: promotionTargetClass === 'LULUS' ? undefined : promotionTargetClass } : s));
      }
      setShowPromotionModal(false);
      setPromotionSourceClass('');
      setPromotionTargetClass('');
      alert("Kenaikan kelas berhasil diproses!");
    } catch (error) {
      console.error("Error promoting students", error);
      alert("Terjadi kesalahan saat memproses kenaikan kelas.");
    } finally {
      setIsPromoting(false);
    }
  };

  const updateStudentClass = async (uid: string, newClassName: string) => {
    if (isTestingMode) {
      setStudents(students.map(s => s.uid === uid ? { ...s, className: newClassName || undefined } : s));
      return;
    }

    setSavingId(uid);
    try {
      const res = await updateUserClassName(uid, newClassName || null);
      if (res.isFailure) throw new Error(res.getError());
      setStudents(students.map(s => s.uid === uid ? { ...s, className: newClassName || undefined } : s));
    } catch (error) {
      console.error("Error updating student class", error);
      alert("Gagal memperbarui kelas siswa");
    } finally {
      setSavingId(null);
    }
  };

  const [studentSort, setStudentSort] = useState<'name_asc' | 'name_desc' | 'class_asc' | 'nisn_asc'>('class_asc');
  const studentSortOptions: readonly TableSortOption<'name_asc' | 'name_desc' | 'class_asc' | 'nisn_asc'>[] = [
    { value: 'class_asc', label: 'Kelas → Nama' },
    { value: 'name_asc', label: 'Nama A → Z' },
    { value: 'name_desc', label: 'Nama Z → A' },
    { value: 'nisn_asc', label: 'NISN' },
  ];

  const filteredStudents = [...students]
    .filter(s => {
      const clsMatch =
        filterClass === 'all'
          ? true
          : filterClass === 'unassigned'
            ? !s.className
            : s.className === filterClass;
      if (!clsMatch) return false;
      const q = searchQuery.trim().toLowerCase();
      if (!q) return true;
      return (
        String(s.name || '').toLowerCase().includes(q) ||
        String(s.nisn || '').toLowerCase().includes(q) ||
        String(s.className || '').toLowerCase().includes(q)
      );
    })
    .sort((a, b) => {
      if (studentSort === 'name_asc') return comparePersonName(a.name, b.name, 'asc');
      if (studentSort === 'name_desc') return comparePersonName(a.name, b.name, 'desc');
      if (studentSort === 'nisn_asc') return compareTextId(a.nisn, b.nisn, 'asc');
      const clsCmp = compareClassName(a.className, b.className, 'asc');
      return clsCmp !== 0 ? clsCmp : comparePersonName(a.name, b.name, 'asc');
    });

  const totalPages = Math.ceil(filteredStudents.length / itemsPerPage);
  const paginatedStudents = filteredStudents.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 mb-4">
        <div>
          <h3 className="text-lg font-bold text-gray-900">Manajemen Kelas Siswa</h3>
          <p className="text-sm text-gray-500">Atur penempatan siswa ke dalam kelas-kelas yang tersedia.</p>
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          <div className="relative">
            <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => { setSearchQuery(e.target.value); setCurrentPage(1); }}
              placeholder="Cari nama / NISN..."
              className="pl-9 pr-3 py-2 border border-gray-300 rounded-lg text-sm bg-white outline-none focus:border-blue-500 w-48"
            />
          </div>
          <TableSortControl
            value={studentSort}
            onChange={(next) => { setStudentSort(next); setCurrentPage(1); }}
            options={studentSortOptions}
          />
          <button
            disabled={isReadOnly}
            onClick={() => setShowPromotionModal(true)}
            className="flex items-center px-3 py-2 bg-blue-50 text-blue-700 rounded-lg text-sm font-medium hover:bg-blue-100 transition-colors disabled:opacity-50"
          >
            <Upload className="w-4 h-4 mr-1.5" />
            Kenaikan Kelas Massal
          </button>
          <select 
            value={filterClass} 
            onChange={(e) => { setFilterClass(e.target.value); setCurrentPage(1); }}
            className="border border-gray-300 rounded-lg px-3 py-2 bg-white text-sm focus:border-blue-500 outline-none"
          >
            <option value="all">Semua Siswa</option>
            <option value="unassigned">Belum Punya Kelas</option>
            {classes.map(c => <option key={c} value={c}>Kelas {c}</option>)}
          </select>
        </div>
      </div>

      {loading ? (
        <div className="text-center py-10"><div className="animate-spin w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full mx-auto"></div></div>
      ) : students.length > 0 ? (
        <div className="overflow-x-auto bg-white border border-gray-200 rounded-xl">
          <table className="w-full text-left text-sm">
            <thead className="bg-gray-50 border-b border-gray-200">
              <tr>
                <th className="px-4 py-3 font-semibold text-gray-600 w-1/3">Nama Siswa</th>
                <th className="px-4 py-3 font-semibold text-gray-600 w-1/4">NISN</th>
                <th className="px-4 py-3 font-semibold text-gray-600 w-1/4">Kelas Saat Ini</th>
                <th className="px-4 py-3 font-semibold text-gray-600 w-1/4 text-right">Pindahkan ke Kelas</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {paginatedStudents.length > 0 ? paginatedStudents.map((s) => (
                <tr key={s.uid} className="hover:bg-gray-50">
                  <td className="px-4 py-3 font-medium text-gray-900">{s.name}</td>
                  <td className="px-4 py-3 font-mono text-xs">
                    {editingNisnId === s.uid ? (
                      <div className="flex items-center space-x-2">
                        <input
                          type="text"
                          value={editNisnValue}
                          onChange={(e) => setEditNisnValue(e.target.value)}
                          className="border border-gray-300 rounded px-2 py-1 w-24 text-xs"
                          placeholder="NISN"
                        />
                        <button 
                          onClick={() => handleSaveNisn(s.uid)}
                          disabled={savingId === s.uid}
                          className="text-green-600 hover:text-green-800"
                        >
                          {savingId === s.uid ? '...' : <Save className="w-4 h-4" />}
                        </button>
                        <button 
                          onClick={() => setEditingNisnId(null)}
                          className="text-gray-400 hover:text-gray-600"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center justify-between group">
                        <span className="text-gray-600">{s.nisn || '-'}</span>
                        <button 
                          onClick={() => {
                            setEditingNisnId(s.uid);
                            setEditNisnValue(s.nisn || '');
                          }}
                          className="text-gray-400 hover:text-blue-600 opacity-0 group-hover:opacity-100 transition-opacity"
                        >
                          <Edit className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {s.className ? (
                      <span className="bg-blue-100 text-blue-800 px-2.5 py-1 rounded-md text-xs font-semibold">{s.className}</span>
                    ) : (
                      <span className="bg-red-100 text-red-700 px-2.5 py-1 rounded-md text-xs font-semibold">Belum Ada Kelas</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <select
                      value={s.className || ''}
                      onChange={(e) => updateStudentClass(s.uid, e.target.value)}
                      disabled={savingId === s.uid}
                      className="border border-gray-300 rounded-lg px-2 py-1.5 bg-white text-xs w-full max-w-[150px] outline-none focus:border-blue-500 disabled:opacity-50"
                    >
                      <option value="">-- Tanpa Kelas / DO --</option>
                      {classes.map(c => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                  </td>
                </tr>
              )) : (
                <tr>
                  <td colSpan={4} className="text-center py-8 text-gray-500">
                    Tidak ada siswa yang sesuai dengan filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          
          {filteredStudents.length > 0 && (
            <div className="px-6 py-4 border-t border-gray-100 flex items-center justify-between bg-gray-50">
              <span className="text-sm text-gray-500">
                Menampilkan <span className="font-medium text-gray-900">{(currentPage - 1) * itemsPerPage + 1}</span> hingga <span className="font-medium text-gray-900">{Math.min(currentPage * itemsPerPage, filteredStudents.length)}</span> dari <span className="font-medium text-gray-900">{filteredStudents.length}</span> siswa
              </span>
              <div className="flex items-center space-x-2">
                <button 
                  onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))}
                  disabled={currentPage === 1}
                  className="px-3 py-1 rounded-md bg-white border border-gray-200 text-sm font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  Sebelumnya
                </button>
                <button 
                  onClick={() => setCurrentPage(prev => Math.min(prev + 1, totalPages))}
                  disabled={currentPage === totalPages}
                  className="px-3 py-1 rounded-md bg-white border border-gray-200 text-sm font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  Selanjutnya
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="text-center py-12 bg-gray-50 rounded-xl border border-dashed border-gray-300">
          <UserCircle className="w-10 h-10 text-gray-400 mx-auto mb-2" />
          <p className="text-gray-500 font-medium">Belum ada akun Siswa yang terdaftar di sistem.</p>
        </div>
      )}

      {/* Modal Kenaikan Kelas */}
      {showPromotionModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl shadow-xl max-w-md w-full overflow-hidden">
            <div className="p-6 border-b border-gray-100 flex justify-between items-center">
              <h3 className="text-lg font-bold text-gray-900">Kenaikan Kelas Massal</h3>
              <button onClick={() => setShowPromotionModal(false)} className="text-gray-400 hover:text-gray-600">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <div className="bg-blue-50 p-3 rounded-lg flex items-start text-sm text-blue-800">
                <AlertCircle className="w-5 h-5 mr-2 flex-shrink-0 mt-0.5" />
                <p>Fitur ini akan memindahkan <b>seluruh</b> siswa dari Kelas Asal ke Kelas Tujuan sekaligus. Pastikan Anda telah menyiapkan daftar Kelas Tujuan sebelumnya.</p>
              </div>
              
              <div className="space-y-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Kelas Asal</label>
                  <select 
                    value={promotionSourceClass}
                    onChange={(e) => setPromotionSourceClass(e.target.value)}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
                  >
                    <option value="">-- Pilih Kelas Asal --</option>
                    {classes.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                
                <div className="flex justify-center">
                  <div className="bg-gray-100 p-1 rounded-full">
                    <Upload className="w-5 h-5 text-gray-500" />
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Kelas Tujuan / Status Baru</label>
                  <select 
                    value={promotionTargetClass}
                    onChange={(e) => setPromotionTargetClass(e.target.value)}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
                  >
                    <option value="">-- Pilih Kelas Tujuan --</option>
                    {classes.filter(c => c !== promotionSourceClass).map(c => <option key={c} value={c}>{c}</option>)}
                    <option value="LULUS" className="text-green-600 font-bold">Lulus / Cabut Kelas</option>
                  </select>
                </div>
              </div>
            </div>
            <div className="p-4 border-t border-gray-100 bg-gray-50 flex justify-end space-x-3">
              <button 
                onClick={() => setShowPromotionModal(false)}
                className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50"
              >
                Batal
              </button>
              <button 
                onClick={handleMassPromotion}
                disabled={!promotionSourceClass || !promotionTargetClass || isPromoting}
                className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 flex items-center"
              >
                {isPromoting ? (
                  <>
                    <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white mr-2"></div>
                    Memproses...
                  </>
                ) : 'Proses Kenaikan Kelas'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function KalenderAkademikPanel({ isReadOnly = false }: { isReadOnly?: boolean }) {
  const [events, setEvents] = React.useState<any[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [file, setFile] = React.useState<File | null>(null);
  const [status, setStatus] = React.useState<'idle'|'uploading'|'success'|'error'>('idle');
  const { activeTenant } = useTenant();
  const [errorMessage, setErrorMessage] = React.useState('');

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setFile(e.target.files[0]);
      setStatus('idle');
      setErrorMessage('');
    }
  };

  const prepareImageBase64 = async (selectedFile: File): Promise<{ base64: string; mimeType: string }> => {
    const readRaw = () =>
      new Promise<{ base64: string; mimeType: string }>((resolve, reject) => {
        const reader = new FileReader();
        reader.readAsDataURL(selectedFile);
        reader.onload = () => {
          const resultStr = reader.result?.toString();
          if (resultStr) {
            const split = resultStr.split(',');
            const mimeMatch = split[0].match(/:(.*?);/);
            const mimeType = mimeMatch ? mimeMatch[1] : selectedFile.type || 'image/jpeg';
            resolve({ base64: split[1], mimeType });
          } else {
            reject(new Error('Gagal membaca file gambar.'));
          }
        };
        reader.onerror = () => reject(new Error('Gagal membaca file gambar.'));
      });

    // Compress oversized images (> 1.5MB) so uploads stay fast and within cPanel proxy body limits
    if (selectedFile.size <= 1.5 * 1024 * 1024) {
      return readRaw();
    }

    try {
      const objectUrl = URL.createObjectURL(selectedFile);
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('Gagal memuat gambar'));
        image.src = objectUrl;
      });
      URL.revokeObjectURL(objectUrl);

      const maxDim = 2048;
      let width = img.naturalWidth || img.width;
      let height = img.naturalHeight || img.height;
      if (width > maxDim || height > maxDim) {
        const ratio = Math.min(maxDim / width, maxDim / height);
        width = Math.round(width * ratio);
        height = Math.round(height * ratio);
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return readRaw();

      ctx.drawImage(img, 0, 0, width, height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
      const split = dataUrl.split(',');
      return { base64: split[1], mimeType: 'image/jpeg' };
    } catch {
      return readRaw();
    }
  };

  const handleUpload = async () => {
    if (!file) return;
    setStatus('uploading');
    setErrorMessage('');
    
    try {
      const { base64, mimeType } = await prepareImageBase64(file);

      const response = await fetch('/api/analyze-calendar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ imageBase64: base64, mimeType, tenantId: activeTenant?.id })
      });

      const rawText = await response.text();
      let data: any = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }

      if (!response.ok) {
        if (response.status === 413) {
          throw new Error('Ukuran gambar terlalu besar untuk server. Gunakan gambar dengan resolusi lebih kecil.');
        }
        throw new Error(data?.error || `Permintaan gagal (HTTP ${response.status}). Silakan coba lagi.`);
      }

      if (data?.success && Array.isArray(data.events)) {
        setEvents(
          data.events.map((ev: any) => {
            const norm = normalizeCalendarEvent(ev);
            return {
              ...norm,
              date: formatCalendarDateToIndonesian(norm.date),
              source: 'ai',
            };
          })
        );
        setStatus('success');
      } else {
        throw new Error(data?.error || 'Gagal memproses gambar kalender.');
      }
    } catch (error: any) {
      console.error(error);
      setErrorMessage(error?.message || 'Gagal menganalisis gambar. Silakan coba lagi.');
      setStatus('error');
    }
  };

  const handleEventChange = (index: number, field: string, value: any) => {
    const newEvents = [...events];
    const current = { ...newEvents[index], [field]: value };
    if (field === 'eventType') {
      const nextType = value as CalendarEventType;
      current.eventType = nextType;
      current.isHoliday = nextType === 'HOLIDAY';
      current.suspendKbm = CALENDAR_EVENT_TYPE_META[nextType].defaultSuspendKbm;
      if (nextType === 'HOLIDAY' || nextType === 'INFO') {
        current.affectedGrades = ['ALL'];
      }
    }
    newEvents[index] = current;
    setEvents(newEvents);
  };
  
  const addEvent = () => {
    setEvents([
      ...events,
      {
        date: '',
        description: '',
        eventType: 'INFO',
        isHoliday: false,
        suspendKbm: false,
        affectedGrades: ['ALL'],
        source: 'manual',
      },
    ]);
  };
  
  const removeEvent = (index: number) => {
    setEvents(events.filter((_, i) => i !== index));
  };

  const [saveMessage, setSaveMessage] = React.useState('');

  const saveToFirebase = async () => {
    if (isReadOnly) return;
    setLoading(true);
    setSaveMessage('');
    try {
      // Persist canonical ISO dates & structured 4-type metadata (backward-compatible with `isHoliday`)
      const normalizedEvents = events.map((ev) => {
        const norm = normalizeCalendarEvent({
          ...ev,
          date: normalizeCalendarDateToIso(ev.date),
        });
        return {
          date: norm.date,
          description: norm.description,
          eventType: norm.eventType,
          suspendKbm: norm.suspendKbm,
          isHoliday: norm.eventType === 'HOLIDAY',
          affectedGrades: norm.affectedGrades,
          ...(ev.source ? { source: ev.source } : {}),
        };
      });
      const res = await updateAcademicCalendar({ academic_calendar: normalizedEvents }, activeTenant?.id);
      if (res.isFailure) throw new Error(res.getError());
      setSaveMessage("Berhasil disimpan!");
      setTimeout(() => setSaveMessage(''), 3000);
    } catch (e) {
      console.error(e);
      setSaveMessage("Gagal menyimpan data.");
    } finally {
      setLoading(false);
    }
  };

  React.useEffect(() => {
    const fetchEvents = async () => {
      setLoading(true);
      const res = await getAcademicCalendar(activeTenant?.id);
      if (res.isSuccess && res.getValue()?.academic_calendar) {
        setEvents(
          res.getValue()!.academic_calendar.map((ev: any) => {
            const norm = normalizeCalendarEvent(ev);
            return {
              ...norm,
              date: formatCalendarDateToIndonesian(norm.date),
            };
          })
        );
      }
      setLoading(false);
    };
    fetchEvents();
  }, [activeTenant?.id]);

  return (
    <div className="space-y-6">
      <div className="flex justify-between items-start">
        <div>
          <h3 className="text-lg font-bold text-gray-900">Kalender Akademik Pintar</h3>
          <p className="text-sm text-gray-500">Upload gambar kalender pendidikan dari dinas. Sistem AI akan otomatis mengekstrak jadwal ke dalam tabel yang bisa diedit.</p>
        </div>
      </div>

      <div className="bg-blue-50 border border-blue-200 p-6 rounded-xl text-center">
        <ImageIcon className="w-12 h-12 text-blue-400 mx-auto mb-3" />
        <h4 className="font-bold text-blue-900 mb-2">Upload Kalender Dinas (Gambar)</h4>
        <input 
          type="file" 
          accept="image/*" 
          onChange={handleFileChange} 
          className="mb-4 block w-full max-w-sm mx-auto text-sm text-gray-500 file:mr-4 file:py-2 file:px-4 file:rounded-full file:border-0 file:text-sm file:font-semibold file:bg-blue-100 file:text-blue-700 hover:file:bg-blue-200"
        />
        <button 
          onClick={handleUpload}
          disabled={!file || status === 'uploading'}
          className="bg-blue-600 text-white px-6 py-2 rounded-lg font-bold shadow hover:bg-blue-700 disabled:opacity-50 transition-colors flex items-center mx-auto"
        >
          {status === 'uploading' ? (
            <><div className="animate-spin h-4 w-4 border-2 border-white rounded-full border-t-transparent mr-2"></div> Menganalisis Gambar...</>
          ) : (
            <><Upload className="w-4 h-4 mr-2" /> Analisis dengan AI</>
          )}
        </button>
        {status === 'error' && (
          <p className="text-red-500 text-sm mt-2 font-medium">
            {errorMessage || 'Gagal menganalisis gambar. Silakan coba lagi.'}
          </p>
        )}
        {status === 'success' && <p className="text-green-600 text-sm mt-2 font-medium">Berhasil mengekstrak {events.length} agenda!</p>}
      </div>

      {events.length === 0 && !loading && (
        <div className="bg-white border border-dashed border-gray-300 rounded-xl p-6 text-center space-y-3">
          <p className="text-sm text-gray-600">
            Belum ada agenda kalender akademik. Anda dapat mengunggah gambar kalender di atas (dengan AI) <strong>atau menambah agenda secara manual</strong> tanpa AI:
          </p>
          <button
            type="button"
            disabled={isReadOnly}
            onClick={addEvent}
            className="inline-flex items-center gap-1.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-sm font-semibold px-4 py-2 rounded-lg"
          >
            <Plus className="w-4 h-4" /> Tambah Agenda Manual
          </button>
        </div>
      )}

      {events.length > 0 && (
        <div className="bg-white border border-gray-200 rounded-xl p-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
            <div>
              <h4 className="font-bold text-gray-900">Hasil Analisis &amp; Editor Agenda</h4>
              <div className="flex flex-wrap gap-1.5 mt-1.5">
                {(['HOLIDAY', 'EXAM', 'ACTIVITY', 'INFO'] as CalendarEventType[]).map((t) => {
                  const cnt = events.filter((e) => (e.eventType || normalizeCalendarEvent(e).eventType) === t).length;
                  return (
                    <span
                      key={t}
                      className={`text-[11px] font-semibold px-2 py-0.5 rounded-full border ${CALENDAR_EVENT_TYPE_META[t].badgeClass}`}
                    >
                      {CALENDAR_EVENT_TYPE_META[t].shortLabel}: {cnt}
                    </span>
                  );
                })}
              </div>
            </div>
            <button
              type="button"
              disabled={isReadOnly}
              onClick={addEvent}
              className="text-sm font-medium text-blue-600 flex items-center hover:text-blue-700 disabled:opacity-50 shrink-0"
            >
              <Plus className="w-4 h-4 mr-1" /> Tambah Agenda
            </button>
          </div>
          
          <div className="space-y-2.5">
            {events.map((ev, idx) => {
              const evType: CalendarEventType = ev.eventType || normalizeCalendarEvent(ev).eventType;
              const currentGrade =
                Array.isArray(ev.affectedGrades) && ev.affectedGrades.length > 0 ? ev.affectedGrades[0] : 'ALL';
              const showGradeScope = evType === 'EXAM' || evType === 'ACTIVITY';

              return (
                <div
                  key={idx}
                  className="flex flex-col lg:flex-row gap-2 lg:items-center p-2.5 rounded-xl border border-gray-200/80 bg-gray-50/40"
                >
                  <input 
                    type="text" 
                    value={ev.date}
                    disabled={isReadOnly}
                    onChange={e => handleEventChange(idx, 'date', e.target.value)}
                    placeholder="DD-MM-YYYY (atau DD-MM-YYYY s/d DD-MM-YYYY)"
                    className="w-full lg:w-56 border border-gray-300 rounded-lg px-3 py-2 text-xs font-mono bg-white outline-none focus:border-blue-500"
                  />
                  <input 
                    type="text" 
                    value={ev.description}
                    disabled={isReadOnly}
                    onChange={e => handleEventChange(idx, 'description', e.target.value)}
                    placeholder="Deskripsi Kegiatan"
                    className="flex-1 min-w-[180px] border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white outline-none focus:border-blue-500"
                  />
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <select
                      value={evType}
                      disabled={isReadOnly}
                      onChange={(e) => handleEventChange(idx, 'eventType', e.target.value)}
                      className={`text-xs font-semibold rounded-lg px-2.5 py-2 border outline-none cursor-pointer ${CALENDAR_EVENT_TYPE_META[evType].badgeClass}`}
                    >
                      <option value="HOLIDAY">Libur Resmi / Cuti</option>
                      <option value="EXAM">Pekan Ujian / Asesmen</option>
                      <option value="ACTIVITY">Kegiatan Non-KBM</option>
                      <option value="INFO">Info (KBM Normal)</option>
                    </select>

                    {showGradeScope && (
                      <select
                        value={currentGrade}
                        disabled={isReadOnly}
                        onChange={(e) => handleEventChange(idx, 'affectedGrades', [e.target.value])}
                        title="Cakupan tingkat kelas yang terdampak agenda ini"
                        className="text-xs font-medium rounded-lg px-2.5 py-2 border border-gray-300 bg-white text-gray-700 outline-none focus:border-blue-500"
                      >
                        {GRADE_SCOPE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    )}

                    {evType === 'ACTIVITY' && (
                      <label
                        className="flex items-center gap-1.5 text-xs text-gray-700 bg-white px-2.5 py-2 rounded-lg border border-gray-200 cursor-pointer"
                        title="Centang jika kegiatan ini menangguhkan KBM reguler dan memotong JP efektif"
                      >
                        <input
                          type="checkbox"
                          disabled={isReadOnly}
                          checked={Boolean(ev.suspendKbm)}
                          onChange={(e) => handleEventChange(idx, 'suspendKbm', e.target.checked)}
                          className="w-3.5 h-3.5 text-indigo-600 rounded border-gray-300"
                        />
                        <span>Potong KBM</span>
                      </label>
                    )}

                    {ev.source === 'exam_sync' && (
                      <span
                        className="text-[10px] font-bold px-2 py-1 rounded bg-amber-100 text-amber-800 border border-amber-200"
                        title="Tersinkron otomatis dari publikasi Manajemen Ujian"
                      >
                        Sync Ujian
                      </span>
                    )}

                    <button
                      type="button"
                      disabled={isReadOnly}
                      onClick={() => removeEvent(idx)}
                      className="p-2 text-red-500 hover:bg-red-50 rounded-lg disabled:opacity-40"
                      title="Hapus agenda"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="mt-6 flex justify-end items-center space-x-4">
            {saveMessage && (
              <span className={`text-sm font-medium ${saveMessage.includes('Gagal') ? 'text-red-500' : 'text-green-600'}`}>
                {saveMessage}
              </span>
            )}
            <button 
              onClick={saveToFirebase}
              disabled={loading || isReadOnly}
              className="bg-green-600 text-white px-6 py-2 rounded-lg font-bold shadow hover:bg-green-700 disabled:opacity-50 transition-colors flex items-center"
            >
              {loading ? "Menyimpan..." : <><CheckCircle2 className="w-5 h-5 mr-2" /> Simpan Kalender Akademik</>}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

