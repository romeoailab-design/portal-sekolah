import { Router, Request, Response } from 'express';
import { RowDataPacket } from 'mysql2/promise';
import { getDbPool } from './db';
import { getSessionUser, SessionUser } from './auth';
import { dispatchNotificationsToUsers } from './pushService';
import { resolveVerifiedCallerContext, sanitizeStrictTenantId } from './securityContext';
import {
  buildAppreciationNotePointLogId,
  buildAttendancePointLogId,
  buildDisciplineLeaderboard,
  computeAttendancePoints,
  toMonthYm,
  type PointSourceType,
} from '../src/domains/student/disciplinePointsUtils';

interface ActorContext {
  uid: string;
  name: string;
  email: string;
  tenantId: string;
  className: string;
  roles: Set<string>;
  isStaff: boolean;
  isStudent: boolean;
  isParent: boolean;
}

async function resolveActorContext(user: SessionUser, requestedTenantId?: string): Promise<ActorContext> {
  const ctx = await resolveVerifiedCallerContext(user, {
    requestedTenantId,
    requireTenant: true,
  });
  if (!ctx.ok) {
    const err: any = new Error(ctx.error || 'Akses ditolak.');
    err.httpStatus = ctx.status || 403;
    throw err;
  }

  const isStaff =
    ctx.isPlatformStaff ||
    ctx.isSchoolAdmin ||
    ctx.isCurriculumManager ||
    ctx.isTeacher ||
    ctx.isTu;

  return {
    uid: ctx.uid,
    name: ctx.displayName,
    email: ctx.email,
    tenantId: ctx.tenantId,
    className: String(ctx.profile?.className || ''),
    roles: ctx.roles,
    isStaff,
    isStudent: ctx.isStudent,
    isParent: ctx.isParent,
  };
}

/**
 * Resolves the tenant's active academicYearId and semesterKey ('ganjil' | 'genap')
 * so every point transaction is automatically scoped to the active academic period.
 */
export async function resolveTenantActivePeriod(tenantId: string): Promise<{
  academicYearId: string;
  academicYearName: string;
  semesterKey: 'ganjil' | 'genap';
  semesterName: string;
}> {
  const pool = getDbPool();
  const fallback = {
    academicYearId: '',
    academicYearName: '',
    semesterKey: (new Date().getMonth() + 1 >= 7 ? 'ganjil' : 'genap') as 'ganjil' | 'genap',
    semesterName: new Date().getMonth() + 1 >= 7 ? 'Ganjil' : 'Genap',
  };

  try {
    const [yearRows] = await pool.query<RowDataPacket[]>(
      `SELECT doc_id, data FROM app_documents WHERE collection_path = 'academic_years'`
    );
    let activeYear: any = null;
    for (const r of yearRows) {
      try {
        const d = JSON.parse(r.data);
        const tenantOk = !d.tenantId || !tenantId || tenantId === 'default' || d.tenantId === tenantId;
        if (!tenantOk) continue;
        if (d.status === 'ACTIVE' || d.isActive === true) {
          activeYear = { id: d.id || r.doc_id, ...d };
          break;
        }
      } catch {
        // ignore
      }
    }

    const [semRows] = await pool.query<RowDataPacket[]>(
      `SELECT doc_id, data FROM app_documents WHERE collection_path = 'semesters'`
    );
    let activeSem: any = null;
    for (const r of semRows) {
      try {
        const d = JSON.parse(r.data);
        const tenantOk = !d.tenantId || !tenantId || tenantId === 'default' || d.tenantId === tenantId;
        if (!tenantOk) continue;
        if (d.status === 'ACTIVE' || d.isActive === true) {
          if (!activeYear || !d.academicYearId || d.academicYearId === activeYear.id) {
            activeSem = { id: d.id || r.doc_id, ...d };
            break;
          }
        }
      } catch {
        // ignore
      }
    }

    const semRaw = String(activeSem?.type || activeSem?.name || '').toLowerCase();
    const semesterKey: 'ganjil' | 'genap' = semRaw.includes('genap')
      ? 'genap'
      : semRaw.includes('ganjil')
        ? 'ganjil'
        : fallback.semesterKey;

    return {
      academicYearId: String(activeYear?.id || ''),
      academicYearName: String(activeYear?.name || ''),
      semesterKey,
      semesterName: semesterKey === 'genap' ? 'Genap' : 'Ganjil',
    };
  } catch {
    return fallback;
  }
}

