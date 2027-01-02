import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ShieldCheck,
  FileText,
  Sparkles,
  Upload,
  CheckCircle2,
  XCircle,
  Eye,
  PenTool,
  Award,
  Search,
  RefreshCw,
  Trash2,
  ShieldAlert,
  Settings,
  Plus,
  Users,
  Building2,
} from 'lucide-react';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { useAuth } from '../../contexts/AuthContext';
import { useTenant } from '../../foundation/tenant/TenantContext';
import { usePeriod } from '../../contexts/PeriodContext';
import { comparePersonName } from '../../lib/sortUtils';
import { getCurriculumMasterResult } from '../../domains/teacher/services';
import { isPlatformStaffUser } from '../../foundation/security/platformRoles';
import {
  TeacherLegalDocument,
  SchoolLetterheadInfo,
  LegalDocKind,
  LegalIssuerInstitution,
  TeachingAssignmentRow,
  ExtraTaskEquivalencyRow,
  ExtraTaskCategory,
  LEGAL_DOC_KIND_META,
  LEGAL_DOC_STATUS_META,
  toRomanMonth,
} from '../../domains/legal/legalDocumentTypes';
import {
  DEFAULT_SK_KBM_LEGAL_BASIS,
  DEFAULT_SURAT_TUGAS_LEGAL_BASIS,
  EXTRA_TASK_CATEGORY_META,
  EXTRA_TASK_EQUIVALENCY_PRESETS,
  buildSkWorkloadDecisionText,
  computeSkWorkloadTotals,
  extractTeacherCurriculumWorkloadDraft,
  resolveExtraTaskCategory,
} from '../../domains/legal/skWorkloadUtils';
import {
  listSchoolLegalDocs,
  loadSchoolLetterhead,
  loadSchoolNumberingConfig,
  computeUnifiedNextSequence,
  savePrincipalESignConfig,
  createAppGeneratedLegalDoc,
  signLegalDocument,
  revokeLegalDocument,
  uploadExternalLegalDoc,
  verifyTeacherCertificate,
  deleteLegalDraft,
  buildBulkTeachingAssignmentDraftPayloads,
} from '../../domains/legal/legalDocumentService';
import {
  DOC_TYPE_INFIX_OPTIONS,
  deriveSchoolShortCode,
  formatPermendagri83DocNumber,
  getDefaultClassificationForLegalKind,
  getPermendagri83Catalog,
  type SchoolLetterNumberingConfig,
} from '../../domains/legal/permendagri83Numbering';
import LegalDocumentPreviewModal from './LegalDocumentPreviewModal';
import SchoolLetterheadConfigCard from '../common/SchoolLetterheadConfigCard';
import SchoolLegalVaultPanel from './SchoolLegalVaultPanel';

export interface SuratTugasPrefillPayload {
  title: string;
  legalBasis: string;
  taskPeriod: string;
  taskLocation: string;
  contentText: string;
  recipientUid?: string;
}

interface LegalDocumentsConsoleProps {
  mode: 'principal' | 'tu';
  initialSuratTugasPrefill?: SuratTugasPrefillPayload | null;
  onPrefillConsumed?: () => void;
}

interface TeacherOption {
  uid: string;
  name: string;
  email: string;
  nip: string;
  roleLabel?: string;
}

const PTK_LEGAL_ROLES = new Set(['admin', 'curriculum', 'teacher', 'tu', 'bendahara', 'admission_staff']);
const PTK_ROLE_LABELS: Record<string, string> = {
  admin: 'Kepala Sekolah',
  curriculum: 'Waka Kurikulum',
  teacher: 'Guru',
  tu: 'Tata Usaha',
  bendahara: 'Bendahara',
  admission_staff: 'Panitia PPDB',
  super_admin: 'Admin Sekolah',
};

