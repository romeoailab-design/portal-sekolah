import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { RowDataPacket } from 'mysql2/promise';
import { getDbPool } from './db';
import { getSessionUser, SessionUser } from './auth';
import {
  normalizeAssignmentMetadata,
  safeParseMetadata,
  validateStudentSubmissionLinks,
  type LmsAssignmentMetadata,
  type LmsSubmissionMetadata,
} from '../src/domains/academic/lmsAssignmentUtils';
import {
  buildLmsTaskPointLogId,
  computeLmsTaskTimelinessPoints,
} from '../src/domains/student/disciplinePointsUtils';
import {
  deleteDisciplinePointLog,
  upsertDisciplinePointLog,
} from './disciplinePointsApi';
import { dispatchNotificationsToUsers } from './pushService';
import { resolveVerifiedCallerContext, sanitizeStrictTenantId } from './securityContext';

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function norm(s: unknown): string {
  return String(s || '').trim().toLowerCase();
}

interface UserProfileInfo {
  uid: string;
  name: string;
  email: string;
  className: string;
  tenantId: string;
  roles: Set<string>;
  isPlatformStaff: boolean;
  isSchoolAdmin: boolean;
  isCurriculumManager: boolean;
  isTeacher: boolean;
  isStudent: boolean;
  isParent: boolean;
  isGraduated: boolean;
}

async function resolveUserInfo(user: SessionUser, requestedTenantId?: string): Promise<UserProfileInfo> {
  const ctx = await resolveVerifiedCallerContext(user, {
    requestedTenantId,
    requireTenant: true,
  });
  if (!ctx.ok) {
    const err: any = new Error(ctx.error || 'Akses ditolak.');
    err.httpStatus = ctx.status || 403;
    throw err;
  }

  const isGraduated = String(ctx.profile?.status || '').toLowerCase() === 'graduated';
  return {
    uid: ctx.uid,
    name: ctx.displayName,
    email: ctx.email,
    className: String(ctx.profile?.className || ''),
    tenantId: ctx.tenantId,
    roles: ctx.roles,
    isPlatformStaff: ctx.isPlatformStaff,
    isSchoolAdmin: ctx.isSchoolAdmin,
    isCurriculumManager: ctx.isCurriculumManager,
    isTeacher: ctx.isTeacher,
    isStudent: ctx.isStudent,
    isParent: ctx.isParent,
    isGraduated,
  };
}

async function getOfficialTeacherAssignments(
  teacherUid: string,
  tenantId: string
): Promise<{ className: string; subject: string }[]> {
  const pool = getDbPool();
  const pairMap = new Map<string, { className: string; subject: string }>();

  const [schedRows] = await pool.query<RowDataPacket[]>(
    `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'schedules' AND (tenant_id = ? OR tenant_id IS NULL)`,
    [tenantId]
  );
  for (const r of schedRows) {
    try {
      const s = JSON.parse(r.data);
      const docTenant = sanitizeStrictTenantId(s.tenantId || r.tenant_id || '');
      const tenantOk = !docTenant || docTenant === tenantId;
      if (tenantOk && s.teacherId === teacherUid && s.className && s.subject) {
        const key = `${norm(s.className)}::${norm(s.subject)}`;
        pairMap.set(key, { className: String(s.className).trim(), subject: String(s.subject).trim() });
      }
    } catch {
      // ignore
    }
  }

  const [currRows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'curriculum_data' AND (tenant_id = ? OR tenant_id IS NULL)`,
    [tenantId]
  );
  for (const r of currRows) {
    if (String(r.doc_id || '').startsWith('academic_calendar')) continue;
    try {
      const d = JSON.parse(r.data);
      const docTenant = sanitizeStrictTenantId(d.tenantId || r.tenant_id || '');
      const tenantOk = !docTenant || docTenant === tenantId;
      if (!tenantOk || !Array.isArray(d.teachingLoads)) continue;
      for (const l of d.teachingLoads) {
        if (l.teacherId === teacherUid && l.className && l.subject) {
          const key = `${norm(l.className)}::${norm(l.subject)}`;
          pairMap.set(key, { className: String(l.className).trim(), subject: String(l.subject).trim() });
        }
      }
    } catch {
      // ignore
    }
  }

  return Array.from(pairMap.values()).sort(
    (a, b) => a.className.localeCompare(b.className) || a.subject.localeCompare(b.subject)
  );
}

async function getClassStudents(tenantId: string, className: string): Promise<{ uid: string; name: string; nisn: string; email: string }[]> {
  const pool = getDbPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'users' AND (tenant_id = ? OR tenant_id IS NULL)`,
    [tenantId]
  );
  const targetCls = norm(className);
  const students: { uid: string; name: string; nisn: string; email: string }[] = [];
  for (const r of rows) {
    try {
      const u = JSON.parse(r.data);
      const docTenant = sanitizeStrictTenantId(u.tenantId || r.tenant_id || '');
      const tenantOk = !docTenant || docTenant === tenantId;
      if (
        tenantOk &&
        u.role === 'student' &&
        u.status !== 'suspended' &&
        u.status !== 'graduated' &&
        norm(u.className) === targetCls
      ) {
        students.push({
          uid: u.uid || r.doc_id,
          name: u.name || u.displayName || 'Siswa',
          nisn: u.nisn || u.nis || '',
          email: u.email || '',
        });
      }
    } catch {
      // ignore
    }
  }
  return students.sort((a, b) => a.name.localeCompare(b.name));
}

async function isParentLinkedToStudent(parentUid: string, studentId: string, tenantId?: string): Promise<boolean> {
  const pool = getDbPool();
  const validParentIds = new Set<string>([parentUid]);

  // Also resolve parent profile document id(s) if linked via `parents.userId`
  const [parentRows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, data FROM app_documents WHERE collection_path = 'parents'`
  );
  for (const r of parentRows) {
    try {
      const d = JSON.parse(r.data);
      if (d.userId === parentUid || d.uid === parentUid) {
        validParentIds.add(String(r.doc_id));
        if (d.id) validParentIds.add(String(d.id));
      }
    } catch {
      // ignore
    }
  }

  const collections = ['parent_student_relations', 'parent_student_links', 'parent_links', 'student_parents'];
  for (const col of collections) {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT tenant_id, data FROM app_documents WHERE collection_path = ?`,
      [col]
    );
    for (const r of rows) {
      try {
        const d = JSON.parse(r.data);
        if (tenantId && r.tenant_id && r.tenant_id !== 'default' && r.tenant_id !== tenantId) continue;
        const pId = String(d.parentId || d.parentUid || '');
        const sId = String(d.studentId || d.studentUid || '');
        if (validParentIds.has(pId) && sId === studentId && d.status !== 'REVOKED') {
          return true;
        }
      } catch {
        // ignore
      }
    }
  }
  return false;
}

