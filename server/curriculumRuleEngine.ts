import { RowDataPacket } from 'mysql2';
import { getDbPool } from './db';
import {
  CurriculumFramework,
  CurriculumPhase,
  SchoolLevel,
  PHASE_DESCRIPTIONS,
  EIGHT_GRADUATE_PROFILE_DIMENSIONS,
  DEEP_LEARNING_PRINCIPLES,
  DEEP_LEARNING_EXPERIENCE_STAGES,
  FORBIDDEN_LABELING_WORDS,
  findNationalCpReference,
  ensureActiveRegulationLoaded,
} from './curriculumKnowledgeBase';

/**
 * Deterministic Curriculum Rule Engine (Layer 1) + Tier-2 School KB Loader
 *
 * Responsibilities handled deterministically in code (NEVER left to LLM guesswork):
 * 1. Class & School Level -> Official Kurikulum Merdeka Phase (A–F) + JP duration + P5 guidance.
 * 2. Precision Academic Calendar Effective JP Calculator (schedule days × semester dates − holidays/exam blocks).
 * 3. Tier-2 School KOSP & ATP Knowledge Base resolution per tenantId.
 * 4. Real 3-source Student Evidence Aggregation from MySQL (academic_grades + attendance_logs + student_cases).
 * 5. Post-AI deterministic validation (JP exactness + anti-labeling tone guard).
 */

export interface SchoolSubjectAtpOverride {
  subject: string;
  phase?: CurriculumPhase | '';
  customCp?: string;
  atpNotes?: string;
  kktp?: number;
}

export interface SchoolCurriculumKB {
  tenantId: string;
  curriculumFramework: CurriculumFramework;
  schoolLevel: SchoolLevel;
  visionMissionValues: string;
  defaultKktp: number;
  p5Themes: string;
  localContentNotes: string;
  subjectAtpOverrides: SchoolSubjectAtpOverride[];
  updatedAt?: number;
  updatedBy?: string;
}

export function inferSchoolLevelFromName(schoolName: string): SchoolLevel {
  const n = String(schoolName || '').toUpperCase();
  if (/\bSMK\b/.test(n)) return 'SMK';
  if (/\bMA\b|\bMAS\b|MADRASAH ALIYAH/.test(n)) return 'MA';
  if (/\bSMA\b|\bSMAS\b|\bSMAN\b/.test(n)) return 'SMA';
  if (/\bMTS\b|MADRASAH TSANAWIYAH/.test(n)) return 'MTs';
  if (/\bSMP\b|\bSMPN\b|\bSMPS\b/.test(n)) return 'SMP';
  if (/\bMI\b|MADRASAH IBTIDAIYAH/.test(n)) return 'MI';
  if (/\bSD\b|\bSDN\b|\bSDS\b/.test(n)) return 'SD';
  return 'SMA';
}

/**
 * Deterministically resolves Indonesian Phase (A–F) from className + schoolLevel.
 */
export function resolvePhaseAndLevel(
  className: string,
  schoolLevel: SchoolLevel = 'SMA'
): {
  phase: CurriculumPhase;
  gradeNumber: number | null;
  gradesLabel: string;
  jpMinutes: number;
  p5RatioHint: string;
} {
  const c = String(className || '').trim().toUpperCase();

  let gradeNumber: number | null = null;
  if (/^XII\b|^12\b/.test(c)) gradeNumber = 12;
  else if (/^XI\b|^11\b/.test(c)) gradeNumber = 11;
  else if (/^X\b|^10\b/.test(c)) gradeNumber = 10;
  else if (/^IX\b|^9\b/.test(c)) gradeNumber = 9;
  else if (/^VIII\b|^8\b/.test(c)) gradeNumber = 8;
  else if (/^VII\b|^7\b/.test(c)) gradeNumber = 7;
  else if (/^VI\b|^6\b/.test(c)) gradeNumber = 6;
  else if (/^V\b|^5\b/.test(c)) gradeNumber = 5;
  else if (/^IV\b|^4\b/.test(c)) gradeNumber = 4;
  else if (/^III\b|^3\b/.test(c)) gradeNumber = 3;
  else if (/^II\b|^2\b/.test(c)) gradeNumber = 2;
  else if (/^I\b|^1\b/.test(c)) gradeNumber = 1;

  let phase: CurriculumPhase = 'E';
  if (gradeNumber !== null) {
    if (gradeNumber <= 2) phase = 'A';
    else if (gradeNumber <= 4) phase = 'B';
    else if (gradeNumber <= 6) phase = 'C';
    else if (gradeNumber <= 9) phase = 'D';
    else if (gradeNumber === 10) phase = 'E';
    else phase = 'F';
  } else {
    if (schoolLevel === 'SD' || schoolLevel === 'MI') phase = 'B';
    else if (schoolLevel === 'SMP' || schoolLevel === 'MTs') phase = 'D';
    else phase = 'E';
  }

  const meta = PHASE_DESCRIPTIONS[phase];
  return {
    phase,
    gradeNumber,
    gradesLabel: meta.grades,
    jpMinutes: meta.jpMinutes,
    p5RatioHint: meta.p5RatioHint,
  };
}