export default function LegalDocumentsConsole({
  mode,
  initialSuratTugasPrefill,
  onPrefillConsumed,
}: LegalDocumentsConsoleProps) {
  const { profile } = useAuth();
  const { activeTenant } = useTenant();
  const { activeYear, activeSemester } = usePeriod();
  const tenantId = activeTenant?.id || 'default';

  // Strict RBAC Segregation of Duties: ONLY Principal console may E-Sign or Revoke SK
  const canESign = mode === 'principal';

  const [subTab, setSubTab] = useState<'school_vault' | 'queue' | 'create' | 'bulk_sk' | 'upload_external' | 'certificates' | 'esign_setup'>(
    canESign ? 'school_vault' : 'bulk_sk'
  );

  const [docs, setDocs] = useState<TeacherLegalDocument[]>([]);
  const [teachers, setTeachers] = useState<TeacherOption[]>([]);
  const [letterhead, setLetterhead] = useState<SchoolLetterheadInfo>({
    schoolName: activeTenant?.name || 'Sekolah',
  });
  const [currMaster, setCurrMaster] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState('');
  const [filterStatus, setFilterStatus] = useState<string>('ALL');
  const [previewDoc, setPreviewDoc] = useState<TeacherLegalDocument | null>(null);
  const [draftPreviewDoc, setDraftPreviewDoc] = useState<TeacherLegalDocument | null>(null);
  const [draftPreviewCanConfirmSingle, setDraftPreviewCanConfirmSingle] = useState(false);

  // Unified Permendagri 83/2022 Numbering State
  const [numberingConfig, setNumberingConfig] = useState<SchoolLetterNumberingConfig | null>(null);
  const [unifiedNextSeq, setUnifiedNextSeq] = useState<number>(1);

  // Single App-Generated Letter/SK Form
  const [singleKind, setSingleKind] = useState<LegalDocKind>('SURAT_TUGAS');
  const [singleRecipientUid, setSingleRecipientUid] = useState('');
  const [singleClassCode, setSingleClassCode] = useState('400.3.10');
  const [singleInfix, setSingleInfix] = useState('ST');
  const [singleDocNumber, setSingleDocNumber] = useState('');
  const [singleTitle, setSingleTitle] = useState('');
  const [singleIssuedDate, setSingleIssuedDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [singleLegalBasis, setSingleLegalBasis] = useState(DEFAULT_SURAT_TUGAS_LEGAL_BASIS);
  const [singleTaskPeriod, setSingleTaskPeriod] = useState('');
  const [singleTaskLocation, setSingleTaskLocation] = useState('');
  const [singleContent, setSingleContent] = useState('');
  const [singleIncludeWorkloadTable, setSingleIncludeWorkloadTable] = useState(false);
  const [singleTeachingRows, setSingleTeachingRows] = useState<TeachingAssignmentRow[]>([]);
  const [singleExtraTaskRows, setSingleExtraTaskRows] = useState<ExtraTaskEquivalencyRow[]>([]);
  const [singleHomeroomClass, setSingleHomeroomClass] = useState('');
  const [singlePiketDays, setSinglePiketDays] = useState<string[]>([]);
  const [signImmediately, setSignImmediately] = useState(false);
  const [savingSingle, setSavingSingle] = useState(false);

  // Bulk SK Tugas Mengajar Generator Form (Permendagri 83/2022 default Kurikulum)
  const [bulkPrefix, setBulkPrefix] = useState('400.3.8.1');
  const [bulkInfix, setBulkInfix] = useState('SK-KBM');
  const [bulkStartSeq, setBulkStartSeq] = useState(1);
  const [bulkIssuedDate, setBulkIssuedDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [bulkLegalBasis, setBulkLegalBasis] = useState(DEFAULT_SK_KBM_LEGAL_BASIS);
  const [generatingBulk, setGeneratingBulk] = useState(false);

  // External PDF Upload (SK Yayasan / SK Dinas) Form
  const [extKind, setExtKind] = useState<LegalDocKind>('SK_YAYASAN');
  const [extInstitution, setExtInstitution] = useState<LegalIssuerInstitution>('YAYASAN');
  const [extIssuerLabel, setExtIssuerLabel] = useState('');
  const [extRecipientUid, setExtRecipientUid] = useState('');
  const [extDocNumber, setExtDocNumber] = useState('');
  const [extTitle, setExtTitle] = useState('');
  const [extIssuedDate, setExtIssuedDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [extFileUrl, setExtFileUrl] = useState('');
  const [extFileName, setExtFileName] = useState('');
  const [uploadingExt, setUploadingExt] = useState(false);
  const [savingExt, setSavingExt] = useState(false);
  const extFileRef = useRef<HTMLInputElement | null>(null);

  // Principal E-Sign Specimen Config State
  const [cfgPrincipalName, setCfgPrincipalName] = useState('');
  const [cfgPrincipalNip, setCfgPrincipalNip] = useState('');
  const [cfgFoundationName, setCfgFoundationName] = useState('');
  const [cfgSigUrl, setCfgSigUrl] = useState('');
  const [uploadingSig, setUploadingSig] = useState(false);
  const [savingCfg, setSavingCfg] = useState(false);
  const sigFileRef = useRef<HTMLInputElement | null>(null);

  const showNotice = (msg: string) => {
    setStatusBanner(msg);
    setTimeout(() => setStatusBanner(''), 5000);
  };

  const loadAll = async () => {
    setLoading(true);
    try {
      const currentYear = String(new Date().getFullYear());
      const [docsList, lh, currRes, usersSnap, seqRes] = await Promise.all([
        listSchoolLegalDocs(tenantId),
        loadSchoolLetterhead(tenantId, activeTenant?.name),
        getCurriculumMasterResult().catch(() => null),
        getDocs(collection(db, 'users')).catch(() => null),
        computeUnifiedNextSequence(tenantId, currentYear, activeTenant?.name),
      ]);

      setDocs(docsList);
      setLetterhead(lh);
      setNumberingConfig(seqRes.config);
      setUnifiedNextSeq(seqRes.nextSeq);
      setCfgPrincipalName(lh.principalName || (canESign ? profile?.name || '' : ''));
      setCfgPrincipalNip(lh.principalNip || '');
      setCfgFoundationName(lh.foundationName || '');
      setCfgSigUrl(lh.principalSignatureUrl || '');
      if (!extIssuerLabel && lh.foundationName) {
        setExtIssuerLabel(lh.foundationName);
      }

      const currData = currRes?.isSuccess ? currRes.getValue() : null;
      if (currData) {
        setCurrMaster(currData);
      }

      // Include every user referenced in curriculum teaching/homeroom/piket loads so no teacher EVER renders as raw UID
      const activeCurriculumUids = new Set<string>();
      (currData?.teachingLoads || []).forEach((l: any) => {
        if (l?.teacherId) activeCurriculumUids.add(String(l.teacherId));
      });
      (currData?.homeroomTeachers || []).forEach((h: any) => {
        if (h?.teacherId) activeCurriculumUids.add(String(h.teacherId));
      });
      (currData?.piketTeachers || []).forEach((p: any) => {
        if (p?.teacherId) activeCurriculumUids.add(String(p.teacherId));
      });

      const teacherRows: TeacherOption[] = (usersSnap?.docs || [])
        .map((d) => ({ id: d.id, ...(d.data() as any) }))
        .filter((u) => {
          const uid = String(u.uid || u.id);
          if (tenantId && tenantId !== 'default' && u.tenantId && String(u.tenantId) !== tenantId) {
            return false;
          }
          // STRICT Zero-Trust Platform Isolation: NEVER leak SaaS platform accounts (primary or additionalRoles)
          if (isPlatformStaffUser(u)) {
            return false;
          }
          const status = String(u.status || 'active').trim().toLowerCase();
          if (status === 'suspended' || status === 'disabled' || status === 'graduated') {
            return activeCurriculumUids.has(uid);
          }
          const primaryRole = String(u.role || '').trim();
          const extraRoles = Array.isArray(u.additionalRoles) ? u.additionalRoles.map(String) : [];
          // Always include genuine school accounts referenced in curriculum teaching loads (fixes raw UID bug!)
          if (activeCurriculumUids.has(uid)) return true;
          // Exclude pure technical school operator accounts (`super_admin`/`school_admin`) & students/parents/applicants
          if (
            primaryRole === 'super_admin' ||
            primaryRole === 'school_admin' ||
            primaryRole === 'student' ||
            primaryRole === 'parent' ||
            primaryRole === 'applicant'
          ) {
            return false;
          }
          // Include all school PTK roles (Kepala Sekolah, Waka Kurikulum, Guru, TU, Bendahara, Panitia PPDB)
          return PTK_LEGAL_ROLES.has(primaryRole) || extraRoles.some((r) => PTK_LEGAL_ROLES.has(r));
        })
        .map((u) => {
          const primaryRole = String(u.role || '').trim();
          const extraRoles = Array.isArray(u.additionalRoles) ? u.additionalRoles.map(String) : [];
          const allRoles = [primaryRole, ...extraRoles];
          const topRole =
            allRoles.includes('admin')
              ? 'admin'
              : allRoles.includes('curriculum')
                ? 'curriculum'
                : primaryRole;
          return {
            uid: String(u.uid || u.id),
            name: String(u.name || u.displayName || u.email || u.id),
            email: String(u.email || ''),
            nip: String(u.nip || u.nuptk || ''),
            roleLabel: PTK_ROLE_LABELS[topRole] || 'PTK',
          };
        })
        .sort((a, b) => comparePersonName(a.name, b.name, 'asc'));
      setTeachers(teacherRows);

      // Calibrate Permendagri 83/2022 defaults for school jenjang & unified continuous sequence
      const shortCode = seqRes.config.schoolShortCode || deriveSchoolShortCode(lh.schoolName || activeTenant?.name);
      const bulkDefault = getDefaultClassificationForLegalKind('SK_TUGAS_MENGAJAR', lh.jenjang, lh.schoolName || activeTenant?.name);
      const singleDefault = getDefaultClassificationForLegalKind(singleKind, lh.jenjang, lh.schoolName || activeTenant?.name);
      setBulkPrefix(bulkDefault.classificationCode);
      setBulkInfix(bulkDefault.infix);
      setBulkStartSeq(seqRes.nextSeq);

      setSingleClassCode(singleDefault.classificationCode);
      setSingleInfix(singleDefault.infix);
      setSingleDocNumber(
        formatPermendagri83DocNumber({
          classificationCode: singleDefault.classificationCode,
          sequenceNumber: seqRes.nextSeq,
          infix: singleDefault.infix,
          schoolShortCode: shortCode,
          issuedDate: singleIssuedDate,
        })
      );
    } catch (err) {
      console.error('Failed loading legal console:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);

  useEffect(() => {
    if (!initialSuratTugasPrefill) return;
    setSubTab('create');
    setSingleKind('SURAT_TUGAS');
    setSingleTitle(initialSuratTugasPrefill.title || '');
    setSingleLegalBasis(initialSuratTugasPrefill.legalBasis || DEFAULT_SURAT_TUGAS_LEGAL_BASIS);
    setSingleTaskPeriod(initialSuratTugasPrefill.taskPeriod || '');
    setSingleTaskLocation(initialSuratTugasPrefill.taskLocation || '');
    setSingleContent(initialSuratTugasPrefill.contentText || '');
    if (initialSuratTugasPrefill.recipientUid) {
      setSingleRecipientUid(initialSuratTugasPrefill.recipientUid);
    }
    setSingleIncludeWorkloadTable(false);
    showNotice('Data Surat Tugas otomatis diisi dari Surat Masuk & Disposisi KS. Lengkapi penerima lalu pratinjau draf A4.');
    onPrefillConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSuratTugasPrefill]);

  const pendingSignDocs = useMemo(
    () => docs.filter((d) => d.status === 'PENDING_SIGN' || d.status === 'DRAFT'),
    [docs]
  );

  const certificateDocs = useMemo(
    () => docs.filter((d) => d.kind === 'SERTIFIKAT_PELATIHAN' || d.origin === 'TEACHER_UPLOAD'),
    [docs]
  );

  const pendingCertCount = useMemo(
    () => certificateDocs.filter((c) => c.status === 'PENDING_VERIFY').length,
    [certificateDocs]
  );

  const officialArchiveDocs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return docs.filter((d) => {
      if (d.origin === 'TEACHER_UPLOAD') return false;
      if (filterStatus !== 'ALL' && d.status !== filterStatus) return false;
      if (!q) return true;
      return [d.title, d.docNumber, d.classificationCode || '', d.recipientName, d.issuerLabel, d.academicYear]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [docs, filterStatus, searchQuery]);

  const permendagriCatalog = useMemo(
    () =>
      getPermendagri83Catalog(
        letterhead.jenjang,
        letterhead.schoolName || activeTenant?.name,
        numberingConfig?.customClassifications || []
      ),
    [letterhead.jenjang, letterhead.schoolName, activeTenant?.name, numberingConfig?.customClassifications]
  );

  const effectiveSchoolShortCode = useMemo(
    () =>
      numberingConfig?.schoolShortCode ||
      deriveSchoolShortCode(letterhead.schoolName || activeTenant?.name),
    [numberingConfig?.schoolShortCode, letterhead.schoolName, activeTenant?.name]
  );

  // Keep singleDocNumber synced when classification, infix, or date changes
  const refreshSingleAutoNumber = (
    nextClassCode: string,
    nextInfix: string,
    nextIssuedDate: string,
    seqOverride?: number
  ) => {
    setSingleDocNumber(
      formatPermendagri83DocNumber({
        classificationCode: nextClassCode,
        sequenceNumber: seqOverride ?? unifiedNextSeq,
        infix: nextInfix,
        schoolShortCode: effectiveSchoolShortCode,
        issuedDate: nextIssuedDate,
      })
    );
  };

  // Live preview of Bulk SK Pembagian Tugas Mengajar from Curriculum Data (Permendagri 83/2022)
  const bulkPreview = useMemo(() => {
    return buildBulkTeachingAssignmentDraftPayloads({
      tenantId,
      academicYear: activeYear?.name || '',
      semester: activeSemester?.name || '',
      schoolShortCode: effectiveSchoolShortCode,
      issuedDate: bulkIssuedDate,
      startSequenceNumber: bulkStartSeq,
      docPrefix: bulkPrefix,
      docTypeInfix: bulkInfix,
      legalBasis: bulkLegalBasis,
      teachingLoads: Array.isArray(currMaster?.teachingLoads) ? currMaster.teachingLoads : [],
      homeroomTeachers: Array.isArray(currMaster?.homeroomTeachers) ? currMaster.homeroomTeachers : [],
      piketTeachers: Array.isArray(currMaster?.piketTeachers) ? currMaster.piketTeachers : [],
      teachersList: teachers,
      existingDocs: docs,
    });
  }, [
    tenantId,
    effectiveSchoolShortCode,
    activeYear?.name,
    activeSemester?.name,
    bulkIssuedDate,
    bulkStartSeq,
    bulkPrefix,
    bulkInfix,
    bulkPrefix,
    bulkLegalBasis,
    currMaster,
    teachers,
    docs,
  ]);

  const handleSignSingle = async (item: TeacherLegalDocument) => {
    if (!canESign || !profile?.uid) return;
    if (
      !window.confirm(
        `Tanda tangani secara digital (E-Sign SHA-256 + QR) dokumen "${item.title}" untuk ${item.recipientName}?\n\nSetelah disahkan, dokumen langsung muncul di Brankas Legal akun guru tersebut.`
      )
    ) {
      return;
    }
    setBusyId(item.id);
    try {
      await signLegalDocument(item, {
        uid: profile.uid,
        name: letterhead.principalName || profile.name || 'Kepala Sekolah',
        title: 'Kepala Sekolah',
        nip: letterhead.principalNip || '',
        signatureImageUrl: letterhead.principalSignatureUrl || '',
      });
      showNotice(`Dokumen "${item.docNumber}" berhasil ditandatangani digital & terkirim ke akun ${item.recipientName}.`);
      await loadAll();
    } catch (err) {
      console.error(err);
      alert('Gagal menandatangani dokumen.');
    } finally {
      setBusyId(null);
    }
  };

  const handleSignAllPending = async () => {
    if (!canESign || !profile?.uid) return;
    const targets = docs.filter((d) => d.status === 'PENDING_SIGN');
    if (targets.length === 0) return;
    if (
      !window.confirm(
        `Tanda tangani secara digital (E-Sign Massal) seluruh ${targets.length} dokumen dalam antrean?\n\nSetiap dokumen akan menerima Hash SHA-256 unik & QR Verifikasi lalu langsung terdistribusi ke akun masing-masing guru.`
      )
    ) {
      return;
    }
    setBusyId('ALL');
    try {
      for (const item of targets) {
        await signLegalDocument(item, {
          uid: profile.uid,
          name: letterhead.principalName || profile.name || 'Kepala Sekolah',
          title: 'Kepala Sekolah',
          nip: letterhead.principalNip || '',
          signatureImageUrl: letterhead.principalSignatureUrl || '',
        });
      }
      showNotice(`Berhasil E-Sign massal ${targets.length} dokumen! Seluruh guru penerima kini dapat melihat & mengunduh SK resmi ber-QR.`);
      await loadAll();
    } catch (err) {
      console.error(err);
      alert('Gagal menyelesaikan E-Sign massal.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRevoke = async (item: TeacherLegalDocument) => {
    if (!canESign || !profile?.uid) return;
    const reason = window.prompt(
      `Masukkan alasan pencabutan SK/Surat "${item.docNumber}" (${item.recipientName}):`,
      'Diperbarui karena penyesuaian penugasan semester berjalan'
    );
    if (reason === null) return;
    setBusyId(item.id);
    try {
      await revokeLegalDocument(
        item,
        { uid: profile.uid, name: profile.name || 'Kepala Sekolah' },
        reason
      );
      showNotice(`Dokumen "${item.docNumber}" telah dicabut (REVOKED). Hasil scan QR kini menampilkan status Tidak Berlaku.`);
      await loadAll();
    } catch (err) {
      console.error(err);
      alert('Gagal mencabut dokumen.');
    } finally {
      setBusyId(null);
    }
  };

  const singleWorkloadSummary = useMemo(
    () => computeSkWorkloadTotals(singleTeachingRows, singleExtraTaskRows),
    [singleTeachingRows, singleExtraTaskRows]
  );

  const handlePullTeacherWorkloadFromCurriculum = (uidOverride?: string) => {
    const uid = uidOverride || singleRecipientUid;
    if (!uid) {
      alert('Pilih PTK / Guru penerima terlebih dahulu untuk menarik beban mengajarnya dari Kurikulum.');
      return;
    }
    const target = teachers.find((t) => t.uid === uid);
    const pulled = extractTeacherCurriculumWorkloadDraft(uid, currMaster);
    setSingleIncludeWorkloadTable(true);
    setSingleTeachingRows(pulled.teachingAssignments);
    setSingleExtraTaskRows(pulled.extraTaskEquivalencies);
    setSingleHomeroomClass(pulled.homeroomClass);
    setSinglePiketDays(pulled.piketDays);

    if (pulled.teachingAssignments.length === 0 && pulled.extraTaskEquivalencies.length === 0) {
      showNotice(
        `${target?.name || 'PTK terpilih'} belum memiliki beban mengajar di master Kurikulum — silakan tambahkan baris mapel atau tugas tambahan secara manual.`
      );
    } else {
      const totals = computeSkWorkloadTotals(pulled.teachingAssignments, pulled.extraTaskEquivalencies);
      showNotice(
        `Berhasil menarik ${pulled.teachingAssignments.length} baris mapel (${totals.teachingJp} JP)${
          pulled.extraTaskEquivalencies.length > 0
            ? ` + ${pulled.extraTaskEquivalencies.length} tugas tambahan (${totals.extraTaskJp} JP)`
            : ''
        } untuk ${target?.name || 'PTK'}. Semua baris bebas diedit tanpa mengubah data Kurikulum.`
      );
      if (!singleContent.trim()) {
        setSingleContent(
          buildSkWorkloadDecisionText({
            teachingAssignments: pulled.teachingAssignments,
            extraTaskEquivalencies: pulled.extraTaskEquivalencies,
            homeroomClass: pulled.homeroomClass,
            piketDays: pulled.piketDays,
            academicYear: activeYear?.name || '',
            semester: activeSemester?.name || '',
          })
        );
      }
    }
  };

  const handleAutoFillSingleDecisionText = () => {
    setSingleContent(
      buildSkWorkloadDecisionText({
        teachingAssignments: singleTeachingRows,
        extraTaskEquivalencies: singleExtraTaskRows,
        homeroomClass: singleHomeroomClass,
        piketDays: singlePiketDays,
        academicYear: activeYear?.name || '',
        semester: activeSemester?.name || '',
      })
    );
  };

  const buildSingleDraftPreviewDoc = (): TeacherLegalDocument | null => {
    const targetTeacher = teachers.find((t) => t.uid === singleRecipientUid);
    if (!targetTeacher) {
      alert('Pilih PTK / Guru penerima terlebih dahulu untuk melihat pratinjau draf SK.');
      return null;
    }
    const workloadTotals = singleIncludeWorkloadTable
      ? computeSkWorkloadTotals(singleTeachingRows, singleExtraTaskRows)
      : null;
    const now = Date.now();
    return {
      id: `draft_preview_${now}`,
      tenantId,
      academicYear: activeYear?.name || '',
      semester: activeSemester?.name || '',
      kind: singleKind,
      origin: 'APP_GENERATED',
      status: 'DRAFT',
      docNumber: singleDocNumber.trim() || '(Nomor Otomatis Permendagri 83)',
      classificationCode: singleClassCode,
      docTypeInfix: singleInfix,
      sequenceNumber: unifiedNextSeq,
      title: singleTitle.trim() || 'Draf Judul Surat / SK',
      issuedDate: singleIssuedDate,
      recipientUid: targetTeacher.uid,
      recipientName: targetTeacher.name,
      recipientEmail: targetTeacher.email,
      recipientNip: targetTeacher.nip,
      issuerInstitution: 'SEKOLAH',
      issuerLabel: 'Kepala Sekolah',
      contentText:
        singleContent.trim() ||
        (workloadTotals &&
        (workloadTotals.sanitizedTeaching.length > 0 || workloadTotals.sanitizedExtra.length > 0)
          ? buildSkWorkloadDecisionText({
              teachingAssignments: workloadTotals.sanitizedTeaching,
              extraTaskEquivalencies: workloadTotals.sanitizedExtra,
              homeroomClass: singleHomeroomClass,
              piketDays: singlePiketDays,
            })
          : `Menugaskan kepada ${targetTeacher.name} untuk melaksanakan tugas sesuai perihal surat ini dengan penuh tanggung jawab.`),
      legalBasis: singleLegalBasis.trim(),
      teachingAssignments: workloadTotals ? workloadTotals.sanitizedTeaching : [],
      extraTaskEquivalencies: workloadTotals ? workloadTotals.sanitizedExtra : [],
      homeroomClass: singleIncludeWorkloadTable ? singleHomeroomClass : '',
      piketDays: singleIncludeWorkloadTable ? singlePiketDays : [],
      totalJp: workloadTotals && workloadTotals.totalJp > 0 ? workloadTotals.totalJp : undefined,
      taskPeriod: singleTaskPeriod,
      taskLocation: singleTaskLocation,
      signerName: letterhead.principalName || profile?.name || 'Kepala Sekolah',
      signerTitle: 'Kepala Sekolah',
      signerNip: letterhead.principalNip || '',
      createdByUid: profile?.uid || '',
      createdByName: profile?.name || 'Admin',
      createdAt: now,
      updatedAt: now,
    };
  };

  const handleOpenSingleDraftPreview = (allowConfirm: boolean) => {
    if (allowConfirm && (!singleRecipientUid || !singleTitle.trim() || !singleDocNumber.trim())) {
      alert('Mohon lengkapi guru penerima, nomor surat, dan judul/perihal terlebih dahulu.');
      return;
    }
    const previewObj = buildSingleDraftPreviewDoc();
    if (!previewObj) return;
    setDraftPreviewDoc(previewObj);
    setDraftPreviewCanConfirmSingle(allowConfirm);
  };

  const handleCreateSingleDoc = (e: React.FormEvent) => {
    e.preventDefault();
    // Mandatory SOP: ALWAYS display full A4 Draft Preview before writing to archive or E-Signing!
    handleOpenSingleDraftPreview(true);
  };

  const executeCreateSingleDoc = async () => {
    if (!profile?.uid || !singleRecipientUid || !singleTitle.trim() || !singleDocNumber.trim()) {
      alert('Mohon lengkapi guru penerima, nomor surat, dan judul/perihal.');
      return;
    }
    const targetTeacher = teachers.find((t) => t.uid === singleRecipientUid);
    if (!targetTeacher) return;

    const workloadTotals = singleIncludeWorkloadTable
      ? computeSkWorkloadTotals(singleTeachingRows, singleExtraTaskRows)
      : null;

    setSavingSingle(true);
    try {
      const created = await createAppGeneratedLegalDoc({
        tenantId,
        academicYear: activeYear?.name || '',
        semester: activeSemester?.name || '',
        kind: singleKind,
        docNumber: singleDocNumber,
        classificationCode: singleClassCode,
        docTypeInfix: singleInfix,
        sequenceNumber: unifiedNextSeq,
        title: singleTitle,
        issuedDate: singleIssuedDate,
        recipientUid: targetTeacher.uid,
        recipientName: targetTeacher.name,
        recipientEmail: targetTeacher.email,
        recipientNip: targetTeacher.nip,
        contentText:
          singleContent.trim() ||
          (workloadTotals && (workloadTotals.sanitizedTeaching.length > 0 || workloadTotals.sanitizedExtra.length > 0)
            ? buildSkWorkloadDecisionText({
                teachingAssignments: workloadTotals.sanitizedTeaching,
                extraTaskEquivalencies: workloadTotals.sanitizedExtra,
                homeroomClass: singleHomeroomClass,
                piketDays: singlePiketDays,
              })
            : `Menugaskan kepada ${targetTeacher.name} untuk melaksanakan tugas sesuai perihal surat ini dengan penuh tanggung jawab.`),
        legalBasis: singleLegalBasis,
        teachingAssignments: workloadTotals ? workloadTotals.sanitizedTeaching : [],
        extraTaskEquivalencies: workloadTotals ? workloadTotals.sanitizedExtra : [],
        homeroomClass: singleIncludeWorkloadTable ? singleHomeroomClass : '',
        piketDays: singleIncludeWorkloadTable ? singlePiketDays : [],
        totalJp: workloadTotals && workloadTotals.totalJp > 0 ? workloadTotals.totalJp : undefined,
        taskPeriod: singleTaskPeriod,
        taskLocation: singleTaskLocation,
        actorUid: profile.uid,
        actorName: profile.name || 'Admin',
        submitForSign: true,
      });

      if (canESign && signImmediately) {
        await signLegalDocument(created, {
          uid: profile.uid,
          name: letterhead.principalName || profile.name || 'Kepala Sekolah',
          title: 'Kepala Sekolah',
          nip: letterhead.principalNip || '',
          signatureImageUrl: letterhead.principalSignatureUrl || '',
        });
        showNotice(`Surat "${created.docNumber}" langsung diterbitkan & ditandatangani digital untuk ${targetTeacher.name}!`);
      } else {
        showNotice(`Draf "${created.docNumber}" berhasil dikirim ke Antrean E-Sign Kepala Sekolah.`);
      }

      setDraftPreviewDoc(null);
      setDraftPreviewCanConfirmSingle(false);
      setSingleTitle('');
      setSingleContent('');
      setSingleTaskPeriod('');
      setSingleTaskLocation('');
      setSingleDocNumber('');
      setSingleTeachingRows([]);
      setSingleExtraTaskRows([]);
      setSingleHomeroomClass('');
      setSinglePiketDays([]);
      setSubTab('queue');
      await loadAll();
    } catch (err) {
      console.error(err);
      alert('Gagal membuat surat tugas / SK.');
    } finally {
      setSavingSingle(false);
    }
  };

  const handleGenerateBulkSk = async () => {
    if (!profile?.uid || bulkPreview.drafts.length === 0) return;
    if (
      !window.confirm(
        `Generate ${bulkPreview.drafts.length} draf SK Pembagian Tugas Mengajar dari data Beban Mengajar Kurikulum sekarang?\n\nSeluruh draf akan masuk ke Antrean E-Sign Kepala Sekolah untuk ditinjau & disahkan.`
      )
    ) {
      return;
    }
    setGeneratingBulk(true);
    try {
      for (const d of bulkPreview.drafts) {
        await createAppGeneratedLegalDoc({
          tenantId,
          academicYear: activeYear?.name || '',
          semester: activeSemester?.name || '',
          kind: 'SK_TUGAS_MENGAJAR',
          docNumber: d.docNumber,
          classificationCode: d.classificationCode,
          docTypeInfix: d.docTypeInfix,
          sequenceNumber: d.sequenceNumber,
          title: d.title,
          issuedDate: bulkIssuedDate,
          recipientUid: d.recipientUid,
          recipientName: d.recipientName,
          recipientEmail: d.recipientEmail,
          recipientNip: d.recipientNip,
          contentText: d.contentText,
          legalBasis: bulkLegalBasis,
          teachingAssignments: d.teachingAssignments,
          homeroomClass: d.homeroomClass,
          piketDays: d.piketDays,
          totalJp: d.totalJp,
          actorUid: profile.uid,
          actorName: profile.name || (canESign ? 'Kepala Sekolah' : 'Tata Usaha'),
          submitForSign: true,
        });
      }
      showNotice(
        `Berhasil membuat ${bulkPreview.drafts.length} draf SK Pembagian Tugas Mengajar! Silakan periksa & lakukan E-Sign di tab Antrean E-Sign.`
      );
      setSubTab('queue');
      await loadAll();
    } catch (err) {
      console.error(err);
      alert('Gagal men-generate massal SK Pembagian Tugas.');
    } finally {
      setGeneratingBulk(false);
    }
  };

  const handleUploadFile = async (
    file: File | undefined,
    folder: string,
    onSuccess: (url: string, name: string) => void,
    setFlag: (v: boolean) => void
  ) => {
    if (!file) return;
    if (file.size > 12 * 1024 * 1024) {
      alert('Ukuran file maksimal 12 MB.');
      return;
    }
    setFlag(true);
    try {
      const safeName = file.name.replace(/[^a-zA-Z0-9._\-]/g, '_');
      const formData = new FormData();
      formData.append('file', file);
      formData.append('path', `${folder}/${tenantId}/${Date.now()}_${safeName}`);
      const res = await fetch('/api/storage/upload', {
        method: 'POST',
        credentials: 'include',
        body: formData,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.url) {
        throw new Error(json?.error || 'Gagal mengunggah berkas.');
      }
      onSuccess(json.url, file.name);
    } catch (err: any) {
      alert(err?.message || 'Gagal mengunggah berkas.');
    } finally {
      setFlag(false);
    }
  };

  const handleSaveExternalUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile?.uid || !extRecipientUid || !extTitle.trim() || !extDocNumber.trim() || !extFileUrl) {
      alert('Mohon lengkapi guru penerima, nomor SK, judul, dan file scan PDF/gambar.');
      return;
    }
    const targetTeacher = teachers.find((t) => t.uid === extRecipientUid);
    if (!targetTeacher) return;

    setSavingExt(true);
    try {
      await uploadExternalLegalDoc({
        tenantId,
        academicYear: activeYear?.name || '',
        semester: activeSemester?.name || '',
        kind: extKind,
        issuerInstitution: extInstitution,
        issuerLabel: extIssuerLabel || (extInstitution === 'YAYASAN' ? 'Yayasan Sekolah' : 'Dinas Pendidikan'),
        docNumber: extDocNumber,
        title: extTitle,
        issuedDate: extIssuedDate,
        recipientUid: targetTeacher.uid,
        recipientName: targetTeacher.name,
        recipientEmail: targetTeacher.email,
        fileUrl: extFileUrl,
        fileName: extFileName || 'sk_resmi.pdf',
        actorUid: profile.uid,
        actorName: profile.name || 'Tata Usaha',
      });
      showNotice(`Arsip resmi "${extTitle}" berhasil didistribusikan (Read-Only) ke Brankas Legal ${targetTeacher.name}.`);
      setExtTitle('');
      setExtDocNumber('');
      setExtFileUrl('');
      setExtFileName('');
      setSubTab('queue');
      await loadAll();
    } catch (err) {
      console.error(err);
      alert('Gagal menyimpan berkas legal eksternal.');
    } finally {
      setSavingExt(false);
    }
  };

  const handleVerifyCert = async (item: TeacherLegalDocument, approve: boolean) => {
    if (!profile?.uid) return;
    let note = '';
    if (!approve) {
      const input = window.prompt('Alasan penolakan / catatan perbaikan untuk guru:', 'Mohon unggah scan sertifikat yang lebih jelas.');
      if (input === null) return;
      note = input;
    }
    setBusyId(item.id);
    try {
      await verifyTeacherCertificate(
        item,
        { uid: profile.uid, name: profile.name || (canESign ? 'Kepala Sekolah' : 'Tata Usaha') },
        approve,
        note
      );
      showNotice(
        approve
          ? `Sertifikat "${item.title}" milik ${item.recipientName} berhasil diverifikasi!`
          : `Sertifikat "${item.title}" dikembalikan ke guru dengan catatan.`
      );
      await loadAll();
    } catch (err) {
      console.error(err);
      alert('Gagal memperbarui status sertifikat.');
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveESignSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canESign) return;
    setSavingCfg(true);
    try {
      await savePrincipalESignConfig(tenantId, {
        principalName: cfgPrincipalName.trim(),
        principalNip: cfgPrincipalNip.trim(),
        foundationName: cfgFoundationName.trim(),
        principalSignatureUrl: cfgSigUrl.trim(),
      });
      showNotice('Profil Kop & Spesimen Tanda Tangan Digital Kepala Sekolah berhasil disimpan.');
      await loadAll();
    } catch (err) {
      console.error(err);
      alert('Gagal menyimpan konfigurasi E-Sign.');
    } finally {
      setSavingCfg(false);
    }
  };

  const formatDate = (iso?: string) => {
    if (!iso) return '-';
    const d = new Date(`${iso}T00:00:00`);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 shadow-xs flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-blue-700">
            <ShieldCheck className="w-4 h-4" />
            {canESign ? 'Otoritas Kepala Sekolah • Corporate E-Sign & QR SHA-256' : 'Tata Usaha • Administrasi Legal & Penomoran SK'}
          </div>
          <h3 className="text-xl font-bold text-slate-900 mt-1">
            {canESign ? 'Brankas Legal Sekolah, E-Sign Digital & Arsip SK Guru' : 'Arsip Legal, Generate SK Kurikulum & Brankas Sekolah (Izin KS)'}
          </h3>
          <p className="text-xs text-slate-500 mt-1 max-w-2xl">
            {canESign
              ? 'Kelola dokumen legalitas institusi (Kemenkumham, NPSN, IOS, Akreditasi, Status Tanah) di brankas privat KS, tinjau draf SK dari TU, dan tanda tangani SK guru secara elektronik.'
              : 'Susun draf SK/Surat Tugas, generate massal SK Pembagian Tugas dari Kurikulum, unggah SK Yayasan, atau lihat & cetak dokumen legalitas sekolah yang telah diizinkan Kepala Sekolah.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="px-3.5 py-2 rounded-xl bg-amber-50 border border-amber-200 text-center">
            <div className="text-[10px] font-bold uppercase text-amber-700">Antrean E-Sign</div>
            <div className="text-lg font-extrabold text-amber-900">{pendingSignDocs.length}</div>
          </div>
          <div className="px-3.5 py-2 rounded-xl bg-emerald-50 border border-emerald-200 text-center">
            <div className="text-[10px] font-bold uppercase text-emerald-700">SK / Surat Sah</div>
            <div className="text-lg font-extrabold text-emerald-900">
              {docs.filter((d) => d.origin !== 'TEACHER_UPLOAD' && (d.status === 'SIGNED' || d.status === 'VERIFIED')).length}
            </div>
          </div>
          <div className="px-3.5 py-2 rounded-xl bg-indigo-50 border border-indigo-200 text-center">
            <div className="text-[10px] font-bold uppercase text-indigo-700">Sertifikat Baru</div>
            <div className="text-lg font-extrabold text-indigo-900">{pendingCertCount}</div>
          </div>
        </div>
      </div>

      {statusBanner && (
        <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs sm:text-sm font-semibold flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{statusBanner}</span>
        </div>
      )}

      {/* Sub-navigation Tabs */}
      <div className="flex flex-wrap items-center gap-2 bg-slate-100 p-1.5 rounded-xl">
        <button
          type="button"
          onClick={() => setSubTab('school_vault')}
          className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors ${
            subTab === 'school_vault' ? 'bg-white text-blue-700 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Building2 className="w-3.5 h-3.5" />
          {canESign ? 'Brankas Legal Sekolah' : 'Brankas Legal Sekolah (Izin KS)'}
        </button>
        <button
          type="button"
          onClick={() => setSubTab('queue')}
          className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors ${
            subTab === 'queue' ? 'bg-white text-blue-700 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <FileText className="w-3.5 h-3.5" />
          {canESign ? 'Antrean E-Sign & Arsip' : 'Status Antrean & Arsip'} ({officialArchiveDocs.length})
        </button>
        <button
          type="button"
          onClick={() => setSubTab('bulk_sk')}
          className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors ${
            subTab === 'bulk_sk' ? 'bg-white text-indigo-700 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Sparkles className="w-3.5 h-3.5" />
          Generate Massal SK Mengajar ({bulkPreview.drafts.length})
        </button>
        <button
          type="button"
          onClick={() => setSubTab('create')}
          className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors ${
            subTab === 'create' ? 'bg-white text-blue-700 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Plus className="w-3.5 h-3.5" />
          Buat Surat Tugas / SK
        </button>
        <button
          type="button"
          onClick={() => setSubTab('upload_external')}
          className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors ${
            subTab === 'upload_external' ? 'bg-white text-purple-700 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Upload className="w-3.5 h-3.5" />
          Upload SK Yayasan / Dinas
        </button>
        <button
          type="button"
          onClick={() => setSubTab('certificates')}
          className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors ${
            subTab === 'certificates' ? 'bg-white text-emerald-700 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Award className="w-3.5 h-3.5" />
          Sertifikat Guru {pendingCertCount > 0 ? `(${pendingCertCount} Baru)` : `(${certificateDocs.length})`}
        </button>
        {canESign && (
          <button
            type="button"
            onClick={() => setSubTab('esign_setup')}
            className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors ${
              subTab === 'esign_setup' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Settings className="w-3.5 h-3.5" />
            Spesimen E-Sign KS
          </button>
        )}
      </div>

      {/* TAB 0: INSTITUTIONAL SCHOOL LEGAL VAULT (PRIVATE KS + AUTHORIZED TU VIEW/PRINT) */}
      {subTab === 'school_vault' && (
        <SchoolLegalVaultPanel
          tenantId={tenantId}
          mode={mode}
          schoolName={letterhead.schoolName || activeTenant?.name}
        />
      )}

      {/* TAB 1: E-SIGN QUEUE & OFFICIAL ARCHIVE */}
      {subTab === 'queue' && (
        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4 shadow-xs">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Cari nama guru, nomor SK, perihal..."
                  className="w-full pl-8 pr-3 py-2 text-xs bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                />
              </div>
              <select
                value={filterStatus}
                onChange={(e) => setFilterStatus(e.target.value)}
                className="border border-slate-300 rounded-lg px-3 py-2 text-xs bg-white font-semibold text-slate-700"
              >
                <option value="ALL">Semua Status</option>
                <option value="PENDING_SIGN">Menunggu E-Sign KS</option>
                <option value="SIGNED">Sah • E-Signed</option>
                <option value="VERIFIED">Terverifikasi (Scan Resmi)</option>
                <option value="REVOKED">Dicabut</option>
              </select>
              <button
                type="button"
                onClick={loadAll}
                className="p-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-600"
                title="Segarkan"
              >
                <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              </button>
            </div>

            {canESign && docs.some((d) => d.status === 'PENDING_SIGN') && (
              <button
                type="button"
                disabled={busyId === 'ALL'}
                onClick={handleSignAllPending}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold shadow-xs"
              >
                <PenTool className="w-3.5 h-3.5" />
                {busyId === 'ALL'
                  ? 'Menandatangani...'
                  : `E-Sign Massal (${docs.filter((d) => d.status === 'PENDING_SIGN').length} Antrean)`}
              </button>
            )}
          </div>

          {loading ? (
            <div className="py-10 flex justify-center">
              <div className="w-8 h-8 border-4 border-blue-600 border-t-transparent rounded-full animate-spin" />
            </div>
          ) : officialArchiveDocs.length === 0 ? (
            <div className="bg-slate-50 border border-dashed border-slate-300 rounded-xl p-10 text-center text-xs text-slate-500">
              Belum ada dokumen legal resmi pada filter ini. Gunakan tab <strong>Generate Massal SK Mengajar</strong>,{' '}
              <strong>Buat Surat Tugas</strong>, atau <strong>Upload SK Yayasan</strong>.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
              {officialArchiveDocs.map((item) => {
                const kindMeta = LEGAL_DOC_KIND_META[item.kind] || LEGAL_DOC_KIND_META.LAINNYA;
                const statusMeta = LEGAL_DOC_STATUS_META[item.status] || LEGAL_DOC_STATUS_META.DRAFT;
                return (
                  <div
                    key={item.id}
                    className="p-4 bg-white hover:bg-slate-50/70 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${kindMeta.badgeClass}`}>
                          {kindMeta.shortLabel}
                        </span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${statusMeta.badgeClass}`}>
                          {statusMeta.label}
                        </span>
                        <span className="font-mono text-[11px] text-slate-500">{item.docNumber}</span>
                      </div>
                      <div className="font-bold text-sm text-slate-900">{item.title}</div>
                      <div className="text-xs text-slate-600 flex flex-wrap items-center gap-3">
                        <span>
                          Penerima: <strong>{item.recipientName}</strong>
                        </span>
                        <span>Tanggal: {formatDate(item.issuedDate)}</span>
                        {item.totalJp != null && item.totalJp > 0 && (
                          <span className="text-blue-700 font-semibold">{item.totalJp} JP/mgg</span>
                        )}
                        {item.homeroomClass && (
                          <span className="text-amber-700 font-semibold">Wali Kelas {item.homeroomClass}</span>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setPreviewDoc(item)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold"
                      >
                        <Eye className="w-3.5 h-3.5" /> Pratinjau / PDF
                      </button>

                      {canESign && (item.status === 'PENDING_SIGN' || item.status === 'DRAFT') && (
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          onClick={() => handleSignSingle(item)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold"
                        >
                          <PenTool className="w-3.5 h-3.5" />
                          {busyId === item.id ? 'Memproses...' : 'E-Sign Digital'}
                        </button>
                      )}

                      {canESign && (item.status === 'SIGNED' || item.status === 'VERIFIED') && (
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          onClick={() => handleRevoke(item)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-semibold"
                          title="Cabut keabsahan dokumen"
                        >
                          <ShieldAlert className="w-3.5 h-3.5" /> Cabut
                        </button>
                      )}

                      {(item.status === 'DRAFT' || item.status === 'PENDING_SIGN') && (
                        <button
                          type="button"
                          onClick={async () => {
                            if (!window.confirm('Hapus draf dokumen ini?')) return;
                            await deleteLegalDraft(item.id);
                            await loadAll();
                          }}
                          className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50"
                          title="Hapus draf"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: BULK SK PEMBAGIAN TUGAS MENGAJAR FROM CURRICULUM DATA */}
      {subTab === 'bulk_sk' && (
        <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-5 shadow-xs">
          <div className="flex flex-col md:flex-row md:items-start justify-between gap-4 border-b border-slate-100 pb-4">
            <div>
              <h4 className="font-bold text-slate-900 text-base flex items-center gap-2">
                <Sparkles className="w-5 h-5 text-indigo-600" />
                Generate Massal SK Pembagian Tugas Mengajar (Otomatis dari Kurikulum)
              </h4>
              <p className="text-xs text-slate-600 mt-1 max-w-2xl">
                Sistem menarik otomatis seluruh daftar mapel, total JP/minggu, penugasan Wali Kelas, dan Guru Piket dari data Kurikulum TA{' '}
                <strong>{activeYear?.name || 'Aktif'}</strong> ({activeSemester?.name || 'Semester Aktif'}) tanpa perlu mengetik ulang atau mengunggah PDF satu per satu.
              </p>
            </div>
            <button
              type="button"
              disabled={generatingBulk || bulkPreview.drafts.length === 0}
              onClick={handleGenerateBulkSk}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-bold shadow-sm shrink-0"
            >
              <Sparkles className="w-4 h-4" />
              {generatingBulk
                ? 'Menyusun Draf SK...'
                : `Generate ${bulkPreview.drafts.length} Draf SK ke Antrean E-Sign`}
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-5 gap-3 text-xs">
            <div className="md:col-span-2">
              <label className="block font-semibold text-slate-700 mb-1">
                Klasifikasi Arsip (Permendagri 83/2022)
              </label>
              <select
                value={bulkPrefix}
                onChange={(e) => setBulkPrefix(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-2.5 py-2 bg-white font-medium"
              >
                {permendagriCatalog.map((item) => (
                  <option key={item.code} value={item.code}>
                    {item.code} — {item.title}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Sisipan Jenis</label>
              <select
                value={bulkInfix}
                onChange={(e) => setBulkInfix(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-2.5 py-2 bg-white font-mono"
              >
                {DOC_TYPE_INFIX_OPTIONS.map((opt) => (
                  <option key={opt.code} value={opt.code}>
                    {opt.code}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                No. Urut Awal (Lanjutan #{String(unifiedNextSeq).padStart(3, '0')})
              </label>
              <input
                type="number"
                min={1}
                value={bulkStartSeq}
                onChange={(e) => setBulkStartSeq(Math.max(1, Number(e.target.value) || 1))}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 font-mono"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Tanggal Ditetapkan</label>
              <input
                type="date"
                value={bulkIssuedDate}
                onChange={(e) => setBulkIssuedDate(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2"
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-xs">
            <span className="text-slate-600">
              Nomor urut berjalan kontinu (gabungan Surat Keluar TU + SK/Surat Tugas). Kode instansi:{' '}
              <strong className="font-mono text-slate-900">{effectiveSchoolShortCode}</strong>
            </span>
            <span className="font-bold text-slate-900">
              {bulkPreview.drafts.length} Guru Baru • {bulkPreview.skippedExistingCount} Sudah Ada
            </span>
          </div>

          <div className="text-xs">
            <label className="block font-semibold text-slate-700 mb-1">Dasar Hukum / Menimbang (Tercetak pada SK)</label>
            <textarea
              rows={7}
              value={bulkLegalBasis}
              onChange={(e) => setBulkLegalBasis(e.target.value)}
              className="w-full border border-slate-300 rounded-lg px-3 py-2 leading-relaxed"
            />
          </div>

          {bulkPreview.drafts.length === 0 ? (
            <div className="p-8 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-center text-xs text-slate-500">
              {bulkPreview.skippedExistingCount > 0
                ? `Seluruh ${bulkPreview.skippedExistingCount} guru yang memiliki beban mengajar sudah memiliki SK Pembagian Tugas aktif pada periode ini.`
                : 'Belum ditemukan data Beban Mengajar (teachingLoads) atau Wali Kelas di panel Kurikulum untuk tahun ajaran aktif.'}
            </div>
          ) : (
            <div className="border border-slate-200 rounded-xl overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 uppercase text-[11px]">
                    <tr>
                      <th className="py-2.5 px-4">Nomor SK (Otomatis)</th>
                      <th className="py-2.5 px-4">Nama Guru</th>
                      <th className="py-2.5 px-4">Rincian Mapel &amp; Kelas</th>
                      <th className="py-2.5 px-4">Tugas Tambahan</th>
                      <th className="py-2.5 px-4 text-right">Total JP</th>
                      <th className="py-2.5 px-4 text-right">Pratinjau Draf</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {bulkPreview.drafts.map((d) => (
                      <tr key={d.recipientUid} className="hover:bg-slate-50/70">
                        <td className="py-2.5 px-4 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                          {d.docNumber}
                        </td>
                        <td className="py-2.5 px-4 font-bold text-slate-900 whitespace-nowrap">{d.recipientName}</td>
                        <td className="py-2.5 px-4 text-slate-700">
                          {d.teachingAssignments.length > 0
                            ? d.teachingAssignments.map((a) => `${a.subject} (${a.className}: ${a.hours} JP)`).join(', ')
                            : '-'}
                        </td>
                        <td className="py-2.5 px-4 whitespace-nowrap">
                          {d.homeroomClass && (
                            <span className="px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 font-semibold mr-1">
                              Wali {d.homeroomClass}
                            </span>
                          )}
                          {d.piketDays.length > 0 && (
                            <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 font-semibold">
                              Piket {d.piketDays.join(', ')}
                            </span>
                          )}
                          {!d.homeroomClass && d.piketDays.length === 0 && <span className="text-slate-400">-</span>}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono font-bold text-blue-700 whitespace-nowrap">
                          {d.totalJp} JP
                        </td>
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              const now = Date.now();
                              setDraftPreviewCanConfirmSingle(false);
                              setDraftPreviewDoc({
                                id: `bulk_preview_${d.recipientUid}_${now}`,
                                tenantId,
                                academicYear: activeYear?.name || '',
                                semester: activeSemester?.name || '',
                                kind: 'SK_TUGAS_MENGAJAR',
                                origin: 'APP_GENERATED',
                                status: 'DRAFT',
                                docNumber: d.docNumber,
                                classificationCode: bulkPrefix,
                                docTypeInfix: bulkInfix,
                                sequenceNumber: d.sequenceNumber,
                                title: d.title,
                                issuedDate: bulkIssuedDate,
                                recipientUid: d.recipientUid,
                                recipientName: d.recipientName,
                                recipientEmail: d.recipientEmail,
                                recipientNip: d.recipientNip,
                                issuerInstitution: 'SEKOLAH',
                                issuerLabel: 'Kepala Sekolah',
                                contentText: d.contentText,
                                legalBasis: bulkLegalBasis,
                                teachingAssignments: d.teachingAssignments,
                                homeroomClass: d.homeroomClass,
                                piketDays: d.piketDays,
                                totalJp: d.totalJp,
                                signerName: letterhead.principalName || profile?.name || 'Kepala Sekolah',
                                signerTitle: 'Kepala Sekolah',
                                signerNip: letterhead.principalNip || '',
                                createdByUid: profile?.uid || '',
                                createdByName: profile?.name || 'Admin',
                                createdAt: now,
                                updatedAt: now,
                              });
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[11px] font-semibold"
                          >
                            <Eye className="w-3 h-3" /> Lihat Draf
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: CREATE SINGLE LETTER / SURAT TUGAS */}
      {subTab === 'create' && (
        <form onSubmit={handleCreateSingleDoc} className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4 shadow-xs text-xs">
          <div className="border-b border-slate-100 pb-3">
            <h4 className="font-bold text-slate-900 text-base">Buat Surat Tugas Khusus / SK Insidental (App-Create)</h4>
            <p className="text-slate-500 mt-0.5">
              Cocok untuk Surat Tugas Pembimbing Olimpiade, Panitia Ujian, Tugas MGMP, atau SK Penugasan lainnya. PDF ber-kop sekolah &amp; QR verifikasi dibuat otomatis.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Jenis Dokumen *</label>
              <select
                value={singleKind}
                onChange={(e) => {
                  const nextKind = e.target.value as LegalDocKind;
                  setSingleKind(nextKind);
                  const def = getDefaultClassificationForLegalKind(
                    nextKind,
                    letterhead.jenjang,
                    letterhead.schoolName || activeTenant?.name
                  );
                  setSingleClassCode(def.classificationCode);
                  setSingleInfix(def.infix);
                  refreshSingleAutoNumber(def.classificationCode, def.infix, singleIssuedDate);

                  const isSkWorkloadKind =
                    nextKind === 'SK_TUGAS_MENGAJAR' || nextKind === 'SK_WALI_KELAS';
                  if (isSkWorkloadKind) {
                    setSingleIncludeWorkloadTable(true);
                    if (
                      !singleLegalBasis.trim() ||
                      singleLegalBasis.trim() === DEFAULT_SURAT_TUGAS_LEGAL_BASIS
                    ) {
                      setSingleLegalBasis(bulkLegalBasis || DEFAULT_SK_KBM_LEGAL_BASIS);
                    }
                    if (!singleTitle.trim()) {
                      const semLabel = activeSemester?.name ? ` Semester ${activeSemester.name}` : '';
                      const yrLabel = activeYear?.name ? ` Tahun Pelajaran ${activeYear.name}` : '';
                      setSingleTitle(
                        nextKind === 'SK_WALI_KELAS'
                          ? `Penugasan Wali Kelas${semLabel}${yrLabel}`
                          : `Pembagian Beban Kerja Guru & Tugas Tambahan${semLabel}${yrLabel}`
                      );
                    }
                  } else if (nextKind === 'SURAT_TUGAS') {
                    if (
                      singleLegalBasis.trim() === DEFAULT_SK_KBM_LEGAL_BASIS ||
                      singleLegalBasis.trim() === bulkLegalBasis.trim()
                    ) {
                      setSingleLegalBasis(DEFAULT_SURAT_TUGAS_LEGAL_BASIS);
                    }
                  }
                }}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white"
              >
                <option value="SURAT_TUGAS">Surat Tugas Khusus / Insidental</option>
                <option value="SK_WALI_KELAS">SK Penugasan Wali Kelas</option>
                <option value="SK_TUGAS_MENGAJAR">SK Pembagian Tugas Mengajar</option>
                <option value="LAINNYA">SK / Surat Resmi Lainnya</option>
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">PTK / Guru Penerima *</label>
              <select
                required
                value={singleRecipientUid}
                onChange={(e) => setSingleRecipientUid(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white"
              >
                <option value="">-- Pilih PTK / Guru ({teachers.length} terdaftar) --</option>
                {teachers.map((t) => (
                  <option key={t.uid} value={t.uid}>
                    {t.name}{t.roleLabel ? ` — ${t.roleLabel}` : ''}{t.email ? ` (${t.email})` : ''}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Tanggal Ditetapkan *</label>
              <input
                type="date"
                required
                value={singleIssuedDate}
                onChange={(e) => {
                  const nextDt = e.target.value;
                  setSingleIssuedDate(nextDt);
                  refreshSingleAutoNumber(singleClassCode, singleInfix, nextDt);
                }}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 bg-slate-50/90 border border-slate-200 rounded-xl p-3.5">
            <div className="md:col-span-2">
              <label className="block font-semibold text-slate-700 mb-1">
                Klasifikasi Arsip (Permendagri No. 83 Tahun 2022) *
              </label>
              <select
                value={singleClassCode}
                onChange={(e) => {
                  const nextCode = e.target.value;
                  setSingleClassCode(nextCode);
                  refreshSingleAutoNumber(nextCode, singleInfix, singleIssuedDate);
                }}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs bg-white font-medium"
              >
                {permendagriCatalog.map((item) => (
                  <option key={item.code} value={item.code}>
                    {item.code} — {item.title}
                  </option>
                ))}
              </select>
              {(() => {
                const selectedItem = permendagriCatalog.find((c) => c.code === singleClassCode);
                return selectedItem?.example ? (
                  <p className="text-[11px] text-slate-500 mt-1">
                    <strong>Contoh penerapan:</strong> {selectedItem.example}
                  </p>
                ) : null;
              })()}
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Sisipan Jenis Surat *</label>
              <select
                value={singleInfix}
                onChange={(e) => {
                  const nextInfix = e.target.value;
                  setSingleInfix(nextInfix);
                  refreshSingleAutoNumber(singleClassCode, nextInfix, singleIssuedDate);
                }}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs bg-white font-mono"
              >
                {DOC_TYPE_INFIX_OPTIONS.map((opt) => (
                  <option key={opt.code} value={opt.code}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-slate-500 mt-1">
                No. urut kontinu berikutnya:{' '}
                <strong className="font-mono text-blue-700">#{String(unifiedNextSeq).padStart(3, '0')}</strong>
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Nomor Surat / SK (Otomatis Permendagri 83) *</label>
              <input
                type="text"
                required
                value={singleDocNumber}
                onChange={(e) => setSingleDocNumber(e.target.value)}
                placeholder="Contoh: 400.3.8.6/014/ST/SMAIDIPWA/XII/2026"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm font-mono"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Perihal / Judul Surat *</label>
              <input
                type="text"
                required
                value={singleTitle}
                onChange={(e) => setSingleTitle(e.target.value)}
                placeholder="Contoh: Penugasan Pembimbing Olimpiade Sains Nasional (OSN) Fisika 2026"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Waktu Pelaksanaan (Opsional)</label>
              <input
                type="text"
                value={singleTaskPeriod}
                onChange={(e) => setSingleTaskPeriod(e.target.value)}
                placeholder="Contoh: 18–20 Desember 2026"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Tempat / Lokasi Tugas (Opsional)</label>
              <input
                type="text"
                value={singleTaskLocation}
                onChange={(e) => setSingleTaskLocation(e.target.value)}
                placeholder="Contoh: Universitas Negeri Malang / Kampus Sekolah"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
          </div>

          {/* Rincian Beban Mengajar & Ekuivalensi Tugas Tambahan (Format Seragam SK Massal, 100% Editable) */}
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="inline-flex items-center gap-2 font-bold text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={singleIncludeWorkloadTable}
                  onChange={(e) => setSingleIncludeWorkloadTable(e.target.checked)}
                  className="w-4 h-4 rounded text-blue-600"
                />
                <span>Sertakan Tabel Beban Mengajar &amp; Ekuivalensi JTM (Permendikdasmen No. 11/2025)</span>
              </label>

              {singleIncludeWorkloadTable && (
                <button
                  type="button"
                  disabled={!singleRecipientUid}
                  onClick={() => handlePullTeacherWorkloadFromCurriculum()}
                  title={
                    singleRecipientUid
                      ? 'Tarik mapel, kelas, JP & wali kelas dari Kurikulum (tetap 100% bisa diedit tanpa mengubah data Kurikulum)'
                      : 'Pilih PTK / Guru penerima terlebih dahulu'
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-45 text-white text-xs font-semibold shadow-2xs transition-colors"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  Tarik Beban dari Kurikulum
                </button>
              )}
            </div>

            {singleIncludeWorkloadTable && (
              <div className="space-y-4 pt-1">
                <p className="text-[11px] text-slate-600 leading-relaxed">
                  Format tabel hasil cetak <strong>100% seragam</strong> dengan Generate Massal SK Mengajar. Semua baris di bawah <strong>bebas Anda edit, tambah, atau hapus</strong> (termasuk menambahkan ekuivalensi JP tugas tambahan seperti <strong>Kepala Laboratorium = 12 JP</strong>) tanpa mengubah data master Kurikulum.
                </p>

                {/* Bagian A: Beban Mengajar Tatap Muka */}
                <div className="bg-white rounded-xl border border-slate-200 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-slate-800">A. Beban Mengajar Tatap Muka</span>
                    <button
                      type="button"
                      onClick={() =>
                        setSingleTeachingRows((prev) => [
                          ...prev,
                          { subject: '', className: '', hours: 2 },
                        ])
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 font-semibold text-[11px]"
                    >
                      <Plus className="w-3 h-3" /> Tambah Baris Mapel
                    </button>
                  </div>

                  {singleTeachingRows.length === 0 ? (
                    <div className="text-[11px] text-slate-400 italic py-2">
                      Belum ada baris beban mengajar. Klik <strong>Tarik Beban dari Kurikulum</strong> atau <strong>+ Tambah Baris Mapel</strong>.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {singleTeachingRows.map((row, idx) => (
                        <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                          <input
                            type="text"
                            value={row.subject}
                            onChange={(e) =>
                              setSingleTeachingRows((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, subject: e.target.value } : item
                                )
                              )
                            }
                            placeholder="Mata Pelajaran (misal: Fisika)"
                            className="col-span-12 sm:col-span-5 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs"
                          />
                          <input
                            type="text"
                            value={row.className}
                            onChange={(e) =>
                              setSingleTeachingRows((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, className: e.target.value } : item
                                )
                              )
                            }
                            placeholder="Kelas / Rombel (misal: XI-IPA)"
                            className="col-span-7 sm:col-span-4 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs"
                          />
                          <div className="col-span-4 sm:col-span-2 flex items-center gap-1">
                            <input
                              type="number"
                              min={0}
                              max={48}
                              value={row.hours}
                              onChange={(e) =>
                                setSingleTeachingRows((prev) =>
                                  prev.map((item, i) =>
                                    i === idx
                                      ? { ...item, hours: Math.max(0, Number(e.target.value || 0)) }
                                      : item
                                  )
                                )
                              }
                              className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-mono text-right"
                            />
                            <span className="text-[11px] font-semibold text-slate-500">JP</span>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              setSingleTeachingRows((prev) => prev.filter((_, i) => i !== idx))
                            }
                            title="Hapus baris"
                            className="col-span-1 p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 justify-self-end"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Bagian B: Tugas Tambahan & Ekuivalensi JTM */}
                <div className="bg-white rounded-xl border border-slate-200 p-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-slate-800">
                      B. Tugas Tambahan &amp; Ekuivalensi JTM (Permendikdasmen No. 11/2025)
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setSingleExtraTaskRows((prev) => [
                          ...prev,
                          { taskName: '', detail: '', hours: 2, category: 'lain_2' },
                        ])
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 font-semibold text-[11px]"
                    >
                      <Plus className="w-3 h-3" /> Tambah Tugas Bebas
                    </button>
                  </div>

                  {/* Preset Cepat 1-Klik */}
                  <div className="flex flex-wrap gap-1.5">
                    {EXTRA_TASK_EQUIVALENCY_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() =>
                          setSingleExtraTaskRows((prev) => [
                            ...prev,
                            {
                              taskName: preset.taskName,
                              detail: preset.detail,
                              hours: preset.defaultHours,
                              category: preset.category,
                            },
                          ])
                        }
                        className={`px-2.5 py-1 rounded-full border text-[11px] font-semibold transition-colors ${
                          preset.category === 'utama_12'
                            ? 'bg-blue-50 hover:bg-blue-100 border-blue-200 text-blue-800'
                            : preset.category === 'guru_wali'
                              ? 'bg-teal-50 hover:bg-teal-100 border-teal-200 text-teal-800'
                              : 'bg-indigo-50 hover:bg-indigo-100 border-indigo-200 text-indigo-800'
                        }`}
                      >
                        + {preset.label}
                      </button>
                    ))}
                  </div>

                  {singleExtraTaskRows.length === 0 ? (
                    <div className="text-[11px] text-slate-400 italic py-1.5">
                      Klik preset cepat di atas (misal <strong>+ Ka. Lab (12 JTM)</strong> atau <strong>+ Guru Wali (2 JTM)</strong>) atau klik <strong>+ Tambah Tugas Bebas</strong>.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {singleExtraTaskRows.map((row, idx) => {
                        const rowCat = resolveExtraTaskCategory(row);
                        return (
                          <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                            <select
                              value={rowCat}
                              onChange={(e) => {
                                const nextCat = e.target.value as ExtraTaskCategory;
                                setSingleExtraTaskRows((prev) =>
                                  prev.map((item, i) =>
                                    i === idx
                                      ? {
                                          ...item,
                                          category: nextCat,
                                          hours: EXTRA_TASK_CATEGORY_META[nextCat].defaultHours,
                                        }
                                      : item
                                  )
                                );
                              }}
                              className="col-span-12 sm:col-span-3 border border-slate-300 rounded-lg px-2 py-1.5 text-[11px] font-semibold bg-white"
                            >
                              <option value="utama_12">Tugas Utama (12 JTM)</option>
                              <option value="lain_2">Tugas Lain (maks 6)</option>
                              <option value="guru_wali">Guru Wali (37,5 jam)</option>
                            </select>
                            <input
                              type="text"
                              value={row.taskName}
                              onChange={(e) =>
                                setSingleExtraTaskRows((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, taskName: e.target.value } : item
                                  )
                                )
                              }
                              placeholder="Nama Tugas (misal: Kepala Laboratorium IPA)"
                              className="col-span-12 sm:col-span-3 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs"
                            />
                            <input
                              type="text"
                              value={row.detail || ''}
                              onChange={(e) =>
                                setSingleExtraTaskRows((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, detail: e.target.value } : item
                                  )
                                )
                              }
                              placeholder="Keterangan / Unit (opsional)"
                              className="col-span-7 sm:col-span-3 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs"
                            />
                            <div className="col-span-4 sm:col-span-2 flex items-center gap-1">
                              <input
                                type="number"
                                min={0}
                                max={48}
                                value={row.hours}
                                onChange={(e) =>
                                  setSingleExtraTaskRows((prev) =>
                                    prev.map((item, i) =>
                                      i === idx
                                        ? { ...item, hours: Math.max(0, Number(e.target.value || 0)) }
                                        : item
                                    )
                                  )
                                }
                                className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-mono text-right"
                              />
                              <span className="text-[11px] font-semibold text-slate-500">JTM</span>
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                setSingleExtraTaskRows((prev) => prev.filter((_, i) => i !== idx))
                              }
                              title="Hapus baris"
                              className="col-span-1 p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 justify-self-end"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Bar Kalkulator JTM Permendikdasmen 11/2025 + Sinkron Diktum KESATU/KEDUA/KETIGA */}
                <div className="rounded-xl bg-blue-50/80 border border-blue-200 px-3.5 py-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-blue-950 font-mono">
                      <span>
                        Tatap Muka: <strong>{singleWorkloadSummary.teachingJtm} JTM</strong>
                        {singleWorkloadSummary.rombelCount > 0 ? ` (${singleWorkloadSummary.rombelCount} rombel)` : ''}
                      </span>
                      <span>+</span>
                      <span>
                        Utama: <strong>{singleWorkloadSummary.utamaJtm} JTM</strong>
                      </span>
                      <span>+</span>
                      <span>
                        Tugas Lain:{' '}
                        <strong>
                          {singleWorkloadSummary.recognizedLainJtm} JTM
                          {singleWorkloadSummary.isLainCapped ? ` (dari ${singleWorkloadSummary.rawLainJtm}, cap 6)` : ''}
                        </strong>
                      </span>
                      <span>=</span>
                      <span className="text-blue-700 font-extrabold text-sm">
                        Total Diakui: {singleWorkloadSummary.recognizedTotalJtm} JTM/Minggu
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {singleWorkloadSummary.jtmComplianceStatus === 'MEETS_24' && (
                        <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">
                          ✓ Memenuhi ≥ 24 JTM
                        </span>
                      )}
                      {singleWorkloadSummary.jtmComplianceStatus === 'UNDER_24' && (
                        <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                          Kurang {singleWorkloadSummary.missingTo24Jtm} JTM dari 24 JTM
                        </span>
                      )}
                      {singleWorkloadSummary.jtmComplianceStatus === 'OVER_40' && (
                        <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-800 border border-rose-300">
                          Melebihi 40 JTM
                        </span>
                      )}
                      {singleWorkloadSummary.guruWaliJtm > 0 && (
                        <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-teal-100 text-teal-900 border border-teal-300">
                          + Guru Wali ({singleWorkloadSummary.guruWaliJtm} JTM • 37,5 jam)
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={handleAutoFillSingleDecisionText}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white hover:bg-blue-100 border border-blue-300 text-blue-800 text-[11px] font-bold transition-colors"
                      >
                        <FileText className="w-3 h-3" /> Isi Diktum KESATU–KETIGA Otomatis
                      </button>
                    </div>
                  </div>

                  {singleWorkloadSummary.warnings.length > 0 && (
                    <div className="space-y-1 pt-1 border-t border-blue-200/70">
                      {singleWorkloadSummary.warnings.map((w, i) => (
                        <div key={i} className="text-[11px] text-amber-900 font-medium flex items-start gap-1.5">
                          <ShieldAlert className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                          <span>{w}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block font-semibold text-slate-700">
                Dasar Hukum / Menimbang &amp; Mengingat (Tercetak di SK)
              </label>
              <button
                type="button"
                onClick={() => setSingleLegalBasis(bulkLegalBasis || DEFAULT_SK_KBM_LEGAL_BASIS)}
                className="text-[11px] font-semibold text-blue-700 hover:underline"
              >
                Samakan dengan Template SK Massal
              </button>
            </div>
            <textarea
              rows={singleIncludeWorkloadTable ? 6 : 3}
              value={singleLegalBasis}
              onChange={(e) => setSingleLegalBasis(e.target.value)}
              className="w-full border border-slate-300 rounded-lg px-3 py-2 text-xs leading-relaxed"
            />
          </div>

          <div>
            <label className="block font-semibold text-slate-700 mb-1">Isi Penugasan *</label>
            <textarea
              rows={4}
              required
              value={singleContent}
              onChange={(e) => setSingleContent(e.target.value)}
              placeholder="Tuliskan rincian penugasan guru secara jelas dan formal..."
              className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
            />
          </div>

          <div className="pt-3 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            {canESign ? (
              <label className="flex items-center gap-2 text-xs font-semibold text-emerald-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={signImmediately}
                  onChange={(e) => setSignImmediately(e.target.checked)}
                  className="w-4 h-4 rounded text-emerald-600"
                />
                <span>Langsung Tanda Tangani Digital (E-Sign SHA-256 + QR) &amp; kirim ke akun guru</span>
              </label>
            ) : (
              <span className="text-xs text-slate-500">
                Sesuai RBAC, draf dari Tata Usaha akan masuk ke antrean <strong>E-Sign Kepala Sekolah</strong> terlebih dahulu.
              </span>
            )}
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={savingSingle || !singleRecipientUid}
                onClick={() => handleOpenSingleDraftPreview(false)}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-45 text-slate-800 font-bold text-xs"
              >
                <Eye className="w-3.5 h-3.5 text-blue-600" />
                Pratinjau Draf A4
              </button>
              <button
                type="submit"
                disabled={savingSingle}
                className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-bold text-xs shadow-sm"
              >
                {savingSingle
                  ? 'Menyimpan...'
                  : canESign && signImmediately
                    ? 'Tinjau & Terbitkan E-Sign'
                    : 'Tinjau & Simpan ke Antrean E-Sign'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* TAB 4: UPLOAD EXTERNAL SK YAYASAN / SK DINAS */}
      {subTab === 'upload_external' && (
        <form onSubmit={handleSaveExternalUpload} className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4 shadow-xs text-xs">
          <div className="border-b border-slate-100 pb-3">
            <h4 className="font-bold text-slate-900 text-base">Upload Scan Resmi SK Yayasan / SK Dinas / Arsip Lama</h4>
            <p className="text-slate-500 mt-0.5">
              Unggah berkas PDF/scan SK yang ditandatangani di luar portal (seperti SK GTY/GTT Yayasan atau SK Dinas) agar tersimpan aman (<em>Read-Only</em>) di Brankas Legal akun guru penerima.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Jenis Berkas *</label>
              <select
                value={extKind}
                onChange={(e) => {
                  const val = e.target.value as LegalDocKind;
                  setExtKind(val);
                  if (val === 'SK_YAYASAN') setExtInstitution('YAYASAN');
                  else if (val === 'SK_DINAS') setExtInstitution('DINAS');
                }}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white"
              >
                <option value="SK_YAYASAN">SK Yayasan (Pengangkatan KS / GTY / GTT)</option>
                <option value="SK_DINAS">SK Dinas / Pemerintah (PNS / PPPK / KS)</option>
                <option value="SURAT_TUGAS">Arsip Surat Tugas Scan</option>
                <option value="LAINNYA">Dokumen Legal Lainnya</option>
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Instansi Penerbit *</label>
              <input
                type="text"
                required
                value={extIssuerLabel}
                onChange={(e) => setExtIssuerLabel(e.target.value)}
                placeholder="Contoh: Yayasan Pendidikan Islam Diponegoro"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block font-semibold text-slate-700">PTK / Kepala Sekolah Penerima *</label>
                {canESign && profile?.uid && (
                  <button
                    type="button"
                    onClick={() => {
                      setExtRecipientUid(profile.uid);
                      setExtKind('SK_YAYASAN');
                      setExtInstitution('YAYASAN');
                      if (!extTitle.trim()) {
                        setExtTitle('SK Pengangkatan Kepala Sekolah');
                      }
                    }}
                    className="text-[11px] font-bold text-blue-700 hover:underline"
                  >
                    + Pilih Diri Sendiri (SK KS)
                  </button>
                )}
              </div>
              <select
                required
                value={extRecipientUid}
                onChange={(e) => setExtRecipientUid(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white"
              >
                <option value="">-- Pilih PTK / Kepala Sekolah --</option>
                {teachers.map((t) => (
                  <option key={t.uid} value={t.uid}>
                    {t.name}{t.roleLabel ? ` — ${t.roleLabel}` : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Nomor SK *</label>
              <input
                type="text"
                required
                value={extDocNumber}
                onChange={(e) => setExtDocNumber(e.target.value)}
                placeholder="Contoh: 012/YPI-DW/SK-GTY/VII/2026"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm font-mono"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Judul / Perihal SK *</label>
              <input
                type="text"
                required
                value={extTitle}
                onChange={(e) => setExtTitle(e.target.value)}
                placeholder="Contoh: SK Pengangkatan Guru Tetap Yayasan (GTY)"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Tanggal SK *</label>
              <input
                type="date"
                required
                value={extIssuedDate}
                onChange={(e) => setExtIssuedDate(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
          </div>

          <div>
            <label className="block font-semibold text-slate-700 mb-1">Berkas Scan SK (PDF / JPG / PNG, maks 12MB) *</label>
            <input
              ref={extFileRef}
              type="file"
              accept="application/pdf,image/jpeg,image/png,image/webp"
              className="hidden"
              onChange={(e) =>
                handleUploadFile(
                  e.target.files?.[0],
                  'legal-external',
                  (url, name) => {
                    setExtFileUrl(url);
                    setExtFileName(name);
                  },
                  setUploadingExt
                )
              }
            />
            <div className="flex items-center gap-3">
              <button
                type="button"
                disabled={uploadingExt}
                onClick={() => extFileRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 font-bold"
              >
                <Upload className="w-3.5 h-3.5" />
                {uploadingExt ? 'Mengunggah...' : 'Pilih File PDF / Scan'}
              </button>
              <span className="text-slate-600 truncate">{extFileName ? `✓ ${extFileName}` : 'Belum ada file dipilih'}</span>
            </div>
          </div>

          <div className="pt-3 border-t border-slate-100 flex justify-end">
            <button
              type="submit"
              disabled={savingExt || uploadingExt || !extFileUrl}
              className="px-5 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 disabled:opacity-50 text-white font-bold text-xs shadow-sm"
            >
              {savingExt ? 'Menyimpan...' : 'Simpan & Distribusikan ke Akun Guru'}
            </button>
          </div>
        </form>
      )}

      {/* TAB 5: TEACHER CERTIFICATES VERIFICATION (FOR AKREDITASI & HR) */}
      {subTab === 'certificates' && (
        <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
            <div>
              <h4 className="font-bold text-slate-900 text-base flex items-center gap-2">
                <Award className="w-5 h-5 text-emerald-600" />
                Verifikasi &amp; Rekap Sertifikat Pelatihan Guru
              </h4>
              <p className="text-xs text-slate-500 mt-0.5">
                Tinjau sertifikat pelatihan eksternal yang diunggah guru untuk bukti pengembangan kompetensi &amp; Akreditasi Sekolah.
              </p>
            </div>
            <div className="px-3 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs font-bold text-emerald-800">
              Total JP Terverifikasi Sekolah:{' '}
              {certificateDocs
                .filter((c) => c.status === 'VERIFIED')
                .reduce((s, c) => s + Number(c.trainingHours || 0), 0)}{' '}
              JP
            </div>
          </div>

          {certificateDocs.length === 0 ? (
            <div className="p-8 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-center text-xs text-slate-500">
              Belum ada guru yang mengunggah sertifikat pelatihan eksternal.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
              {certificateDocs.map((cert) => {
                const stMeta = LEGAL_DOC_STATUS_META[cert.status] || LEGAL_DOC_STATUS_META.PENDING_VERIFY;
                return (
                  <div
                    key={cert.id}
                    className="p-4 bg-white hover:bg-slate-50/70 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-sm text-slate-900">{cert.title}</span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${stMeta.badgeClass}`}>
                          {stMeta.label}
                        </span>
                      </div>
                      <div className="text-xs text-slate-600 flex flex-wrap items-center gap-3">
                        <span className="inline-flex items-center gap-1">
                          <Users className="w-3.5 h-3.5 text-slate-400" />
                          <strong>{cert.recipientName}</strong>
                        </span>
                        <span>Penyelenggara: {cert.trainingOrganizer || cert.issuerLabel}</span>
                        {cert.trainingHours && (
                          <span className="font-semibold text-emerald-700">{cert.trainingHours} JP</span>
                        )}
                        <span>{formatDate(cert.issuedDate)}</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setPreviewDoc(cert)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold"
                      >
                        <Eye className="w-3.5 h-3.5" /> Lihat File
                      </button>
                      {cert.status !== 'VERIFIED' && (
                        <button
                          type="button"
                          disabled={busyId === cert.id}
                          onClick={() => handleVerifyCert(cert, true)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" /> Verifikasi
                        </button>
                      )}
                      {cert.status === 'PENDING_VERIFY' && (
                        <button
                          type="button"
                          disabled={busyId === cert.id}
                          onClick={() => handleVerifyCert(cert, false)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-semibold"
                        >
                          <XCircle className="w-3.5 h-3.5" /> Tolak
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 6: PRINCIPAL E-SIGN SPECIMEN & LETTERHEAD CONFIG */}
      {subTab === 'esign_setup' && canESign && (
        <div className="space-y-6">
          <SchoolLetterheadConfigCard
            title="Kop Surat Resmi Sekolah (Otomatis di Seluruh SK, Surat Tugas, Ujian & PDF)"
            onSaved={(updated) => {
              setLetterhead((prev) => ({ ...prev, ...updated }));
              if (updated.foundationName !== undefined) setCfgFoundationName(updated.foundationName);
            }}
          />

        <form onSubmit={handleSaveESignSetup} className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4 shadow-xs text-xs">
          <div className="border-b border-slate-100 pb-3">
            <h4 className="font-bold text-slate-900 text-base">Konfigurasi Kop Yayasan &amp; Spesimen Tanda Tangan Digital Kepala Sekolah</h4>
            <p className="text-slate-500 mt-0.5">
              Nama, NIP, dan gambar tanda tangan PNG transparan ini otomatis dicetak pada setiap SK &amp; Surat Tugas yang Anda E-Sign.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Nama Yayasan (Kop Surat Atas)</label>
              <input
                type="text"
                value={cfgFoundationName}
                onChange={(e) => setCfgFoundationName(e.target.value)}
                placeholder="Contoh: YAYASAN PENDIDIKAN ISLAM DIPONEGORO"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Nama Lengkap &amp; Gelar Kepala Sekolah</label>
              <input
                type="text"
                value={cfgPrincipalName}
                onChange={(e) => setCfgPrincipalName(e.target.value)}
                placeholder="Contoh: Drs. H. Ahmad Fauzi, M.Pd."
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">NIP / NUPTK Kepala Sekolah (Opsional)</label>
              <input
                type="text"
                value={cfgPrincipalNip}
                onChange={(e) => setCfgPrincipalNip(e.target.value)}
                placeholder="Contoh: 19780512 200501 1 004"
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm font-mono"
              />
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center gap-4 pt-2">
            <div className="w-48 h-24 rounded-xl border border-dashed border-slate-300 bg-slate-50 flex items-center justify-center overflow-hidden p-2">
              {cfgSigUrl ? (
                <img src={cfgSigUrl} alt="Spesimen TTD" className="max-h-20 object-contain" />
              ) : (
                <span className="text-[11px] text-slate-400">Belum ada spesimen TTD</span>
              )}
            </div>
            <div className="space-y-2">
              <input
                ref={sigFileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) =>
                  handleUploadFile(
                    e.target.files?.[0],
                    'legal-signatures',
                    (url) => setCfgSigUrl(url),
                    setUploadingSig
                  )
                }
              />
              <button
                type="button"
                disabled={uploadingSig}
                onClick={() => sigFileRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-300 font-bold"
              >
                <Upload className="w-3.5 h-3.5" />
                {uploadingSig ? 'Mengunggah...' : 'Unggah Spesimen Tanda Tangan (PNG)'}
              </button>
              <p className="text-[11px] text-slate-500">
                Disarankan PNG latar transparan. Meski tanpa gambar TTD, setiap dokumen yang di-E-Sign tetap sah dengan QR Verifikasi &amp; Hash SHA-256.
              </p>
            </div>
          </div>

          <div className="pt-3 border-t border-slate-100 flex justify-end">
            <button
              type="submit"
              disabled={savingCfg}
              className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-bold text-xs shadow-sm"
            >
              {savingCfg ? 'Menyimpan...' : 'Simpan Konfigurasi E-Sign'}
            </button>
          </div>
        </form>
        </div>
      )}

      <LegalDocumentPreviewModal
        docItem={previewDoc}
        letterhead={letterhead}
        onClose={() => setPreviewDoc(null)}
      />

      <LegalDocumentPreviewModal
        docItem={draftPreviewDoc}
        letterhead={letterhead}
        isDraftPreview
        confirmBusy={savingSingle}
        confirmLabel={
          canESign && signImmediately
            ? 'Yakin Benar • Terbitkan & E-Sign Digital'
            : 'Yakin Benar • Simpan ke Antrean E-Sign KS'
        }
        onConfirmPublish={draftPreviewCanConfirmSingle ? () => void executeCreateSingleDoc() : undefined}
        onClose={() => {
          setDraftPreviewDoc(null);
          setDraftPreviewCanConfirmSingle(false);
        }}
      />
    </div>
  );
}
