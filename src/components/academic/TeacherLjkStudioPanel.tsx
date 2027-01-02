import React, { useEffect, useMemo, useState } from 'react';
import { compareClassName, comparePersonName, sortClassNames } from '../../lib/sortUtils';
import {
  Printer,
  Send,
  Users,
  FileText,
  CheckCircle2,
  Clock,
  Trash2,
  Camera,
  Sparkles,
  Search,
  RefreshCw,
  Eye,
} from 'lucide-react';
import { addDoc, collection, deleteDoc, doc, getDocs, query, where } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { useAuth } from '../../contexts/AuthContext';
import { useTenant } from '../../foundation/tenant/TenantContext';
import { usePeriod } from '../../contexts/PeriodContext';
import { getCurriculumMasterResult } from '../../domains/teacher/services';
import { loadSchoolLetterhead } from '../../domains/legal/legalDocumentService';
import type { SchoolLetterheadInfo } from '../../domains/legal/legalDocumentTypes';
import {
  buildLjkCombinedCode,
  computeCurriculumTeacherSubjectCodes,
  countActiveLjkQuestions,
  getTeacherBadgeColor,
  summarizeLjkSections,
  type LjkEssayLayoutStyle,
  type LjkIdentityMode,
  type LjkPaperSize,
  type LjkPgOptions,
  type LjkPrintRequestRecord,
  type LjkSheetConfig,
  type LjkStudentIdentity,
  type LjkTargetScope,
} from '../../domains/academic/ljkUtils';
import { downloadLjkPdf } from '../../domains/academic/ljkPdfGenerator';

const EXAM_TITLE_PRESETS = [
  'ULANGAN HARIAN',
  'PENILAIAN TENGAH SEMESTER (PTS)',
  'PENILAIAN AKHIR SEMESTER (PAS)',
  'PENILAIAN AKHIR TAHUN (PAT)',
  'UJIAN SEKOLAH (US)',
  'TRY OUT UJIAN',
];