/**
 * Loads Tier-2 School Curriculum Knowledge Base (KOSP + Custom ATP) for a tenant.
 */
export async function getSchoolCurriculumKB(tenantId: string): Promise<SchoolCurriculumKB> {
  const pool = getDbPool();
  const [kbRows] = await pool.query<RowDataPacket[]>(
    `SELECT data FROM app_documents WHERE collection_path = 'curriculum_kb' AND doc_id = ? LIMIT 1`,
    [tenantId]
  );

  // Also read tenant & school_profiles registration data for accurate schoolLevel default
  const [tenantRows] = await pool.query<RowDataPacket[]>(
    `SELECT data FROM app_documents WHERE collection_path = 'tenants' AND doc_id = ? LIMIT 1`,
    [tenantId]
  );
  const [profileRows] = await pool.query<RowDataPacket[]>(
    `SELECT data FROM app_documents WHERE collection_path = 'school_profiles' AND doc_id = ? LIMIT 1`,
    [tenantId]
  );
  let tenantObj: any = {};
  let profileObj: any = {};
  try {
    if (tenantRows.length > 0) tenantObj = JSON.parse(tenantRows[0].data) || {};
  } catch {
    // ignore
  }
  try {
    if (profileRows.length > 0) profileObj = JSON.parse(profileRows[0].data) || {};
  } catch {
    // ignore
  }
  const explicitRegLevel = String(
    profileObj.schoolLevel || profileObj.level || tenantObj.schoolLevel || tenantObj.level || ''
  ).trim();
  const validLevels: SchoolLevel[] = ['SD', 'MI', 'SMP', 'MTs', 'SMA', 'MA', 'SMK'];
  const matchedExplicit = validLevels.find((lv) => lv.toUpperCase() === explicitRegLevel.toUpperCase());
  const registeredSchoolName = String(profileObj.schoolName || profileObj.name || tenantObj.name || '');
  const inferredLevel: SchoolLevel = matchedExplicit || inferSchoolLevelFromName(registeredSchoolName);

  const defaults: SchoolCurriculumKB = {
    tenantId,
    curriculumFramework: 'KURIKULUM_MERDEKA',
    schoolLevel: inferredLevel,
    visionMissionValues: '',
    defaultKktp: 75,
    p5Themes: 'Gaya Hidup Berkelanjutan, Kearifan Lokal, Bangunlah Jiwa dan Raganya',
    localContentNotes: '',
    subjectAtpOverrides: [],
  };

  if (kbRows.length === 0) return defaults;

  try {
    const saved = JSON.parse(kbRows[0].data);
    return {
      ...defaults,
      ...saved,
      tenantId,
      subjectAtpOverrides: Array.isArray(saved.subjectAtpOverrides) ? saved.subjectAtpOverrides : [],
    };
  } catch {
    return defaults;
  }
}

export function findSchoolAtpOverride(
  kb: SchoolCurriculumKB,
  subject: string,
  phase: CurriculumPhase
): SchoolSubjectAtpOverride | null {
  const norm = String(subject || '').toLowerCase().trim();
  if (!norm) return null;
  return (
    kb.subjectAtpOverrides.find(
      (item) =>
        item.subject.toLowerCase().trim() === norm &&
        (!item.phase || item.phase === phase)
    ) ||
    kb.subjectAtpOverrides.find((item) => item.subject.toLowerCase().trim() === norm) ||
    null
  );
}

/**
 * Builds the combined Curriculum Grounding Context (Tier-1 National CP + Tier-2 School KOSP/ATP)
 * injected into Gemini prompts so every AI output is strictly grounded in official standards.
 */