export interface UpsertPointLogInput {
  id: string;
  tenantId: string;
  studentUid: string;
  studentName?: string;
  className?: string;
  academicYearId?: string;
  semesterKey?: string;
  monthYm?: string;
  sourceType: PointSourceType;
  sourceRefId: string;
  subCode: string;
  subject?: string;
  label: string;
  note?: string;
  points: number;
  maxPossiblePoints: number;
  actorUid?: string;
  actorName?: string;
  eventTimestampMs?: number;
}

/**
 * Recomputes a student's authoritative total points for the active academic year/semester
 * directly from `student_point_logs` and syncs the cached `points` field on `users`.
 */
export async function syncStudentPointsCache(
  tenantId: string,
  studentUid: string,
  academicYearId?: string,
  semesterKey?: string
): Promise<number> {
  const pool = getDbPool();
  const period =
    academicYearId !== undefined && semesterKey
      ? { academicYearId, semesterKey }
      : await resolveTenantActivePeriod(tenantId);

  const whereParts = [`tenant_id = ?`, `student_uid = ?`];
  const params: any[] = [tenantId, studentUid];
  if (period.academicYearId) {
    whereParts.push(`(academic_year_id = ? OR academic_year_id = '')`);
    params.push(period.academicYearId);
  }
  if (period.semesterKey) {
    whereParts.push(`semester_key = ?`);
    params.push(period.semesterKey);
  }

  const [sumRows] = await pool.query<RowDataPacket[]>(
    `SELECT COALESCE(SUM(points), 0) AS total_pts FROM student_point_logs WHERE ${whereParts.join(' AND ')}`,
    params
  );
  const totalPts = Math.max(0, Number(sumRows[0]?.total_pts || 0));

  try {
    const [uRows] = await pool.query<RowDataPacket[]>(
      `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'users' AND doc_id = ? LIMIT 1`,
      [studentUid]
    );
    if (uRows.length > 0) {
      const parsed = JSON.parse(uRows[0].data);
      const uTenant = sanitizeStrictTenantId(parsed?.tenantId || uRows[0].tenant_id || '');
      if (!uTenant || uTenant === tenantId) {
        parsed.points = totalPts;
        parsed.pointsUpdatedAt = Date.now();
        await pool.query(
          `UPDATE app_documents SET data = ?, updated_at = ? WHERE collection_path = 'users' AND doc_id = ?`,
          [JSON.stringify(parsed), Date.now(), studentUid]
        );
      }
    }
  } catch (err) {
    console.warn('[discipline-points] Failed syncing users.points cache:', err);
  }

  return totalPts;
}

/**
 * Idempotently inserts or updates a deterministic point log row and syncs the student's cache.
 */
