import UserManagementPanel from './UserManagementPanel';
import React, { useState, useEffect, useMemo } from 'react';
import { Users, Calendar, Settings, Database, Shield, Activity, FileText, Search, Edit, Trash2, Key, History, Save, RefreshCw, AlertTriangle, Archive, Eye, Download, CheckCircle, FolderArchive, FileBarChart, Upload, ArrowUpRight, Globe } from 'lucide-react';
import { collection, getDocs, getDoc, setDoc, query, orderBy, doc, updateDoc, deleteDoc } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { useAuth, UserProfile, UserRole } from '../../contexts/AuthContext';
import TeacherToolsPanel from './TeacherToolsPanel';
import ModuleCatalogPanel from './ModuleCatalogPanel';
import AcademicPeriodPanel from './AcademicPeriodPanel';
import StudentPromotionPanel from '../admin/StudentPromotionPanel';
import PlatformReleasePanel from './PlatformReleasePanel';
import { useVirtualMode } from '../../contexts/VirtualModeContext';
import WebsiteSettingsPanel from './WebsiteSettingsPanel';
import DatabaseExportImportPanel from './DatabaseExportImportPanel';
import TenantIntegrationsPanel from './TenantIntegrationsPanel';
import SchoolLetterheadConfigCard from '../../components/common/SchoolLetterheadConfigCard';
import SetupChecklistWidget from '../../components/onboarding/SetupChecklistWidget';
import { useTenant } from '../../foundation/tenant/TenantContext';
import { usePeriod } from '../../contexts/PeriodContext';
import {
  fetchTenantBackupStatus,
  fetchTenantArchives,
  createTenantArchive,
  fetchTenantArchiveDetail,
  fetchTenantAuditLogs,
  executeTenantCleanup,
  exportToCSV,
  exportToJSON,
  formatBytes,
  TenantBackupStatus,
  SchoolArchiveSummary,
  SchoolArchiveDetail,
} from '../../lib/exportUtils';
import { useRegisterTutorTab } from '../../contexts/TutorContext';
import { compareClassName, comparePersonName, sortClassNames } from '../../lib/sortUtils';

