import React, { useState, useEffect, useMemo } from 'react';
import { Users, BookOpen, LayoutDashboard, Megaphone, DollarSign, CheckCircle2, Trash2, ShieldCheck, AlertTriangle, ClipboardCheck, CalendarDays, FileDown, Bell, Inbox } from 'lucide-react';
import { collection, query, where, getDocs, orderBy, addDoc, deleteDoc, doc } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { useAuth } from '../../contexts/AuthContext';
import { useTenant } from '../../foundation/tenant/TenantContext';
import { getCurriculumConfig, getMasterCurriculumConfig, getAcademicCalendar } from '../../domains/academic/services';
import {
  computeTeacherComplianceRows,
  EVALUATION_GRADE_META,
  type TeacherComplianceRow,
} from '../../domains/academic/teacherComplianceUtils';
import { aggregateSchoolDailyAttendance } from '../../domains/academic/dailyAttendanceUtils';
import { exportToCSV } from '../../lib/exportUtils';

import AdmissionAdminPanel from './admission/AdmissionAdminPanel';
import AdmissionStaffDashboard from './admission/AdmissionStaffDashboard';
import WebsiteAdminPanel from './website/WebsiteAdminPanel';
import SupervisorDashboardTab from './supervision/SupervisorDashboardTab';
import LegalDocumentsConsole, { type SuratTugasPrefillPayload } from '../../components/legal/LegalDocumentsConsole';
import IncomingLettersConsole from '../../components/legal/IncomingLettersConsole';
import { buildSuratTugasPrefillFromIncoming } from '../../domains/legal/incomingLetterUtils';
import SetupChecklistWidget from '../../components/onboarding/SetupChecklistWidget';
import PrincipalExecutiveHealthCard from '../../components/academic/PrincipalExecutiveHealthCard';
import PrincipalTeacherPerformancePanel from '../../components/academic/PrincipalTeacherPerformancePanel';
import {
  isExplicitPrincipalOrPlatform,
  normalizeRoleList,
} from '../../foundation/security/executiveRbac';
import { useRegisterTutorTab } from '../../contexts/TutorContext';

interface AnnouncementItem {
  id: string;
  text: string;
  date: string;
  createdAt?: number;
  authorName?: string;
}

function formatFlexibleDate(value: any): string {
  if (!value) return '-';
  if (typeof value?.toDate === 'function') {
    return value.toDate().toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
  }
  if (typeof value === 'number' || typeof value === 'string') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
    }
  }
  return '-';
}

