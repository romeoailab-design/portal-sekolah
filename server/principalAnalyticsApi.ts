import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { RowDataPacket } from 'mysql2';
import { getDbPool } from './db';
import { callTenantAI, resolveAuthenticatedTenant } from './aiGateway';
import {
  buildPrincipalExecutiveSnapshot,
  serializeExecutiveSnapshotForAi,
  type PrincipalExecutiveSnapshot,
} from '../src/domains/academic/principalExecutiveAnalytics';
import {
  VALID_PRINCIPAL_SKILLS,
  buildPrincipalSkillPrompt,
  normalizePrincipalAiResult,
  type PrincipalAiReportRecord,
  type PrincipalAiSkillId,
} from '../src/domains/academic/principalSkillEngine';
import {
  computeTeacherPerformanceRankings,
  type TeacherPerformanceRow,
} from '../src/domains/academic/teacherPerformanceEngine';
import { safeParseMetadata } from '../src/domains/academic/lmsAssignmentUtils';
import { dispatchNotificationsToUsers } from './pushService';
import { PRINCIPAL_EXECUTIVE_ROLE_SET } from '../src/foundation/security/executiveRbac';
import { resolveVerifiedCallerContext, sanitizeStrictTenantId } from './securityContext';

// Enterprise Separation of Duties:
// Pure School Admin (`super_admin`) is intentionally EXCLUDED from executive Principal analytics.
// Only explicit Kepala Sekolah (`admin` / `principal`) or Platform Engineering/Admin may access.
const EXECUTIVE_ROLES = PRINCIPAL_EXECUTIVE_ROLE_SET;

const ANALYTICS_COLLECTIONS = [
  'users',
  'classes',
  'schedules',
  'curriculum_data',
  'curriculum_kb',
  'academic_years',
  'academic_semesters',
  'school_profiles',
  'tenants',
  'attendance_logs',
  'teacher_documents',
  'teacher_absences',
  'piket_logs',
  'prota_promes',
  'academic_assessments',
  'academic_grades',
  'student_cases',
  'supervisions',
  'supervision_sessions',
  'supervision_follow_ups',
  'exam_schedules',
  'payments',
  'teacher_legal_docs',
  'admission_registrations',
  'lesson_reflections',
  'student_consultations',
] as const;

const REPORT_COLLECTION = 'principal_ai_reports';

async function canAccessPrincipalAnalytics(
  uid: string,
  email: string,
  tenantId: string
): Promise<boolean> {
  const cleanTenant = sanitizeStrictTenantId(tenantId);
  if (!cleanTenant) return false;
  const ctx = await resolveVerifiedCallerContext(
    { uid, email },
    {
      requestedTenantId: cleanTenant,
      requireTenant: true,
      allowPlatformCrossTenant: false,
    }
  );
  if (!ctx.ok) return false;
  // Zero-Trust Separation of Duties: ONLY explicit Kepala Sekolah (`admin` / `principal`) in this tenant
  return ctx.isPrincipal;
}

function extractCalendarEvents(curriculumDocs: any[], tenantId: string): any[] {
  const getEventsArr = (doc: any): any[] | null => {
    if (!doc) return null;
    if (Array.isArray(doc.academic_calendar)) return doc.academic_calendar;
    if (Array.isArray(doc.events)) return doc.events;
    return null;
  };
  const exactDoc = curriculumDocs.find(
    (d) =>
      d &&
      (d.id === `academic_calendar_${tenantId}` ||
        (String(d.id || '').startsWith('academic_calendar') && d.tenantId === tenantId))
  );
  const exactEvents = getEventsArr(exactDoc);
  if (exactEvents) return exactEvents;

  const fallbackDoc = curriculumDocs.find(
    (d) =>
      d &&
      String(d.id || '').startsWith('academic_calendar') &&
      (!d.tenantId || d.tenantId === tenantId || tenantId === 'default')
  );
  return getEventsArr(fallbackDoc) || [];
}

