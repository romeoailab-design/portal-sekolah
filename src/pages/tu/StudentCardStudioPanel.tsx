import React, { useEffect, useMemo, useRef, useState } from 'react';
import { compareClassName, comparePersonName, sortClassNames } from '../../lib/sortUtils';
import { TableSortControl, type TableSortOption } from '../../components/shared/TableSortControl';
import {
  CreditCard,
  Upload,
  Download,
  Printer,
  Save,
  Sliders,
  Search,
  CheckCircle2,
  AlertCircle,
  Image as ImageIcon,
  RotateCcw,
  FileDown,
  Edit2,
  X,
} from 'lucide-react';
import { collection, doc, getDoc, getDocs, query, setDoc, updateDoc, where } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { useAuth } from '../../contexts/AuthContext';
import { useTenant } from '../../foundation/tenant/TenantContext';
import StudentCardPreview from '../../components/student/StudentCardPreview';
import PassportPhotoCropperModal from '../../components/shared/PassportPhotoCropperModal';
import {
  StudentCardData,
  StudentCardTemplateConfig,
  createDefaultStudentCardConfig,
  renderTemplateGuideCanvas,
  exportCardsSheetPdf,
  exportCardsSingleCr80Pdf,
  downloadStudentCardPng,
} from '../../lib/studentCardRenderer';