export default function SuperAdminDashboard() {
  const { profile, hasPermission } = useAuth();
  
  if (profile?.role !== 'super_admin') {
    return (
      <div className="flex justify-center items-center h-64 text-red-600 font-bold">
        Akses Ditolak: Halaman ini khusus untuk Admin Sekolah.
      </div>
    );
  }
  const { activeTenant } = useTenant();
  const { isVirtualMode, toggleVirtualMode, isVirtualLoading, loadingProgress, snapshotMeta } = useVirtualMode();
  const [activeTab, setActiveTab] = useState('users');
  useRegisterTutorTab(activeTab, setActiveTab);
  
  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <SetupChecklistWidget
        currentRole="super_admin"
        onNavigateTab={setActiveTab}
        supportedTabs={['users', 'settings', 'website', 'period', 'promotion', 'logs', 'database', 'tools']}
      />

      <div className="bg-white rounded-2xl shadow-[0_1px_2px_rgba(0,0,0,0.04)] border border-neutral-900/[0.08] overflow-hidden">
        <div className="p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-lg bg-neutral-100 border border-neutral-900/[0.08] text-neutral-700 flex items-center justify-center shrink-0">
                <Shield className="w-[18px] h-[18px]" strokeWidth={1.5} />
              </div>
              <h2 className="text-xl sm:text-2xl font-semibold tracking-[-0.015em] text-neutral-900">
                Dashboard Admin Sekolah
              </h2>
            </div>
            <p className="text-neutral-500 mt-1.5 text-sm">
              Pusat kendali sekolah, manajemen pengguna, dan konfigurasi portal
            </p>
          </div>
          
          {/* VIRTUAL MODE TOGGLE — calm when inactive, high-contrast violet safety highlight when active */}
          <div
            className={`flex items-center gap-3 px-4 py-2.5 rounded-xl border self-start sm:self-auto transition-colors duration-150 ${
              isVirtualMode
                ? 'bg-violet-50 border-violet-300/90'
                : 'bg-neutral-50 border-neutral-900/[0.08]'
            }`}
          >
            <div className="flex flex-col text-right">
              <span className={`text-sm font-semibold ${isVirtualMode ? 'text-violet-950' : 'text-neutral-900'}`}>
                Mode Virtual (Sandbox)
              </span>
              <span className={`text-xs ${isVirtualMode ? 'text-violet-800' : 'text-neutral-500'}`}>
                {isVirtualLoading ? (
                  loadingProgress || 'Menyiapkan kloning Live...'
                ) : isVirtualMode ? (
                  <>
                    Aktif · <span className="font-mono tabular-nums">{snapshotMeta?.collectionCount || 0}</span> koleksi (<span className="font-mono tabular-nums">{snapshotMeta?.docCount || 0}</span> dok) di browser
                  </>
                ) : (
                  'Nonaktif (Data Live MySQL)'
                )}
              </span>
              {isVirtualMode && !isVirtualLoading && (
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new CustomEvent('open-virtual-persona-picker'))}
                  className="mt-1 text-xs font-medium text-violet-800 hover:text-violet-950 underline underline-offset-2 text-right"
                >
                  Pilih akun uji spesifik (Guru / Siswa / Wali)
                </button>
              )}
            </div>
            <button
              onClick={() => {
                toggleVirtualMode(!isVirtualMode, activeTenant?.id);
              }}
              disabled={isVirtualLoading}
              title="Aktifkan untuk mengkloning seluruh data sekolah ke memori browser dan uji coba bebas risiko"
              aria-label="Aktifkan atau nonaktifkan Mode Virtual Sandbox"
              className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors duration-150 shrink-0 ${
                isVirtualMode ? 'bg-violet-700' : 'bg-neutral-300'
              } ${isVirtualLoading ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/40'}`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform duration-150 ${
                  isVirtualMode ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
        </div>

        <div className="px-4 sm:px-6 py-2.5 bg-neutral-50/80 border-t border-neutral-900/[0.06]">
          <nav className="flex items-center gap-1 overflow-x-auto lg:flex-wrap lg:overflow-visible" aria-label="Navigasi Admin Sekolah">
            {[
              { id: 'users', icon: <Users className="w-4 h-4 shrink-0" strokeWidth={1.5} />, label: 'Pengguna' },
              { id: 'settings', icon: <Settings className="w-4 h-4 shrink-0" strokeWidth={1.5} />, label: 'Pengaturan' },
              { id: 'website', icon: <Globe className="w-4 h-4 shrink-0" strokeWidth={1.5} />, label: 'Website Sekolah' },
              { id: 'period', icon: <Calendar className="w-4 h-4 shrink-0" strokeWidth={1.5} />, label: 'Periode Akademik' },
              { id: 'promotion', icon: <ArrowUpRight className="w-4 h-4 shrink-0" strokeWidth={1.5} />, label: 'Kenaikan Kelas' },
              { id: 'logs', icon: <History className="w-4 h-4 shrink-0" strokeWidth={1.5} />, label: 'Log Sistem' },
              { id: 'database', icon: <FolderArchive className="w-4 h-4 shrink-0" strokeWidth={1.5} />, label: 'Arsip & Database' },
              { id: 'tools', icon: <Key className="w-4 h-4 shrink-0" strokeWidth={1.5} />, label: 'Alat Guru' }
            ].map(tab => (
              <button
                key={tab.id}
                data-tour={`tour-tab-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs sm:text-[13px] font-medium transition-colors duration-150 whitespace-nowrap border ${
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
      </div>

      {activeTab === 'users' && <UserManagementPanel />}
      {activeTab === 'settings' && <SystemSettingsPanel />}
      {activeTab === 'website' && <WebsiteSettingsPanel />}
      {activeTab === 'period' && <AcademicPeriodPanel />}
      {activeTab === 'promotion' && <StudentPromotionPanel />}
      {activeTab === 'logs' && <AuditLogsPanel />}
      {activeTab === 'database' && <DatabaseAndArchivePanel />}
      {activeTab === 'tools' && <TeacherToolsPanel />}

    </div>
  );
}

function SystemSettingsPanel() {
  const { activeTenant } = useTenant();
  const tenantId = activeTenant?.id || '';
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState({
    academicYear: '2024/2025',
    semester: 'Ganjil',
    schoolName: 'SMA Negeri 1 Nusantara',
    schoolLogo: '/vite.svg',
    pinCurriculum: '2024',
    pinPrincipal: '123456',
    pinTU: '4321',
    pinSuperAdmin: '999999',
    isAcademicFrozen: false,
    lockStudentProfilePhoto: false
  });
  const [freezeConfirm, setFreezeConfirm] = useState('');
  const [showFreezeModal, setShowFreezeModal] = useState(false);

  useEffect(() => {
    const fetchSettings = async () => {
      try {
        const tenantSnap = tenantId
          ? await getDoc(doc(db, 'settings', `global_${tenantId}`)).catch(() => null)
          : null;
        const docSnap =
          tenantSnap && tenantSnap.exists()
            ? tenantSnap
            : await getDoc(doc(db, 'settings', 'global'));
        if (docSnap.exists()) {
          setSettings((prev) => ({ ...prev, ...docSnap.data() }));
        }
      } catch (error) {
        console.error('Error fetching settings:', error);
      } finally {
        setLoading(false);
      }
    };
    fetchSettings();
  }, [tenantId]);
  
  const handleSave = async () => {
    setSaving(true);
    try {
      const payload = { ...settings, ...(tenantId ? { tenantId } : {}), updatedAt: Date.now() };
      if (tenantId) {
        await setDoc(doc(db, 'settings', `global_${tenantId}`), payload, { merge: true });
      }
      await setDoc(doc(db, 'settings', 'global'), payload, { merge: true });
      alert('Pengaturan berhasil disimpan!');
    } catch (error) {
      console.error('Error saving settings:', error);
      alert('Gagal menyimpan pengaturan');
    } finally {
      setSaving(false);
    }
  };

  const handleChange = (field: string, value: string) => {
    setSettings(prev => ({ ...prev, [field]: value }));
  };

  const generatePin = (field: string, length: number) => {
    const min = Math.pow(10, length - 1);
    const max = Math.pow(10, length) - 1;
    const newPin = Math.floor(Math.random() * (max - min + 1) + min).toString();
    handleChange(field, newPin);
  };

  if (loading) return <div className="text-center py-10">Memuat pengaturan...</div>;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
        <div className="p-6 border-b border-gray-100 flex items-center space-x-2">
          <Key className="w-5 h-5 text-gray-500" />
          <h3 className="text-lg font-bold text-gray-900">Manajemen PIN Akses</h3>
        </div>
        <div className="p-6 space-y-4">
          <p className="text-sm text-gray-500 mb-4">PIN ini digunakan saat pendaftaran awal untuk memvalidasi pengguna dengan peran khusus.</p>
          
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">PIN Kurikulum</label>
              <div className="flex">
                <input type="text" value={settings.pinCurriculum} onChange={e => handleChange('pinCurriculum', e.target.value)} className="flex-1 border border-gray-300 rounded-l-lg px-3 py-2 font-mono" />
                <button onClick={() => generatePin('pinCurriculum', 4)} className="bg-gray-100 border border-gray-300 border-l-0 rounded-r-lg px-3 py-2 text-gray-600 hover:bg-gray-200">
                  <RefreshCw className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">PIN Kepala Sekolah</label>
              <div className="flex">
                <input type="text" value={settings.pinPrincipal} onChange={e => handleChange('pinPrincipal', e.target.value)} className="flex-1 border border-gray-300 rounded-l-lg px-3 py-2 font-mono" />
                <button onClick={() => generatePin('pinPrincipal', 6)} className="bg-gray-100 border border-gray-300 border-l-0 rounded-r-lg px-3 py-2 text-gray-600 hover:bg-gray-200">
                  <RefreshCw className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">PIN Tata Usaha</label>
              <div className="flex">
                <input type="text" value={settings.pinTU} onChange={e => handleChange('pinTU', e.target.value)} className="flex-1 border border-gray-300 rounded-l-lg px-3 py-2 font-mono" />
                <button onClick={() => generatePin('pinTU', 4)} className="bg-gray-100 border border-gray-300 border-l-0 rounded-r-lg px-3 py-2 text-gray-600 hover:bg-gray-200">
                  <RefreshCw className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">PIN Admin Sekolah</label>
              <div className="flex">
                <input type="text" value={settings.pinSuperAdmin} onChange={e => handleChange('pinSuperAdmin', e.target.value)} className="flex-1 border border-gray-300 rounded-l-lg px-3 py-2 font-mono text-red-600" />
                <button onClick={() => generatePin('pinSuperAdmin', 6)} className="bg-gray-100 border border-gray-300 border-l-0 rounded-r-lg px-3 py-2 text-gray-600 hover:bg-gray-200">
                  <RefreshCw className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
          
          <div className="pt-4 flex justify-end">
            <button onClick={handleSave} disabled={saving} className="flex items-center bg-blue-600 text-white px-4 py-2 rounded-lg hover:bg-blue-700 disabled:opacity-50">
              {saving ? 'Menyimpan...' : <><Save className="w-4 h-4 mr-2" /> Simpan PIN</>}
            </button>
          </div>
        </div>
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
        <div className="p-6 border-b border-gray-100 flex items-center space-x-2">
          <Settings className="w-5 h-5 text-gray-500" />
          <h3 className="text-lg font-bold text-gray-900">Konfigurasi Global</h3>
        </div>
        <div className="p-6 space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Tahun Ajaran Aktif</label>
            <input type="text" value={settings.academicYear} onChange={e => handleChange('academicYear', e.target.value)} placeholder="Contoh: 2024/2025" className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-blue-500 focus:border-blue-500" />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Semester Aktif</label>
            <select value={settings.semester} onChange={e => handleChange('semester', e.target.value)} className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-blue-500 focus:border-blue-500">
              <option value="Ganjil">Ganjil</option>
              <option value="Genap">Genap</option>
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Nama Sekolah</label>
            <input type="text" value={settings.schoolName} onChange={e => handleChange('schoolName', e.target.value)} className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-blue-500 focus:border-blue-500" />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">URL Logo Sekolah</label>
            <input type="text" value={settings.schoolLogo} onChange={e => handleChange('schoolLogo', e.target.value)} placeholder="Masukkan URL logo sekolah" className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-blue-500 focus:border-blue-500" />
            <p className="text-xs text-gray-500 mt-1">Gunakan URL gambar valid atau path ke file lokal.</p>
          </div>

          <div className="pt-2">
            <div className="flex items-start justify-between gap-4 p-4 rounded-xl border border-slate-200 bg-slate-50/80">
              <div className="space-y-1">
                <div className="text-sm font-bold text-slate-900">
                  Standar Pas Foto Resmi Sekolah (Kunci Foto Profil Siswa)
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Jika diaktifkan, pas foto 3×4 siswa hanya dapat diunggah atau diubah oleh <strong>Tata Usaha</strong> (menu Kartu Pelajar) agar foto di Absensi Guru dan Kartu Pelajar seragam. Siswa tetap bisa mengedit nomor HP dan alamat.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean((settings as any).lockStudentProfilePhoto)}
                onClick={() =>
                  setSettings((prev) => ({
                    ...prev,
                    lockStudentProfilePhoto: !(prev as any).lockStudentProfilePhoto,
                  }))
                }
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                  (settings as any).lockStudentProfilePhoto ? 'bg-blue-600' : 'bg-gray-300'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    (settings as any).lockStudentProfilePhoto ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>
          
          <div className="pt-4 flex justify-end">
            <button onClick={handleSave} disabled={saving} className="flex items-center bg-blue-600 text-white px-4 py-2 rounded-lg hover:bg-blue-700 disabled:opacity-50">
              {saving ? 'Menyimpan...' : <><Save className="w-4 h-4 mr-2" /> Simpan Konfigurasi</>}
            </button>
          </div>
        </div>
      </div>

      {/* OFFICIAL SCHOOL LETTERHEAD CONFIG (UNIFIED FOR ALL DOCUMENTS & PDF) */}
      <SchoolLetterheadConfigCard />

      {/* BYOK AI & WHATSAPP INTEGRATIONS PANEL */}
      <TenantIntegrationsPanel />
    </div>
  );
}

function AuditLogsPanel() {
  const { activeTenant } = useTenant();
  const [logs, setLogs] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadLogs = async () => {
    if (!activeTenant?.id) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const data = await fetchTenantAuditLogs(activeTenant.id);
      setLogs(data);
    } catch (err: any) {
      setError(err.message || 'Gagal memuat log aktivitas.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadLogs();
  }, [activeTenant?.id]);

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
      <div className="p-6 border-b border-gray-100 flex justify-between items-center">
        <div className="flex items-center space-x-2">
          <History className="w-5 h-5 text-gray-500" />
          <div>
            <h3 className="text-lg font-bold text-gray-900">Log Aktivitas Sistem</h3>
            <p className="text-xs text-gray-500">Jejak audit sekolah termasuk backup, restore, pembuatan arsip, dan pembersihan data.</p>
          </div>
        </div>
        <button
          onClick={loadLogs}
          disabled={loading}
          className="inline-flex items-center gap-1.5 text-sm text-blue-600 font-medium hover:text-blue-800 disabled:opacity-50"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          Muat Ulang
        </button>
      </div>
      {error && (
        <div className="m-4 p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700">
          {error}
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="bg-gray-50 border-b border-gray-100">
            <tr>
              <th className="px-6 py-3 font-semibold text-gray-500 uppercase tracking-wider">Aktivitas</th>
              <th className="px-6 py-3 font-semibold text-gray-500 uppercase tracking-wider">Pelaku</th>
              <th className="px-6 py-3 font-semibold text-gray-500 uppercase tracking-wider">Waktu</th>
              <th className="px-6 py-3 font-semibold text-gray-500 uppercase tracking-wider">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {loading ? (
              <tr>
                <td colSpan={4} className="px-6 py-8 text-center text-gray-500">
                  Memuat log aktivitas sekolah...
                </td>
              </tr>
            ) : logs.length > 0 ? logs.map((log: any) => (
              <tr key={log.id} className="hover:bg-gray-50">
                <td className="px-6 py-4">
                  <div className="font-medium text-gray-900 font-mono text-xs">{log.action}</div>
                  {log.detail && <div className="text-xs text-gray-600 mt-0.5">{log.detail}</div>}
                </td>
                <td className="px-6 py-4 text-gray-600 text-xs">{log.user || log.actorEmail || '-'}</td>
                <td className="px-6 py-4 text-gray-500 text-xs whitespace-nowrap">
                  {log.time ? new Date(log.time).toLocaleString('id-ID') : log.timestamp ? new Date(log.timestamp).toLocaleString('id-ID') : '-'}
                </td>
                <td className="px-6 py-4">
                  <span className={`inline-flex px-2 py-0.5 rounded text-xs font-medium ${
                    log.status === 'Success' ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'
                  }`}>
                    {log.status || 'Success'}
                  </span>
                </td>
              </tr>
            )) : (
              <tr>
                <td colSpan={4} className="px-6 py-8 text-center text-gray-500">
                  Belum ada log aktivitas tercatat untuk sekolah ini.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DatabaseAndArchivePanel() {
  const { activeTenant } = useTenant();
  const { activeYear, activeSemester } = usePeriod();
  const tenantId = activeTenant?.id || '';

  const [viewState, setViewState] = useState<'overview' | 'recap'>('overview');
  const [archives, setArchives] = useState<SchoolArchiveSummary[]>([]);
  const [selectedArchive, setSelectedArchive] = useState<SchoolArchiveDetail | null>(null);
  const [backupStatus, setBackupStatus] = useState<TenantBackupStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [statusError, setStatusError] = useState('');

  // Archive Creation Modal / Inline Form
  const [showCreateArchive, setShowCreateArchive] = useState(false);
  const [archiveYearInput, setArchiveYearInput] = useState('');
  const [archiveSemesterInput, setArchiveSemesterInput] = useState('Ganjil');
  const [creatingArchive, setCreatingArchive] = useState(false);
  const [archiveFeedback, setArchiveFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Archive Recap Filters
  const [recapSearch, setRecapSearch] = useState('');
  const [recapClassFilter, setRecapClassFilter] = useState('all');
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Danger Zone Cleanup (Real, double-confirmed)
  const [showCleanupBox, setShowCleanupBox] = useState(false);
  const [cleanupConfirmText, setCleanupConfirmText] = useState('');
  const [cleaningUp, setCleaningUp] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadAllRealData = async () => {
    if (!tenantId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setStatusError('');
    try {
      const [statusData, archivesData] = await Promise.all([
        fetchTenantBackupStatus(tenantId),
        fetchTenantArchives(tenantId),
      ]);
      setBackupStatus(statusData);
      setArchives(archivesData);
    } catch (err: any) {
      setStatusError(err.message || 'Gagal memuat status database dan arsip.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAllRealData();
  }, [tenantId]);

  useEffect(() => {
    if (activeYear?.name && !archiveYearInput) {
      setArchiveYearInput(activeYear.name);
    }
    if (activeSemester?.name) {
      setArchiveSemesterInput(activeSemester.name);
    }
  }, [activeYear?.name, activeSemester?.name]);

  const handleCreateArchive = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tenantId) return;
    setCreatingArchive(true);
    setArchiveFeedback(null);
    try {
      const created = await createTenantArchive({
        tenantId,
        academicYear: archiveYearInput.trim() || undefined,
        semester: archiveSemesterInput.trim() || undefined,
      });
      setArchiveFeedback({
        type: 'success',
        text: `Arsip "${created.label}" berhasil dibuat (${created.studentCount} siswa, ${created.classCount} kelas, ${formatBytes(created.sizeBytes)}).`,
      });
      setShowCreateArchive(false);
      await loadAllRealData();
    } catch (err: any) {
      setArchiveFeedback({ type: 'error', text: err.message || 'Gagal membuat arsip semester.' });
    } finally {
      setCreatingArchive(false);
    }
  };

  const handleOpenRecap = async (arc: SchoolArchiveSummary) => {
    if (!tenantId) return;
    setLoadingDetail(true);
    setRecapSearch('');
    setRecapClassFilter('all');
    try {
      const detail = await fetchTenantArchiveDetail(tenantId, arc.id);
      setSelectedArchive(detail);
      setViewState('recap');
    } catch (err: any) {
      setArchiveFeedback({ type: 'error', text: err.message || 'Gagal membuka detail arsip.' });
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleExecuteCleanup = async () => {
    if (!tenantId) return;
    setCleaningUp(true);
    setCleanupResult(null);
    try {
      const res = await executeTenantCleanup({
        tenantId,
        action: 'prune_old_attendance',
        confirmation: cleanupConfirmText,
      });
      setCleanupResult({ type: 'success', text: res.message });
      setCleanupConfirmText('');
      setShowCleanupBox(false);
      await loadAllRealData();
    } catch (err: any) {
      setCleanupResult({ type: 'error', text: err.message || 'Gagal membersihkan log absensi.' });
    } finally {
      setCleaningUp(false);
    }
  };

  const filteredRecapStudents = useMemo(() => {
    if (!selectedArchive?.students) return [];
    const q = recapSearch.trim().toLowerCase();
    return selectedArchive.students
      .filter((s) => {
        const matchClass = recapClassFilter === 'all' || s.className === recapClassFilter;
        const matchQuery =
          !q ||
          s.name.toLowerCase().includes(q) ||
          String(s.nisn || '').toLowerCase().includes(q) ||
          String(s.email || '').toLowerCase().includes(q);
        return matchClass && matchQuery;
      })
      .sort((a, b) => {
        const clsCmp = compareClassName(a.className, b.className, 'asc');
        return clsCmp !== 0 ? clsCmp : comparePersonName(a.name, b.name, 'asc');
      });
  }, [selectedArchive, recapSearch, recapClassFilter]);

  if (viewState === 'recap' && selectedArchive) {
    const classOptions = sortClassNames(
      Array.from(
        new Set([
          ...(selectedArchive.classes || []),
          ...selectedArchive.students.map((s) => s.className).filter(Boolean),
        ])
      )
    );

    return (
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center space-x-2 text-gray-500 text-sm mb-2">
              <button onClick={() => setViewState('overview')} className="hover:text-blue-600 transition-colors">
                Arsip &amp; Database
              </button>
              <span>/</span>
              <span className="text-gray-900 font-medium">Rekap Kompilasi</span>
            </div>
            <h2 className="text-2xl font-bold text-gray-900 flex items-center">
              <FolderArchive className="w-6 h-6 mr-3 text-blue-600" />
              Rekap Kompilasi TA {selectedArchive.academicYear} - {selectedArchive.semester}
            </h2>
            <p className="text-gray-500 text-sm mt-1">
              Snapshot historis permanen (Read-Only) dibuat pada {new Date(selectedArchive.createdAt).toLocaleString('id-ID')} oleh {selectedArchive.createdBy}.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <button
              onClick={() =>
                exportToJSON(
                  selectedArchive,
                  `arsip_${tenantId}_${selectedArchive.academicYear.replace('/', '-')}_${selectedArchive.semester}.json`
                )
              }
              className="flex items-center space-x-2 bg-white border border-gray-300 text-gray-700 px-4 py-2 rounded-lg font-medium hover:bg-gray-50 shadow-sm transition-colors text-sm"
            >
              <Download className="w-4 h-4" />
              <span>Unduh JSON Arsip</span>
            </button>
            <button
              onClick={() =>
                exportToCSV(
                  filteredRecapStudents.map((s, idx) => ({
                    No: idx + 1,
                    Nama: s.name,
                    NISN: s.nisn,
                    Kelas: s.className,
                    Email: s.email,
                    Status: s.status,
                    Kehadiran: s.attendance,
                  })),
                  `rekap_siswa_${selectedArchive.academicYear.replace('/', '-')}_${selectedArchive.semester}.csv`
                )
              }
              disabled={filteredRecapStudents.length === 0}
              className="flex items-center space-x-2 bg-blue-600 text-white px-4 py-2 rounded-lg font-medium hover:bg-blue-700 disabled:opacity-50 shadow-sm transition-colors text-sm"
            >
              <FileBarChart className="w-4 h-4" />
              <span>Export CSV ({filteredRecapStudents.length})</span>
            </button>
          </div>
        </div>

        <div className="bg-white border border-gray-200 rounded-xl overflow-hidden shadow-sm">
          <div className="p-4 bg-gray-50 border-b border-gray-200 flex flex-wrap justify-between items-center gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative">
                <Search className="w-4 h-4 absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400" />
                <input
                  type="text"
                  value={recapSearch}
                  onChange={(e) => setRecapSearch(e.target.value)}
                  placeholder="Cari nama / NISN siswa..."
                  className="pl-9 pr-4 py-2 border border-gray-300 rounded-lg text-sm w-64 focus:border-blue-500 outline-none bg-white"
                />
              </div>
              <select
                value={recapClassFilter}
                onChange={(e) => setRecapClassFilter(e.target.value)}
                className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:border-blue-500 outline-none"
              >
                <option value="all">Semua Kelas ({selectedArchive.students.length} Siswa)</option>
                {classOptions.map((cls) => (
                  <option key={cls} value={cls}>
                    Kelas {cls}
                  </option>
                ))}
              </select>
            </div>
            <div className="text-xs text-gray-500">
              Total Guru Tercatat: <strong>{selectedArchive.teacherCount}</strong> • Ukuran Arsip:{' '}
              <strong>{formatBytes(selectedArchive.sizeBytes)}</strong>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-white border-b border-gray-200">
                <tr>
                  <th className="px-6 py-3 font-semibold text-gray-600">No</th>
                  <th className="px-6 py-3 font-semibold text-gray-600">Nama Siswa</th>
                  <th className="px-6 py-3 font-semibold text-gray-600">NISN</th>
                  <th className="px-6 py-3 font-semibold text-gray-600">Kelas</th>
                  <th className="px-6 py-3 font-semibold text-gray-600">Kehadiran</th>
                  <th className="px-6 py-3 font-semibold text-gray-600">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {filteredRecapStudents.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-6 py-10 text-center text-gray-500">
                      Tidak ada data siswa pada arsip periode ini.
                    </td>
                  </tr>
                ) : (
                  filteredRecapStudents.map((student, idx) => (
                    <tr key={student.id} className="hover:bg-gray-50 transition-colors">
                      <td className="px-6 py-4 text-gray-500 font-medium">{idx + 1}</td>
                      <td className="px-6 py-4">
                        <div className="font-bold text-gray-900">{student.name}</div>
                        <div className="text-xs text-gray-400">{student.email}</div>
                      </td>
                      <td className="px-6 py-4 text-gray-500 font-mono text-xs">{student.nisn}</td>
                      <td className="px-6 py-4">
                        <span className="bg-blue-50 text-blue-700 px-2.5 py-1 rounded-md text-xs font-semibold">
                          {student.className}
                        </span>
                      </td>
                      <td className="px-6 py-4 font-medium text-gray-700">{student.attendance}</td>
                      <td className="px-6 py-4">
                        <span className="bg-emerald-50 text-emerald-700 px-2.5 py-0.5 rounded-full text-xs font-semibold">
                          {student.status}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-8">
      {/* SECTION 1: ARSIP AKADEMIK & KOMPILASI (100% REAL DATA) */}
      <div>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
          <div>
            <h3 className="text-xl font-bold text-gray-900 flex items-center">
              <FolderArchive className="w-6 h-6 text-blue-600 mr-2" />
              Arsip &amp; Rekap Kompilasi
            </h3>
            <p className="text-sm text-gray-500 mt-1">
              Pembekuan data historis akhir semester milik <strong>{activeTenant?.name || 'sekolah aktif'}</strong> langsung dari database MySQL.
            </p>
          </div>
          <button
            onClick={() => {
              setArchiveFeedback(null);
              setShowCreateArchive((v) => !v);
            }}
            className="bg-blue-600 text-white px-5 py-2.5 rounded-lg font-bold hover:bg-blue-700 transition-colors shadow-sm flex items-center justify-center whitespace-nowrap"
          >
            <Archive className="w-5 h-5 mr-2" />
            Buat Arsip Periode Ini
          </button>
        </div>

        {archiveFeedback && (
          <div
            className={`mb-4 p-3.5 rounded-xl border text-sm font-medium flex items-center gap-2 ${
              archiveFeedback.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
          >
            {archiveFeedback.type === 'success' ? (
              <CheckCircle className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            )}
            <span>{archiveFeedback.text}</span>
          </div>
        )}

        {showCreateArchive && (
          <form
            onSubmit={handleCreateArchive}
            className="mb-4 bg-blue-50/70 border border-blue-200 rounded-xl p-5 space-y-4"
          >
            <div>
              <h4 className="font-bold text-blue-950 text-sm">Konfirmasi Pembuatan Snapshot Arsip Semester</h4>
              <p className="text-xs text-blue-800 mt-0.5">
                Sistem akan membekukan daftar siswa aktif, rombel kelas, guru, dan ringkasan kehadiran saat ini ke dalam arsip Read-Only. Data operasional aktif tidak akan terhapus.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">Tahun Ajaran</label>
                <input
                  type="text"
                  required
                  value={archiveYearInput}
                  onChange={(e) => setArchiveYearInput(e.target.value)}
                  placeholder="Contoh: 2026/2027"
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:ring-2 focus:ring-blue-500 outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">Semester</label>
                <select
                  value={archiveSemesterInput}
                  onChange={(e) => setArchiveSemesterInput(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:ring-2 focus:ring-blue-500 outline-none"
                >
                  <option value="Ganjil">Ganjil</option>
                  <option value="Genap">Genap</option>
                </select>
              </div>
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={creatingArchive}
                  className="flex-1 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-bold px-4 py-2 rounded-lg text-sm transition-colors"
                >
                  {creatingArchive ? 'Membuat Arsip...' : 'Simpan Arsip'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowCreateArchive(false)}
                  className="bg-white border border-gray-300 text-gray-700 px-3 py-2 rounded-lg text-sm hover:bg-gray-50"
                >
                  Batal
                </button>
              </div>
            </div>
          </form>
        )}

        <div className="bg-white border border-gray-200 rounded-xl shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-gray-50 border-b border-gray-200">
                <tr>
                  <th className="px-6 py-3 font-semibold text-gray-600">Tahun &amp; Semester</th>
                  <th className="px-6 py-3 font-semibold text-gray-600">Tanggal Arsip</th>
                  <th className="px-6 py-3 font-semibold text-gray-600">Jumlah Siswa</th>
                  <th className="px-6 py-3 font-semibold text-gray-600">Ukuran Data</th>
                  <th className="px-6 py-3 font-semibold text-gray-600 text-right">Tindakan</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {loading ? (
                  <tr>
                    <td colSpan={5} className="px-6 py-8 text-center text-gray-500">
                      Memuat data arsip sekolah...
                    </td>
                  </tr>
                ) : archives.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-6 py-10 text-center text-gray-500">
                      <FolderArchive className="w-9 h-9 text-gray-300 mx-auto mb-2" />
                      <p className="font-semibold text-gray-700">Belum ada arsip semester yang dibuat</p>
                      <p className="text-xs text-gray-500 mt-1">
                        Klik tombol <strong>Buat Arsip Periode Ini</strong> di atas untuk menyimpan rekap permanen dari database nyata Anda.
                      </p>
                    </td>
                  </tr>
                ) : (
                  archives.map((arc) => (
                    <tr key={arc.id} className="hover:bg-gray-50 transition-colors">
                      <td className="px-6 py-4">
                        <div className="font-bold text-gray-900">TA {arc.academicYear}</div>
                        <div className="text-xs text-gray-500 uppercase tracking-wider font-semibold mt-0.5">
                          Semester {arc.semester} • {arc.classCount} Kelas
                        </div>
                      </td>
                      <td className="px-6 py-4 text-gray-600 text-xs">
                        <div>{new Date(arc.createdAt).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })}</div>
                        <div className="text-gray-400 mt-0.5">oleh {arc.createdBy}</div>
                      </td>
                      <td className="px-6 py-4 text-gray-700 font-medium">{arc.studentCount} Siswa</td>
                      <td className="px-6 py-4 text-gray-500 text-xs font-mono">{formatBytes(arc.sizeBytes)}</td>
                      <td className="px-6 py-4 text-right">
                        <button
                          onClick={() => handleOpenRecap(arc)}
                          disabled={loadingDetail}
                          className="inline-flex items-center justify-center bg-white border border-gray-300 text-gray-700 hover:bg-blue-50 hover:text-blue-700 hover:border-blue-200 px-3 py-1.5 rounded-lg font-medium text-sm transition-colors disabled:opacity-50"
                        >
                          <FileBarChart className="w-4 h-4 mr-1.5" /> Lihat Rekap
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* SECTION 2: BACKUP & RESTORE STUDIO */}
      <div>
        <DatabaseExportImportPanel backupStatus={backupStatus} onDataChanged={loadAllRealData} />
      </div>

      {/* SECTION 3: REAL MYSQL DATABASE METRICS */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-xl font-bold text-gray-900 flex items-center">
            <Database className="w-6 h-6 text-gray-700 mr-2" />
            Status Database Aktif (Real-Time MySQL)
          </h3>
          <button
            onClick={loadAllRealData}
            disabled={loading}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-600 hover:text-blue-800 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Segarkan Metrik
          </button>
        </div>

        {statusError && (
          <div className="mb-4 p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700">
            {statusError}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100">
            <div className="flex items-center space-x-3 mb-4">
              <div className="bg-blue-100 p-2 rounded-lg text-blue-600">
                <Database className="w-6 h-6" />
              </div>
              <div>
                <h4 className="font-bold text-gray-900">Volume Data Sekolah</h4>
                <p className="text-xs text-gray-500">Data aktual di MySQL</p>
              </div>
            </div>
            <div className="text-2xl font-bold text-gray-900">
              {backupStatus ? formatBytes(backupStatus.estimatedSizeBytes) : loading ? '...' : '0 B'}
            </div>
            <div className="mt-2 text-xs text-gray-500 space-y-1">
              <div>
                <strong>{backupStatus?.totalDocuments ?? 0}</strong> dokumen aktif pada{' '}
                <strong>{backupStatus?.activeCollectionsCount ?? 0}</strong>/{backupStatus?.totalAllowedCollections ?? 0} koleksi
              </div>
              {backupStatus && backupStatus.ppdbFilesCount > 0 && (
                <div>
                  Lampiran PPDB di disk: <strong>{backupStatus.ppdbFilesCount} berkas</strong> ({formatBytes(backupStatus.ppdbFilesBytes)})
                </div>
              )}
            </div>
          </div>

          <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100">
            <div className="flex items-center space-x-3 mb-4">
              <div className="bg-green-100 p-2 rounded-lg text-green-600">
                <Activity className="w-6 h-6" />
              </div>
              <div>
                <h4 className="font-bold text-gray-900">Mesin Database</h4>
                <p className="text-xs text-gray-500">{backupStatus?.engine || 'MySQL (InnoDB JSON Store)'}</p>
              </div>
            </div>
            <div className="flex items-center space-x-2">
              <div className={`w-3 h-3 rounded-full ${backupStatus?.online ? 'bg-green-500 animate-pulse' : 'bg-amber-400'}`}></div>
              <span className="font-semibold text-gray-800 text-sm">
                {loading ? 'Memeriksa koneksi...' : backupStatus?.online ? 'Online & Terisolasi per Tenant' : 'Status Belum Termuat'}
              </span>
            </div>
            <p className="text-xs text-gray-500 mt-3">
              Tenant ID: <code className="font-mono text-gray-700 bg-gray-100 px-1.5 py-0.5 rounded">{tenantId || '-'}</code>
            </p>
          </div>

          <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100 flex flex-col justify-between">
            <div className="flex items-center space-x-3 mb-4">
              <div className="bg-indigo-100 p-2 rounded-lg text-indigo-600">
                <Save className="w-6 h-6" />
              </div>
              <div>
                <h4 className="font-bold text-gray-900">Riwayat Backup Terakhir</h4>
                <p className="text-xs text-gray-500">Tercatat otomatis di Log Sistem</p>
              </div>
            </div>
            <div className="text-sm font-bold text-gray-900">
              {backupStatus?.lastBackupAt
                ? new Date(backupStatus.lastBackupAt).toLocaleString('id-ID')
                : 'Belum pernah dibackup'}
            </div>
            <div className="text-xs text-gray-500 mt-1">
              {backupStatus?.lastBackupBy
                ? `Diekspor oleh ${backupStatus.lastBackupBy}`
                : 'Disarankan rutin mengunduh Backup JSON v3.0 setiap minggu.'}
            </div>
          </div>
        </div>
      </div>

      {/* SECTION 4: SAFE MAINTENANCE / DANGER ZONE */}
      <div className="bg-red-50 border border-red-200 rounded-xl p-6 space-y-4">
        <div>
          <h3 className="text-lg font-bold text-red-800 flex items-center mb-1">
            <AlertTriangle className="w-5 h-5 mr-2" /> Pemeliharaan &amp; Zona Berbahaya
          </h3>
          <p className="text-sm text-red-700">
            Tindakan di bawah ini bersifat permanen dan hanya berdampak pada sekolah <strong>{activeTenant?.name}</strong>. Selalu unduh Backup JSON v3.0 terlebih dahulu sebelum menjalankan pembersihan.
          </p>
        </div>

        {cleanupResult && (
          <div
            className={`p-3 rounded-lg border text-xs font-medium ${
              cleanupResult.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-white border-red-300 text-red-800'
            }`}
          >
            {cleanupResult.text}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-4">
          <button
            onClick={() => {
              setCleanupResult(null);
              setShowCleanupBox((v) => !v);
            }}
            className="bg-white border border-red-300 text-red-700 px-4 py-2 rounded-lg text-sm font-semibold hover:bg-red-100/60 transition-colors"
          >
            Bersihkan Log Absensi Mentah (&gt; 1 Tahun)
          </button>
          <span className="text-xs text-red-700/90">
            * Fitur Hard Reset penuh dinonaktifkan di level Admin Sekolah demi keamanan data korporasi.
          </span>
        </div>

        {showCleanupBox && (
          <div className="bg-white border border-red-200 rounded-xl p-4 space-y-3 max-w-xl">
            <p className="text-xs text-gray-700">
              Untuk menghapus log absensi mentah berusia lebih dari 365 hari milik sekolah ini, ketik persis{' '}
              <code className="font-mono font-bold text-red-700 bg-red-50 px-1.5 py-0.5 rounded">HAPUS LOG ABSENSI</code>{' '}
              di bawah ini:
            </p>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={cleanupConfirmText}
                onChange={(e) => setCleanupConfirmText(e.target.value)}
                placeholder="Ketik: HAPUS LOG ABSENSI"
                className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono outline-none focus:ring-2 focus:ring-red-500"
              />
              <button
                onClick={handleExecuteCleanup}
                disabled={cleaningUp || cleanupConfirmText.trim() !== 'HAPUS LOG ABSENSI'}
                className="bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold px-4 py-2 rounded-lg text-sm transition-colors whitespace-nowrap"
              >
                {cleaningUp ? 'Menghapus...' : 'Konfirmasi Hapus'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