export async function buildCurriculumGroundingBlock(params: {
  tenantId: string;
  subject: string;
  className: string;
}): Promise<{
  phaseInfo: ReturnType<typeof resolvePhaseAndLevel>;
  schoolKb: SchoolCurriculumKB;
  nationalCp: ReturnType<typeof findNationalCpReference>;
  schoolAtp: SchoolSubjectAtpOverride | null;
  groundingPromptText: string;
  groundingMeta: {
    framework: CurriculumFramework;
    schoolLevel: SchoolLevel;
    phase: CurriculumPhase;
    nationalCpMatched: boolean;
    schoolKbApplied: boolean;
    kktp: number;
  };
}> {
  const activeReg = await ensureActiveRegulationLoaded();
  const schoolKb = await getSchoolCurriculumKB(params.tenantId);
  const phaseInfo = resolvePhaseAndLevel(params.className, schoolKb.schoolLevel);
  const nationalCp = findNationalCpReference(params.subject, phaseInfo.phase);
  const schoolAtp = findSchoolAtpOverride(schoolKb, params.subject, phaseInfo.phase);

  const frameworkLabel =
    schoolKb.curriculumFramework === 'K13'
      ? `Kurikulum 2013 (KI-KD) + Pendekatan Pembelajaran Mendalam (${activeReg.regulationCode})`
      : schoolKb.curriculumFramework === 'MADRASAH_KMA'
        ? `Kurikulum Merdeka Madrasah (KMA / ${activeReg.regulationCode})`
        : `${activeReg.regulationTitle} (${activeReg.regulationCode})`;

  const kktp = schoolAtp?.kktp || schoolKb.defaultKktp || 75;
  const schoolKbApplied = Boolean(
    schoolKb.visionMissionValues ||
      schoolKb.localContentNotes ||
      schoolAtp?.customCp ||
      schoolAtp?.atpNotes
  );

  const dimensionsList =
    activeReg.graduateProfileDimensions.length > 0
      ? activeReg.graduateProfileDimensions
      : EIGHT_GRADUATE_PROFILE_DIMENSIONS;
  const dlPrinciplesList =
    activeReg.deepLearningPrinciples.length > 0
      ? activeReg.deepLearningPrinciples
      : DEEP_LEARNING_PRINCIPLES;

  const lines: string[] = [
    `=== BASIS PENGETAHUAN & ATURAN KURIKULUM WAJIB (${activeReg.regulationCode} • ${activeReg.effectiveYear}) ===`,
    `- Kerangka Kurikulum Sekolah: ${frameworkLabel}`,
    `- Jenjang & Fase: ${schoolKb.schoolLevel} | Kelas ${params.className || '-'} | Fase ${phaseInfo.phase} (${phaseInfo.gradesLabel})`,
    `- Durasi Standar 1 JP: ${phaseInfo.jpMinutes} menit | Ketentuan Kokurikuler: ${phaseInfo.p5RatioHint}`,
    `- KKTP / KKM Acuan: ${kktp}`,
    `- Dimensi Profil Lulusan (${activeReg.regulationCode}): ${dimensionsList.join(', ')}`,
    `- Prinsip Pembelajaran Mendalam (Deep Learning): ${dlPrinciplesList.join(', ')}`,
    `- Tahapan Pengalaman Belajar: ${DEEP_LEARNING_EXPERIENCE_STAGES.join(' -> ')}`,
  ];

  if (nationalCp.matched) {
    lines.push(`- Referensi CP Nasional (${nationalCp.subjectName} Fase ${phaseInfo.phase}):`);
    lines.push(`  • Elemen Resmi (${nationalCp.elements.length} elemen wajib): ${nationalCp.elements.join(', ')}`);
    if (nationalCp.elementDetails && nationalCp.elementDetails.length > 0) {
      lines.push(`  • Teks Verbatim CP Resmi per Elemen (SUMBER KEBENARAN UTAMA — WAJIB DIACU):`);
      for (const detail of nationalCp.elementDetails) {
        lines.push(`    - [${detail.element}]: ${detail.text}`);
      }
    } else {
      lines.push(`  • Ruang Lingkup Materi Resmi: ${nationalCp.coreScope.join('; ')}`);
      lines.push(`  • Ringkasan CP: ${nationalCp.cpSummary}`);
    }
  } else {
    lines.push(`- Referensi Fase ${phaseInfo.phase}: ${nationalCp.cpSummary}`);
  }

  if (schoolKb.visionMissionValues) {
    lines.push(`- Nilai Khas / Visi Sekolah (KOSP): ${schoolKb.visionMissionValues}`);
  }
  if (schoolKb.localContentNotes) {
    lines.push(`- Muatan Lokal / Kekhasan Sekolah: ${schoolKb.localContentNotes}`);
  }
  if (schoolKb.p5Themes) {
    lines.push(`- Tema P5 / Kokurikuler Sekolah: ${schoolKb.p5Themes}`);
  }
  if (schoolAtp?.customCp) {
    lines.push(`- CP Khusus Sekolah untuk ${params.subject}: ${schoolAtp.customCp}`);
  }
  if (schoolAtp?.atpNotes) {
    lines.push(`- Alur Tujuan Pembelajaran (ATP) MGMP Sekolah: ${schoolAtp.atpNotes}`);
  }
  lines.push('=== AKHIR BASIS PENGETAHUAN ===');

  return {
    phaseInfo,
    schoolKb,
    nationalCp,
    schoolAtp,
    groundingPromptText: lines.join('\n'),
    groundingMeta: {
      framework: schoolKb.curriculumFramework,
      schoolLevel: schoolKb.schoolLevel,
      phase: phaseInfo.phase,
      nationalCpMatched: nationalCp.matched,
      schoolKbApplied,
      kktp,
    },
  };
}

