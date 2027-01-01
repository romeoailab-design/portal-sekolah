import React, { useEffect, useRef, useState } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { useTenant } from '../../foundation/tenant/TenantContext';
import { Award, TrendingUp, Calendar, BookOpen, User, QrCode, CreditCard, PlusCircle, CheckCircle2, Clock, XCircle, Trash2, Upload, Lock, RefreshCw, Copy, Check, Unlink, Moon, ShieldCheck } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { getAcademicCalendar } from '../../domains/academic/services';
import { getCurriculumMasterResult } from '../../domains/teacher/services';
import {
  resolveEffectiveBellConfig,
  getPeriodClockRange,
  type MasterBellConfigInput,
} from '../../lib/bellScheduleUtils';
import { 
  generateParentLinkCodeApi, getStudentParentConnectionsApi, revokeParentConnectionApi, ConnectedParentConnection,
  getStudentPayments, getStudentBillingEvents, createStudentPayment, deleteStudentPayment,
  updateStudentProfile, getStudentClasses, getStudentSchedulesByClass, getGlobalSettings
} from "../../domains/student/services";
import SchoolNotReadyBanner from '../../components/onboarding/SchoolNotReadyBanner';
import StudentCardPreview from '../../components/student/StudentCardPreview';
import StudentLmsPanel from './StudentLmsPanel';
import AlumniBookShelfView from './AlumniBookShelfView';
import PublishedRaportViewerCard from '../../components/academic/PublishedRaportViewerCard';
import StudentBiodataFormCard from '../../components/academic/StudentBiodataFormCard';
import StudentDailyReflectionCard from '../../components/student/StudentDailyReflectionCard';
import StudentDisciplineLeaderboardCard from '../../components/student/StudentDisciplineLeaderboardCard';
import StudentEngagementHub from '../../components/student/StudentEngagementHub';
import AccountSecurityCard from '../../components/auth/AccountSecurityCard';
import PassportPhotoCropperModal from '../../components/shared/PassportPhotoCropperModal';
import { StudentCardTemplateConfig, createDefaultStudentCardConfig } from '../../lib/studentCardRenderer';
import { useRegisterTutorTab } from '../../contexts/TutorContext';

