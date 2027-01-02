import React, { useEffect, useMemo, useRef, useState } from 'react';
import { comparePersonName } from '../../lib/sortUtils';
import {
  Inbox,
  Plus,
  Sparkles,
  Upload,
  Link as LinkIcon,
  FileText,
  Printer,
  FileDown,
  Search,
  RefreshCw,
  CheckCircle2,
  Send,
  Eye,
  Trash2,
  X,
  AlertTriangle,
  ExternalLink,
  Calendar,
  MapPin,
  ShieldAlert,
  Camera,
  HardDrive,
} from 'lucide-react';
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { useAuth } from '../../contexts/AuthContext';
import { useTenant } from '../../foundation/tenant/TenantContext';
import { isPlatformStaffUser } from '../../foundation/security/platformRoles';
import {
  DISPOSITION_ACTION_CODES,
  DISPOSITION_ACTION_META,
  INCOMING_STATUS_META,
  INCOMING_URGENCY_META,
  type DispositionActionCode,
  type IncomingLetterAiSuggestion,
  type IncomingLetterDocument,
  type IncomingLetterFollowUp,
  type IncomingLetterStatus,
  type IncomingLetterUrgency,
  type IncomingStorageMode,
} from '../../domains/legal/incomingLetterTypes';
import {
  applyIncomingLetterFollowUp,
  computeNextIncomingAgendaNumber,
  sanitizeDispositionActions,
} from '../../domains/legal/incomingLetterUtils';
import {
  prepareIncomingLetterFile,
  type PreparedIncomingFile,
} from '../../domains/legal/incomingLetterImageCompressor';
import {
  downloadIncomingAgendaBookPdf,
  downloadIncomingDispositionSheetPdf,
} from '../../domains/legal/incomingLetterPdf';
import {
  loadSchoolLetterhead,
  loadSchoolNumberingConfig,
} from '../../domains/legal/legalDocumentService';
import { getPermendagri83Catalog } from '../../domains/legal/permendagri83Numbering';
import type { SchoolLetterheadInfo } from '../../domains/legal/legalDocumentTypes';
import { exportToCSV } from '../../lib/exportUtils';

interface StaffOption {
  uid: string;
  name: string;
  email: string;
  role: string;
  roleLabel: string;
}

const PTK_ROLES = new Set(['admin', 'curriculum', 'teacher', 'tu', 'bendahara', 'admission_staff']);
const PTK_ROLE_LABELS: Record<string, string> = {
  admin: 'Kepala Sekolah',
  curriculum: 'Waka Kurikulum',
  teacher: 'Guru',
  tu: 'Tata Usaha',
  bendahara: 'Bendahara',
  admission_staff: 'Panitia PPDB',
};

interface IncomingLettersConsoleProps {
  mode: 'principal' | 'tu';
  onCreateSuratTugas?: (letter: IncomingLetterDocument) => void;
  onPendingCountChange?: (count: number) => void;
}

function fmtDateShort(iso?: string | number): string {
  if (!iso) return '-';
  const d = typeof iso === 'number' ? new Date(iso) : new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
}