function extractClassesCount(classesDocs: any[], curriculumDocs: any[], tenantId: string): number {
  const matchTenant = (d: any) =>
    !tenantId || tenantId === 'default' || !d?.tenantId || d.tenantId === tenantId;
  const scopedClasses = classesDocs.filter(matchTenant);
  if (scopedClasses.length > 0) return scopedClasses.length;

  for (const d of curriculumDocs) {
    if (!d || String(d.id || '').startsWith('academic_calendar')) continue;
    if (!matchTenant(d)) continue;
    if (Array.isArray(d.classes) && d.classes.length > 0) {
      return d.classes.length;
    }
  }
  return 0;
}

function extractSchoolName(
  schoolProfiles: any[],
  tenants: any[],
  tenantId: string
): string {
  const profile =
    schoolProfiles.find((p) => p && (p.id === tenantId || p.tenantId === tenantId)) ||
    schoolProfiles.find((p) => p && (!p.tenantId || tenantId === 'default'));
  if (profile && (profile.schoolName || profile.name)) {
    return String(profile.schoolName || profile.name);
  }
  const tenant = tenants.find((t) => t && (t.id === tenantId || t.tenantId === tenantId));
  if (tenant && tenant.name) {
    return String(tenant.name);
  }
  return 'Sekolah';
}

function extractKktpDefault(curriculumKbDocs: any[], tenantId: string): number {
  const kb = curriculumKbDocs.find((d) => d && (d.id === tenantId || d.tenantId === tenantId));
  const val = Number(kb?.defaultKktp);
  return Number.isFinite(val) && val >= 50 && val <= 100 ? val : 75;
}