export default function StudentCardStudioPanel() {
  const { profile } = useAuth();
  const { activeTenant } = useTenant();
  const tenantId = activeTenant?.id || 'default';

  const [subTab, setSubTab] = useState<'print' | 'template'>('template');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploadingField, setUploadingField] = useState<'front' | 'back' | 'logo' | 'studentPhoto' | null>(null);
  const [pendingStudentCropFile, setPendingStudentCropFile] = useState<File | null>(null);

  const [config, setConfig] = useState<StudentCardTemplateConfig>(() =>
    createDefaultStudentCardConfig({ tenantId, schoolName: activeTenant?.name })
  );
  const [students, setStudents] = useState<StudentCardData[]>([]);
  const [previewStudentId, setPreviewStudentId] = useState<string>('');

  // Print center state
  const [classFilter, setClassFilter] = useState<string>('ALL');
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [paperSize, setPaperSize] = useState<'a4' | 'f4'>('a4');
  const [includeBack, setIncludeBack] = useState<boolean>(true);
  const [showCropMarks, setShowCropMarks] = useState<boolean>(true);
  const [exportProgress, setExportProgress] = useState<{ current: number; total: number } | null>(null);

  // Quick edit student card fields (photo + address + nis/nisn)
  const [editingStudent, setEditingStudent] = useState<StudentCardData | null>(null);
  const [editForm, setEditForm] = useState({ nis: '', nisn: '', address: '', photoUrl: '' });
  const [savingStudent, setSavingStudent] = useState(false);

  const frontInputRef = useRef<HTMLInputElement>(null);
  const backInputRef = useRef<HTMLInputElement>(null);
  const studentPhotoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const loadAll = async () => {
      setLoading(true);
      try {
        const [tplSnap, spSnap, stuSnap] = await Promise.all([
          getDoc(doc(db, 'student_card_templates', tenantId)).catch(() => null),
          getDoc(doc(db, 'school_profiles', tenantId)).catch(() => null),
          getDocs(query(collection(db, 'users'), where('role', '==', 'student'))).catch(() => null),
        ]);

        const sp = spSnap?.exists() ? (spSnap.data() as any) : {};
        const defaults = createDefaultStudentCardConfig({
          tenantId,
          schoolName: sp.schoolName || sp.name || activeTenant?.name || 'PORTAL SEKOLAH',
          schoolSubtitle: sp.address || (sp.npsn ? `NPSN: ${sp.npsn}` : 'Identitas Resmi Peserta Didik'),
          schoolLogoUrl: sp.logoUrl || sp.logo || '',
          principalName: sp.principalName || sp.headmasterName || 'Kepala Sekolah',
        });

        if (tplSnap && tplSnap.exists()) {
          const saved = tplSnap.data() as Partial<StudentCardTemplateConfig>;
          setConfig({
            ...defaults,
            ...saved,
            tenantId,
            photoBox: { ...defaults.photoBox, ...(saved.photoBox || {}) },
            textBlock: { ...defaults.textBlock, ...(saved.textBlock || {}) },
            qrBox: { ...defaults.qrBox, ...(saved.qrBox || {}) },
          });
        } else {
          setConfig(defaults);
        }

        if (stuSnap) {
          const list: StudentCardData[] = stuSnap.docs
            .map((d) => {
              const raw = d.data() as any;
              return {
                uid: raw.uid || d.id,
                name: raw.name || raw.displayName || 'Siswa',
                nis: raw.nis || '',
                nisn: raw.nisn || '',
                className: raw.className || '',
                address: raw.address || raw.alamat || '',
                photoUrl: raw.photoUrl || raw.photoURL || '',
                tenantId: raw.tenantId,
                status: raw.status,
              };
            })
            .filter((s: any) => s.status !== 'suspended' && (!tenantId || tenantId === 'default' || !s.tenantId || s.tenantId === tenantId))
            .sort((a, b) => compareClassName(a.className, b.className, 'asc') || comparePersonName(a.name, b.name, 'asc'));
          setStudents(list);
          if (list.length > 0) {
            setPreviewStudentId(list[0].uid);
          }
        }
      } catch (err) {
        console.error('Error loading student card studio:', err);
      } finally {
        setLoading(false);
      }
    };
    loadAll();
  }, [tenantId, activeTenant?.name]);

  const [cardSort, setCardSort] = useState<'class_asc' | 'name_asc' | 'name_desc'>('class_asc');
  const cardSortOptions: readonly TableSortOption<'class_asc' | 'name_asc' | 'name_desc'>[] = [
    { value: 'class_asc', label: 'Kelas → Nama' },
    { value: 'name_asc', label: 'Nama A → Z' },
    { value: 'name_desc', label: 'Nama Z → A' },
  ];

  const classOptions = useMemo(() => {
    return sortClassNames(Array.from(new Set(students.map((s) => s.className).filter(Boolean) as string[])));
  }, [students]);

  const filteredStudents = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const list = students.filter((s) => {
      const matchClass = classFilter === 'ALL' || (s.className || '') === classFilter;
      const matchSearch =
        !q ||
        s.name.toLowerCase().includes(q) ||
        (s.nis || '').toLowerCase().includes(q) ||
        (s.nisn || '').toLowerCase().includes(q) ||
        (s.address || '').toLowerCase().includes(q);
      return matchClass && matchSearch;
    });
    return [...list].sort((a, b) => {
      if (cardSort === 'name_asc') return comparePersonName(a.name, b.name, 'asc');
      if (cardSort === 'name_desc') return comparePersonName(a.name, b.name, 'desc');
      return compareClassName(a.className, b.className, 'asc') || comparePersonName(a.name, b.name, 'asc');
    });
  }, [students, classFilter, searchTerm, cardSort]);

  const previewStudent: StudentCardData = useMemo(() => {
    const found = students.find((s) => s.uid === previewStudentId) || students[0];
    if (found) return found;
    return {
      uid: 'DEMO-SISWA-001',
      name: 'AHMAD FAUZI RAMADHAN',
      nis: '2026001',
      nisn: '0098765432',
      className: 'XI-IPA',
      address: 'Jl. Diponegoro No. 12, Kec. Wagir, Kab. Malang',
      photoUrl: '',
    };
  }, [students, previewStudentId]);

  const uploadImageToServer = async (file: File, folderPrefix: string): Promise<string> => {
    const safeName = file.name.replace(/[^a-zA-Z0-9._\-]/g, '_');
    const storagePath = `student-cards/${tenantId}/${folderPrefix}_${Date.now()}_${safeName}`;
    const formData = new FormData();
    formData.append('file', file);
    formData.append('path', storagePath);

    const res = await fetch('/api/storage/upload', {
      method: 'POST',
      credentials: 'include',
      body: formData,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success || !json?.url) {
      throw new Error(json?.error || 'Gagal mengunggah gambar ke server.');
    }
    return json.url;
  };

  const handleUploadTemplateImage = async (file: File | undefined, side: 'front' | 'back') => {
    if (!file) return;
    setUploadingField(side);
    try {
      const url = await uploadImageToServer(file, `template_${side}`);
      setConfig((prev) =>
        side === 'front'
          ? { ...prev, mode: 'custom_image', frontTemplateUrl: url, showHeaderOverlay: false }
          : { ...prev, backTemplateUrl: url }
      );
    } catch (err: any) {
      alert(err?.message || 'Gagal mengunggah template kartu.');
    } finally {
      setUploadingField(null);
      if (side === 'front' && frontInputRef.current) frontInputRef.current.value = '';
      if (side === 'back' && backInputRef.current) backInputRef.current.value = '';
    }
  };

  const handleSaveTemplate = async () => {
    setSaving(true);
    try {
      const payload: StudentCardTemplateConfig = {
        ...config,
        tenantId,
        updatedAt: Date.now(),
        updatedBy: profile?.uid || '',
      };
      await setDoc(doc(db, 'student_card_templates', tenantId), payload, { merge: true });
      setConfig(payload);
      alert('Template Kartu Pelajar resmi sekolah berhasil disimpan! Semua kartu digital siswa langsung terupdate.');
    } catch (err: any) {
      console.error(err);
      alert(err?.message || 'Gagal menyimpan template kartu pelajar.');
    } finally {
      setSaving(false);
    }
  };

  const handleDownloadGuidePng = () => {
    const canvas = renderTemplateGuideCanvas(config);
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png', 1.0);
    a.download = 'Panduan_Template_Kartu_Pelajar_CR80_1011x638px_300DPI.png';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const handleResetLayout = () => {
    const def = createDefaultStudentCardConfig({ tenantId });
    setConfig((prev) => ({
      ...prev,
      photoBox: def.photoBox,
      textBlock: def.textBlock,
      qrBox: def.qrBox,
    }));
  };

  const toggleSelectStudent = (uid: string) => {
    setSelectedIds((prev) => (prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]));
  };

  const toggleSelectAllFiltered = () => {
    const filteredUids = filteredStudents.map((s) => s.uid);
    const allSelected = filteredUids.length > 0 && filteredUids.every((id) => selectedIds.includes(id));
    if (allSelected) {
      setSelectedIds((prev) => prev.filter((id) => !filteredUids.includes(id)));
    } else {
      setSelectedIds((prev) => Array.from(new Set([...prev, ...filteredUids])));
    }
  };

  const selectedStudentsList = useMemo(() => {
    if (selectedIds.length > 0) {
      const set = new Set(selectedIds);
      return students.filter((s) => set.has(s.uid));
    }
    return filteredStudents;
  }, [selectedIds, students, filteredStudents]);

  const handleExportSheet = async () => {
    if (selectedStudentsList.length === 0) {
      alert('Tidak ada siswa yang dipilih untuk dicetak.');
      return;
    }
    setExportProgress({ current: 0, total: selectedStudentsList.length });
    try {
      await exportCardsSheetPdf(selectedStudentsList, config, {
        paper: paperSize,
        includeBack,
        showCropMarks,
        onProgress: (current, total) => setExportProgress({ current, total }),
      });
    } catch (err) {
      console.error(err);
      alert('Gagal menghasilkan PDF lembar cetak.');
    } finally {
      setExportProgress(null);
    }
  };

  const handleExportSingleCr80 = async () => {
    if (selectedStudentsList.length === 0) {
      alert('Tidak ada siswa yang dipilih untuk dicetak.');
      return;
    }
    setExportProgress({ current: 0, total: selectedStudentsList.length });
    try {
      await exportCardsSingleCr80Pdf(selectedStudentsList, config, {
        includeBack,
        onProgress: (current, total) => setExportProgress({ current, total }),
      });
    } catch (err) {
      console.error(err);
      alert('Gagal menghasilkan PDF CR80 satuan.');
    } finally {
      setExportProgress(null);
    }
  };

  const openEditStudent = (st: StudentCardData) => {
    setEditingStudent(st);
    setEditForm({
      nis: st.nis || '',
      nisn: st.nisn || '',
      address: st.address || '',
      photoUrl: st.photoUrl || '',
    });
  };

  const handleSelectStudentPhotoFile = (file: File | undefined) => {
    if (!file || !editingStudent) return;
    setPendingStudentCropFile(file);
    if (studentPhotoInputRef.current) studentPhotoInputRef.current.value = '';
  };

  const handleUploadStudentPhoto = async (file: File | undefined) => {
    if (!file || !editingStudent) return;
    setUploadingField('studentPhoto');
    try {
      const url = await uploadImageToServer(file, `photo_${editingStudent.uid}`);
      setEditForm((prev) => ({ ...prev, photoUrl: url }));
    } catch (err: any) {
      alert(err?.message || 'Gagal mengunggah foto siswa.');
    } finally {
      setUploadingField(null);
      if (studentPhotoInputRef.current) studentPhotoInputRef.current.value = '';
    }
  };

  const handleSaveStudentCardFields = async () => {
    if (!editingStudent) return;
    setSavingStudent(true);
    try {
      await updateDoc(doc(db, 'users', editingStudent.uid), {
        nis: editForm.nis.trim(),
        nisn: editForm.nisn.trim(),
        address: editForm.address.trim(),
        photoUrl: editForm.photoUrl.trim(),
        updatedAt: Date.now(),
      });
      setStudents((prev) =>
        prev.map((s) =>
          s.uid === editingStudent.uid
            ? {
                ...s,
                nis: editForm.nis.trim(),
                nisn: editForm.nisn.trim(),
                address: editForm.address.trim(),
                photoUrl: editForm.photoUrl.trim(),
              }
            : s
        )
      );
      setEditingStudent(null);
    } catch (err: any) {
      console.error(err);
      alert(err?.message || 'Gagal menyimpan data kartu siswa.');
    } finally {
      setSavingStudent(false);
    }
  };

  if (loading) {
    return (
      <div className="bg-white rounded-2xl p-12 text-center border border-gray-100">
        <div className="animate-spin h-8 w-8 border-4 border-orange-500 rounded-full border-t-transparent mx-auto" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header & Sub-tabs */}
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-gray-900 flex items-center gap-2">
            <CreditCard className="w-6 h-6 text-orange-600" />
            Studio Kartu Pelajar Standar CR80 &amp; Pusat Cetak Percetakan
          </h2>
          <p className="text-xs text-gray-500 mt-1">
            Unggah template desain sekolah (85,6 × 53,98 mm @ 300 DPI), sinkron otomatis ke kartu digital siswa, dan unduh PDF siap percetakan PVC.
          </p>
        </div>

        <div className="inline-flex bg-gray-100 p-1 rounded-xl shrink-0">
          <button
            type="button"
            onClick={() => setSubTab('template')}
            className={`px-4 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors ${
              subTab === 'template' ? 'bg-white text-orange-700 shadow-xs' : 'text-gray-600 hover:text-gray-900'
            }`}
          >
            <Sliders className="w-4 h-4" /> 1. Desain &amp; Template
          </button>
          <button
            type="button"
            onClick={() => setSubTab('print')}
            className={`px-4 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors ${
              subTab === 'print' ? 'bg-white text-orange-700 shadow-xs' : 'text-gray-600 hover:text-gray-900'
            }`}
          >
            <Printer className="w-4 h-4" /> 2. Cetak Massal ({students.length} Siswa)
          </button>
        </div>
      </div>

      {subTab === 'template' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* LEFT: Live WYSIWYG Preview */}
          <div className="lg:col-span-6 space-y-4">
            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-bold text-gray-900 text-sm">Live Preview Kartu (Skala CR80 300 DPI)</h3>
                {students.length > 0 && (
                  <select
                    value={previewStudent.uid}
                    onChange={(e) => setPreviewStudentId(e.target.value)}
                    className="border border-gray-300 rounded-lg px-2.5 py-1.5 text-xs bg-white max-w-[220px]"
                  >
                    {students.slice(0, 50).map((s) => (
                      <option key={s.uid} value={s.uid}>
                        {s.name} ({s.className || 'Tanpa Kelas'})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <StudentCardPreview student={previewStudent} config={config} allowDownload />

              <div className="pt-3 border-t border-gray-100 flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={handleDownloadGuidePng}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 text-xs font-semibold"
                >
                  <FileDown className="w-4 h-4" /> Unduh Panduan Ukuran Canva/Corel (1011×638 px)
                </button>
                <button
                  type="button"
                  onClick={handleSaveTemplate}
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold shadow-sm disabled:opacity-50"
                >
                  <Save className="w-4 h-4" />
                  {saving ? 'Menyimpan...' : 'Simpan Template Sekolah'}
                </button>
              </div>
            </div>
          </div>

          {/* RIGHT: Template Upload & Layout Controls */}
          <div className="lg:col-span-6 space-y-4">
            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 space-y-5">
              {/* Mode switcher */}
              <div>
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-2">
                  Mode Desain Latar Kartu
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setConfig((p) => ({ ...p, mode: 'default', showHeaderOverlay: true }))}
                    className={`p-3 rounded-xl border text-left transition-colors ${
                      config.mode === 'default'
                        ? 'bg-orange-50 border-orange-400 ring-1 ring-orange-200'
                        : 'bg-white border-gray-200 hover:bg-gray-50'
                    }`}
                  >
                    <div className="font-bold text-sm text-gray-900">Desain Standar Bawaan</div>
                    <p className="text-[11px] text-gray-500 mt-0.5">Langsung siap pakai dengan kop &amp; logo sekolah.</p>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfig((p) => ({ ...p, mode: 'custom_image' }))}
                    className={`p-3 rounded-xl border text-left transition-colors ${
                      config.mode === 'custom_image'
                        ? 'bg-orange-50 border-orange-400 ring-1 ring-orange-200'
                        : 'bg-white border-gray-200 hover:bg-gray-50'
                    }`}
                  >
                    <div className="font-bold text-sm text-gray-900">Upload Template Sekolah</div>
                    <p className="text-[11px] text-gray-500 mt-0.5">Pakai PNG/JPG buatan Canva / CorelDRAW sekolah.</p>
                  </button>
                </div>
              </div>

              {/* Upload custom front & back templates */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 bg-gray-50 rounded-xl border border-gray-200">
                <div className="space-y-2">
                  <span className="text-xs font-bold text-gray-800 block">Template Depan (PNG/JPG)</span>
                  <input
                    ref={frontInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="hidden"
                    onChange={(e) => handleUploadTemplateImage(e.target.files?.[0], 'front')}
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => frontInputRef.current?.click()}
                      disabled={uploadingField === 'front'}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-white border border-gray-300 hover:bg-gray-100 text-xs font-semibold text-gray-800 disabled:opacity-50"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      {uploadingField === 'front' ? 'Mengunggah...' : config.frontTemplateUrl ? 'Ganti Depan' : 'Upload Depan'}
                    </button>
                    {config.frontTemplateUrl && (
                      <button
                        type="button"
                        onClick={() => setConfig((p) => ({ ...p, frontTemplateUrl: '', mode: 'default', showHeaderOverlay: true }))}
                        className="p-2 text-red-600 hover:bg-red-50 rounded-lg border border-red-200"
                        title="Hapus template depan"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="space-y-2">
                  <span className="text-xs font-bold text-gray-800 block">Template Belakang (Opsional)</span>
                  <input
                    ref={backInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="hidden"
                    onChange={(e) => handleUploadTemplateImage(e.target.files?.[0], 'back')}
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => backInputRef.current?.click()}
                      disabled={uploadingField === 'back'}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-white border border-gray-300 hover:bg-gray-100 text-xs font-semibold text-gray-800 disabled:opacity-50"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      {uploadingField === 'back' ? 'Mengunggah...' : config.backTemplateUrl ? 'Ganti Belakang' : 'Upload Belakang'}
                    </button>
                    {config.backTemplateUrl && (
                      <button
                        type="button"
                        onClick={() => setConfig((p) => ({ ...p, backTemplateUrl: '' }))}
                        className="p-2 text-red-600 hover:bg-red-50 rounded-lg border border-red-200"
                        title="Hapus template belakang"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Identity & Colors */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Nama Sekolah di Kop</label>
                  <input
                    type="text"
                    value={config.schoolName}
                    onChange={(e) => setConfig((p) => ({ ...p, schoolName: e.target.value }))}
                    className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Masa Berlaku</label>
                  <input
                    type="text"
                    value={config.validUntil}
                    onChange={(e) => setConfig((p) => ({ ...p, validUntil: e.target.value }))}
                    placeholder="Selama Menjadi Siswa / 30 Juni 2029"
                    className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Alamat / Subjudul Kop</label>
                  <input
                    type="text"
                    value={config.schoolSubtitle}
                    onChange={(e) => setConfig((p) => ({ ...p, schoolSubtitle: e.target.value }))}
                    className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Nama Kepala Sekolah (Sisi Belakang)</label>
                  <input
                    type="text"
                    value={config.principalName}
                    onChange={(e) => setConfig((p) => ({ ...p, principalName: e.target.value }))}
                    className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm"
                  />
                </div>
              </div>

              {/* Colors & Visibility toggles */}
              <div className="flex flex-wrap items-center gap-4 pt-2 border-t border-gray-100 text-xs">
                <label className="flex items-center gap-1.5 font-semibold text-gray-700">
                  Warna Utama
                  <input
                    type="color"
                    value={config.primaryColor}
                    onChange={(e) => setConfig((p) => ({ ...p, primaryColor: e.target.value }))}
                    className="h-6 w-8 rounded border border-gray-300 cursor-pointer"
                  />
                </label>
                <label className="flex items-center gap-1.5 font-semibold text-gray-700">
                  Warna Teks
                  <input
                    type="color"
                    value={config.textColor}
                    onChange={(e) => setConfig((p) => ({ ...p, textColor: e.target.value }))}
                    className="h-6 w-8 rounded border border-gray-300 cursor-pointer"
                  />
                </label>
                {config.mode === 'custom_image' && (
                  <label className="flex items-center gap-1.5 font-medium text-gray-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={config.showHeaderOverlay}
                      onChange={(e) => setConfig((p) => ({ ...p, showHeaderOverlay: e.target.checked }))}
                    />
                    Tampilkan Kop Bawaan
                  </label>
                )}
                <label className="flex items-center gap-1.5 font-medium text-gray-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={config.showQr}
                    onChange={(e) => setConfig((p) => ({ ...p, showQr: e.target.checked }))}
                  />
                  QR Presensi
                </label>
                <label className="flex items-center gap-1.5 font-medium text-gray-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={config.showAddress}
                    onChange={(e) => setConfig((p) => ({ ...p, showAddress: e.target.checked }))}
                  />
                  Alamat Singkat
                </label>
              </div>

              {/* Fine-tune layout sliders for custom templates */}
              <div className="pt-3 border-t border-gray-100 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-gray-700 uppercase tracking-wider">
                    Penyesuaian Posisi Data (% Kartu — agar pas dengan template)
                  </span>
                  <button
                    type="button"
                    onClick={handleResetLayout}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-gray-500 hover:text-gray-800"
                  >
                    <RotateCcw className="w-3.5 h-3.5" /> Reset Posisi
                  </button>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                  <div>
                    <label className="text-gray-600 block">Foto X ({config.photoBox.x}%)</label>
                    <input
                      type="range"
                      min={2}
                      max={40}
                      step={0.5}
                      value={config.photoBox.x}
                      onChange={(e) => setConfig((p) => ({ ...p, photoBox: { ...p.photoBox, x: Number(e.target.value) } }))}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="text-gray-600 block">Foto Y ({config.photoBox.y}%)</label>
                    <input
                      type="range"
                      min={15}
                      max={55}
                      step={0.5}
                      value={config.photoBox.y}
                      onChange={(e) => setConfig((p) => ({ ...p, photoBox: { ...p.photoBox, y: Number(e.target.value) } }))}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="text-gray-600 block">Teks X ({config.textBlock.x}%)</label>
                    <input
                      type="range"
                      min={15}
                      max={60}
                      step={0.5}
                      value={config.textBlock.x}
                      onChange={(e) => setConfig((p) => ({ ...p, textBlock: { ...p.textBlock, x: Number(e.target.value) } }))}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="text-gray-600 block">Teks Y ({config.textBlock.y}%)</label>
                    <input
                      type="range"
                      min={15}
                      max={55}
                      step={0.5}
                      value={config.textBlock.y}
                      onChange={(e) => setConfig((p) => ({ ...p, textBlock: { ...p.textBlock, y: Number(e.target.value) } }))}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="text-gray-600 block">QR X ({config.qrBox.x}%)</label>
                    <input
                      type="range"
                      min={55}
                      max={85}
                      step={0.5}
                      value={config.qrBox.x}
                      onChange={(e) => setConfig((p) => ({ ...p, qrBox: { ...p.qrBox, x: Number(e.target.value) } }))}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="text-gray-600 block">QR Y ({config.qrBox.y}%)</label>
                    <input
                      type="range"
                      min={15}
                      max={65}
                      step={0.5}
                      value={config.qrBox.y}
                      onChange={(e) => setConfig((p) => ({ ...p, qrBox: { ...p.qrBox, y: Number(e.target.value) } }))}
                      className="w-full"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {subTab === 'print' && (
        <div className="space-y-4">
          {/* Print Controls Bar */}
          <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-3">
                <select
                  value={classFilter}
                  onChange={(e) => setClassFilter(e.target.value)}
                  className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white"
                >
                  <option value="ALL">Semua Kelas ({students.length})</option>
                  {classOptions.map((c) => (
                    <option key={c} value={c}>
                      Kelas {c}
                    </option>
                  ))}
                </select>
                <TableSortControl
                  value={cardSort}
                  onChange={setCardSort}
                  options={cardSortOptions}
                />
                <div className="relative">
                  <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    placeholder="Cari nama / NISN / alamat..."
                    className="pl-9 pr-3 py-2 border border-gray-300 rounded-lg text-sm w-60"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-xs">
                <select
                  value={paperSize}
                  onChange={(e) => setPaperSize(e.target.value as 'a4' | 'f4')}
                  className="border border-gray-300 rounded-lg px-2.5 py-2 bg-white font-semibold"
                >
                  <option value="a4">Kertas A4 (10 Kartu/Lembar)</option>
                  <option value="f4">Kertas F4 (10 Kartu/Lembar)</option>
                </select>
                <label className="flex items-center gap-1.5 font-medium text-gray-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeBack}
                    onChange={(e) => setIncludeBack(e.target.checked)}
                  />
                  Bolak-Balik (Depan + Belakang)
                </label>
                <label className="flex items-center gap-1.5 font-medium text-gray-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={showCropMarks}
                    onChange={(e) => setShowCropMarks(e.target.checked)}
                  />
                  Garis Potong
                </label>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-gray-100">
              <div className="text-xs text-gray-600">
                Siap cetak: <strong className="text-gray-900">{selectedStudentsList.length} siswa</strong>{' '}
                {selectedIds.length > 0 ? '(terpilih manual)' : '(sesuai filter kelas)'}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleExportSheet}
                  disabled={Boolean(exportProgress) || selectedStudentsList.length === 0}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold shadow-sm disabled:opacity-50"
                >
                  <Printer className="w-4 h-4" />
                  Download PDF Lembar Percetakan ({paperSize.toUpperCase()})
                </button>
                <button
                  type="button"
                  onClick={handleExportSingleCr80}
                  disabled={Boolean(exportProgress) || selectedStudentsList.length === 0}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-sm disabled:opacity-50"
                >
                  <FileDown className="w-4 h-4" />
                  Download PDF Printer PVC (CR80 Satuan)
                </button>
              </div>
            </div>

            {exportProgress && (
              <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 text-xs text-blue-900 flex items-center justify-between">
                <span>
                  Merender kartu 300 DPI... <strong>{exportProgress.current}</strong> / {exportProgress.total} siswa
                </span>
                <div className="w-40 h-2 bg-blue-200 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-blue-600 transition-all"
                    style={{ width: `${Math.round((exportProgress.current / Math.max(1, exportProgress.total)) * 100)}%` }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Student List for Printing + Quick Photo/Address Completeness */}
          <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-gray-50 border-b border-gray-200 text-xs uppercase text-gray-500">
                  <tr>
                    <th className="px-4 py-3 w-10">
                      <input
                        type="checkbox"
                        checked={
                          filteredStudents.length > 0 && filteredStudents.every((s) => selectedIds.includes(s.uid))
                        }
                        onChange={toggleSelectAllFiltered}
                      />
                    </th>
                    <th className="px-4 py-3 font-semibold">Siswa</th>
                    <th className="px-4 py-3 font-semibold">Kelas</th>
                    <th className="px-4 py-3 font-semibold">Alamat Singkat</th>
                    <th className="px-4 py-3 font-semibold text-center">Kelengkapan</th>
                    <th className="px-4 py-3 font-semibold text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {filteredStudents.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-10 text-center text-gray-500">
                        Tidak ada siswa yang sesuai filter.
                      </td>
                    </tr>
                  ) : (
                    filteredStudents.map((st) => {
                      const hasPhoto = Boolean(st.photoUrl);
                      const hasAddress = Boolean(st.address);
                      return (
                        <tr key={st.uid} className="hover:bg-gray-50">
                          <td className="px-4 py-3">
                            <input
                              type="checkbox"
                              checked={selectedIds.includes(st.uid)}
                              onChange={() => toggleSelectStudent(st.uid)}
                            />
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-3">
                              <div className="w-9 h-11 rounded-md bg-gray-100 border border-gray-200 overflow-hidden flex items-center justify-center shrink-0">
                                {st.photoUrl ? (
                                  <img src={st.photoUrl} alt={st.name} className="w-full h-full object-cover" />
                                ) : (
                                  <ImageIcon className="w-4 h-4 text-gray-400" />
                                )}
                              </div>
                              <div>
                                <div className="font-bold text-gray-900">{st.name}</div>
                                <div className="text-xs text-gray-500">
                                  NIS/NISN: {[st.nis, st.nisn].filter(Boolean).join(' / ') || '-'}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td className="px-4 py-3 font-medium text-gray-700 whitespace-nowrap">
                            {st.className || '-'}
                          </td>
                          <td className="px-4 py-3 text-xs text-gray-600 max-w-xs truncate">
                            {st.address || <span className="italic text-gray-400">Belum diisi</span>}
                          </td>
                          <td className="px-4 py-3 text-center whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold">
                              <span
                                className={`px-2 py-0.5 rounded-full ${
                                  hasPhoto ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'
                                }`}
                              >
                                {hasPhoto ? 'Foto ✓' : 'Foto ✗'}
                              </span>
                              <span
                                className={`px-2 py-0.5 rounded-full ${
                                  hasAddress ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'
                                }`}
                              >
                                {hasAddress ? 'Alamat ✓' : 'Alamat ✗'}
                              </span>
                            </div>
                          </td>
                          <td className="px-4 py-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => openEditStudent(st)}
                                className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg bg-orange-50 text-orange-700 hover:bg-orange-100"
                              >
                                <Edit2 className="w-3.5 h-3.5" /> Foto/Alamat
                              </button>
                              <button
                                type="button"
                                onClick={() => downloadStudentCardPng(st, config, 'front')}
                                className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg bg-blue-50 text-blue-700 hover:bg-blue-100"
                                title="Unduh PNG 300 DPI"
                              >
                                <Download className="w-3.5 h-3.5" /> PNG
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Modal Lengkapi Foto 3x4 & Alamat Singkat Siswa (TU) */}
      {editingStudent && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md overflow-hidden">
            <div className="px-5 py-4 border-b border-gray-100 flex items-center justify-between">
              <div>
                <h4 className="font-bold text-gray-900 text-sm">Lengkapi Data Kartu — {editingStudent.name}</h4>
                <p className="text-xs text-gray-500">Kelas {editingStudent.className || '-'}</p>
              </div>
              <button onClick={() => setEditingStudent(null)} className="text-gray-400 hover:text-gray-600 p-1">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <div className="flex items-center gap-4">
                <div className="w-20 aspect-[3/4] rounded-lg border border-gray-300 bg-gray-100 overflow-hidden flex items-center justify-center shrink-0">
                  {editForm.photoUrl ? (
                    <img src={editForm.photoUrl} alt="Foto 3x4" className="w-full h-full object-cover object-[50%_20%]" />
                  ) : (
                    <ImageIcon className="w-6 h-6 text-gray-400" />
                  )}
                </div>
                <div className="space-y-2 flex-1">
                  <input
                    ref={studentPhotoInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="hidden"
                    onChange={(e) => handleSelectStudentPhotoFile(e.target.files?.[0])}
                  />
                  <button
                    type="button"
                    onClick={() => studentPhotoInputRef.current?.click()}
                    disabled={uploadingField === 'studentPhoto'}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-orange-50 text-orange-700 border border-orange-200 hover:bg-orange-100 text-xs font-bold"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    {uploadingField === 'studentPhoto' ? 'Mengunggah...' : 'Pilih & Crop Pas Foto 3×4'}
                  </button>
                  <p className="text-[11px] text-gray-500">Otomatis dipotong seragam 3×4 (450×600px) untuk Kartu Pelajar &amp; Absensi Guru.</p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">NIS</label>
                  <input
                    type="text"
                    value={editForm.nis}
                    onChange={(e) => setEditForm((p) => ({ ...p, nis: e.target.value }))}
                    className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">NISN</label>
                  <input
                    type="text"
                    value={editForm.nisn}
                    onChange={(e) => setEditForm((p) => ({ ...p, nisn: e.target.value }))}
                    className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">Alamat Singkat (untuk di Kartu)</label>
                <textarea
                  rows={2}
                  value={editForm.address}
                  onChange={(e) => setEditForm((p) => ({ ...p, address: e.target.value }))}
                  placeholder="Contoh: Ds. Gondowangi RT 02/03, Kec. Wagir, Kab. Malang"
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm resize-none"
                />
              </div>
            </div>

            <div className="px-5 py-3.5 bg-gray-50 border-t border-gray-100 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingStudent(null)}
                className="px-4 py-2 rounded-lg border border-gray-300 bg-white text-gray-700 text-xs font-semibold"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={handleSaveStudentCardFields}
                disabled={savingStudent}
                className="px-4 py-2 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold disabled:opacity-50"
              >
                {savingStudent ? 'Menyimpan...' : 'Simpan Data'}
              </button>
            </div>
          </div>
        </div>
      )}

      <PassportPhotoCropperModal
        file={pendingStudentCropFile}
        title={`Crop Pas Foto 3×4 — ${editingStudent?.name || 'Siswa'}`}
        subtitle="Sesuaikan posisi wajah & bahu agar pas foto resmi seragam di Kartu Pelajar dan Absensi Guru."
        onCancel={() => setPendingStudentCropFile(null)}
        onConfirm={(croppedFile) => {
          setPendingStudentCropFile(null);
          handleUploadStudentPhoto(croppedFile);
        }}
      />
    </div>
  );
}