export function createLmsRouter(): Router {
  const router = Router();

  // Router-level auth, account status, and multi-tenant membership gate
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

  // 1. TEACHER: List (and auto-provision) official rooms from Waka Kurikulum assignments
  router.get('/teacher/rooms', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const tenantId = String(req.query.tenantId || '').trim();
      const info = await resolveUserInfo(session, tenantId);
      if (!info.isTeacher) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Khusus Guru / Kurikulum.' });
      }

      const activeTenantId = info.tenantId;
      const assignments = await getOfficialTeacherAssignments(info.uid, activeTenantId);
      const pool = getDbPool();
      const now = Date.now();

      // Auto-provision 1 canonical LMS room per assigned (className, subject)
      for (const a of assignments) {
        const roomId = genId('room');
        await pool.query(
          `INSERT IGNORE INTO lms_rooms (id, tenant_id, teacher_id, teacher_name, class_name, subject, title, description, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
          [
            roomId,
            activeTenantId,
            info.uid,
            info.name,
            a.className,
            a.subject,
            `${a.subject} — Kelas ${a.className}`,
            `Ruang Kelas Digital resmi mata pelajaran ${a.subject} untuk Kelas ${a.className}.`,
            now,
            now,
          ]
        );
      }

      // Fetch rooms owned by this teacher (only active rooms matching their official assignments, or all tenant rooms for curriculum/admin viewing own)
      const [roomRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_rooms WHERE tenant_id = ? AND teacher_id = ? AND status = 'active' ORDER BY class_name ASC, subject ASC`,
        [activeTenantId, info.uid]
      );

      // Keep strict RBAC filter: only rooms matching current official assignments (unless curriculum manager created one)
      const assignedSet = new Set(assignments.map((a) => `${norm(a.className)}::${norm(a.subject)}`));
      const scopedRooms = info.isCurriculumManager
        ? roomRows
        : roomRows.filter((r) => assignedSet.has(`${norm(r.class_name)}::${norm(r.subject)}`));

      const enriched = await Promise.all(
        scopedRooms.map(async (r) => {
          const [matCountRows] = await pool.query<RowDataPacket[]>(
            `SELECT COUNT(*) AS cnt FROM lms_materials WHERE tenant_id = ? AND room_id = ?`,
            [activeTenantId, r.id]
          );
          const [assCountRows] = await pool.query<RowDataPacket[]>(
            `SELECT COUNT(*) AS cnt FROM lms_assignments WHERE tenant_id = ? AND room_id = ?`,
            [activeTenantId, r.id]
          );
          const [pendRows] = await pool.query<RowDataPacket[]>(
            `SELECT COUNT(*) AS cnt FROM lms_submissions WHERE tenant_id = ? AND room_id = ? AND status = 'submitted'`,
            [activeTenantId, r.id]
          );
          const students = await getClassStudents(activeTenantId, r.class_name);
          return {
            id: r.id,
            tenantId: r.tenant_id,
            teacherId: r.teacher_id,
            teacherName: r.teacher_name,
            className: r.class_name,
            subject: r.subject,
            title: r.title,
            description: r.description,
            studentCount: students.length,
            materialCount: Number(matCountRows[0]?.cnt || 0),
            assignmentCount: Number(assCountRows[0]?.cnt || 0),
            pendingGradingCount: Number(pendRows[0]?.cnt || 0),
          };
        })
      );

      return res.json({ success: true, rooms: enriched, assignmentCount: assignments.length });
    } catch (err: any) {
      console.error('[lms/teacher/rooms] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat ruang kelas LMS guru.' });
    }
  });

  // 2. STUDENT: Overview of all rooms, materials, and assignments for student's className
  router.get('/student/overview', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const tenantId = String(req.query.tenantId || '').trim();
      const overrideClass = String(req.query.className || '').trim();
      const info = await resolveUserInfo(session, tenantId);
      if (info.isGraduated && !info.isSchoolAdmin) {
        return res.status(403).json({
          success: false,
          code: 'ALUMNI_RESTRICTED',
          error: 'Akun Alumni tidak memiliki akses ke kelas aktif. Gunakan menu Rak Buku Alumni.',
        });
      }

      // Students strictly use their own DB className; school admins in Test Mode may inspect a class via query param
      const effectiveClass = info.isSchoolAdmin && overrideClass ? overrideClass : info.className;
      if (!effectiveClass) {
        return res.json({ success: true, className: '', rooms: [], upcomingAssignments: [], recentMaterials: [] });
      }

      const pool = getDbPool();
      const [roomRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_rooms WHERE tenant_id = ? AND LOWER(TRIM(class_name)) = ? AND status = 'active' ORDER BY subject ASC`,
        [info.tenantId, norm(effectiveClass)]
      );

      const roomIds = roomRows.map((r) => r.id);
      if (roomIds.length === 0) {
        return res.json({ success: true, className: effectiveClass, rooms: [], upcomingAssignments: [], recentMaterials: [] });
      }

      const placeholders = roomIds.map(() => '?').join(',');
      const [matRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_materials WHERE tenant_id = ? AND room_id IN (${placeholders}) AND is_published = 1 ORDER BY created_at DESC`,
        [info.tenantId, ...roomIds]
      );
      const [assRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_assignments WHERE tenant_id = ? AND room_id IN (${placeholders}) AND is_published = 1 ORDER BY COALESCE(due_date, created_at) ASC`,
        [info.tenantId, ...roomIds]
      );
      const [subRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_submissions WHERE tenant_id = ? AND student_id = ? AND room_id IN (${placeholders})`,
        [info.tenantId, info.uid, ...roomIds]
      );
      const [progRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_student_progress WHERE tenant_id = ? AND student_id = ? AND room_id IN (${placeholders})`,
        [info.tenantId, info.uid, ...roomIds]
      );

      const subByAss = new Map<string, any>();
      subRows.forEach((s) => subByAss.set(s.assignment_id, s));
      const readSet = new Set<string>(progRows.map((p) => p.material_id));
      const roomMap = new Map<string, any>();
      roomRows.forEach((r) => roomMap.set(r.id, r));

      const rooms = roomRows.map((r) => {
        const rMats = matRows.filter((m) => m.room_id === r.id);
        const rAss = assRows.filter((a) => a.room_id === r.id);
        const pendingAss = rAss.filter((a) => !subByAss.has(a.id)).length;
        const completedMats = rMats.filter((m) => readSet.has(m.id)).length;
        return {
          id: r.id,
          className: r.class_name,
          subject: r.subject,
          title: r.title,
          teacherName: r.teacher_name || 'Guru Mapel',
          materialCount: rMats.length,
          completedMaterialCount: completedMats,
          assignmentCount: rAss.length,
          pendingAssignmentCount: pendingAss,
        };
      });

      const upcomingAssignments = assRows.map((a) => {
        const sub = subByAss.get(a.id);
        const rm = roomMap.get(a.room_id);
        return {
          id: a.id,
          roomId: a.room_id,
          subject: rm?.subject || '',
          className: rm?.class_name || effectiveClass,
          title: a.title,
          assignmentType: a.assignment_type,
          metadata: safeParseMetadata<LmsAssignmentMetadata>(a.metadata_json),
          dueDate: a.due_date,
          maxScore: a.max_score,
          submissionStatus: sub ? sub.status : 'pending',
          finalScore: sub?.final_score != null ? Number(sub.final_score) : null,
          teacherFeedback: sub?.teacher_feedback || null,
        };
      });

      return res.json({
        success: true,
        className: effectiveClass,
        rooms,
        upcomingAssignments,
        recentMaterials: matRows.slice(0, 10).map((m) => ({
          id: m.id,
          roomId: m.room_id,
          subject: roomMap.get(m.room_id)?.subject || '',
          title: m.title,
          sourceType: m.source_type,
          sourceRefId: m.source_ref_id || null,
          fileUrl: m.file_url,
          pertemuan: m.pertemuan,
          isRead: readSet.has(m.id),
          createdAt: m.created_at,
        })),
      });
    } catch (err: any) {
      console.error('[lms/student/overview] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat kelas digital siswa.' });
    }
  });

  // 3. ROOM DETAIL (Teacher owner / Curriculum / Student in class)
  router.get('/rooms/:roomId/detail', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { roomId } = req.params;
      const tenantId = String(req.query.tenantId || '').trim();
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [roomRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_rooms WHERE id = ? AND tenant_id = ? LIMIT 1`,
        [roomId, info.tenantId]
      );
      if (roomRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Ruang kelas tidak ditemukan.' });
      }
      const room = roomRows[0];

      const isRoomOwner = room.teacher_id === info.uid || info.isCurriculumManager;
      const isClassStudent = !info.isGraduated && info.isStudent && norm(info.className) === norm(room.class_name);
      const forceStudentView = String(req.query.viewAs || '') === 'student' && info.isSchoolAdmin;
      if (!isRoomOwner && !isClassStudent) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Anda tidak terdaftar di ruang kelas ini.' });
      }

      const [matRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_materials WHERE tenant_id = ? AND room_id = ? ${isRoomOwner && !forceStudentView ? '' : 'AND is_published = 1'} ORDER BY created_at DESC`,
        [info.tenantId, roomId]
      );
      const [assRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_assignments WHERE tenant_id = ? AND room_id = ? ${isRoomOwner && !forceStudentView ? '' : 'AND is_published = 1'} ORDER BY created_at DESC`,
        [info.tenantId, roomId]
      );
      const [qCounts] = await pool.query<RowDataPacket[]>(
        `SELECT assignment_id, COUNT(*) AS cnt FROM lms_assignment_questions WHERE tenant_id = ? GROUP BY assignment_id`,
        [info.tenantId]
      );
      const qCountMap = new Map<string, number>();
      qCounts.forEach((q) => qCountMap.set(q.assignment_id, Number(q.cnt || 0)));

      if (isRoomOwner && !forceStudentView) {
        const [subRows] = await pool.query<RowDataPacket[]>(
          `SELECT assignment_id, student_id, status, final_score FROM lms_submissions WHERE tenant_id = ? AND room_id = ?`,
          [info.tenantId, roomId]
        );
        const [progRows] = await pool.query<RowDataPacket[]>(
          `SELECT material_id, student_id FROM lms_student_progress WHERE tenant_id = ? AND room_id = ?`,
          [info.tenantId, roomId]
        );
        const roster = await getClassStudents(info.tenantId, room.class_name);

        const rosterProgress = roster.map((st) => {
          const readCount = progRows.filter((p) => p.student_id === st.uid).length;
          const stSubs = subRows.filter((s) => s.student_id === st.uid);
          const gradedSubs = stSubs.filter((s) => s.final_score != null);
          const avgScore =
            gradedSubs.length > 0
              ? Math.round((gradedSubs.reduce((acc, s) => acc + Number(s.final_score || 0), 0) / gradedSubs.length) * 10) / 10
              : null;
          return {
            ...st,
            materialsRead: readCount,
            totalMaterials: matRows.length,
            assignmentsSubmitted: stSubs.length,
            totalAssignments: assRows.length,
            averageScore: avgScore,
          };
        });

        return res.json({
          success: true,
          roleView: 'teacher',
          room: {
            id: room.id,
            className: room.class_name,
            subject: room.subject,
            title: room.title,
            description: room.description,
            teacherName: room.teacher_name,
          },
          materials: matRows.map((m) => ({
            id: m.id,
            sourceType: m.source_type,
            sourceRefId: m.source_ref_id,
            title: m.title,
            description: m.description,
            fileUrl: m.file_url,
            pertemuan: m.pertemuan,
            readCount: progRows.filter((p) => p.material_id === m.id).length,
            createdAt: m.created_at,
          })),
          assignments: assRows.map((a) => {
            const aSubs = subRows.filter((s) => s.assignment_id === a.id);
            return {
              id: a.id,
              title: a.title,
              description: a.description,
              assignmentType: a.assignment_type,
              metadata: safeParseMetadata<LmsAssignmentMetadata>(a.metadata_json),
              dueDate: a.due_date,
              maxScore: a.max_score,
              questionCount: qCountMap.get(a.id) || 0,
              submittedCount: aSubs.length,
              gradedCount: aSubs.filter((s) => s.status === 'graded').length,
              syncedAssessmentId: a.synced_assessment_id,
              createdAt: a.created_at,
            };
          }),
          roster: rosterProgress,
        });
      }

      // Student view
      const [mySubs] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_submissions WHERE tenant_id = ? AND room_id = ? AND student_id = ?`,
        [info.tenantId, roomId, info.uid]
      );
      const [myProg] = await pool.query<RowDataPacket[]>(
        `SELECT material_id FROM lms_student_progress WHERE tenant_id = ? AND room_id = ? AND student_id = ?`,
        [info.tenantId, roomId, info.uid]
      );
      const readSet = new Set(myProg.map((p) => p.material_id));
      const subMap = new Map<string, any>();
      mySubs.forEach((s) => subMap.set(s.assignment_id, s));

      return res.json({
        success: true,
        roleView: 'student',
        room: {
          id: room.id,
          className: room.class_name,
          subject: room.subject,
          title: room.title,
          description: room.description,
          teacherName: room.teacher_name,
        },
        materials: matRows.map((m) => ({
          id: m.id,
          sourceType: m.source_type,
          sourceRefId: m.source_ref_id || null,
          title: m.title,
          description: m.description,
          fileUrl: m.file_url,
          pertemuan: m.pertemuan,
          isRead: readSet.has(m.id),
          createdAt: m.created_at,
        })),
        assignments: assRows.map((a) => {
          const sub = subMap.get(a.id);
          return {
            id: a.id,
            title: a.title,
            description: a.description,
            assignmentType: a.assignment_type,
            metadata: safeParseMetadata<LmsAssignmentMetadata>(a.metadata_json),
            dueDate: a.due_date,
            maxScore: a.max_score,
            questionCount: qCountMap.get(a.id) || 0,
            mySubmission: sub
              ? {
                  id: sub.id,
                  status: sub.status,
                  metadata: safeParseMetadata<LmsSubmissionMetadata>(sub.metadata_json),
                  finalScore: sub.final_score != null ? Number(sub.final_score) : null,
                  autoScore: Number(sub.auto_score || 0),
                  teacherFeedback: sub.teacher_feedback || '',
                  submittedAt: sub.submitted_at,
                }
              : null,
            createdAt: a.created_at,
          };
        }),
      });
    } catch (err: any) {
      console.error('[lms/rooms/detail] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat detail ruang kelas LMS.' });
    }
  });

  // 4. PUBLISH MATERIAL TO ROOM (Teacher owner / Curriculum)
  router.post('/rooms/:roomId/materials', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { roomId } = req.params;
      const { tenantId, sourceType, sourceRefId, title, description, fileUrl, pertemuan } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [roomRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_rooms WHERE id = ? AND tenant_id = ? LIMIT 1`,
        [roomId, info.tenantId]
      );
      if (roomRows.length === 0) return res.status(404).json({ success: false, error: 'Ruang kelas tidak ditemukan.' });
      const room = roomRows[0];

      if (room.teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Hanya guru pengampu kelas ini yang dapat menambah materi.' });
      }
      if (!String(title || '').trim()) {
        return res.status(400).json({ success: false, error: 'Judul materi wajib diisi.' });
      }

      // Strict domain boundary: RPP is private to teacher/curriculum and must never be published to student LMS
      if (String(sourceType || '') === 'teacher_doc' && sourceRefId) {
        const [docRows] = await pool.query<RowDataPacket[]>(
          `SELECT data FROM app_documents WHERE collection_path = 'teacher_documents' AND doc_id = ? LIMIT 1`,
          [String(sourceRefId)]
        );
        if (docRows.length > 0) {
          try {
            const refDoc = JSON.parse(docRows[0].data);
            const jenisLower = String(refDoc?.jenis || '').trim().toLowerCase();
            if (jenisLower === 'rpp' || jenisLower.includes('modul ajar')) {
              return res.status(403).json({
                success: false,
                error:
                  'Dokumen RPP merupakan domain privat guru dan tidak dapat diterbitkan ke ruang kelas siswa. Pilih LKPD (Versi Siswa) atau Materi Ajar.',
              });
            }
          } catch {
            // ignore malformed JSON
          }
        }
      }

      const id = genId('mat');
      const now = Date.now();
      await pool.query(
        `INSERT INTO lms_materials (id, tenant_id, room_id, teacher_id, source_type, source_ref_id, title, description, file_url, pertemuan, is_published, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [
          id,
          info.tenantId,
          roomId,
          info.uid,
          String(sourceType || 'link'),
          sourceRefId ? String(sourceRefId) : null,
          String(title).trim(),
          description ? String(description).trim() : null,
          fileUrl ? String(fileUrl).trim() : null,
          pertemuan ? String(pertemuan).trim() : null,
          now,
          now,
        ]
      );
      return res.json({ success: true, id });
    } catch (err: any) {
      console.error('[lms/materials POST] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menambahkan materi ke kelas.' });
    }
  });

  // DELETE MATERIAL
  router.delete('/materials/:materialId', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      const { materialId } = req.params;
      const tenantId = String(req.query.tenantId || '').trim();
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_materials WHERE id = ? AND tenant_id = ? LIMIT 1`,
        [materialId, info.tenantId]
      );
      if (rows.length === 0) return res.status(404).json({ success: false, error: 'Materi tidak ditemukan.' });
      if (rows[0].teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Anda tidak berwenang menghapus materi ini.' });
      }

      await pool.query(`DELETE FROM lms_student_progress WHERE material_id = ? AND tenant_id = ?`, [materialId, info.tenantId]);
      await pool.query(`DELETE FROM lms_materials WHERE id = ? AND tenant_id = ?`, [materialId, info.tenantId]);
      return res.json({ success: true });
    } catch (err) {
      console.error('[lms/materials DELETE] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menghapus materi.' });
    }
  });

  // STUDENT MARK MATERIAL READ
  router.post('/materials/:materialId/progress', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      const { materialId } = req.params;
      const { tenantId } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT m.*, r.class_name FROM lms_materials m JOIN lms_rooms r ON r.id = m.room_id WHERE m.id = ? AND m.tenant_id = ? LIMIT 1`,
        [materialId, info.tenantId]
      );
      if (rows.length === 0) return res.status(404).json({ success: false, error: 'Materi tidak ditemukan.' });
      const mat = rows[0];

      if (!info.isSchoolAdmin && !(info.isStudent && !info.isGraduated && norm(info.className) === norm(mat.class_name))) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }

      const now = Date.now();
      await pool.query(
        `INSERT INTO lms_student_progress (id, tenant_id, room_id, material_id, student_id, status, progress_percent, updated_at)
         VALUES (?, ?, ?, ?, ?, 'completed', 100, ?)
         ON DUPLICATE KEY UPDATE status = 'completed', progress_percent = 100, updated_at = VALUES(updated_at)`,
        [genId('prog'), info.tenantId, mat.room_id, materialId, info.uid, now]
      );
      return res.json({ success: true });
    } catch (err) {
      console.error('[lms/materials/progress] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal mencatat progres belajar.' });
    }
  });

  // 5. CREATE ASSIGNMENT / QUIZ (Teacher owner / Curriculum)
  router.post('/rooms/:roomId/assignments', async (req: Request, res: Response) => {
    const conn = await getDbPool().getConnection();
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { roomId } = req.params;
      const { tenantId, title, description, assignmentType, dueDate, maxScore, questions, metadata } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);

      const [roomRows] = await conn.query<RowDataPacket[]>(
        `SELECT * FROM lms_rooms WHERE id = ? AND tenant_id = ? LIMIT 1`,
        [roomId, info.tenantId]
      );
      if (roomRows.length === 0) return res.status(404).json({ success: false, error: 'Ruang kelas tidak ditemukan.' });
      const room = roomRows[0];

      if (room.teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Hanya guru pengampu kelas ini yang dapat membuat tugas/kuis.' });
      }
      if (!String(title || '').trim()) {
        return res.status(400).json({ success: false, error: 'Judul tugas/kuis wajib diisi.' });
      }

      const normalizedMeta = normalizeAssignmentMetadata(metadata);
      const qList = Array.isArray(questions) ? questions : [];
      const rubricSum = Array.isArray(normalizedMeta.rubricCriteria) && normalizedMeta.rubricCriteria.length > 0
        ? normalizedMeta.rubricCriteria.reduce((acc, c) => acc + Math.max(1, Number(c.maxPoints || 0)), 0)
        : 0;
      const computedMax =
        qList.length > 0
          ? qList.reduce((acc: number, q: any) => acc + Math.max(1, Number(q.points || 10)), 0)
          : rubricSum > 0
            ? rubricSum
            : Math.max(1, Number(maxScore || 100));

      const assId = genId('asg');
      const now = Date.now();
      const dueTs = dueDate ? (typeof dueDate === 'number' ? dueDate : Date.parse(String(dueDate)) || null) : null;
      const metaJson = Object.keys(normalizedMeta).length > 0 ? JSON.stringify(normalizedMeta) : null;

      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO lms_assignments (id, tenant_id, room_id, teacher_id, title, description, assignment_type, due_date, max_score, metadata_json, is_published, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [
          assId,
          info.tenantId,
          roomId,
          info.uid,
          String(title).trim(),
          description ? String(description).trim() : null,
          String(assignmentType || (qList.length > 0 ? 'quiz' : 'task')),
          dueTs,
          computedMax,
          metaJson,
          now,
          now,
        ]
      );

      for (let i = 0; i < qList.length; i++) {
        const q = qList[i];
        if (!String(q.prompt || '').trim()) continue;
        await conn.query(
          `INSERT INTO lms_assignment_questions (id, tenant_id, assignment_id, order_index, question_type, prompt, options_json, correct_answer, points)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            genId('q'),
            info.tenantId,
            assId,
            i,
            String(q.questionType || 'multiple_choice'),
            String(q.prompt).trim(),
            Array.isArray(q.options) ? JSON.stringify(q.options) : null,
            q.correctAnswer != null ? String(q.correctAnswer).trim() : null,
            Math.max(1, Number(q.points || 10)),
          ]
        );
      }

      await conn.commit();
      return res.json({ success: true, id: assId, maxScore: computedMax });
    } catch (err: any) {
      try {
        await conn.rollback();
      } catch {}
      console.error('[lms/assignments POST] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal membuat tugas/kuis.' });
    } finally {
      conn.release();
    }
  });

  // 5B. PIKET HANDOVER: Publish substitute task to student LMS room (owned by subject teacher)
  router.post('/piket/publish-handover-task', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const {
        tenantId,
        absenceId,
        absentTeacherId,
        absentTeacherName,
        className,
        subject,
        date,
        taskInstructions,
        notes,
        attachmentUrl,
        attachmentTitle,
        dueDate,
      } = req.body || {};

      const info = await resolveUserInfo(session, tenantId);
      if (!info.isTeacher) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Khusus Guru / Petugas Piket.' });
      }

      const cleanClass = String(className || '').trim();
      const cleanSubject = String(subject || '').trim();
      const cleanInstructions = String(taskInstructions || '').trim();
      if (!cleanClass || !cleanSubject || !cleanInstructions) {
        return res.status(400).json({
          success: false,
          error: 'Kelas, mata pelajaran, dan instruksi tugas wajib diisi untuk dibagikan ke LMS.',
        });
      }

      const pool = getDbPool();
      const activeTenantId = info.tenantId;
      let ownerTeacherId = String(absentTeacherId || '').trim();
      let ownerTeacherName = String(absentTeacherName || '').trim();
      let verifiedAbsence = false;

      // 1. Verify linked teacher_absences handover if absenceId provided
      if (absenceId) {
        const [absRows] = await pool.query<RowDataPacket[]>(
          `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'teacher_absences' AND doc_id = ? LIMIT 1`,
          [String(absenceId)]
        );
        if (absRows.length > 0) {
          try {
            const absData = JSON.parse(absRows[0].data);
            const tenantOk =
              !absData.tenantId ||
              !activeTenantId ||
              activeTenantId === 'default' ||
              absData.tenantId === activeTenantId;
            if (tenantOk && norm(absData.className) === norm(cleanClass) && norm(absData.subject) === norm(cleanSubject)) {
              verifiedAbsence = true;
              if (!ownerTeacherId && absData.teacherId) ownerTeacherId = String(absData.teacherId).trim();
              if (!ownerTeacherName && absData.teacherName) ownerTeacherName = String(absData.teacherName).trim();
            }
          } catch {
            // ignore malformed JSON
          }
        }
      }

      // 2. Resolve canonical subject teacher from official schedules / curriculum_data if needed
      let hasOfficialClassSubject = false;
      const [schedRows] = await pool.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'schedules'`
      );
      for (const r of schedRows) {
        try {
          const d = JSON.parse(r.data);
          const tenantOk = !d.tenantId || !activeTenantId || activeTenantId === 'default' || d.tenantId === activeTenantId;
          if (tenantOk && norm(d.className) === norm(cleanClass) && norm(d.subject) === norm(cleanSubject)) {
            hasOfficialClassSubject = true;
            if (!ownerTeacherId && d.teacherId) ownerTeacherId = String(d.teacherId).trim();
            break;
          }
        } catch {
          // ignore
        }
      }

      let isScheduledPiket = false;
      const [currRows] = await pool.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'curriculum_data'`
      );
      for (const r of currRows) {
        try {
          const d = JSON.parse(r.data);
          if (Array.isArray(d.piketTeachers)) {
            if (d.piketTeachers.some((p: any) => String(p?.teacherId || '') === info.uid)) {
              isScheduledPiket = true;
            }
          }
          if (Array.isArray(d.teachingLoads)) {
            for (const l of d.teachingLoads) {
              if (norm(l.className) === norm(cleanClass) && norm(l.subject) === norm(cleanSubject)) {
                hasOfficialClassSubject = true;
                if (!ownerTeacherId && l.teacherId) ownerTeacherId = String(l.teacherId).trim();
              }
            }
          }
        } catch {
          // ignore
        }
      }

      if (!info.isCurriculumManager && !verifiedAbsence && !isScheduledPiket && !hasOfficialClassSubject) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (RBAC): Kelas/mapel tidak terdaftar di jadwal resmi atau antrean izin guru.',
        });
      }

      if (!ownerTeacherId) ownerTeacherId = info.uid;
      if (!ownerTeacherName) ownerTeacherName = info.name;

      // 3. Find or auto-provision the canonical LMS room owned by the subject teacher
      const [existingRooms] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_rooms
         WHERE tenant_id = ? AND LOWER(TRIM(class_name)) = ? AND LOWER(TRIM(subject)) = ? AND status = 'active'
         ORDER BY (teacher_id = ?) DESC, updated_at DESC
         LIMIT 1`,
        [activeTenantId, norm(cleanClass), norm(cleanSubject), ownerTeacherId]
      );

      const now = Date.now();
      let room = existingRooms[0];
      if (!room) {
        const roomId = genId('room');
        await pool.query(
          `INSERT IGNORE INTO lms_rooms (id, tenant_id, teacher_id, teacher_name, class_name, subject, title, description, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
          [
            roomId,
            activeTenantId,
            ownerTeacherId,
            ownerTeacherName,
            cleanClass,
            cleanSubject,
            `${cleanSubject} — Kelas ${cleanClass}`,
            `Ruang Kelas Digital resmi mata pelajaran ${cleanSubject} untuk Kelas ${cleanClass}.`,
            now,
            now,
          ]
        );
        const [reloaded] = await pool.query<RowDataPacket[]>(
          `SELECT * FROM lms_rooms
           WHERE tenant_id = ? AND LOWER(TRIM(class_name)) = ? AND LOWER(TRIM(subject)) = ? AND status = 'active'
           ORDER BY (teacher_id = ?) DESC, updated_at DESC
           LIMIT 1`,
          [activeTenantId, norm(cleanClass), norm(cleanSubject), ownerTeacherId]
        );
        room = reloaded[0];
      }

      if (!room) {
        return res.status(500).json({ success: false, error: 'Gagal menyiapkan ruang Kelas Digital (LMS).' });
      }

      // 4. Create published assignment owned by room.teacher_id so students see it & subject teacher can grade it
      const assId = genId('asg');
      const cleanDate = String(date || new Date().toISOString().split('T')[0]).trim();
      const cleanAttachUrl = String(attachmentUrl || '').trim();
      const cleanAttachTitle = String(attachmentTitle || 'Lampiran Tugas Piket').trim();
      const descParts = [cleanInstructions];
      if (String(notes || '').trim()) {
        descParts.push(`Catatan Piket: ${String(notes).trim()}`);
      }
      if (cleanAttachUrl) {
        descParts.push(`Lampiran (${cleanAttachTitle}): ${cleanAttachUrl}`);
      }
      descParts.push(`Dibagikan melalui Guru Piket (${info.name}) mewakili ${ownerTeacherName}.`);

      const title = `[Tugas Piket] ${cleanSubject} (${cleanDate})`;
      const dueTs = dueDate ? (typeof dueDate === 'number' ? dueDate : Date.parse(String(dueDate)) || null) : null;

      await pool.query(
        `INSERT INTO lms_assignments (id, tenant_id, room_id, teacher_id, title, description, assignment_type, due_date, max_score, is_published, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'task', ?, 100, 1, ?, ?)`,
        [assId, activeTenantId, room.id, room.teacher_id, title, descParts.join('\n\n'), dueTs, now, now]
      );

      // Optional companion link material when handover includes a file/URL attachment
      if (cleanAttachUrl) {
        const matId = genId('mat');
        await pool.query(
          `INSERT INTO lms_materials (id, tenant_id, room_id, teacher_id, source_type, source_ref_id, title, description, file_url, pertemuan, is_published, created_at)
           VALUES (?, ?, ?, ?, 'link', ?, ?, ?, ?, ?, 1, ?)`,
          [
            matId,
            activeTenantId,
            room.id,
            room.teacher_id,
            absenceId ? String(absenceId) : null,
            `[Lampiran Piket] ${cleanAttachTitle}`,
            `Lampiran tugas titipan ${ownerTeacherName} (${cleanDate}) dibagikan oleh Guru Piket ${info.name}.`,
            cleanAttachUrl,
            '',
            now,
          ]
        );
      }

      return res.json({
        success: true,
        id: assId,
        roomId: room.id,
        roomTitle: room.title,
        ownerTeacherName: room.teacher_name,
      });
    } catch (err: any) {
      console.error('[lms/piket/publish-handover-task POST] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal membagikan tugas titipan piket ke LMS siswa.' });
    }
  });

  // DELETE ASSIGNMENT
  router.delete('/assignments/:assignmentId', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      const { assignmentId } = req.params;
      const tenantId = String(req.query.tenantId || '').trim();
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_assignments WHERE id = ? AND tenant_id = ? LIMIT 1`,
        [assignmentId, info.tenantId]
      );
      if (rows.length === 0) return res.status(404).json({ success: false, error: 'Tugas tidak ditemukan.' });
      if (rows[0].teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }

      const [subs] = await pool.query<RowDataPacket[]>(
        `SELECT id FROM lms_submissions WHERE assignment_id = ? AND tenant_id = ?`,
        [assignmentId, info.tenantId]
      );
      for (const s of subs) {
        await pool.query(`DELETE FROM lms_submission_answers WHERE submission_id = ? AND tenant_id = ?`, [s.id, info.tenantId]);
      }
      await pool.query(`DELETE FROM lms_submissions WHERE assignment_id = ? AND tenant_id = ?`, [assignmentId, info.tenantId]);
      await pool.query(`DELETE FROM lms_assignment_questions WHERE assignment_id = ? AND tenant_id = ?`, [assignmentId, info.tenantId]);
      await pool.query(`DELETE FROM lms_assignments WHERE id = ? AND tenant_id = ?`, [assignmentId, info.tenantId]);
      return res.json({ success: true });
    } catch (err) {
      console.error('[lms/assignments DELETE] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menghapus tugas.' });
    }
  });

  // 6. GET ASSIGNMENT DETAIL + QUESTIONS (Anti-Cheat: strips correct_answer for students until submitted!)
  router.get('/assignments/:assignmentId', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { assignmentId } = req.params;
      const tenantId = String(req.query.tenantId || '').trim();
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [assRows] = await pool.query<RowDataPacket[]>(
        `SELECT a.*, r.class_name, r.subject, r.teacher_id AS room_teacher_id
         FROM lms_assignments a JOIN lms_rooms r ON r.id = a.room_id
         WHERE a.id = ? AND a.tenant_id = ? LIMIT 1`,
        [assignmentId, info.tenantId]
      );
      if (assRows.length === 0) return res.status(404).json({ success: false, error: 'Tugas/kuis tidak ditemukan.' });
      const ass = assRows[0];

      const isOwner = ass.room_teacher_id === info.uid || info.isCurriculumManager;
      const isClassStudent = !info.isGraduated && info.isStudent && norm(info.className) === norm(ass.class_name);
      const forceStudentView = String(req.query.viewAs || '') === 'student' && info.isSchoolAdmin;
      if (!isOwner && !isClassStudent) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Tugas ini bukan untuk kelas Anda.' });
      }

      const [qRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_assignment_questions WHERE assignment_id = ? AND tenant_id = ? ORDER BY order_index ASC`,
        [assignmentId, info.tenantId]
      );

      let mySubmission: any = null;
      let myAnswers: any[] = [];
      if (!isOwner || isClassStudent || forceStudentView) {
        const [subRows] = await pool.query<RowDataPacket[]>(
          `SELECT * FROM lms_submissions WHERE assignment_id = ? AND student_id = ? AND tenant_id = ? LIMIT 1`,
          [assignmentId, info.uid, info.tenantId]
        );
        if (subRows.length > 0) {
          mySubmission = subRows[0];
          const [ansRows] = await pool.query<RowDataPacket[]>(
            `SELECT * FROM lms_submission_answers WHERE submission_id = ? AND tenant_id = ?`,
            [mySubmission.id, info.tenantId]
          );
          myAnswers = ansRows;
        }
      }

      const revealAnswerKey = (isOwner && !forceStudentView) || (mySubmission && mySubmission.status === 'graded');
      const questions = qRows.map((q) => {
        let options: string[] = [];
        try {
          if (q.options_json) options = JSON.parse(q.options_json);
        } catch {}
        return {
          id: q.id,
          orderIndex: q.order_index,
          questionType: q.question_type,
          prompt: q.prompt,
          options,
          points: Number(q.points || 10),
          ...(revealAnswerKey ? { correctAnswer: q.correct_answer } : {}),
        };
      });

      return res.json({
        success: true,
        assignment: {
          id: ass.id,
          roomId: ass.room_id,
          className: ass.class_name,
          subject: ass.subject,
          title: ass.title,
          description: ass.description,
          assignmentType: ass.assignment_type,
          metadata: safeParseMetadata<LmsAssignmentMetadata>(ass.metadata_json),
          dueDate: ass.due_date,
          maxScore: Number(ass.max_score || 100),
          syncedAssessmentId: ass.synced_assessment_id,
        },
        questions,
        mySubmission: mySubmission
          ? {
              id: mySubmission.id,
              status: mySubmission.status,
              textResponse: mySubmission.text_response,
              attachmentUrl: mySubmission.attachment_url,
              metadata: safeParseMetadata<LmsSubmissionMetadata>(mySubmission.metadata_json),
              autoScore: Number(mySubmission.auto_score || 0),
              finalScore: mySubmission.final_score != null ? Number(mySubmission.final_score) : null,
              maxScore: Number(mySubmission.max_score || ass.max_score || 100),
              teacherFeedback: mySubmission.teacher_feedback || '',
              submittedAt: mySubmission.submitted_at,
              gradedAt: mySubmission.graded_at,
              answers: myAnswers.map((a) => ({
                questionId: a.question_id,
                answerText: a.answer_text,
                isCorrect: a.is_correct === null ? null : Boolean(a.is_correct),
                earnedPoints: Number(a.earned_points || 0),
              })),
            }
          : null,
      });
    } catch (err) {
      console.error('[lms/assignments GET] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat detail tugas/kuis.' });
    }
  });

  // 7. STUDENT SUBMIT ASSIGNMENT / QUIZ (Server-side Auto-Grading for MC/Short Answer!)
  router.post('/assignments/:assignmentId/submit', async (req: Request, res: Response) => {
    const conn = await getDbPool().getConnection();
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { assignmentId } = req.params;
      const { tenantId, textResponse, attachmentUrl, answers, submissionMetadata } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);

      const [assRows] = await conn.query<RowDataPacket[]>(
        `SELECT a.*, r.class_name, r.subject, r.teacher_id AS room_teacher_id
         FROM lms_assignments a JOIN lms_rooms r ON r.id = a.room_id
         WHERE a.id = ? AND a.tenant_id = ? LIMIT 1`,
        [assignmentId, info.tenantId]
      );
      if (assRows.length === 0) return res.status(404).json({ success: false, error: 'Tugas tidak ditemukan.' });
      const ass = assRows[0];
      const assMeta = safeParseMetadata<LmsAssignmentMetadata>(ass.metadata_json);
      const isOfflinePhysical = assMeta.submissionMode === 'offline_class';

      const isAllowedStudent = !info.isGraduated && info.isStudent && norm(info.className) === norm(ass.class_name);
      if (!isAllowedStudent && !info.isSchoolAdmin) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (RBAC): Hanya siswa anggota kelas ini yang dapat mengumpulkan tugas.',
        });
      }

      // Check existing submission (cannot overwrite once graded)
      const [existingSubs] = await conn.query<RowDataPacket[]>(
        `SELECT * FROM lms_submissions WHERE assignment_id = ? AND student_id = ? AND tenant_id = ? LIMIT 1`,
        [assignmentId, info.uid, info.tenantId]
      );
      if (existingSubs.length > 0 && existingSubs[0].status === 'graded') {
        return res.status(400).json({ success: false, error: 'Tugas ini sudah dinilai oleh guru dan tidak dapat diubah lagi.' });
      }

      const [qRows] = await conn.query<RowDataPacket[]>(
        `SELECT * FROM lms_assignment_questions WHERE assignment_id = ? AND tenant_id = ? ORDER BY order_index ASC`,
        [assignmentId, info.tenantId]
      );

      // Enforce Google Drive link policy (zero student media upload on server disk!)
      const linkCheck = validateStudentSubmissionLinks({
        assignmentType: String(ass.assignment_type || 'task'),
        metadata: assMeta,
        attachmentUrl,
        videoLinkUrl: submissionMetadata?.videoLinkUrl,
        textResponse,
        hasQuestions: qRows.length > 0,
      });
      if (!linkCheck.ok) {
        return res.status(400).json({ success: false, error: linkCheck.error });
      }

      const existingMeta = existingSubs.length > 0
        ? safeParseMetadata<LmsSubmissionMetadata>(existingSubs[0].metadata_json)
        : {};
      const cleanSubMeta: LmsSubmissionMetadata = {};
      if (typeof submissionMetadata?.videoLinkUrl === 'string' && submissionMetadata.videoLinkUrl.trim()) {
        cleanSubMeta.videoLinkUrl = submissionMetadata.videoLinkUrl.trim().slice(0, 1000);
      }
      if (typeof submissionMetadata?.groupMembers === 'string' && submissionMetadata.groupMembers.trim()) {
        cleanSubMeta.groupMembers = submissionMetadata.groupMembers.trim().slice(0, 500);
      }
      if (typeof submissionMetadata?.reflectionNote === 'string' && submissionMetadata.reflectionNote.trim()) {
        cleanSubMeta.reflectionNote = submissionMetadata.reflectionNote.trim().slice(0, 2000);
      }

      const now = Date.now();
      const dueDateMs = ass.due_date != null && Number(ass.due_date) > 0 ? Number(ass.due_date) : null;
      const effectiveSubmittedAt =
        existingSubs.length > 0 &&
        existingMeta.physicalVerification !== 'rejected' &&
        Number(existingSubs[0].submitted_at || 0) > 0
          ? Number(existingSubs[0].submitted_at)
          : now;

      let digitalTimeliness: ReturnType<typeof computeLmsTaskTimelinessPoints> | null = null;
      if (isOfflinePhysical) {
        // Lock timestamp & wait for teacher's 1-click verification before awarding points (anti-cheat)
        cleanSubMeta.physicalVerification =
          existingMeta.physicalVerification === 'confirmed' ? 'confirmed' : 'pending_teacher_check';
        if (existingMeta.physicalVerification === 'confirmed') {
          cleanSubMeta.verifiedBy = existingMeta.verifiedBy;
          cleanSubMeta.verifiedAt = existingMeta.verifiedAt;
          cleanSubMeta.disciplinePointsAwarded = existingMeta.disciplinePointsAwarded;
          cleanSubMeta.disciplineTimeliness = existingMeta.disciplineTimeliness;
        }
      } else {
        digitalTimeliness = computeLmsTaskTimelinessPoints({
          submittedAt: effectiveSubmittedAt,
          dueDate: dueDateMs,
        });
        cleanSubMeta.disciplinePointsAwarded = digitalTimeliness.points;
        cleanSubMeta.disciplineTimeliness = digitalTimeliness.subCode;
      }

      const subMetaJson = Object.keys(cleanSubMeta).length > 0 ? JSON.stringify(cleanSubMeta) : null;

      const ansMap = new Map<string, string>();
      if (Array.isArray(answers)) {
        for (const a of answers) {
          if (a?.questionId) ansMap.set(String(a.questionId), String(a.answerText ?? ''));
        }
      }

      let autoScore = 0;
      let hasManualQuestion = qRows.length === 0; // pure task without questions requires teacher grading
      const computedAnswers: { questionId: string; answerText: string; isCorrect: number | null; earnedPoints: number }[] = [];

      for (const q of qRows) {
        const studentAns = (ansMap.get(q.id) || '').trim();
        const qPoints = Number(q.points || 10);
        if (q.question_type === 'multiple_choice' || q.question_type === 'short_answer') {
          const correct = String(q.correct_answer || '').trim();
          const matched = Boolean(correct) && norm(studentAns) === norm(correct);
          const pts = matched ? qPoints : 0;
          autoScore += pts;
          computedAnswers.push({ questionId: q.id, answerText: studentAns, isCorrect: matched ? 1 : 0, earnedPoints: pts });
        } else {
          hasManualQuestion = true;
          computedAnswers.push({ questionId: q.id, answerText: studentAns, isCorrect: null, earnedPoints: 0 });
        }
      }

      const status = hasManualQuestion ? 'submitted' : 'graded';
      const finalScore = hasManualQuestion ? null : autoScore;
      const subId = existingSubs.length > 0 ? existingSubs[0].id : genId('sub');

      await conn.beginTransaction();
      if (existingSubs.length > 0) {
        await conn.query(
          `UPDATE lms_submissions
           SET status = ?, text_response = ?, attachment_url = ?, metadata_json = ?, auto_score = ?, final_score = ?, max_score = ?, submitted_at = ?, graded_at = ?
           WHERE id = ?`,
          [
            status,
            textResponse ? String(textResponse).trim() : null,
            attachmentUrl ? String(attachmentUrl).trim() : null,
            subMetaJson,
            autoScore,
            finalScore,
            Number(ass.max_score || 100),
            effectiveSubmittedAt,
            hasManualQuestion ? null : now,
            subId,
          ]
        );
        await conn.query(`DELETE FROM lms_submission_answers WHERE submission_id = ?`, [subId]);
      } else {
        await conn.query(
          `INSERT INTO lms_submissions (id, tenant_id, assignment_id, room_id, student_id, student_name, status, text_response, attachment_url, metadata_json, auto_score, final_score, max_score, submitted_at, graded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            subId,
            info.tenantId,
            assignmentId,
            ass.room_id,
            info.uid,
            info.name,
            status,
            textResponse ? String(textResponse).trim() : null,
            attachmentUrl ? String(attachmentUrl).trim() : null,
            subMetaJson,
            autoScore,
            finalScore,
            Number(ass.max_score || 100),
            effectiveSubmittedAt,
            hasManualQuestion ? null : now,
          ]
        );
      }

      for (const a of computedAnswers) {
        await conn.query(
          `INSERT INTO lms_submission_answers (id, tenant_id, submission_id, question_id, answer_text, is_correct, earned_points)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [genId('ans'), info.tenantId, subId, a.questionId, a.answerText, a.isCorrect, a.earnedPoints]
        );
      }

      await conn.commit();

      if (isOfflinePhysical && cleanSubMeta.physicalVerification === 'pending_teacher_check' && ass.room_teacher_id) {
        void dispatchNotificationsToUsers({
          tenantId: info.tenantId,
          userIds: [String(ass.room_teacher_id)],
          excludeUserId: info.uid,
          category: 'lms_physical_claim',
          tier: 'soft',
          title: `Laporan Kumpul LKS/Fisik — ${ass.class_name}`,
          body: `${info.name} melaporkan telah mengumpulkan "${ass.title}" (${ass.subject}). Silakan cek tumpukan buku & konfirmasi 1-klik di Kelas Digital.`,
          deepLink: '/app',
        }).catch(() => {});
      } else if (!isOfflinePhysical && digitalTimeliness && info.isStudent) {
        await upsertDisciplinePointLog({
          id: buildLmsTaskPointLogId(assignmentId, info.uid),
          tenantId: info.tenantId,
          studentUid: info.uid,
          studentName: info.name,
          className: String(ass.class_name || info.className || ''),
          sourceType: 'lms_task',
          sourceRefId: assignmentId,
          subCode: digitalTimeliness.subCode,
          subject: String(ass.subject || ''),
          label: `${digitalTimeliness.label} — ${ass.title}`,
          points: digitalTimeliness.points,
          maxPossiblePoints: digitalTimeliness.maxPossiblePoints,
          actorUid: info.uid,
          actorName: info.name,
          eventTimestampMs: effectiveSubmittedAt,
        }).catch((e) => console.warn('[lms/submit] discipline points sync skipped:', e));
      }

      return res.json({
        success: true,
        submissionId: subId,
        status,
        autoScore,
        finalScore,
        maxScore: Number(ass.max_score || 100),
        physicalVerification: cleanSubMeta.physicalVerification || null,
        disciplinePointsAwarded: digitalTimeliness ? digitalTimeliness.points : 0,
        disciplineTimeliness: digitalTimeliness ? digitalTimeliness.subCode : null,
      });
    } catch (err) {
      try {
        await conn.rollback();
      } catch {}
      console.error('[lms/assignments/submit] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal mengumpulkan tugas/kuis.' });
    } finally {
      conn.release();
    }
  });

  // 8. TEACHER: LIST SUBMISSIONS FOR AN ASSIGNMENT
  router.get('/assignments/:assignmentId/submissions', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      const { assignmentId } = req.params;
      const tenantId = String(req.query.tenantId || '').trim();
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [assRows] = await pool.query<RowDataPacket[]>(
        `SELECT a.*, r.teacher_id AS room_teacher_id, r.class_name, r.subject
         FROM lms_assignments a JOIN lms_rooms r ON r.id = a.room_id
         WHERE a.id = ? AND a.tenant_id = ? LIMIT 1`,
        [assignmentId, info.tenantId]
      );
      if (assRows.length === 0) return res.status(404).json({ success: false, error: 'Tugas tidak ditemukan.' });
      const ass = assRows[0];

      if (ass.room_teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Khusus guru pengampu.' });
      }

      const [subRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_submissions WHERE assignment_id = ? AND tenant_id = ? ORDER BY submitted_at DESC`,
        [assignmentId, info.tenantId]
      );
      const [qRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_assignment_questions WHERE assignment_id = ? AND tenant_id = ? ORDER BY order_index ASC`,
        [assignmentId, info.tenantId]
      );

      const submissions = await Promise.all(
        subRows.map(async (s) => {
          const [ansRows] = await pool.query<RowDataPacket[]>(
            `SELECT * FROM lms_submission_answers WHERE submission_id = ? AND tenant_id = ?`,
            [s.id, info.tenantId]
          );
          return {
            id: s.id,
            studentId: s.student_id,
            studentName: s.student_name || 'Siswa',
            status: s.status,
            textResponse: s.text_response || '',
            attachmentUrl: s.attachment_url || '',
            metadata: safeParseMetadata<LmsSubmissionMetadata>(s.metadata_json),
            autoScore: Number(s.auto_score || 0),
            manualScore: s.manual_score != null ? Number(s.manual_score) : null,
            finalScore: s.final_score != null ? Number(s.final_score) : null,
            maxScore: Number(s.max_score || ass.max_score || 100),
            teacherFeedback: s.teacher_feedback || '',
            submittedAt: s.submitted_at,
            gradedAt: s.graded_at,
            answers: ansRows.map((a) => ({
              questionId: a.question_id,
              answerText: a.answer_text || '',
              isCorrect: a.is_correct === null ? null : Boolean(a.is_correct),
              earnedPoints: Number(a.earned_points || 0),
            })),
          };
        })
      );

      const classRoster = await getClassStudents(info.tenantId, ass.class_name);

      return res.json({
        success: true,
        assignment: {
          id: ass.id,
          title: ass.title,
          assignmentType: ass.assignment_type,
          metadata: safeParseMetadata<LmsAssignmentMetadata>(ass.metadata_json),
          className: ass.class_name,
          subject: ass.subject,
          dueDate: ass.due_date != null ? Number(ass.due_date) : null,
          maxScore: Number(ass.max_score || 100),
          syncedAssessmentId: ass.synced_assessment_id,
        },
        questions: qRows.map((q) => ({
          id: q.id,
          prompt: q.prompt,
          questionType: q.question_type,
          correctAnswer: q.correct_answer,
          points: Number(q.points || 10),
        })),
        submissions,
        roster: classRoster,
      });
    } catch (err) {
      console.error('[lms/submissions GET] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat daftar pengumpulan siswa.' });
    }
  });

  // 8b. TEACHER: 1-CLICK VERIFY OR REJECT PHYSICAL / ORAL LKS SUBMISSIONS (AWARDS/REVOKES DISCIPLINE POINTS)
  router.post('/assignments/:assignmentId/verify-physical', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      const { assignmentId } = req.params;
      const { tenantId, action, studentIds, note } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [assRows] = await pool.query<RowDataPacket[]>(
        `SELECT a.*, r.teacher_id AS room_teacher_id, r.class_name, r.subject
         FROM lms_assignments a JOIN lms_rooms r ON r.id = a.room_id
         WHERE a.id = ? AND a.tenant_id = ? LIMIT 1`,
        [assignmentId, info.tenantId]
      );
      if (assRows.length === 0) return res.status(404).json({ success: false, error: 'Tugas tidak ditemukan.' });
      const ass = assRows[0];

      if (ass.room_teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (RBAC): Hanya guru pengampu yang dapat memverifikasi pengumpulan fisik.',
        });
      }

      const safeAction = action === 'reject' ? 'reject' : 'confirm';
      const ids = Array.isArray(studentIds)
        ? Array.from(new Set(studentIds.map((id: any) => String(id || '').trim()).filter(Boolean)))
        : [];
      if (ids.length === 0) {
        return res.status(400).json({ success: false, error: 'Pilih minimal 1 siswa untuk diverifikasi.' });
      }

      const roster = await getClassStudents(info.tenantId, ass.class_name);
      const rosterMap = new Map(roster.map((st) => [st.uid, st]));
      const dueDateMs = ass.due_date != null && Number(ass.due_date) > 0 ? Number(ass.due_date) : null;
      const now = Date.now();
      let processedCount = 0;

      for (const studentUid of ids) {
        // Strictly restrict physical verification to students enrolled in this assignment's class & tenant
        const rosterStudent = rosterMap.get(studentUid);
        if (!rosterStudent) continue;

        const [existingSubs] = await pool.query<RowDataPacket[]>(
          `SELECT * FROM lms_submissions WHERE assignment_id = ? AND student_id = ? AND tenant_id = ? LIMIT 1`,
          [assignmentId, studentUid, info.tenantId]
        );
        const studentName = String(existingSubs[0]?.student_name || rosterStudent?.name || 'Siswa');

        if (safeAction === 'confirm') {
          const lockedSubmittedAt =
            existingSubs.length > 0 && Number(existingSubs[0].submitted_at || 0) > 0
              ? Number(existingSubs[0].submitted_at)
              : now;
          const timeliness = computeLmsTaskTimelinessPoints({
            submittedAt: lockedSubmittedAt,
            dueDate: dueDateMs,
          });
          const nextMeta: LmsSubmissionMetadata = {
            ...(existingSubs.length > 0
              ? safeParseMetadata<LmsSubmissionMetadata>(existingSubs[0].metadata_json)
              : {}),
            physicalVerification: 'confirmed',
            verifiedBy: info.name,
            verifiedAt: now,
            disciplinePointsAwarded: timeliness.points,
            disciplineTimeliness: timeliness.subCode,
          };

          if (existingSubs.length > 0) {
            const keepStatus = existingSubs[0].status === 'graded' ? 'graded' : 'submitted';
            await pool.query(
              `UPDATE lms_submissions SET status = ?, metadata_json = ? WHERE id = ?`,
              [keepStatus, JSON.stringify(nextMeta), existingSubs[0].id]
            );
          } else {
            await pool.query(
              `INSERT INTO lms_submissions (id, tenant_id, assignment_id, room_id, student_id, student_name, status, text_response, metadata_json, auto_score, max_score, submitted_at)
               VALUES (?, ?, ?, ?, ?, ?, 'submitted', ?, ?, 0, ?, ?)`,
              [
                genId('sub'),
                info.tenantId,
                assignmentId,
                ass.room_id,
                studentUid,
                studentName,
                'Dikonfirmasi langsung oleh guru di kelas.',
                JSON.stringify(nextMeta),
                Number(ass.max_score || 100),
                lockedSubmittedAt,
              ]
            );
          }

          await upsertDisciplinePointLog({
            id: buildLmsTaskPointLogId(assignmentId, studentUid),
            tenantId: info.tenantId,
            studentUid,
            studentName,
            className: String(ass.class_name || ''),
            sourceType: 'lms_task',
            sourceRefId: assignmentId,
            subCode: timeliness.subCode,
            subject: String(ass.subject || ''),
            label: `${timeliness.label} (LKS/Fisik) — ${ass.title}`,
            note: `Dikonfirmasi oleh ${info.name}`,
            points: timeliness.points,
            maxPossiblePoints: timeliness.maxPossiblePoints,
            actorUid: info.uid,
            actorName: info.name,
            eventTimestampMs: lockedSubmittedAt,
          });

          void dispatchNotificationsToUsers({
            tenantId: info.tenantId,
            userIds: [studentUid],
            category: 'discipline_reward',
            tier: 'soft',
            title: `Tugas Fisik Diterima (+${timeliness.points} Poin)`,
            body: `${info.name} mengonfirmasi pengumpulan "${ass.title}" (${timeliness.label}).`,
            deepLink: '/app',
          }).catch(() => {});

          processedCount++;
        } else {
          // Reject claim ("Buku/LKS belum diterima")
          if (existingSubs.length > 0) {
            const nextMeta: LmsSubmissionMetadata = {
              ...safeParseMetadata<LmsSubmissionMetadata>(existingSubs[0].metadata_json),
              physicalVerification: 'rejected',
              verifiedBy: info.name,
              verifiedAt: now,
              disciplinePointsAwarded: 0,
            };
            const rejectNote = String(
              note || 'Buku/LKS belum ditemukan di meja guru. Silakan serahkan ke guru lalu laporkan ulang.'
            )
              .trim()
              .slice(0, 400);
            await pool.query(
              `UPDATE lms_submissions SET status = 'returned', teacher_feedback = ?, metadata_json = ? WHERE id = ?`,
              [rejectNote, JSON.stringify(nextMeta), existingSubs[0].id]
            );
          }
          await deleteDisciplinePointLog(
            info.tenantId,
            buildLmsTaskPointLogId(assignmentId, studentUid),
            studentUid
          );
          void dispatchNotificationsToUsers({
            tenantId: info.tenantId,
            userIds: [studentUid],
            category: 'lms_physical_claim',
            tier: 'soft',
            title: `Tugas Fisik Belum Diterima — ${ass.subject}`,
            body: `${info.name}: "${ass.title}" belum diterima di meja guru. Silakan serahkan bukunya lalu laporkan ulang.`,
            deepLink: '/app',
          }).catch(() => {});
          processedCount++;
        }
      }

      return res.json({
        success: true,
        action: safeAction,
        processedCount,
        message:
          safeAction === 'confirm'
            ? `${processedCount} pengumpulan fisik dikonfirmasi & poin disiplin otomatis dicairkan.`
            : `${processedCount} laporan ditandai belum diterima & siswa telah diberitahu.`,
      });
    } catch (err) {
      console.error('[lms/assignments/verify-physical] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memverifikasi pengumpulan fisik.' });
    }
  });

  // 9. TEACHER: GRADE A SUBMISSION
  router.post('/submissions/:submissionId/grade', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      const { submissionId } = req.params;
      const { tenantId, finalScore, teacherFeedback, rubricScores } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT s.*, r.teacher_id AS room_teacher_id
         FROM lms_submissions s JOIN lms_rooms r ON r.id = s.room_id
         WHERE s.id = ? AND s.tenant_id = ? LIMIT 1`,
        [submissionId, info.tenantId]
      );
      if (rows.length === 0) return res.status(404).json({ success: false, error: 'Pengumpulan tidak ditemukan.' });
      const sub = rows[0];

      if (sub.room_teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Hanya guru pengampu yang dapat menilai.' });
      }

      const maxS = Number(sub.max_score || 100);
      const parsedScore = Math.max(0, Math.min(maxS, Number(finalScore)));
      if (Number.isNaN(parsedScore)) {
        return res.status(400).json({ success: false, error: 'Nilai tidak valid.' });
      }

      const existingMeta = safeParseMetadata<LmsSubmissionMetadata>(sub.metadata_json);
      if (rubricScores && typeof rubricScores === 'object') {
        existingMeta.rubricScores = rubricScores;
      }
      const nextMetaJson = Object.keys(existingMeta).length > 0 ? JSON.stringify(existingMeta) : null;

      const now = Date.now();
      await pool.query(
        `UPDATE lms_submissions
         SET manual_score = ?, final_score = ?, teacher_feedback = ?, metadata_json = ?, status = 'graded', graded_at = ?, graded_by = ?
         WHERE id = ?`,
        [parsedScore, parsedScore, teacherFeedback ? String(teacherFeedback).trim() : null, nextMetaJson, now, info.uid, submissionId]
      );
      return res.json({ success: true, finalScore: parsedScore });
    } catch (err) {
      console.error('[lms/submissions/grade] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyimpan nilai siswa.' });
    }
  });

  // 9b. TEACHER: PROMOTE STANDOUT LMS SUBMISSION TO STUDENT VERIFIED PORTFOLIO
  router.post('/submissions/:submissionId/promote-portfolio', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      const { submissionId } = req.params;
      const { tenantId } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT s.*, a.title AS ass_title, a.assignment_type, r.teacher_id AS room_teacher_id, r.class_name, r.subject
         FROM lms_submissions s
         JOIN lms_assignments a ON a.id = s.assignment_id
         JOIN lms_rooms r ON r.id = s.room_id
         WHERE s.id = ? AND s.tenant_id = ? LIMIT 1`,
        [submissionId, info.tenantId]
      );
      if (rows.length === 0) return res.status(404).json({ success: false, error: 'Pengumpulan tidak ditemukan.' });
      const sub = rows[0];
      if (sub.room_teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }

      const subMeta = safeParseMetadata<LmsSubmissionMetadata>(sub.metadata_json);
      const now = Date.now();
      const [tpRows] = await pool.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'student_talent_profiles' AND doc_id = ? LIMIT 1`,
        [sub.student_id]
      );
      const existingProfile = tpRows.length > 0 ? safeParseMetadata<any>(tpRows[0].data) : {};
      const portfolios: any[] = Array.isArray(existingProfile.portfolios) ? existingProfile.portfolios : [];
      const pfId = `pf_lms_${submissionId}`;
      const newEntry = {
        id: pfId,
        title: `${sub.ass_title} (${sub.subject})`,
        category: sub.assignment_type === 'project' ? 'Proyek PjBL' : 'Karya Tugas LMS',
        level: 'Sekolah',
        year: String(new Date().getFullYear()),
        description:
          subMeta.reflectionNote ||
          sub.teacher_feedback ||
          `Karya unggulan pada mata pelajaran ${sub.subject} (Nilai: ${sub.final_score ?? '-'}/${sub.max_score || 100}).`,
        linkUrl: sub.attachment_url || subMeta.videoLinkUrl || undefined,
        verifiedStatus: 'verified',
        verifiedBy: info.name,
        verifiedAt: now,
      };
      const mergedPortfolios = [newEntry, ...portfolios.filter((p) => p?.id !== pfId)];
      const nextProfile = {
        id: sub.student_id,
        tenantId: info.tenantId,
        studentId: sub.student_id,
        studentName: sub.student_name || existingProfile.studentName || 'Siswa',
        className: sub.class_name || existingProfile.className || '',
        interestClusters: Array.isArray(existingProfile.interestClusters) ? existingProfile.interestClusters : [],
        strengthsNote: existingProfile.strengthsNote || '',
        preferredElectives: Array.isArray(existingProfile.preferredElectives) ? existingProfile.preferredElectives : [],
        careerGoal: existingProfile.careerGoal || 'Masih Eksplorasi Minat',
        careerDetail: existingProfile.careerDetail || '',
        portfolios: mergedPortfolios,
        updatedAt: now,
      };

      await pool.query(
        `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
         VALUES ('student_talent_profiles', ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = VALUES(updated_at)`,
        [sub.student_id, info.tenantId, JSON.stringify(nextProfile), now, now]
      );

      subMeta.promotedToPortfolio = true;
      await pool.query(
        `UPDATE lms_submissions SET metadata_json = ? WHERE id = ?`,
        [JSON.stringify(subMeta), submissionId]
      );

      return res.json({ success: true, portfolioId: pfId, message: 'Karya berhasil ditambahkan ke Portofolio Terverifikasi siswa!' });
    } catch (err) {
      console.error('[lms/submissions/promote-portfolio] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menambahkan ke portofolio siswa.' });
    }
  });

  // 10. TEACHER: 1-CLICK SYNC GRADED LMS SCORES TO EDUOS GRADEBOOK (academic_assessments & academic_grades)
  router.post('/assignments/:assignmentId/sync-grades', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      const { assignmentId } = req.params;
      const { tenantId } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [assRows] = await pool.query<RowDataPacket[]>(
        `SELECT a.*, r.teacher_id AS room_teacher_id, r.class_name, r.subject
         FROM lms_assignments a JOIN lms_rooms r ON r.id = a.room_id
         WHERE a.id = ? AND a.tenant_id = ? LIMIT 1`,
        [assignmentId, info.tenantId]
      );
      if (assRows.length === 0) return res.status(404).json({ success: false, error: 'Tugas tidak ditemukan.' });
      const ass = assRows[0];

      if (ass.room_teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Khusus guru pengampu.' });
      }

      const [gradedSubs] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_submissions WHERE assignment_id = ? AND tenant_id = ? AND status = 'graded' AND final_score IS NOT NULL`,
        [assignmentId, info.tenantId]
      );
      if (gradedSubs.length === 0) {
        return res.status(400).json({ success: false, error: 'Belum ada pengumpulan siswa yang berstatus dinilai (graded).' });
      }

      const now = Date.now();
      const todayStr = new Date().toISOString().slice(0, 10);
      const assessmentId = ass.synced_assessment_id || `lms_ass_${assignmentId}`;
      const maxS = Math.max(1, Number(ass.max_score || 100));

      const assMeta = safeParseMetadata<LmsAssignmentMetadata>(ass.metadata_json);
      const assessmentDoc = {
        id: assessmentId,
        tenantId: info.tenantId,
        teacherId: ass.room_teacher_id,
        className: ass.class_name,
        subject: ass.subject,
        type: ass.assignment_type === 'project' ? 'Proyek (PjBL)' : 'Formatif',
        title: `[LMS] ${ass.title}`,
        date: todayStr,
        source: 'lms',
        lmsAssignmentId: assignmentId,
        ...(assMeta.tpId ? { tpId: assMeta.tpId } : {}),
        ...(assMeta.tpText ? { tpText: assMeta.tpText } : {}),
        ...(assMeta.tpBab ? { tpBab: assMeta.tpBab } : {}),
        ...(assMeta.jpWeight ? { jpWeight: assMeta.jpWeight } : {}),
        createdAt: now,
        updatedAt: now,
      };

      await pool.query(
        `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
         VALUES ('academic_assessments', ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = VALUES(updated_at)`,
        [assessmentId, info.tenantId, JSON.stringify(assessmentDoc), now, now]
      );

      let syncedCount = 0;
      for (const s of gradedSubs) {
        const scaled100 = Math.round((Number(s.final_score) / maxS) * 100);
        const gradeDocId = `${assessmentId}_${s.student_id}`;
        const gradeDoc = {
          id: gradeDocId,
          tenantId: info.tenantId,
          assessmentId,
          studentId: s.student_id,
          studentName: s.student_name || 'Siswa',
          className: ass.class_name,
          subject: ass.subject,
          teacherId: ass.room_teacher_id,
          score: scaled100,
          notes: s.teacher_feedback || `Nilai LMS (${s.final_score}/${maxS})`,
          source: 'lms',
          updatedAt: now,
        };
        await pool.query(
          `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
           VALUES ('academic_grades', ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = VALUES(updated_at)`,
          [gradeDocId, info.tenantId, JSON.stringify(gradeDoc), now, now]
        );
        syncedCount++;
      }

      await pool.query(
        `UPDATE lms_assignments SET synced_assessment_id = ?, updated_at = ? WHERE id = ?`,
        [assessmentId, now, assignmentId]
      );

      return res.json({
        success: true,
        assessmentId,
        syncedCount,
        message: `${syncedCount} nilai siswa berhasil disinkronkan ke Buku Nilai Formatif.`,
      });
    } catch (err) {
      console.error('[lms/sync-grades] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyinkronkan nilai ke Buku Nilai.' });
    }
  });

  // 11. PARENT: CHILD LMS PROGRESS SUMMARY
  router.get('/parent/child-summary', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const tenantId = String(req.query.tenantId || '').trim();
      const studentId = String(req.query.studentId || '').trim();
      if (!studentId) return res.status(400).json({ success: false, error: 'studentId wajib diisi.' });

      const info = await resolveUserInfo(session, tenantId);
      const linked = info.isSchoolAdmin || (info.isParent && (await isParentLinkedToStudent(info.uid, studentId, info.tenantId)));
      if (!linked) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Siswa tidak tertaut pada akun orang tua ini.' });
      }

      const pool = getDbPool();
      const [stuRows] = await pool.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'users' AND doc_id = ? LIMIT 1`,
        [studentId]
      );
      if (stuRows.length === 0) {
        return res.json({ success: true, totalAssignments: 0, submittedCount: 0, pendingCount: 0, gradedAverage: null, upcomingAssignments: [], recentGrades: [] });
      }
      const stu = JSON.parse(stuRows[0].data);
      const stuClass = String(stu.className || '');
      if (!stuClass) {
        return res.json({ success: true, totalAssignments: 0, submittedCount: 0, pendingCount: 0, gradedAverage: null, upcomingAssignments: [], recentGrades: [] });
      }

      const [roomRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_rooms WHERE tenant_id = ? AND LOWER(TRIM(class_name)) = ? AND status = 'active'`,
        [info.tenantId, norm(stuClass)]
      );
      const roomIds = roomRows.map((r) => r.id);
      if (roomIds.length === 0) {
        return res.json({ success: true, totalAssignments: 0, submittedCount: 0, pendingCount: 0, gradedAverage: null, upcomingAssignments: [], recentGrades: [] });
      }

      const placeholders = roomIds.map(() => '?').join(',');
      const [assRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_assignments WHERE tenant_id = ? AND room_id IN (${placeholders}) AND is_published = 1 ORDER BY COALESCE(due_date, created_at) ASC`,
        [info.tenantId, ...roomIds]
      );
      const [subRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_submissions WHERE tenant_id = ? AND student_id = ? AND room_id IN (${placeholders})`,
        [info.tenantId, studentId, ...roomIds]
      );

      const roomMap = new Map<string, any>();
      roomRows.forEach((r) => roomMap.set(r.id, r));
      const subMap = new Map<string, any>();
      subRows.forEach((s) => subMap.set(s.assignment_id, s));

      const graded = subRows.filter((s) => s.status === 'graded' && s.final_score != null);
      const gradedAverage =
        graded.length > 0
          ? Math.round(
              (graded.reduce((acc, s) => acc + (Number(s.final_score) / Math.max(1, Number(s.max_score || 100))) * 100, 0) /
                graded.length) *
                10
            ) / 10
          : null;

      const upcomingAssignments = assRows
        .filter((a) => !subMap.has(a.id))
        .slice(0, 5)
        .map((a) => ({
          id: a.id,
          title: a.title,
          subject: roomMap.get(a.room_id)?.subject || '',
          dueDate: a.due_date,
        }));

      const recentGrades = graded
        .sort((a, b) => Number(b.graded_at || 0) - Number(a.graded_at || 0))
        .slice(0, 5)
        .map((s) => {
          const ass = assRows.find((a) => a.id === s.assignment_id);
          return {
            id: s.id,
            title: ass?.title || 'Tugas LMS',
            subject: roomMap.get(s.room_id)?.subject || '',
            finalScore: Number(s.final_score),
            maxScore: Number(s.max_score || 100),
            teacherFeedback: s.teacher_feedback || '',
            gradedAt: s.graded_at,
          };
        });

      return res.json({
        success: true,
        totalAssignments: assRows.length,
        submittedCount: subRows.length,
        pendingCount: Math.max(0, assRows.length - subRows.length),
        gradedAverage,
        upcomingAssignments,
        recentGrades,
      });
    } catch (err) {
      console.error('[lms/parent/child-summary] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat ringkasan tugas LMS anak.' });
    }
  });

  return router;
}