export async function upsertDisciplinePointLog(input: UpsertPointLogInput): Promise<{ totalPoints: number }> {
  const pool = getDbPool();
  const tenantId = String(input.tenantId || 'default').trim() || 'default';
  const period =
    input.academicYearId !== undefined && input.semesterKey
      ? { academicYearId: input.academicYearId, semesterKey: input.semesterKey }
      : await resolveTenantActivePeriod(tenantId);

  const now = Date.now();
  const eventTs = Number(input.eventTimestampMs || now);
  const monthYm = input.monthYm || toMonthYm(eventTs);
  const safePoints = Math.max(0, Math.round(Number(input.points || 0)));
  const safeMax = Math.max(0, Math.round(Number(input.maxPossiblePoints || 0)));

  await pool.query(
    `INSERT INTO student_point_logs (
      id, tenant_id, student_uid, student_name, class_name,
      academic_year_id, semester_key, month_ym,
      source_type, source_ref_id, sub_code, subject, label, note,
      points, max_possible_points, actor_uid, actor_name, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      student_name = VALUES(student_name),
      class_name = VALUES(class_name),
      month_ym = VALUES(month_ym),
      sub_code = VALUES(sub_code),
      subject = VALUES(subject),
      label = VALUES(label),
      note = VALUES(note),
      points = VALUES(points),
      max_possible_points = VALUES(max_possible_points),
      actor_uid = VALUES(actor_uid),
      actor_name = VALUES(actor_name),
      updated_at = VALUES(updated_at)`,
    [
      String(input.id).slice(0, 120),
      tenantId,
      String(input.studentUid).trim(),
      String(input.studentName || '').trim().slice(0, 255) || null,
      String(input.className || '').trim().slice(0, 120),
      String(period.academicYearId || '').slice(0, 120),
      String(period.semesterKey || 'ganjil').slice(0, 32),
      monthYm,
      input.sourceType,
      String(input.sourceRefId || '').slice(0, 120),
      String(input.subCode || '').slice(0, 40),
      String(input.subject || '').trim().slice(0, 160),
      String(input.label || '').trim().slice(0, 255),
      input.note ? String(input.note).trim().slice(0, 500) : null,
      safePoints,
      safeMax,
      input.actorUid ? String(input.actorUid).slice(0, 191) : null,
      input.actorName ? String(input.actorName).trim().slice(0, 255) : null,
      eventTs,
      now,
    ]
  );

  const totalPoints = await syncStudentPointsCache(
    tenantId,
    input.studentUid,
    period.academicYearId,
    period.semesterKey
  );
  return { totalPoints };
}

/**
 * Deletes a deterministic point log row (e.g., when teacher rejects a physical LKS claim
 * or deletes an appreciation note) and recomputes the student's cached points.
 */
export async function deleteDisciplinePointLog(
  tenantId: string,
  logId: string,
  studentUid: string
): Promise<{ totalPoints: number }> {
  const pool = getDbPool();
  await pool.query(
    `DELETE FROM student_point_logs WHERE id = ? AND tenant_id = ?`,
    [logId, tenantId]
  );
  const totalPoints = await syncStudentPointsCache(tenantId, studentUid);
  return { totalPoints };
}