async function computeTenantExecutiveSnapshot(
  tenantId: string,
  monthYm?: string
): Promise<{
  snapshot: PrincipalExecutiveSnapshot;
  promptPacket: string;
  promptPacketChars: number;
  promptPacketTokensEstimate: number;
}> {
  const pool = getDbPool();
  const placeholders = ANALYTICS_COLLECTIONS.map(() => '?').join(', ');
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT collection_path, doc_id, tenant_id, data FROM app_documents WHERE collection_path IN (${placeholders}) AND (tenant_id = ? OR tenant_id IS NULL)`,
    [...ANALYTICS_COLLECTIONS, tenantId]
  );

  const byCollection: Record<string, any[]> = {};
  for (const col of ANALYTICS_COLLECTIONS) {
    byCollection[col] = [];
  }

  for (const row of rows) {
    const col = String(row.collection_path || '');
    if (!byCollection[col]) byCollection[col] = [];
    try {
      const parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
      if (parsed && typeof parsed === 'object') {
        const docTenant = sanitizeStrictTenantId(parsed.tenantId || row.tenant_id || '');
        if (docTenant && docTenant !== tenantId) continue;
        byCollection[col].push({
          id: row.doc_id,
          ...parsed,
        });
      }
    } catch {
      // skip malformed row
    }
  }

  let lmsBooks: any[] = [];
  try {
    const [bookRows] = await pool.query<RowDataPacket[]>(
      `SELECT id, tenant_id, teacher_id, status FROM lms_books WHERE tenant_id = ?`,
      [tenantId]
    );
    lmsBooks = bookRows.map((b) => ({
      id: b.id,
      tenantId: b.tenant_id,
      teacherId: b.teacher_id,
      status: b.status,
    }));
  } catch {
    // lms_books table may be empty or not yet initialized
  }

  const calendarEvents = extractCalendarEvents(byCollection.curriculum_data, tenantId);
  const classesCount = extractClassesCount(
    byCollection.classes,
    byCollection.curriculum_data,
    tenantId
  );
  const schoolName = extractSchoolName(
    byCollection.school_profiles,
    byCollection.tenants,
    tenantId
  );
  const kktpDefault = extractKktpDefault(byCollection.curriculum_kb, tenantId);

  const snapshot = buildPrincipalExecutiveSnapshot({
    tenantId,
    schoolName,
    monthYm,
    kktpDefault,
    users: byCollection.users,
    classesCount,
    schedules: byCollection.schedules,
    calendarEvents,
    attendanceLogs: byCollection.attendance_logs,
    teacherDocs: byCollection.teacher_documents,
    teacherAbsences: byCollection.teacher_absences,
    piketLogs: byCollection.piket_logs,
    protaPromes: byCollection.prota_promes,
    lmsBooks,
    academicAssessments: byCollection.academic_assessments,
    academicGrades: byCollection.academic_grades,
    studentCases: byCollection.student_cases,
    supervisions: [...byCollection.supervisions, ...byCollection.supervision_sessions],
    supervisionFollowUps: byCollection.supervision_follow_ups,
    examSchedules: byCollection.exam_schedules,
    payments: byCollection.payments,
    legalDocs: byCollection.teacher_legal_docs,
    admissionRegistrations: byCollection.admission_registrations,
    lessonReflections: byCollection.lesson_reflections,
    studentConsultations: byCollection.student_consultations,
  });

  const promptPacket = serializeExecutiveSnapshotForAi(snapshot);
  return {
    snapshot,
    promptPacket,
    promptPacketChars: promptPacket.length,
    promptPacketTokensEstimate: Math.ceil(promptPacket.length / 4),
  };
}

async function computeTenantTeacherPerformance(
  tenantId: string,
  monthYm?: string,
  scope: 'month' | 'semester' = 'month'
) {
  const pool = getDbPool();
  const placeholders = ANALYTICS_COLLECTIONS.map(() => '?').join(', ');
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT collection_path, doc_id, data FROM app_documents WHERE collection_path IN (${placeholders})`,
    [...ANALYTICS_COLLECTIONS]
  );

  const byCollection: Record<string, any[]> = {};
  for (const col of ANALYTICS_COLLECTIONS) byCollection[col] = [];
  for (const row of rows) {
    const col = String(row.collection_path || '');
    if (!byCollection[col]) byCollection[col] = [];
    try {
      const parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
      if (parsed && typeof parsed === 'object') {
        byCollection[col].push({ id: row.doc_id, ...parsed });
      }
    } catch {
      // skip malformed
    }
  }

  // Pull real LMS operational tables safely
  let lmsRooms: any[] = [];
  let lmsMaterials: any[] = [];
  let lmsAssignments: any[] = [];
  let lmsSubmissions: any[] = [];
  let lmsBooks: any[] = [];

  try {
    const [roomRows] = await pool.query<RowDataPacket[]>(
      `SELECT id, tenant_id, teacher_id, class_name, subject FROM lms_rooms WHERE tenant_id = ?`,
      [tenantId]
    );
    lmsRooms = roomRows;
  } catch { /* ignore */ }

  try {
    const [matRows] = await pool.query<RowDataPacket[]>(
      `SELECT id, tenant_id, room_id, teacher_id, created_at FROM lms_materials WHERE tenant_id = ?`,
      [tenantId]
    );
    lmsMaterials = matRows;
  } catch { /* ignore */ }

  try {
    const [assRows] = await pool.query<RowDataPacket[]>(
      `SELECT id, tenant_id, room_id, teacher_id, created_at FROM lms_assignments WHERE tenant_id = ?`,
      [tenantId]
    );
    lmsAssignments = assRows;
  } catch { /* ignore */ }

  try {
    const [subRows] = await pool.query<RowDataPacket[]>(
      `SELECT id, tenant_id, assignment_id, room_id, status, metadata_json, submitted_at FROM lms_submissions WHERE tenant_id = ?`,
      [tenantId]
    );
    lmsSubmissions = subRows.map((s) => ({
      ...s,
      metadata: safeParseMetadata(s.metadata_json),
    }));
  } catch { /* ignore */ }

  try {
    const [bookRows] = await pool.query<RowDataPacket[]>(
      `SELECT id, tenant_id, teacher_id, status, page_count FROM lms_books WHERE tenant_id = ?`,
      [tenantId]
    );
    const [pageRows] = await pool.query<RowDataPacket[]>(
      `SELECT book_id, objects_json FROM lms_book_pages WHERE tenant_id = ?`,
      [tenantId]
    );
    const objCountByBook = new Map<string, number>();
    for (const p of pageRows) {
      try {
        const objs = JSON.parse(String(p.objects_json || '[]'));
        if (Array.isArray(objs)) {
          objCountByBook.set(p.book_id, (objCountByBook.get(p.book_id) || 0) + objs.length);
        }
      } catch { /* ignore */ }
    }
    lmsBooks = bookRows.map((b) => ({
      id: b.id,
      tenantId: b.tenant_id,
      teacherId: b.teacher_id,
      status: b.status,
      pageCount: Number(b.page_count || 1),
      objectCount: objCountByBook.get(b.id) || 0,
    }));
  } catch { /* ignore */ }

  const calendarEvents = extractCalendarEvents(byCollection.curriculum_data, tenantId);
  const schoolName = extractSchoolName(byCollection.school_profiles, byCollection.tenants, tenantId);

  const report = computeTeacherPerformanceRankings({
    tenantId,
    monthYm,
    scope,
    users: byCollection.users,
    schedules: byCollection.schedules,
    calendarEvents,
    academicYears: byCollection.academic_years,
    academicSemesters: byCollection.academic_semesters,
    attendanceLogs: byCollection.attendance_logs,
    teacherDocs: byCollection.teacher_documents,
    teacherAbsences: byCollection.teacher_absences,
    piketLogs: byCollection.piket_logs,
    protaPromes: byCollection.prota_promes,
    lmsRooms,
    lmsMaterials,
    lmsAssignments,
    lmsSubmissions,
    lmsBooks,
    academicAssessments: byCollection.academic_assessments,
    academicGrades: byCollection.academic_grades,
    lessonReflections: byCollection.lesson_reflections,
    supervisions: [...byCollection.supervisions, ...byCollection.supervision_sessions],
    supervisionFollowUps: byCollection.supervision_follow_ups,
    studentConsultations: byCollection.student_consultations,
    studentCases: byCollection.student_cases,
  });

  return { schoolName, ...report };
}