export default function TeacherLjkStudioPanel() {
  const { profile } = useAuth();
  const { activeTenant } = useTenant();
  const { activeYear, activeSemester } = usePeriod();
  const tenantId = activeTenant?.id || profile?.tenantId || 'default';

  const [loading, setLoading] = useState(true);
  const [letterhead, setLetterhead] = useState<SchoolLetterheadInfo>({
    schoolName: activeTenant?.name || 'SEKOLAH',
    logoUrl: '/logo.png',
  });
  const [allStudents, setAllStudents] = useState<LjkStudentIdentity[]>([]);
  const [teacherSubjects, setTeacherSubjects] = useState<string[]>([]);
  const [hasCurriculumLoads, setHasCurriculumLoads] = useState<boolean>(true);
  const [teacherClasses, setTeacherClasses] = useState<string[]>([]);
  const [curriculumMaps, setCurriculumMaps] = useState<ReturnType<typeof computeCurriculumTeacherSubjectCodes>>({
    teacherCodes: {},
    subjectCodes: {},
    teacherColors: {},
  });
  const [myRequests, setMyRequests] = useState<LjkPrintRequestRecord[]>([]);

  // Builder state
  const [examTitle, setExamTitle] = useState('PENILAIAN TENGAH SEMESTER (PTS)');
  const [subject, setSubject] = useState('');
  const [examDate, setExamDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [paperSize, setPaperSize] = useState<LjkPaperSize>('a4');
  const [identityMode, setIdentityMode] = useState<LjkIdentityMode>('personalized');
  const [includePhoto, setIncludePhoto] = useState(true);
  const [targetScope, setTargetScope] = useState<LjkTargetScope>('by_class');
  const [targetClasses, setTargetClasses] = useState<string[]>([]);
  const [selectedStudentUids, setSelectedStudentUids] = useState<string[]>([]);
  const [studentSearch, setStudentSearch] = useState('');
  const [extraBlankCopies, setExtraBlankCopies] = useState(2);

  // Modular question sections
  const [pgCount, setPgCount] = useState(30);
  const [pgOptions, setPgOptions] = useState<LjkPgOptions>('A-E');
  const [bsCount, setBsCount] = useState(0);
  const [pgKompleksCount, setPgKompleksCount] = useState(0);
  const [menjodohkanCount, setMenjodohkanCount] = useState(0);
  const [isianCount, setIsianCount] = useState(0);
  const [essayCount, setEssayCount] = useState(5);
  const [essayLayoutStyle, setEssayLayoutStyle] = useState<LjkEssayLayoutStyle>('two_col_blank');
  const [essayExtraFullPage, setEssayExtraFullPage] = useState(false);
  const [essayLinesPerQuestion, setEssayLinesPerQuestion] = useState(4);
  const [notesForTu, setNotesForTu] = useState('');

  const [generatingPdf, setGeneratingPdf] = useState(false);
  const [sendingToTu, setSendingToTu] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadStudioData = async () => {
    if (!profile?.uid) return;
    setLoading(true);
    try {
      const [masterRes, usersSnap, reqSnap, lh] = await Promise.all([
        getCurriculumMasterResult().catch(() => null),
        getDocs(collection(db, 'users')).catch(() => null),
        getDocs(query(collection(db, 'ljk_print_requests'), where('createdByUid', '==', profile.uid))).catch(() => null),
        loadSchoolLetterhead(tenantId, activeTenant?.name),
      ]);

      setLetterhead(lh);

      const rawUsers = usersSnap
        ? usersSnap.docs
            .map((d) => ({ id: d.id, uid: d.id, ...(d.data() as any) }))
            .filter((u) => !tenantId || tenantId === 'default' || !u.tenantId || u.tenantId === tenantId)
        : [];

      // Exact same role list as CurriculumDashboard.tsx (`getUsersByRoles(['teacher','admin','super_admin','curriculum','tu'])`)
      const curriculumTeacherRoles = new Set(['teacher', 'admin', 'super_admin', 'curriculum', 'tu']);
      const teachers = rawUsers.filter((u) => {
        const roles = [String(u.role || ''), ...(Array.isArray(u.additionalRoles) ? u.additionalRoles.map(String) : [])];
        return roles.some((r) => curriculumTeacherRoles.has(r));
      });
      const students: LjkStudentIdentity[] = rawUsers
        .filter((u) => u.role === 'student')
        .map((u) => ({
          uid: String(u.uid || u.id),
          name: String(u.name || u.displayName || '').trim(),
          className: String(u.className || u.kelas || '').trim() || undefined,
          nisn: u.nisn ? String(u.nisn).trim() : undefined,
          nis: u.nis ? String(u.nis).trim() : undefined,
          photoUrl: String(u.photoUrl || u.photoURL || u.avatarUrl || '').trim() || undefined,
        }))
        .filter((s) => s.name)
        .sort((a, b) => {
          const clsCmp = (a.className || 'ZZZ').localeCompare(b.className || 'ZZZ', 'id', { numeric: true });
          if (clsCmp !== 0) return clsCmp;
          return a.name.localeCompare(b.name, 'id');
        });
      setAllStudents(students);

      const master = masterRes && masterRes.isSuccess ? masterRes.getValue() : null;
      const loads = Array.isArray(master?.teachingLoads) ? master!.teachingLoads : [];
      const maps = computeCurriculumTeacherSubjectCodes(loads, teachers);
      setCurriculumMaps(maps);

      const myLoads = loads.filter((l: any) => String(l.teacherId || '') === profile.uid);
      const mySubs: string[] = Array.from(
        new Set<string>(myLoads.map((l: any) => String(l.subject || '').trim()).filter(Boolean))
      ).sort();
      setHasCurriculumLoads(mySubs.length > 0);
      setTeacherSubjects(mySubs);
      if (!subject && mySubs.length > 0) {
        setSubject(mySubs[0]);
      } else if (mySubs.length > 0 && !mySubs.includes(subject)) {
        setSubject(mySubs[0]);
      }

      const myCls: string[] = Array.from(
        new Set<string>(myLoads.map((l: any) => String(l.className || '').trim()).filter(Boolean))
      ).sort((a, b) => a.localeCompare(b, 'id', { numeric: true }));
      setTeacherClasses(myCls);
      if (targetClasses.length === 0 && myCls.length > 0) {
        setTargetClasses([myCls[0]]);
      }

      const reqs = reqSnap
        ? reqSnap.docs
            .map((d) => ({ id: d.id, ...(d.data() as any) }) as LjkPrintRequestRecord)
            .filter((r) => !tenantId || tenantId === 'default' || !r.tenantId || r.tenantId === tenantId)
            .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
        : [];
      setMyRequests(reqs);
    } catch (err) {
      console.error('[TeacherLjkStudioPanel] load error:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadStudioData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile?.uid, tenantId]);

  const allClassOptions = useMemo(() => {
    const set = new Set<string>(teacherClasses);
    allStudents.forEach((s) => {
      if (s.className) set.add(s.className);
    });
    return sortClassNames(Array.from(set));
  }, [teacherClasses, allStudents]);

  const effectiveSubject = subject;
  const teacherCode = (profile?.uid && curriculumMaps.teacherCodes[profile.uid]) || '?';
  const subjectCode =
    effectiveSubject && curriculumMaps.subjectCodes[effectiveSubject] !== undefined
      ? String(curriculumMaps.subjectCodes[effectiveSubject])
      : '';
  const combinedCode = buildLjkCombinedCode(teacherCode, subjectCode);
  const badgeColor = getTeacherBadgeColor(teacherCode);

  const selectedStudents = useMemo<LjkStudentIdentity[]>(() => {
    if (identityMode !== 'personalized') return [];
    const list =
      targetScope === 'by_class'
        ? (() => {
            const clsSet = new Set(targetClasses);
            return allStudents.filter((s) => s.className && clsSet.has(s.className));
          })()
        : (() => {
            const uidSet = new Set(selectedStudentUids);
            return allStudents.filter((s) => uidSet.has(s.uid));
          })();
    return [...list].sort(
      (a, b) => compareClassName(a.className, b.className, 'asc') || comparePersonName(a.name, b.name, 'asc')
    );
  }, [identityMode, targetScope, targetClasses, selectedStudentUids, allStudents]);

  const filteredStudentPicker = useMemo(() => {
    const q = studentSearch.trim().toLowerCase();
    const list = !q
      ? allStudents
      : allStudents.filter(
          (s) =>
            s.name.toLowerCase().includes(q) ||
            (s.className || '').toLowerCase().includes(q) ||
            (s.nisn || '').includes(q)
        );
    return [...list].sort(
      (a, b) => compareClassName(a.className, b.className, 'asc') || comparePersonName(a.name, b.name, 'asc')
    );
  }, [allStudents, studentSearch]);

  const studentsWithPhotoCount = useMemo(
    () => selectedStudents.filter((s) => Boolean(s.photoUrl)).length,
    [selectedStudents]
  );

  const buildCurrentConfig = (): LjkSheetConfig => ({
    examTitle: examTitle.trim() || 'LEMBAR JAWABAN UJIAN',
    subject: effectiveSubject || 'Mata Pelajaran',
    examDate,
    teacherUid: profile?.uid || '',
    teacherName: profile?.name || 'Guru',
    teacherCode,
    subjectCode,
    combinedCode,
    badgeColor,
    paperSize,
    identityMode,
    includePhoto,
    pgCount: Math.max(0, Math.min(60, Number(pgCount) || 0)),
    pgOptions,
    bsCount: Math.max(0, Math.min(30, Number(bsCount) || 0)),
    pgKompleksCount: Math.max(0, Math.min(30, Number(pgKompleksCount) || 0)),
    menjodohkanCount: Math.max(0, Math.min(20, Number(menjodohkanCount) || 0)),
    isianCount: Math.max(0, Math.min(20, Number(isianCount) || 0)),
    essayCount: Math.max(0, Math.min(15, Number(essayCount) || 0)),
    essayLayoutStyle,
    essayExtraFullPage,
    essayLinesPerQuestion,
    extraBlankCopies: Math.max(0, Math.min(20, Number(extraBlankCopies) || 0)),
  });

  const totalQuestions = countActiveLjkQuestions({
    pgCount,
    bsCount,
    pgKompleksCount,
    menjodohkanCount,
    isianCount,
    essayCount,
  });

  const applyPreset = (preset: 'pg40' | 'pg30_esai5' | 'akm_mix' | 'esai5') => {
    if (preset === 'pg40') {
      setPgCount(40);
      setBsCount(0);
      setPgKompleksCount(0);
      setMenjodohkanCount(0);
      setIsianCount(0);
      setEssayCount(0);
    } else if (preset === 'pg30_esai5') {
      setPgCount(30);
      setBsCount(0);
      setPgKompleksCount(0);
      setMenjodohkanCount(0);
      setIsianCount(0);
      setEssayCount(5);
      setEssayLinesPerQuestion(4);
    } else if (preset === 'akm_mix') {
      setPgCount(20);
      setBsCount(5);
      setPgKompleksCount(5);
      setMenjodohkanCount(5);
      setIsianCount(0);
      setEssayCount(3);
      setEssayLinesPerQuestion(4);
    } else {
      setPgCount(0);
      setBsCount(0);
      setPgKompleksCount(0);
      setMenjodohkanCount(0);
      setIsianCount(0);
      setEssayCount(5);
      setEssayLinesPerQuestion(7);
    }
  };

  const handleDownloadNow = async (forceBlank = false) => {
    if (!hasCurriculumLoads || !effectiveSubject) {
      setNotice({ type: 'error', text: 'Beban mengajar Anda belum dipetakan Kurikulum sehingga kode LJK belum tersedia.' });
      return;
    }
    if (totalQuestions === 0) {
      setNotice({ type: 'error', text: 'Pilih minimal 1 tipe soal (PG, B/S, PGK, Menjodohkan, Isian, atau Uraian).' });
      return;
    }
    if (!forceBlank && identityMode === 'personalized' && selectedStudents.length === 0) {
      setNotice({ type: 'error', text: 'Pilih minimal 1 kelas atau siswa untuk mode LJK otomatis per siswa.' });
      return;
    }
    setGeneratingPdf(true);
    setNotice(null);
    try {
      const cfg = buildCurrentConfig();
      await downloadLjkPdf({
        config: cfg,
        letterhead,
        students: selectedStudents,
        forceBlankMaster: forceBlank,
      });
      setNotice({
        type: 'success',
        text: forceBlank || identityMode === 'blank'
          ? `Master LJK kosong (${cfg.combinedCode}) berhasil diunduh.`
          : `PDF LJK terpersonalisasi (${cfg.combinedCode}) untuk ${selectedStudents.length} siswa${cfg.extraBlankCopies > 0 ? ` + ${cfg.extraBlankCopies} cadangan` : ''} berhasil diunduh.`,
      });
    } catch (err) {
      console.error('Failed generating LJK PDF:', err);
      setNotice({ type: 'error', text: 'Gagal menyusun PDF LJK. Silakan coba lagi.' });
    } finally {
      setGeneratingPdf(false);
    }
  };

  const handleSendToTuQueue = async () => {
    if (!profile?.uid) return;
    if (!hasCurriculumLoads || !effectiveSubject) {
      setNotice({ type: 'error', text: 'Beban mengajar Anda belum dipetakan Kurikulum sehingga LJK belum dapat diajukan.' });
      return;
    }
    if (totalQuestions === 0) {
      setNotice({ type: 'error', text: 'Pilih minimal 1 tipe soal sebelum mengirim ke antrean cetak TU.' });
      return;
    }
    if (identityMode === 'personalized' && selectedStudents.length === 0) {
      setNotice({ type: 'error', text: 'Pilih minimal 1 kelas atau siswa target terlebih dahulu.' });
      return;
    }
    setSendingToTu(true);
    setNotice(null);
    try {
      const cfg = buildCurrentConfig();
      const now = Date.now();
      const payload: Omit<LjkPrintRequestRecord, 'id'> = {
        tenantId,
        academicYear: activeYear?.name || '',
        semester: activeSemester?.type || '',
        config: cfg,
        targetScope,
        targetClasses: targetScope === 'by_class' ? targetClasses : [],
        selectedStudentUids: targetScope === 'selected_students' ? selectedStudentUids : [],
        studentCountSnapshot: identityMode === 'personalized' ? selectedStudents.length : 1,
        notesForTu: notesForTu.trim(),
        status: 'QUEUED_FOR_TU',
        createdByUid: profile.uid,
        createdByName: profile.name || 'Guru',
        createdAt: now,
        updatedAt: now,
      };
      await addDoc(collection(db, 'ljk_print_requests'), payload);
      setNotesForTu('');
      setNotice({
        type: 'success',
        text: `Berhasil! LJK Kode ${cfg.combinedCode} (${cfg.badgeColor.name}) telah masuk ke Antrean Cetak LJK di Portal TU.`,
      });
      await loadStudioData();
    } catch (err) {
      console.error('Failed queuing LJK for TU:', err);
      setNotice({ type: 'error', text: 'Gagal mengirim LJK ke antrean cetak TU.' });
    } finally {
      setSendingToTu(false);
    }
  };

  const handleDeleteRequest = async (reqItem: LjkPrintRequestRecord) => {
    if (!reqItem.id) return;
    if (!window.confirm(`Hapus pengajuan cetak LJK "${reqItem.config.subject} (${reqItem.config.combinedCode})"?`)) return;
    try {
      await deleteDoc(doc(db, 'ljk_print_requests', reqItem.id));
      await loadStudioData();
    } catch (err) {
      console.error(err);
      alert('Gagal menghapus pengajuan LJK.');
    }
  };

  const handleReprintSavedRequest = async (reqItem: LjkPrintRequestRecord) => {
    setGeneratingPdf(true);
    try {
      let targetStudents: LjkStudentIdentity[] = [];
      if (reqItem.config.identityMode === 'personalized') {
        if (reqItem.targetScope === 'by_class') {
          const clsSet = new Set(reqItem.targetClasses || []);
          targetStudents = allStudents.filter((s) => s.className && clsSet.has(s.className));
        } else {
          const uidSet = new Set(reqItem.selectedStudentUids || []);
          targetStudents = allStudents.filter((s) => uidSet.has(s.uid));
        }
      }
      await downloadLjkPdf({
        config: reqItem.config,
        letterhead,
        students: targetStudents,
      });
    } catch (err) {
      console.error(err);
      alert('Gagal mencetak ulang PDF LJK.');
    } finally {
      setGeneratingPdf(false);
    }
  };

  const previewStudent = identityMode === 'personalized' ? selectedStudents[0] || null : null;

  if (loading) {
    return (
      <div className="p-8 text-center text-sm text-gray-500 bg-white rounded-xl border border-gray-200">
        Memuat Studio Cetak LJK &amp; kode warna Kurikulum...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header & Teacher Color Code Identity */}
      <div className="bg-white rounded-2xl border border-gray-200 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h3 className="text-lg font-bold text-gray-900 flex items-center gap-2">
            <Printer className="w-5 h-5 text-blue-600" />
            Studio Cetak LJK (Anti-Tertukar &amp; Relasional TU)
          </h3>
          <p className="text-xs text-gray-500 mt-1">
            Kode bulat pojok kanan atas otomatis mengikuti <strong>Kode Guru &amp; Mapel Kurikulum</strong> dengan warna latar khas guru Anda agar LJK tidak pernah tertukar saat dikumpulkan.
          </p>
        </div>

        {/* Live Teacher Colored Circle Badge */}
        <div className="flex items-center gap-3 bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5 shrink-0">
          <div
            className="w-12 h-12 rounded-full flex items-center justify-center font-extrabold text-base shadow-sm border-2"
            style={{
              backgroundColor: badgeColor.bgHex,
              borderColor: badgeColor.borderHex,
              color: badgeColor.textHex,
            }}
            title={`Kode Guru ${teacherCode} (${badgeColor.name}) • Mapel ${subjectCode}`}
          >
            {combinedCode}
          </div>
          <div className="text-xs">
            <div className="font-bold text-gray-900">
              Kode Guru {teacherCode} • Warna {badgeColor.name}
            </div>
            <div className="text-gray-500">
              {subjectCode ? `Mapel #${subjectCode}: ` : 'Mapel: '}
              {effectiveSubject || 'Pilih mapel'}
            </div>
          </div>
        </div>
      </div>

      {notice && (
        <div
          className={`p-3.5 rounded-xl border text-xs sm:text-sm font-medium flex items-center gap-2 ${
            notice.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{notice.text}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* LEFT COLUMN: BUILDER FORM (7 cols) */}
        <div className="lg:col-span-7 space-y-5">
          {/* 1. Exam Info & Paper */}
          <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-4">
            <h4 className="font-bold text-gray-900 text-sm border-b border-gray-100 pb-2">
              1. Identitas Ujian &amp; Ukuran Kertas
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
              <div className="sm:col-span-2">
                <label className="block text-xs font-semibold text-gray-700 mb-1">Judul Evaluasi / Ujian</label>
                <input
                  type="text"
                  list="ljk-exam-presets"
                  value={examTitle}
                  onChange={(e) => setExamTitle(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-blue-500 outline-none"
                />
                <datalist id="ljk-exam-presets">
                  {EXAM_TITLE_PRESETS.map((p) => (
                    <option key={p} value={p} />
                  ))}
                </datalist>
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  Mata Pelajaran Anda (Terkunci Sesuai Kurikulum)
                </label>
                {hasCurriculumLoads ? (
                  <select
                    value={subject}
                    onChange={(e) => setSubject(e.target.value)}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:ring-2 focus:ring-blue-500 outline-none"
                  >
                    {teacherSubjects.map((s) => (
                      <option key={s} value={s}>
                        [{teacherCode}{curriculumMaps.subjectCodes[s] ?? ''}] {s}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900">
                    Beban mengajar Anda belum dipetakan oleh Waka Kurikulum. Hubungi Kurikulum agar kode guru &amp; mapel otomatis aktif.
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Tanggal Ujian</label>
                  <input
                    type="date"
                    value={examDate}
                    onChange={(e) => setExamDate(e.target.value)}
                    className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-xs focus:ring-2 focus:ring-blue-500 outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Ukuran Kertas</label>
                  <select
                    value={paperSize}
                    onChange={(e) => setPaperSize(e.target.value as LjkPaperSize)}
                    className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-xs bg-white font-semibold"
                  >
                    <option value="a4">A4 (210 × 297 mm)</option>
                    <option value="f4">F4 / Folio (215 × 330 mm)</option>
                  </select>
                </div>
              </div>
            </div>
          </div>

          {/* 2. Flexible Question Composition */}
          <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-2">
              <h4 className="font-bold text-gray-900 text-sm">
                2. Susunan Tipe Soal Bebas ({totalQuestions} butir)
              </h4>
              <div className="flex flex-wrap gap-1.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => applyPreset('pg40')}
                  className="px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold"
                >
                  40 PG
                </button>
                <button
                  type="button"
                  onClick={() => applyPreset('pg30_esai5')}
                  className="px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold"
                >
                  30 PG + 5 Uraian
                </button>
                <button
                  type="button"
                  onClick={() => applyPreset('akm_mix')}
                  className="px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold"
                >
                  Paket AKM Campuran
                </button>
                <button
                  type="button"
                  onClick={() => applyPreset('esai5')}
                  className="px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold"
                >
                  Full Uraian
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
              <div className="p-3 rounded-xl border border-gray-200 bg-gray-50/50 space-y-1.5">
                <label className="block font-bold text-gray-800">Pilihan Ganda (PG)</label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min={0}
                    max={60}
                    value={pgCount}
                    onChange={(e) => setPgCount(Math.max(0, Math.min(60, Number(e.target.value) || 0)))}
                    className="w-16 border border-gray-300 rounded-lg px-2 py-1.5 font-mono text-sm bg-white"
                  />
                  <select
                    value={pgOptions}
                    onChange={(e) => setPgOptions(e.target.value as LjkPgOptions)}
                    className="flex-1 border border-gray-300 rounded-lg px-1.5 py-1.5 bg-white font-semibold"
                  >
                    <option value="A-E">A–E</option>
                    <option value="A-D">A–D</option>
                  </select>
                </div>
              </div>

              <div className="p-3 rounded-xl border border-gray-200 bg-gray-50/50 space-y-1.5">
                <label className="block font-bold text-gray-800">Benar / Salah (B/S)</label>
                <input
                  type="number"
                  min={0}
                  max={30}
                  value={bsCount}
                  onChange={(e) => setBsCount(Math.max(0, Math.min(30, Number(e.target.value) || 0)))}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 font-mono text-sm bg-white"
                />
              </div>

              <div className="p-3 rounded-xl border border-gray-200 bg-gray-50/50 space-y-1.5">
                <label className="block font-bold text-gray-800">PG Kompleks (Kotak ✓)</label>
                <input
                  type="number"
                  min={0}
                  max={30}
                  value={pgKompleksCount}
                  onChange={(e) => setPgKompleksCount(Math.max(0, Math.min(30, Number(e.target.value) || 0)))}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 font-mono text-sm bg-white"
                />
              </div>

              <div className="p-3 rounded-xl border border-gray-200 bg-gray-50/50 space-y-1.5">
                <label className="block font-bold text-gray-800">Menjodohkan</label>
                <input
                  type="number"
                  min={0}
                  max={20}
                  value={menjodohkanCount}
                  onChange={(e) => setMenjodohkanCount(Math.max(0, Math.min(20, Number(e.target.value) || 0)))}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 font-mono text-sm bg-white"
                />
              </div>

              <div className="p-3 rounded-xl border border-gray-200 bg-gray-50/50 space-y-1.5">
                <label className="block font-bold text-gray-800">Isian Singkat</label>
                <input
                  type="number"
                  min={0}
                  max={20}
                  value={isianCount}
                  onChange={(e) => setIsianCount(Math.max(0, Math.min(20, Number(e.target.value) || 0)))}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 font-mono text-sm bg-white"
                />
              </div>

              <div className="p-3 rounded-xl border border-gray-200 bg-gray-50/50 space-y-1.5">
                <label className="block font-bold text-gray-800">Uraian / Esai</label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min={0}
                    max={15}
                    value={essayCount}
                    onChange={(e) => setEssayCount(Math.max(0, Math.min(15, Number(e.target.value) || 0)))}
                    className="w-16 border border-gray-300 rounded-lg px-2 py-1.5 font-mono text-sm bg-white"
                  />
                  {essayLayoutStyle === 'lined' && (
                    <select
                      value={essayLinesPerQuestion}
                      onChange={(e) => setEssayLinesPerQuestion(Number(e.target.value))}
                      className="flex-1 border border-gray-300 rounded-lg px-1.5 py-1.5 bg-white font-semibold"
                      title="Jumlah baris per nomor uraian"
                    >
                      <option value={3}>3 baris</option>
                      <option value={4}>4 baris</option>
                      <option value={6}>6 baris</option>
                      <option value={8}>8 baris</option>
                    </select>
                  )}
                </div>
              </div>
            </div>

            {essayCount > 0 && (
              <div className="rounded-xl border border-blue-200/80 bg-blue-50/40 p-3.5 space-y-2.5 text-xs">
                <div className="font-bold text-gray-900">Gaya Area Jawaban Uraian / Esai</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setEssayLayoutStyle('two_col_blank')}
                    className={`p-2.5 rounded-lg border text-left transition-colors ${
                      essayLayoutStyle === 'two_col_blank'
                        ? 'bg-white border-blue-600 ring-1 ring-blue-600 text-blue-950'
                        : 'bg-white/70 border-gray-200 text-gray-700 hover:border-gray-300'
                    }`}
                  >
                    <div className="font-bold">Polos 2 Kolom (Garis Tengah)</div>
                    <div className="text-[11px] text-gray-500 mt-0.5">
                      Rekomendasi Mat / Fis / Kim / Bio — lega untuk rumus &amp; gambar.
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setEssayLayoutStyle('full_blank')}
                    className={`p-2.5 rounded-lg border text-left transition-colors ${
                      essayLayoutStyle === 'full_blank'
                        ? 'bg-white border-blue-600 ring-1 ring-blue-600 text-blue-950'
                        : 'bg-white/70 border-gray-200 text-gray-700 hover:border-gray-300'
                    }`}
                  >
                    <div className="font-bold">Polos Penuh (1 Kolom)</div>
                    <div className="text-[11px] text-gray-500 mt-0.5">
                      Ruang bebas penuh tanpa garis pemisah (tabel/diagram lebar).
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setEssayLayoutStyle('lined')}
                    className={`p-2.5 rounded-lg border text-left transition-colors ${
                      essayLayoutStyle === 'lined'
                        ? 'bg-white border-blue-600 ring-1 ring-blue-600 text-blue-950'
                        : 'bg-white/70 border-gray-200 text-gray-700 hover:border-gray-300'
                    }`}
                  >
                    <div className="font-bold">Bergaris per Nomor</div>
                    <div className="text-[11px] text-gray-500 mt-0.5">
                      Model klasik bergaris (cocok untuk Bahasa / IPS / PAI).
                    </div>
                  </button>
                </div>
                {(essayLayoutStyle === 'two_col_blank' || essayLayoutStyle === 'full_blank') && (
                  <label className="inline-flex items-center gap-2 text-gray-700 font-medium cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      checked={essayExtraFullPage}
                      onChange={(e) => setEssayExtraFullPage(e.target.checked)}
                      className="rounded text-blue-600 focus:ring-blue-500"
                    />
                    <span>Tambah 1 halaman polos penuh di belakang (untuk soal uraian panjang / cetak bolak-balik)</span>
                  </label>
                )}
              </div>
            )}
          </div>

          {/* 3. Auto Student Identity & Photo */}
          <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-4">
            <h4 className="font-bold text-gray-900 text-sm border-b border-gray-100 pb-2">
              3. Identitas Siswa Otomatis &amp; Pasfoto di LJK
            </h4>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setIdentityMode('personalized')}
                className={`p-3 rounded-xl border text-left transition-all ${
                  identityMode === 'personalized'
                    ? 'border-blue-600 bg-blue-50/60 ring-1 ring-blue-600'
                    : 'border-gray-200 hover:border-gray-300'
                }`}
              >
                <div className="text-xs font-bold text-gray-900 flex items-center gap-1.5">
                  <Users className="w-4 h-4 text-blue-600" />
                  Otomatis per Siswa + Pasfoto
                </div>
                <div className="text-[11px] text-gray-500 mt-0.5">
                  Nama, Kelas, NISN &amp; Pasfoto 3×4 tercetak otomatis di tiap lembar LJK siswa.
                </div>
              </button>

              <button
                type="button"
                onClick={() => setIdentityMode('blank')}
                className={`p-3 rounded-xl border text-left transition-all ${
                  identityMode === 'blank'
                    ? 'border-blue-600 bg-blue-50/60 ring-1 ring-blue-600'
                    : 'border-gray-200 hover:border-gray-300'
                }`}
              >
                <div className="text-xs font-bold text-gray-900 flex items-center gap-1.5">
                  <FileText className="w-4 h-4 text-gray-600" />
                  Master Kosong (1 Lembar Fotokopi)
                </div>
                <div className="text-[11px] text-gray-500 mt-0.5">
                  Nama &amp; Kelas dikosongkan agar mudah digandakan via mesin fotokopi.
                </div>
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 text-xs bg-slate-50 border border-slate-200 rounded-xl p-3">
              <label className="inline-flex items-center gap-2 font-semibold text-gray-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includePhoto}
                  onChange={(e) => setIncludePhoto(e.target.checked)}
                  className="rounded text-blue-600 focus:ring-blue-500"
                />
                <Camera className="w-4 h-4 text-blue-600" />
                <span>Sertakan Pasfoto 3×4 Siswa di LJK</span>
              </label>

              {identityMode === 'personalized' && (
                <div className="flex items-center gap-2">
                  <span className="text-gray-600">Cadangan kosong:</span>
                  <input
                    type="number"
                    min={0}
                    max={20}
                    value={extraBlankCopies}
                    onChange={(e) => setExtraBlankCopies(Math.max(0, Math.min(20, Number(e.target.value) || 0)))}
                    className="w-14 border border-gray-300 rounded px-2 py-1 font-mono bg-white text-center"
                  />
                  <span className="text-gray-500">lbr</span>
                </div>
              )}
            </div>

            {identityMode === 'personalized' && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => setTargetScope('by_class')}
                      className={`px-3 py-1.5 rounded-lg font-semibold border ${
                        targetScope === 'by_class'
                          ? 'bg-gray-900 text-white border-gray-900'
                          : 'bg-white text-gray-700 border-gray-300'
                      }`}
                    >
                      Pilih per Kelas
                    </button>
                    <button
                      type="button"
                      onClick={() => setTargetScope('selected_students')}
                      className={`px-3 py-1.5 rounded-lg font-semibold border ${
                        targetScope === 'selected_students'
                          ? 'bg-gray-900 text-white border-gray-900'
                          : 'bg-white text-gray-700 border-gray-300'
                      }`}
                    >
                      Pilih Siswa Tertentu
                    </button>
                  </div>
                  <span className="font-semibold text-blue-800 bg-blue-50 border border-blue-200 px-2.5 py-1 rounded-lg">
                    {selectedStudents.length} siswa terpilih ({studentsWithPhotoCount} punya foto)
                  </span>
                </div>

                {targetScope === 'by_class' ? (
                  <div className="flex flex-wrap gap-2">
                    {allClassOptions.map((cls) => {
                      const active = targetClasses.includes(cls);
                      const count = allStudents.filter((s) => s.className === cls).length;
                      const isMyClass = teacherClasses.includes(cls);
                      return (
                        <button
                          key={cls}
                          type="button"
                          onClick={() =>
                            setTargetClasses((prev) =>
                              prev.includes(cls) ? prev.filter((c) => c !== cls) : [...prev, cls]
                            )
                          }
                          className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                            active
                              ? 'bg-blue-600 text-white border-blue-600'
                              : isMyClass
                                ? 'bg-blue-50/60 text-blue-900 border-blue-200 hover:border-blue-400'
                                : 'bg-white text-gray-700 border-gray-300 hover:border-gray-400'
                          }`}
                        >
                          Kelas {cls} ({count})
                        </button>
                      );
                    })}
                    {allClassOptions.length === 0 && (
                      <p className="text-xs text-gray-500">Belum ada data kelas/siswa di database.</p>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2 border border-gray-200 rounded-xl p-3 bg-gray-50/50">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="relative flex-1 min-w-[200px]">
                        <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
                        <input
                          type="text"
                          value={studentSearch}
                          onChange={(e) => setStudentSearch(e.target.value)}
                          placeholder="Cari nama siswa, kelas, NISN..."
                          className="w-full pl-8 pr-3 py-1.5 border border-gray-300 rounded-lg text-xs bg-white"
                        />
                      </div>
                      <div className="flex gap-2 text-xs">
                        <button
                          type="button"
                          onClick={() =>
                            setSelectedStudentUids((prev) =>
                              Array.from(new Set([...prev, ...filteredStudentPicker.map((s) => s.uid)]))
                            )
                          }
                          className="text-blue-600 font-semibold hover:underline"
                        >
                          Pilih Hasil
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedStudentUids([])}
                          className="text-gray-500 hover:underline"
                        >
                          Reset
                        </button>
                      </div>
                    </div>
                    <div className="max-h-44 overflow-y-auto bg-white border border-gray-200 rounded-lg divide-y divide-gray-100">
                      {filteredStudentPicker.map((s) => {
                        const checked = selectedStudentUids.includes(s.uid);
                        return (
                          <label
                            key={s.uid}
                            className="flex items-center justify-between px-3 py-2 text-xs hover:bg-blue-50/40 cursor-pointer"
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
                                className="rounded text-blue-600"
                              />
                              <div className="w-6 h-7 rounded bg-gray-100 border border-gray-200 overflow-hidden flex items-center justify-center text-[10px] font-bold text-gray-500 shrink-0">
                                {s.photoUrl ? (
                                  <img src={s.photoUrl} alt={s.name} className="w-full h-full object-cover" />
                                ) : (
                                  s.name.charAt(0)
                                )}
                              </div>
                              <span className="font-semibold text-gray-900">{s.name}</span>
                            </div>
                            <span className="text-gray-500 font-mono text-[11px]">
                              {s.className ? `Kelas ${s.className}` : '-'}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Note for TU + Submit buttons */}
            <div className="pt-3 border-t border-gray-100 space-y-3">
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  Catatan untuk TU (Opsional saat dikirim ke Antrean Cetak TU)
                </label>
                <input
                  type="text"
                  value={notesForTu}
                  onChange={(e) => setNotesForTu(e.target.value)}
                  placeholder="Mis. Mohon cetak berwarna di pojok kode, dipakai Senin jam ke-1..."
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-xs focus:ring-2 focus:ring-blue-500 outline-none"
                />
              </div>

              <div className="flex flex-wrap gap-2.5">
                <button
                  type="button"
                  disabled={generatingPdf || totalQuestions === 0 || !hasCurriculumLoads || !effectiveSubject}
                  onClick={() => void handleDownloadNow(false)}
                  className="flex-1 min-w-[200px] px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold inline-flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  <Printer className="w-4 h-4" />
                  <span>
                    {generatingPdf
                      ? 'Menyusun PDF LJK...'
                      : identityMode === 'personalized'
                        ? `Unduh PDF LJK (${selectedStudents.length} Siswa)`
                        : 'Unduh PDF Master LJK'}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={sendingToTu || totalQuestions === 0 || !hasCurriculumLoads || !effectiveSubject}
                  onClick={() => void handleSendToTuQueue()}
                  className="flex-1 min-w-[200px] px-4 py-2.5 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-sm font-bold inline-flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  <Send className="w-4 h-4" />
                  <span>{sendingToTu ? 'Mengirim...' : 'Kirim ke Antrean Cetak TU'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN: LIVE MINIATURE LJK SHEET PREVIEW (5 cols) */}
        <div className="lg:col-span-5">
          <div className="bg-slate-100 rounded-2xl border border-slate-200 p-4 sticky top-4 space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-bold text-slate-700 inline-flex items-center gap-1.5">
                <Eye className="w-4 h-4 text-blue-600" />
                Pratinjau Tata Letak LJK ({paperSize.toUpperCase()})
              </span>
              <span className="text-slate-500">
                {identityMode === 'personalized' && previewStudent
                  ? `Siswa #1: ${previewStudent.name}`
                  : 'Mode Master Kosong'}
              </span>
            </div>

            {/* Paper Mockup */}
            <div className="bg-white rounded-lg shadow-md border border-slate-300 p-4 text-[10px] space-y-3">
              {/* Top Header + Right Colored Circle Badge */}
              <div className="flex items-center justify-between gap-2 pb-2 border-b-2 border-slate-900">
                <div className="w-9 h-9 rounded bg-slate-100 border border-slate-200 flex items-center justify-center overflow-hidden shrink-0">
                  {letterhead.logoUrl ? (
                    <img src={letterhead.logoUrl} alt="Logo" className="w-full h-full object-contain p-0.5" />
                  ) : (
                    <Sparkles className="w-4 h-4 text-slate-400" />
                  )}
                </div>
                <div className="text-center flex-1 min-w-0">
                  <div className="font-extrabold text-[11px] text-slate-900 truncate">
                    {(letterhead.schoolName || 'SEKOLAH').toUpperCase()}
                  </div>
                  <div className="font-bold text-[10px] text-slate-800 truncate">
                    {(examTitle || 'LEMBAR JAWABAN UJIAN').toUpperCase()}
                  </div>
                  <div className="text-[9px] text-slate-500 truncate">
                    {effectiveSubject || '-'} • {examDate || '-'}
                  </div>
                </div>
                {/* Compact Colored Circle Badge */}
                <div className="flex flex-col items-center shrink-0">
                  <div
                    className="w-8 h-8 rounded-full flex items-center justify-center font-extrabold text-[11px] border-2 shadow-sm"
                    style={{
                      backgroundColor: badgeColor.bgHex,
                      borderColor: badgeColor.borderHex,
                      color: badgeColor.textHex,
                    }}
                  >
                    {combinedCode}
                  </div>
                </div>
              </div>

              {/* Identity Box + Photo (Left side, clean exam-card layout) */}
              <div className="rounded border border-slate-300 bg-slate-50 p-2.5 flex items-center gap-2.5">
                {includePhoto && (
                  <div className="w-10 h-13 rounded bg-white border border-slate-400 flex items-center justify-center overflow-hidden shrink-0 text-[7px] text-slate-400 text-center">
                    {previewStudent?.photoUrl ? (
                      <img
                        src={previewStudent.photoUrl}
                        alt={previewStudent.name}
                        className="w-full h-full object-cover object-top"
                      />
                    ) : (
                      <span>PASFOTO<br />3×4</span>
                    )}
                  </div>
                )}

                <div className="flex-1 grid grid-cols-2 gap-x-2 gap-y-1 text-[9px]">
                  <div className="truncate">
                    <span className="text-slate-500">Nama:</span>{' '}
                    <strong className="text-slate-900">{previewStudent?.name || '__________________'}</strong>
                  </div>
                  <div className="truncate">
                    <span className="text-slate-500">Kelas:</span>{' '}
                    <strong className="text-slate-900">{previewStudent?.className || '__________'}</strong>
                  </div>
                  <div className="truncate">
                    <span className="text-slate-500">NISN:</span>{' '}
                    <span>{previewStudent ? previewStudent.nisn || previewStudent.nis || '-' : '______________'}</span>
                  </div>
                  <div className="truncate">
                    <span className="text-slate-500">Kode:</span>{' '}
                    <strong>{combinedCode} ({badgeColor.name})</strong>
                  </div>
                  <div className="truncate">
                    <span className="text-slate-500">Guru:</span>{' '}
                    <span>{profile?.name || '-'}</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <span className="text-slate-500">Nilai:</span>
                    <span className="inline-block w-8 h-3.5 bg-white border border-slate-700" />
                  </div>
                </div>
              </div>

              {/* Miniature Active Sections */}
              <div className="space-y-2">
                {pgCount > 0 && (
                  <div>
                    <div className="bg-slate-100 px-2 py-0.5 font-bold text-[9px] text-slate-800 border border-slate-200">
                      PILIHAN GANDA ({pgCount} Soal • {pgOptions})
                    </div>
                    <div className="grid grid-cols-3 gap-1.5 pt-1.5">
                      {Array.from({ length: Math.min(9, pgCount) }).map((_, i) => (
                        <div key={i} className="flex items-center gap-1 text-[8px]">
                          <span className="font-bold w-4">{String(i + 1).padStart(2, '0')}.</span>
                          {(pgOptions === 'A-D' ? ['A', 'B', 'C', 'D'] : ['A', 'B', 'C', 'D', 'E']).map((l) => (
                            <span
                              key={l}
                              className="w-3.5 h-3.5 rounded-full border border-slate-500 flex items-center justify-center text-[7px]"
                            >
                              {l}
                            </span>
                          ))}
                        </div>
                      ))}
                    </div>
                    {pgCount > 9 && (
                      <div className="text-[8px] text-slate-400 italic mt-1">
                        ... berlanjut rapi hingga nomor {pgCount}
                      </div>
                    )}
                  </div>
                )}

                {bsCount > 0 && (
                  <div className="bg-slate-50 px-2 py-1 rounded border border-slate-200 text-[9px]">
                    <strong>BENAR / SALAH ({bsCount} Soal):</strong> 01. ◯B ◯S • 02. ◯B ◯S ...
                  </div>
                )}

                {pgKompleksCount > 0 && (
                  <div className="bg-slate-50 px-2 py-1 rounded border border-slate-200 text-[9px]">
                    <strong>PG KOMPLEKS ({pgKompleksCount} Soal):</strong> 01. ☐A ☐B ☐C ☐D ...
                  </div>
                )}

                {menjodohkanCount > 0 && (
                  <div className="bg-slate-50 px-2 py-1 rounded border border-slate-200 text-[9px]">
                    <strong>MENJODOHKAN ({menjodohkanCount} Soal):</strong> Kotak pasangan jawaban 01–{String(menjodohkanCount).padStart(2, '0')}
                  </div>
                )}

                {isianCount > 0 && (
                  <div className="bg-slate-50 px-2 py-1 rounded border border-slate-200 text-[9px]">
                    <strong>ISIAN SINGKAT ({isianCount} Soal):</strong> Garis jawab singkat 01–{String(isianCount).padStart(2, '0')}
                  </div>
                )}

                {essayCount > 0 && (
                  <div>
                    <div className="bg-slate-100 px-2 py-0.5 font-bold text-[9px] text-slate-800 border border-slate-200">
                      URAIAN / ESAI ({essayCount} Soal •{' '}
                      {essayLayoutStyle === 'two_col_blank'
                        ? 'Polos 2 Kolom'
                        : essayLayoutStyle === 'full_blank'
                          ? 'Polos Penuh'
                          : `${essayLinesPerQuestion} baris/soal`}
                      )
                    </div>
                    {essayLayoutStyle === 'two_col_blank' ? (
                      <div className="mt-1 h-24 border border-slate-300 bg-white grid grid-cols-2">
                        <div className="border-r border-slate-700 p-1.5 text-[8px] text-slate-300">Kolom 1</div>
                        <div className="p-1.5 text-[8px] text-slate-300">Kolom 2</div>
                      </div>
                    ) : essayLayoutStyle === 'full_blank' ? (
                      <div className="mt-1 h-24 border border-slate-300 bg-white p-1.5 text-[8px] text-slate-300">
                        Ruang jawab bebas penuh...
                      </div>
                    ) : (
                      <div className="space-y-1.5 pt-1.5">
                        {Array.from({ length: Math.min(2, essayCount) }).map((_, q) => (
                          <div key={q} className="space-y-1">
                            <div className="flex items-center gap-1">
                              <span className="font-bold text-[8px]">{q + 1}.</span>
                              <div className="flex-1 border-b border-slate-300 h-2" />
                            </div>
                            <div className="border-b border-slate-200 h-2" />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {totalQuestions === 0 && (
                  <div className="p-4 text-center text-slate-400 italic border border-dashed border-slate-300 rounded">
                    Atur jumlah soal di sebelah kiri untuk melihat pratinjau.
                  </div>
                )}
              </div>
            </div>

            <div className="text-[11px] text-slate-600 bg-white rounded-lg border border-slate-200 p-2.5">
              <strong>Ringkasan:</strong> {summarizeLjkSections({
                pgCount,
                pgOptions,
                bsCount,
                pgKompleksCount,
                menjodohkanCount,
                isianCount,
                essayCount,
              })}
            </div>
          </div>
        </div>
      </div>

      {/* My Sent LJK Print Requests History */}
      <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
        <div className="p-4 border-b border-gray-100 flex items-center justify-between">
          <div>
            <h4 className="font-bold text-gray-900 text-sm">Riwayat Pengajuan Cetak LJK ke TU ({myRequests.length})</h4>
            <p className="text-xs text-gray-500">Pantau status pencetakan oleh Tata Usaha atau cetak ulang kapan saja.</p>
          </div>
          <button
            type="button"
            onClick={() => void loadStudioData()}
            className="px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-semibold text-gray-700 hover:bg-gray-50 inline-flex items-center gap-1"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Segarkan
          </button>
        </div>

        <div className="divide-y divide-gray-100">
          {myRequests.map((reqItem) => {
            const c = reqItem.config;
            const isPrinted = reqItem.status === 'PRINTED';
            return (
              <div
                key={reqItem.id}
                className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-gray-50/70"
              >
                <div className="flex items-start gap-3">
                  <div
                    className="w-10 h-10 rounded-full flex items-center justify-center font-extrabold text-xs border-2 shrink-0"
                    style={{
                      backgroundColor: c.badgeColor?.bgHex || '#DC2626',
                      borderColor: c.badgeColor?.borderHex || '#991B1B',
                      color: c.badgeColor?.textHex || '#FFFFFF',
                    }}
                  >
                    {c.combinedCode}
                  </div>
                  <div className="text-xs space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-gray-900 text-sm">{c.subject} — {c.examTitle}</span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border inline-flex items-center gap-1 ${
                          isPrinted
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                            : 'bg-amber-50 text-amber-800 border-amber-200'
                        }`}
                      >
                        {isPrinted ? <CheckCircle2 className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
                        {isPrinted ? `Sudah Dicetak TU (${reqItem.printedByName || 'TU'})` : 'Menunggu Cetak TU'}
                      </span>
                    </div>
                    <div className="text-gray-600">
                      {summarizeLjkSections(c)} • Kertas {c.paperSize.toUpperCase()} •{' '}
                      {c.identityMode === 'personalized'
                        ? `${reqItem.studentCountSnapshot} siswa${c.includePhoto ? ' (+ Pasfoto)' : ''} (${
                            reqItem.targetScope === 'by_class'
                              ? `Kelas ${(reqItem.targetClasses || []).join(', ')}`
                              : 'Siswa Terpilih'
                          })`
                        : 'Master Kosong'}
                    </div>
                    {reqItem.notesForTu && (
                      <div className="text-gray-500 italic">Catatan TU: &ldquo;{reqItem.notesForTu}&rdquo;</div>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={generatingPdf}
                    onClick={() => void handleReprintSavedRequest(reqItem)}
                    className="px-3 py-1.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-800 text-xs font-semibold inline-flex items-center gap-1"
                  >
                    <Printer className="w-3.5 h-3.5" /> Cetak PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteRequest(reqItem)}
                    className="p-1.5 rounded-lg border border-red-200 text-red-600 hover:bg-red-50"
                    title="Hapus Pengajuan"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            );
          })}
          {myRequests.length === 0 && (
            <div className="p-8 text-center text-xs text-gray-400">
              Belum ada LJK yang dikirim ke antrean cetak TU.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