export function createDisciplinePointsRouter() {
  const router = Router();

  // Router-level auth, account suspension, and multi-tenant isolation gate
  router.use(async (req: Request, res: Response, next) => {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
    const reqTenant = String(req.body?.tenantId || req.query.tenantId || '').trim();
    const ctx = await resolveVerifiedCallerContext(session, {
      requestedTenantId: reqTenant || undefined,
      requireTenant: true,
    });
    if (!ctx.ok) {
      return res.status(ctx.status || 403).json({ success: false, error: ctx.error || 'Akses ditolak.' });
    }
    next();
  });

  // 1. SYNC ATTENDANCE POINTS (Teacher / Guru Piket / Admin ONLY)
  router.post('/sync-attendance', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { tenantId, logId, date, subject, className, records } = req.body || {};
      const actor = await resolveActorContext(session, tenantId);
      if (!actor.isStaff) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (RBAC): Hanya guru atau admin yang dapat mencatat poin kehadiran.',
        });
      }

      if (!logId || !Array.isArray(records) || records.length === 0) {
        return res.status(400).json({ success: false, error: 'Data absensi siswa tidak lengkap.' });
      }

      const period = await resolveTenantActivePeriod(actor.tenantId);
      const monthYm = toMonthYm(date || Date.now());
      const cleanSubject = String(subject || 'KBM').trim().slice(0, 120);
      const cleanClass = String(className || '').trim().slice(0, 80);

      let syncedCount = 0;
      for (const rec of records.slice(0, 120)) {
        const uid = String(rec?.uid || rec?.studentId || '').trim();
        if (!uid) continue;
        const computed = computeAttendancePoints(rec?.status);
        const dispNote = String(rec?.dispNote || rec?.note || '').trim().slice(0, 240);
        const label =
          computed.status === 'D' && dispNote
            ? `Dispensasi (${dispNote}) — ${cleanSubject}`
            : `${computed.label} — ${cleanSubject}`;

        await upsertDisciplinePointLog({
          id: buildAttendancePointLogId(String(logId), uid),
          tenantId: actor.tenantId,
          studentUid: uid,
          studentName: String(rec?.name || '').trim(),
          className: cleanClass,
          academicYearId: period.academicYearId,
          semesterKey: period.semesterKey,
          monthYm,
          sourceType: 'attendance',
          sourceRefId: String(logId),
          subCode: computed.status,
          subject: cleanSubject,
          label,
          note: dispNote || undefined,
          points: computed.points,
          maxPossiblePoints: computed.maxPossiblePoints,
          actorUid: actor.uid,
          actorName: actor.name,
        });
        syncedCount++;
      }

      return res.json({ success: true, syncedCount });
    } catch (err) {
      console.error('[discipline-points/sync-attendance] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal mencatat poin kedisiplinan absensi.' });
    }
  });

  // 2. AWARD TEACHER APPRECIATION POINTS (Teacher / Admin ONLY)
  router.post('/award-note', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { tenantId, caseId, studentUid, studentName, className, points, category, note } = req.body || {};
      const actor = await resolveActorContext(session, tenantId);
      if (!actor.isStaff) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (RBAC): Hanya guru atau admin yang dapat memberikan poin apresiasi.',
        });
      }

      const cleanUid = String(studentUid || '').trim();
      const cleanCaseId = String(caseId || '').trim();
      const safePts = Math.max(0, Math.min(20, Math.round(Number(points || 0))));
      if (!cleanUid || !cleanCaseId) {
        return res.status(400).json({ success: false, error: 'ID siswa dan ID catatan wajib diisi.' });
      }
      if (safePts <= 0) {
        return res.json({ success: true, awarded: false, points: 0 });
      }

      const period = await resolveTenantActivePeriod(actor.tenantId);
      const result = await upsertDisciplinePointLog({
        id: buildAppreciationNotePointLogId(cleanCaseId, cleanUid),
        tenantId: actor.tenantId,
        studentUid: cleanUid,
        studentName: String(studentName || '').trim(),
        className: String(className || '').trim(),
        academicYearId: period.academicYearId,
        semesterKey: period.semesterKey,
        sourceType: 'teacher_appreciation',
        sourceRefId: cleanCaseId,
        subCode: 'appreciation',
        subject: String(category || 'Apresiasi Guru').trim().slice(0, 120),
        label: `Apresiasi Guru (+${safePts} Poin) — ${actor.name}`,
        note: note ? String(note).trim().slice(0, 400) : undefined,
        points: safePts,
        maxPossiblePoints: 0,
        actorUid: actor.uid,
        actorName: actor.name,
      });

      // Notify student gently
      void dispatchNotificationsToUsers({
        tenantId: actor.tenantId,
        userIds: [cleanUid],
        category: 'discipline_reward',
        tier: 'soft',
        title: `Apresiasi Disiplin (+${safePts} Poin)`,
        body: `${actor.name} memberikan apresiasi: "${String(note || 'Perilaku positif di sekolah').slice(0, 120)}"`,
        deepLink: '/app',
      }).catch(() => {});

      return res.json({ success: true, awarded: true, points: safePts, totalPoints: result.totalPoints });
    } catch (err) {
      console.error('[discipline-points/award-note] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal mencatat poin apresiasi guru.' });
    }
  });

  // 2b. REVOKE NOTE POINTS WHEN TEACHER DELETES AN APPRECIATION NOTE
  router.delete('/note/:caseId', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      const { caseId } = req.params;
      const tenantId = String(req.query.tenantId || '').trim();
      const studentUid = String(req.query.studentUid || '').trim();
      const actor = await resolveActorContext(session, tenantId);
      if (!actor.isStaff) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }
      if (!caseId || !studentUid) {
        return res.status(400).json({ success: false, error: 'caseId dan studentUid diperlukan.' });
      }
      const logId = buildAppreciationNotePointLogId(caseId, studentUid);
      const result = await deleteDisciplinePointLog(actor.tenantId, logId, studentUid);
      return res.json({ success: true, totalPoints: result.totalPoints });
    } catch (err) {
      console.error('[discipline-points/note DELETE] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memperbarui poin catatan.' });
    }
  });

  // 3. TOP-5 LEADERBOARD + PERSONAL SUMMARY + LIVE HISTORY (RBAC-SAFE)
  router.get('/leaderboard', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const requestedTenantId = String(req.query.tenantId || '').trim();
      const scope = String(req.query.scope || 'month') === 'semester' ? 'semester' : 'month';
      const requestedMonthYm = String(req.query.monthYm || '').trim();
      const monthYm = /^\d{4}-\d{2}$/.test(requestedMonthYm) ? requestedMonthYm : toMonthYm(Date.now());
      const requestedClass = String(req.query.className || '').trim();
      const requestedStudentUid = String(req.query.studentUid || '').trim();

      const actor = await resolveActorContext(session, requestedTenantId);
      const pool = getDbPool();
      const period = await resolveTenantActivePeriod(actor.tenantId);

      // Load active (non-graduated, non-suspended) student roster for this tenant
      const [userRows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, data FROM app_documents WHERE collection_path = 'users'`
      );
      const activeStudents: Array<{ uid: string; name: string; className: string; photoUrl: string }> = [];
      for (const r of userRows) {
        try {
          const u = JSON.parse(r.data);
          const uid = String(u.uid || r.doc_id || '').trim();
          if (!uid) continue;
          const tenantOk = !u.tenantId || actor.tenantId === 'default' || u.tenantId === actor.tenantId;
          if (!tenantOk) continue;
          const isStudent = u.role === 'student' || (Array.isArray(u.additionalRoles) && u.additionalRoles.includes('student'));
          if (!isStudent) continue;
          const stStatus = String(u.status || 'active').toLowerCase();
          if (stStatus === 'graduated' || stStatus === 'suspended') continue;
          activeStudents.push({
            uid,
            name: String(u.name || u.displayName || 'Siswa').trim(),
            className: String(u.className || '').trim(),
            photoUrl: String(u.photoUrl || u.photoURL || '').trim(),
          });
        } catch {
          // ignore
        }
      }

      // Target student UID (students can ONLY view their own personal summary & history!)
      const targetStudentUid = actor.isStudent && !actor.isStaff
        ? actor.uid
        : requestedStudentUid || actor.uid;

      const targetStudent = activeStudents.find((s) => s.uid === targetStudentUid);
      const targetClassName =
        actor.isStudent && !actor.isStaff
          ? actor.className || targetStudent?.className || ''
          : requestedClass || targetStudent?.className || '';

      // Fetch active-period logs once so we can compute both month & semester smoothly
      const periodWhere = [`tenant_id = ?`];
      const periodParams: any[] = [actor.tenantId];
      if (period.academicYearId) {
        periodWhere.push(`(academic_year_id = ? OR academic_year_id = '')`);
        periodParams.push(period.academicYearId);
      }
      if (period.semesterKey) {
        periodWhere.push(`semester_key = ?`);
        periodParams.push(period.semesterKey);
      }

      const [allPeriodRows] = await pool.query<RowDataPacket[]>(
        `SELECT id, student_uid, class_name, month_ym, source_type, sub_code, subject, label, note, points, max_possible_points, actor_name, created_at
         FROM student_point_logs
         WHERE ${periodWhere.join(' AND ')}
         ORDER BY created_at DESC`,
        periodParams
      );

      const scopedLogs = allPeriodRows
        .filter((r) => (scope === 'month' ? String(r.month_ym || '') === monthYm : true))
        .map((r) => ({
          studentUid: String(r.student_uid),
          sourceType: String(r.source_type),
          subCode: String(r.sub_code),
          points: Number(r.points || 0),
          maxPossiblePoints: Number(r.max_possible_points || 0),
        }));

      // School-wide Top 5
      const schoolBoard = buildDisciplineLeaderboard({
        students: activeStudents,
        logs: scopedLogs,
        topLimit: 5,
      });

      // Class-scoped Top 5
      const classStudents = targetClassName
        ? activeStudents.filter((s) => s.className.toLowerCase() === targetClassName.toLowerCase())
        : [];
      const classBoard = buildDisciplineLeaderboard({
        students: classStudents,
        logs: scopedLogs,
        topLimit: 5,
      });

      // Personal summary (never exposes bottom-ranked peers!)
      const myClassEntry = classBoard.rankedAll.find((e) => e.uid === targetStudentUid) || null;
      const mySchoolEntry = schoolBoard.rankedAll.find((e) => e.uid === targetStudentUid) || null;
      const fifthClassEntry = classBoard.topEntries.length >= 5 ? classBoard.topEntries[4] : null;
      const pointsToTop5 =
        myClassEntry && fifthClassEntry && myClassEntry.rank > 5
          ? Math.max(1, fifthClassEntry.totalPoints - myClassEntry.totalPoints + 1)
          : 0;

      // Semester & Month total points for personal hero card
      let myMonthPoints = 0;
      let mySemesterPoints = 0;
      const myRecentLogs: any[] = [];
      for (const r of allPeriodRows) {
        if (String(r.student_uid) !== targetStudentUid) continue;
        const pts = Number(r.points || 0);
        mySemesterPoints += pts;
        if (String(r.month_ym || '') === monthYm) myMonthPoints += pts;
        if (myRecentLogs.length < 25) {
          myRecentLogs.push({
            id: r.id,
            sourceType: r.source_type,
            subCode: r.sub_code,
            subject: r.subject || '',
            label: r.label || '',
            note: r.note || '',
            points: pts,
            actorName: r.actor_name || '',
            monthYm: r.month_ym || '',
            createdAt: Number(r.created_at || 0),
          });
        }
      }

      return res.json({
        success: true,
        scope,
        monthYm,
        period: {
          academicYearId: period.academicYearId,
          academicYearName: period.academicYearName,
          semesterKey: period.semesterKey,
          semesterName: period.semesterName,
        },
        className: targetClassName,
        topClass: classBoard.topEntries,
        topSchool: schoolBoard.topEntries,
        mySummary: targetStudent
          ? {
              uid: targetStudent.uid,
              name: targetStudent.name,
              className: targetStudent.className,
              monthPoints: myMonthPoints,
              semesterPoints: mySemesterPoints,
              activeScopePoints: (myClassEntry || mySchoolEntry)?.totalPoints || 0,
              disciplineIndexPercent: (myClassEntry || mySchoolEntry)?.disciplineIndexPercent || 0,
              classRank: myClassEntry?.rank || null,
              classSize: classBoard.rankedAll.length,
              schoolRank: mySchoolEntry?.rank || null,
              schoolSize: schoolBoard.rankedAll.length,
              pointsToTop5,
              badges: (myClassEntry || mySchoolEntry)?.badges || [],
              breakdown: {
                attendancePoints: (myClassEntry || mySchoolEntry)?.attendancePoints || 0,
                taskPoints: (myClassEntry || mySchoolEntry)?.taskPoints || 0,
                appreciationPoints: (myClassEntry || mySchoolEntry)?.appreciationPoints || 0,
                presentCount: (myClassEntry || mySchoolEntry)?.presentCount || 0,
                dispensasiCount: (myClassEntry || mySchoolEntry)?.dispensasiCount || 0,
                onTimeTaskCount: (myClassEntry || mySchoolEntry)?.onTimeTaskCount || 0,
                lateTaskCount: (myClassEntry || mySchoolEntry)?.lateTaskCount || 0,
              },
            }
          : null,
        myRecentLogs,
      });
    } catch (err) {
      console.error('[discipline-points/leaderboard] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat papan peringkat disiplin.' });
    }
  });

  return router;
}