function parseJsonObjectLenient(rawText: string): any {
  const cleaned = String(rawText || '')
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('Output AI tidak berformat JSON valid.');
  }
}

export function createPrincipalAnalyticsRouter(): Router {
  const router = Router();

  /**
   * GET /api/principal/analytics/snapshot?tenantId=...&month=YYYY-MM
   * Lapis 1 Deterministic Executive Snapshot (0 AI tokens, instant SQL aggregation)
   */
  router.get('/snapshot', async (req: Request, res: Response) => {
    try {
      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res
          .status(ctx.status || 401)
          .json({ success: false, code: ctx.code, error: ctx.error || 'Autentikasi diperlukan.' });
      }

      const allowed = await canAccessPrincipalAnalytics(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      if (!allowed) {
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          error: 'Akses ditolak (Pemisahan Wewenang): Ringkasan eksekutif khusus Kepala Sekolah.',
        });
      }

      const rawMonth = String(req.query.month || '').trim();
      const monthYm = /^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : undefined;

      const computed = await computeTenantExecutiveSnapshot(ctx.tenantId, monthYm);

      return res.json({
        success: true,
        ...computed,
      });
    } catch (error) {
      console.error('[principalAnalyticsApi] Error computing executive snapshot:', error);
      return res.status(500).json({
        success: false,
        error: 'Gagal menghitung ringkasan operasional sekolah.',
      });
    }
  });

  /**
   * POST /api/principal/analytics/ai/run
   * Lapis 2 On-Demand Principal Executive AI Skill (strictly triggered on user click, Pure BYOK)
   */
  router.post('/ai/run', async (req: Request, res: Response) => {
    try {
      const { tenantId, month, skillId, targetRole, question } = req.body || {};

      if (!skillId || !VALID_PRINCIPAL_SKILLS.has(skillId as PrincipalAiSkillId)) {
        return res.status(400).json({
          success: false,
          error: 'Jenis skill AI Kepala Sekolah tidak valid.',
        });
      }

      if (skillId === 'executive_qa' && !String(question || '').trim()) {
        return res.status(400).json({
          success: false,
          error: 'Pertanyaan untuk Asisten Eksekutif wajib diisi.',
        });
      }

      const ctx = await resolveAuthenticatedTenant(req, tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res
          .status(ctx.status || 401)
          .json({ success: false, code: ctx.code, error: ctx.error || 'Autentikasi diperlukan.' });
      }

      const allowed = await canAccessPrincipalAnalytics(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      if (!allowed) {
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          error: 'Akses ditolak (Pemisahan Wewenang): Asisten AI Eksekutif khusus Kepala Sekolah.',
        });
      }

      const rawMonth = String(month || '').trim();
      const monthYm = /^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : undefined;
      const computed = await computeTenantExecutiveSnapshot(ctx.tenantId, monthYm);

      const { systemInstruction, userPrompt } = buildPrincipalSkillPrompt({
        snapshot: computed.snapshot,
        skillId: skillId as PrincipalAiSkillId,
        targetRole: targetRole ? String(targetRole) : undefined,
        question: question ? String(question) : undefined,
      });

      const aiRes = await callTenantAI(req, {
        tenantId: ctx.tenantId,
        feature: `principal_ai_${skillId}`,
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          temperature: skillId === 'coaching_memo' ? 0.35 : 0.2,
        },
        fallbackErrorMessage: 'Gagal menjalankan Asisten AI Kepala Sekolah.',
      });

      if (!aiRes.ok) {
        return res.status(aiRes.status || 500).json({
          success: false,
          code: aiRes.code,
          error: aiRes.error,
        });
      }

      const rawText = aiRes.response?.text || '{}';
      let parsed: any;
      try {
        parsed = parseJsonObjectLenient(rawText);
      } catch (parseErr) {
        console.error('[principalAnalyticsApi] Failed parsing AI JSON:', rawText);
        return res.status(502).json({
          success: false,
          error: 'Format respon AI belum sesuai struktur laporan. Silakan coba ulangi.',
        });
      }

      const result = normalizePrincipalAiResult({
        rawJson: parsed,
        skillId: skillId as PrincipalAiSkillId,
        snapshot: computed.snapshot,
        model: aiRes.model || 'gemini',
        question: question ? String(question) : undefined,
        targetRoleFilter: targetRole ? String(targetRole) : undefined,
      });

      // Persist to monthly archive (`principal_ai_reports`) so KS can revisit with 0 tokens
      const reportId = `par_${computed.snapshot.meta.monthYm}_${skillId}_${Date.now()}_${crypto
        .randomBytes(3)
        .toString('hex')}`;
      const record: PrincipalAiReportRecord = {
        id: reportId,
        tenantId: ctx.tenantId,
        monthYm: computed.snapshot.meta.monthYm,
        skillId: skillId as PrincipalAiSkillId,
        createdByUid: ctx.user.uid,
        createdByName: ctx.user.displayName || ctx.user.email || 'Kepala Sekolah',
        createdAt: Date.now(),
        overallHealthScore: computed.snapshot.overallHealthScore,
        result,
      };

      try {
        const pool = getDbPool();
        await pool.query(
          `INSERT INTO app_documents (collection_path, doc_id, data)
           VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE data = VALUES(data)`,
          [REPORT_COLLECTION, reportId, JSON.stringify(record)]
        );
      } catch (saveErr) {
        console.warn('[principalAnalyticsApi] Failed archiving AI report (non-blocking):', saveErr);
      }

      return res.json({
        success: true,
        reportId,
        report: record,
        result,
        model: aiRes.model,
        promptPacketTokensEstimate: computed.promptPacketTokensEstimate,
      });
    } catch (error) {
      console.error('[principalAnalyticsApi] Error running Principal AI skill:', error);
      return res.status(500).json({
        success: false,
        error: 'Terjadi kesalahan saat menjalankan Asisten AI Kepala Sekolah.',
      });
    }
  });

  /**
   * GET /api/principal/analytics/ai/history?tenantId=...&month=YYYY-MM
   * Returns saved AI executive reports for this tenant (0 AI calls).
   */
  router.get('/ai/history', async (req: Request, res: Response) => {
    try {
      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res
          .status(ctx.status || 401)
          .json({ success: false, code: ctx.code, error: ctx.error || 'Autentikasi diperlukan.' });
      }

      const allowed = await canAccessPrincipalAnalytics(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      if (!allowed) {
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          error: 'Akses ditolak.',
        });
      }

      const filterMonth = String(req.query.month || '').trim();
      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, data FROM app_documents WHERE collection_path = ?`,
        [REPORT_COLLECTION]
      );

      const reports: PrincipalAiReportRecord[] = [];
      for (const row of rows) {
        try {
          const parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
          if (!parsed || parsed.tenantId !== ctx.tenantId) continue;
          if (filterMonth && /^\d{4}-\d{2}$/.test(filterMonth) && parsed.monthYm !== filterMonth) {
            continue;
          }
          reports.push({
            id: row.doc_id,
            ...parsed,
          });
        } catch {
          // skip malformed
        }
      }

      reports.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

      return res.json({
        success: true,
        reports: reports.slice(0, 20),
      });
    } catch (error) {
      console.error('[principalAnalyticsApi] Error loading AI report history:', error);
      return res.status(500).json({
        success: false,
        error: 'Gagal memuat arsip analisis eksekutif.',
      });
    }
  });

  /**
   * DELETE /api/principal/analytics/ai/history/:reportId?tenantId=...
   */
  router.delete('/ai/history/:reportId', async (req: Request, res: Response) => {
    try {
      const reportId = String(req.params.reportId || '').trim();
      if (!reportId) {
        return res.status(400).json({ success: false, error: 'ID arsip tidak valid.' });
      }

      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res
          .status(ctx.status || 401)
          .json({ success: false, code: ctx.code, error: ctx.error || 'Autentikasi diperlukan.' });
      }

      const allowed = await canAccessPrincipalAnalytics(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      if (!allowed) {
        return res.status(403).json({ success: false, code: 'FORBIDDEN', error: 'Akses ditolak.' });
      }

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = ? AND doc_id = ? LIMIT 1`,
        [REPORT_COLLECTION, reportId]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Arsip tidak ditemukan.' });
      }
      const existing = JSON.parse(rows[0].data);
      if (existing.tenantId !== ctx.tenantId) {
        return res.status(403).json({ success: false, error: 'Akses ditolak untuk tenant lain.' });
      }

      await pool.query(
        `DELETE FROM app_documents WHERE collection_path = ? AND doc_id = ?`,
        [REPORT_COLLECTION, reportId]
      );

      return res.json({ success: true, deletedId: reportId });
    } catch (error) {
      console.error('[principalAnalyticsApi] Error deleting AI report:', error);
      return res.status(500).json({ success: false, error: 'Gagal menghapus arsip.' });
    }
  });

  /**
   * GET /api/principal/analytics/teacher-performance?tenantId=...&month=YYYY-MM&scope=month|semester
   * STRICT RBAC: Principal / School Admin ONLY — full ranked 6-pillar + Book Innovation teacher report.
   */
  router.get('/teacher-performance', async (req: Request, res: Response) => {
    try {
      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res
          .status(ctx.status || 401)
          .json({ success: false, code: ctx.code, error: ctx.error || 'Autentikasi diperlukan.' });
      }

      const allowed = await canAccessPrincipalAnalytics(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      if (!allowed) {
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          error: 'Akses ditolak (Pemisahan Wewenang): Peringkat kinerja seluruh guru khusus Kepala Sekolah.',
        });
      }

      const rawMonth = String(req.query.month || '').trim();
      const monthYm = /^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : undefined;
      const scope = String(req.query.scope || 'month') === 'semester' ? 'semester' : 'month';

      const computed = await computeTenantTeacherPerformance(ctx.tenantId, monthYm, scope);
      return res.json({
        success: true,
        ...computed,
      });
    } catch (error) {
      console.error('[principalAnalyticsApi] Error computing teacher performance:', error);
      return res.status(500).json({
        success: false,
        error: 'Gagal menghitung rapor kinerja guru.',
      });
    }
  });

  /**
   * POST /api/principal/analytics/teacher-performance/notify
   * STRICT RBAC: Principal / School Admin ONLY — 1-click Appreciation or Polite Coaching push notification.
   */
  router.post('/teacher-performance/notify', async (req: Request, res: Response) => {
    try {
      const { tenantId, teacherUid, kind, message, monthYm } = req.body || {};
      const ctx = await resolveAuthenticatedTenant(req, tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res
          .status(ctx.status || 401)
          .json({ success: false, code: ctx.code, error: ctx.error || 'Autentikasi diperlukan.' });
      }

      const allowed = await canAccessPrincipalAnalytics(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      if (!allowed) {
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN',
          error: 'Akses ditolak (Pemisahan Wewenang): Hanya Kepala Sekolah yang dapat mengirim apresiasi/pembinaan kinerja.',
        });
      }

      const cleanTarget = String(teacherUid || '').trim();
      if (!cleanTarget) {
        return res.status(400).json({ success: false, error: 'Guru tujuan wajib dipilih.' });
      }

      const safeKind = kind === 'coaching' ? 'coaching' : 'appreciation';
      const defaultTitle =
        safeKind === 'appreciation'
          ? 'Apresiasi Kinerja dari Kepala Sekolah'
          : 'Pengingat & Arahan Pembinaan dari Kepala Sekolah';
      const defaultBody =
        safeKind === 'appreciation'
          ? `Terima kasih atas dedikasi, kedisiplinan, dan inovasi pembelajaran Anda${monthYm ? ` pada periode ${monthYm}` : ''}. Terus pertahankan prestasi hebat ini!`
          : `Mohon melengkapi administrasi KBM, perangkat ajar, atau tindak lanjut kelas Anda${monthYm ? ` pada periode ${monthYm}` : ''}. Silakan cek Rapor Kinerja Mandiri di Dashboard Guru.`;

      const result = await dispatchNotificationsToUsers({
        tenantId: ctx.tenantId,
        userIds: [cleanTarget],
        category: safeKind === 'appreciation' ? 'principal_appreciation' : 'principal_coaching',
        tier: safeKind === 'coaching' ? 'urgent' : 'soft',
        title: defaultTitle,
        body: String(message || defaultBody).trim().slice(0, 500),
        deepLink: '/app',
      });

      return res.json({
        success: true,
        kind: safeKind,
        savedCount: result.savedCount,
        fcmSentCount: result.fcmSentCount,
      });
    } catch (error) {
      console.error('[principalAnalyticsApi] Error notifying teacher:', error);
      return res.status(500).json({
        success: false,
        error: 'Gagal mengirim notifikasi ke guru.',
      });
    }
  });

  /**
   * GET /api/principal/analytics/my-performance?tenantId=...&month=YYYY-MM&scope=month|semester
   * STRICT SELF-ONLY RBAC: Returns ONLY the authenticated teacher's own 6-pillar & Book Innovation
   * self-report. NEVER returns rank, top3, or any peer teacher data!
   */
  router.get('/my-performance', async (req: Request, res: Response) => {
    try {
      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res
          .status(ctx.status || 401)
          .json({ success: false, code: ctx.code, error: ctx.error || 'Autentikasi diperlukan.' });
      }

      const rawMonth = String(req.query.month || '').trim();
      const monthYm = /^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : undefined;
      const scope = String(req.query.scope || 'month') === 'semester' ? 'semester' : 'month';

      const computed = await computeTenantTeacherPerformance(ctx.tenantId, monthYm, scope);
      const mine: TeacherPerformanceRow | undefined = computed.teachers.find(
        (t) => t.uid === ctx.user!.uid
      );

      if (!mine) {
        return res.json({
          success: true,
          schoolName: computed.schoolName,
          monthYm: computed.monthYm,
          scope: computed.scope,
          myReport: null,
        });
      }

      // Strictly strip `rank` & peer comparisons — privacy-first self-report only!
      return res.json({
        success: true,
        schoolName: computed.schoolName,
        monthYm: computed.monthYm,
        scope: computed.scope,
        myReport: {
          uid: mine.uid,
          name: mine.name,
          subjects: mine.subjects,
          classesCount: mine.classesCount,
          baseScore: mine.baseScore,
          bookInnovationBonus: mine.bookInnovationBonus,
          finalScore: mine.finalScore,
          activeMaxPoints: mine.activeMaxPoints,
          activeAchievementPercent: mine.activeAchievementPercent,
          pendingExternalPillars: mine.pendingExternalPillars,
          grade: mine.grade,
          pillars: mine.pillars,
          bookStats: mine.bookStats,
          evidence: mine.evidence,
          badges: mine.badges,
          improvementHints: mine.improvementHints,
        },
      });
    } catch (error) {
      console.error('[principalAnalyticsApi] Error computing teacher self-performance:', error);
      return res.status(500).json({
        success: false,
        error: 'Gagal memuat rapor kinerja mandiri guru.',
      });
    }
  });

  return router;
}
