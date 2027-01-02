import ParentDataPanel from './ParentDataPanel';
import StudentCardStudioPanel from './StudentCardStudioPanel';
import React, { useState, useEffect } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { Briefcase, QrCode, ClipboardList, FileText, Plus, FileEdit, Trash2, Mail, Download, Search, Settings, Sparkles, Upload, FileUp, Printer, CreditCard, ShieldCheck, Users, User, CheckCircle2, Layers, X, Eye, Inbox } from 'lucide-react';
import { useRef } from 'react';
import { collection, query, getDocs, orderBy, doc, addDoc, updateDoc, serverTimestamp, deleteDoc, where } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { ExamPrintCenter } from '../curriculum/ExamManagementPanel';
import TuLjkPrintQueuePanel from '../../components/academic/TuLjkPrintQueuePanel';
import LegalDocumentsConsole, { type SuratTugasPrefillPayload } from '../../components/legal/LegalDocumentsConsole';
import IncomingLettersConsole from '../../components/legal/IncomingLettersConsole';
import IncomingDispositionInboxWidget from '../../components/legal/IncomingDispositionInboxWidget';
import { buildSuratTugasPrefillFromIncoming } from '../../domains/legal/incomingLetterUtils';
import OfficialSchoolLetterhead from '../../components/common/OfficialSchoolLetterhead';
import SetupChecklistWidget from '../../components/onboarding/SetupChecklistWidget';
import { useOnboarding } from '../../contexts/OnboardingContext';
import { useTenant } from '../../foundation/tenant/TenantContext';
import { isPlatformStaffUser } from '../../foundation/security/platformRoles';
import {
  compareClassName,
  comparePersonName,
  compareTimestamp,
  sortClassNames,
} from '../../lib/sortUtils';
import { TableSortControl, type TableSortOption } from '../../components/shared/TableSortControl';
import {
  loadSchoolLetterhead,
  loadSchoolNumberingConfig,
  computeUnifiedNextSequence,
  commitContinuousSequenceUsed,
  saveSchoolNumberingConfig,
} from '../../domains/legal/legalDocumentService';
import { extractPlainTextFromDocxFile } from '../../domains/legal/docxPlainTextExtractor';
import {
  DOC_TYPE_INFIX_OPTIONS,
  deriveSchoolShortCode,
  extractSequenceFromDocNumber,
  formatPermendagri83DocNumber,
  getPermendagri83Catalog,
  type Permendagri83ClassificationItem,
  type SchoolLetterNumberingConfig,
} from '../../domains/legal/permendagri83Numbering';
import { downloadOfficialLetterPdf, downloadBatchOfficialLettersPdf } from '../../domains/legal/schoolLetterheadPdf';
import { parseOfficialLetterBody } from '../../domains/legal/letterBodyLayout';
import {
  buildMailMergeBatchItems,
  formatRecipientTujuanLine,
  isDatabaseBoundVariable,
  normalizeUserDocToMailMergeRecipient,
  resolveDefaultBatchNumberingPolicy,
  resolveRecipientVariableValue,
  type BatchNumberingPolicy,
  type MailMergeLetterItem,
  type MailMergeRecipient,
  type MailMergeRecipientMode,
  type MailMergeTujuanStyle,
} from '../../domains/legal/letterMailMergeUtils';
import { SchoolLetterheadInfo } from '../../domains/legal/legalDocumentTypes';
import { exportToCSV } from '../../lib/exportUtils';
import { useRegisterTutorTab } from '../../contexts/TutorContext';