export interface PrecisionMeetingSlot {
  meetingNumber: number; // 1..N sequential within the semester
  date: string;          // YYYY-MM-DD
  month: number;         // 1..12
  year: number;
  weekOfMonth: number;   // 1..5
  dayIndex: number;      // 0=Senin..5=Sabtu
  dayName: string;
  jp: number;            // exact JP weight of this meeting from schedule
}

export interface PrecisionBlockedSlot {
  date: string;
  month: number;
  year: number;
  weekOfMonth: number;
  description: string;
  jp: number;
}

export interface SemesterPrecisionResult {
  jpPerWeek: number;
  teachingDays: number[];
  schedulePatternLabel: string;
  effectiveWeeks: number;
  effectiveMeetings: number;
  holidayMeetingsCut: number;
  holidayDatesCut: { date: string; description: string }[];
  holidayDeductedJP: number;
  availableJP: number;
  meetingSlots: PrecisionMeetingSlot[];
  blockedSlots: PrecisionBlockedSlot[];
  semesterRange: { start: string; end: string; semesterName: string };
  source: 'calendar_precision' | 'teaching_load_fallback';
}

export interface AnnualPrecisionResult {
  academicYearName: string;
  activeSemesterKey: 'ganjil' | 'genap';
  jpPerWeek: number;
  teachingDays: number[];
  schedulePatternLabel: string;
  source: 'calendar_precision' | 'teaching_load_fallback';
  ganjil: SemesterPrecisionResult;
  genap: SemesterPrecisionResult;
  totalMeetings: number;
  totalJP: number;
}

const ID_DAY_NAMES = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

function formatSchedulePatternLabel(jpByDay: Map<number, number>): string {
  const entries = Array.from(jpByDay.entries()).sort((a, b) => a[0] - b[0]);
  if (entries.length === 0) return '-';
  const parts = entries.map(([dIdx, jp]) => `${ID_DAY_NAMES[dIdx] || `Hari-${dIdx + 1}`} ${jp} JP`);
  return `${entries.length}×/minggu (${parts.join(', ')})`;
}

function walkSemesterScheduleRange(params: {
  startDate: Date;
  endDate: Date;
  semesterName: string;
  jpByDay: Map<number, number>;
  nonEffectiveDateMap: Map<string, string>;
  source: 'calendar_precision' | 'teaching_load_fallback';
}): SemesterPrecisionResult {
  const { startDate, endDate, semesterName, jpByDay, nonEffectiveDateMap, source } = params;
  const jpPerWeek = Array.from(jpByDay.values()).reduce((a, b) => a + b, 0);
  const teachingDays = Array.from(jpByDay.keys()).sort();
  const schedulePatternLabel = formatSchedulePatternLabel(jpByDay);

  const dayMap = [6, 0, 1, 2, 3, 4, 5]; // JS getDay() -> 0=Mon..5=Sat, 6=Sun
  let effectiveMeetings = 0;
  let holidayMeetingsCut = 0;
  let effectiveJP = 0;
  let holidayDeductedJP = 0;
  const holidayDatesCut: { date: string; description: string }[] = [];
  const meetingSlots: PrecisionMeetingSlot[] = [];
  const blockedSlots: PrecisionBlockedSlot[] = [];

  const cursor = new Date(startDate.getTime());
  let guard = 0;
  while (cursor <= endDate && guard < 220) {
    const dIdx = dayMap[cursor.getDay()];
    if (jpByDay.has(dIdx)) {
      const jpForDay = jpByDay.get(dIdx)!;
      const yr = cursor.getFullYear();
      const mo = cursor.getMonth() + 1;
      const dom = cursor.getDate();
      const weekOfMonth = Math.min(5, Math.ceil(dom / 7));
      const iso = `${yr}-${String(mo).padStart(2, '0')}-${String(dom).padStart(2, '0')}`;
      if (nonEffectiveDateMap.has(iso)) {
        const desc = nonEffectiveDateMap.get(iso)!;
        holidayMeetingsCut++;
        holidayDeductedJP += jpForDay;
        holidayDatesCut.push({ date: iso, description: desc });
        blockedSlots.push({ date: iso, month: mo, year: yr, weekOfMonth, description: desc, jp: jpForDay });
      } else {
        effectiveMeetings++;
        effectiveJP += jpForDay;
        meetingSlots.push({
          meetingNumber: effectiveMeetings,
          date: iso,
          month: mo,
          year: yr,
          weekOfMonth,
          dayIndex: dIdx,
          dayName: ID_DAY_NAMES[dIdx] || 'Hari',
          jp: jpForDay,
        });
      }
    }
    cursor.setDate(cursor.getDate() + 1);
    guard++;
  }

  const effectiveWeeks = jpPerWeek > 0 ? Math.max(1, Math.round(effectiveJP / jpPerWeek)) : 18;
  const fmt = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  return {
    jpPerWeek,
    teachingDays,
    schedulePatternLabel,
    effectiveWeeks,
    effectiveMeetings,
    holidayMeetingsCut,
    holidayDatesCut: holidayDatesCut.slice(0, 15),
    holidayDeductedJP,
    availableJP: Math.max(jpPerWeek, effectiveJP),
    meetingSlots,
    blockedSlots,
    semesterRange: { start: fmt(startDate), end: fmt(endDate), semesterName },
    source,
  };
}