export default function AdminDashboard() {
  const { activeTenant, entitlement } = useTenant();
  const { profile, realProfile, activeRole, isPublicDemo, switchRole, hasPermission } = useAuth();
  const effectivePrincipalAuthorized = useMemo(() => {
    if (isPublicDemo) return true;
    const effectiveRoles = normalizeRoleList(
      (realProfile || profile)?.role,
      (realProfile || profile)?.additionalRoles
    );
    return isExplicitPrincipalOrPlatform(effectiveRoles);
  }, [isPublicDemo, realProfile, profile]);
  const hasModule = (code: string) =>
    !entitlement?.activeModules || entitlement.activeModules.includes(code);
  const [activeTab, setActiveTab] = useState<'overview' | 'performance' | 'incoming' | 'admission' | 'website' | 'supervision' | 'legal'>('overview');
  useRegisterTutorTab(activeTab, (tab) => setActiveTab(tab as any));
  const [pendingIncomingCount, setPendingIncomingCount] = useState(0);
  const [legalPrefill, setLegalPrefill] = useState<SuratTugasPrefillPayload | null>(null);
  const [announcements, setAnnouncements] = useState<AnnouncementItem[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [newAnnouncement, setNewAnnouncement] = useState('');
  const [savingAnnouncement, setSavingAnnouncement] = useState(false);
  const [sendingSopNotif, setSendingSopNotif] = useState(false);
  const [sopNotifFeedback, setSopNotifFeedback] = useState('');

  // Real Stats
  const [totalStudents, setTotalStudents] = useState(0);
  const [totalTeachers, setTotalTeachers] = useState(0);
  const [totalClasses, setTotalClasses] = useState(0);
  const [financialTotal, setFinancialTotal] = useState(0);

  const [rawStudents, setRawStudents] = useState<any[]>([]);
  const [rawTeachers, setRawTeachers] = useState<any[]>([]);
  const [rawAttendanceLogs, setRawAttendanceLogs] = useState<any[]>([]);
  const [rawTeacherDocs, setRawTeacherDocs] = useState<any[]>([]);
  const [rawTeacherAbsences, setRawTeacherAbsences] = useState<any[]>([]);
  const [rawPiketLogs, setRawPiketLogs] = useState<any[]>([]);
  const [rawSchedules, setRawSchedules] = useState<any[]>([]);
  const [rawCalendarEvents, setRawCalendarEvents] = useState<any[]>([]);
  const [selectedAttendanceMonth, setSelectedAttendanceMonth] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  });
  const [payments, setPayments] = useState<any[]>([]);

  const teacherActivities: TeacherComplianceRow[] = useMemo(
    () =>
      computeTeacherComplianceRows({
        teachers: rawTeachers,
        attendanceLogs: rawAttendanceLogs,
        teacherDocs: rawTeacherDocs,
        teacherAbsences: rawTeacherAbsences,
        piketLogs: rawPiketLogs,
        schedules: rawSchedules,
        calendarEvents: rawCalendarEvents,
        evaluationMonth: selectedAttendanceMonth,
        tenantId: activeTenant?.id,
      }),
    [
      rawTeachers,
      rawAttendanceLogs,
      rawTeacherDocs,
      rawTeacherAbsences,
      rawPiketLogs,
      rawSchedules,
      rawCalendarEvents,
      selectedAttendanceMonth,
      activeTenant?.id,
    ]
  );

  useEffect(() => {
    if (activeRole === 'admission_staff' || !effectivePrincipalAuthorized) return;
    let isMounted = true;

    const fetchOverviewData = async () => {
      try {
        const [
          snapStudent,
          snapTeacher,
          snapClassesCol,
          masterConfigRes,
          fallbackConfigRes,
          snapPayments,
          snapAnnouncements,
          snapAttendanceLogs,
          snapTeacherDocs,
          snapTeacherAbsences,
          snapPiketLogs,
          snapSchedules,
          calRes,
        ] = await Promise.all([
          getDocs(query(collection(db, 'users'), where('role', '==', 'student'))).catch(() => null),
          getDocs(query(collection(db, 'users'), where('role', '==', 'teacher'))).catch(() => null),
          getDocs(collection(db, 'classes')).catch(() => null),
          getMasterCurriculumConfig().catch(() => null),
          getCurriculumConfig('master').catch(() => null),
          getDocs(query(collection(db, 'payments'), orderBy('createdAt', 'desc'))).catch(() => null),
          getDocs(collection(db, 'school_announcements')).catch(() => null),
          getDocs(collection(db, 'attendance_logs')).catch(() => null),
          getDocs(collection(db, 'teacher_documents')).catch(() => null),
          getDocs(collection(db, 'teacher_absences')).catch(() => null),
          getDocs(collection(db, 'piket_logs')).catch(() => null),
          getDocs(collection(db, 'schedules')).catch(() => null),
          getAcademicCalendar(activeTenant?.id).catch(() => null),
        ]);

        if (!isMounted) return;

        // 1. Students & Teachers (real counts)
        setTotalStudents(snapStudent ? snapStudent.size : 0);
        setTotalTeachers(snapTeacher ? snapTeacher.size : 0);

        // 2. Classes (real count from active curriculum config or classes collection — no hardcoded fallback)
        const configClasses =
          (masterConfigRes?.isSuccess && masterConfigRes.getValue()?.classes) ||
          (fallbackConfigRes?.isSuccess && fallbackConfigRes.getValue()?.classes) ||
          [];
        const realClassCount =
          Array.isArray(configClasses) && configClasses.length > 0
            ? configClasses.length
            : snapClassesCol
              ? snapClassesCol.size
              : 0;
        setTotalClasses(realClassCount);

        // 3. Payments (real approved transactions)
        const paymentData: any[] = snapPayments
          ? snapPayments.docs.map((d) => ({ id: d.id, ...d.data() }))
          : [];
        setPayments(paymentData);
        const approvedTotal = paymentData
          .filter((p) => p.status === 'approved')
          .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
        setFinancialTotal(approvedTotal);

        // 4. Announcements (real data from school_announcements — zero dummy defaults)
        const annList: AnnouncementItem[] = snapAnnouncements
          ? snapAnnouncements.docs
              .map((d) => {
                const data: any = d.data();
                return {
                  id: d.id,
                  text: String(data.text || ''),
                  date: data.date || formatFlexibleDate(data.createdAt),
                  createdAt: Number(data.createdAt) || 0,
                  authorName: data.authorName || '',
                  tenantId: data.tenantId,
                };
              })
              .filter((a: any) => a.text && (!activeTenant?.id || !a.tenantId || a.tenantId === activeTenant.id))
              .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          : [];
        setAnnouncements(annList);

        // 5. Teacher KBM, RPP Compliance & Piket Handover Report (real operational data only)
        const studentsRaw = snapStudent
          ? snapStudent.docs.map((d) => ({ id: d.id, ...(d.data() as any) }))
          : [];
        const teachersRaw = snapTeacher
          ? snapTeacher.docs.map((d) => ({ id: d.id, ...(d.data() as any) }))
          : [];
        const attendanceRaw = snapAttendanceLogs
          ? snapAttendanceLogs.docs.map((d) => ({ id: d.id, ...(d.data() as any) }))
          : [];
        const docsRaw = snapTeacherDocs
          ? snapTeacherDocs.docs.map((d) => ({ id: d.id, ...(d.data() as any) }))
          : [];
        const absencesRaw = snapTeacherAbsences
          ? snapTeacherAbsences.docs.map((d) => ({ id: d.id, ...(d.data() as any) }))
          : [];
        const piketRaw = snapPiketLogs
          ? snapPiketLogs.docs.map((d) => ({ id: d.id, ...(d.data() as any) }))
          : [];

        const schedulesRaw = snapSchedules
          ? snapSchedules.docs.map((d) => ({ id: d.id, ...(d.data() as any) }))
          : [];
        const calEventsRaw =
          calRes && calRes.isSuccess && Array.isArray(calRes.getValue()?.academic_calendar)
            ? calRes.getValue()!.academic_calendar
            : [];

        setRawStudents(studentsRaw);
        setRawTeachers(teachersRaw);
        setRawAttendanceLogs(attendanceRaw);
        setRawTeacherDocs(docsRaw);
        setRawTeacherAbsences(absencesRaw);
        setRawPiketLogs(piketRaw);
        setRawSchedules(schedulesRaw);
        setRawCalendarEvents(calEventsRaw);
      } catch (error) {
        console.error('Error loading admin overview data:', error);
      }
    };

    fetchOverviewData();

    return () => {
      isMounted = false;
    };
  }, [activeTenant?.id, activeRole]);

  const handleAddAnnouncement = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newAnnouncement.trim();
    if (!trimmed) return;
    setSavingAnnouncement(true);
    try {
      const now = Date.now();
      const dateStr = new Date(now).toLocaleDateString('id-ID', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      });
      const payload: Record<string, any> = {
        text: trimmed,
        date: dateStr,
        createdAt: now,
        authorId: profile?.uid || '',
        authorName: profile?.name || 'Kepala Sekolah',
      };
      if (activeTenant?.id) payload.tenantId = activeTenant.id;

      const docRef = await addDoc(collection(db, 'school_announcements'), payload);
      setAnnouncements((prev) => [{ id: docRef.id, text: trimmed, date: dateStr, createdAt: now, authorName: payload.authorName }, ...prev]);
      setNewAnnouncement('');
      setShowForm(false);
    } catch (error) {
      console.error('Error saving announcement:', error);
      alert('Gagal menyimpan pengumuman ke database.');
    } finally {
      setSavingAnnouncement(false);
    }
  };

  const handleDeleteAnnouncement = async (id: string) => {
    try {
      await deleteDoc(doc(db, 'school_announcements', id));
      setAnnouncements((prev) => prev.filter((a) => a.id !== id));
    } catch (error) {
      console.error('Error deleting announcement:', error);
    }
  };

  const handleSendSopAbsensiReminder = async (targetTeacherIds: string[], label: string) => {
    if (targetTeacherIds.length === 0) return;
    setSendingSopNotif(true);
    setSopNotifFeedback('');
    try {
      const res = await fetch('/api/notifications/sop-reminder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          tenantId: activeTenant?.id || 'default',
          teacherIds: targetTeacherIds,
          customMessage: `Pengingat Kepala Sekolah: Terdapat sesi KBM yang belum tercatat absensi & jurnalnya. Mohon segera lengkapi sesuai SOP sekolah.`,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Gagal mengirim pengingat SOP Absensi.');
      }
      setSopNotifFeedback(
        `Pengingat SOP Absensi terkirim ke ${json.savedCount || targetTeacherIds.length} guru (${label}).`,
      );
      setTimeout(() => setSopNotifFeedback(''), 5000);
    } catch (err: any) {
      alert(err?.message || 'Gagal mengirim pengingat SOP Absensi.');
    } finally {
      setSendingSopNotif(false);
    }
  };

  const approvedPayments = payments.filter((p) => p.status === 'approved').slice(0, 10);

  const todayIso = useMemo(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }, []);

  const schoolAttendance = useMemo(
    () =>
      aggregateSchoolDailyAttendance({
        students: rawStudents,
        attendanceLogs: rawAttendanceLogs,
        monthYm: selectedAttendanceMonth,
        todayIso,
        tenantId: activeTenant?.id,
      }),
    [rawStudents, rawAttendanceLogs, selectedAttendanceMonth, todayIso, activeTenant?.id]
  );

  const handleExportSchoolAttendanceCsv = () => {
    if (schoolAttendance.byClass.length === 0) return;
    exportToCSV(
      schoolAttendance.byClass.map((c) => ({
        month: selectedAttendanceMonth,
        className: c.className,
        studentCount: c.studentCount,
        recordedStudentDays: c.recordedStudentDays,
        hadirDays: c.hadirDays,
        bolosParsialDays: c.bolosParsialDays,
        sakitIzinDays: c.sakitIzinDays,
        alpaDays: c.alpaDays,
        attendanceRate: c.attendanceRate !== null ? `${c.attendanceRate}%` : '-',
      })),
      `rekap-kehadiran-harian-sekolah-${selectedAttendanceMonth}.csv`,
      [
        { key: 'month', label: 'Bulan' },
        { key: 'className', label: 'Kelas' },
        { key: 'studentCount', label: 'Jumlah Siswa' },
        { key: 'recordedStudentDays', label: 'Hari-Siswa Tercatat' },
        { key: 'hadirDays', label: 'Hadir (H)' },
        { key: 'bolosParsialDays', label: 'Bolos Parsial (P)' },
        { key: 'sakitIzinDays', label: 'Sakit/Izin (S/I)' },
        { key: 'alpaDays', label: 'Alpa Full (A)' },
        { key: 'attendanceRate', label: 'Persentase Kehadiran' },
      ]
    );
  };

  if (activeRole === 'admission_staff') {
    return <AdmissionStaffDashboard />;
  }

  if (!effectivePrincipalAuthorized) {
    return (
      <div className="max-w-xl mx-auto my-12 bg-white rounded-2xl shadow-sm border border-red-200 p-8 text-center space-y-4">
        <div className="w-12 h-12 rounded-full bg-red-50 text-red-600 flex items-center justify-center mx-auto">
          <ShieldCheck className="w-6 h-6" />
        </div>
        <h2 className="text-xl font-bold text-gray-900">Portal Kepala Sekolah Terbatas</h2>
        <p className="text-sm text-gray-600 leading-relaxed">
          Sesuai kebijakan <strong>Pemisahan Wewenang (Enterprise RBAC)</strong>, data eksekutif, rapor kinerja guru,
          refleksi anonim siswa, dan supervisi akademik hanya dapat diakses oleh akun yang secara resmi memegang peran{' '}
          <strong>Kepala Sekolah</strong>.
        </p>
        {(realProfile?.role === 'super_admin' || profile?.role === 'super_admin') && (
          <button
            type="button"
            onClick={() => switchRole('super_admin')}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold transition-colors"
          >
            Kembali ke Dashboard Admin Sekolah
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6 flex flex-col">
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
        <div className="bg-gradient-to-r from-blue-700 to-indigo-800 p-6 md:p-8 text-white">
          <h2 className="text-2xl md:text-3xl font-bold mb-2">Dashboard Kepala Sekolah</h2>
          <p className="text-blue-100">Ringkasan aktivitas dan pengawasan seluruh elemen sekolah.</p>
        </div>
        <div className="flex border-b border-gray-100 bg-white overflow-x-auto">
          <button 
            data-tour="tour-tab-overview"
            onClick={() => setActiveTab('overview')}
            className={`px-6 py-4 text-sm font-semibold border-b-2 transition-colors whitespace-nowrap ${activeTab === 'overview' ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'}`}
          >
            Overview
          </button>
          <button
            data-tour="tour-tab-performance"
            onClick={() => setActiveTab('performance')}
            className={`px-6 py-4 text-sm font-semibold border-b-2 transition-colors whitespace-nowrap flex items-center gap-1.5 ${activeTab === 'performance' ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'}`}
          >
            <span>Rapor Kinerja Guru</span>
          </button>
          {hasModule('supervision') && (
          <button 
            data-tour="tour-tab-supervision"
            onClick={() => setActiveTab('supervision')}
            className={`px-6 py-4 text-sm font-semibold border-b-2 transition-colors whitespace-nowrap ${activeTab === 'supervision' ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'}`}
          >
            Supervisi
          </button>
          )}
          <button
            data-tour="tour-tab-incoming"
            onClick={() => setActiveTab('incoming')}
            className={`px-6 py-4 text-sm font-semibold border-b-2 transition-colors whitespace-nowrap flex items-center gap-2 ${activeTab === 'incoming' ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'}`}
          >
            <Inbox className="w-4 h-4" />
            <span>Surat Masuk &amp; Disposisi</span>
            {pendingIncomingCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[11px] font-bold">
                {pendingIncomingCount}
              </span>
            )}
          </button>
          <button
            data-tour="tour-tab-legal"
            onClick={() => setActiveTab('legal')}
            className={`px-6 py-4 text-sm font-semibold border-b-2 transition-colors whitespace-nowrap flex items-center gap-2 ${activeTab === 'legal' ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'}`}
          >
            <ShieldCheck className="w-4 h-4" />
            <span>SK &amp; E-Sign Digital</span>
          </button>
          {hasPermission('admission:read') && hasModule('admission') && (
          <button 
            data-tour="tour-tab-admission"
            onClick={() => setActiveTab('admission')}
            className={`px-6 py-4 text-sm font-semibold border-b-2 transition-colors whitespace-nowrap ${activeTab === 'admission' ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'}`}
          >
            Dashboard PPDB
          </button>
          )}
          {hasModule('website') && (
          <button 
            data-tour="tour-tab-website"
            onClick={() => setActiveTab('website')}
            className={`px-6 py-4 text-sm font-semibold border-b-2 transition-colors whitespace-nowrap ${activeTab === 'website' ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'}`}
          >
            Website / CMS
          </button>
          )}
        </div>
      </div>

      <SetupChecklistWidget
        currentRole="admin"
        onNavigateTab={(tab) => setActiveTab(tab as any)}
        supportedTabs={['overview', 'performance', 'incoming', 'supervision', 'legal', 'admission', 'website']}
      />

      {activeTab === 'performance' ? (
        <PrincipalTeacherPerformancePanel
          tenantId={activeTenant?.id}
          monthYm={selectedAttendanceMonth}
          onMonthChange={setSelectedAttendanceMonth}
        />
      ) : activeTab === 'incoming' ? (
        <IncomingLettersConsole
          mode="principal"
          onPendingCountChange={setPendingIncomingCount}
          onCreateSuratTugas={(letter) => {
            setLegalPrefill(buildSuratTugasPrefillFromIncoming(letter));
            setActiveTab('legal');
          }}
        />
      ) : activeTab === 'website' ? (
        <WebsiteAdminPanel />
      ) : activeTab === 'admission' ? (
        <AdmissionAdminPanel />
      ) : activeTab === 'supervision' ? (
        <SupervisorDashboardTab roleMode="principal" />
      ) : activeTab === 'legal' ? (
        <LegalDocumentsConsole
          mode="principal"
          initialSuratTugasPrefill={legalPrefill}
          onPrefillConsumed={() => setLegalPrefill(null)}
        />
      ) : (
      <>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
        <StatCard title="Total Siswa" value={totalStudents.toString()} icon={<Users className="w-6 h-6 text-blue-500" />} />
        <StatCard title="Total Guru" value={totalTeachers.toString()} icon={<BookOpen className="w-6 h-6 text-green-500" />} />
        <StatCard title="Total Kelas" value={totalClasses.toString()} icon={<LayoutDashboard className="w-6 h-6 text-orange-500" />} />
        <StatCard title="Total Pemasukan" value={`Rp ${financialTotal.toLocaleString('id-ID')}`} icon={<DollarSign className="w-6 h-6 text-emerald-500" />} />
      </div>

      <PrincipalExecutiveHealthCard
        tenantId={activeTenant?.id}
        monthYm={selectedAttendanceMonth}
        onMonthChange={setSelectedAttendanceMonth}
        onNavigateTab={(tab) => setActiveTab(tab as any)}
      />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Rekap Keuangan */}
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 flex flex-col max-h-[400px]">
          <h3 className="text-lg font-bold text-gray-900 mb-4 flex items-center space-x-2">
            <DollarSign className="w-5 h-5 text-emerald-600" />
            <span>Riwayat Transaksi Terakhir</span>
          </h3>
          <div className="flex-1 overflow-y-auto pr-2">
            <div className="space-y-3">
              {approvedPayments.length > 0 ? (
                approvedPayments.map((payment) => (
                  <div key={payment.id} className="flex justify-between items-center p-3 border border-gray-100 rounded-xl bg-gray-50">
                    <div>
                      <p className="font-semibold text-gray-900 text-sm">{payment.type || payment.title || 'Pembayaran'}</p>
                      <p className="text-xs text-gray-500 mt-0.5">
                        {payment.studentName || '-'} - {formatFlexibleDate(payment.createdAt)}
                      </p>
                    </div>
                    <div className="text-right">
                      <span className="font-bold text-emerald-600 text-sm">
                        +Rp {(Number(payment.amount) || 0).toLocaleString('id-ID')}
                      </span>
                    </div>
                  </div>
                ))
              ) : (
                <div className="text-center py-8 text-gray-500 text-sm">
                  Belum ada transaksi yang disetujui.
                </div>
              )}
            </div>
          </div>
        </div>
        
        {/* Pengumuman Sekolah */}
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 flex flex-col max-h-[400px]">
          <div className="flex justify-between items-center mb-4">
            <h3 className="text-lg font-bold text-gray-900 flex items-center space-x-2">
              <Megaphone className="w-5 h-5 text-blue-600" />
              <span>Pengumuman Sekolah</span>
            </h3>
            <button 
              type="button"
              onClick={() => setShowForm(!showForm)}
              className="text-sm font-medium text-blue-600 hover:text-blue-800 bg-blue-50 px-3 py-1 rounded-md"
            >
              {showForm ? 'Batal' : '+ Tambah'}
            </button>
          </div>

          {showForm && (
            <form onSubmit={handleAddAnnouncement} className="mb-4">
              <textarea
                value={newAnnouncement}
                onChange={(e) => setNewAnnouncement(e.target.value)}
                placeholder="Tulis pengumuman..."
                className="w-full border border-gray-300 rounded-lg px-3 py-2 outline-none focus:border-blue-500 mb-2 h-20 resize-none text-sm"
                required
              />
              <button 
                type="submit"
                disabled={savingAnnouncement}
                className="w-full bg-blue-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-blue-700 transition-colors disabled:opacity-50"
              >
                {savingAnnouncement ? 'Menyimpan...' : 'Kirim Pengumuman'}
              </button>
            </form>
          )}

          <div className="flex-1 overflow-y-auto space-y-3 pr-2">
            {announcements.length > 0 ? announcements.map(ann => (
              <div key={ann.id} className="p-4 border border-blue-100 rounded-xl bg-blue-50/50 flex items-start justify-between gap-3">
                <div>
                  <p className="text-sm text-gray-800 font-medium">{ann.text}</p>
                  <span className="text-xs text-gray-500 mt-1.5 block">{ann.date}</span>
                </div>
                <button
                  type="button"
                  onClick={() => handleDeleteAnnouncement(ann.id)}
                  className="text-gray-400 hover:text-red-500 p-1 rounded"
                  title="Hapus pengumuman"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            )) : (
              <div className="text-center py-8 text-gray-500 text-sm">
                Belum ada pengumuman sekolah.
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Akumulasi Kehadiran Harian Siswa Sekolah (per Kelas & Bulanan) */}
      {schoolAttendance.byClass.length > 0 && (
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
            <h3 className="text-lg font-bold text-gray-900 flex items-center space-x-2">
              <CalendarDays className="w-5 h-5 text-emerald-600" />
              <span>Rekap Kehadiran Harian Siswa</span>
            </h3>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {schoolAttendance.monthRate !== null && (
                <span className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold">
                  Bulan Ini: {schoolAttendance.monthRate}%
                </span>
              )}
              {schoolAttendance.todayRate !== null && (
                <span className="px-2.5 py-1 rounded-full bg-blue-50 text-blue-700 border border-blue-200 font-semibold">
                  Hari Ini: {schoolAttendance.todayRate}% ({schoolAttendance.todayHadir}/{schoolAttendance.todayRecorded})
                </span>
              )}
              {schoolAttendance.monthBolosParsialDays > 0 && (
                <span className="px-2.5 py-1 rounded-full bg-orange-50 text-orange-700 border border-orange-200 font-semibold">
                  Bolos Parsial: {schoolAttendance.monthBolosParsialDays}
                </span>
              )}
              {schoolAttendance.monthAlpaDays > 0 && (
                <span className="px-2.5 py-1 rounded-full bg-rose-50 text-rose-700 border border-rose-200 font-semibold">
                  Alpa Full: {schoolAttendance.monthAlpaDays}
                </span>
              )}
              <input
                type="month"
                value={selectedAttendanceMonth}
                onChange={(e) => setSelectedAttendanceMonth(e.target.value)}
                className="border border-gray-300 rounded-lg px-2.5 py-1 text-xs font-medium text-gray-700 bg-white outline-none focus:border-indigo-500"
                aria-label="Pilih bulan kehadiran sekolah"
              />
              <button
                type="button"
                onClick={handleExportSchoolAttendanceCsv}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold transition-colors"
              >
                <FileDown className="w-3.5 h-3.5" />
                Export CSV
              </button>
            </div>
          </div>

          {sopNotifFeedback && (
            <div className="mb-4 px-3.5 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-800">
              {sopNotifFeedback}
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-gray-50 border-b border-gray-200">
                <tr>
                  <th className="px-4 py-3 font-semibold text-gray-600">Kelas</th>
                  <th className="px-4 py-3 font-semibold text-gray-600 text-center">Siswa</th>
                  <th className="px-4 py-3 font-semibold text-gray-600 text-center">Hari-Siswa</th>
                  <th className="px-4 py-3 font-semibold text-emerald-700 text-center">Hadir (H)</th>
                  <th className="px-4 py-3 font-semibold text-orange-700 text-center">Bolos Parsial (P)</th>
                  <th className="px-4 py-3 font-semibold text-blue-700 text-center">Sakit / Izin</th>
                  <th className="px-4 py-3 font-semibold text-rose-700 text-center">Alpa Full (A)</th>
                  <th className="px-4 py-3 font-semibold text-gray-600 text-center">% Kehadiran</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {schoolAttendance.byClass.map((cls) => (
                  <tr key={cls.className} className="hover:bg-gray-50 transition-colors">
                    <td className="px-4 py-3 font-semibold text-gray-900">{cls.className}</td>
                    <td className="px-4 py-3 text-center text-gray-700">{cls.studentCount}</td>
                    <td className="px-4 py-3 text-center text-gray-700">{cls.recordedStudentDays}</td>
                    <td className="px-4 py-3 text-center font-semibold text-emerald-700">{cls.hadirDays}</td>
                    <td className="px-4 py-3 text-center font-semibold text-orange-600">
                      {cls.bolosParsialDays > 0 ? cls.bolosParsialDays : <span className="text-gray-300">0</span>}
                    </td>
                    <td className="px-4 py-3 text-center text-blue-700">{cls.sakitIzinDays}</td>
                    <td className="px-4 py-3 text-center font-semibold text-rose-600">
                      {cls.alpaDays > 0 ? cls.alpaDays : <span className="text-gray-300">0</span>}
                    </td>
                    <td className="px-4 py-3 text-center">
                      {cls.attendanceRate !== null ? (
                        <div className="inline-flex flex-col items-center gap-1 min-w-[72px]">
                          <span
                            className={`font-bold text-xs ${
                              cls.attendanceRate >= 90
                                ? 'text-emerald-700'
                                : cls.attendanceRate >= 75
                                  ? 'text-amber-700'
                                  : 'text-rose-600'
                            }`}
                          >
                            {cls.attendanceRate}%
                          </span>
                          <div className="w-16 h-1.5 rounded-full bg-gray-100 overflow-hidden">
                            <div
                              className={`h-full rounded-full ${
                                cls.attendanceRate >= 90
                                  ? 'bg-emerald-500'
                                  : cls.attendanceRate >= 75
                                    ? 'bg-amber-500'
                                    : 'bg-rose-500'
                              }`}
                              style={{ width: `${cls.attendanceRate}%` }}
                            />
                          </div>
                        </div>
                      ) : (
                        <span className="text-xs text-gray-400">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Rapor Kepatuhan KBM, RPP & Titip Tugas Piket Guru */}
      {teacherActivities.length > 0 && (
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
            <h3 className="text-lg font-bold text-gray-900 flex items-center space-x-2">
              <CheckCircle2 className="w-5 h-5 text-indigo-600" />
              <span>Rapor Kepatuhan KBM, SOP Absen, RPP &amp; Piket Guru</span>
            </h3>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {teacherActivities.some((t) => t.missedSopSessions > 0) && (
                <>
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-rose-50 text-rose-700 border border-rose-200 font-semibold">
                    <AlertTriangle className="w-3.5 h-3.5" />
                    {teacherActivities.reduce((s, t) => s + t.missedSopSessions, 0)} sesi lalai SOP absen
                  </span>
                  <button
                    type="button"
                    disabled={sendingSopNotif}
                    onClick={() => {
                      const missedIds = teacherActivities
                        .filter((t) => t.missedSopSessions > 0)
                        .map((t) => t.uid)
                        .filter(Boolean);
                      void handleSendSopAbsensiReminder(missedIds, 'semua guru lalai SOP');
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 font-semibold transition-colors shadow-2xs"
                  >
                    <Bell className="w-3.5 h-3.5" />
                    {sendingSopNotif ? 'Mengirim...' : 'Ingatkan SOP (Notif APK)'}
                  </button>
                </>
              )}
              {teacherActivities.some((t) => t.sessionsWithoutRpp > 0) && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-semibold">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  {teacherActivities.reduce((s, t) => s + t.sessionsWithoutRpp, 0)} sesi tanpa RPP
                </span>
              )}
              {hasModule('SUPERVISION') && hasPermission('academic.view') && (
                <button
                  type="button"
                  onClick={() => setActiveTab('supervision')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-50 text-indigo-700 hover:bg-indigo-100 font-semibold transition-colors"
                >
                  <ClipboardCheck className="w-3.5 h-3.5" />
                  Buka Supervisi
                </button>
              )}
            </div>
          </div>

          {sopNotifFeedback && (
            <div className="mb-4 px-3.5 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-800">
              {sopNotifFeedback}
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-gray-50 border-b border-gray-200">
                <tr>
                  <th className="px-4 py-3 font-semibold text-gray-600">Nama Guru</th>
                  <th className="px-4 py-3 font-semibold text-gray-600 text-center">Sesi KBM</th>
                  <th className="px-4 py-3 font-semibold text-gray-600 text-center">SOP Absen</th>
                  <th className="px-4 py-3 font-semibold text-gray-600 text-center">Kepatuhan RPP</th>
                  <th className="px-4 py-3 font-semibold text-gray-600 text-center">RPP / LKPD</th>
                  <th className="px-4 py-3 font-semibold text-gray-600 text-center">Izin / Piket</th>
                  <th className="px-4 py-3 font-semibold text-gray-600 text-center">Predikat</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {teacherActivities.map((t) => {
                  const gradeMeta = EVALUATION_GRADE_META[t.evaluationGrade];
                  const piketTotal = Math.max(t.absenceHandoverCount, t.piketCoverCount);
                  return (
                    <tr key={t.id} className="hover:bg-gray-50 transition-colors">
                      <td className="px-4 py-3 font-medium text-gray-900">
                        <div className="flex items-center space-x-3">
                          <div className="w-8 h-8 rounded-full bg-indigo-100 flex items-center justify-center text-indigo-700 font-bold text-xs shrink-0">
                            {t.name.charAt(0).toUpperCase()}
                          </div>
                          <span>{t.name}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <div className="font-semibold text-gray-900">{t.attendanceCount} sesi</div>
                        {t.attendanceCount > 0 && (
                          <div className="text-[11px] text-gray-500">
                            <span className="text-emerald-700 font-medium">{t.sessionsWithRpp} RPP</span>
                            {' · '}
                            <span className={t.sessionsWithoutRpp > 0 ? 'text-rose-600 font-semibold' : 'text-gray-400'}>
                              {t.sessionsWithoutRpp} tanpa RPP
                            </span>
                          </div>
                        )}
                      </td>
                      <td
                        className="px-4 py-3 text-center"
                        title={
                          t.missedSopDetails.length > 0
                            ? `Belum absen:\n${t.missedSopDetails
                                .slice(0, 8)
                                .map((m) => `• ${m.dateLabelId} — ${m.className} (${m.subject}, Pertemuan ke-${m.pertemuanKe})`)
                                .join('\n')}`
                            : 'Disiplin menjalankan SOP absen'
                        }
                      >
                        {t.sopAttendanceRate !== null ? (
                          <div className="inline-flex flex-col items-center gap-0.5 min-w-[82px]">
                            <span
                              className={`font-bold text-xs ${
                                t.sopAttendanceRate >= 90
                                  ? 'text-emerald-700'
                                  : t.sopAttendanceRate >= 75
                                    ? 'text-blue-700'
                                    : 'text-rose-600'
                              }`}
                            >
                              {t.sopAttendanceRate}%
                            </span>
                            <div className="w-16 h-1.5 rounded-full bg-gray-100 overflow-hidden">
                              <div
                                className={`h-full rounded-full ${
                                  t.sopAttendanceRate >= 90
                                    ? 'bg-emerald-500'
                                    : t.sopAttendanceRate >= 75
                                      ? 'bg-blue-500'
                                      : 'bg-rose-500'
                                }`}
                                style={{ width: `${t.sopAttendanceRate}%` }}
                              />
                            </div>
                            <span
                              className={`text-[10px] font-semibold ${
                                t.missedSopSessions > 0 ? 'text-rose-600' : 'text-emerald-700'
                              }`}
                            >
                              {t.missedSopSessions > 0
                                ? `${t.missedSopSessions} tidak absen`
                                : `${t.scheduledSopSessions} sesi tertib`}
                            </span>
                          </div>
                        ) : (
                          <span className="text-xs text-gray-400">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center">
                        {t.rppComplianceRate !== null ? (
                          <div className="inline-flex flex-col items-center gap-1 min-w-[76px]">
                            <span
                              className={`font-bold text-xs ${
                                t.rppComplianceRate >= 85
                                  ? 'text-emerald-700'
                                  : t.rppComplianceRate >= 60
                                    ? 'text-blue-700'
                                    : 'text-rose-600'
                              }`}
                            >
                              {t.rppComplianceRate}%
                            </span>
                            <div className="w-16 h-1.5 rounded-full bg-gray-100 overflow-hidden">
                              <div
                                className={`h-full rounded-full ${
                                  t.rppComplianceRate >= 85
                                    ? 'bg-emerald-500'
                                    : t.rppComplianceRate >= 60
                                      ? 'bg-blue-500'
                                      : 'bg-rose-500'
                                }`}
                                style={{ width: `${t.rppComplianceRate}%` }}
                              />
                            </div>
                          </div>
                        ) : (
                          <span className="text-xs text-gray-400">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center text-xs text-gray-700 font-medium">
                        {t.rppCount} RPP · {t.lkpdCount} LKPD
                      </td>
                      <td className="px-4 py-3 text-center text-xs">
                        {piketTotal > 0 ? (
                          <span className="font-semibold text-amber-700">
                            {piketTotal}x{t.absenceHandoverCount > 0 ? ` (${t.absenceHandledCount}/${t.absenceHandoverCount} ditangani)` : ''}
                          </span>
                        ) : (
                          <span className="text-gray-400">0</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border ${gradeMeta.badgeClass}`}>
                          {gradeMeta.label}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
        </>
      )}
    </div>
  );
}

function StatCard({ title, value, icon }: { title: string, value: string, icon: React.ReactNode }) {
  return (
    <div className="bg-white p-6 rounded-2xl shadow-sm border border-gray-100 flex items-center space-x-4 hover:shadow-md transition-shadow">
      <div className="p-3 bg-gray-50 rounded-xl">
        {icon}
      </div>
      <div>
        <p className="text-sm font-medium text-gray-500">{title}</p>
        <h4 className="text-2xl font-bold text-gray-900">{value}</h4>
      </div>
    </div>
  );
}