export default function TUDashboard() {
  const { profile } = useAuth();
  const isSuperAdmin = profile?.role === 'super_admin';
  const [activeTab, setActiveTab] = useState<'overview' | 'incoming' | 'letters' | 'legal' | 'templates' | 'students' | 'student_cards' | 'parents' | 'exam_print'>('overview');
  useRegisterTutorTab(activeTab, (tab) => setActiveTab(tab as any));
  const [legalPrefill, setLegalPrefill] = useState<SuratTugasPrefillPayload | null>(null);
  const [examPrintSubTab, setExamPrintSubTab] = useState<'exam_docs' | 'ljk_queue'>('exam_docs');

  return (
    <div className="max-w-7xl mx-auto space-y-6 pb-20">
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
        <div className="bg-gradient-to-r from-orange-600 to-orange-800 p-6 md:p-8">
          <div className="flex items-center space-x-4">
            <div className="h-16 w-16 bg-white rounded-full flex items-center justify-center p-1 border-2 border-orange-200">
              <Briefcase className="w-8 h-8 text-orange-600" />
            </div>
            <div>
              <h1 className="text-2xl md:text-3xl font-bold text-white mb-1">Tata Usaha (TU)</h1>
              <p className="text-orange-100 text-sm md:text-base">
                Manajemen Administrasi, Persuratan & Data Siswa {isSuperAdmin ? '(Mode Uji Coba Admin Sekolah)' : ''}
              </p>
            </div>
          </div>
        </div>
        <div className="flex overflow-x-auto border-b border-gray-100 scrollbar-hide">
          <button 
            data-tour="tour-tab-overview"
            onClick={() => setActiveTab('overview')}
            className={`px-6 py-4 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'overview' ? 'border-orange-600 text-orange-600' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            Dashboard
          </button>
          <button 
            data-tour="tour-tab-students"
            onClick={() => setActiveTab('students')}
            className={`px-6 py-4 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'students' ? 'border-orange-600 text-orange-600' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            Data Siswa &amp; Wali
          </button>
          <button 
            data-tour="tour-tab-student_cards"
            onClick={() => setActiveTab('student_cards')}
            className={`px-6 py-4 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'student_cards' ? 'border-orange-600 text-orange-600' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            <CreditCard className="w-4 h-4" /> Kartu Pelajar
          </button>
          <button 
            data-tour="tour-tab-exam_print"
            onClick={() => setActiveTab('exam_print')}
            className={`px-6 py-4 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'exam_print' ? 'border-orange-600 text-orange-600' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            <Printer className="w-4 h-4" /> Cetak Ujian
          </button>
          <button 
            data-tour="tour-tab-legal"
            onClick={() => setActiveTab('legal')}
            className={`px-6 py-4 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'legal' ? 'border-orange-600 text-orange-600' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            <ShieldCheck className="w-4 h-4" /> Arsip Legal &amp; SK Guru
          </button>
          <button 
            data-tour="tour-tab-incoming"
            onClick={() => setActiveTab('incoming')}
            className={`px-6 py-4 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'incoming' ? 'border-orange-600 text-orange-600' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            <Inbox className="w-4 h-4" /> Surat Masuk
          </button>
          <button 
            data-tour="tour-tab-letters"
            onClick={() => setActiveTab('letters')}
            className={`px-6 py-4 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'letters' ? 'border-orange-600 text-orange-600' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            Surat Keluar
          </button>
          <button 
            data-tour="tour-tab-templates"
            onClick={() => setActiveTab('templates')}
            className={`px-6 py-4 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'templates' ? 'border-orange-600 text-orange-600' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            Template Surat
          </button>
          <button 
            data-tour="tour-tab-parents"
            onClick={() => setActiveTab('parents')}
            className={`px-6 py-4 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'parents' ? 'border-orange-600 text-orange-600' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            Data Orang Tua
          </button>
        </div>
      </div>

      <SetupChecklistWidget
        currentRole="tu"
        onNavigateTab={(tab) => setActiveTab(tab as any)}
        supportedTabs={['overview', 'students', 'student_cards', 'exam_print', 'legal', 'incoming', 'letters', 'templates', 'parents']}
      />

      {activeTab !== 'incoming' && <IncomingDispositionInboxWidget />}

      {activeTab === 'overview' && <OverviewPanel />}
      {activeTab === 'students' && <StudentDataPanel />}
      {activeTab === 'student_cards' && <StudentCardStudioPanel />}
      {activeTab === 'exam_print' && (
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 space-y-6">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-gray-100 pb-4">
            <div>
              <h2 className="text-xl font-bold text-gray-900 flex items-center gap-2">
                <Printer className="w-6 h-6 text-orange-600" />
                Pusat Cetak Dokumen Ujian &amp; LJK Guru
              </h2>
              <p className="text-gray-500 text-sm mt-1">
                Cetak kelengkapan ujian dari Kurikulum maupun antrean cetak LJK berkode warna guru beserta pasfoto siswa.
              </p>
            </div>
            <div className="inline-flex bg-gray-100 p-1 rounded-xl border border-gray-200 self-start">
              <button
                type="button"
                onClick={() => setExamPrintSubTab('exam_docs')}
                className={`px-3.5 py-2 rounded-lg text-xs font-bold transition-colors ${
                  examPrintSubTab === 'exam_docs'
                    ? 'bg-white text-gray-900 shadow-sm'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                Dokumen Ruang Ujian
              </button>
              <button
                type="button"
                onClick={() => setExamPrintSubTab('ljk_queue')}
                className={`px-3.5 py-2 rounded-lg text-xs font-bold transition-colors ${
                  examPrintSubTab === 'ljk_queue'
                    ? 'bg-orange-600 text-white shadow-sm'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                Antrean Cetak LJK Guru
              </button>
            </div>
          </div>
          {examPrintSubTab === 'exam_docs' ? <ExamPrintCenter /> : <TuLjkPrintQueuePanel />}
        </div>
      )}
      {activeTab === 'legal' && (
        <LegalDocumentsConsole
          mode="tu"
          initialSuratTugasPrefill={legalPrefill}
          onPrefillConsumed={() => setLegalPrefill(null)}
        />
      )}
      {activeTab === 'incoming' && (
        <IncomingLettersConsole
          mode="tu"
          onCreateSuratTugas={(letter) => {
            setLegalPrefill(buildSuratTugasPrefillFromIncoming(letter));
            setActiveTab('legal');
          }}
        />
      )}
      {activeTab === 'letters' && <LettersPanel />}
      {activeTab === 'templates' && <TemplatesPanel />}
      {activeTab === 'parents' && <ParentDataPanel />}
    </div>
  );
}

function OverviewPanel() {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <h3 className="text-lg font-bold text-gray-900 mb-4 flex items-center space-x-2">
          <QrCode className="w-5 h-5 text-orange-600" />
          <span>Scanner Presensi QR</span>
        </h3>
        <div className="bg-gray-50 border-2 border-dashed border-gray-300 rounded-xl h-48 flex flex-col items-center justify-center text-center p-6">
           <QrCode className="w-12 h-12 text-gray-400 mb-3" />
           <p className="text-sm font-medium text-gray-600">Fitur Scanner Sedang Dikembangkan</p>
        </div>
      </div>
      
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <h3 className="text-lg font-bold text-gray-900 mb-4 flex items-center space-x-2">
          <ClipboardList className="w-5 h-5 text-orange-600" />
          <span>Laporan Kedatangan</span>
        </h3>
        <div className="bg-gray-50 border-2 border-dashed border-gray-300 rounded-xl h-48 flex flex-col items-center justify-center text-center p-6">
           <ClipboardList className="w-12 h-12 text-gray-400 mb-3" />
           <p className="text-sm font-medium text-gray-600">Modul Rekapitulasi Sedang Dikembangkan</p>
        </div>
      </div>
    </div>
  );
}

function TemplatesPanel() {
  const { activeTenant } = useTenant();
  const { readiness, syncReadiness } = useOnboarding();
  const tenantId = activeTenant?.id || 'default';
  const [templates, setTemplates] = useState<any[]>([]);
  const [letterhead, setLetterhead] = useState<SchoolLetterheadInfo>({
    schoolName: activeTenant?.name || 'SEKOLAH',
    logoUrl: '/logo.png',
  });
  const [numberingConfig, setNumberingConfig] = useState<SchoolLetterNumberingConfig | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formData, setFormData] = useState({
    name: '',
    description: '',
    classificationCode: '400.3.8',
    docTypeInfix: 'SU',
    content: '',
  });
  const [isGenerating, setIsGenerating] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [aiStatusMsg, setAiStatusMsg] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const permendagriCatalog = React.useMemo(
    () =>
      getPermendagri83Catalog(
        letterhead.jenjang,
        letterhead.schoolName || activeTenant?.name,
        numberingConfig?.customClassifications || []
      ),
    [letterhead.jenjang, letterhead.schoolName, activeTenant?.name, numberingConfig?.customClassifications]
  );

  const detectedVariables = React.useMemo(() => {
    const matches = (formData.content || '').match(/\{\{([^}]+)\}\}/g) || [];
    return Array.from(new Set(matches.map((m) => m.replace(/[{}]/g, '').trim()).filter(Boolean)));
  }, [formData.content]);

  const analyzeSourceFile = async (file: File) => {
    if (!file) return;
    if (file.size > 12 * 1024 * 1024) {
      alert('Ukuran file maksimal 12 MB.');
      return;
    }

    setIsGenerating(true);
    setShowForm(true);
    setAiStatusMsg(`AI sedang membaca "${file.name || 'tangkapan layar'}" dan memetakan kode Permendagri 83/2022...`);

    try {
      const lowerName = (file.name || '').toLowerCase();
      let payload: Record<string, any> = {};

      if (file.type.startsWith('image/') || file.type === 'application/pdf' || lowerName.endsWith('.pdf')) {
        const result = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = (ev) => resolve(String(ev.target?.result || ''));
          reader.onerror = () => reject(new Error('Gagal membaca file.'));
          reader.readAsDataURL(file);
        });
        const base64Data = result.split(',')[1] || '';
        const safeMime =
          file.type && (file.type.startsWith('image/') || file.type === 'application/pdf')
            ? file.type
            : lowerName.endsWith('.pdf')
              ? 'application/pdf'
              : 'image/png';
        payload = { imageBase64: base64Data, mimeType: safeMime };
      } else if (lowerName.endsWith('.docx')) {
        const extractedText = await extractPlainTextFromDocxFile(file);
        if (!extractedText) {
          throw new Error('Isi teks pada file Word (.docx) tidak terbaca.');
        }
        payload = { textContent: extractedText };
      } else if (lowerName.endsWith('.doc')) {
        throw new Error(
          'Format .doc lama belum didukung langsung. Simpan ulang sebagai .docx / PDF atau cukup ambil tangkapan layar (Screenshot → Ctrl+V).'
        );
      } else {
        const text = await file.text();
        payload = { textContent: text };
      }

      const response = await fetch('/api/generate-template', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          ...payload,
          tenantId,
          jenjang: letterhead.jenjang,
          schoolName: letterhead.schoolName || activeTenant?.name,
        }),
      });

      const data = await response.json().catch(() => null);
      if (response.ok && data?.success && data.data) {
        setFormData({
          name: data.data.name || '',
          description: data.data.description || '',
          classificationCode: data.data.classificationCode || permendagriCatalog[0]?.code || '400.3.8',
          docTypeInfix: data.data.docTypeInfix || 'SU',
          content: data.data.content || '',
        });
        setAiStatusMsg(
          `Berhasil! AI mengekstrak isi surat (tanpa kop/tanda tangan dobel) dan menyarankan kode Permendagri 83: ${data.data.classificationCode || '-'} (${data.data.docTypeInfix || 'SU'}).`
        );
      } else {
        setAiStatusMsg('');
        alert('Gagal menganalisis dokumen: ' + (data?.error || 'Terjadi kesalahan AI.'));
      }
    } catch (error: any) {
      console.error(error);
      setAiStatusMsg('');
      alert(error?.message || 'Terjadi kesalahan sistem saat menganalisis dokumen.');
    } finally {
      setIsGenerating(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await analyzeSourceFile(file);
  };

  // Support direct Ctrl+V screenshot paste anywhere on the Templates tab!
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (isGenerating) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type && item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            const ext = item.type.includes('png') ? 'png' : 'jpg';
            const pastedFile = new File([blob], `tangkapan_layar_${Date.now()}.${ext}`, {
              type: item.type,
            });
            void analyzeSourceFile(pastedFile);
            return;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isGenerating, tenantId, letterhead.jenjang, letterhead.schoolName]);

  useEffect(() => {
    fetchTemplates();
    loadSchoolLetterhead(tenantId, activeTenant?.name).then(setLetterhead);
    loadSchoolNumberingConfig(tenantId, activeTenant?.name).then(setNumberingConfig);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, activeTenant?.name]);

  const fetchTemplates = async () => {
    try {
      const q = query(collection(db, 'letter_templates'), orderBy('createdAt', 'desc'));
      const snap = await getDocs(q);
      const rows = snap.docs
        .map((d) => ({ id: d.id, ...(d.data() as any) }))
        .filter((row) => !tenantId || tenantId === 'default' || !row.tenantId || row.tenantId === tenantId);
      setTemplates(rows);
      const cachedChecklistCount = readiness?.items?.find((i) => i.id === 'letter_templates')?.count;
      if (typeof cachedChecklistCount === 'number' && cachedChecklistCount !== rows.length) {
        void syncReadiness();
      }
    } catch (error) {
      console.error(error);
      setTemplates([]);
    }
  };

  const resetTemplateForm = () => {
    setShowForm(false);
    setEditingId(null);
    setAiStatusMsg('');
    setFormData({
      name: '',
      description: '',
      classificationCode: permendagriCatalog[0]?.code || '400.3.8',
      docTypeInfix: 'SU',
      content: '',
    });
  };

  const handleEditTemplate = (tpl: any) => {
    setEditingId(tpl.id);
    setAiStatusMsg('');
    setFormData({
      name: tpl.name || '',
      description: tpl.description || '',
      classificationCode: tpl.classificationCode || permendagriCatalog[0]?.code || '400.3.8',
      docTypeInfix: tpl.docTypeInfix || 'SU',
      content: tpl.content || '',
    });
    setShowForm(true);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleDeleteTemplate = async (tpl: any) => {
    if (!window.confirm(`Hapus template surat "${tpl.name}"?`)) return;
    try {
      await deleteDoc(doc(db, 'letter_templates', tpl.id));
      if (editingId === tpl.id) resetTemplateForm();
      await fetchTemplates();
      void syncReadiness();
    } catch (error) {
      console.error(error);
      alert('Gagal menghapus template surat.');
    }
  };

  const handleSave = async () => {
    if (!formData.name.trim() || !formData.content.trim()) {
      alert('Nama surat dan isi badan surat wajib diisi.');
      return;
    }
    setIsSaving(true);
    try {
      const payload = {
        tenantId,
        name: formData.name.trim(),
        description: formData.description.trim(),
        classificationCode: formData.classificationCode,
        docTypeInfix: formData.docTypeInfix,
        content: formData.content.trim(),
        updatedAt: serverTimestamp(),
      };
      if (editingId) {
        await updateDoc(doc(db, 'letter_templates', editingId), payload);
      } else {
        await addDoc(collection(db, 'letter_templates'), {
          ...payload,
          createdAt: serverTimestamp(),
        });
      }
      resetTemplateForm();
      await fetchTemplates();
      void syncReadiness();
    } catch (error) {
      console.error(error);
      alert('Gagal menyimpan template surat.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap justify-between items-center gap-3 bg-white p-4 rounded-xl shadow-sm border border-gray-100">
        <div>
          <h3 className="font-bold text-gray-900">Manajemen Template Surat &amp; Auto Template (AI)</h3>
          <p className="text-xs text-gray-500 mt-0.5">
            Cukup <strong>Paste tangkapan layar (Ctrl+V)</strong>, unggah foto surat, PDF, atau Word (.docx) — AI otomatis menyusun badan surat &amp; kode Permendagri 83/2022.
          </p>
        </div>
        <input 
          type="file" 
          ref={fileInputRef} 
          onChange={handleFileUpload} 
          accept="image/*,.pdf,.docx,.txt,.md" 
          className="hidden" 
        />
        <div className="flex flex-wrap gap-2">
          <button 
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={isGenerating}
            className="bg-indigo-600 text-white px-4 py-2 rounded-lg text-sm font-medium flex items-center hover:bg-indigo-700 transition-colors disabled:opacity-50"
          >
            {isGenerating ? (
              <div className="animate-spin w-4 h-4 border-2 border-white border-t-transparent rounded-full mr-1.5" />
            ) : (
              <Sparkles className="w-4 h-4 mr-1.5" />
            )}
            {isGenerating ? 'AI Menganalisis...' : 'Auto Template (AI)'}
          </button>
          <button 
            type="button"
            onClick={() => {
              if (showForm) {
                resetTemplateForm();
              } else {
                setEditingId(null);
                setShowForm(true);
              }
            }}
            className="bg-orange-600 text-white px-4 py-2 rounded-lg text-sm font-medium flex items-center hover:bg-orange-700 transition-colors"
          >
            {showForm ? 'Batal' : <><Plus className="w-4 h-4 mr-1" /> Tambah Manual</>}
          </button>
        </div>
      </div>

      {/* Quick Screenshot Paste & Drop Zone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragOver(true);
        }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragOver(false);
          const dropped = e.dataTransfer.files?.[0];
          if (dropped) void analyzeSourceFile(dropped);
        }}
        className={`rounded-xl border-2 border-dashed p-4 text-center transition-colors ${
          isDragOver
            ? 'border-indigo-500 bg-indigo-50'
            : 'border-indigo-200 bg-indigo-50/40 hover:border-indigo-300'
        }`}
      >
        <div className="flex flex-col sm:flex-row items-center justify-center gap-3 text-xs text-indigo-950">
          <Sparkles className="w-5 h-5 text-indigo-600 shrink-0" />
          <div className="text-left sm:text-center">
            <span className="font-semibold">Cara tercepat:</span> Ambil tangkapan layar contoh surat (
            <kbd className="px-1.5 py-0.5 rounded bg-white border border-indigo-200 font-mono text-[11px]">Win+Shift+S</kbd>
            ) lalu tekan{' '}
            <kbd className="px-1.5 py-0.5 rounded bg-white border border-indigo-200 font-mono text-[11px]">Ctrl+V</kbd>{' '}
            di sini — atau seret file <strong>Foto / PDF / Word (.docx)</strong> ke kotak ini.
          </div>
          <button
            type="button"
            disabled={isGenerating}
            onClick={() => fileInputRef.current?.click()}
            className="px-3 py-1.5 rounded-lg bg-white border border-indigo-300 text-indigo-700 font-semibold hover:bg-indigo-100 shrink-0 disabled:opacity-50"
          >
            Pilih File
          </button>
        </div>
      </div>

      {aiStatusMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-medium flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{aiStatusMsg}</span>
        </div>
      )}

      {showForm && (
        <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
            <h4 className="font-bold text-gray-900">
              {editingId ? 'Edit Template Surat' : 'Template Surat Baru'}
            </h4>
            <span className="text-xs text-gray-500">
              Gunakan tag <code className="bg-gray-100 px-1 rounded">{'{{nama_variabel}}'}</code> untuk bagian yang berubah tiap surat.
            </span>
          </div>
          
          <div className="space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Nama Surat * (Mis. Surat Keterangan PIP)
                </label>
                <input 
                  type="text" 
                  value={formData.name}
                  onChange={e => setFormData({...formData, name: e.target.value})}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-orange-500 focus:border-orange-500 outline-none"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Deskripsi Singkat</label>
                <input 
                  type="text" 
                  value={formData.description}
                  onChange={e => setFormData({...formData, description: e.target.value})}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-orange-500 focus:border-orange-500 outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 bg-orange-50/50 border border-orange-200/80 rounded-xl p-3">
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  Kode Klasifikasi Default (Permendagri 83/2022)
                </label>
                <select
                  value={formData.classificationCode}
                  onChange={(e) => setFormData({ ...formData, classificationCode: e.target.value })}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-xs bg-white font-medium"
                >
                  {permendagriCatalog.map((item) => (
                    <option key={item.code} value={item.code}>
                      {item.code} — {item.title}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  Sisipan Jenis Surat Default
                </label>
                <select
                  value={formData.docTypeInfix}
                  onChange={(e) => setFormData({ ...formData, docTypeInfix: e.target.value })}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-xs bg-white font-mono"
                >
                  {DOC_TYPE_INFIX_OPTIONS.map((opt) => (
                    <option key={opt.code} value={opt.code}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                <label className="block text-sm font-medium text-gray-700">
                  Format / Isi Badan Surat *
                </label>
                <span className="text-[11px] text-gray-500">
                  Kop Surat, Nomor, Tanggal, Tujuan &amp; TTD Kepala Sekolah otomatis dicetak saat ekspor PDF.
                </span>
              </div>
              <textarea 
                rows={9}
                value={formData.content}
                onChange={e => setFormData({...formData, content: e.target.value})}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-orange-500 focus:border-orange-500 outline-none font-mono text-sm"
                placeholder="Dengan hormat,&#10;Yang bertanda tangan di bawah ini menerangkan bahwa {{nama_siswa}} kelas {{kelas}}..."
              />
              {detectedVariables.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 mt-2">
                  <span className="text-[11px] font-semibold text-gray-600">Variabel terdeteksi:</span>
                  {detectedVariables.map((v) => (
                    <span
                      key={v}
                      className="px-2 py-0.5 rounded bg-indigo-50 border border-indigo-200 text-indigo-800 font-mono text-[11px]"
                    >
                      {`{{${v}}}`}
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={resetTemplateForm}
                className="px-4 py-2 rounded-lg border border-gray-300 text-gray-700 text-sm font-medium hover:bg-gray-50"
              >
                Batal
              </button>
              <button 
                type="button"
                disabled={isSaving}
                onClick={handleSave}
                className="bg-orange-600 text-white px-6 py-2 rounded-lg font-bold hover:bg-orange-700 transition-colors disabled:opacity-50"
              >
                {isSaving ? 'Menyimpan...' : editingId ? 'Simpan Perubahan' : 'Simpan Template'}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {templates.map(tpl => (
          <div key={tpl.id} className="bg-white border border-gray-200 p-5 rounded-xl shadow-sm hover:shadow-md transition-shadow flex flex-col">
            <div className="flex justify-between items-start gap-2 mb-2">
              <h4 className="font-bold text-gray-900 leading-snug">{tpl.name}</h4>
              <div className="p-1.5 bg-orange-50 text-orange-600 rounded-lg shrink-0">
                <FileText className="w-4 h-4" />
              </div>
            </div>
            {(tpl.classificationCode || tpl.docTypeInfix) && (
              <div className="flex flex-wrap items-center gap-1.5 mb-2">
                {tpl.classificationCode && (
                  <span className="px-2 py-0.5 rounded bg-orange-50 border border-orange-200 text-orange-800 font-mono text-[11px] font-semibold">
                    {tpl.classificationCode}
                  </span>
                )}
                {tpl.docTypeInfix && (
                  <span className="px-2 py-0.5 rounded bg-gray-100 border border-gray-200 text-gray-700 font-mono text-[11px] font-semibold">
                    {tpl.docTypeInfix}
                  </span>
                )}
              </div>
            )}
            <p className="text-sm text-gray-500 flex-grow mb-4">{tpl.description || 'Template surat resmi sekolah.'}</p>
            <div className="pt-3 border-t border-gray-100 flex justify-between items-center gap-2">
              <span className="text-xs text-gray-400 font-mono line-clamp-1">{tpl.content?.substring(0, 32)}...</span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => handleEditTemplate(tpl)}
                  className="text-orange-600 text-xs font-semibold hover:text-orange-800 inline-flex items-center gap-1"
                >
                  <FileEdit className="w-3.5 h-3.5" /> Edit
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteTemplate(tpl)}
                  className="text-red-500 text-xs font-semibold hover:text-red-700 inline-flex items-center gap-1"
                  title="Hapus Template"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        ))}
        {templates.length === 0 && (
          <div className="md:col-span-2 lg:col-span-3 bg-white border border-dashed border-gray-300 rounded-xl p-8 text-center text-sm text-gray-500">
            Belum ada template surat tersimpan. Tempel tangkapan layar surat (Ctrl+V) atau klik <strong>Auto Template (AI)</strong> untuk membuatnya otomatis!
          </div>
        )}
      </div>
    </div>
  );
}

function LettersPanel() {
  const { activeTenant } = useTenant();
  const { profile } = useAuth();
  const { readiness, syncReadiness } = useOnboarding();
  const tenantId = activeTenant?.id || 'default';
  const [letters, setLetters] = useState<any[]>([]);
  const [templates, setTemplates] = useState<any[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [showNumberingSettings, setShowNumberingSettings] = useState(false);
  const [letterhead, setLetterhead] = useState<SchoolLetterheadInfo>({
    schoolName: activeTenant?.name || 'SEKOLAH',
    logoUrl: '/logo.png',
  });
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [isSubmittingLetter, setIsSubmittingLetter] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterClassCode, setFilterClassCode] = useState('ALL');

  // Relational School Recipients (Students + Linked Parents + Teachers/Staff)
  const [studentRecipients, setStudentRecipients] = useState<MailMergeRecipient[]>([]);
  const [teacherRecipients, setTeacherRecipients] = useState<MailMergeRecipient[]>([]);
  const [loadingRecipients, setLoadingRecipients] = useState(false);

  // Mail Merge & Batch Print Form State
  const [recipientMode, setRecipientMode] = useState<MailMergeRecipientMode>('single_manual');
  const [studentBatchScope, setStudentBatchScope] = useState<'all' | 'by_class' | 'selected'>('all');
  const [selectedClasses, setSelectedClasses] = useState<string[]>([]);
  const [selectedStudentUids, setSelectedStudentUids] = useState<string[]>([]);
  const [studentPickerQuery, setStudentPickerQuery] = useState('');
  const [studentTujuanStyle, setStudentTujuanStyle] = useState<MailMergeTujuanStyle>('parent_of_student');

  const [teacherBatchScope, setTeacherBatchScope] = useState<'all' | 'selected'>('all');
  const [selectedTeacherUids, setSelectedTeacherUids] = useState<string[]>([]);
  const [teacherPickerQuery, setTeacherPickerQuery] = useState('');

  const [singleQuickPickUid, setSingleQuickPickUid] = useState('');
  const [singleQuickPickType, setSingleQuickPickType] = useState<'student' | 'teacher' | ''>('');
  const [batchNumberingPolicy, setBatchNumberingPolicy] = useState<BatchNumberingPolicy>('shared_single');

  // Batch Archive Inspection & Individual Reprint Modal
  const [inspectBatchLetter, setInspectBatchLetter] = useState<any | null>(null);
  const [inspectBatchQuery, setInspectBatchQuery] = useState('');
  const [inspectBatchClass, setInspectBatchClass] = useState('ALL');
  const [draftLetterPreview, setDraftLetterPreview] = useState<{
    items: Array<{ nomor: string; title: string; tujuan: string; content: string; issuedDate: string }>;
    pendingAutoDownload: boolean | null;
    activeIndex: number;
  } | null>(null);

  // Unified Permendagri 83/2022 Numbering State
  const [numberingConfig, setNumberingConfig] = useState<SchoolLetterNumberingConfig | null>(null);
  const [unifiedNextSeq, setUnifiedNextSeq] = useState<number>(1);
  const [cfgShortCode, setCfgShortCode] = useState('');
  const [cfgLastSeq, setCfgLastSeq] = useState<number>(0);
  const [customCodeInput, setCustomCodeInput] = useState('');
  const [customTitleInput, setCustomTitleInput] = useState('');
  const [customExampleInput, setCustomExampleInput] = useState('');
  const [savingNumberingCfg, setSavingNumberingCfg] = useState(false);
  const [numberingNotice, setNumberingNotice] = useState('');

  const [selectedTemplate, setSelectedTemplate] = useState<any>(null);

  const [letterData, setLetterData] = useState<{
    tujuan: string;
    nomor: string;
    classificationCode: string;
    docTypeInfix: string;
    issuedDate: string;
    variables: Record<string, string>;
  }>({
    tujuan: '',
    nomor: '',
    classificationCode: '400.3.8',
    docTypeInfix: 'SU',
    issuedDate: new Date().toISOString().slice(0, 10),
    variables: {},
  });

  const permendagriCatalog = React.useMemo(
    () =>
      getPermendagri83Catalog(
        letterhead.jenjang,
        letterhead.schoolName || activeTenant?.name,
        numberingConfig?.customClassifications || []
      ),
    [letterhead.jenjang, letterhead.schoolName, activeTenant?.name, numberingConfig?.customClassifications]
  );

  const effectiveShortCode =
    numberingConfig?.schoolShortCode ||
    deriveSchoolShortCode(letterhead.schoolName || activeTenant?.name);

  const studentClasses = React.useMemo(() => {
    const set = new Set<string>();
    studentRecipients.forEach((s) => {
      if (s.className) set.add(s.className);
    });
    return sortClassNames(Array.from(set));
  }, [studentRecipients]);

  const fetchRelationalRecipients = async () => {
    setLoadingRecipients(true);
    try {
      const [usersSnap, relSnap, parentsSnap] = await Promise.all([
        getDocs(collection(db, 'users')).catch(() => null),
        getDocs(collection(db, 'parent_student_relations')).catch(() => null),
        getDocs(collection(db, 'parents')).catch(() => null),
      ]);

      const rawUsers = usersSnap
        ? usersSnap.docs
            .map((d) => ({ id: d.id, uid: d.id, ...(d.data() as any) }))
            .filter((u) => !tenantId || tenantId === 'default' || !u.tenantId || u.tenantId === tenantId)
        : [];

      const parentNameById = new Map<string, string>();
      if (parentsSnap) {
        parentsSnap.docs.forEach((d) => {
          const data = d.data() as any;
          const pname = String(data.fullName || data.name || '').trim();
          if (pname) {
            parentNameById.set(d.id, pname);
            if (data.userId) parentNameById.set(String(data.userId), pname);
          }
        });
      }
      rawUsers.forEach((u) => {
        if (u.role === 'parent') {
          const pname = String(u.name || u.displayName || '').trim();
          if (pname) parentNameById.set(String(u.uid || u.id), pname);
        }
      });

      const linkedParentByStudentId = new Map<string, string>();
      if (relSnap) {
        relSnap.docs.forEach((d) => {
          const rel = d.data() as any;
          const sid = String(rel.studentId || rel.studentUid || '');
          const pid = String(rel.parentId || rel.parentUid || '');
          const pname = parentNameById.get(pid);
          if (sid && pname && !linkedParentByStudentId.has(sid)) {
            linkedParentByStudentId.set(sid, pname);
          }
        });
      }

      const staffRoles = new Set([
        'teacher',
        'curriculum',
        'tu',
        'bendahara',
        'admin',
        'admission_staff',
      ]);

      const students = rawUsers
        .filter((u) => u.role === 'student')
        .map((u) =>
          normalizeUserDocToMailMergeRecipient(
            u,
            'student',
            linkedParentByStudentId.get(String(u.uid || u.id))
          )
        )
        .sort((a, b) => {
          const clsCmp = compareClassName(a.className, b.className, 'asc');
          if (clsCmp !== 0) return clsCmp;
          return comparePersonName(a.name, b.name, 'asc');
        });

      const teachers = rawUsers
        .filter((u) => {
          if (isPlatformStaffUser(u)) return false;
          const status = String(u.status || 'active').trim().toLowerCase();
          if (status === 'suspended' || status === 'disabled' || status === 'graduated') return false;
          const primaryRole = String(u.role || '').trim();
          if (primaryRole === 'super_admin' || primaryRole === 'school_admin') return false;
          return staffRoles.has(primaryRole);
        })
        .map((u) => normalizeUserDocToMailMergeRecipient(u, 'teacher'))
        .sort((a, b) => comparePersonName(a.name, b.name, 'asc'));

      setStudentRecipients(students);
      setTeacherRecipients(teachers);
    } catch (err) {
      console.error('Failed loading relational recipients:', err);
    } finally {
      setLoadingRecipients(false);
    }
  };

  const refreshUnifiedSequence = async (lhOverride?: SchoolLetterheadInfo) => {
    const yearStr = String(new Date().getFullYear());
    const seqRes = await computeUnifiedNextSequence(
      tenantId,
      yearStr,
      lhOverride?.schoolName || activeTenant?.name
    );
    setNumberingConfig(seqRes.config);
    setUnifiedNextSeq(seqRes.nextSeq);
    setCfgShortCode(seqRes.config.schoolShortCode || deriveSchoolShortCode(lhOverride?.schoolName || activeTenant?.name));
    setCfgLastSeq(seqRes.lastSeq);

    const catalog = getPermendagri83Catalog(
      lhOverride?.jenjang || letterhead.jenjang,
      lhOverride?.schoolName || letterhead.schoolName || activeTenant?.name,
      seqRes.config.customClassifications || []
    );
    const defaultCode = catalog[0]?.code || '400.3.8';
    setLetterData((prev) => {
      const activeCode = prev.classificationCode && catalog.some((c) => c.code === prev.classificationCode)
        ? prev.classificationCode
        : defaultCode;
      const activeInfix = prev.docTypeInfix || 'SU';
      const activeDate = prev.issuedDate || new Date().toISOString().slice(0, 10);
      return {
        ...prev,
        classificationCode: activeCode,
        docTypeInfix: activeInfix,
        issuedDate: activeDate,
        nomor: formatPermendagri83DocNumber({
          classificationCode: activeCode,
          sequenceNumber: seqRes.nextSeq,
          infix: activeInfix,
          schoolShortCode: seqRes.config.schoolShortCode || deriveSchoolShortCode(lhOverride?.schoolName || activeTenant?.name),
          issuedDate: activeDate,
        }),
      };
    });
  };

  useEffect(() => {
    fetchLetters();
    fetchTemplates();
    void fetchRelationalRecipients();
    loadSchoolLetterhead(tenantId, activeTenant?.name).then((lh) => {
      setLetterhead(lh);
      void refreshUnifiedSequence(lh);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId, activeTenant?.name]);

  const handleDownloadLetterPdf = async (letter: any) => {
    setDownloadingId(letter.id || 'dl');
    try {
      if (letter.isBatch && Array.isArray(letter.batchItems) && letter.batchItems.length > 0) {
        const docs = letter.batchItems.map((item: MailMergeLetterItem) => ({
          nomor: item.nomor,
          title: letter.title,
          tujuan: item.tujuan,
          content: item.content,
          issuedDate: letter.issuedDate,
          createdAt: letter.createdAt,
        }));
        await downloadBatchOfficialLettersPdf(docs, letterhead, letter.title);
      } else {
        await downloadOfficialLetterPdf(letter, letterhead);
      }
    } catch (err) {
      console.error('Failed downloading letter PDF:', err);
      alert('Gagal membuat PDF surat resmi.');
    } finally {
      setDownloadingId(null);
    }
  };

  const handleDownloadSingleBatchItemPdf = async (parentLetter: any, item: MailMergeLetterItem) => {
    const key = `${parentLetter.id}_${item.recipientUid}_${item.sequenceNumber}`;
    setDownloadingId(key);
    try {
      await downloadOfficialLetterPdf(
        {
          nomor: item.nomor,
          title: `${parentLetter.title} - ${item.recipientName}`,
          tujuan: item.tujuan,
          content: item.content,
          issuedDate: parentLetter.issuedDate,
          createdAt: parentLetter.createdAt,
        },
        letterhead
      );
    } catch (err) {
      console.error('Failed downloading individual letter PDF:', err);
      alert('Gagal mencetak PDF satuan.');
    } finally {
      setDownloadingId(null);
    }
  };

  const fetchLetters = async () => {
    try {
      const q = query(collection(db, 'letters'), orderBy('createdAt', 'desc'));
      const snap = await getDocs(q);
      const rows = snap.docs
        .map((d) => ({ id: d.id, ...(d.data() as any) }))
        .filter((row) => !tenantId || tenantId === 'default' || !row.tenantId || row.tenantId === tenantId);
      setLetters(rows);
    } catch (error) {
      console.error(error);
      setLetters([]);
    }
  };

  const fetchTemplates = async () => {
    try {
      const q = query(collection(db, 'letter_templates'));
      const snap = await getDocs(q);
      const rows = snap.docs
        .map((d) => ({ id: d.id, ...(d.data() as any) }))
        .filter((row) => !tenantId || tenantId === 'default' || !row.tenantId || row.tenantId === tenantId);
      setTemplates(rows);
      const cachedChecklistCount = readiness?.items?.find((i) => i.id === 'letter_templates')?.count;
      if (typeof cachedChecklistCount === 'number' && cachedChecklistCount !== rows.length) {
        void syncReadiness();
      }
    } catch (error) {
      console.error(error);
      setTemplates([]);
    }
  };

  const updateAutoLetterNumber = (nextCode: string, nextInfix: string, nextDate: string) => {
    setBatchNumberingPolicy(resolveDefaultBatchNumberingPolicy(nextInfix));
    setLetterData((prev) => ({
      ...prev,
      classificationCode: nextCode,
      docTypeInfix: nextInfix,
      issuedDate: nextDate,
      nomor: formatPermendagri83DocNumber({
        classificationCode: nextCode,
        sequenceNumber: unifiedNextSeq,
        infix: nextInfix,
        schoolShortCode: effectiveShortCode,
        issuedDate: nextDate,
      }),
    }));
  };

  const handleSelectTemplate = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const tpl = templates.find(t => t.id === e.target.value);
    setSelectedTemplate(tpl || null);
    
    if (tpl && tpl.content) {
      const matches = tpl.content.match(/\{\{([^}]+)\}\}/g) || [];
      const vars: Record<string, string> = {};
      matches.forEach((m: string) => {
        const cleanName = m.replace(/[{}]/g, '');
        vars[cleanName] = '';
      });

      // Auto-populate DB fields if user already picked a single recipient from DB
      if (recipientMode === 'single_manual' && singleQuickPickUid) {
        const found =
          singleQuickPickType === 'student'
            ? studentRecipients.find((s) => s.uid === singleQuickPickUid)
            : teacherRecipients.find((t) => t.uid === singleQuickPickUid);
        if (found) {
          Object.keys(vars).forEach((k) => {
            const resolved = resolveRecipientVariableValue(k, found);
            if (resolved !== null) vars[k] = resolved;
          });
        }
      }

      // Use saved template Permendagri 83 classification & infix first; fallback to template name heuristic
      const tplName = String(tpl.name || '').toLowerCase();
      let suggestedInfix = tpl.docTypeInfix || letterData.docTypeInfix;
      if (!tpl.docTypeInfix) {
        if (tplName.includes('undangan')) suggestedInfix = 'UND';
        else if (tplName.includes('keterangan')) suggestedInfix = 'SKET';
        else if (tplName.includes('tugas')) suggestedInfix = 'ST';
        else if (tplName.includes('edaran')) suggestedInfix = 'SE';
        else if (tplName.includes('keputusan') || tplName.startsWith('sk ')) suggestedInfix = 'SK';
        else if (tplName.includes('permohonan') || tplName.includes('pengantar')) suggestedInfix = 'SP';
      }
      const suggestedCode = tpl.classificationCode || letterData.classificationCode;

      setBatchNumberingPolicy(resolveDefaultBatchNumberingPolicy(suggestedInfix));
      setLetterData((prev) => ({
        ...prev,
        classificationCode: suggestedCode,
        docTypeInfix: suggestedInfix,
        nomor: formatPermendagri83DocNumber({
          classificationCode: suggestedCode,
          sequenceNumber: unifiedNextSeq,
          infix: suggestedInfix,
          schoolShortCode: effectiveShortCode,
          issuedDate: prev.issuedDate,
        }),
        variables: vars,
      }));
    }
  };

  const handleSingleQuickPickChange = (val: string) => {
    if (!val) {
      setSingleQuickPickUid('');
      setSingleQuickPickType('');
      return;
    }
    const [kind, uid] = val.split('::');
    const recipient =
      kind === 'student'
        ? studentRecipients.find((s) => s.uid === uid)
        : teacherRecipients.find((t) => t.uid === uid);
    if (!recipient) return;

    setSingleQuickPickUid(uid);
    setSingleQuickPickType(kind === 'student' ? 'student' : 'teacher');

    const tujuanLine = formatRecipientTujuanLine(
      recipient,
      kind === 'student' ? 'parent_of_student' : 'teacher_direct'
    );
    setLetterData((prev) => {
      const nextVars = { ...prev.variables };
      Object.keys(nextVars).forEach((k) => {
        const autoVal = resolveRecipientVariableValue(k, recipient);
        if (autoVal !== null) nextVars[k] = autoVal;
      });
      return {
        ...prev,
        tujuan: tujuanLine,
        variables: nextVars,
      };
    });
  };

  // Resolve target recipients list for batch modes
  const resolvedBatchRecipients = React.useMemo<MailMergeRecipient[]>(() => {
    if (recipientMode === 'students_batch') {
      if (studentBatchScope === 'all') return studentRecipients;
      if (studentBatchScope === 'by_class') {
        const clsSet = new Set(selectedClasses);
        return studentRecipients.filter((s) => s.className && clsSet.has(s.className));
      }
      const uidSet = new Set(selectedStudentUids);
      return studentRecipients.filter((s) => uidSet.has(s.uid));
    }
    if (recipientMode === 'teachers_batch') {
      if (teacherBatchScope === 'all') return teacherRecipients;
      const uidSet = new Set(selectedTeacherUids);
      return teacherRecipients.filter((t) => uidSet.has(t.uid));
    }
    return [];
  }, [
    recipientMode,
    studentBatchScope,
    selectedClasses,
    selectedStudentUids,
    studentRecipients,
    teacherBatchScope,
    selectedTeacherUids,
    teacherRecipients,
  ]);

  const batchRecipientType: 'student' | 'teacher' =
    recipientMode === 'teachers_batch' ? 'teacher' : 'student';

  const activeTujuanStyle: MailMergeTujuanStyle =
    recipientMode === 'teachers_batch' ? 'teacher_direct' : studentTujuanStyle;

  const { autoBoundVarKeys, sharedVarKeys } = React.useMemo(() => {
    const allKeys = Object.keys(letterData.variables || {});
    if (recipientMode === 'single_manual') {
      return { autoBoundVarKeys: [] as string[], sharedVarKeys: allKeys };
    }
    const autoKeys: string[] = [];
    const manualKeys: string[] = [];
    allKeys.forEach((k) => {
      if (isDatabaseBoundVariable(k, batchRecipientType)) {
        autoKeys.push(k);
      } else {
        manualKeys.push(k);
      }
    });
    return { autoBoundVarKeys: autoKeys, sharedVarKeys: manualKeys };
  }, [letterData.variables, recipientMode, batchRecipientType]);

  // Live Mail Merge preview (computed safely for instant feedback)
  const liveBatchPreview = React.useMemo(() => {
    if (recipientMode === 'single_manual' || !selectedTemplate || resolvedBatchRecipients.length === 0) {
      return null;
    }
    const docYear = String(letterData.issuedDate || '').slice(0, 4) || String(new Date().getFullYear());
    const startSeq =
      extractSequenceFromDocNumber(letterData.nomor, docYear) || unifiedNextSeq;
    return buildMailMergeBatchItems({
      templateContent: selectedTemplate.content || '',
      sharedVariables: letterData.variables,
      recipients: resolvedBatchRecipients,
      tujuanStyle: activeTujuanStyle,
      numberingPolicy: batchNumberingPolicy,
      classificationCode: letterData.classificationCode,
      docTypeInfix: letterData.docTypeInfix,
      schoolShortCode: effectiveShortCode,
      issuedDate: letterData.issuedDate,
      startSequenceNumber: startSeq,
      customSingleDocNumber: batchNumberingPolicy === 'shared_single' ? letterData.nomor : undefined,
    });
  }, [
    recipientMode,
    selectedTemplate,
    resolvedBatchRecipients,
    letterData.issuedDate,
    letterData.nomor,
    letterData.variables,
    letterData.classificationCode,
    letterData.docTypeInfix,
    unifiedNextSeq,
    activeTujuanStyle,
    batchNumberingPolicy,
    effectiveShortCode,
  ]);

  const buildBatchSummaryLabel = () => {
    const count = resolvedBatchRecipients.length;
    if (recipientMode === 'students_batch') {
      const targetWord = studentTujuanStyle === 'parent_of_student' ? 'Orang Tua/Wali' : 'Siswa';
      if (studentBatchScope === 'all') return `Seluruh ${targetWord} (${count} Penerima)`;
      if (studentBatchScope === 'by_class') {
        const clsText = selectedClasses.slice(0, 3).join(', ') + (selectedClasses.length > 3 ? ` +${selectedClasses.length - 3}` : '');
        return `${targetWord} Kelas ${clsText} (${count} Penerima)`;
      }
      return `${targetWord} Terpilih (${count} Penerima)`;
    }
    if (teacherBatchScope === 'all') return `Seluruh Guru & Staf (${count} Penerima)`;
    return `Guru & Staf Terpilih (${count} Penerima)`;
  };

  const openLetterDraftPreview = (pendingAutoDownload: boolean | null) => {
    if (!selectedTemplate) return;
    if (recipientMode === 'single_manual') {
      if (!letterData.tujuan.trim()) {
        alert('Mohon isi Tujuan Surat terlebih dahulu.');
        return;
      }
      let generatedContent = selectedTemplate.content;
      Object.entries(letterData.variables).forEach(([key, val]) => {
        const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        generatedContent = generatedContent.replace(new RegExp(`\\{\\{${escapedKey}\\}\\}`, 'g'), val);
      });
      setDraftLetterPreview({
        items: [
          {
            nomor: letterData.nomor.trim() || '-',
            title: selectedTemplate.name,
            tujuan: letterData.tujuan.trim(),
            content: generatedContent,
            issuedDate: letterData.issuedDate,
          },
        ],
        pendingAutoDownload,
        activeIndex: 0,
      });
      return;
    }

    if (!liveBatchPreview || liveBatchPreview.items.length === 0) {
      alert('Pilih minimal 1 penerima surat massal terlebih dahulu.');
      return;
    }
    setDraftLetterPreview({
      items: liveBatchPreview.items.map((item) => ({
        nomor: item.nomor,
        title: selectedTemplate.name,
        tujuan: item.tujuan,
        content: item.content,
        issuedDate: letterData.issuedDate,
      })),
      pendingAutoDownload,
      activeIndex: 0,
    });
  };

  const generateLetter = async (autoDownloadPdf = false) => {
    if (!selectedTemplate) return;
    setIsSubmittingLetter(true);

    try {
      const docYear = String(letterData.issuedDate || '').slice(0, 4) || String(new Date().getFullYear());

      // Mode 1: Single / External Letter
      if (recipientMode === 'single_manual') {
        if (!letterData.tujuan.trim()) return;
        let generatedContent = selectedTemplate.content;
        Object.entries(letterData.variables).forEach(([key, val]) => {
          const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          generatedContent = generatedContent.replace(new RegExp(`\\{\\{${escapedKey}\\}\\}`, 'g'), val);
        });

        const usedSeq =
          extractSequenceFromDocNumber(letterData.nomor, docYear) || unifiedNextSeq;

        const savedPayload = {
          tenantId,
          isBatch: false,
          batchMode: 'single_manual',
          recipientUid: singleQuickPickUid || null,
          recipientType: singleQuickPickType || null,
          nomor: letterData.nomor.trim(),
          classificationCode: letterData.classificationCode,
          docTypeInfix: letterData.docTypeInfix,
          sequenceNumber: usedSeq,
          calendarYear: docYear,
          issuedDate: letterData.issuedDate,
          title: selectedTemplate.name,
          tujuan: letterData.tujuan.trim(),
          content: generatedContent,
          createdAt: serverTimestamp(),
        };

        await addDoc(collection(db, 'letters'), savedPayload);
        await commitContinuousSequenceUsed(tenantId, docYear, usedSeq, profile?.name || 'Tata Usaha');

        if (autoDownloadPdf) {
          await downloadOfficialLetterPdf(
            {
              nomor: savedPayload.nomor,
              title: savedPayload.title,
              tujuan: savedPayload.tujuan,
              content: savedPayload.content,
              issuedDate: savedPayload.issuedDate,
            },
            letterhead
          );
        }

        setDraftLetterPreview(null);
        setShowForm(false);
        setSelectedTemplate(null);
        setSingleQuickPickUid('');
        setSingleQuickPickType('');
        setLetterData((prev) => ({ ...prev, tujuan: '', variables: {} }));
        await fetchLetters();
        await refreshUnifiedSequence();
        return;
      }

      // Mode 2 & 3: Relational Multi-Recipient Mail Merge Batch (Students/Parents or Teachers/Staff)
      if (!liveBatchPreview || liveBatchPreview.items.length === 0) {
        alert('Pilih minimal 1 penerima terlebih dahulu.');
        return;
      }

      const recipientSummary = buildBatchSummaryLabel();
      const startSeq =
        extractSequenceFromDocNumber(letterData.nomor, docYear) || unifiedNextSeq;

      const batchPayload = {
        tenantId,
        isBatch: true,
        batchMode: recipientMode,
        numberingPolicy: batchNumberingPolicy,
        tujuanStyle: activeTujuanStyle,
        recipientCount: liveBatchPreview.items.length,
        recipientSummary,
        nomor: liveBatchPreview.numberRangeLabel,
        classificationCode: letterData.classificationCode,
        docTypeInfix: letterData.docTypeInfix,
        startSequenceNumber: startSeq,
        sequenceNumber: liveBatchPreview.highestSequenceUsed,
        calendarYear: docYear,
        issuedDate: letterData.issuedDate,
        title: selectedTemplate.name,
        tujuan: recipientSummary,
        content: liveBatchPreview.items[0]?.content || selectedTemplate.content,
        batchItems: liveBatchPreview.items,
        createdAt: serverTimestamp(),
      };

      await addDoc(collection(db, 'letters'), batchPayload);
      await commitContinuousSequenceUsed(
        tenantId,
        docYear,
        liveBatchPreview.highestSequenceUsed,
        profile?.name || 'Tata Usaha'
      );

      if (autoDownloadPdf) {
        const pdfDocs = liveBatchPreview.items.map((item) => ({
          nomor: item.nomor,
          title: selectedTemplate.name,
          tujuan: item.tujuan,
          content: item.content,
          issuedDate: letterData.issuedDate,
        }));
        await downloadBatchOfficialLettersPdf(pdfDocs, letterhead, selectedTemplate.name);
      }

      setNumberingNotice(
        `Berhasil menerbitkan paket surat massal "${selectedTemplate.name}" untuk ${liveBatchPreview.items.length} penerima (${liveBatchPreview.numberRangeLabel}).`
      );
      window.setTimeout(() => setNumberingNotice(''), 6000);

      setDraftLetterPreview(null);
      setShowForm(false);
      setSelectedTemplate(null);
      setSelectedClasses([]);
      setSelectedStudentUids([]);
      setSelectedTeacherUids([]);
      setLetterData((prev) => ({ ...prev, tujuan: '', variables: {} }));
      await fetchLetters();
      await refreshUnifiedSequence();
    } catch (error) {
      console.error(error);
      alert('Gagal menerbitkan surat. Silakan coba lagi.');
    } finally {
      setIsSubmittingLetter(false);
    }
  };

  const handleSaveNumberingSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingNumberingCfg(true);
    try {
      const currentYear = String(new Date().getFullYear());
      await saveSchoolNumberingConfig(
        tenantId,
        {
          schoolShortCode: cfgShortCode,
          yearCounters: { [currentYear]: Math.max(0, Math.floor(Number(cfgLastSeq) || 0)) },
        },
        profile?.name || 'Tata Usaha'
      );
      await refreshUnifiedSequence();
      setNumberingNotice('Pengaturan kode instansi & nomor urut Permendagri 83/2022 berhasil disimpan.');
      window.setTimeout(() => setNumberingNotice(''), 4000);
    } catch (err) {
      console.error(err);
      alert('Gagal menyimpan pengaturan penomoran surat.');
    } finally {
      setSavingNumberingCfg(false);
    }
  };

  const handleAddCustomClassification = async () => {
    const code = customCodeInput.trim();
    const title = customTitleInput.trim();
    if (!code || !title) {
      alert('Isi Kode dan Uraian Urusan terlebih dahulu.');
      return;
    }
    const existing = numberingConfig?.customClassifications || [];
    const nextList: Permendagri83ClassificationItem[] = [
      ...existing.filter((c) => c.code !== code),
      { code, title, example: customExampleInput.trim(), group: 'kustom' },
    ];
    setSavingNumberingCfg(true);
    try {
      await saveSchoolNumberingConfig(
        tenantId,
        { customClassifications: nextList },
        profile?.name || 'Tata Usaha'
      );
      setCustomCodeInput('');
      setCustomTitleInput('');
      setCustomExampleInput('');
      await refreshUnifiedSequence();
      setNumberingNotice(`Kode kustom "${code} — ${title}" berhasil ditambahkan.`);
      window.setTimeout(() => setNumberingNotice(''), 4000);
    } catch (err) {
      console.error(err);
      alert('Gagal menambah kode klasifikasi kustom.');
    } finally {
      setSavingNumberingCfg(false);
    }
  };

  const filteredLetters = letters.filter((letter) => {
    if (filterClassCode !== 'ALL') {
      const rowCode = String(letter.classificationCode || String(letter.nomor || '').split('/')[0] || '').trim();
      if (rowCode !== filterClassCode) return false;
    }
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    const batchNames = Array.isArray(letter.batchItems)
      ? letter.batchItems.map((it: MailMergeLetterItem) => `${it.recipientName} ${it.nomor}`).join(' ')
      : '';
    return [letter.nomor, letter.title, letter.tujuan, letter.classificationCode, letter.docTypeInfix, batchNames]
      .join(' ')
      .toLowerCase()
      .includes(q);
  });

  const handleExportAgendaCsv = () => {
    const rows: Array<Record<string, any>> = [];
    let rowNo = 1;
    filteredLetters.forEach((l) => {
      const tgl =
        l.issuedDate ||
        new Date(l.createdAt?.seconds ? l.createdAt.toDate() : l.date || Date.now()).toLocaleDateString('id-ID');
      const kode = l.classificationCode || String(l.nomor || '').split('/')[0] || '-';
      if (
        l.isBatch &&
        l.numberingPolicy === 'sequential_per_recipient' &&
        Array.isArray(l.batchItems) &&
        l.batchItems.length > 0
      ) {
        l.batchItems.forEach((item: MailMergeLetterItem) => {
          rows.push({
            No: rowNo++,
            Tanggal: tgl,
            Nomor_Surat: item.nomor || '-',
            Kode_Klasifikasi: kode,
            Sisipan_Jenis: l.docTypeInfix || '-',
            Perihal: l.title || '-',
            Tujuan: item.tujuan || item.recipientName || '-',
            Mode_Surat: 'Massal (Urut Berjalan)',
            Jumlah_Penerima: 1,
          });
        });
      } else {
        rows.push({
          No: rowNo++,
          Tanggal: tgl,
          Nomor_Surat: l.nomor || '-',
          Kode_Klasifikasi: kode,
          Sisipan_Jenis: l.docTypeInfix || '-',
          Perihal: l.title || '-',
          Tujuan: l.tujuan || '-',
          Mode_Surat: l.isBatch ? 'Massal (1 Nomor Bersama)' : 'Perorangan',
          Jumlah_Penerima: l.isBatch ? Number(l.recipientCount || l.batchItems?.length || 1) : 1,
        });
      }
    });
    exportToCSV(rows, `Buku_Agenda_Surat_Keluar_${new Date().getFullYear()}`);
  };

  const filteredStudentPickerList = React.useMemo(() => {
    const q = studentPickerQuery.trim().toLowerCase();
    if (!q) return studentRecipients;
    return studentRecipients.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.className || '').toLowerCase().includes(q) ||
        (s.nisn || '').includes(q) ||
        (s.parentName || '').toLowerCase().includes(q)
    );
  }, [studentRecipients, studentPickerQuery]);

  const filteredTeacherPickerList = React.useMemo(() => {
    const q = teacherPickerQuery.trim().toLowerCase();
    if (!q) return teacherRecipients;
    return teacherRecipients.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        (t.nip || '').includes(q) ||
        (t.roleLabel || '').toLowerCase().includes(q)
    );
  }, [teacherRecipients, teacherPickerQuery]);

  const inspectBatchItems: MailMergeLetterItem[] = React.useMemo(() => {
    if (!inspectBatchLetter || !Array.isArray(inspectBatchLetter.batchItems)) return [];
    const q = inspectBatchQuery.trim().toLowerCase();
    return (inspectBatchLetter.batchItems as MailMergeLetterItem[]).filter((item) => {
      if (inspectBatchClass !== 'ALL' && (item.className || '') !== inspectBatchClass) return false;
      if (!q) return true;
      return (
        item.recipientName.toLowerCase().includes(q) ||
        (item.className || '').toLowerCase().includes(q) ||
        item.nomor.toLowerCase().includes(q) ||
        item.tujuan.toLowerCase().includes(q)
      );
    });
  }, [inspectBatchLetter, inspectBatchQuery, inspectBatchClass]);

  const inspectBatchClasses = React.useMemo(() => {
    if (!inspectBatchLetter || !Array.isArray(inspectBatchLetter.batchItems)) return [];
    const set = new Set<string>();
    (inspectBatchLetter.batchItems as MailMergeLetterItem[]).forEach((it) => {
      if (it.className) set.add(it.className);
    });
    return sortClassNames(Array.from(set));
  }, [inspectBatchLetter]);

  const canSubmit =
    !isSubmittingLetter &&
    Boolean(selectedTemplate) &&
    (recipientMode === 'single_manual'
      ? Boolean(letterData.tujuan.trim())
      : resolvedBatchRecipients.length > 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap justify-between items-center gap-3 bg-white p-4 rounded-xl shadow-sm border border-gray-100">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400" />
            <input 
              type="text" 
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Cari nomor, kode, perihal, penerima..." 
              className="pl-9 pr-4 py-2 border border-gray-300 rounded-lg text-sm w-64 focus:outline-none focus:ring-2 focus:ring-orange-500"
            />
          </div>
          <select
            value={filterClassCode}
            onChange={(e) => setFilterClassCode(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-xs font-medium bg-white text-gray-700"
          >
            <option value="ALL">Semua Kode Permendagri 83</option>
            {permendagriCatalog.map((c) => (
              <option key={c.code} value={c.code}>
                {c.code} — {c.title}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowNumberingSettings((v) => !v)}
            className="px-3 py-2 rounded-lg border border-gray-300 bg-white hover:bg-gray-50 text-gray-700 text-xs font-semibold inline-flex items-center gap-1.5"
          >
            <Settings className="w-4 h-4" />
            <span>Acuan Permendagri 83 (#{String(unifiedNextSeq).padStart(3, '0')})</span>
          </button>
          {filteredLetters.length > 0 && (
            <button
              type="button"
              onClick={handleExportAgendaCsv}
              className="px-3 py-2 rounded-lg border border-gray-300 bg-white hover:bg-gray-50 text-gray-700 text-xs font-semibold inline-flex items-center gap-1.5"
            >
              <Download className="w-4 h-4" />
              <span>Ekspor Buku Agenda</span>
            </button>
          )}
          <button 
            onClick={() => {
              const nextOpen = !showForm;
              setShowForm(nextOpen);
              if (nextOpen) {
                void refreshUnifiedSequence();
                if (studentRecipients.length === 0 && teacherRecipients.length === 0) {
                  void fetchRelationalRecipients();
                }
              }
            }}
            className="bg-orange-600 text-white px-4 py-2 rounded-lg text-sm font-medium flex items-center hover:bg-orange-700 transition-colors"
          >
            {showForm ? 'Batal' : <><Mail className="w-4 h-4 mr-1.5" /> Buat Surat Baru</>}
          </button>
        </div>
      </div>

      {numberingNotice && (
        <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-semibold flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{numberingNotice}</span>
        </div>
      )}

      {showNumberingSettings && (
        <div className="bg-white p-5 rounded-xl shadow-sm border border-orange-200 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
            <div>
              <h4 className="font-bold text-gray-900 text-base">
                Acuan Penomoran Surat &amp; SK — Permendagri No. 83 Tahun 2022
              </h4>
              <p className="text-xs text-gray-500 mt-0.5">
                Nomor urut berjalan <strong>kontinu gabungan</strong> untuk seluruh Surat Keluar TU, SK Pembagian Tugas, dan Surat Tugas Kepala Sekolah dalam 1 tahun kalender.
              </p>
            </div>
            <span className="px-3 py-1 rounded-lg bg-orange-50 border border-orange-200 text-xs font-mono font-bold text-orange-800">
              Nomor Berikutnya: #{String(unifiedNextSeq).padStart(3, '0')}
            </span>
          </div>

          <form onSubmit={handleSaveNumberingSettings} className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end text-xs">
            <div>
              <label className="block font-semibold text-gray-700 mb-1">Kode Singkatan Instansi / Sekolah</label>
              <input
                type="text"
                value={cfgShortCode}
                onChange={(e) => setCfgShortCode(e.target.value.toUpperCase())}
                placeholder="Mis. SMAIDIPWA"
                className="w-full border border-gray-300 rounded-lg px-3 py-2 font-mono uppercase"
              />
            </div>
            <div>
              <label className="block font-semibold text-gray-700 mb-1">
                Nomor Urut Terakhir Tahun {new Date().getFullYear()} (Untuk Migrasi)
              </label>
              <input
                type="number"
                min={0}
                value={cfgLastSeq}
                onChange={(e) => setCfgLastSeq(Math.max(0, Number(e.target.value) || 0))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 font-mono"
              />
            </div>
            <div>
              <button
                type="submit"
                disabled={savingNumberingCfg}
                className="w-full bg-orange-600 hover:bg-orange-700 disabled:opacity-50 text-white font-semibold py-2 px-4 rounded-lg"
              >
                {savingNumberingCfg ? 'Menyimpan...' : 'Simpan Pengaturan Nomor'}
              </button>
            </div>
          </form>

          {/* Add Custom Code */}
          <div className="pt-3 border-t border-gray-100 space-y-2 text-xs">
            <div className="font-semibold text-gray-700">Tambah Sub-Kode Kustom Sekolah / Yayasan (Opsional):</div>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
              <input
                type="text"
                value={customCodeInput}
                onChange={(e) => setCustomCodeInput(e.target.value)}
                placeholder="Kode (mis. 400.3.8.9)"
                className="border border-gray-300 rounded-lg px-3 py-1.5 font-mono"
              />
              <input
                type="text"
                value={customTitleInput}
                onChange={(e) => setCustomTitleInput(e.target.value)}
                placeholder="Uraian Urusan (mis. Kepesantrenan)"
                className="border border-gray-300 rounded-lg px-3 py-1.5"
              />
              <input
                type="text"
                value={customExampleInput}
                onChange={(e) => setCustomExampleInput(e.target.value)}
                placeholder="Contoh penerapan singkat..."
                className="border border-gray-300 rounded-lg px-3 py-1.5"
              />
              <button
                type="button"
                onClick={handleAddCustomClassification}
                disabled={savingNumberingCfg}
                className="bg-gray-900 hover:bg-gray-800 text-white font-semibold rounded-lg px-3 py-1.5"
              >
                + Tambah Kode
              </button>
            </div>
          </div>

          {/* Reference Table */}
          <div className="border border-gray-200 rounded-lg overflow-hidden">
            <div className="max-h-56 overflow-y-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-gray-50 border-b border-gray-200 sticky top-0">
                  <tr>
                    <th className="px-3 py-2 font-semibold text-gray-600 w-28">Kode</th>
                    <th className="px-3 py-2 font-semibold text-gray-600 w-52">Uraian Urusan</th>
                    <th className="px-3 py-2 font-semibold text-gray-600">Contoh Penerapan</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {permendagriCatalog.map((item) => (
                    <tr key={item.code} className="hover:bg-gray-50">
                      <td className="px-3 py-1.5 font-mono font-semibold text-gray-900">{item.code}</td>
                      <td className="px-3 py-1.5 font-medium text-gray-800">{item.title}</td>
                      <td className="px-3 py-1.5 text-gray-600">{item.example}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {showForm && (
        <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-3">
            <div>
              <h4 className="font-bold text-gray-900 text-lg">Buat Surat Keluar &amp; Sesi Cetak Massal (A4)</h4>
              <p className="text-xs text-gray-500 mt-0.5">
                Terhubung langsung ke database Siswa, Orang Tua/Wali, Kelas, dan Guru — penomoran Permendagri 83/2022 kontinu otomatis.
              </p>
            </div>
            <span className="text-xs font-mono font-semibold text-orange-700 bg-orange-50 border border-orange-200 px-2.5 py-1 rounded-lg">
              No. Urut Kontinu: #{String(unifiedNextSeq).padStart(3, '0')}
            </span>
          </div>

          {/* 3-Mode Recipient Switcher */}
          <div>
            <label className="block text-xs font-semibold text-gray-600 uppercase tracking-wide mb-2">
              Mode Penerima Surat
            </label>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
              <button
                type="button"
                onClick={() => setRecipientMode('single_manual')}
                className={`p-3 rounded-xl border text-left transition-all flex items-start gap-2.5 ${
                  recipientMode === 'single_manual'
                    ? 'border-orange-500 bg-orange-50/70 ring-1 ring-orange-500'
                    : 'border-gray-200 hover:border-gray-300 bg-white'
                }`}
              >
                <User className={`w-5 h-5 mt-0.5 shrink-0 ${recipientMode === 'single_manual' ? 'text-orange-600' : 'text-gray-400'}`} />
                <div>
                  <div className="text-sm font-bold text-gray-900">Perorangan / Eksternal</div>
                  <div className="text-xs text-gray-500">1 surat (ketik manual atau pilih cepat 1 siswa/guru).</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setRecipientMode('students_batch')}
                className={`p-3 rounded-xl border text-left transition-all flex items-start gap-2.5 ${
                  recipientMode === 'students_batch'
                    ? 'border-orange-500 bg-orange-50/70 ring-1 ring-orange-500'
                    : 'border-gray-200 hover:border-gray-300 bg-white'
                }`}
              >
                <Users className={`w-5 h-5 mt-0.5 shrink-0 ${recipientMode === 'students_batch' ? 'text-orange-600' : 'text-gray-400'}`} />
                <div>
                  <div className="text-sm font-bold text-gray-900">
                    Massal Siswa / Orang Tua
                    <span className="ml-1.5 text-[11px] font-semibold px-1.5 py-0.5 rounded bg-gray-100 text-gray-700">
                      {studentRecipients.length}
                    </span>
                  </div>
                  <div className="text-xs text-gray-500">Undangan raport, panggilan ortu, SKET PIP per kelas/semua.</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setRecipientMode('teachers_batch')}
                className={`p-3 rounded-xl border text-left transition-all flex items-start gap-2.5 ${
                  recipientMode === 'teachers_batch'
                    ? 'border-orange-500 bg-orange-50/70 ring-1 ring-orange-500'
                    : 'border-gray-200 hover:border-gray-300 bg-white'
                }`}
              >
                <Layers className={`w-5 h-5 mt-0.5 shrink-0 ${recipientMode === 'teachers_batch' ? 'text-orange-600' : 'text-gray-400'}`} />
                <div>
                  <div className="text-sm font-bold text-gray-900">
                    Massal Guru &amp; Staf (PTK)
                    <span className="ml-1.5 text-[11px] font-semibold px-1.5 py-0.5 rounded bg-gray-100 text-gray-700">
                      {teacherRecipients.length}
                    </span>
                  </div>
                  <div className="text-xs text-gray-500">Undangan rapat dewan guru, surat tugas kolektif.</div>
                </div>
              </button>
            </div>
          </div>

          {/* Core Template & Permendagri 83 Metadata */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Pilih Template Surat *</label>
              <select 
                value={selectedTemplate?.id || ''}
                onChange={handleSelectTemplate}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-orange-500 focus:border-orange-500 outline-none bg-white"
              >
                <option value="">-- Pilih Template --</option>
                {templates.map(t => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Tanggal Surat</label>
              <input
                type="date"
                value={letterData.issuedDate}
                onChange={(e) =>
                  updateAutoLetterNumber(
                    letterData.classificationCode,
                    letterData.docTypeInfix,
                    e.target.value
                  )
                }
                className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-orange-500 focus:border-orange-500 outline-none"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Klasifikasi Arsip (Permendagri 83/2022)
              </label>
              <select
                value={letterData.classificationCode}
                onChange={(e) =>
                  updateAutoLetterNumber(
                    e.target.value,
                    letterData.docTypeInfix,
                    letterData.issuedDate
                  )
                }
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-orange-500 focus:border-orange-500 outline-none bg-white"
              >
                {permendagriCatalog.map((item) => (
                  <option key={item.code} value={item.code}>
                    {item.code} — {item.title}
                  </option>
                ))}
              </select>
              {(() => {
                const chosen = permendagriCatalog.find((c) => c.code === letterData.classificationCode);
                return chosen?.example ? (
                  <p className="text-xs text-gray-500 mt-1">{chosen.example}</p>
                ) : null;
              })()}
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Sisipan Jenis Surat</label>
              <select
                value={letterData.docTypeInfix}
                onChange={(e) =>
                  updateAutoLetterNumber(
                    letterData.classificationCode,
                    e.target.value,
                    letterData.issuedDate
                  )
                }
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-orange-500 focus:border-orange-500 outline-none bg-white font-mono"
              >
                {DOC_TYPE_INFIX_OPTIONS.map((opt) => (
                  <option key={opt.code} value={opt.code}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            {/* Single mode fields */}
            {recipientMode === 'single_manual' && (
              <>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Nomor Surat (Otomatis Kontinu)</label>
                  <input 
                    type="text" 
                    value={letterData.nomor}
                    onChange={e => setLetterData({...letterData, nomor: e.target.value})}
                    placeholder="400.3.8/001/SU/SMAIDIPWA/XII/2026"
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 font-mono text-sm focus:ring-orange-500 focus:border-orange-500 outline-none"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">
                    Isi Cepat dari Database Sekolah (Opsional)
                  </label>
                  <select
                    value={singleQuickPickUid ? `${singleQuickPickType}::${singleQuickPickUid}` : ''}
                    onChange={(e) => handleSingleQuickPickChange(e.target.value)}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:ring-orange-500 focus:border-orange-500 outline-none"
                  >
                    <option value="">-- Ketik Tujuan Manual / Pilih dari DB --</option>
                    {studentRecipients.length > 0 && (
                      <optgroup label={`Siswa (${studentRecipients.length})`}>
                        {studentRecipients.map((s) => (
                          <option key={s.uid} value={`student::${s.uid}`}>
                            {s.name} {s.className ? `(${s.className})` : ''} {s.nisn ? `• ${s.nisn}` : ''}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {teacherRecipients.length > 0 && (
                      <optgroup label={`Guru & Staf (${teacherRecipients.length})`}>
                        {teacherRecipients.map((t) => (
                          <option key={t.uid} value={`teacher::${t.uid}`}>
                            {t.name} ({t.roleLabel})
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>

                <div className="md:col-span-2">
                  <label className="block text-sm font-medium text-gray-700 mb-1">Tujuan / Kepada Yth. *</label>
                  <input 
                    type="text" 
                    value={letterData.tujuan}
                    onChange={e => setLetterData({...letterData, tujuan: e.target.value})}
                    placeholder="Bpk. Ahmad / Universitas Brawijaya / Orang Tua Siswa"
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-orange-500 focus:border-orange-500 outline-none"
                  />
                </div>
              </>
            )}
          </div>

          {/* Batch Mode: Students / Parents Relational Selector */}
          {recipientMode === 'students_batch' && (
            <div className="rounded-xl border border-gray-200 bg-gray-50/70 p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h5 className="font-bold text-gray-900 text-sm">Target Penerima Siswa / Orang Tua</h5>
                  <p className="text-xs text-gray-500">
                    Data Nama Siswa, Kelas, NISN, dan Nama Orang Tua/Wali otomatis ditarik dari database sekolah.
                  </p>
                </div>
                <span className="px-2.5 py-1 rounded-lg bg-orange-100 text-orange-800 text-xs font-bold">
                  Terpilih: {resolvedBatchRecipients.length} penerima ({resolvedBatchRecipients.length} hal A4)
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1.5">Cakupan Siswa</label>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => setStudentBatchScope('all')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                        studentBatchScope === 'all'
                          ? 'bg-orange-600 text-white border-orange-600'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      Seluruh Siswa ({studentRecipients.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setStudentBatchScope('by_class')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                        studentBatchScope === 'by_class'
                          ? 'bg-orange-600 text-white border-orange-600'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      Per Kelas ({studentClasses.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setStudentBatchScope('selected')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                        studentBatchScope === 'selected'
                          ? 'bg-orange-600 text-white border-orange-600'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      Pilih Siswa Tertentu
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1.5">Format &ldquo;Kepada Yth.&rdquo;</label>
                  <select
                    value={studentTujuanStyle}
                    onChange={(e) => setStudentTujuanStyle(e.target.value as MailMergeTujuanStyle)}
                    className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-xs bg-white font-medium"
                  >
                    <option value="parent_of_student">
                      Orang Tua / Wali dari [Nama Siswa] (Kelas ...) — Rekomendasi Undangan
                    </option>
                    <option value="student_direct">
                      Langsung ke Siswa: [Nama Siswa] (Kelas ...) — Rekomendasi SKET
                    </option>
                  </select>
                </div>
              </div>

              {loadingRecipients && (
                <p className="text-xs text-gray-500">Memuat data siswa dari database...</p>
              )}

              {studentBatchScope === 'by_class' && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-gray-700">Pilih 1 atau lebih kelas:</span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedClasses(studentClasses)}
                        className="text-orange-600 hover:underline font-medium"
                      >
                        Pilih Semua Kelas
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedClasses([])}
                        className="text-gray-500 hover:underline"
                      >
                        Kosongkan
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {studentClasses.map((cls) => {
                      const active = selectedClasses.includes(cls);
                      const countInClass = studentRecipients.filter((s) => s.className === cls).length;
                      return (
                        <button
                          key={cls}
                          type="button"
                          onClick={() =>
                            setSelectedClasses((prev) =>
                              prev.includes(cls) ? prev.filter((c) => c !== cls) : [...prev, cls]
                            )
                          }
                          className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                            active
                              ? 'bg-orange-600 text-white border-orange-600'
                              : 'bg-white text-gray-700 border-gray-300 hover:border-orange-300'
                          }`}
                        >
                          Kelas {cls} ({countInClass})
                        </button>
                      );
                    })}
                    {studentClasses.length === 0 && (
                      <span className="text-xs text-gray-500">Belum ada data kelas di profil siswa.</span>
                    )}
                  </div>
                </div>
              )}

              {studentBatchScope === 'selected' && (
                <div className="space-y-2 bg-white border border-gray-200 rounded-lg p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <input
                      type="text"
                      value={studentPickerQuery}
                      onChange={(e) => setStudentPickerQuery(e.target.value)}
                      placeholder="Cari nama siswa, kelas, NISN, atau nama orang tua..."
                      className="border border-gray-300 rounded-lg px-3 py-1.5 text-xs w-full sm:w-72 outline-none focus:ring-1 focus:ring-orange-500"
                    />
                    <div className="flex items-center gap-3 text-xs">
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedStudentUids((prev) =>
                            Array.from(new Set([...prev, ...filteredStudentPickerList.map((s) => s.uid)]))
                          )
                        }
                        className="text-orange-600 font-semibold hover:underline"
                      >
                        Pilih Hasil ({filteredStudentPickerList.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedStudentUids([])}
                        className="text-gray-500 hover:underline"
                      >
                        Reset ({selectedStudentUids.length})
                      </button>
                    </div>
                  </div>
                  <div className="max-h-48 overflow-y-auto divide-y divide-gray-100 border border-gray-100 rounded-lg">
                    {filteredStudentPickerList.map((s) => {
                      const checked = selectedStudentUids.includes(s.uid);
                      return (
                        <label
                          key={s.uid}
                          className="flex items-center justify-between px-3 py-2 text-xs hover:bg-orange-50/40 cursor-pointer"
                        >
                          <div className="flex items-center gap-2.5">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setSelectedStudentUids((prev) =>
                                  prev.includes(s.uid) ? prev.filter((id) => id !== s.uid) : [...prev, s.uid]
                                )
                              }
                              className="rounded border-gray-300 text-orange-600 focus:ring-orange-500"
                            />
                            <div>
                              <span className="font-semibold text-gray-900">{s.name}</span>
                              {s.parentName && (
                                <span className="text-gray-500 ml-1.5">• Ortu: {s.parentName}</span>
                              )}
                            </div>
                          </div>
                          <span className="font-mono text-[11px] text-gray-500">
                            {s.className ? `Kelas ${s.className}` : '-'}
                          </span>
                        </label>
                      );
                    })}
                    {filteredStudentPickerList.length === 0 && (
                      <div className="p-4 text-center text-xs text-gray-400">Siswa tidak ditemukan.</div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Batch Mode: Teachers / Staff Relational Selector */}
          {recipientMode === 'teachers_batch' && (
            <div className="rounded-xl border border-gray-200 bg-gray-50/70 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h5 className="font-bold text-gray-900 text-sm">Target Penerima Guru &amp; Staf (PTK)</h5>
                  <p className="text-xs text-gray-500">
                    Data Nama, NIP/NUPTK, dan Jabatan otomatis diisi dari database PTK sekolah.
                  </p>
                </div>
                <span className="px-2.5 py-1 rounded-lg bg-orange-100 text-orange-800 text-xs font-bold">
                  Terpilih: {resolvedBatchRecipients.length} penerima ({resolvedBatchRecipients.length} hal A4)
                </span>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setTeacherBatchScope('all')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                    teacherBatchScope === 'all'
                      ? 'bg-orange-600 text-white border-orange-600'
                      : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                  }`}
                >
                  Semua Guru &amp; Staf ({teacherRecipients.length})
                </button>
                <button
                  type="button"
                  onClick={() => setTeacherBatchScope('selected')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                    teacherBatchScope === 'selected'
                      ? 'bg-orange-600 text-white border-orange-600'
                      : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                  }`}
                >
                  Pilih Guru / Staf Tertentu
                </button>
              </div>

              {teacherBatchScope === 'selected' && (
                <div className="space-y-2 bg-white border border-gray-200 rounded-lg p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <input
                      type="text"
                      value={teacherPickerQuery}
                      onChange={(e) => setTeacherPickerQuery(e.target.value)}
                      placeholder="Cari nama guru/staf, NIP, atau jabatan..."
                      className="border border-gray-300 rounded-lg px-3 py-1.5 text-xs w-full sm:w-72 outline-none focus:ring-1 focus:ring-orange-500"
                    />
                    <div className="flex items-center gap-3 text-xs">
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedTeacherUids((prev) =>
                            Array.from(new Set([...prev, ...filteredTeacherPickerList.map((t) => t.uid)]))
                          )
                        }
                        className="text-orange-600 font-semibold hover:underline"
                      >
                        Pilih Hasil ({filteredTeacherPickerList.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedTeacherUids([])}
                        className="text-gray-500 hover:underline"
                      >
                        Reset ({selectedTeacherUids.length})
                      </button>
                    </div>
                  </div>
                  <div className="max-h-48 overflow-y-auto divide-y divide-gray-100 border border-gray-100 rounded-lg">
                    {filteredTeacherPickerList.map((t) => {
                      const checked = selectedTeacherUids.includes(t.uid);
                      return (
                        <label
                          key={t.uid}
                          className="flex items-center justify-between px-3 py-2 text-xs hover:bg-orange-50/40 cursor-pointer"
                        >
                          <div className="flex items-center gap-2.5">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setSelectedTeacherUids((prev) =>
                                  prev.includes(t.uid) ? prev.filter((id) => id !== t.uid) : [...prev, t.uid]
                                )
                              }
                              className="rounded border-gray-300 text-orange-600 focus:ring-orange-500"
                            />
                            <span className="font-semibold text-gray-900">{t.name}</span>
                          </div>
                          <span className="text-[11px] text-gray-500">{t.roleLabel}</span>
                        </label>
                      );
                    })}
                    {filteredTeacherPickerList.length === 0 && (
                      <div className="p-4 text-center text-xs text-gray-400">Guru / staf tidak ditemukan.</div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Batch Mode: Permendagri 83/2022 Numbering Policy */}
          {recipientMode !== 'single_manual' && (
            <div className="rounded-xl border border-orange-200/80 bg-orange-50/40 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-bold text-gray-900">
                  Kebijakan Penomoran Massal (Permendagri 83/2022)
                </div>
                {liveBatchPreview && (
                  <span className="text-xs font-mono font-bold text-orange-800 bg-white border border-orange-200 px-2.5 py-0.5 rounded-md">
                    {liveBatchPreview.numberRangeLabel}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <label
                  className={`p-3 rounded-lg border cursor-pointer transition-colors ${
                    batchNumberingPolicy === 'shared_single'
                      ? 'bg-white border-orange-500 ring-1 ring-orange-500'
                      : 'bg-white/70 border-gray-200 hover:border-gray-300'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    <input
                      type="radio"
                      name="batchNumberingPolicy"
                      checked={batchNumberingPolicy === 'shared_single'}
                      onChange={() => setBatchNumberingPolicy('shared_single')}
                      className="mt-0.5 text-orange-600 focus:ring-orange-500"
                    />
                    <div className="text-xs">
                      <div className="font-bold text-gray-900">1 Nomor Surat Bersama (UND / SE)</div>
                      <p className="text-gray-500 mt-0.5">
                        Semua penerima memakai 1 nomor kontinu yang sama (mis. Undangan Raport seluruh siswa). Counter naik +1.
                      </p>
                    </div>
                  </div>
                </label>

                <label
                  className={`p-3 rounded-lg border cursor-pointer transition-colors ${
                    batchNumberingPolicy === 'sequential_per_recipient'
                      ? 'bg-white border-orange-500 ring-1 ring-orange-500'
                      : 'bg-white/70 border-gray-200 hover:border-gray-300'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    <input
                      type="radio"
                      name="batchNumberingPolicy"
                      checked={batchNumberingPolicy === 'sequential_per_recipient'}
                      onChange={() => setBatchNumberingPolicy('sequential_per_recipient')}
                      className="mt-0.5 text-orange-600 focus:ring-orange-500"
                    />
                    <div className="text-xs">
                      <div className="font-bold text-gray-900">Nomor Urut Berjalan per Penerima (SKET / ST / SK)</div>
                      <p className="text-gray-500 mt-0.5">
                        Setiap penerima mendapat nomor unik berurutan (#{String(unifiedNextSeq).padStart(3, '0')} s.d. #
                        {String(unifiedNextSeq + Math.max(0, resolvedBatchRecipients.length - 1)).padStart(3, '0')}). Counter naik +
                        {resolvedBatchRecipients.length}.
                      </p>
                    </div>
                  </div>
                </label>
              </div>
            </div>
          )}

          {/* Smart Template Variables Section */}
          {selectedTemplate && Object.keys(letterData.variables).length > 0 && (
            <div className="pt-4 border-t border-gray-100 space-y-4">
              {autoBoundVarKeys.length > 0 && (
                <div className="rounded-xl bg-emerald-50/70 border border-emerald-200 p-3.5 space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-900">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    <span>Variabel Otomatis Terisi dari Database per Penerima (Tidak Perlu Diketik)</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {autoBoundVarKeys.map((k) => (
                      <span
                        key={k}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white border border-emerald-200 text-emerald-800 text-xs font-medium capitalize"
                      >
                        <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                        {k.replace(/_/g, ' ')}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {sharedVarKeys.length > 0 && (
                <div>
                  <h5 className="font-semibold text-gray-900 mb-3 text-sm">
                    {recipientMode === 'single_manual'
                      ? 'Isi Variabel Surat'
                      : 'Variabel Kegiatan / Umum (Diisi Sekali untuk Seluruh Penerima)'}
                  </h5>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {sharedVarKeys.map((key) => (
                      <div key={key}>
                        <label className="block text-sm font-medium text-gray-700 mb-1 capitalize">
                          {key.replace(/_/g, ' ')}
                        </label>
                        <input
                          type="text"
                          value={letterData.variables[key] || ''}
                          onChange={(e) =>
                            setLetterData({
                              ...letterData,
                              variables: { ...letterData.variables, [key]: e.target.value },
                            })
                          }
                          className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-orange-500 focus:border-orange-500 outline-none"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Live Mail Merge Preview for Recipient #1 */}
          {liveBatchPreview && liveBatchPreview.items.length > 0 && (
            <div className="rounded-xl border border-gray-200 bg-gray-50 p-4 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-bold text-gray-800 flex items-center gap-1.5">
                  <Eye className="w-4 h-4 text-orange-600" />
                  Pratinjau Hasil Mail Merge — Penerima #1 dari {liveBatchPreview.items.length} (Format A4 Penuh)
                </span>
                <span className="font-mono text-gray-600">{liveBatchPreview.items[0].nomor}</span>
              </div>
              <div className="bg-white border border-gray-200 rounded-lg p-3.5 text-xs space-y-1.5">
                <div className="text-gray-500">
                  Kepada Yth. <strong className="text-gray-900">{liveBatchPreview.items[0].tujuan}</strong>
                </div>
                <div className="font-sans text-gray-700 leading-relaxed max-h-44 overflow-y-auto pt-1.5 border-t border-gray-100 space-y-1">
                  {parseOfficialLetterBody(liveBatchPreview.items[0].content).map((block, bIdx) => {
                    if (block.type === 'blank') {
                      return <div key={bIdx} className="h-1.5" />;
                    }
                    if (block.type === 'kv_block') {
                      return (
                        <div key={bIdx} className="pl-3 py-1 space-y-0.5">
                          {block.rows.map((row, rIdx) => (
                            <div
                              key={rIdx}
                              className="grid grid-cols-[minmax(115px,max-content)_12px_1fr] gap-x-1 items-baseline"
                            >
                              <span className="text-gray-700">{row.label}</span>
                              <span className="text-gray-700 text-center">:</span>
                              <span className={row.boldValue ? 'font-bold text-gray-900' : 'text-gray-800'}>
                                {row.value}
                              </span>
                            </div>
                          ))}
                        </div>
                      );
                    }
                    return (
                      <p key={bIdx} className={block.bold ? 'font-bold text-gray-900' : 'text-gray-700'}>
                        {block.text}
                      </p>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* Action Buttons — Mandatory A4 Draft Preview SOP before committing official number */}
          <div className="flex flex-wrap justify-end gap-2.5 pt-3 border-t border-gray-100">
            <button
              type="button"
              onClick={() => openLetterDraftPreview(null)}
              disabled={!canSubmit}
              className="px-4 py-2.5 rounded-lg border border-gray-300 text-gray-800 bg-white hover:bg-gray-50 text-sm font-semibold transition-colors disabled:opacity-50 inline-flex items-center gap-1.5"
            >
              <Eye className="w-4 h-4 text-orange-600" />
              Pratinjau Draf A4
            </button>
            <button
              type="button"
              onClick={() => openLetterDraftPreview(false)}
              disabled={!canSubmit}
              className="px-5 py-2.5 rounded-lg border border-orange-300 text-orange-700 bg-orange-50 hover:bg-orange-100 text-sm font-semibold transition-colors disabled:opacity-50"
            >
              {isSubmittingLetter ? 'Menyimpan...' : 'Tinjau & Simpan ke Arsip'}
            </button>
            <button
              type="button"
              onClick={() => openLetterDraftPreview(true)}
              disabled={!canSubmit}
              className="bg-orange-600 text-white px-6 py-2.5 rounded-lg text-sm font-bold hover:bg-orange-700 transition-colors disabled:opacity-50 inline-flex items-center gap-2"
            >
              <Printer className="w-4 h-4" />
              {isSubmittingLetter
                ? 'Menyimpan & Menyusun PDF...'
                : recipientMode === 'single_manual'
                  ? 'Tinjau, Simpan & Cetak PDF (A4)'
                  : `Tinjau, Simpan & Cetak Massal (${resolvedBatchRecipients.length} Hal A4)`}
            </button>
          </div>
        </div>
      )}

      <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="bg-gray-50 border-b border-gray-200">
            <tr>
              <th className="px-4 py-3 font-semibold text-gray-600">Tanggal</th>
              <th className="px-4 py-3 font-semibold text-gray-600">Nomor Surat &amp; Klasifikasi</th>
              <th className="px-4 py-3 font-semibold text-gray-600">Jenis / Perihal</th>
              <th className="px-4 py-3 font-semibold text-gray-600">Tujuan</th>
              <th className="px-4 py-3 font-semibold text-gray-600 text-right">Aksi Cetak (A4)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {filteredLetters.map(letter => {
              const isBatch = Boolean(letter.isBatch && Array.isArray(letter.batchItems) && letter.batchItems.length > 0);
              const count = isBatch ? letter.batchItems.length : 1;
              return (
                <tr key={letter.id} className="hover:bg-gray-50">
                  <td className="px-4 py-3 text-gray-600 whitespace-nowrap">
                    {letter.issuedDate || new Date(letter.createdAt?.seconds ? letter.createdAt.toDate() : letter.date || Date.now()).toLocaleDateString('id-ID')}
                  </td>
                  <td className="px-4 py-3">
                    <div className="font-mono font-medium text-gray-900 text-xs">{letter.nomor || '-'}</div>
                    <div className="flex flex-wrap items-center gap-1.5 mt-1">
                      {letter.classificationCode && (
                        <span className="px-1.5 py-0.5 rounded bg-orange-50 border border-orange-200 text-orange-800 font-mono text-[10px] font-semibold">
                          {letter.classificationCode}
                        </span>
                      )}
                      {letter.docTypeInfix && (
                        <span className="px-1.5 py-0.5 rounded bg-gray-100 border border-gray-200 text-gray-700 font-mono text-[10px] font-semibold">
                          {letter.docTypeInfix}
                        </span>
                      )}
                      {isBatch && (
                        <span className="px-1.5 py-0.5 rounded bg-indigo-50 border border-indigo-200 text-indigo-800 text-[10px] font-semibold">
                          Massal • {count} Penerima
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-gray-800 font-medium">{letter.title}</td>
                  <td className="px-4 py-3 text-gray-700">{letter.tujuan}</td>
                  <td className="px-4 py-3 text-right whitespace-nowrap">
                    <div className="flex justify-end items-center gap-1.5">
                      {isBatch && (
                        <button
                          type="button"
                          onClick={() => {
                            setInspectBatchLetter(letter);
                            setInspectBatchQuery('');
                            setInspectBatchClass('ALL');
                          }}
                          className="px-2.5 py-1.5 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-100 text-xs font-semibold inline-flex items-center gap-1"
                          title="Lihat Daftar Penerima & Cetak Satuan"
                        >
                          <Users className="w-3.5 h-3.5" />
                          <span>Penerima</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={downloadingId === letter.id}
                        onClick={() => void handleDownloadLetterPdf(letter)}
                        className="px-2.5 py-1.5 rounded-lg bg-orange-50 text-orange-700 hover:bg-orange-100 border border-orange-200 disabled:opacity-40 text-xs font-semibold inline-flex items-center gap-1.5"
                        title={isBatch ? `Cetak PDF Massal (${count} Hal A4)` : 'Download PDF Berkop Resmi (A4)'}
                      >
                        <Printer className="w-3.5 h-3.5" />
                        <span>
                          {downloadingId === letter.id
                            ? 'Memproses...'
                            : isBatch
                              ? `Cetak ${count} Hal A4`
                              : 'PDF A4'}
                        </span>
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {filteredLetters.length === 0 && (
              <tr>
                <td colSpan={5} className="text-center py-8 text-gray-500">
                  {letters.length === 0 ? 'Belum ada arsip surat.' : 'Tidak ada surat yang cocok dengan filter pencarian.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Modal Pratinjau Draf A4 Resmi Sebelum Terbit (SOP Anti-Gegabah Surat Keluar TU) */}
      {draftLetterPreview && draftLetterPreview.items.length > 0 && (() => {
        const curItem =
          draftLetterPreview.items[draftLetterPreview.activeIndex] || draftLetterPreview.items[0];
        const totalItems = draftLetterPreview.items.length;
        const formattedDate = curItem.issuedDate
          ? new Date(`${curItem.issuedDate}T00:00:00`).toLocaleDateString('id-ID', {
              day: 'numeric',
              month: 'long',
              year: 'numeric',
            })
          : '-';
        return (
          <div className="fixed inset-0 z-[75] flex items-center justify-center bg-slate-950/70 backdrop-blur-xs p-4">
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden">
              <div className="px-6 py-4 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <FileText className="w-4 h-4 text-orange-600 shrink-0" />
                    <h3 className="font-bold text-slate-900 text-sm sm:text-base truncate">
                      Pratinjau Draf Surat Resmi — {curItem.title}
                    </h3>
                    <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                      Draf Belum Diterbitkan
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5 font-mono">
                    {curItem.nomor} {totalItems > 1 ? `• Penerima #${draftLetterPreview.activeIndex + 1} dari ${totalItems}` : ''}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {totalItems > 1 && (
                    <div className="inline-flex items-center gap-1 bg-white border border-slate-300 rounded-lg px-2 py-1 text-xs">
                      <button
                        type="button"
                        disabled={draftLetterPreview.activeIndex <= 0}
                        onClick={() =>
                          setDraftLetterPreview((p) =>
                            p ? { ...p, activeIndex: Math.max(0, p.activeIndex - 1) } : null
                          )
                        }
                        className="px-1.5 py-0.5 rounded hover:bg-slate-100 disabled:opacity-40 font-bold"
                      >
                        ‹
                      </button>
                      <span className="font-mono text-[11px] text-slate-700 px-1">
                        {draftLetterPreview.activeIndex + 1}/{totalItems}
                      </span>
                      <button
                        type="button"
                        disabled={draftLetterPreview.activeIndex >= totalItems - 1}
                        onClick={() =>
                          setDraftLetterPreview((p) =>
                            p ? { ...p, activeIndex: Math.min(totalItems - 1, p.activeIndex + 1) } : null
                          )
                        }
                        className="px-1.5 py-0.5 rounded hover:bg-slate-100 disabled:opacity-40 font-bold"
                      >
                        ›
                      </button>
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={isSubmittingLetter}
                    onClick={() => setDraftLetterPreview(null)}
                    className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-bold"
                  >
                    Kembali Edit
                  </button>

                  {draftLetterPreview.pendingAutoDownload !== null && (
                    <button
                      type="button"
                      disabled={isSubmittingLetter}
                      onClick={() => void generateLetter(Boolean(draftLetterPreview.pendingAutoDownload))}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold shadow-2xs"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {isSubmittingLetter
                        ? 'Memproses...'
                        : draftLetterPreview.pendingAutoDownload
                          ? totalItems > 1
                            ? `Yakin Benar • Simpan & Cetak ${totalItems} Hal A4`
                            : 'Yakin Benar • Simpan & Cetak PDF (A4)'
                          : 'Yakin Benar • Simpan ke Arsip'}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setDraftLetterPreview(null)}
                    className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200/70"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              <div className="px-6 py-2.5 bg-amber-50 border-b border-amber-200 text-amber-950 text-xs font-semibold">
                SOP PRATINJAU DRAF — Periksa Kop Surat, Nomor Permendagri 83, Tujuan, dan kerataan isi surat sebelum nomor surat resmi dicatat ke buku agenda.
              </div>

              <div className="flex-1 overflow-y-auto bg-slate-100 p-4 sm:p-8">
                <div className="max-w-[760px] mx-auto bg-white rounded-lg shadow-md border border-slate-200 p-8 sm:p-12 text-slate-900 space-y-5 text-xs">
                  <OfficialSchoolLetterhead letterhead={letterhead} compact />

                  <div className="flex flex-wrap items-start justify-between gap-4 pt-1">
                    <div className="space-y-0.5">
                      <div className="grid grid-cols-[72px_12px_1fr]">
                        <span>Nomor</span>
                        <span>:</span>
                        <span className="font-mono font-semibold">{curItem.nomor}</span>
                      </div>
                      <div className="grid grid-cols-[72px_12px_1fr]">
                        <span>Lampiran</span>
                        <span>:</span>
                        <span>-</span>
                      </div>
                      <div className="grid grid-cols-[72px_12px_1fr]">
                        <span>Perihal</span>
                        <span>:</span>
                        <span className="font-bold">{curItem.title}</span>
                      </div>
                    </div>
                    <div className="text-right text-slate-700">
                      {letterhead.city ? `${letterhead.city}, ` : ''}
                      {formattedDate}
                    </div>
                  </div>

                  <div className="pt-1 space-y-0.5">
                    <div>Kepada Yth.</div>
                    <div className="font-bold text-slate-900">{curItem.tujuan}</div>
                    <div>Di tempat</div>
                  </div>

                  <div className="space-y-1.5 leading-relaxed text-slate-800 pt-1">
                    {parseOfficialLetterBody(curItem.content).map((block, bIdx) => {
                      if (block.type === 'blank') {
                        return <div key={bIdx} className="h-2" />;
                      }
                      if (block.type === 'kv_block') {
                        return (
                          <div key={bIdx} className="pl-4 py-1 space-y-1">
                            {block.rows.map((row, rIdx) => (
                              <div
                                key={rIdx}
                                className="grid grid-cols-[minmax(125px,max-content)_12px_1fr] gap-x-1 items-baseline"
                              >
                                <span className="text-slate-800">{row.label}</span>
                                <span className="text-slate-800 text-center">:</span>
                                <span className={row.boldValue ? 'font-bold text-slate-900' : 'text-slate-900'}>
                                  {row.value}
                                </span>
                              </div>
                            ))}
                          </div>
                        );
                      }
                      return (
                        <p key={bIdx} className={block.bold ? 'font-bold text-slate-900' : 'text-justify text-slate-800'}>
                          {block.text}
                        </p>
                      );
                    })}
                  </div>

                  <div className="pt-6 flex justify-end">
                    <div className="min-w-[210px] text-left space-y-1">
                      <div>Mengetahui,</div>
                      <div className="font-bold">Kepala Sekolah</div>
                      <div className="h-14 flex items-center">
                        {letterhead.principalSignatureUrl ? (
                          <img
                            src={letterhead.principalSignatureUrl}
                            alt="Spesimen TTD"
                            className="max-h-12 object-contain"
                          />
                        ) : (
                          <span className="text-[11px] text-slate-400 italic">[ Ruang Tanda Tangan ]</span>
                        )}
                      </div>
                      <div className="font-bold underline text-slate-900">
                        {letterhead.principalName || 'Kepala Sekolah'}
                      </div>
                      {letterhead.principalNip && (
                        <div className="font-mono text-[11px] text-slate-600">
                          NIP. {letterhead.principalNip}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Modal Daftar Penerima Surat Massal & Cetak Satuan */}
      {inspectBatchLetter && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-2xl shadow-xl border border-gray-200 w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden">
            <div className="p-5 border-b border-gray-100 flex items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-bold text-gray-900">{inspectBatchLetter.title}</h3>
                <p className="text-xs text-gray-500 mt-0.5">
                  {inspectBatchLetter.tujuan} • Nomor: <span className="font-mono font-semibold text-gray-800">{inspectBatchLetter.nomor}</span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInspectBatchLetter(null)}
                className="p-1.5 text-gray-400 hover:text-gray-700 rounded-lg hover:bg-gray-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 bg-gray-50 border-b border-gray-100 flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
                  <input
                    type="text"
                    value={inspectBatchQuery}
                    onChange={(e) => setInspectBatchQuery(e.target.value)}
                    placeholder="Cari nama penerima / nomor..."
                    className="pl-8 pr-3 py-1.5 border border-gray-300 rounded-lg text-xs w-56 bg-white outline-none focus:ring-1 focus:ring-orange-500"
                  />
                </div>
                {inspectBatchClasses.length > 0 && (
                  <select
                    value={inspectBatchClass}
                    onChange={(e) => setInspectBatchClass(e.target.value)}
                    className="border border-gray-300 rounded-lg px-2.5 py-1.5 text-xs bg-white font-medium"
                  >
                    <option value="ALL">Semua Kelas ({inspectBatchClasses.length})</option>
                    {inspectBatchClasses.map((cls) => (
                      <option key={cls} value={cls}>
                        Kelas {cls}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <button
                type="button"
                disabled={downloadingId === inspectBatchLetter.id}
                onClick={() => void handleDownloadLetterPdf(inspectBatchLetter)}
                className="px-3.5 py-1.5 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>
                  {downloadingId === inspectBatchLetter.id
                    ? 'Menyusun PDF...'
                    : `Cetak Semua (${inspectBatchLetter.batchItems?.length || 0} Hal A4)`}
                </span>
              </button>
            </div>

            <div className="overflow-y-auto flex-1 divide-y divide-gray-100">
              {inspectBatchItems.map((item, idx) => {
                const dlKey = `${inspectBatchLetter.id}_${item.recipientUid}_${item.sequenceNumber}`;
                return (
                  <div
                    key={`${item.recipientUid}_${idx}`}
                    className="px-5 py-3 flex flex-wrap items-center justify-between gap-2 hover:bg-gray-50 text-xs"
                  >
                    <div>
                      <div className="font-semibold text-gray-900">
                        {idx + 1}. {item.recipientName}{' '}
                        {item.className && (
                          <span className="ml-1 px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 font-normal">
                            Kelas {item.className}
                          </span>
                        )}
                      </div>
                      <div className="text-gray-500 mt-0.5">{item.tujuan}</div>
                      <div className="font-mono text-[11px] text-orange-700 mt-0.5">{item.nomor}</div>
                    </div>
                    <button
                      type="button"
                      disabled={downloadingId === dlKey}
                      onClick={() => void handleDownloadSingleBatchItemPdf(inspectBatchLetter, item)}
                      className="px-3 py-1.5 rounded-lg border border-orange-200 bg-orange-50 text-orange-700 hover:bg-orange-100 font-semibold inline-flex items-center gap-1 disabled:opacity-40"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>{downloadingId === dlKey ? 'Memproses...' : 'Cetak 1 Hal A4'}</span>
                    </button>
                  </div>
                );
              })}
              {inspectBatchItems.length === 0 && (
                <div className="p-8 text-center text-xs text-gray-400">
                  Tidak ada penerima yang cocok dengan filter.
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function StudentDataPanel() {
  const { syncReadiness } = useOnboarding();
  const [students, setStudents] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [waNumber, setWaNumber] = useState('');
  const [waParentNumber, setWaParentNumber] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10;

  const [showAddForm, setShowAddForm] = useState(false);
  const [newStudent, setNewStudent] = useState({ name: '', nisn: '', className: '', waNumber: '', waParentNumber: '' });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [studentSort, setStudentSort] = useState<'name_asc' | 'name_desc' | 'class_asc' | 'newest'>('name_asc');
  const studentSortOptions: readonly TableSortOption<'name_asc' | 'name_desc' | 'class_asc' | 'newest'>[] = [
    { value: 'name_asc', label: 'Nama A → Z' },
    { value: 'name_desc', label: 'Nama Z → A' },
    { value: 'class_asc', label: 'Kelas → Nama' },
    { value: 'newest', label: 'Terbaru' },
  ];

  useEffect(() => {
    const fetchStudents = async () => {
      try {
        const q = query(collection(db, 'users'), where('role', '==', 'student'));
        const snap = await getDocs(q);
        const data = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        setStudents(data);
      } catch (err) {
        console.error(err);
      } finally {
        setLoading(false);
      }
    };
    fetchStudents();
  }, []);

  const handleEdit = (student: any) => {
    setEditingId(student.id);
    setWaNumber(student.waNumber || '');
    setWaParentNumber(student.waParentNumber || '');
  };

  const handleSave = async (id: string) => {
    try {
      await updateDoc(doc(db, 'users', id), { waNumber, waParentNumber });
      setStudents(students.map(s => s.id === id ? { ...s, waNumber, waParentNumber } : s));
      setEditingId(null);
    } catch (err) {
      console.error(err);
      alert('Gagal menyimpan data');
    }
  };

  const handleAddStudentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newStudent.name || !newStudent.nisn) {
      alert('Nama dan NISN wajib diisi');
      return;
    }
    setIsSubmitting(true);
    // Generate activation code (6 char random)
    const activationCode = Math.random().toString(36).substring(2, 8).toUpperCase();
    
    try {
      const docRef = await addDoc(collection(db, 'users'), {
        name: newStudent.name.toUpperCase(),
        nisn: newStudent.nisn,
        className: newStudent.className,
        waNumber: newStudent.waNumber,
        waParentNumber: newStudent.waParentNumber,
        role: 'student',
        isOfflineAccount: true,
        activationCode,
        createdAt: Date.now()
      });
      
      const newRecord = {
        id: docRef.id,
        name: newStudent.name.toUpperCase(),
        nisn: newStudent.nisn,
        className: newStudent.className,
        waNumber: newStudent.waNumber,
        waParentNumber: newStudent.waParentNumber,
        role: 'student',
        isOfflineAccount: true,
        activationCode
      };
      
      setStudents([newRecord, ...students]);
      setShowAddForm(false);
      setNewStudent({ name: '', nisn: '', className: '', waNumber: '', waParentNumber: '' });
      void syncReadiness();
      alert(`Berhasil menambahkan siswa manual.\nKode Aktivasi untuk diklaim siswa: ${activationCode}`);
    } catch (error) {
      console.error(error);
      alert('Terjadi kesalahan saat menambah siswa');
    } finally {
      setIsSubmitting(false);
    }
  };

  const filteredStudents = [...students]
    .filter(s =>
      s.name?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      s.nisn?.includes(searchTerm) ||
      s.className?.toLowerCase().includes(searchTerm.toLowerCase())
    )
    .sort((a, b) => {
      if (studentSort === 'name_desc') return comparePersonName(a.name, b.name, 'desc');
      if (studentSort === 'class_asc') {
        const clsCmp = compareClassName(a.className, b.className, 'asc');
        return clsCmp !== 0 ? clsCmp : comparePersonName(a.name, b.name, 'asc');
      }
      if (studentSort === 'newest') {
        return compareTimestamp(a.createdAt, b.createdAt, 'desc');
      }
      return comparePersonName(a.name, b.name, 'asc');
    });

  const paginatedStudents = filteredStudents.slice(
    (currentPage - 1) * itemsPerPage,
    currentPage * itemsPerPage
  );

  useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm, studentSort]);

  return (
    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
      <div className="p-6 border-b border-gray-100 flex flex-col md:flex-row md:justify-between md:items-center gap-3">
        <div>
          <h2 className="text-lg font-bold text-gray-900">Data Kontak Siswa & Orang Tua</h2>
          <p className="text-sm text-gray-500">Kelola nomor WhatsApp untuk keperluan tautan akun orang tua.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <TableSortControl
            value={studentSort}
            onChange={setStudentSort}
            options={studentSortOptions}
          />
          <div className="relative">
            <Search className="w-5 h-5 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input 
              type="text" 
              placeholder="Cari nama/NISN..." 
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="pl-10 pr-4 py-2 border border-gray-300 rounded-lg text-sm focus:border-orange-500 outline-none"
            />
          </div>
          <button
            onClick={() => setShowAddForm(!showAddForm)}
            className="bg-orange-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-orange-700 transition-colors"
          >
            {showAddForm ? 'Batal' : '+ Tambah Manual'}
          </button>
        </div>
      </div>
      
      {showAddForm && (
        <div className="bg-orange-50 p-6 border-b border-orange-100">
          <h3 className="font-bold text-orange-900 mb-4">Pendaftaran Siswa Offline (Manual)</h3>
          <form onSubmit={handleAddStudentSubmit} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Nama Lengkap *</label>
              <input type="text" required value={newStudent.name} onChange={e => setNewStudent({...newStudent, name: e.target.value})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm uppercase" />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">NISN *</label>
              <input type="text" required value={newStudent.nisn} onChange={e => setNewStudent({...newStudent, nisn: e.target.value})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Kelas</label>
              <input type="text" value={newStudent.className} onChange={e => setNewStudent({...newStudent, className: e.target.value})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">WA Siswa</label>
              <input type="tel" value={newStudent.waNumber} onChange={e => setNewStudent({...newStudent, waNumber: e.target.value})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">WA Orang Tua</label>
              <input type="tel" value={newStudent.waParentNumber} onChange={e => setNewStudent({...newStudent, waParentNumber: e.target.value})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
            </div>
            <div className="flex items-end">
              <button disabled={isSubmitting} type="submit" className="bg-orange-600 text-white px-6 py-2 rounded font-medium hover:bg-orange-700 transition-colors disabled:opacity-50 w-full">
                {isSubmitting ? 'Menyimpan...' : 'Simpan & Buat PIN'}
              </button>
            </div>
          </form>
        </div>
      )}
      
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead className="bg-gray-50 border-b border-gray-200">
            <tr>
              <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Siswa</th>
              <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">WA Siswa</th>
              <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">WA Orang Tua</th>
              <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider">Aksi</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {loading ? (
              <tr><td colSpan={4} className="px-6 py-8 text-center text-gray-500">Memuat data...</td></tr>
            ) : paginatedStudents.length === 0 ? (
              <tr><td colSpan={4} className="px-6 py-8 text-center text-gray-500">Data tidak ditemukan</td></tr>
            ) : (
              paginatedStudents.map(student => (
                <tr key={student.id} className="hover:bg-gray-50">
                  <td className="px-6 py-4 whitespace-nowrap">
                    <div className="font-medium text-gray-900">{student.name}</div>
                    <div className="text-xs text-gray-500">NISN: {student.nisn || '-'} | Kelas: {student.className || '-'}</div>
                    {student.isOfflineAccount && !student.isClaimed && (
                      <div className="text-xs text-orange-600 font-medium mt-1">PIN Klaim: {student.activationCode}</div>
                    )}
                    {student.isOfflineAccount && student.isClaimed && (
                      <div className="text-xs text-green-600 font-medium mt-1">Status: Aktif (Diklaim)</div>
                    )}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap">
                    {editingId === student.id ? (
                      <input 
                        type="text" 
                        value={waNumber} 
                        onChange={(e) => setWaNumber(e.target.value)}
                        className="border border-gray-300 rounded px-2 py-1 text-sm w-32"
                      />
                    ) : (
                      <span className="text-sm text-gray-700">{student.waNumber || '-'}</span>
                    )}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap">
                    {editingId === student.id ? (
                      <input 
                        type="text" 
                        value={waParentNumber} 
                        onChange={(e) => setWaParentNumber(e.target.value)}
                        className="border border-gray-300 rounded px-2 py-1 text-sm w-32"
                      />
                    ) : (
                      <span className="text-sm text-gray-700">{student.waParentNumber || '-'}</span>
                    )}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap text-right">
                    {editingId === student.id ? (
                      <div className="flex justify-end space-x-2">
                        <button onClick={() => setEditingId(null)} className="text-xs text-gray-500 hover:text-gray-700">Batal</button>
                        <button onClick={() => handleSave(student.id)} className="text-xs text-orange-600 font-medium hover:text-orange-800">Simpan</button>
                      </div>
                    ) : (
                      <button onClick={() => handleEdit(student)} className="text-xs text-orange-600 font-medium hover:text-orange-800">
                        <FileEdit className="w-4 h-4" />
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      
      {!loading && filteredStudents.length > 0 && (
        <div className="px-6 py-4 border-t border-gray-100 flex items-center justify-between bg-gray-50">
          <span className="text-sm text-gray-500">
            Menampilkan <span className="font-medium text-gray-900">{(currentPage - 1) * itemsPerPage + 1}</span> hingga <span className="font-medium text-gray-900">{Math.min(currentPage * itemsPerPage, filteredStudents.length)}</span> dari <span className="font-medium text-gray-900">{filteredStudents.length}</span> siswa
          </span>
          <div className="flex items-center space-x-2">
            <button 
              onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))}
              disabled={currentPage === 1}
              className="px-3 py-1.5 border border-gray-300 rounded text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Sebelumnya
            </button>
            <button 
              onClick={() => setCurrentPage(prev => Math.min(prev + 1, Math.ceil(filteredStudents.length / itemsPerPage)))}
              disabled={currentPage === Math.ceil(filteredStudents.length / itemsPerPage)}
              className="px-3 py-1.5 border border-gray-300 rounded text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Selanjutnya
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