export default function IncomingLettersConsole({
  mode,
  onCreateSuratTugas,
  onPendingCountChange,
}: IncomingLettersConsoleProps) {
  const { profile } = useAuth();
  const { activeTenant } = useTenant();
  const tenantId = activeTenant?.id || 'default';
  const isPrincipal = mode === 'principal';

  const [letters, setLetters] = useState<IncomingLetterDocument[]>([]);
  const [staffList, setStaffList] = useState<StaffOption[]>([]);
  const [letterhead, setLetterhead] = useState<SchoolLetterheadInfo>({
    schoolName: activeTenant?.name || 'SEKOLAH',
    logoUrl: '/logo.png',
  });
  const [customClassifications, setCustomClassifications] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | IncomingLetterStatus>('ALL');

  // Registration Form State
  const [showRegisterForm, setShowRegisterForm] = useState(false);
  const [storageMode, setStorageMode] = useState<IncomingStorageMode>('uploaded_file');
  const [preparedFile, setPreparedFile] = useState<PreparedIncomingFile | null>(null);
  const [externalFileUrl, setExternalFileUrl] = useState('');
  const [extractingAi, setExtractingAi] = useState(false);
  const [aiModelUsed, setAiModelUsed] = useState('');
  const [draftAiSuggestion, setDraftAiSuggestion] = useState<IncomingLetterAiSuggestion | null>(null);

  const [formSender, setFormSender] = useState('');
  const [formOriginalNumber, setFormOriginalNumber] = useState('');
  const [formLetterDate, setFormLetterDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [formReceivedDate, setFormReceivedDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [formSubject, setFormSubject] = useState('');
  const [formSummary, setFormSummary] = useState('');
  const [formClassCode, setFormClassCode] = useState('400.3.8');
  const [formUrgency, setFormUrgency] = useState<IncomingLetterUrgency>('BIASA');
  const [formDeadlineDate, setFormDeadlineDate] = useState('');
  const [formEventLocation, setFormEventLocation] = useState('');
  const [savingLetter, setSavingLetter] = useState(false);
  const [autoAiOnCapture, setAutoAiOnCapture] = useState(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  // Disposition Modal State (Principal ONLY)
  const [disposingLetter, setDisposingLetter] = useState<IncomingLetterDocument | null>(null);
  const [dispTargetUids, setDispTargetUids] = useState<string[]>([]);
  const [dispActions, setDispActions] = useState<DispositionActionCode[]>(['TINDAK_LANJUTI']);
  const [dispNote, setDispNote] = useState('');
  const [dispDeadline, setDispDeadline] = useState('');
  const [dispStaffSearch, setDispStaffSearch] = useState('');
  const [savingDisposition, setSavingDisposition] = useState(false);

  // Attachment Preview Modal
  const [viewingAttachment, setViewingAttachment] = useState<IncomingLetterDocument | null>(null);

  const showTempNotice = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(''), 5500);
  };

  const permendagriCatalog = useMemo(
    () =>
      getPermendagri83Catalog(
        letterhead.jenjang,
        letterhead.schoolName || activeTenant?.name,
        customClassifications
      ),
    [letterhead.jenjang, letterhead.schoolName, activeTenant?.name, customClassifications]
  );

  const loadAll = async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const [docsSnap, usersSnap, lh, numCfg] = await Promise.all([
        getDocs(collection(db, 'incoming_letters')).catch(() => null),
        getDocs(collection(db, 'users')).catch(() => null),
        loadSchoolLetterhead(tenantId, activeTenant?.name),
        loadSchoolNumberingConfig(tenantId, activeTenant?.name),
      ]);

      setLetterhead(lh);
      setCustomClassifications(numCfg.customClassifications || []);

      const loadedLetters: IncomingLetterDocument[] = (docsSnap?.docs || [])
        .map((d) => ({ id: d.id, ...(d.data() as any) } as IncomingLetterDocument))
        .filter((item) => !tenantId || tenantId === 'default' || !item.tenantId || item.tenantId === tenantId)
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

      setLetters(loadedLetters);
      onPendingCountChange?.(
        loadedLetters.filter((l) => l.status === 'MENUNGGU_DISPOSISI').length
      );

      const staffRows: StaffOption[] = (usersSnap?.docs || [])
        .map((d) => ({ id: d.id, ...(d.data() as any) }))
        .filter((u) => {
          if (tenantId && tenantId !== 'default' && u.tenantId && String(u.tenantId) !== tenantId) {
            return false;
          }
          if (isPlatformStaffUser(u)) return false;
          const st = String(u.status || 'active').toLowerCase();
          if (st === 'suspended' || st === 'disabled' || st === 'graduated') return false;
          const primaryRole = String(u.role || '').trim();
          const extras = Array.isArray(u.additionalRoles) ? u.additionalRoles.map(String) : [];
          if (
            primaryRole === 'super_admin' ||
            primaryRole === 'school_admin' ||
            primaryRole === 'student' ||
            primaryRole === 'parent' ||
            primaryRole === 'applicant'
          ) {
            return false;
          }
          return PTK_ROLES.has(primaryRole) || extras.some((r) => PTK_ROLES.has(r));
        })
        .map((u) => {
          const primaryRole = String(u.role || '').trim();
          const extras = Array.isArray(u.additionalRoles) ? u.additionalRoles.map(String) : [];
          const allRoles = [primaryRole, ...extras];
          const topRole = allRoles.includes('curriculum')
            ? 'curriculum'
            : allRoles.includes('tu')
              ? 'tu'
              : allRoles.includes('bendahara')
                ? 'bendahara'
                : allRoles.includes('admission_staff')
                  ? 'admission_staff'
                  : allRoles.includes('admin')
                    ? 'admin'
                    : primaryRole;
          return {
            uid: String(u.uid || u.id),
            name: String(u.name || u.displayName || u.email || u.id),
            email: String(u.email || ''),
            role: topRole,
            roleLabel: PTK_ROLE_LABELS[topRole] || 'PTK',
          };
        })
        .sort((a, b) => comparePersonName(a.name, b.name, 'asc'));

      setStaffList(staffRows);
    } catch (err) {
      console.error('[IncomingLettersConsole] Failed loading data:', err);
      setErrorMsg('Gagal memuat daftar surat masuk.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);

  const currentYear = String(formReceivedDate || '').slice(0, 4) || String(new Date().getFullYear());
  const nextAgendaPreview = useMemo(
    () => computeNextIncomingAgendaNumber(letters, currentYear),
    [letters, currentYear]
  );

  const resetRegisterForm = () => {
    setPreparedFile(null);
    setExternalFileUrl('');
    setDraftAiSuggestion(null);
    setAiModelUsed('');
    setFormSender('');
    setFormOriginalNumber('');
    setFormLetterDate(new Date().toISOString().slice(0, 10));
    setFormReceivedDate(new Date().toISOString().slice(0, 10));
    setFormSubject('');
    setFormSummary('');
    setFormClassCode(permendagriCatalog[0]?.code || '400.3.8');
    setFormUrgency('BIASA');
    setFormDeadlineDate('');
    setFormEventLocation('');
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (cameraInputRef.current) cameraInputRef.current.value = '';
  };

  const handleSelectFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawFile = e.target.files?.[0];
    if (!rawFile) return;
    setErrorMsg('');
    try {
      const prepared = await prepareIncomingLetterFile(rawFile, {
        allowOversizedPdfForAiOnly: storageMode === 'metadata_only',
      });
      setPreparedFile(prepared);
      if (prepared.wasCompressed) {
        showTempNotice(
          `Gambar dikompresi otomatis di browser: ${prepared.originalSizeKb} KB → ${prepared.preparedSizeKb} KB (hemat disk server!).`
        );
      }
      if (autoAiOnCapture) {
        void handleAiExtractIncoming(prepared);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal menyiapkan berkas surat masuk.');
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (cameraInputRef.current) cameraInputRef.current.value = '';
    }
  };

  const handleAiExtractIncoming = async (overrideFile?: PreparedIncomingFile) => {
    const targetFile = overrideFile || preparedFile;
    if (!targetFile) {
      setErrorMsg('Pilih atau foto berkas surat masuk terlebih dahulu agar bisa dibaca AI.');
      return;
    }
    setExtractingAi(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/ai/tu/extract-incoming-letter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          tenantId,
          imageBase64: targetFile.base64ForAi,
          mimeType: targetFile.mimeType,
          jenjang: letterhead.jenjang,
          schoolName: letterhead.schoolName || activeTenant?.name,
          staffRoster: staffList
            .filter((s) => s.role !== 'admin')
            .map((s) => ({ uid: s.uid, name: s.name, roleLabel: s.roleLabel })),
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'AI gagal membaca surat masuk.');
      }
      const d = json.data || {};
      if (d.sender) setFormSender(d.sender);
      if (d.originalNumber) setFormOriginalNumber(d.originalNumber);
      if (d.letterDate) setFormLetterDate(d.letterDate);
      if (d.subject) setFormSubject(d.subject);
      if (d.summary) setFormSummary(d.summary);
      if (d.classificationCode) setFormClassCode(d.classificationCode);
      if (d.urgency) setFormUrgency(d.urgency);
      if (d.deadlineDate) setFormDeadlineDate(d.deadlineDate);
      if (d.eventLocation) setFormEventLocation(d.eventLocation);
      if (d.aiSuggestion) setDraftAiSuggestion(d.aiSuggestion);
      setAiModelUsed(json.model || 'Gemini');
      showTempNotice(
        'AI selesai membaca surat masuk & menyusun draf rekomendasi disposisi! Silakan cek sekilas lalu simpan.'
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal membaca surat dengan AI. Anda tetap dapat mengisi manual.');
    } finally {
      setExtractingAi(false);
    }
  };

  const handleSaveIncomingLetter = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile?.uid) return;
    if (!formSender.trim() || !formSubject.trim()) {
      setErrorMsg('Asal / Pengirim dan Perihal surat wajib diisi.');
      return;
    }
    if (storageMode === 'external_link' && !externalFileUrl.trim()) {
      setErrorMsg('Tempel tautan Google Drive / URL lampiran pada mode Tautan Eksternal.');
      return;
    }

    setSavingLetter(true);
    setErrorMsg('');
    try {
      let savedFileUrl = '';
      let savedFileName = '';
      let savedMimeType = '';
      let savedSizeKb = 0;

      if (storageMode === 'uploaded_file' && preparedFile) {
        const fd = new FormData();
        const safeName = preparedFile.uploadFile.name.replace(/[^a-zA-Z0-9._\-]/g, '_');
        fd.append('file', preparedFile.uploadFile);
        fd.append('path', `incoming-letters/${tenantId}/${Date.now()}_${safeName}`);
        const upRes = await fetch('/api/storage/upload', {
          method: 'POST',
          credentials: 'include',
          body: fd,
        });
        const upJson = await upRes.json().catch(() => null);
        if (!upRes.ok || !upJson?.url) {
          throw new Error(upJson?.error || 'Gagal mengunggah lampiran surat masuk.');
        }
        savedFileUrl = upJson.url;
        savedFileName = preparedFile.uploadFile.name;
        savedMimeType = preparedFile.mimeType;
        savedSizeKb = preparedFile.preparedSizeKb;
      } else if (storageMode === 'external_link') {
        savedFileUrl = externalFileUrl.trim();
        savedFileName = 'Tautan Eksternal (Google Drive)';
        savedSizeKb = 0;
      }

      const now = Date.now();
      const docId = `inlet_${now}_${Math.random().toString(36).slice(2, 7)}`;
      const agendaCalc = computeNextIncomingAgendaNumber(letters, currentYear);

      const payload: IncomingLetterDocument = {
        id: docId,
        tenantId,
        agendaNumber: agendaCalc.agendaNumber,
        agendaSequence: agendaCalc.nextSeq,
        calendarYear: currentYear,
        originalNumber: formOriginalNumber.trim() || '-',
        sender: formSender.trim(),
        letterDate: formLetterDate,
        receivedDate: formReceivedDate,
        subject: formSubject.trim(),
        summary: formSummary.trim() || undefined,
        classificationCode: formClassCode,
        urgency: formUrgency,
        deadlineDate: formDeadlineDate || undefined,
        eventLocation: formEventLocation.trim() || undefined,
        storageMode,
        fileUrl: savedFileUrl || undefined,
        fileName: savedFileName || undefined,
        fileMimeType: savedMimeType || undefined,
        fileSizeKb: savedSizeKb,
        status: 'MENUNGGU_DISPOSISI',
        aiSuggestion: draftAiSuggestion || undefined,
        disposedToUids: [],
        followUps: [],
        createdByUid: profile.uid,
        createdByName: profile.name || profile.email || 'Tata Usaha',
        createdAt: now,
        updatedAt: now,
      };

      await setDoc(doc(db, 'incoming_letters', docId), payload);
      showTempNotice(
        `Surat masuk ${agendaCalc.agendaNumber} berhasil dicatat & notifikasi terkirim ke Kepala Sekolah untuk disposisi!`
      );
      resetRegisterForm();
      setShowRegisterForm(false);
      await loadAll();
    } catch (err: any) {
      console.error('[IncomingLettersConsole] Save error:', err);
      setErrorMsg(err?.message || 'Gagal menyimpan surat masuk.');
    } finally {
      setSavingLetter(false);
    }
  };

  const openDispositionModal = (letter: IncomingLetterDocument) => {
    setDisposingLetter(letter);
    setDispStaffSearch('');
    if (letter.disposition) {
      setDispTargetUids(letter.disposition.targetUids || []);
      setDispActions(sanitizeDispositionActions(letter.disposition.actions));
      setDispNote(letter.disposition.note || '');
      setDispDeadline(letter.disposition.deadlineDate || letter.deadlineDate || '');
    } else if (letter.aiSuggestion) {
      setDispTargetUids(letter.aiSuggestion.recommendedUids || []);
      setDispActions(sanitizeDispositionActions(letter.aiSuggestion.recommendedActions));
      setDispNote(letter.aiSuggestion.rationale || '');
      setDispDeadline(letter.deadlineDate || '');
    } else {
      setDispTargetUids([]);
      setDispActions(['TINDAK_LANJUTI']);
      setDispNote('');
      setDispDeadline(letter.deadlineDate || '');
    }
  };

  const submitDisposition = async (
    letter: IncomingLetterDocument,
    targetUids: string[],
    actions: DispositionActionCode[],
    note: string,
    deadlineDate: string,
    acceptedFromAi = false
  ) => {
    if (!profile?.uid) return;
    if (targetUids.length === 0) {
      alert('Pilih minimal 1 penerima disposisi (Waka / TU / Bendahara / Guru).');
      return;
    }
    setSavingDisposition(true);
    try {
      const staffByUid = new Map<string, StaffOption>(staffList.map((s) => [s.uid, s]));
      const targetNames = targetUids.map((uid) => staffByUid.get(uid)?.name || 'PTK');
      const now = Date.now();
      const existingByUid = new Map<string, IncomingLetterFollowUp>(
        (letter.followUps || []).map((f) => [f.uid, f])
      );
      const followUps = targetUids.map((uid) => {
        const prev = existingByUid.get(uid);
        const st = staffByUid.get(uid);
        return (
          prev || {
            uid,
            name: st?.name || 'PTK',
            roleLabel: st?.roleLabel || 'PTK',
            status: 'PENDING' as const,
            updatedAt: now,
          }
        );
      });

      await updateDoc(doc(db, 'incoming_letters', letter.id), {
        status: 'TERDISPOSISI',
        disposedToUids: targetUids,
        disposition: {
          disposedByUid: profile.uid,
          disposedByName: letterhead.principalName || profile.name || 'Kepala Sekolah',
          disposedAt: now,
          targetUids,
          targetNames,
          actions: sanitizeDispositionActions(actions),
          note: note.trim(),
          deadlineDate: deadlineDate || '',
          acceptedFromAi,
        },
        followUps,
        updatedAt: now,
      });

      setDisposingLetter(null);
      showTempNotice(
        `Disposisi ${letter.agendaNumber} berhasil disahkan & dikirim ke ${targetNames.join(', ')}!`
      );
      await loadAll();
    } catch (err: any) {
      console.error('[IncomingLettersConsole] Disposition error:', err);
      alert(err?.message || 'Gagal menyimpan disposisi Kepala Sekolah.');
    } finally {
      setSavingDisposition(false);
    }
  };

  const handleQuickAccAiDisposition = async (letter: IncomingLetterDocument) => {
    const sug = letter.aiSuggestion;
    if (!sug || sug.recommendedUids.length === 0) {
      openDispositionModal(letter);
      return;
    }
    const ok = window.confirm(
      `ACC Saran AI & Kirim Disposisi ${letter.agendaNumber}?\n\nPenerima: ${sug.recommendedNames.join(', ')}\nTindakan: ${sug.recommendedActions.map((a) => DISPOSITION_ACTION_META[a]?.label || a).join(', ')}\nCatatan: ${sug.rationale || '-'}`
    );
    if (!ok) return;
    await submitDisposition(
      letter,
      sug.recommendedUids,
      sug.recommendedActions,
      sug.rationale || 'Mohon segera ditindaklanjuti sesuai disposisi.',
      letter.deadlineDate || '',
      true
    );
  };

  const handleRecipientProgress = async (
    letter: IncomingLetterDocument,
    nextStatus: 'IN_PROGRESS' | 'DONE'
  ) => {
    if (!profile?.uid) return;
    const note =
      nextStatus === 'DONE'
        ? window.prompt('Catatan penyelesaian tindak lanjut (opsional):', '') ?? undefined
        : 'Sedang ditindaklanjuti';
    if (nextStatus === 'DONE' && note === undefined) return;
    const updated = applyIncomingLetterFollowUp({
      letter,
      actorUid: profile.uid,
      actorName: profile.name || profile.email || 'PTK',
      nextRecipientStatus: nextStatus,
      note,
    });
    await updateDoc(doc(db, 'incoming_letters', letter.id), {
      followUps: updated.followUps,
      status: updated.status,
      updatedAt: Date.now(),
    });
    showTempNotice(
      nextStatus === 'DONE'
        ? `Tindak lanjut ${letter.agendaNumber} ditandai SELESAI.`
        : `Tindak lanjut ${letter.agendaNumber} ditandai SEDANG DIPROSES.`
    );
    await loadAll();
  };

  const filteredLetters = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return letters.filter((l) => {
      if (statusFilter !== 'ALL' && l.status !== statusFilter) return false;
      if (!q) return true;
      return (
        l.agendaNumber.toLowerCase().includes(q) ||
        l.originalNumber.toLowerCase().includes(q) ||
        l.sender.toLowerCase().includes(q) ||
        l.subject.toLowerCase().includes(q) ||
        (l.disposition?.targetNames || []).some((n) => n.toLowerCase().includes(q))
      );
    });
  }, [letters, searchQuery, statusFilter]);

  const counts = useMemo(
    () => ({
      pending: letters.filter((l) => l.status === 'MENUNGGU_DISPOSISI').length,
      inProgress: letters.filter((l) => l.status === 'TERDISPOSISI' || l.status === 'DIPROSES').length,
      done: letters.filter((l) => l.status === 'SELESAI' || l.status === 'DIARSIPKAN').length,
      total: letters.length,
    }),
    [letters]
  );

  const handleExportCsv = () => {
    if (filteredLetters.length === 0) return;
    const rows = filteredLetters.map((l) => ({
      No_Agenda: l.agendaNumber,
      Tanggal_Terima: l.receivedDate,
      Klasifikasi_Permendagri83: l.classificationCode,
      Asal_Pengirim: l.sender,
      No_Surat_Asli: l.originalNumber,
      Tanggal_Surat: l.letterDate,
      Perihal: l.subject,
      Sifat: INCOMING_URGENCY_META[l.urgency]?.label || l.urgency,
      Tenggat: l.deadlineDate || '-',
      Disposisi_Ke: l.disposition?.targetNames?.join('; ') || '-',
      Instruksi_KS:
        l.disposition?.actions?.map((a) => DISPOSITION_ACTION_META[a]?.label || a).join('; ') || '-',
      Catatan_KS: l.disposition?.note || '-',
      Status: INCOMING_STATUS_META[l.status]?.label || l.status,
      Mode_Arsip: l.storageMode,
    }));
    exportToCSV(rows, `Buku_Agenda_Surat_Masuk_${new Date().getFullYear()}`);
  };

  return (
    <div className="space-y-5">
      {/* Header Banner */}
      <div
        data-tour="tour-incoming-header"
        className="bg-white rounded-2xl border border-slate-200 p-5 shadow-xs flex flex-col lg:flex-row lg:items-center justify-between gap-4"
      >
        <div>
          <h3 className="text-lg font-extrabold text-slate-900 flex items-center gap-2">
            <Inbox className="w-5 h-5 text-blue-600" />
            {isPrincipal ? 'Surat Masuk & Lembar Disposisi Kepala Sekolah' : 'Buku Agenda Surat Masuk (TU)'}
          </h3>
          <p className="text-xs text-slate-500 mt-1">
            Foto/scan surat masuk dengan <strong>AI Auto-Baca &amp; Saran Disposisi</strong> (hemat disk dengan kompresi otomatis ≤ 250 KB atau mode 0 KB), dilengkapi <strong>1-Klik ACC Kepala Sekolah</strong> &amp; notifikasi real-time.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={filteredLetters.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 disabled:opacity-40"
          >
            <FileDown className="w-3.5 h-3.5 text-emerald-600" /> CSV Agenda
          </button>
          <button
            type="button"
            onClick={() =>
              void downloadIncomingAgendaBookPdf(
                filteredLetters,
                letterhead,
                `Tahun ${new Date().getFullYear()}`
              )
            }
            disabled={filteredLetters.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 disabled:opacity-40"
          >
            <Printer className="w-3.5 h-3.5 text-slate-700" /> Cetak Buku Agenda
          </button>
          <button
            type="button"
            onClick={() => setShowRegisterForm((v) => !v)}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-xs"
          >
            {showRegisterForm ? <X className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
            {showRegisterForm ? 'Tutup Form' : 'Catat / Foto Surat Masuk'}
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white rounded-xl border border-amber-200 p-4 shadow-2xs">
          <div className="text-[11px] font-bold uppercase tracking-wider text-amber-700">
            Menunggu Disposisi KS
          </div>
          <div className="text-2xl font-extrabold text-amber-700 mt-1">{counts.pending}</div>
        </div>
        <div className="bg-white rounded-xl border border-blue-200 p-4 shadow-2xs">
          <div className="text-[11px] font-bold uppercase tracking-wider text-blue-700">
            Terdisposisi / Diproses
          </div>
          <div className="text-2xl font-extrabold text-blue-700 mt-1">{counts.inProgress}</div>
        </div>
        <div className="bg-white rounded-xl border border-emerald-200 p-4 shadow-2xs">
          <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-700">
            Selesai Ditindaklanjuti
          </div>
          <div className="text-2xl font-extrabold text-emerald-700 mt-1">{counts.done}</div>
        </div>
        <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-2xs">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Total Buku Agenda
          </div>
          <div className="text-2xl font-extrabold text-slate-900 mt-1">{counts.total}</div>
        </div>
      </div>

      {notice && (
        <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {errorMsg && (
        <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-800 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Register Incoming Letter Form (Photo/Scan + AI Extract + 3 Disk-Saving Modes) */}
      {showRegisterForm && (
        <form
          onSubmit={handleSaveIncomingLetter}
          className="bg-white rounded-2xl border border-blue-200 p-5 sm:p-6 shadow-sm space-y-4 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
            <div>
              <h4 className="font-bold text-slate-900 text-sm">
                Registrasi Surat Masuk Baru — No. Agenda Otomatis:{' '}
                <span className="font-mono text-blue-700">{nextAgendaPreview.agendaNumber}</span>
              </h4>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Nomor agenda surat masuk terpisah dari nomor urut surat keluar/SK sekolah.
              </p>
            </div>
          </div>

          {/* 3-Tier Disk-Saving Storage Mode Selector */}
          <div className="space-y-2">
            <label className="block font-bold text-slate-700">
              1. Mode Penyimpanan Lampiran (Pengaman Kuota Disk Server)
            </label>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
              <button
                type="button"
                onClick={() => setStorageMode('uploaded_file')}
                className={`p-3 rounded-xl border text-left transition-colors ${
                  storageMode === 'uploaded_file'
                    ? 'bg-blue-50 border-blue-400 ring-1 ring-blue-200'
                    : 'bg-white border-slate-200 hover:bg-slate-50'
                }`}
              >
                <div className="font-bold text-slate-900 flex items-center gap-1.5">
                  <Camera className="w-3.5 h-3.5 text-blue-600" /> Foto / Scan / PDF (Rekomendasi)
                </div>
                <p className="text-[11px] text-slate-600 mt-0.5">
                  Foto HP otomatis dikompresi ke ~150–250 KB. PDF maks 3 MB.
                </p>
              </button>
              <button
                type="button"
                onClick={() => setStorageMode('metadata_only')}
                className={`p-3 rounded-xl border text-left transition-colors ${
                  storageMode === 'metadata_only'
                    ? 'bg-emerald-50 border-emerald-400 ring-1 ring-emerald-200'
                    : 'bg-white border-slate-200 hover:bg-slate-50'
                }`}
              >
                <div className="font-bold text-slate-900 flex items-center gap-1.5">
                  <HardDrive className="w-3.5 h-3.5 text-emerald-600" /> Baca AI &amp; Simpan Teks Saja (0 KB)
                </div>
                <p className="text-[11px] text-slate-600 mt-0.5">
                  AI membaca foto/PDF lalu hanya menyimpan data &amp; ringkasan (hemat 100% disk).
                </p>
              </button>
              <button
                type="button"
                onClick={() => setStorageMode('external_link')}
                className={`p-3 rounded-xl border text-left transition-colors ${
                  storageMode === 'external_link'
                    ? 'bg-indigo-50 border-indigo-400 ring-1 ring-indigo-200'
                    : 'bg-white border-slate-200 hover:bg-slate-50'
                }`}
              >
                <div className="font-bold text-slate-900 flex items-center gap-1.5">
                  <LinkIcon className="w-3.5 h-3.5 text-indigo-600" /> Tautan Google Drive (0 KB)
                </div>
                <p className="text-[11px] text-slate-600 mt-0.5">
                  Cocok untuk surat berlampiran tebal &gt; 3 MB (Juknis / Pedoman).
                </p>
              </button>
            </div>
          </div>

          {/* File Picker + Direct Camera + AI Vision Trigger */}
          {storageMode !== 'external_link' ? (
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-2">
                <input
                  ref={cameraInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={(e) => void handleSelectFile(e)}
                  className="hidden"
                />
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*,application/pdf"
                  onChange={(e) => void handleSelectFile(e)}
                  className="hidden"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => cameraInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold shadow-xs"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    Foto Langsung (Kamera)
                  </button>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 font-bold"
                  >
                    <Upload className="w-3.5 h-3.5 text-blue-600" />
                    {preparedFile ? 'Ganti dari Galeri / PDF' : 'Pilih Galeri / PDF'}
                  </button>
                  {preparedFile && (
                    <span className="text-xs font-semibold text-emerald-700">
                      ✓ {preparedFile.uploadFile.name} ({preparedFile.preparedSizeKb} KB
                      {preparedFile.wasCompressed ? `, dari ${preparedFile.originalSizeKb} KB` : ''})
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-indigo-800 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={autoAiOnCapture}
                      onChange={(e) => setAutoAiOnCapture(e.target.checked)}
                      className="rounded border-indigo-300 text-indigo-600 focus:ring-indigo-500"
                    />
                    Otomatis baca AI setelah foto/berkas dipilih
                  </label>
                  <p className="text-[11px] text-slate-500">
                    {storageMode === 'metadata_only'
                      ? 'Berkas hanya dibaca AI lalu tidak disimpan ke disk server (0 KB).'
                      : 'Foto dikompresi otomatis di perangkat (~180 KB); PDF maks 3 MB.'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={!preparedFile || extractingAi}
                onClick={() => void handleAiExtractIncoming()}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-45 text-white font-bold shadow-xs shrink-0"
              >
                <Sparkles className={`w-4 h-4 ${extractingAi ? 'animate-pulse' : ''}`} />
                {extractingAi ? 'AI Membaca Surat...' : 'Baca Ulang dengan AI (BYOK)'}
              </button>
            </div>
          ) : (
            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                Tautan Google Drive / URL Lampiran Surat *
              </label>
              <input
                type="url"
                required
                value={externalFileUrl}
                onChange={(e) => setExternalFileUrl(e.target.value)}
                placeholder="https://drive.google.com/file/d/..."
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs"
              />
            </div>
          )}

          {/* AI Recommendation Preview Banner */}
          {draftAiSuggestion && (
            <div className="rounded-xl bg-indigo-50/80 border border-indigo-200 p-3.5 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold text-indigo-900 flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-indigo-600" />
                  Draf Saran Disposisi AI untuk Kepala Sekolah ({aiModelUsed})
                </span>
              </div>
              <div className="text-xs text-indigo-950">
                <strong>Disarankan ke:</strong>{' '}
                {draftAiSuggestion.recommendedNames.length > 0
                  ? draftAiSuggestion.recommendedNames.join(', ')
                  : 'Ditentukan Kepala Sekolah'}{' '}
                • <strong>Instruksi:</strong>{' '}
                {draftAiSuggestion.recommendedActions
                  .map((a) => DISPOSITION_ACTION_META[a]?.label || a)
                  .join(', ')}
              </div>
              {draftAiSuggestion.rationale && (
                <p className="text-[11px] text-indigo-800">{draftAiSuggestion.rationale}</p>
              )}
            </div>
          )}

          {/* Editable Metadata Fields */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Asal / Instansi Pengirim *</label>
              <input
                type="text"
                required
                value={formSender}
                onChange={(e) => setFormSender(e.target.value)}
                placeholder="Contoh: Cabang Dinas Pendidikan Wilayah Kab. Malang"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Nomor Surat Asli</label>
              <input
                type="text"
                value={formOriginalNumber}
                onChange={(e) => setFormOriginalNumber(e.target.value)}
                placeholder="Contoh: 421/102/101.6.10/2027"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs font-mono"
              />
            </div>
            <div className="md:col-span-2">
              <label className="block font-semibold text-slate-700 mb-1">Perihal / Pokok Surat *</label>
              <input
                type="text"
                required
                value={formSubject}
                onChange={(e) => setFormSubject(e.target.value)}
                placeholder="Contoh: Undangan Rapat Koordinasi Pelaksanaan ANBK 2027"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs font-semibold"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Tanggal Surat Asli</label>
              <input
                type="date"
                value={formLetterDate}
                onChange={(e) => setFormLetterDate(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Tanggal Diterima Sekolah</label>
              <input
                type="date"
                value={formReceivedDate}
                onChange={(e) => setFormReceivedDate(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                Klasifikasi Arsip (Permendagri No. 83/2022)
              </label>
              <select
                value={formClassCode}
                onChange={(e) => setFormClassCode(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs bg-white"
              >
                {permendagriCatalog.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.code} — {c.title}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Sifat / Tingkat Urgensi</label>
              <select
                value={formUrgency}
                onChange={(e) => setFormUrgency(e.target.value as IncomingLetterUrgency)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs bg-white font-semibold"
              >
                <option value="BIASA">Biasa</option>
                <option value="PENTING">Penting</option>
                <option value="SEGERA">Segera / Mendesak (Notif Urgent KS)</option>
                <option value="RAHASIA">Rahasia (Hanya KS &amp; Penerima Disposisi)</option>
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                Tanggal Kegiatan / Tenggat (Opsional)
              </label>
              <input
                type="date"
                value={formDeadlineDate}
                onChange={(e) => setFormDeadlineDate(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                Lokasi Kegiatan (Opsional)
              </label>
              <input
                type="text"
                value={formEventLocation}
                onChange={(e) => setFormEventLocation(e.target.value)}
                placeholder="Contoh: Aula Cabang Dinas Pendidikan"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs"
              />
            </div>
            <div className="md:col-span-2">
              <label className="block font-semibold text-slate-700 mb-1">
                Ringkasan Singkat untuk Kepala Sekolah (Opsional)
              </label>
              <textarea
                rows={2}
                value={formSummary}
                onChange={(e) => setFormSummary(e.target.value)}
                placeholder="Ringkasan 1-2 kalimat agar Kepala Sekolah cepat memahami inti surat..."
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs"
              />
            </div>
          </div>

          <div className="pt-3 border-t border-slate-100 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                resetRegisterForm();
                setShowRegisterForm(false);
              }}
              className="px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 font-semibold"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={savingLetter}
              className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-bold shadow-xs"
            >
              <Send className="w-3.5 h-3.5" />
              {savingLetter ? 'Menyimpan...' : 'Simpan & Ajukan Disposisi ke KS'}
            </button>
          </div>
        </form>
      )}

      {/* Search & Filter Bar + Letters List */}
      <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 flex-1">
            <div className="relative flex-1 min-w-[220px] max-w-sm">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Cari no. agenda, pengirim, perihal, penerima..."
                className="w-full pl-8 pr-3 py-2 text-xs border border-slate-300 rounded-lg outline-none focus:border-blue-500"
              />
            </div>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as any)}
              className="border border-slate-300 rounded-lg px-3 py-2 text-xs font-semibold bg-white"
            >
              <option value="ALL">Semua Status ({letters.length})</option>
              <option value="MENUNGGU_DISPOSISI">Menunggu Disposisi KS ({counts.pending})</option>
              <option value="TERDISPOSISI">Terdisposisi</option>
              <option value="DIPROSES">Sedang Diproses</option>
              <option value="SELESAI">Selesai Ditindaklanjuti</option>
            </select>
          </div>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-600"
            title="Segarkan"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {loading ? (
          <div className="py-10 text-center text-xs text-slate-500">Memuat buku agenda surat masuk...</div>
        ) : filteredLetters.length === 0 ? (
          <div className="py-10 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-center text-xs text-slate-500">
            Belum ada surat masuk pada filter ini. Klik <strong>Catat / Foto Surat Masuk</strong> untuk memulai.
          </div>
        ) : (
          <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
            {filteredLetters.map((item) => {
              const urgMeta = INCOMING_URGENCY_META[item.urgency] || INCOMING_URGENCY_META.BIASA;
              const stMeta = INCOMING_STATUS_META[item.status] || INCOMING_STATUS_META.MENUNGGU_DISPOSISI;
              const isMyDisposition = Boolean(
                profile?.uid && (item.disposedToUids || []).includes(profile.uid)
              );
              const myFollowUp = item.followUps?.find((f) => f.uid === profile?.uid);

              return (
                <div key={item.id} className="p-4 bg-white hover:bg-slate-50/60 space-y-3">
                  <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                    <div className="space-y-1.5 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-[11px] font-bold px-2 py-0.5 rounded bg-slate-900 text-white">
                          {item.agendaNumber}
                        </span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${urgMeta.badgeClass}`}>
                          {urgMeta.label}
                        </span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${stMeta.badgeClass}`}>
                          {stMeta.label}
                        </span>
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
                          {item.classificationCode}
                        </span>
                        <span className="text-[10px] text-slate-400">
                          {item.storageMode === 'uploaded_file'
                            ? `Lampiran (${item.fileSizeKb || 0} KB)`
                            : item.storageMode === 'external_link'
                              ? 'Link Drive (0 KB)'
                              : 'Teks Saja (0 KB)'}
                        </span>
                      </div>

                      <div className="font-bold text-sm text-slate-900">{item.subject}</div>
                      <div className="text-xs text-slate-600 flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>
                          Dari: <strong>{item.sender}</strong>
                        </span>
                        <span className="font-mono text-[11px]">No: {item.originalNumber || '-'}</span>
                        <span>Diterima: {fmtDateShort(item.receivedDate)}</span>
                        {item.deadlineDate && (
                          <span className="inline-flex items-center gap-1 text-rose-700 font-semibold">
                            <Calendar className="w-3 h-3" /> Tenggat: {fmtDateShort(item.deadlineDate)}
                          </span>
                        )}
                        {item.eventLocation && (
                          <span className="inline-flex items-center gap-1 text-slate-600">
                            <MapPin className="w-3 h-3" /> {item.eventLocation}
                          </span>
                        )}
                      </div>

                      {item.summary && (
                        <p className="text-xs text-slate-700 bg-slate-50 border border-slate-200/80 rounded-lg px-3 py-2 leading-relaxed">
                          {item.summary}
                        </p>
                      )}

                      {/* AI Suggestion Box for Principal on Pending Letters (1-Click ACC!) */}
                      {isPrincipal &&
                        item.status === 'MENUNGGU_DISPOSISI' &&
                        item.aiSuggestion &&
                        item.aiSuggestion.recommendedUids.length > 0 && (
                          <div className="rounded-xl bg-indigo-50/80 border border-indigo-200 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                            <div className="text-xs space-y-0.5">
                              <div className="font-bold text-indigo-900 flex items-center gap-1.5">
                                <Sparkles className="w-3.5 h-3.5 text-indigo-600" />
                                Saran Disposisi AI: {item.aiSuggestion.recommendedNames.join(', ')}
                              </div>
                              <div className="text-[11px] text-indigo-800">
                                Instruksi:{' '}
                                <strong>
                                  {item.aiSuggestion.recommendedActions
                                    .map((a) => DISPOSITION_ACTION_META[a]?.label || a)
                                    .join(', ')}
                                </strong>
                                {item.aiSuggestion.rationale ? ` — ${item.aiSuggestion.rationale}` : ''}
                              </div>
                            </div>
                            <button
                              type="button"
                              disabled={savingDisposition}
                              onClick={() => void handleQuickAccAiDisposition(item)}
                              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold shrink-0 shadow-2xs"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              ACC Saran AI &amp; Kirim
                            </button>
                          </div>
                        )}

                      {/* Active Disposition Summary */}
                      {item.disposition && (
                        <div className="rounded-xl bg-blue-50/60 border border-blue-200/80 p-3 text-xs space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <strong className="text-blue-950">Disposisi KS ke:</strong>
                            <span className="font-semibold text-blue-800">
                              {item.disposition.targetNames.join(', ')}
                            </span>
                            <span className="text-slate-400">•</span>
                            <span className="text-blue-900 font-medium">
                              {item.disposition.actions
                                .map((a) => DISPOSITION_ACTION_META[a]?.label || a)
                                .join(', ')}
                            </span>
                          </div>
                          {item.disposition.note && (
                            <div className="text-slate-700 italic">&ldquo;{item.disposition.note}&rdquo;</div>
                          )}
                          {item.followUps && item.followUps.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 pt-1">
                              {item.followUps.map((f) => (
                                <span
                                  key={f.uid}
                                  className={`px-2 py-0.5 rounded-md text-[10px] font-semibold border ${
                                    f.status === 'DONE'
                                      ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                      : f.status === 'IN_PROGRESS'
                                        ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                                        : 'bg-white text-slate-600 border-slate-200'
                                  }`}
                                  title={f.note || ''}
                                >
                                  {f.name}:{' '}
                                  {f.status === 'DONE'
                                    ? '✓ Selesai'
                                    : f.status === 'IN_PROGRESS'
                                      ? 'Diproses'
                                      : 'Menunggu'}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Right Action Buttons */}
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      {item.fileUrl && (
                        item.storageMode === 'external_link' ? (
                          <a
                            href={item.fileUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold"
                          >
                            <ExternalLink className="w-3.5 h-3.5" /> Buka Drive
                          </a>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setViewingAttachment(item)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold"
                          >
                            <Eye className="w-3.5 h-3.5" /> Lihat Scan
                          </button>
                        )
                      )}

                      {isPrincipal && (
                        <button
                          type="button"
                          onClick={() => openDispositionModal(item)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold"
                        >
                          <Send className="w-3.5 h-3.5" />
                          {item.disposition ? 'Ubah Disposisi' : 'Disposisi KS'}
                        </button>
                      )}

                      {item.disposition && (
                        <button
                          type="button"
                          onClick={() => void downloadIncomingDispositionSheetPdf(item, letterhead)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold"
                          title="Cetak Lembar Disposisi A4"
                        >
                          <Printer className="w-3.5 h-3.5" /> Lembar Disposisi
                        </button>
                      )}

                      {onCreateSuratTugas && (
                        <button
                          type="button"
                          onClick={() => onCreateSuratTugas(item)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-800 text-xs font-semibold"
                          title="Buat Surat Tugas dengan dasar surat masuk ini"
                        >
                          <FileText className="w-3.5 h-3.5" /> Buat Surat Tugas
                        </button>
                      )}

                      {isMyDisposition && myFollowUp?.status !== 'DONE' && (
                        <button
                          type="button"
                          onClick={() =>
                            void handleRecipientProgress(
                              item,
                              myFollowUp?.status === 'IN_PROGRESS' ? 'DONE' : 'IN_PROGRESS'
                            )
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          {myFollowUp?.status === 'IN_PROGRESS' ? 'Tandai Selesai' : 'Proses'}
                        </button>
                      )}

                      {(isPrincipal || item.status === 'MENUNGGU_DISPOSISI') && (
                        <button
                          type="button"
                          onClick={async () => {
                            if (!window.confirm(`Hapus surat masuk ${item.agendaNumber}?`)) return;
                            await deleteDoc(doc(db, 'incoming_letters', item.id));
                            await loadAll();
                          }}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50"
                          title="Hapus surat masuk"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Modal Lembar Disposisi Digital (Kepala Sekolah) */}
      {disposingLetter && (
        <div className="fixed inset-0 z-[75] flex items-center justify-center bg-slate-950/65 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
              <div>
                <h3 className="font-bold text-slate-900 text-sm sm:text-base">
                  Lembar Disposisi Kepala Sekolah — {disposingLetter.agendaNumber}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5 truncate max-w-md">
                  {disposingLetter.sender} • {disposingLetter.subject}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDisposingLetter(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-4 text-xs">
              {disposingLetter.urgency === 'RAHASIA' && (
                <div className="p-3 rounded-xl bg-purple-50 border border-purple-200 text-purple-900 flex items-center gap-2 font-semibold">
                  <ShieldAlert className="w-4 h-4 text-purple-600 shrink-0" />
                  <span>
                    Surat Rahasia: Hanya Anda dan penerima disposisi yang dipilih di bawah ini yang dapat membaca isi &amp; lampirannya.
                  </span>
                </div>
              )}

              {/* Target Recipients Multi-Select */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="font-bold text-slate-800">
                    1. Diteruskan Kepada ({dispTargetUids.length} terpilih) *
                  </label>
                  <input
                    type="text"
                    value={dispStaffSearch}
                    onChange={(e) => setDispStaffSearch(e.target.value)}
                    placeholder="Cari nama / jabatan..."
                    className="border border-slate-300 rounded-lg px-2.5 py-1 text-xs w-48"
                  />
                </div>
                <div className="max-h-44 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100">
                  {staffList
                    .filter((s) => {
                      const q = dispStaffSearch.trim().toLowerCase();
                      if (!q) return true;
                      return (
                        s.name.toLowerCase().includes(q) || s.roleLabel.toLowerCase().includes(q)
                      );
                    })
                    .map((s) => {
                      const checked = dispTargetUids.includes(s.uid);
                      return (
                        <label
                          key={s.uid}
                          className={`flex items-center justify-between px-3 py-2 cursor-pointer ${
                            checked ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                          }`}
                        >
                          <div className="flex items-center gap-2.5">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setDispTargetUids((prev) =>
                                  prev.includes(s.uid)
                                    ? prev.filter((id) => id !== s.uid)
                                    : [...prev, s.uid]
                                )
                              }
                              className="rounded text-blue-600"
                            />
                            <span className="font-semibold text-slate-900">{s.name}</span>
                          </div>
                          <span className="text-[11px] font-medium px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                            {s.roleLabel}
                          </span>
                        </label>
                      );
                    })}
                </div>
              </div>

              {/* Instruction Checkboxes */}
              <div className="space-y-2">
                <label className="font-bold text-slate-800 block">2. Instruksi / Tindakan *</label>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {DISPOSITION_ACTION_CODES.map((code) => {
                    const checked = dispActions.includes(code);
                    return (
                      <label
                        key={code}
                        className={`flex items-center gap-2 px-3 py-2 rounded-xl border cursor-pointer font-semibold ${
                          checked
                            ? 'bg-blue-50 border-blue-400 text-blue-900'
                            : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setDispActions((prev) =>
                              prev.includes(code)
                                ? prev.filter((c) => c !== code)
                                : [...prev, code]
                            )
                          }
                          className="rounded text-blue-600"
                        />
                        <span>{DISPOSITION_ACTION_META[code].label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* Note & Deadline */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="font-bold text-slate-800 block mb-1">
                    3. Catatan / Arahan Khusus Kepala Sekolah
                  </label>
                  <textarea
                    rows={3}
                    value={dispNote}
                    onChange={(e) => setDispNote(e.target.value)}
                    placeholder="Contoh: Mohon hadiri rapat & laporkan hasilnya besok pagi..."
                    className="w-full border border-slate-300 rounded-xl px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="font-bold text-slate-800 block mb-1">Batas Waktu (Opsional)</label>
                  <input
                    type="date"
                    value={dispDeadline}
                    onChange={(e) => setDispDeadline(e.target.value)}
                    className="w-full border border-slate-300 rounded-xl px-3 py-2 text-xs"
                  />
                </div>
              </div>
            </div>

            <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDisposingLetter(null)}
                className="px-4 py-2 rounded-xl border border-slate-300 bg-white text-slate-700 text-xs font-semibold"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={savingDisposition || dispTargetUids.length === 0}
                onClick={() =>
                  void submitDisposition(
                    disposingLetter,
                    dispTargetUids,
                    dispActions,
                    dispNote,
                    dispDeadline,
                    false
                  )
                }
                className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold shadow-xs"
              >
                <Send className="w-3.5 h-3.5" />
                {savingDisposition ? 'Mengirim...' : 'ACC & Kirim Disposisi'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Preview Attachment Scan/PDF */}
      {viewingAttachment && viewingAttachment.fileUrl && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/75 backdrop-blur-xs p-4"
          onClick={() => setViewingAttachment(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="font-bold text-sm text-slate-900 truncate">
                  {viewingAttachment.agendaNumber} — {viewingAttachment.subject}
                </div>
                <div className="text-xs text-slate-500">
                  {viewingAttachment.sender} • No: {viewingAttachment.originalNumber}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <a
                  href={viewingAttachment.fileUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-bold"
                >
                  <ExternalLink className="w-3.5 h-3.5" /> Buka Tab Baru
                </a>
                <button
                  type="button"
                  onClick={() => setViewingAttachment(null)}
                  className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-auto bg-slate-100 p-4 flex items-center justify-center">
              {viewingAttachment.fileMimeType === 'application/pdf' ||
              /\.pdf(\?|$)/i.test(viewingAttachment.fileUrl) ? (
                <iframe
                  src={viewingAttachment.fileUrl}
                  title={viewingAttachment.subject}
                  className="w-full h-[74vh] rounded-lg border border-slate-200 bg-white"
                />
              ) : (
                <img
                  src={viewingAttachment.fileUrl}
                  alt={viewingAttachment.subject}
                  className="max-w-full max-h-[76vh] object-contain rounded-lg shadow-sm border border-slate-200 bg-white"
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