/**
 * Deterministic Precision Calendar Effective JP & Meeting Slots Calculator (Full Academic Year: Ganjil + Genap).
 * Intersects academic calendar holidays/exams (grade-scoped) × teacher's real schedule slots.
 */
export async function computeAnnualPrecisionEffectiveJP(params: {
  tenantId: string;
  teacherId: string;
  subject: string;
  className: string;
}): Promise<AnnualPrecisionResult> {
  const pool = getDbPool();

  // 1. Determine active academic year & both Ganjil + Genap date ranges (tenant-scoped)
  const cleanTid = String(params.tenantId || '').trim();
  const [[semRows], [yearRows]] = await Promise.all([
    pool.query<RowDataPacket[]>(
      `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'academic_semesters' AND (tenant_id = ? OR tenant_id IS NULL)`,
      [cleanTid]
    ),
    pool.query<RowDataPacket[]>(
      `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'academic_years' AND (tenant_id = ? OR tenant_id IS NULL)`,
      [cleanTid]
    ),
  ]);

  const years = yearRows
    .map((r) => {
      try {
        const d = JSON.parse(r.data);
        const dt = String(d?.tenantId || r.tenant_id || '').trim();
        if (cleanTid && dt && dt !== cleanTid) return null;
        return d;
      } catch { return null; }
    })
    .filter(Boolean);
  const activeYear = years.find((y: any) => y.isActive || y.status === 'active') || years[0];

  const semesters = semRows
    .map((r) => {
      try {
        const d = JSON.parse(r.data);
        const dt = String(d?.tenantId || r.tenant_id || '').trim();
        if (cleanTid && dt && dt !== cleanTid) return null;
        return d;
      } catch { return null; }
    })
    .filter(Boolean);
  const activeSem = semesters.find((s: any) => s.isActive || s.status === 'active') || semesters[0];

  const now = new Date();
  const activeSemName = String(activeSem?.name || (now.getMonth() >= 6 ? 'Ganjil' : 'Genap'));
  const activeSemesterKey: 'ganjil' | 'genap' = activeSemName.toLowerCase().includes('genap') ? 'genap' : 'ganjil';

  // Infer academic start year (e.g. "2026/2027" -> 2026)
  const yearNameStr = String(activeYear?.name || '');
  const yearMatch = yearNameStr.match(/(20\d{2})/);
  const baseStartYear = yearMatch
    ? Number(yearMatch[1])
    : now.getMonth() >= 6
      ? now.getFullYear()
      : now.getFullYear() - 1;
  const academicYearName = yearNameStr || `${baseStartYear}/${baseStartYear + 1}`;

  const yearSems = activeYear?.id
    ? semesters.filter((s: any) => s.academicYearId === activeYear.id)
    : semesters;
  const ganjilSemDoc = yearSems.find((s: any) => String(s.name || '').toLowerCase().includes('ganjil'));
  const genapSemDoc = yearSems.find((s: any) => String(s.name || '').toLowerCase().includes('genap'));

  const ganjilStart = ganjilSemDoc?.startDate ? new Date(ganjilSemDoc.startDate) : new Date(baseStartYear, 6, 15);
  const ganjilEnd = ganjilSemDoc?.endDate ? new Date(ganjilSemDoc.endDate) : new Date(baseStartYear, 11, 15);
  const genapStart = genapSemDoc?.startDate ? new Date(genapSemDoc.startDate) : new Date(baseStartYear + 1, 0, 5);
  const genapEnd = genapSemDoc?.endDate ? new Date(genapSemDoc.endDate) : new Date(baseStartYear + 1, 5, 15);

  // 2. Load academic_calendar holidays & exam blocks (tenant-scoped first, fallback to legacy global)
  const [calRows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, data FROM app_documents WHERE collection_path = 'curriculum_data' AND doc_id IN (?, 'academic_calendar')`,
    [`academic_calendar_${params.tenantId}`]
  );
  const tenantCalRow = calRows.find((r) => r.doc_id === `academic_calendar_${params.tenantId}`);
  const legacyCalRow = calRows.find((r) => r.doc_id === 'academic_calendar');
  const chosenCalRow = tenantCalRow || legacyCalRow;
  const calendarEvents: any[] =
    chosenCalRow && Array.isArray(JSON.parse(chosenCalRow.data)?.academic_calendar)
      ? JSON.parse(chosenCalRow.data).academic_calendar
      : [];

  const nonEffectiveDateMap = new Map<string, string>();
  const addRange = (startStr: string, endStr: string, desc: string) => {
    const s = new Date(startStr);
    const e = new Date(endStr);
    if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return;
    const cursor = new Date(s.getTime());
    let guard = 0;
    while (cursor <= e && guard < 120) {
      const iso = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`;
      nonEffectiveDateMap.set(iso, desc);
      cursor.setDate(cursor.getDate() + 1);
      guard++;
    }
  };

  const extractGradePrefix = (cls: string): string => {
    const clean = String(cls || '').toUpperCase().replace(/^KELAS\s+/i, '').trim();
    if (/^(XII|12)\b|^12[-_\s]|^XII[-_\s]/.test(clean)) return 'XII';
    if (/^(XI|11)\b|^11[-_\s]|^XI[-_\s]/.test(clean)) return 'XI';
    if (/^(X|10)\b|^10[-_\s]|^X[-_\s]/.test(clean)) return 'X';
    if (/^(IX|9)\b|^9[-_\s]|^IX[-_\s]/.test(clean)) return 'IX';
    if (/^(VIII|8)\b|^8[-_\s]|^VIII[-_\s]/.test(clean)) return 'VIII';
    if (/^(VII|7)\b|^7[-_\s]|^VII[-_\s]/.test(clean)) return 'VII';
    if (/^(VI|6)\b|^6[-_\s]|^VI[-_\s]/.test(clean)) return 'VI';
    return '';
  };

  const targetClassGrade = extractGradePrefix(params.className);
  const targetClassUpper = String(params.className || '').trim().toUpperCase();

  for (const ev of calendarEvents) {
    const desc = String(ev?.description || '');
    const evType = ev?.eventType;
    let isNonEffective = false;
    if (typeof ev?.suspendKbm === 'boolean') {
      isNonEffective = ev.suspendKbm;
    } else if (evType === 'HOLIDAY' || evType === 'EXAM') {
      isNonEffective = true;
    } else if (evType === 'INFO') {
      isNonEffective = false;
    } else {
      isNonEffective =
        Boolean(ev?.isHoliday) ||
        /libur|cuti|rapor|pas|sas|pts|sts|kts|asat|ujian|asesmen akhir|mpla|mpls/i.test(desc);
    }
    if (!isNonEffective) continue;

    // Respect per-grade scope (e.g., Grade XII Final Exam only deducts JP for Grade XII classes!)
    const grades: string[] = Array.isArray(ev?.affectedGrades)
      ? ev.affectedGrades.map((g: any) => String(g || '').trim().toUpperCase()).filter(Boolean)
      : [];
    if (grades.length > 0 && !grades.includes('ALL') && targetClassUpper) {
      const affectsThisClass = grades.some((g) => g === targetClassGrade || g === targetClassUpper);
      if (!affectsThisClass) continue;
    }

    const rawDate = String(ev?.date || '').trim();
    if (!rawDate) continue;
    if (rawDate.includes(' to ')) {
      const [s, e] = rawDate.split(' to ').map((x) => x.trim());
      addRange(s, e, desc || 'Hari Libur / Non-KBM');
    } else {
      nonEffectiveDateMap.set(rawDate, desc || 'Hari Libur / Non-KBM');
    }
  }

  // 3. Determine teacher's scheduled dayIndex & JP per day for (subject, className), scoped strictly to params.tenantId
  const [schedRows] = await pool.query<RowDataPacket[]>(
    `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'schedules' AND (tenant_id = ? OR tenant_id IS NULL)`,
    [cleanTid]
  );
  const jpByDay = new Map<number, number>();
  for (const r of schedRows) {
    try {
      const s = JSON.parse(r.data);
      const dt = String(s?.tenantId || r.tenant_id || '').trim();
      if (cleanTid && dt && dt !== cleanTid) continue;
      if (s.teacherId === params.teacherId && s.subject === params.subject && s.className === params.className) {
        const dIdx = Number(s.dayIndex);
        if (dIdx >= 0 && dIdx <= 5) {
          jpByDay.set(dIdx, (jpByDay.get(dIdx) || 0) + Number(s.duration || 1));
        }
      }
    } catch { /* ignore */ }
  }

  let source: 'calendar_precision' | 'teaching_load_fallback' = 'calendar_precision';
  if (jpByDay.size === 0) {
    source = 'teaching_load_fallback';
    const [currRows] = await pool.query<RowDataPacket[]>(
      `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'curriculum_data' AND (tenant_id = ? OR tenant_id IS NULL)`,
      [cleanTid]
    );
    let hoursPerWeek = 2;
    for (const r of currRows) {
      if (r.doc_id === 'academic_calendar') continue;
      try {
        const d = JSON.parse(r.data);
        const dt = String(d?.tenantId || r.tenant_id || '').trim();
        if (cleanTid && dt && dt !== cleanTid) continue;
        if (Array.isArray(d.teachingLoads)) {
          const match = d.teachingLoads.find(
            (l: any) => l.teacherId === params.teacherId && l.subject === params.subject && l.className === params.className
          );
          if (match && Number(match.hours) > 0) {
            hoursPerWeek = Number(match.hours);
            break;
          }
        }
      } catch { /* ignore */ }
    }
    if (hoursPerWeek <= 3) {
      jpByDay.set(0, hoursPerWeek);
    } else {
      const half = Math.ceil(hoursPerWeek / 2);
      jpByDay.set(0, half);
      jpByDay.set(3, hoursPerWeek - half);
    }
  }

  const ganjil = walkSemesterScheduleRange({
    startDate: ganjilStart,
    endDate: ganjilEnd,
    semesterName: 'Ganjil',
    jpByDay,
    nonEffectiveDateMap,
    source,
  });

  const genap = walkSemesterScheduleRange({
    startDate: genapStart,
    endDate: genapEnd,
    semesterName: 'Genap',
    jpByDay,
    nonEffectiveDateMap,
    source,
  });

  return {
    academicYearName,
    activeSemesterKey,
    jpPerWeek: ganjil.jpPerWeek,
    teachingDays: ganjil.teachingDays,
    schedulePatternLabel: ganjil.schedulePatternLabel,
    source,
    ganjil,
    genap,
    totalMeetings: ganjil.effectiveMeetings + genap.effectiveMeetings,
    totalJP: ganjil.availableJP + genap.availableJP,
  };
}