export default function StudentDashboard() {
  const { profile, refreshProfile } = useAuth();
  const { activeTenant } = useTenant();
  const [activeTab, setActiveTab] = useState<'dashboard' | 'schedule' | 'lms' | 'engagement' | 'payment' | 'profile'>('dashboard');
  useRegisterTutorTab(activeTab, (tab) => setActiveTab(tab as any));
  const [showIdCard, setShowIdCard] = useState(false);
  const [cardConfig, setCardConfig] = useState<StudentCardTemplateConfig | null>(null);
  const [liveSemesterPoints, setLiveSemesterPoints] = useState<number | null>(null);
  const [liveMonthPoints, setLiveMonthPoints] = useState<number | null>(null);

  useEffect(() => {
    if (!showIdCard) return;
    let active = true;
    const loadCardConfig = async () => {
      const tenantId = activeTenant?.id || 'default';
      try {
        const [tplSnap, spSnap] = await Promise.all([
          getDoc(doc(db, 'student_card_templates', tenantId)).catch(() => null),
          getDoc(doc(db, 'school_profiles', tenantId)).catch(() => null),
        ]);
        const sp = spSnap?.exists() ? (spSnap.data() as any) : {};
        const defaults = createDefaultStudentCardConfig({
          tenantId,
          schoolName: sp.schoolName || sp.name || activeTenant?.name || 'PORTAL SEKOLAH',
          schoolSubtitle: sp.address || (sp.npsn ? `NPSN: ${sp.npsn}` : 'Identitas Resmi Peserta Didik'),
          schoolLogoUrl: sp.logoUrl || sp.logo || '',
          principalName: sp.principalName || sp.headmasterName || 'Kepala Sekolah',
        });
        if (!active) return;
        if (tplSnap && tplSnap.exists()) {
          const saved = tplSnap.data() as Partial<StudentCardTemplateConfig>;
          setCardConfig({
            ...defaults,
            ...saved,
            tenantId,
            photoBox: { ...defaults.photoBox, ...(saved.photoBox || {}) },
            textBlock: { ...defaults.textBlock, ...(saved.textBlock || {}) },
            qrBox: { ...defaults.qrBox, ...(saved.qrBox || {}) },
          });
        } else {
          setCardConfig(defaults);
        }
      } catch (err) {
        console.error('Failed to load school card template:', err);
        if (active) {
          setCardConfig(createDefaultStudentCardConfig({ tenantId, schoolName: activeTenant?.name }));
        }
      }
    };
    loadCardConfig();
    return () => {
      active = false;
    };
  }, [showIdCard, activeTenant?.id, activeTenant?.name]);

  // Graduated Alumni strictly see ONLY their Licensed Book Shelf & Profile (no active class / tasks / SPP)
  if (profile?.role === 'student' && String((profile as any)?.status || '').toLowerCase() === 'graduated') {
    return <AlumniBookShelfView profile={profile} />;
  }

  return (
    <div className="space-y-6">
      <SchoolNotReadyBanner roleLabel="Siswa" />
      <div className="bg-white rounded-2xl shadow-[0_1px_2px_rgba(0,0,0,0.04)] border border-neutral-900/[0.08] overflow-hidden">
        <div className="p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-xl sm:text-2xl font-semibold tracking-[-0.015em] text-neutral-900">
                {profile?.name || 'Portal Siswa'}
              </h2>
              {profile?.className && (
                <span className="font-mono tabular-nums px-2 py-0.5 bg-neutral-100 text-neutral-700 rounded-md text-xs font-medium border border-neutral-900/[0.08]">
                  Kelas {profile.className}
                </span>
              )}
            </div>
            <p className="text-sm text-neutral-500 mt-1">
              Portal pembelajaran, jadwal pelajaran, dan rekap poin kedisiplinan
            </p>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <a
                href={(() => {
                  try {
                    const mode = localStorage.getItem('tenantRoutingMode');
                    const sub = localStorage.getItem('lastTenantSubdomain');
                    if (mode === 'saas' && sub) return `/s/${sub}/ujian`;
                  } catch {
                    // ignore
                  }
                  return '/ujian';
                })()}
                className="inline-flex items-center gap-2 text-xs sm:text-sm bg-blue-700 hover:bg-blue-800 text-white font-medium transition-colors duration-150 rounded-lg px-3.5 py-2"
              >
                <ShieldCheck className="w-4 h-4" strokeWidth={1.5} />
                <span>Portal ujian (CBT)</span>
              </a>
              <button
                type="button"
                className="inline-flex items-center gap-2 text-xs sm:text-sm bg-white hover:bg-neutral-50 text-neutral-800 font-medium transition-colors duration-150 border border-neutral-900/[0.12] rounded-lg px-3.5 py-2"
                onClick={() => setShowIdCard(true)}
              >
                <User className="w-4 h-4 text-neutral-500" strokeWidth={1.5} />
                <span>Lihat kartu pelajar</span>
              </button>
            </div>
          </div>

          <div className="bg-neutral-50 px-5 py-3.5 rounded-xl border border-neutral-900/[0.08] w-full sm:w-auto sm:min-w-[176px]">
            <div className="flex items-center justify-between gap-2 text-neutral-500">
              <span className="text-xs font-medium">Total poin</span>
              <Award className="w-4 h-4 text-neutral-400" strokeWidth={1.5} />
            </div>
            <div className="font-mono tabular-nums text-3xl font-medium text-neutral-900 mt-1 leading-none">
              {liveSemesterPoints ?? profile?.points ?? 0}
            </div>
            {liveMonthPoints !== null && (
              <div className="font-mono tabular-nums text-xs text-emerald-700 mt-1.5 font-medium">
                +{liveMonthPoints} poin bulan ini
              </div>
            )}
          </div>
        </div>

        <div className="px-4 sm:px-5 py-2.5 bg-neutral-50/80 border-t border-neutral-900/[0.06]">
          <nav className="flex items-center gap-1 overflow-x-auto" aria-label="Navigasi Portal Siswa">
            {['dashboard', 'schedule', 'lms', 'engagement', 'payment', 'profile'].map(tab => (
              <button
                key={tab}
                data-tour={`tour-tab-${tab}`}
                onClick={() => setActiveTab(tab as any)}
                className={`whitespace-nowrap px-3.5 py-1.5 rounded-lg border font-medium text-xs sm:text-[13px] transition-colors duration-150 ${
                  activeTab === tab
                    ? 'bg-white text-neutral-900 border-neutral-900/[0.08] shadow-[0_1px_2px_rgba(0,0,0,0.05)]'
                    : 'border-transparent text-neutral-600 hover:text-neutral-900 hover:bg-neutral-200/50'
                }`}
              >
                {tab === 'dashboard'
                  ? 'Dashboard'
                  : tab === 'schedule'
                    ? 'Jadwal'
                    : tab === 'lms'
                      ? 'Kelas Digital'
                      : tab === 'engagement'
                        ? 'Minat & Ekskul'
                        : tab === 'payment'
                          ? 'Pembayaran'
                          : 'Profil'}
              </button>
            ))}
          </nav>
        </div>
      </div>

      {activeTab === 'dashboard' && (
        <div className="space-y-6">
          <StudentDailyReflectionCard
            studentId={profile?.uid}
            studentName={profile?.name}
            className={profile?.className}
            tenantId={activeTenant?.id}
          />
          <PublishedRaportViewerCard
            studentId={profile?.uid}
            tenantId={activeTenant?.id}
            schoolName={activeTenant?.name}
          />
          <DashboardTab
            tenantId={activeTenant?.id}
            studentUid={profile?.uid}
            className={profile?.className}
            onPointsLoaded={(semPts, monPts) => {
              setLiveSemesterPoints(semPts);
              setLiveMonthPoints(monPts);
            }}
          />
        </div>
      )}
      {activeTab === 'schedule' && <ScheduleTab profile={profile} />}
      {activeTab === 'lms' && <StudentLmsPanel profile={profile} />}
      {activeTab === 'engagement' && <StudentEngagementHub profile={profile} />}
      {activeTab === 'payment' && <PaymentTab profile={profile} />}
      {activeTab === 'profile' && <ProfileTab profile={profile} refreshProfile={refreshProfile} />}

      {showIdCard && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4">
          <div className="bg-white rounded-2xl shadow-[0_8px_24px_rgba(0,0,0,0.12)] border border-neutral-900/[0.08] w-full max-w-xl overflow-hidden relative">
            <div className="px-6 py-4 border-b border-neutral-900/[0.08] flex items-center justify-between bg-neutral-50">
              <div>
                <h3 className="font-semibold text-neutral-900 flex items-center gap-2 text-base">
                  <CreditCard className="w-4 h-4 text-neutral-500" strokeWidth={1.5} />
                  Kartu pelajar digital resmi
                </h3>
                <p className="text-xs text-neutral-500 mt-0.5">
                  Desain standar CR80 dari Tata Usaha sekolah — tunjukkan kode QR untuk presensi dan layanan sekolah
                </p>
              </div>
              <button
                onClick={() => setShowIdCard(false)}
                className="text-neutral-400 hover:text-neutral-700 p-1.5 rounded-lg hover:bg-neutral-200/70 transition-colors duration-150"
                aria-label="Tutup kartu pelajar"
              >
                <XCircle className="w-5 h-5" strokeWidth={1.5} />
              </button>
            </div>
            <div className="p-6">
              {cardConfig ? (
                <StudentCardPreview
                  student={{
                    uid: profile?.uid || '',
                    name: profile?.name || 'Nama Siswa',
                    nis: (profile as any)?.nis || '',
                    nisn: profile?.nisn || '',
                    className: profile?.className || '',
                    address: (profile as any)?.address || (profile as any)?.alamat || '',
                    photoUrl: profile?.photoUrl || '',
                  }}
                  config={cardConfig}
                  allowDownload
                />
              ) : (
                <div className="py-16 flex justify-center">
                  <div className="animate-spin h-7 w-7 border-2 border-blue-700 rounded-full border-t-transparent" />
                </div>
              )}
              {(!profile?.photoUrl || !(profile as any)?.address) && (
                <p className="mt-4 text-xs text-amber-900 bg-amber-50 border border-amber-200/80 rounded-lg p-3 leading-relaxed">
                  Foto 3×4 atau alamat singkat Anda belum lengkap. Anda dapat melengkapinya di tab <strong className="font-medium">Profil</strong> atau melalui Tata Usaha (TU).
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function DashboardTab({
  tenantId,
  studentUid,
  className,
  onPointsLoaded,
}: {
  tenantId?: string;
  studentUid?: string;
  className?: string;
  onPointsLoaded?: (semesterPoints: number, monthPoints: number) => void;
}) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <div className="lg:col-span-2 space-y-6">
        <StudentDisciplineLeaderboardCard
          tenantId={tenantId}
          studentUid={studentUid}
          className={className}
          onPointsLoaded={onPointsLoaded}
        />
      </div>
      <div className="space-y-6">
        <div className="bg-white rounded-2xl shadow-[0_1px_2px_rgba(0,0,0,0.04)] border border-neutral-900/[0.08] p-5 space-y-3">
          <h3 className="text-sm font-semibold text-neutral-900 flex items-center gap-2">
            <Award className="w-4 h-4 text-neutral-500" strokeWidth={1.5} />
            Cara meraih poin disiplin
          </h3>
          <ul className="divide-y divide-neutral-900/[0.06] text-xs text-neutral-600">
            <li className="flex items-center justify-between py-2 gap-3">
              <span>Hadir tepat waktu</span>
              <span className="font-mono tabular-nums font-medium text-emerald-700 shrink-0">+4 poin</span>
            </li>
            <li className="flex items-center justify-between py-2 gap-3">
              <span>Dispensasi / tugas sekolah (OSIS/lomba)</span>
              <span className="font-mono tabular-nums font-medium text-emerald-700 shrink-0">+4 poin</span>
            </li>
            <li className="flex items-center justify-between py-2 gap-3">
              <span>Kumpul tugas / LKS tepat waktu</span>
              <span className="font-mono tabular-nums font-medium text-blue-700 shrink-0">+5 poin</span>
            </li>
            <li className="flex items-center justify-between py-2 gap-3">
              <span>Tugas terlambat / terlambat masuk</span>
              <span className="font-mono tabular-nums font-medium text-amber-700 shrink-0">+2 poin</span>
            </li>
            <li className="flex items-center justify-between py-2 gap-3">
              <span>Apresiasi / prestasi dari guru</span>
              <span className="font-mono tabular-nums font-medium text-blue-700 shrink-0">+3 s.d. +10</span>
            </li>
            <li className="flex items-center justify-between py-2 gap-3">
              <span>Alfa (tanpa keterangan)</span>
              <span className="font-mono tabular-nums font-medium text-neutral-500 shrink-0">0 poin</span>
            </li>
          </ul>
        </div>
        <div className="bg-white rounded-2xl shadow-[0_1px_2px_rgba(0,0,0,0.04)] border border-neutral-900/[0.08] p-5">
          <h3 className="text-sm font-semibold text-neutral-900 mb-2">Pengumuman</h3>
          <p className="text-neutral-500 text-xs leading-relaxed">Pengumuman resmi sekolah dan pembinaan wali kelas muncul di sini.</p>
        </div>
      </div>
    </div>
  );
}

function ScheduleTab({ profile }: { profile: any }) {
  const [schedules, setSchedules] = useState<any[]>([]);
  const [academicEvents, setAcademicEvents] = useState<any[]>([]);
  const [masterBellConfig, setMasterBellConfig] = useState<MasterBellConfigInput | null>(null);
  const [classes, setClasses] = useState<any[]>([]);
  const [selectedClassId, setSelectedClassId] = useState<string>('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const fetchData = async () => {
      setLoading(true);
      try {
        const [clsRes, calRes, masterRes] = await Promise.all([
          getStudentClasses(),
          getAcademicCalendar(),
          getCurriculumMasterResult().catch(() => null),
        ]);
        const clsList = clsRes.isSuccess ? clsRes.getValue() : [];
        setClasses(clsList);
        
        const studentClass = clsList.find((c: any) => c.id === profile?.classId || c.name === profile?.className || c.students?.some((s: any) => s.uid === profile?.uid));
        if (studentClass) {
           setSelectedClassId(studentClass.id);
        } else if (clsList.length > 0) {
           setSelectedClassId(clsList[0].id);
        }

        if (calRes.isSuccess && calRes.getValue()?.academic_calendar) {
          setAcademicEvents(calRes.getValue()!.academic_calendar);
        }
        if (masterRes && masterRes.isSuccess && masterRes.getValue()) {
          setMasterBellConfig(masterRes.getValue());
        }
      } catch (e) {
        console.error(e);
      } finally {
        setLoading(false);
      }
    };
    fetchData();
  }, [profile?.uid]);

  useEffect(() => {
    if (!selectedClassId) return;
    const fetchSched = async () => {
      try {
        const snapRes = await getStudentSchedulesByClass(selectedClassId);
        setSchedules(snapRes.isSuccess ? snapRes.getValue() : []);
      } catch (e) {
        console.error(e);
      }
    };
    fetchSched();
  }, [selectedClassId]);

  const days = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

  return (
    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h3 className="text-lg font-bold text-gray-900 flex items-center">
            <BookOpen className="w-5 h-5 text-blue-600 mr-2" />
            Jadwal Pelajaran
          </h3>
          <p className="text-sm text-gray-500 mt-1">Lihat jadwal kelas Anda berdasarkan kalender akademik</p>
        </div>
        <select 
          value={selectedClassId} 
          onChange={e => setSelectedClassId(e.target.value)}
          className="border border-gray-300 rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-blue-500"
        >
           {classes.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>

      {loading ? (
        <div className="text-center py-8 text-gray-500">Memuat jadwal...</div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {days.map((day, dayIdx) => {
            const toFiniteIdx = (val: unknown): number | null => {
              if (val === undefined || val === null || val === '') return null;
              const n = Number(val);
              return Number.isFinite(n) ? n : null;
            };
            const daySchedules = schedules
              .filter((s) => s.day === day || toFiniteIdx(s.dayIndex) === dayIdx)
              .sort((a, b) => {
                const aP = toFiniteIdx(a.periodIndex);
                const bP = toFiniteIdx(b.periodIndex);
                if (aP !== null && bP !== null) return aP - bP;
                return String(a.startTime || '').localeCompare(String(b.startTime || ''));
              });
            
            // Generate exact date for this weekday in current week
            const curr = new Date();
            const currentDayIndex = curr.getDay() === 0 ? 7 : curr.getDay(); // Mon=1, Sun=7
            const first = curr.getDate() - currentDayIndex + 1; 
            const d = new Date(curr);
            d.setDate(first + dayIdx);
            
            const yyyy = d.getFullYear();
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const dd = String(d.getDate()).padStart(2, '0');
            const dateStr = `${yyyy}-${mm}-${dd}`;
            const dayBell = resolveEffectiveBellConfig(masterBellConfig, { dateIso: dateStr });
            const isFriday = dayIdx === 4;
            
            let holidayName = null;
            for (const ev of academicEvents) {
              if (ev.isHoliday) {
                if (ev.date === dateStr) {
                  holidayName = ev.description;
                  break;
                }
                if (ev.date.includes(' to ')) {
                  const [start, end] = ev.date.split(' to ');
                  if (dateStr >= start && dateStr <= end) {
                    holidayName = ev.description;
                    break;
                  }
                }
              }
            }

            return (
              <div key={day} className="border border-gray-200 rounded-xl overflow-hidden">
                <div className="bg-gray-50 px-4 py-2 border-b border-gray-200 flex justify-between items-center gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-bold text-gray-700">{day}</span>
                    {dayBell.isSpecialActive && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200 truncate">
                        <Moon className="w-2.5 h-2.5 shrink-0" />
                        {dayBell.activeLabel}
                      </span>
                    )}
                  </div>
                  <span className="text-xs font-medium text-gray-500 bg-white px-2 py-1 rounded shadow-sm border border-gray-100 shrink-0">{dateStr}</span>
                </div>
                <div className="p-4 space-y-3">
                  {holidayName ? (
                    <div className="flex flex-col items-center justify-center p-6 text-center bg-blue-50 border border-blue-100 rounded-lg">
                      <div className="w-12 h-12 bg-white rounded-full flex items-center justify-center shadow-sm mb-3">
                        <Calendar className="w-6 h-6 text-blue-600" />
                      </div>
                      <h5 className="font-bold text-blue-900 mb-1">Kegiatan Diliburkan</h5>
                      <p className="text-sm text-blue-700">{holidayName}</p>
                    </div>
                  ) : daySchedules.length > 0 ? daySchedules.map(sched => {
                    const pIdx = toFiniteIdx(sched.periodIndex);
                    const hasLegacyClock = Boolean(sched.startTime && sched.endTime);
                    const computedClock =
                      pIdx !== null && (masterBellConfig || !hasLegacyClock)
                        ? getPeriodClockRange(dayBell.bell, {
                            isFriday,
                            startPeriodIndex: pIdx,
                            endPeriodIndex: pIdx + Math.max(0, Number(sched.duration || 1) - 1),
                          })
                        : `${sched.startTime || ''} - ${sched.endTime || ''}`;
                    return (
                      <div key={sched.id} className="flex justify-between items-start border-b border-gray-100 pb-2 last:border-0 last:pb-0 gap-2">
                        <div>
                          <div className="font-semibold text-gray-900 text-sm">{sched.subject}</div>
                          <div className="text-xs text-gray-500">{sched.teacherName || (pIdx !== null ? `Jam ke-${pIdx + 1}` : '')}</div>
                        </div>
                        <div className={`text-xs font-medium px-2 py-1 rounded shrink-0 ${dayBell.isSpecialActive ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-blue-50 text-blue-700'}`}>
                          {computedClock}
                        </div>
                      </div>
                    );
                  }) : (
                    <div className="text-center text-sm text-gray-400 italic py-2">Tidak ada jadwal</div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function PaymentTab({ profile }: { profile: any }) {
  const { activeTenant } = useTenant();
  const [billings, setBillings] = useState<any[]>([]);
  const [payments, setPayments] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  
  const [showPaymentForm, setShowPaymentForm] = useState(false);
  const [selectedBillingId, setSelectedBillingId] = useState<string>('');
  
  const [payAmount, setPayAmount] = useState('');
  const [payMonth, setPayMonth] = useState('');
  const [payYear, setPayYear] = useState(new Date().getFullYear().toString());
  const [payMethod, setPayMethod] = useState('transfer');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const selectedBilling = billings.find((b) => b.id === selectedBillingId) || null;

  useEffect(() => {
    fetchData();
  }, [profile?.uid, activeTenant?.id]);

  const fetchData = async () => {
    if (!profile?.uid) return;
    setLoading(true);
    try {
      const tenantId = activeTenant?.id;
      const matchTenant = (x: any) => !tenantId || tenantId === 'default' || !x?.tenantId || x.tenantId === tenantId;

      const clsRes = await getStudentClasses();
      const clsList = (clsRes.isSuccess ? clsRes.getValue() : []).filter(matchTenant);
      const studentClass = clsList.find(
        (c: any) =>
          c.id === profile?.classId ||
          c.name === profile?.className ||
          c.students?.some((s: any) => s.uid === profile?.uid)
      );

      const billRes = await getStudentBillingEvents();
      const allBills = (billRes.isSuccess ? billRes.getValue() : []).filter(matchTenant);

      const myBills = allBills.filter((b: any) => {
        if (b.targetType === 'all') return true;
        if (b.targetType === 'class') {
          const normTarget = String(b.targetValue || '').trim().toLowerCase();
          const classMatched =
            (studentClass &&
              (String(studentClass.id || '').trim().toLowerCase() === normTarget ||
                String(studentClass.name || '').trim().toLowerCase() === normTarget)) ||
            (profile?.classId && String(profile.classId).trim().toLowerCase() === normTarget) ||
            (profile?.className && String(profile.className).trim().toLowerCase() === normTarget);
          if (classMatched) return true;
        }
        if (b.targetType === 'student' && b.targetValue === profile.uid) return true;
        return false;
      });
      setBillings(myBills);

      const payRes = await getStudentPayments(profile.uid);
      if (payRes.isSuccess) {
        setPayments(payRes.getValue().filter(matchTenant));
      }
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  };

  const handleOpenAjukanModal = () => {
    const firstBill = billings[0] || null;
    setSelectedBillingId(firstBill?.id || '');
    setPayAmount(firstBill?.amount ? String(firstBill.amount) : '');
    setPayMonth('');
    setPayYear(new Date().getFullYear().toString());
    setPayMethod('transfer');
    setShowPaymentForm(true);
  };

  const handleSelectBillingChange = (billingId: string) => {
    setSelectedBillingId(billingId);
    const chosen = billings.find((b) => b.id === billingId);
    setPayAmount(chosen?.amount ? String(chosen.amount) : '');
    setPayMonth('');
  };

  const formatPaymentDate = (val: any): string => {
    if (!val) return '-';
    if (typeof val?.toMillis === 'function') {
      return new Date(val.toMillis()).toLocaleDateString('id-ID');
    }
    if (typeof val?.seconds === 'number') {
      return new Date(val.seconds * 1000).toLocaleDateString('id-ID');
    }
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? '-' : d.toLocaleDateString('id-ID');
  };

  const getPaymentSortTime = (val: any): number => {
    if (!val) return 0;
    if (typeof val?.toMillis === 'function') return val.toMillis();
    if (typeof val?.seconds === 'number') return val.seconds * 1000;
    const t = new Date(val).getTime();
    return Number.isNaN(t) ? 0 : t;
  };

  const submitPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedBilling || !profile?.uid) return;
    setIsSubmitting(true);
    try {
      const paymentData: any = {
        tenantId: activeTenant?.id || 'default',
        billingId: selectedBilling.id,
        billingEventId: selectedBilling.id,
        billingEventTitle: selectedBilling.title,
        title: selectedBilling.title,
        studentId: profile.uid,
        studentName: profile.name || 'Siswa',
        nisn: profile.nisn || '-',
        studentClass: profile.className || profile.classId || '-',
        amount: Number(payAmount),
        method: payMethod,
        status: 'pending',
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      if (selectedBilling.billingType === 'monthly') {
        paymentData.month = payMonth;
        paymentData.months = payMonth ? [payMonth] : [];
        paymentData.year = payYear;
      }

      // Deteksi cicilan (kurang dari nominal standar sekali bayar)
      const currentPaid = payments
        .filter(
          (p) =>
            (p.billingId === selectedBilling.id || p.billingEventId === selectedBilling.id) &&
            p.status !== 'rejected'
        )
        .reduce((acc, p) => acc + (Number(p.amount) || 0), 0);
      if (selectedBilling.billingType !== 'monthly' && Number(payAmount) + currentPaid < selectedBilling.amount) {
        paymentData.isInstallment = true;
      }

      const res = await createStudentPayment(paymentData);
      if (res.isSuccess) {
        alert('Pengajuan pembayaran berhasil dikirim. Menunggu verifikasi Bendahara.');
        setShowPaymentForm(false);
        await fetchData();
      } else {
        alert('Gagal mengajukan pembayaran: ' + (res.isFailure ? res.getError() : 'Kesalahan internal'));
      }
    } catch (e) {
      console.error(e);
      alert('Gagal mengajukan pembayaran');
    } finally {
      setIsSubmitting(false);
    }
  };

  const selectedBillingPaidTotal = selectedBilling
    ? payments
        .filter(
          (p) =>
            (p.billingId === selectedBilling.id || p.billingEventId === selectedBilling.id) &&
            p.status === 'approved'
        )
        .reduce((acc, p) => acc + (Number(p.amount) || 0), 0)
    : 0;

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-5">
          <div>
            <h3 className="text-lg font-bold text-gray-900 flex items-center">
              <CreditCard className="w-5 h-5 text-blue-600 mr-2" />
              Riwayat &amp; Administrasi Pembayaran
            </h3>
            <p className="text-xs text-gray-500 mt-0.5">
              Ajukan konfirmasi pembayaran sekolah dan pantau status verifikasi dari Bendahara.
            </p>
          </div>
          <button
            type="button"
            onClick={handleOpenAjukanModal}
            disabled={loading || billings.length === 0}
            className="inline-flex items-center justify-center gap-2 bg-blue-600 hover:bg-blue-700 text-white px-4 py-2.5 rounded-xl text-sm font-bold transition-colors disabled:opacity-50 shrink-0 shadow-xs"
          >
            <PlusCircle className="w-4 h-4" />
            <span>Ajukan Pembayaran</span>
          </button>
        </div>

        {loading ? (
          <div className="py-8 text-center text-gray-500 text-sm">Memuat riwayat pembayaran...</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-gray-50 border-b border-gray-100 text-gray-500 uppercase text-xs">
                <tr>
                  <th className="px-4 py-3">Tanggal</th>
                  <th className="px-4 py-3">Jenis Pembayaran</th>
                  <th className="px-4 py-3">Metode</th>
                  <th className="px-4 py-3">Nominal</th>
                  <th className="px-4 py-3">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {payments.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-10 text-center text-gray-500 text-sm">
                      {billings.length === 0
                        ? 'Belum ada jenis pembayaran aktif dari Bendahara sekolah.'
                        : 'Belum ada riwayat pembayaran. Klik "Ajukan Pembayaran" untuk mencatat pembayaran baru.'}
                    </td>
                  </tr>
                ) : (
                  [...payments]
                    .sort((a, b) => getPaymentSortTime(b.createdAt) - getPaymentSortTime(a.createdAt))
                    .map((p) => {
                      const bill = billings.find(
                        (b) => b.id === p.billingId || b.id === p.billingEventId
                      );
                      return (
                        <tr key={p.id} className="hover:bg-gray-50">
                          <td className="px-4 py-3 text-gray-700">{formatPaymentDate(p.createdAt)}</td>
                          <td className="px-4 py-3 font-medium text-gray-900">
                            {bill ? bill.title : p.billingEventTitle || p.title || 'Pembayaran Sekolah'}
                            {p.month && (
                              <span className="ml-2 inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-100 text-blue-800">
                                {p.month} {p.year || ''}
                              </span>
                            )}
                            {p.isInstallment && (
                              <span className="ml-2 inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-orange-100 text-orange-800 border border-orange-200">
                                Cicilan
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-3 uppercase text-xs font-semibold text-gray-600">{p.method || '-'}</td>
                          <td className="px-4 py-3 font-bold text-gray-900">
                            Rp {Number(p.amount || 0).toLocaleString('id-ID')}
                          </td>
                          <td className="px-4 py-3">
                            {p.status === 'approved' ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 text-xs font-bold">
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                Disetujui
                              </span>
                            ) : p.status === 'rejected' ? (
                              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full bg-rose-50 text-rose-700 text-xs font-bold">
                                Ditolak
                              </span>
                            ) : (
                              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-800 text-xs font-bold">
                                Menunggu Verifikasi
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {showPaymentForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md overflow-hidden">
            <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-gray-50">
              <h3 className="font-bold text-gray-900">Ajukan Pembayaran</h3>
              <button
                type="button"
                onClick={() => setShowPaymentForm(false)}
                className="text-gray-400 hover:text-gray-600"
              >
                <XCircle className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={submitPayment} className="p-6 space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Pilih Jenis Pembayaran
                </label>
                <select
                  required
                  value={selectedBillingId}
                  onChange={(e) => handleSelectBillingChange(e.target.value)}
                  className="w-full p-2.5 border border-gray-300 rounded-lg bg-white text-sm focus:ring-blue-500 focus:border-blue-500"
                >
                  <option value="">-- Pilih pos pembayaran --</option>
                  {billings.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.title} — Rp {Number(b.amount || 0).toLocaleString('id-ID')} (
                      {b.billingType === 'monthly' ? 'Bulanan' : 'Insidental'})
                    </option>
                  ))}
                </select>
                {selectedBilling && (
                  <p className="text-xs text-gray-500 mt-1.5">
                    Nominal standar: <strong>Rp {Number(selectedBilling.amount || 0).toLocaleString('id-ID')}</strong>
                    {selectedBillingPaidTotal > 0 && (
                      <span>
                        {' '}
                        · Tercatat terverifikasi: <strong className="text-emerald-700">Rp {selectedBillingPaidTotal.toLocaleString('id-ID')}</strong>
                      </span>
                    )}
                  </p>
                )}
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Nominal Pembayaran (Rp)</label>
                <input 
                  type="number" 
                  min="1"
                  required
                  value={payAmount} 
                  onChange={e => setPayAmount(e.target.value)} 
                  className="w-full p-2 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500" 
                />
              </div>
              {selectedBilling?.billingType === 'monthly' && (
                <div className="flex gap-4">
                  <div className="flex-1">
                    <label className="block text-sm font-medium text-gray-700 mb-1">Pilih Bulan</label>
                    <select 
                      required
                      value={payMonth} 
                      onChange={e => setPayMonth(e.target.value)} 
                      className="w-full p-2 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500"
                    >
                      <option value="">-- Pilih Bulan --</option>
                      {['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'].map(m => (
                        <option key={m} value={m}>{m}</option>
                      ))}
                    </select>
                  </div>
                  <div className="flex-1">
                    <label className="block text-sm font-medium text-gray-700 mb-1">Tahun</label>
                    <select 
                      required
                      value={payYear} 
                      onChange={e => setPayYear(e.target.value)} 
                      className="w-full p-2 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500"
                    >
                      <option value="">-- Tahun --</option>
                      {Array.from({length: 5}, (_, i) => new Date().getFullYear() - 2 + i).map(y => (
                        <option key={y} value={y}>{y}</option>
                      ))}
                    </select>
                  </div>
                </div>
              )}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Metode Pembayaran</label>
                <select 
                  value={payMethod} 
                  onChange={e => setPayMethod(e.target.value)} 
                  className="w-full p-2 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500"
                >
                  <option value="transfer">Transfer Bank</option>
                  <option value="cash">Tunai (ke TU/Bendahara)</option>
                  <option value="qris">QRIS</option>
                </select>
              </div>
              <div className="pt-4 flex justify-end gap-3">
                <button type="button" onClick={() => setShowPaymentForm(false)} className="px-4 py-2 text-gray-600 bg-gray-100 hover:bg-gray-200 rounded-lg font-medium transition-colors">Batal</button>
                <button type="submit" disabled={isSubmitting} className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-medium transition-colors disabled:opacity-50">
                  {isSubmitting ? 'Memproses...' : 'Ajukan Pembayaran'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

function ProfileTab({ profile, refreshProfile }: { profile: any; refreshProfile: () => Promise<void> }) {
  const { activeTenant } = useTenant();
  const [parentCode, setParentCode] = useState('');
  const [codeExpiresAt, setCodeExpiresAt] = useState<number>(0);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(0);
  const [regeneratingCode, setRegeneratingCode] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [parents, setParents] = useState<ConnectedParentConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [isEditing, setIsEditing] = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [pendingCropFile, setPendingCropFile] = useState<File | null>(null);
  const [photoLockedBySchool, setPhotoLockedBySchool] = useState(false);
  const [editData, setEditData] = useState({ name: '', phone: '', address: '', photoUrl: '' });
  const photoInputRef = useRef<HTMLInputElement>(null);

  const handlePhotoSelected = (file: File | undefined) => {
    if (!file || !profile?.uid || photoLockedBySchool) return;
    setPendingCropFile(file);
    if (photoInputRef.current) photoInputRef.current.value = '';
  };

  const handlePhotoUpload = async (file: File | undefined) => {
    if (!file || !profile?.uid || photoLockedBySchool) return;
    setUploadingPhoto(true);
    try {
      const safeName = file.name.replace(/[^a-zA-Z0-9._\-]/g, '_');
      const tenantFolder = activeTenant?.id || 'default';
      const formData = new FormData();
      formData.append('file', file);
      formData.append('path', `student-cards/${tenantFolder}/photo_${profile.uid}_${Date.now()}_${safeName}`);
      const res = await fetch('/api/storage/upload', {
        method: 'POST',
        credentials: 'include',
        body: formData,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.url) {
        throw new Error(json?.error || 'Gagal mengunggah foto profil.');
      }
      setEditData((prev) => ({ ...prev, photoUrl: json.url }));
    } catch (err: any) {
      alert(err?.message || 'Gagal mengunggah pas foto.');
    } finally {
      setUploadingPhoto(false);
      if (photoInputRef.current) photoInputRef.current.value = '';
    }
  };

  useEffect(() => {
    fetchData();
  }, [profile?.uid, activeTenant?.id]);

  useEffect(() => {
    if (!codeExpiresAt) {
      setRemainingSeconds(0);
      return;
    }
    const tick = () => {
      const rem = Math.max(0, Math.floor((codeExpiresAt - Date.now()) / 1000));
      setRemainingSeconds(rem);
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [codeExpiresAt]);

  const fetchData = async () => {
    if (!profile?.uid) return;
    setLoading(true);
    setLinkError(null);
    try {
      const tenantId = activeTenant?.id || '';
      const [connRes, codeRes, settingsRes] = await Promise.all([
        getStudentParentConnectionsApi(tenantId),
        generateParentLinkCodeApi(tenantId, false),
        getGlobalSettings().catch(() => null),
      ]);
      if (connRes.isSuccess) {
        setParents(connRes.getValue());
      } else {
        setParents([]);
      }
      if (codeRes.isSuccess) {
        const info = codeRes.getValue();
        setParentCode(info.code);
        setCodeExpiresAt(info.expiresAt);
      } else if (codeRes.isFailure) {
        setLinkError(String(codeRes.getError()));
      }
      const gSettings = settingsRes?.isSuccess ? settingsRes.getValue() : null;
      setPhotoLockedBySchool(Boolean(gSettings?.lockStudentProfilePhoto));
      setEditData({
         name: profile.name || '',
         phone: profile.phone || profile.waNumber || '',
         address: profile.address || '',
         photoUrl: profile.photoUrl || ''
      });
    } catch (error) {
       console.error(error);
    } finally {
       setLoading(false);
    }
  };

  const handleRegenerateCode = async () => {
    setRegeneratingCode(true);
    setLinkError(null);
    try {
      const res = await generateParentLinkCodeApi(activeTenant?.id || '', true);
      if (res.isSuccess) {
        const info = res.getValue();
        setParentCode(info.code);
        setCodeExpiresAt(info.expiresAt);
      } else if (res.isFailure) {
        setLinkError(String(res.getError()));
      }
    } finally {
      setRegeneratingCode(false);
    }
  };

  const handleCopyCode = async () => {
    if (!parentCode) return;
    try {
      await navigator.clipboard.writeText(parentCode);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const handleRevokeParent = async (conn: ConnectedParentConnection) => {
    if (!window.confirm(`Putuskan akses pemantauan untuk "${conn.name}"?`)) return;
    setRevokingId(conn.id);
    setLinkError(null);
    try {
      const res = await revokeParentConnectionApi(conn.id, activeTenant?.id || '');
      if (res.isSuccess) {
        setParents((prev) => prev.filter((p) => p.id !== conn.id));
      } else if (res.isFailure) {
        setLinkError(String(res.getError()));
      }
    } finally {
      setRevokingId(null);
    }
  };

  const formatCountdown = (secs: number) => {
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    if (h > 0) {
      return `${h} jam ${String(m).padStart(2, '0')} mnt`;
    }
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  // Build tenant-scoped login deep-link so parent lands directly on THIS school's login page (never global SaaS login!)
  const schoolSlug = String((activeTenant as any)?.subdomain || activeTenant?.id || '').trim();
  const isLocalOrCoreHost =
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1', 'schoolsaas.com'].includes(
      window.location.hostname.toLowerCase().replace(/^www\./, '')
    );
  const inviteBasePath =
    schoolSlug && schoolSlug !== 'default' && isLocalOrCoreHost
      ? `/s/${encodeURIComponent(schoolSlug)}/login`
      : schoolSlug && schoolSlug !== 'default' && typeof window !== 'undefined' && window.location.pathname.startsWith('/s/')
        ? `/s/${encodeURIComponent(schoolSlug)}/login`
        : '/login';

  const qrDeepLink =
    parentCode && remainingSeconds > 0 && typeof window !== 'undefined'
      ? `${window.location.origin}${inviteBasePath}?linkParent=${encodeURIComponent(parentCode)}`
      : '';

  const handleShareInviteViaWa = () => {
    if (!qrDeepLink || !parentCode) return;
    const schoolName = activeTenant?.name || 'Sekolah';
    const stuName = profile?.name || 'Anak Anda';
    const text = [
      `Assalamu'alaikum / Halo Ayah/Bunda,`,
      ``,
      `Berikut tautan resmi Portal Orang Tua *${schoolName}* untuk memantau kehadiran, nilai, dan rapor *${stuName}* secara langsung:`,
      ``,
      `${qrDeepLink}`,
      ``,
      `Cukup klik tautan di atas lalu pilih *Masuk dengan Google* (1 klik).`,
      `Jika diminta kode manual, masukkan: *${parentCode}* (berlaku 24 jam, sekali pakai).`,
    ].join('\n');
    const rawParentWa = String((profile as any)?.waParentNumber || (profile as any)?.parentPhone || '')
      .replace(/\D+/g, '');
    const waTarget = rawParentWa.startsWith('0')
      ? `62${rawParentWa.slice(1)}`
      : rawParentWa.startsWith('8')
        ? `62${rawParentWa}`
        : rawParentWa;
    const waUrl = waTarget.length >= 9
      ? `https://wa.me/${waTarget}?text=${encodeURIComponent(text)}`
      : `https://wa.me/?text=${encodeURIComponent(text)}`;
    window.open(waUrl, '_blank', 'noopener,noreferrer');
  };

  const handleSave = async () => {
    if (!profile?.uid) return;
    try {
      const payload = photoLockedBySchool
        ? { name: editData.name, phone: editData.phone, address: editData.address }
        : editData;
      await updateStudentProfile(profile.uid, payload);
      await refreshProfile();
      setIsEditing(false);
      alert('Profil berhasil diperbarui');
    } catch (e) {
      console.error(e);
      alert('Gagal menyimpan profil');
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <div className="flex justify-between items-center mb-6">
          <h3 className="text-lg font-bold text-gray-900 flex items-center">
            <User className="w-5 h-5 text-blue-600 mr-2" />
            Informasi Profil
          </h3>
          {!isEditing && (
            <button onClick={() => setIsEditing(true)} className="text-sm font-medium text-blue-600 hover:text-blue-800">
              Edit Profil
            </button>
          )}
        </div>
        
        {isEditing ? (
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Nama Lengkap</label>
              <input 
                type="text" 
                value={editData.name} 
                onChange={e => setEditData({...editData, name: e.target.value})} 
                className="w-full p-2 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500" 
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Nomor Telepon / WhatsApp</label>
              <input 
                type="text" 
                value={editData.phone} 
                onChange={e => setEditData({...editData, phone: e.target.value})} 
                className="w-full p-2 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500" 
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">
                Pas Foto 3×4 (Untuk Absensi &amp; Kartu Pelajar)
              </label>
              <div className="flex items-start gap-4">
                <div className="w-20 aspect-[3/4] rounded-xl border border-slate-200 bg-slate-100 overflow-hidden flex items-center justify-center shrink-0">
                  {editData.photoUrl ? (
                    <img
                      src={editData.photoUrl}
                      alt="Pratinjau Pas Foto 3x4"
                      className="w-full h-full object-cover object-[50%_20%]"
                    />
                  ) : (
                    <User className="w-7 h-7 text-slate-400" />
                  )}
                </div>

                {photoLockedBySchool ? (
                  <div className="flex-1 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 space-y-1">
                    <div className="font-bold flex items-center gap-1.5">
                      <Lock className="w-3.5 h-3.5 text-amber-700" />
                      Pas Foto Resmi Dikelola Sekolah
                    </div>
                    <p className="text-amber-800/90 leading-relaxed">
                      Sekolah menerapkan standar pas foto resmi untuk Absensi &amp; Kartu Pelajar. Hubungi Tata Usaha jika ingin memperbarui foto Anda.
                    </p>
                  </div>
                ) : (
                  <div className="flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <input
                        ref={photoInputRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        className="hidden"
                        onChange={(e) => handlePhotoSelected(e.target.files?.[0])}
                      />
                      <button
                        type="button"
                        onClick={() => photoInputRef.current?.click()}
                        disabled={uploadingPhoto}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 text-xs font-semibold disabled:opacity-50"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        {uploadingPhoto ? 'Mengunggah...' : 'Pilih & Potong Pas Foto 3×4'}
                      </button>
                      <input
                        type="text"
                        value={editData.photoUrl}
                        onChange={(e) => setEditData({ ...editData, photoUrl: e.target.value })}
                        className="flex-1 min-w-[200px] p-2 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500 text-sm"
                        placeholder="Atau tempel URL foto..."
                      />
                    </div>
                    <p className="text-[11px] text-slate-500">
                      Foto yang diunggah akan otomatis disesuaikan ke bingkai pas foto portrait 3×4 (450×600px).
                    </p>
                  </div>
                )}
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Alamat</label>
              <textarea 
                value={editData.address} 
                onChange={e => setEditData({...editData, address: e.target.value})} 
                className="w-full p-2 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500" 
                rows={3}
              />
            </div>
            <div className="pt-4 flex justify-end gap-3">
              <button onClick={() => setIsEditing(false)} className="px-4 py-2 text-gray-600 bg-gray-100 hover:bg-gray-200 rounded-lg font-medium transition-colors">Batal</button>
              <button onClick={handleSave} className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-medium transition-colors">
                Simpan
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col sm:flex-row gap-6 items-start">
            <div className="w-24 aspect-[3/4] rounded-xl border border-slate-200 bg-slate-100 overflow-hidden flex items-center justify-center shrink-0 shadow-2xs">
              {profile?.photoUrl ? (
                <img
                  src={profile.photoUrl}
                  alt={profile.name}
                  className="w-full h-full object-cover object-[50%_20%]"
                />
              ) : (
                <User className="w-8 h-8 text-slate-400" />
              )}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 flex-1 w-full">
              <div>
                <div className="text-xs text-gray-500 mb-1">Nama Lengkap</div>
                <div className="font-medium text-gray-900">{profile?.name || '-'}</div>
              </div>
              <div>
                <div className="text-xs text-gray-500 mb-1">Email</div>
                <div className="font-medium text-gray-900">{profile?.email || '-'}</div>
              </div>
              <div>
                <div className="text-xs text-gray-500 mb-1">NISN / NIS</div>
                <div className="font-medium text-gray-900 font-mono">{profile?.nisn || profile?.nis || '-'}</div>
              </div>
              <div>
                <div className="text-xs text-gray-500 mb-1">Status</div>
                <div className="font-medium text-green-600">{profile?.status || 'Aktif'}</div>
              </div>
              <div>
                <div className="text-xs text-gray-500 mb-1">Nomor Telepon</div>
                <div className="font-medium text-gray-900">{profile?.phone || profile?.waNumber || '-'}</div>
              </div>
              <div>
                <div className="text-xs text-gray-500 mb-1">Alamat</div>
                <div className="font-medium text-gray-900">{profile?.address || '-'}</div>
              </div>
            </div>
          </div>
        )}
      </div>

      <PassportPhotoCropperModal
        file={pendingCropFile}
        title="Sesuaikan Pas Foto 3×4 Anda"
        subtitle="Posisikan wajah & bahu di tengah bingkai agar tampil rapi di Absensi Guru dan Kartu Pelajar."
        onCancel={() => setPendingCropFile(null)}
        onConfirm={(croppedFile) => {
          setPendingCropFile(null);
          handlePhotoUpload(croppedFile);
        }}
      />

      <StudentBiodataFormCard
        student={profile}
        mode="student"
        onSaved={refreshProfile}
      />

      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <h3 className="text-lg font-bold text-gray-900 flex items-center">
            <QrCode className="w-5 h-5 text-blue-600 mr-2" />
            Koneksi Orang Tua
          </h3>
          <button
            type="button"
            onClick={handleRegenerateCode}
            disabled={regeneratingCode || loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${regeneratingCode ? 'animate-spin' : ''}`} />
            Buat Kode Baru
          </button>
        </div>

        {linkError && (
          <div className="mb-4 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
            {linkError}
          </div>
        )}

        {loading ? <div className="text-center py-4 text-sm text-gray-500">Memuat...</div> : (
          <div className="flex flex-col md:flex-row gap-6 items-start">
            <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 flex flex-col items-center justify-center shrink-0 w-full md:w-56">
              <div className={`bg-white p-2.5 rounded-lg shadow-xs mb-3 border border-slate-100 ${remainingSeconds === 0 ? 'opacity-40' : ''}`}>
                {qrDeepLink ? (
                  <QRCodeSVG value={qrDeepLink} size={132} level="M" />
                ) : (
                  <div className="w-[132px] h-[132px] flex items-center justify-center text-xs text-slate-400 text-center px-2">
                    Kode kedaluwarsa
                  </div>
                )}
              </div>
              <div className="text-[11px] text-slate-500 mb-1 uppercase font-bold tracking-wider">Kode Sekali Pakai</div>
              <div className="flex items-center gap-1.5">
                <span className="font-mono text-lg font-bold text-blue-700 tracking-widest">
                  {parentCode || '--------'}
                </span>
                {parentCode && remainingSeconds > 0 && (
                  <button
                    type="button"
                    onClick={handleCopyCode}
                    title="Salin kode"
                    className="p-1 rounded hover:bg-slate-200 text-slate-600"
                  >
                    {copiedCode ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  </button>
                )}
              </div>
              <div className={`mt-2 inline-flex items-center gap-1 text-[11px] font-semibold px-2.5 py-0.5 rounded-full ${
                remainingSeconds > 0
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  : 'bg-amber-50 text-amber-700 border border-amber-200'
              }`}>
                <Clock className="w-3 h-3" />
                {remainingSeconds > 0 ? `Berlaku ${formatCountdown(remainingSeconds)}` : 'Kedaluwarsa'}
              </div>
              {qrDeepLink && (
                <button
                  type="button"
                  onClick={handleShareInviteViaWa}
                  className="mt-3 w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition-colors"
                >
                  <span>Kirim Link ke WA Ortu</span>
                </button>
              )}
            </div>

            <div className="flex-1 w-full">
              <h4 className="font-bold text-gray-900 mb-2">Orang Tua Terhubung ({parents.length})</h4>
              {parents.length === 0 ? (
                <p className="text-slate-600 text-sm bg-slate-50 border border-slate-200 rounded-xl p-4">
                  Belum ada orang tua terhubung. Klik <strong>Kirim Link ke WA Ortu</strong> atau minta orang tua memindai QR di samping (berlaku 24 jam).
                </p>
              ) : (
                <div className="space-y-2.5">
                  {parents.map((p) => (
                    <div key={p.id} className="flex items-center justify-between gap-3 p-3 border border-slate-200 rounded-xl bg-slate-50/70">
                      <div className="flex items-center min-w-0">
                        <div className="w-10 h-10 bg-blue-100 rounded-full flex items-center justify-center mr-3 shrink-0">
                          <User className="w-5 h-5 text-blue-600" />
                        </div>
                        <div className="min-w-0">
                          <div className="font-bold text-gray-900 truncate">{p.name || 'Orang Tua / Wali'}</div>
                          <div className="text-xs text-gray-500 truncate">
                            {[p.email, p.phone].filter(Boolean).join(' • ') || p.relationRole}
                          </div>
                          {p.linkedAt && (
                            <div className="text-[11px] text-slate-400">
                              Terhubung {new Date(p.linkedAt).toLocaleDateString('id-ID')}
                            </div>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRevokeParent(p)}
                        disabled={revokingId === p.id}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-red-600 bg-white border border-red-200 hover:bg-red-50 disabled:opacity-50 shrink-0"
                      >
                        <Unlink className="w-3.5 h-3.5" />
                        {revokingId === p.id ? 'Memutus...' : 'Putuskan'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <AccountSecurityCard onLinked={refreshProfile} />
    </div>
  );
}