/**
 * Backward-compatible active-semester precision calculator (delegates to full annual engine).
 */
export async function computePrecisionEffectiveJP(params: {
  tenantId: string;
  teacherId: string;
  subject: string;
  className: string;
}): Promise<SemesterPrecisionResult> {
  const annual = await computeAnnualPrecisionEffectiveJP(params);
  return annual.activeSemesterKey === 'genap' ? annual.genap : annual.ganjil;
}

/**
 * Pulls ALL 3 real evidence sources for a student directly from MySQL:
 * 1) academic_grades + academic_assessments (subject averages, highest & lowest subject)
 * 2) attendance_logs (real H/T/S/I/A totals & attendance %)
 * 3) student_cases (real teacher & homeroom notes)
 */
export async function aggregateRealStudentEvidence(params: {
  tenantId: string;
  studentId?: string;
  studentName?: string;
  className?: string;
}): Promise<{
  attendance: { totalSessions: number; hadir: number; terlambat: number; sakit: number; izin: number; alfa: number; attendancePercent: number | null };
  grades: { overallAvg: number | null; subjectCount: number; subjects: { subject: string; avg: number; count: number }[]; highestSubject?: string; lowestSubject?: string };
  recentNotes: { category: string; notes: string; teacherName?: string }[];
}> {
  const empty = {
    attendance: { totalSessions: 0, hadir: 0, terlambat: 0, sakit: 0, izin: 0, alfa: 0, attendancePercent: null },
    grades: { overallAvg: null, subjectCount: 0, subjects: [] as { subject: string; avg: number; count: number }[] },
    recentNotes: [] as { category: string; notes: string; teacherName?: string }[],
  };

  if (!params.studentId) return empty;

  const pool = getDbPool();
  const [tenantRows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id FROM app_documents WHERE collection_path = 'tenants' ORDER BY created_at ASC`
  );
  const isPrimary = tenantRows.length === 1 || tenantRows[0]?.doc_id === params.tenantId;
  const belongs = (row: RowDataPacket, parsed: any) => {
    const dt = parsed?.tenantId || row.tenant_id || null;
    return dt ? dt === params.tenantId : isPrimary;
  };

  // 1) Attendance aggregation
  const [attRows] = await pool.query<RowDataPacket[]>(
    `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'attendance_logs'`
  );
  let hadir = 0, terlambat = 0, sakit = 0, izin = 0, alfa = 0;
  for (const r of attRows) {
    try {
      const log = JSON.parse(r.data);
      if (!belongs(r, log) || !Array.isArray(log.students)) continue;
      const st = log.students.find((s: any) => (s.uid || s.id || s.studentId) === params.studentId);
      if (!st) continue;
      const code = String(st.status || st.attendance || '').trim().toLowerCase();
      if (code === 'h' || code === 'hadir') hadir++;
      else if (code === 't' || code === 'terlambat') terlambat++;
      else if (code === 's' || code === 'sakit') sakit++;
      else if (code === 'i' || code === 'izin') izin++;
      else if (code === 'a' || code === 'alfa' || code === 'alpa') alfa++;
    } catch { /* ignore */ }
  }
  const totalSessions = hadir + terlambat + sakit + izin + alfa;
  const attendancePercent = totalSessions > 0 ? Math.round(((hadir + terlambat) / totalSessions) * 100) : null;

  // 2) Grades aggregation
  const [assRows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'academic_assessments'`
  );
  const assMap = new Map<string, any>();
  for (const r of assRows) {
    try {
      const a = JSON.parse(r.data);
      if (belongs(r, a)) assMap.set(r.doc_id, a);
    } catch { /* ignore */ }
  }

  const [gradeRows] = await pool.query<RowDataPacket[]>(
    `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'academic_grades'`
  );
  const bySubject = new Map<string, number[]>();
  for (const r of gradeRows) {
    try {
      const g = JSON.parse(r.data);
      if (!belongs(r, g)) continue;
      if (g.studentId !== params.studentId || typeof g.score !== 'number') continue;
      const subj = g.subject || assMap.get(g.assessmentId)?.subject || 'Mata Pelajaran';
      const arr = bySubject.get(subj) || [];
      arr.push(Number(g.score));
      bySubject.set(subj, arr);
    } catch { /* ignore */ }
  }

  const subjects = Array.from(bySubject.entries())
    .map(([subject, scores]) => ({
      subject,
      count: scores.length,
      avg: Math.round(scores.reduce((s, v) => s + v, 0) / scores.length),
    }))
    .sort((a, b) => b.avg - a.avg);

  const overallAvg =
    subjects.length > 0 ? Math.round(subjects.reduce((s, x) => s + x.avg, 0) / subjects.length) : null;

  // 3) Teacher & Homeroom special notes (student_cases)
  const [caseRows] = await pool.query<RowDataPacket[]>(
    `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'student_cases'`
  );
  const recentNotes: { category: string; notes: string; teacherName?: string; createdAt?: number }[] = [];
  for (const r of caseRows) {
    try {
      const c = JSON.parse(r.data);
      if (!belongs(r, c)) continue;
      if (c.studentId !== params.studentId) continue;
      recentNotes.push({
        category: String(c.category || 'Catatan Guru'),
        notes: String(c.notes || '').slice(0, 220),
        teacherName: c.teacherName,
        createdAt: Number(c.createdAt || 0),
      });
    } catch { /* ignore */ }
  }
  recentNotes.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  return {
    attendance: { totalSessions, hadir, terlambat, sakit, izin, alfa, attendancePercent },
    grades: {
      overallAvg,
      subjectCount: subjects.length,
      subjects,
      highestSubject: subjects[0] ? `${subjects[0].subject} (${subjects[0].avg})` : undefined,
      lowestSubject:
        subjects.length > 1
          ? `${subjects[subjects.length - 1].subject} (${subjects[subjects.length - 1].avg})`
          : undefined,
    },
    recentNotes: recentNotes.slice(0, 6).map(({ category, notes, teacherName }) => ({ category, notes, teacherName })),
  };
}

/**
 * Post-AI Deterministic Tone Guard (removes/replaces any harsh labeling words per BSKAP Assessment Guide).
 */
export function sanitizePedagogicalTone(text: string): string {
  let clean = String(text || '').trim();
  for (const word of FORBIDDEN_LABELING_WORDS) {
    const rx = new RegExp(`\\b${word}\\b`, 'gi');
    clean = clean.replace(rx, 'perlu pendampingan lebih lanjut');
  }
  return clean;
}
