import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { RowDataPacket } from 'mysql2';
import { getDbPool } from './db';
import { getSessionUser } from './auth';
import { resolveAuthenticatedTenant } from './aiGateway';
import { dispatchNotificationsToUsers } from './pushService';
import {
  assignPackageCodeForStudent,
  computeExamDurationMinutes,
  generateExamPassword,
  generateExamToken,
  generateParticipantNumber,
  isAuthMethodAllowedForSession,
  normalizeExamCode,
  resolveStudentExamSubject,
  verifyExamToken,
} from '../src/domains/cbt/cbtFoundationUtils';
import { resolveCbtCapabilities } from '../src/domains/cbt/cbtAccessUtils';
import { createCbtQuestionBankRouter } from './cbtQuestionBankApi';
import { createCbtRuntimeRouter } from './cbtRuntimeApi';
import { resolveConfiguredSecret, resolveVerifiedCallerContext, sanitizeStrictTenantId } from './securityContext';
import { createCbtAnalyticsRouter } from './cbtAnalyticsApi';
import { getCachedSessionPackages, invalidateCbtCache } from './cbtCache';
import type {
  CbtAuthMode,
  CbtCapabilities,
  CbtDelegationLevel,
  CbtDelegationRecord,
  CbtDistributionMode,
  CbtExamPackageSummary,
  CbtExamSession,
  CbtParticipantCredential,
  CbtSessionStatus,
  CbtStudentVisibleSession,
} from '../src/domains/cbt/cbtTypes';

const CBT_COOKIE_NAME = 'eduos_cbt_session';
const CBT_COOKIE_TTL_SECONDS = 60 * 60 * 6; // 6 hours max isolated exam session

const CBT_FAILED_BUCKETS = new Map<string, { count: number; resetAt: number }>();
const CBT_RATE_MAX = 10;
const CBT_RATE_WINDOW_MS = 15 * 60 * 1000;

interface CbtSessionCookiePayload {
  tenantId: string;
  studentUid: string;
  participantNumber: string;
  authMethod: 'EXAM_CARD' | 'SSO_TOKEN';
  roomId: string;
  seatNumber: number;
}

function getCbtJwtSecret(): string {
  const base = resolveConfiguredSecret(
    ['SESSION_SECRET', 'JWT_SECRET'],
    'SESSION_SECRET / JWT_SECRET (CBT)'
  );
  return crypto.createHash('sha256').update(`cbt_v1::${base}`).digest('hex');
}

function isSecureRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return proto === 'https';
}

function setCbtSessionCookie(req: Request, res: Response, payload: CbtSessionCookiePayload): void {
  const token = jwt.sign(payload, getCbtJwtSecret(), { expiresIn: CBT_COOKIE_TTL_SECONDS });
  const parts = [
    `${CBT_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${CBT_COOKIE_TTL_SECONDS}`,
  ];
  if (isSecureRequest(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearCbtSessionCookie(req: Request, res: Response): void {
  const parts = [
    `${CBT_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isSecureRequest(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function getCbtSessionPayload(req: Request): CbtSessionCookiePayload | null {
  const cookieHeader = String(req.headers.cookie || '');
  if (!cookieHeader) return null;
  const cookies = cookieHeader.split(';');
  let rawToken = '';
  for (const c of cookies) {
    const idx = c.indexOf('=');
    if (idx <= 0) continue;
    const k = c.slice(0, idx).trim();
    if (k === CBT_COOKIE_NAME) {
      rawToken = decodeURIComponent(c.slice(idx + 1).trim());
      break;
    }
  }
  if (!rawToken) return null;
  try {
    const decoded = jwt.verify(rawToken, getCbtJwtSecret()) as CbtSessionCookiePayload;
    if (!decoded || !decoded.tenantId || !decoded.studentUid) return null;
    return decoded;
  } catch {
    return null;
  }
}

function isRateLimited(key: string): boolean {
  const now = Date.now();
  const entry = CBT_FAILED_BUCKETS.get(key);
  if (!entry || now > entry.resetAt) return false;
  return entry.count >= CBT_RATE_MAX;
}

function recordFailedAttempt(key: string): void {
  const now = Date.now();
  if (CBT_FAILED_BUCKETS.size > 2000) {
    for (const [k, v] of CBT_FAILED_BUCKETS.entries()) {
      if (now > v.resetAt) CBT_FAILED_BUCKETS.delete(k);
    }
  }
  const existing = CBT_FAILED_BUCKETS.get(key);
  if (!existing || now > existing.resetAt) {
    CBT_FAILED_BUCKETS.set(key, { count: 1, resetAt: now + CBT_RATE_WINDOW_MS });
  } else {
    existing.count += 1;
  }
}

function clearFailedAttempts(key: string): void {
  CBT_FAILED_BUCKETS.delete(key);
}

function safeTimingEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (!raw) return fallback;
  if (typeof raw === 'object') return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

async function getCallerSchoolRoles(uid: string, email: string, tenantId: string): Promise<Set<string>> {
  const ctx = await resolveVerifiedCallerContext(
    { uid, email },
    {
      requestedTenantId: tenantId,
      requireTenant: true,
    }
  );
  if (!ctx.ok) return new Set<string>();
  return ctx.roles;
}

function mapDelegationRow(row: RowDataPacket): CbtDelegationRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    userUid: String(row.user_uid),
    userName: String(row.user_name || ''),
    userEmail: String(row.user_email || ''),
    baseRole: String(row.base_role || ''),
    delegationLevel:
      String(row.delegation_level) === 'COMMITTEE' ? 'COMMITTEE' : 'OPERATOR',
    note: row.note ? String(row.note) : null,
    expiresAt: row.expires_at ? Number(row.expires_at) : null,
    isActive: Boolean(row.is_active),
    grantedByUid: String(row.granted_by_uid || ''),
    grantedByName: String(row.granted_by_name || ''),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

async function resolveCallerCbtCapabilities(
  uid: string,
  email: string,
  tenantId: string
): Promise<{ roles: Set<string>; capabilities: CbtCapabilities }> {
  const roles = await getCallerSchoolRoles(uid, email, tenantId);
  const pool = getDbPool();
  const [delRows] = await pool.query<RowDataPacket[]>(
    `SELECT * FROM cbt_delegations WHERE tenant_id = ? AND user_uid = ? AND is_active = 1 LIMIT 1`,
    [tenantId, uid]
  );
  const delRec = delRows.length > 0 ? mapDelegationRow(delRows[0]) : null;
  const capabilities = resolveCbtCapabilities({
    schoolRoles: roles,
    delegation: delRec
      ? {
          delegationLevel: delRec.delegationLevel,
          isActive: delRec.isActive,
          expiresAt: delRec.expiresAt,
        }
      : null,
  });
  return { roles, capabilities };
}

async function writeCbtAuditLog(params: {
  tenantId: string;
  actorUid: string;
  actorName: string;
  action: string;
  detail: string;
}): Promise<void> {
  try {
    const pool = getDbPool();
    const now = Date.now();
    const auditId = `cbt_aud_${now}_${crypto.randomBytes(3).toString('hex')}`;
    const doc = {
      id: auditId,
      tenantId: params.tenantId,
      action: params.action,
      detail: params.detail,
      user: params.actorName,
      actorUid: params.actorUid,
      time: new Date(now).toISOString(),
      timestamp: now,
      status: 'Success',
    };
    await pool.query(
      `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['audit_logs', auditId, params.tenantId, JSON.stringify(doc), now, now]
    );
  } catch (err: any) {
    console.warn('[cbt/audit] Audit log write skipped:', err?.message || err);
  }
}

async function resolvePublicTenant(rawTenantId?: unknown, rawDomain?: unknown): Promise<{
  tenantId: string;
  schoolName: string;
  schoolLogoUrl: string;
} | null> {
  const pool = getDbPool();
  const cleanTid = String(rawTenantId || '').trim();
  const cleanDom = String(rawDomain || '').trim().toLowerCase();

  let tenantId = cleanTid;
  let schoolName = '';
  let schoolLogoUrl = '/logo.png';

  const [tenantRows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, data FROM app_documents WHERE collection_path = 'tenants' ORDER BY created_at ASC`
  );

  if (!tenantId && cleanDom) {
    const [pubRows] = await pool.query<RowDataPacket[]>(
      `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'tenant_public_profiles'`
    );
    for (const r of pubRows) {
      const p = safeJsonParse<Record<string, any>>(r.data, {});
      const sub = String(p.subdomain || p.slug || '').toLowerCase();
      const custom = String(p.customDomain || '').toLowerCase().replace(/^www\./, '');
      if (sub === cleanDom || custom === cleanDom || String(r.doc_id).toLowerCase() === cleanDom) {
        tenantId = String(p.tenantId || r.tenant_id || r.doc_id);
        schoolName = String(p.schoolName || p.name || '');
        schoolLogoUrl = String(p.logoUrl || '/logo.png');
        break;
      }
    }
  }

  if (!tenantId && tenantRows.length > 0) {
    tenantId = String(tenantRows[0].doc_id);
  }
  if (!tenantId) return null;

  for (const r of tenantRows) {
    if (String(r.doc_id) === tenantId) {
      const t = safeJsonParse<Record<string, any>>(r.data, {});
      schoolName = schoolName || String(t.name || t.schoolName || tenantId);
      schoolLogoUrl = schoolLogoUrl && schoolLogoUrl !== '/logo.png' ? schoolLogoUrl : String(t.logoUrl || '/logo.png');
      break;
    }
  }

  // Enrich from school_profiles if available
  const [spRows] = await pool.query<RowDataPacket[]>(
    `SELECT data FROM app_documents WHERE collection_path = 'school_profiles' AND doc_id = ? LIMIT 1`,
    [tenantId]
  );
  if (spRows.length > 0) {
    const sp = safeJsonParse<Record<string, any>>(spRows[0].data, {});
    schoolName = String(sp.schoolName || sp.name || schoolName || tenantId);
    if (sp.logoUrl || sp.logo) schoolLogoUrl = String(sp.logoUrl || sp.logo);
  }

  return {
    tenantId,
    schoolName: schoolName || 'Portal Ujian Sekolah',
    schoolLogoUrl: schoolLogoUrl || '/logo.png',
  };
}

function mapSessionRow(row: RowDataPacket, packages: CbtExamPackageSummary[] = []): CbtExamSession {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    examScheduleId: row.exam_schedule_id ? String(row.exam_schedule_id) : null,
    title: String(row.title || ''),
    subject: String(row.subject || ''),
    subjectsMapping: safeJsonParse<Record<string, string> | null>(row.subjects_mapping_json, null),
    classScope: String(row.class_scope || ''),
    roomId: row.room_id ? String(row.room_id) : null,
    roomName: row.room_name ? String(row.room_name) : null,
    supervisorUid: row.supervisor_uid ? String(row.supervisor_uid) : null,
    supervisorName: row.supervisor_name ? String(row.supervisor_name) : null,
    examDate: String(row.exam_date || ''),
    startTime: String(row.start_time || ''),
    endTime: String(row.end_time || ''),
    durationMinutes: Number(row.duration_minutes || 90),
    authMode: (['EXAM_CARD', 'SSO_TOKEN', 'HYBRID'].includes(String(row.auth_mode))
      ? String(row.auth_mode)
      : 'EXAM_CARD') as CbtAuthMode,
    activeToken: String(row.active_token || ''),
    tokenIntervalMinutes: Number(row.token_interval_minutes || 10),
    tokenUpdatedAt: row.token_updated_at ? Number(row.token_updated_at) : null,
    tokenExpiresAt: row.token_expires_at ? Number(row.token_expires_at) : null,
    packageDistributionMode:
      String(row.package_distribution_mode) === 'balanced_random'
        ? 'balanced_random'
        : 'seat_alternate',
    shuffleQuestions: Boolean(row.shuffle_questions),
    shuffleOptions: Boolean(row.shuffle_options),
    pinEssayLast: Boolean(row.pin_essay_last),
    requireExambro: Boolean(row.require_exambro),
    showScoreAfterSubmit: Boolean(row.show_score_after_submit),
    minMinutesBeforeFinish: Number(row.min_minutes_before_finish ?? 15),
    lockAfterViolations: Number(row.lock_after_violations ?? 1),
    maxTotalViolations: Number(row.max_total_violations ?? 3),
    academicYear: String(row.academic_year || ''),
    semester: String(row.semester || ''),
    status: (['DRAFT', 'READY', 'ACTIVE', 'CLOSED'].includes(String(row.status))
      ? String(row.status)
      : 'DRAFT') as CbtSessionStatus,
    packages,
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

function mapCredentialRow(row: RowDataPacket): CbtParticipantCredential {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    studentUid: String(row.student_uid),
    studentName: String(row.student_name || ''),
    nisn: String(row.nisn || ''),
    className: String(row.class_name || ''),
    photoUrl: row.photo_url ? String(row.photo_url) : undefined,
    roomId: String(row.room_id || ''),
    roomName: String(row.room_name || ''),
    seatNumber: Number(row.seat_number || 0),
    participantNumber: String(row.participant_number || ''),
    examPassword: String(row.exam_password || ''),
    academicYear: String(row.academic_year || ''),
    semester: String(row.semester || ''),
    isActive: Boolean(row.is_active),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

export function createCbtRouter(): Router {
  const router = Router();

  // Phase 2: Living Item Bank, Versioning, BYOK AI Generator & Multi-Package Studio
  router.use('/bank', createCbtQuestionBankRouter());

  // Phase 3: Student Exam Runtime, Hard Proctoring & Live Proctor Room
  router.use(
    '/',
    createCbtRuntimeRouter({
      getCbtSessionPayload,
      resolveCallerCbtCapabilities,
      writeCbtAuditLog,
    })
  );

  // Phase 4: Layer 1 CTT Psychometrics, Layer 2 AI Item Curator, Essay Grading & E-Raport Sync
  router.use(
    '/analytics',
    createCbtAnalyticsRouter({
      resolveCallerCbtCapabilities,
      writeCbtAuditLog,
    })
  );

  // =========================================================================
  // 1. PUBLIC PORTAL INFO (Safe, zero-secret metadata for /ujian shell)
  // =========================================================================
  router.get('/public/portal-info', async (req: Request, res: Response) => {
    try {
      const resolved = await resolvePublicTenant(req.query.tenantId, req.query.domain);
      if (!resolved) {
        return res.status(404).json({ success: false, error: 'Sekolah tidak ditemukan.' });
      }
      const pool = getDbPool();
      const [sessRows] = await pool.query<RowDataPacket[]>(
        `SELECT status, auth_mode FROM cbt_exam_sessions WHERE tenant_id = ? AND status IN ('READY', 'ACTIVE')`,
        [resolved.tenantId]
      );
      const activeCount = sessRows.filter((s) => s.status === 'ACTIVE').length;
      const readyCount = sessRows.filter((s) => s.status === 'READY').length;
      const authModes = Array.from(new Set(sessRows.map((s) => String(s.auth_mode || 'EXAM_CARD'))));
      const allowsExamCard =
        authModes.length === 0 || authModes.includes('EXAM_CARD') || authModes.includes('HYBRID');
      const allowsSso = authModes.includes('SSO_TOKEN') || authModes.includes('HYBRID');

      return res.json({
        success: true,
        tenantId: resolved.tenantId,
        schoolName: resolved.schoolName,
        schoolLogoUrl: resolved.schoolLogoUrl,
        activeSessionCount: activeCount,
        readySessionCount: readyCount,
        allowsExamCard,
        allowsSso,
      });
    } catch (err) {
      console.error('[cbt/public/portal-info] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat info portal ujian.' });
    }
  });

  // =========================================================================
  // 2. ISOLATED CBT STUDENT AUTH (HYBRID: EXAM_CARD + SSO_TOKEN)
  // =========================================================================

  /**
   * POST /api/cbt/auth/exam-card-login
   * Independent exam-session authentication using Nomor Peserta + Password Ujian.
   * Sets isolated HttpOnly `eduos_cbt_session` cookie (never touches daily portal session).
   */
  router.post('/auth/exam-card-login', async (req: Request, res: Response) => {
    try {
      const { tenantId: rawTid, domain, participantNumber, examPassword } = req.body || {};
      const resolved = await resolvePublicTenant(rawTid, domain);
      if (!resolved) {
        return res.status(404).json({ success: false, error: 'Sekolah tidak ditemukan.' });
      }

      const normNumber = normalizeExamCode(participantNumber);
      const normPass = normalizeExamCode(examPassword);
      if (!normNumber || !normPass) {
        return res.status(400).json({
          success: false,
          error: 'Nomor Peserta dan Password Ujian wajib diisi.',
        });
      }

      const rateKey = `${req.ip || 'ip'}::${resolved.tenantId}::${normNumber}`;
      if (isRateLimited(rateKey)) {
        return res.status(429).json({
          success: false,
          error: 'Terlalu banyak percobaan login gagal. Tunggu 15 menit atau hubungi Pengawas Ruang.',
        });
      }

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_participant_credentials
         WHERE tenant_id = ? AND participant_number = ? AND is_active = 1
         LIMIT 1`,
        [resolved.tenantId, normNumber]
      );

      if (rows.length === 0) {
        recordFailedAttempt(rateKey);
        return res.status(401).json({
          success: false,
          error: 'Nomor Peserta tidak ditemukan atau belum diterbitkan oleh Panitia/Kurikulum.',
        });
      }

      const cred = mapCredentialRow(rows[0]);
      if (!safeTimingEqual(normalizeExamCode(cred.examPassword), normPass)) {
        recordFailedAttempt(rateKey);
        return res.status(401).json({
          success: false,
          error: 'Password Ujian salah. Periksa kembali Kartu Peserta Anda.',
        });
      }

      clearFailedAttempts(rateKey);
      setCbtSessionCookie(req, res, {
        tenantId: resolved.tenantId,
        studentUid: cred.studentUid,
        participantNumber: cred.participantNumber,
        authMethod: 'EXAM_CARD',
        roomId: cred.roomId,
        seatNumber: cred.seatNumber,
      });

      return res.json({
        success: true,
        authMethod: 'EXAM_CARD',
        participantNumber: cred.participantNumber,
        studentName: cred.studentName,
      });
    } catch (err) {
      console.error('[cbt/auth/exam-card-login] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memproses login peserta ujian.' });
    }
  });

  /**
   * POST /api/cbt/auth/sso-enter
   * Enters the CBT focus shell using an already-authenticated daily portal session (for SSO_TOKEN / HYBRID sessions).
   */
  router.post('/auth/sso-enter', async (req: Request, res: Response) => {
    try {
      const portalUser = getSessionUser(req);
      if (!portalUser) {
        return res.status(401).json({
          success: false,
          error: 'Anda belum login di Portal Siswa. Silakan login Portal terlebih dahulu atau gunakan Kartu Ujian.',
        });
      }

      const { tenantId: rawTid, domain } = req.body || {};
      const resolved = await resolvePublicTenant(rawTid, domain);
      if (!resolved) {
        return res.status(404).json({ success: false, error: 'Sekolah tidak ditemukan.' });
      }

      const callerCtx = await resolveVerifiedCallerContext(portalUser, {
        requestedTenantId: resolved.tenantId,
        requireTenant: true,
        allowPlatformCrossTenant: false,
      });
      if (!callerCtx.ok) {
        return res.status(callerCtx.status || 403).json({
          success: false,
          error: callerCtx.error || 'Akses ditolak: Anda bukan siswa aktif di sekolah ini.',
        });
      }
      if (!callerCtx.isStudent) {
        return res.status(403).json({
          success: false,
          error: 'Mode masuk SSO Ujian hanya tersedia untuk akun Siswa aktif sekolah ini.',
        });
      }
      const profile = callerCtx.profile || {};
      const pool = getDbPool();

      // Check if student also has a generated exam card credential (for room/seat mapping)
      const [credRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_participant_credentials
         WHERE tenant_id = ? AND student_uid = ? AND is_active = 1
         ORDER BY updated_at DESC LIMIT 1`,
        [resolved.tenantId, portalUser.uid]
      );
      const cred = credRows.length > 0 ? mapCredentialRow(credRows[0]) : null;

      setCbtSessionCookie(req, res, {
        tenantId: resolved.tenantId,
        studentUid: portalUser.uid,
        participantNumber: cred?.participantNumber || String(profile.nisn || portalUser.uid).slice(0, 32),
        authMethod: 'SSO_TOKEN',
        roomId: cred?.roomId || '',
        seatNumber: cred?.seatNumber || 0,
      });

      return res.json({
        success: true,
        authMethod: 'SSO_TOKEN',
        studentName: String(profile.name || portalUser.displayName || 'Siswa'),
      });
    } catch (err) {
      console.error('[cbt/auth/sso-enter] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal masuk sesi ujian SSO.' });
    }
  });

  /**
   * GET /api/cbt/auth/me
   * Returns current CBT candidate identity + available sessions (NEVER leaks tokens or answer keys).
   */
  router.get('/auth/me', async (req: Request, res: Response) => {
    try {
      const cbtCookie = getCbtSessionPayload(req);
      if (!cbtCookie) {
        return res.json({ success: true, authenticated: false, candidate: null });
      }

      const resolved = await resolvePublicTenant(cbtCookie.tenantId);
      if (!resolved) {
        clearCbtSessionCookie(req, res);
        return res.json({ success: true, authenticated: false, candidate: null });
      }

      const pool = getDbPool();
      const [credRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_participant_credentials
         WHERE tenant_id = ? AND student_uid = ? AND is_active = 1
         ORDER BY updated_at DESC LIMIT 1`,
        [cbtCookie.tenantId, cbtCookie.studentUid]
      );
      const cred = credRows.length > 0 ? mapCredentialRow(credRows[0]) : null;

      const [uRows] = await pool.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'users' AND doc_id = ? LIMIT 1`,
        [cbtCookie.studentUid]
      );
      const profile = uRows.length > 0 ? safeJsonParse<Record<string, any>>(uRows[0].data, {}) : {};

      const studentName = cred?.studentName || String(profile.name || 'Peserta Ujian');
      const className = cred?.className || String(profile.className || '');
      const nisn = cred?.nisn || String(profile.nisn || '');
      const photoUrl = cred?.photoUrl || String(profile.photoUrl || profile.photoURL || '');
      const roomId = cred?.roomId || cbtCookie.roomId || '';
      const roomName = cred?.roomName || '';
      const seatNumber = cred?.seatNumber || cbtCookie.seatNumber || 0;

      // Load READY / ACTIVE sessions for this tenant
      const [sessRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_exam_sessions
         WHERE tenant_id = ? AND status IN ('READY', 'ACTIVE')
         ORDER BY exam_date ASC, start_time ASC`,
        [cbtCookie.tenantId]
      );

      const sessionIds = sessRows.map((s) => String(s.id));
      const pkgMap = new Map<string, CbtExamPackageSummary[]>();
      if (sessionIds.length > 0) {
        const [pkgRows] = await pool.query<RowDataPacket[]>(
          `SELECT * FROM cbt_exam_packages WHERE tenant_id = ?`,
          [cbtCookie.tenantId]
        );
        for (const pr of pkgRows) {
          const sid = String(pr.session_id);
          if (!pkgMap.has(sid)) pkgMap.set(sid, []);
          pkgMap.get(sid)!.push({
            id: String(pr.id),
            tenantId: String(pr.tenant_id),
            sessionId: sid,
            packageCode: String(pr.package_code || 'A'),
            title: String(pr.title || 'Paket A'),
            subject: String(pr.subject || ''),
            targetClass: String(pr.target_class || ''),
            totalWeight: Number(pr.total_weight || 0),
            questionCount: Number(pr.question_count || 0),
            equivalenceStatus: String(pr.equivalence_status) === 'MISMATCH' ? 'MISMATCH' : 'VALID',
          });
        }
      }

      const availableSessions: CbtStudentVisibleSession[] = [];
      for (const row of sessRows) {
        const sess = mapSessionRow(row, pkgMap.get(String(row.id)) || []);
        // Filter by room if session is room-scoped AND student has a roomId
        if (sess.roomId && roomId && sess.roomId !== roomId) continue;

        const resolvedSubject = resolveStudentExamSubject({
          defaultSubject: sess.subject,
          subjectsMapping: sess.subjectsMapping,
          studentClassName: className,
        });
        const pkgs = sess.packages || [];
        const pkgCodes = pkgs.map((p) => p.packageCode).sort();
        const assignedPackageCode = assignPackageCodeForStudent({
          packageCodes: pkgCodes.length > 0 ? pkgCodes : ['A'],
          mode: sess.packageDistributionMode,
          seatNumber,
          sessionId: sess.id,
          studentUid: cbtCookie.studentUid,
        });

        availableSessions.push({
          id: sess.id,
          title: sess.title,
          subject: sess.subject,
          resolvedSubjectForStudent: resolvedSubject || sess.subject,
          examDate: sess.examDate,
          startTime: sess.startTime,
          endTime: sess.endTime,
          durationMinutes: sess.durationMinutes,
          authMode: sess.authMode,
          authMethodAllowed: isAuthMethodAllowedForSession(sess.authMode, cbtCookie.authMethod),
          requireExambro: sess.requireExambro,
          showScoreAfterSubmit: sess.showScoreAfterSubmit,
          lockAfterViolations: sess.lockAfterViolations,
          maxTotalViolations: sess.maxTotalViolations,
          roomName: sess.roomName || roomName || null,
          supervisorName: sess.supervisorName || null,
          status: sess.status,
          packageCount: pkgs.length || 1,
          totalQuestionsReady: pkgs.reduce((max, p) => Math.max(max, p.questionCount), 0),
          assignedPackageCode,
        });
      }

      return res.json({
        success: true,
        authenticated: true,
        candidate: {
          tenantId: cbtCookie.tenantId,
          schoolName: resolved.schoolName,
          schoolLogoUrl: resolved.schoolLogoUrl,
          studentUid: cbtCookie.studentUid,
          studentName,
          nisn,
          className,
          photoUrl,
          participantNumber: cbtCookie.participantNumber,
          roomId,
          roomName,
          seatNumber,
          authMethod: cbtCookie.authMethod,
          availableSessions,
        },
      });
    } catch (err) {
      console.error('[cbt/auth/me] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat sesi peserta CBT.' });
    }
  });

  /**
   * POST /api/cbt/auth/verify-token
   * Validates the 6-character dynamic token + session auth_mode + seat package assignment.
   */
  router.post('/auth/verify-token', async (req: Request, res: Response) => {
    try {
      const cbtCookie = getCbtSessionPayload(req);
      if (!cbtCookie) {
        return res.status(401).json({ success: false, error: 'Sesi peserta ujian belum aktif.' });
      }
      const { sessionId, token } = req.body || {};
      const cleanSessionId = String(sessionId || '').trim();
      if (!cleanSessionId) {
        return res.status(400).json({ success: false, error: 'Pilih sesi ujian terlebih dahulu.' });
      }

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_exam_sessions WHERE tenant_id = ? AND id = ? LIMIT 1`,
        [cbtCookie.tenantId, cleanSessionId]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Sesi ujian tidak ditemukan.' });
      }

      const sess = mapSessionRow(rows[0]);
      if (sess.status !== 'ACTIVE') {
        return res.status(403).json({
          success: false,
          error:
            sess.status === 'READY'
              ? 'Sesi ujian belum dibuka oleh Pengawas/Kurikulum. Tunggu instruksi mulai.'
              : 'Sesi ujian ini sedang tidak aktif atau sudah ditutup.',
        });
      }

      if (!isAuthMethodAllowedForSession(sess.authMode, cbtCookie.authMethod)) {
        return res.status(403).json({
          success: false,
          error:
            sess.authMode === 'EXAM_CARD'
              ? 'Ujian resmi ini mewajibkan login menggunakan Nomor Peserta & Password Kartu Ujian.'
              : 'Sesi ini mewajibkan masuk menggunakan Akun Portal Siswa (SSO).',
        });
      }

      const tokenRateKey = `tok::${req.ip || 'ip'}::${cbtCookie.tenantId}::${cbtCookie.studentUid}::${cleanSessionId}`;
      if (isRateLimited(tokenRateKey)) {
        return res.status(429).json({
          success: false,
          code: 'RATE_LIMITED',
          error: 'Terlalu banyak percobaan token salah. Tunggu 15 menit atau hubungi Pengawas Ruang.',
        });
      }

      const check = verifyExamToken({
        activeToken: sess.activeToken,
        inputToken: token,
        tokenExpiresAt: sess.tokenExpiresAt,
      });
      if (!check.valid) {
        if (check.reason !== 'EMPTY') {
          recordFailedAttempt(tokenRateKey);
        }
        const msg =
          check.reason === 'EXPIRED'
            ? 'Token ujian sudah kedaluwarsa. Minta token terbaru dari Pengawas Ruang.'
            : check.reason === 'EMPTY'
              ? 'Token ujian 6 karakter wajib diisi.'
              : 'Token ujian tidak sesuai. Periksa kembali papan tulis / arahan Pengawas Ruang.';
        return res.status(400).json({ success: false, code: check.reason, error: msg });
      }
      clearFailedAttempts(tokenRateKey);

      const pkgRows = await getCachedSessionPackages(
        cbtCookie.tenantId,
        sess.id,
        async () => {
          const [rows] = await pool.query<RowDataPacket[]>(
            `SELECT * FROM cbt_exam_packages WHERE tenant_id = ? AND session_id = ? ORDER BY package_code ASC`,
            [cbtCookie.tenantId, sess.id]
          );
          return rows;
        }
      );
      const pkgCodes = pkgRows.map((p) => String(p.package_code || 'A'));
      const assignedPackageCode = assignPackageCodeForStudent({
        packageCodes: pkgCodes.length > 0 ? pkgCodes : ['A'],
        mode: sess.packageDistributionMode,
        seatNumber: cbtCookie.seatNumber,
        sessionId: sess.id,
        studentUid: cbtCookie.studentUid,
      });

      return res.json({
        success: true,
        verified: true,
        sessionId: sess.id,
        title: sess.title,
        assignedPackageCode,
        durationMinutes: sess.durationMinutes,
        requireExambro: sess.requireExambro,
        lockAfterViolations: sess.lockAfterViolations,
        maxTotalViolations: sess.maxTotalViolations,
        totalQuestionsInPackage:
          Number(pkgRows.find((p) => String(p.package_code) === assignedPackageCode)?.question_count || 0),
        message: 'Token valid! Identitas, ruang, dan paket soal Anda telah terverifikasi.',
      });
    } catch (err) {
      console.error('[cbt/auth/verify-token] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memverifikasi token ujian.' });
    }
  });

  router.post('/auth/logout', (req: Request, res: Response) => {
    clearCbtSessionCookie(req, res);
    return res.json({ success: true });
  });

  // =========================================================================
  // 3. KURIKULUM / PANITIA / OPERATOR / PROCTOR ENDPOINTS (Granular RBAC)
  // =========================================================================

  /**
   * GET /api/cbt/my-access?tenantId=...
   * Returns live granular CBT capabilities for the authenticated school user (used by AuthContext, Layout, & ExamCommitteeDashboard).
   */
  router.get('/my-access', async (req: Request, res: Response) => {
    try {
      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const { capabilities } = await resolveCallerCbtCapabilities(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      return res.json({
        success: true,
        tenantId: ctx.tenantId,
        capabilities,
      });
    } catch (err) {
      console.error('[cbt/my-access] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memeriksa hak akses CBT.' });
    }
  });

  /**
   * GET /api/cbt/overview?tenantId=...
   * Returns CBT sessions (with packages), credential summary, live capabilities, and (for managers) delegations.
   */
  router.get('/overview', async (req: Request, res: Response) => {
    try {
      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const { roles, capabilities } = await resolveCallerCbtCapabilities(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      const canViewAllSessions =
        capabilities.canControlTokensAndStatus || capabilities.canManageRoomsAndSchedules;
      const isTeacher = roles.has('teacher');
      if (!canViewAllSessions && !isTeacher) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }

      const pool = getDbPool();
      const [sessRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_exam_sessions WHERE tenant_id = ? ORDER BY exam_date ASC, start_time ASC, updated_at DESC`,
        [ctx.tenantId]
      );
      const [pkgRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_exam_packages WHERE tenant_id = ? ORDER BY package_code ASC`,
        [ctx.tenantId]
      );
      const [credStats] = await pool.query<RowDataPacket[]>(
        `SELECT room_id, room_name, COUNT(*) AS cnt FROM cbt_participant_credentials
         WHERE tenant_id = ? AND is_active = 1
         GROUP BY room_id, room_name`,
        [ctx.tenantId]
      );

      const pkgBySession = new Map<string, CbtExamPackageSummary[]>();
      for (const pr of pkgRows) {
        const sid = String(pr.session_id);
        if (!pkgBySession.has(sid)) pkgBySession.set(sid, []);
        pkgBySession.get(sid)!.push({
          id: String(pr.id),
          tenantId: String(pr.tenant_id),
          sessionId: sid,
          packageCode: String(pr.package_code || 'A'),
          title: String(pr.title || 'Paket A'),
          subject: String(pr.subject || ''),
          targetClass: String(pr.target_class || ''),
          totalWeight: Number(pr.total_weight || 0),
          questionCount: Number(pr.question_count || 0),
          equivalenceStatus: String(pr.equivalence_status) === 'MISMATCH' ? 'MISMATCH' : 'VALID',
        });
      }

      const sessions = sessRows
        .map((r) => mapSessionRow(r, pkgBySession.get(String(r.id)) || []))
        .filter((s) => canViewAllSessions || s.supervisorUid === ctx.user!.uid);

      const totalCredentials = credStats.reduce((sum, r) => sum + Number(r.cnt || 0), 0);

      let delegations: CbtDelegationRecord[] = [];
      if (capabilities.canManageDelegations) {
        const [delRows] = await pool.query<RowDataPacket[]>(
          `SELECT * FROM cbt_delegations WHERE tenant_id = ? AND is_active = 1 ORDER BY updated_at DESC`,
          [ctx.tenantId]
        );
        delegations = delRows.map(mapDelegationRow);
      }

      return res.json({
        success: true,
        tenantId: ctx.tenantId,
        capabilities,
        delegations,
        sessions,
        totalCredentials,
        credentialsByRoom: credStats.map((r) => ({
          roomId: String(r.room_id || ''),
          roomName: String(r.room_name || ''),
          count: Number(r.cnt || 0),
        })),
      });
    } catch (err) {
      console.error('[cbt/overview] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat ringkasan CBT.' });
    }
  });

  /**
   * GET /api/cbt/delegations?tenantId=...
   * Lists active CBT delegations and eligible school staff (Guru & TU) for Waka Kurikulum delegation UI.
   */
  router.get('/delegations', async (req: Request, res: Response) => {
    try {
      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const { capabilities } = await resolveCallerCbtCapabilities(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      if (!capabilities.canManageDelegations) {
        return res.status(403).json({
          success: false,
          error: 'Hanya Waka Kurikulum, Kepala Sekolah, atau Admin Sekolah yang dapat mengelola pelimpahan Panitia/Operator CBT.',
        });
      }

      const pool = getDbPool();
      const [delRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_delegations WHERE tenant_id = ? AND is_active = 1 ORDER BY updated_at DESC`,
        [ctx.tenantId]
      );
      const [userRows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'users'`
      );

      const eligibleStaff: Array<{ uid: string; name: string; email: string; role: string }> = [];
      for (const r of userRows) {
        const u = safeJsonParse<Record<string, any>>(r.data, {});
        const docTid = String(u.tenantId || r.tenant_id || '');
        if (docTid && docTid !== 'default' && docTid !== ctx.tenantId) continue;
        if (u.status === 'suspended' || u.status === 'disabled' || u.status === 'graduated') continue;
        const baseRole = String(u.role || '');
        const extras = Array.isArray(u.additionalRoles) ? u.additionalRoles.map(String) : [];
        const all = [baseRole, ...extras];
        if (all.some((x) => x === 'platform_admin' || x === 'platform_engineer' || x === 'platform_support')) continue;
        if (all.some((x) => ['teacher', 'tu', 'bendahara', 'admission_staff', 'exam_committee'].includes(x))) {
          eligibleStaff.push({
            uid: String(u.uid || r.doc_id),
            name: String(u.name || u.displayName || u.email || r.doc_id),
            email: String(u.email || ''),
            role: baseRole,
          });
        }
      }
      eligibleStaff.sort((a, b) => a.name.localeCompare(b.name, 'id'));

      return res.json({
        success: true,
        delegations: delRows.map(mapDelegationRow),
        eligibleStaff,
      });
    } catch (err) {
      console.error('[cbt/delegations] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat daftar delegasi Panitia/Operator CBT.' });
    }
  });

  /**
   * POST /api/cbt/delegations/upsert
   * Grants or updates COMMITTEE or OPERATOR exam delegation to a teacher/staff member.
   */
  router.post('/delegations/upsert', async (req: Request, res: Response) => {
    try {
      const { tenantId: rawTid, userUid, delegationLevel, note, expiresAt } = req.body || {};
      const ctx = await resolveAuthenticatedTenant(req, rawTid);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const { capabilities } = await resolveCallerCbtCapabilities(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      if (!capabilities.canManageDelegations) {
        return res.status(403).json({
          success: false,
          error: 'Hanya Waka Kurikulum, Kepala Sekolah, atau Admin Sekolah yang dapat melimpahkan wewenang CBT.',
        });
      }

      const targetUid = String(userUid || '').trim();
      if (!targetUid) {
        return res.status(400).json({ success: false, error: 'Pilih guru atau staf TU terlebih dahulu.' });
      }
      const safeLevel: CbtDelegationLevel = delegationLevel === 'COMMITTEE' ? 'COMMITTEE' : 'OPERATOR';
      const parsedExpiresAt =
        expiresAt && Number(expiresAt) > Date.now() ? Number(expiresAt) : null;

      const pool = getDbPool();
      const [uRows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, data FROM app_documents WHERE collection_path = 'users' AND doc_id = ? LIMIT 1`,
        [targetUid]
      );
      if (uRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Akun staf tidak ditemukan.' });
      }
      const targetUser = safeJsonParse<Record<string, any>>(uRows[0].data, {});
      const targetRole = String(targetUser.role || '');
      if (targetRole === 'student' || targetRole === 'parent' || targetRole === 'applicant') {
        return res.status(400).json({
          success: false,
          error: 'Siswa, Orang Tua, atau Pendaftar tidak dapat menerima pelimpahan wewenang Panitia/Operator CBT.',
        });
      }

      const now = Date.now();
      const delId = `cbtdel_${ctx.tenantId.slice(0, 24)}_${targetUid.slice(0, 48)}`;
      const targetName = String(targetUser.name || targetUser.displayName || targetUser.email || targetUid);
      const targetEmail = String(targetUser.email || '');
      const actorName = ctx.user.displayName || ctx.user.email || ctx.user.uid;
      const cleanNote = note ? String(note).trim().slice(0, 240) : null;

      await pool.query(
        `INSERT INTO cbt_delegations (
          id, tenant_id, user_uid, user_name, user_email, base_role,
          delegation_level, note, expires_at, is_active,
          granted_by_uid, granted_by_name, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          user_name = VALUES(user_name),
          user_email = VALUES(user_email),
          base_role = VALUES(base_role),
          delegation_level = VALUES(delegation_level),
          note = VALUES(note),
          expires_at = VALUES(expires_at),
          is_active = 1,
          granted_by_uid = VALUES(granted_by_uid),
          granted_by_name = VALUES(granted_by_name),
          updated_at = VALUES(updated_at)`,
        [
          delId,
          ctx.tenantId,
          targetUid,
          targetName,
          targetEmail,
          targetRole,
          safeLevel,
          cleanNote,
          parsedExpiresAt,
          ctx.user.uid,
          actorName,
          now,
          now,
        ]
      );

      const levelLabel = safeLevel === 'COMMITTEE' ? 'Panitia Ujian (Akses Penuh)' : 'Operator CBT (Token, Kartu & Proktor)';
      await writeCbtAuditLog({
        tenantId: ctx.tenantId,
        actorUid: ctx.user.uid,
        actorName,
        action: 'CBT_DELEGATION_GRANTED',
        detail: `Pelimpahan ${levelLabel} diberikan kepada ${targetName} (${targetEmail})${cleanNote ? ` • Catatan: ${cleanNote}` : ''}.`,
      });

      void dispatchNotificationsToUsers({
        tenantId: ctx.tenantId,
        userIds: [targetUid],
        category: 'cbt_delegation',
        tier: 'soft',
        title: `Penugasan ${safeLevel === 'COMMITTEE' ? 'Panitia Ujian' : 'Operator CBT'}`,
        body: `${actorName} melimpahkan wewenang ${levelLabel} kepada Anda. Gunakan menu "Ganti Peran → Panitia / Operator Ujian" untuk membuka panel CBT.`,
        deepLink: '/app',
      }).catch(() => {});

      const [freshRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_delegations WHERE tenant_id = ? AND user_uid = ? LIMIT 1`,
        [ctx.tenantId, targetUid]
      );

      return res.json({
        success: true,
        delegation: freshRows.length > 0 ? mapDelegationRow(freshRows[0]) : null,
      });
    } catch (err) {
      console.error('[cbt/delegations/upsert] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyimpan pelimpahan wewenang CBT.' });
    }
  });

  /**
   * DELETE /api/cbt/delegations/:userUid?tenantId=...
   * Immediately revokes a delegated staff member's CBT access.
   */
  router.delete('/delegations/:userUid', async (req: Request, res: Response) => {
    try {
      const targetUid = String(req.params.userUid || '').trim();
      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const { capabilities } = await resolveCallerCbtCapabilities(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      if (!capabilities.canManageDelegations) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }

      const pool = getDbPool();
      const [existing] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_delegations WHERE tenant_id = ? AND user_uid = ? LIMIT 1`,
        [ctx.tenantId, targetUid]
      );
      if (existing.length === 0) {
        return res.status(404).json({ success: false, error: 'Data delegasi tidak ditemukan.' });
      }
      const rec = mapDelegationRow(existing[0]);
      const now = Date.now();
      await pool.query(
        `UPDATE cbt_delegations SET is_active = 0, updated_at = ? WHERE tenant_id = ? AND user_uid = ?`,
        [now, ctx.tenantId, targetUid]
      );

      const actorName = ctx.user.displayName || ctx.user.email || ctx.user.uid;
      await writeCbtAuditLog({
        tenantId: ctx.tenantId,
        actorUid: ctx.user.uid,
        actorName,
        action: 'CBT_DELEGATION_REVOKED',
        detail: `Pelimpahan CBT (${rec.delegationLevel}) dicabut dari ${rec.userName} (${rec.userEmail}).`,
      });

      return res.json({ success: true, revokedUid: targetUid });
    } catch (err) {
      console.error('[cbt/delegations/delete] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal mencabut delegasi CBT.' });
    }
  });

  /**
   * POST /api/cbt/credentials/sync-from-rooms
   * Syncs students from Kurikulum `exam_rooms` into `cbt_participant_credentials`,
   * auto-generating Nomor Peserta + Password Ujian (preserves existing passwords unless regeneratePasswords=true).
   */
  router.post('/credentials/sync-from-rooms', async (req: Request, res: Response) => {
    try {
      const { tenantId: rawTid, academicYear = '', semester = '', regeneratePasswords = false } = req.body || {};
      const ctx = await resolveAuthenticatedTenant(req, rawTid);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const { capabilities } = await resolveCallerCbtCapabilities(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      if (!capabilities.canSyncAndPrintCredentials) {
        return res.status(403).json({
          success: false,
          error: 'Hanya Waka Kurikulum, Panitia Ujian, Operator CBT, Kepala Sekolah, atau Admin Sekolah yang dapat menerbitkan Kartu Peserta CBT.',
        });
      }

      const pool = getDbPool();
      const [roomRows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'exam_rooms' AND tenant_id = ?`,
        [ctx.tenantId]
      );
      const [userRows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'users' AND (tenant_id = ? OR tenant_id IS NULL)`,
        [ctx.tenantId]
      );

      const userPhotoMap = new Map<string, { photoUrl: string; nisn: string; className: string }>();
      for (const ur of userRows) {
        const u = safeJsonParse<Record<string, any>>(ur.data, {});
        const docTenant = sanitizeStrictTenantId(u.tenantId || ur.tenant_id || '');
        if (docTenant && docTenant !== ctx.tenantId) continue;
        const uid = String(u.uid || ur.doc_id);
        userPhotoMap.set(uid, {
          photoUrl: String(u.photoUrl || u.photoURL || u.avatarUrl || ''),
          nisn: String(u.nisn || u.nis || ''),
          className: String(u.className || ''),
        });
      }

      const tenantRooms: Array<{ id: string; name: string; students: any[] }> = [];
      for (const rr of roomRows) {
        const d = safeJsonParse<Record<string, any>>(rr.data, {});
        const docTenant = sanitizeStrictTenantId(d.tenantId || rr.tenant_id || '');
        if (docTenant && docTenant !== ctx.tenantId) continue;
        tenantRooms.push({
          id: String(d.id || rr.doc_id),
          name: String(d.name || 'Ruang Ujian'),
          students: Array.isArray(d.students) ? d.students : [],
        });
      }
      tenantRooms.sort((a, b) => a.name.localeCompare(b.name, 'id', { numeric: true }));

      if (tenantRooms.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Belum ada Ruang Ujian di tab Pemetaan Ruang Ujian. Petakan siswa ke ruangan terlebih dahulu.',
        });
      }

      // Load existing credentials so we preserve already-printed passwords unless explicitly regenerated
      const [existingRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_participant_credentials WHERE tenant_id = ?`,
        [ctx.tenantId]
      );
      const existingByStudent = new Map<string, CbtParticipantCredential>();
      for (const er of existingRows) {
        const c = mapCredentialRow(er);
        existingByStudent.set(c.studentUid, c);
      }

      const now = Date.now();
      let createdCount = 0;
      let updatedCount = 0;
      const syncedStudentUids = new Set<string>();
      const usedNumbers = new Set<string>();

      for (let rIdx = 0; rIdx < tenantRooms.length; rIdx++) {
        const room = tenantRooms[rIdx];
        const sortedStudents = [...room.students].sort(
          (a, b) => Number(a?.seatNumber || 9999) - Number(b?.seatNumber || 9999)
        );
        for (let sIdx = 0; sIdx < sortedStudents.length; sIdx++) {
          const st = sortedStudents[sIdx];
          const studentUid = String(st?.uid || st?.id || '').trim();
          if (!studentUid || syncedStudentUids.has(studentUid)) continue;
          syncedStudentUids.add(studentUid);

          const seatNum = Number(st?.seatNumber || sIdx + 1);
          let pNumber = generateParticipantNumber({
            academicYear: String(academicYear || ''),
            roomIndex: rIdx + 1,
            seatNumber: seatNum,
          });
          // Ensure uniqueness if duplicate seatNumber existed
          let suffix = 1;
          while (usedNumbers.has(pNumber)) {
            pNumber = `${generateParticipantNumber({
              academicYear: String(academicYear || ''),
              roomIndex: rIdx + 1,
              seatNumber: seatNum + suffix,
            })}`;
            suffix += 1;
          }
          usedNumbers.add(pNumber);

          const existing = existingByStudent.get(studentUid);
          const examPassword =
            existing && !regeneratePasswords ? existing.examPassword : generateExamPassword(6);
          const uMeta = userPhotoMap.get(studentUid);
          const credId = existing?.id || `cbtcred_${ctx.tenantId.slice(0, 24)}_${studentUid.slice(0, 48)}`;

          await pool.query(
            `INSERT INTO cbt_participant_credentials (
              id, tenant_id, student_uid, student_name, nisn, class_name, photo_url,
              room_id, room_name, seat_number, participant_number, exam_password,
              academic_year, semester, is_active, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
            ON DUPLICATE KEY UPDATE
              student_name = VALUES(student_name),
              nisn = VALUES(nisn),
              class_name = VALUES(class_name),
              photo_url = VALUES(photo_url),
              room_id = VALUES(room_id),
              room_name = VALUES(room_name),
              seat_number = VALUES(seat_number),
              participant_number = VALUES(participant_number),
              exam_password = VALUES(exam_password),
              academic_year = VALUES(academic_year),
              semester = VALUES(semester),
              is_active = 1,
              updated_at = VALUES(updated_at)`,
            [
              credId,
              ctx.tenantId,
              studentUid,
              String(st?.name || 'Siswa'),
              String(st?.nisn || uMeta?.nisn || ''),
              String(st?.className || uMeta?.className || ''),
              uMeta?.photoUrl || null,
              room.id,
              room.name,
              seatNum,
              pNumber,
              examPassword,
              String(academicYear || ''),
              String(semester || ''),
              existing?.createdAt || now,
              now,
            ]
          );

          if (existing) updatedCount += 1;
          else createdCount += 1;
        }
      }

      return res.json({
        success: true,
        totalSynced: syncedStudentUids.size,
        createdCount,
        updatedCount,
        roomCount: tenantRooms.length,
      });
    } catch (err) {
      console.error('[cbt/credentials/sync-from-rooms] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyinkronkan Nomor Peserta dari Ruang Ujian.' });
    }
  });

  /**
   * GET /api/cbt/credentials?tenantId=...&roomId=...
   * Lists generated participant credentials (Nomor Peserta + Password) for printing Kartu Peserta / Label Meja.
   */
  router.get('/credentials', async (req: Request, res: Response) => {
    try {
      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const { capabilities } = await resolveCallerCbtCapabilities(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      if (!capabilities.canSyncAndPrintCredentials) {
        return res.status(403).json({
          success: false,
          error: 'Hanya Waka Kurikulum, Panitia Ujian, Operator CBT, Kepala Sekolah, atau Admin Sekolah yang dapat melihat daftar Password Kartu Peserta.',
        });
      }

      const pool = getDbPool();
      const roomId = String(req.query.roomId || '').trim();
      const [rows] = roomId
        ? await pool.query<RowDataPacket[]>(
            `SELECT * FROM cbt_participant_credentials WHERE tenant_id = ? AND room_id = ? AND is_active = 1 ORDER BY seat_number ASC`,
            [ctx.tenantId, roomId]
          )
        : await pool.query<RowDataPacket[]>(
            `SELECT * FROM cbt_participant_credentials WHERE tenant_id = ? AND is_active = 1 ORDER BY room_name ASC, seat_number ASC`,
            [ctx.tenantId]
          );

      return res.json({
        success: true,
        credentials: rows.map(mapCredentialRow),
      });
    } catch (err) {
      console.error('[cbt/credentials] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat daftar kredensial peserta.' });
    }
  });

  /**
   * POST /api/cbt/sessions/upsert
   * Creates or updates a CBT Exam Session linked to a Kurikulum ExamSchedule (or standalone daily quiz).
   */
  router.post('/sessions/upsert', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const ctx = await resolveAuthenticatedTenant(req, body.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const { capabilities } = await resolveCallerCbtCapabilities(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );
      if (!capabilities.canConfigureSessions) {
        return res.status(403).json({
          success: false,
          error: 'Hanya Waka Kurikulum, Panitia Ujian (COMMITTEE), Kepala Sekolah, atau Admin Sekolah yang dapat mengubah konfigurasi sesi CBT.',
        });
      }

      const pool = getDbPool();
      const now = Date.now();
      const examScheduleId = body.examScheduleId ? String(body.examScheduleId).trim() : null;

      // Check existing session by id OR by exam_schedule_id
      let existingRow: RowDataPacket | null = null;
      if (body.id) {
        const [r] = await pool.query<RowDataPacket[]>(
          `SELECT * FROM cbt_exam_sessions WHERE tenant_id = ? AND id = ? LIMIT 1`,
          [ctx.tenantId, String(body.id)]
        );
        if (r.length > 0) existingRow = r[0];
      } else if (examScheduleId) {
        const [r] = await pool.query<RowDataPacket[]>(
          `SELECT * FROM cbt_exam_sessions WHERE tenant_id = ? AND exam_schedule_id = ? LIMIT 1`,
          [ctx.tenantId, examScheduleId]
        );
        if (r.length > 0) existingRow = r[0];
      }

      const sessionId =
        existingRow ? String(existingRow.id) : `cbtsess_${now}_${crypto.randomBytes(3).toString('hex')}`;
      const startTime = String(body.startTime ?? existingRow?.start_time ?? '07:30');
      const endTime = String(body.endTime ?? existingRow?.end_time ?? '09:00');
      const durationMinutes = Number(
        body.durationMinutes ||
          existingRow?.duration_minutes ||
          computeExamDurationMinutes(startTime, endTime, 90)
      );
      const authMode: CbtAuthMode = ['EXAM_CARD', 'SSO_TOKEN', 'HYBRID'].includes(String(body.authMode))
        ? (String(body.authMode) as CbtAuthMode)
        : ((existingRow?.auth_mode as CbtAuthMode) || 'EXAM_CARD');
      const tokenIntervalMinutes = Math.max(
        5,
        Math.min(180, Number(body.tokenIntervalMinutes ?? existingRow?.token_interval_minutes ?? 10))
      );
      const activeToken =
        existingRow?.active_token && String(existingRow.active_token).trim()
          ? String(existingRow.active_token)
          : generateExamToken(6);
      const tokenUpdatedAt = existingRow?.token_updated_at ? Number(existingRow.token_updated_at) : now;
      const tokenExpiresAt = existingRow?.token_expires_at
        ? Number(existingRow.token_expires_at)
        : now + tokenIntervalMinutes * 60 * 1000;
      const distMode: CbtDistributionMode =
        String(body.packageDistributionMode ?? existingRow?.package_distribution_mode) === 'balanced_random'
          ? 'balanced_random'
          : 'seat_alternate';
      const status: CbtSessionStatus = ['DRAFT', 'READY', 'ACTIVE', 'CLOSED'].includes(String(body.status))
        ? (String(body.status) as CbtSessionStatus)
        : ((existingRow?.status as CbtSessionStatus) || 'READY');

      const title = String(
        body.title ||
          existingRow?.title ||
          `${body.subject || 'Ujian'} — ${body.roomName || 'Semua Ruang'}`
      ).trim();

      const subjectsMappingJson =
        body.subjectsMapping !== undefined
          ? body.subjectsMapping
            ? JSON.stringify(body.subjectsMapping)
            : null
          : existingRow?.subjects_mapping_json || null;

      await pool.query(
        `INSERT INTO cbt_exam_sessions (
          id, tenant_id, exam_schedule_id, title, subject, subjects_mapping_json,
          class_scope, room_id, room_name, supervisor_uid, supervisor_name,
          exam_date, start_time, end_time, duration_minutes, auth_mode,
          active_token, token_interval_minutes, token_updated_at, token_expires_at,
          package_distribution_mode, shuffle_questions, shuffle_options, pin_essay_last,
          require_exambro, show_score_after_submit, min_minutes_before_finish,
          lock_after_violations, max_total_violations, academic_year, semester,
          status, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          title = VALUES(title),
          subject = VALUES(subject),
          subjects_mapping_json = VALUES(subjects_mapping_json),
          class_scope = VALUES(class_scope),
          room_id = VALUES(room_id),
          room_name = VALUES(room_name),
          supervisor_uid = VALUES(supervisor_uid),
          supervisor_name = VALUES(supervisor_name),
          exam_date = VALUES(exam_date),
          start_time = VALUES(start_time),
          end_time = VALUES(end_time),
          duration_minutes = VALUES(duration_minutes),
          auth_mode = VALUES(auth_mode),
          token_interval_minutes = VALUES(token_interval_minutes),
          package_distribution_mode = VALUES(package_distribution_mode),
          shuffle_questions = VALUES(shuffle_questions),
          shuffle_options = VALUES(shuffle_options),
          pin_essay_last = VALUES(pin_essay_last),
          require_exambro = VALUES(require_exambro),
          show_score_after_submit = VALUES(show_score_after_submit),
          min_minutes_before_finish = VALUES(min_minutes_before_finish),
          lock_after_violations = VALUES(lock_after_violations),
          max_total_violations = VALUES(max_total_violations),
          academic_year = VALUES(academic_year),
          semester = VALUES(semester),
          status = VALUES(status),
          updated_at = VALUES(updated_at)`,
        [
          sessionId,
          ctx.tenantId,
          examScheduleId,
          title,
          String(body.subject ?? existingRow?.subject ?? ''),
          subjectsMappingJson,
          String(body.classScope ?? existingRow?.class_scope ?? ''),
          body.roomId ? String(body.roomId) : existingRow?.room_id || null,
          body.roomName ? String(body.roomName) : existingRow?.room_name || null,
          body.supervisorUid ? String(body.supervisorUid) : existingRow?.supervisor_uid || null,
          body.supervisorName ? String(body.supervisorName) : existingRow?.supervisor_name || null,
          String(body.examDate ?? existingRow?.exam_date ?? ''),
          startTime,
          endTime,
          durationMinutes,
          authMode,
          activeToken,
          tokenIntervalMinutes,
          tokenUpdatedAt,
          tokenExpiresAt,
          distMode,
          body.shuffleQuestions === false ? 0 : 1,
          body.shuffleOptions === false ? 0 : 1,
          body.pinEssayLast === false ? 0 : 1,
          body.requireExambro ? 1 : 0,
          body.showScoreAfterSubmit ? 1 : 0,
          Math.max(0, Math.min(120, Number(body.minMinutesBeforeFinish ?? existingRow?.min_minutes_before_finish ?? 15))),
          Math.max(1, Math.min(10, Number(body.lockAfterViolations ?? existingRow?.lock_after_violations ?? 1))),
          Math.max(1, Math.min(20, Number(body.maxTotalViolations ?? existingRow?.max_total_violations ?? 3))),
          String(body.academicYear ?? existingRow?.academic_year ?? ''),
          String(body.semester ?? existingRow?.semester ?? ''),
          status,
          ctx.user.uid,
          existingRow?.created_at ? Number(existingRow.created_at) : now,
          now,
        ]
      );

      // Ensure at least default Paket A exists (plus optional Paket B/C if packageCount requested)
      const requestedPackages = Math.max(1, Math.min(5, Number(body.packageCount || 1)));
      const [existingPkgs] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_exam_packages WHERE tenant_id = ? AND session_id = ? ORDER BY package_code ASC`,
        [ctx.tenantId, sessionId]
      );
      const existingCodes = new Set(existingPkgs.map((p) => String(p.package_code)));
      const LETTERS = ['A', 'B', 'C', 'D', 'E'];
      for (let i = 0; i < requestedPackages; i++) {
        const code = LETTERS[i];
        if (existingCodes.has(code)) continue;
        const pkgId = `cbtpkg_${sessionId.slice(-12)}_${code}_${crypto.randomBytes(2).toString('hex')}`;
        await pool.query(
          `INSERT INTO cbt_exam_packages (
            id, tenant_id, session_id, package_code, title, subject, target_class,
            total_weight, question_count, equivalence_status, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'VALID', ?, ?, ?)`,
          [
            pkgId,
            ctx.tenantId,
            sessionId,
            code,
            `Paket ${code}`,
            String(body.subject ?? existingRow?.subject ?? ''),
            String(body.classScope ?? existingRow?.class_scope ?? ''),
            ctx.user.uid,
            now,
            now,
          ]
        );
      }

      const [freshSess] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_exam_sessions WHERE tenant_id = ? AND id = ? LIMIT 1`,
        [ctx.tenantId, sessionId]
      );
      const [freshPkgs] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_exam_packages WHERE tenant_id = ? AND session_id = ? ORDER BY package_code ASC`,
        [ctx.tenantId, sessionId]
      );

      invalidateCbtCache(ctx.tenantId);

      return res.json({
        success: true,
        session: mapSessionRow(
          freshSess[0],
          freshPkgs.map((pr) => ({
            id: String(pr.id),
            tenantId: String(pr.tenant_id),
            sessionId: String(pr.session_id),
            packageCode: String(pr.package_code),
            title: String(pr.title),
            subject: String(pr.subject || ''),
            targetClass: String(pr.target_class || ''),
            totalWeight: Number(pr.total_weight || 0),
            questionCount: Number(pr.question_count || 0),
            equivalenceStatus: String(pr.equivalence_status) === 'MISMATCH' ? 'MISMATCH' : 'VALID',
          }))
        ),
      });
    } catch (err) {
      console.error('[cbt/sessions/upsert] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyimpan konfigurasi sesi CBT.' });
    }
  });

  /**
   * POST /api/cbt/sessions/:sessionId/rotate-token
   * Generates a fresh 6-character dynamic token (allowed for Kurikulum, Admin, Principal, or assigned Supervisor).
   */
  router.post('/sessions/:sessionId/rotate-token', async (req: Request, res: Response) => {
    try {
      const sessionId = String(req.params.sessionId || '').trim();
      const { tenantId: rawTid, customToken } = req.body || {};
      const ctx = await resolveAuthenticatedTenant(req, rawTid);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const { capabilities } = await resolveCallerCbtCapabilities(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_exam_sessions WHERE tenant_id = ? AND id = ? LIMIT 1`,
        [ctx.tenantId, sessionId]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Sesi CBT tidak ditemukan.' });
      }
      const sess = mapSessionRow(rows[0]);
      const isSupervisor = sess.supervisorUid && sess.supervisorUid === ctx.user.uid;
      if (!capabilities.canControlTokensAndStatus && !isSupervisor) {
        return res.status(403).json({
          success: false,
          error: 'Hanya Waka Kurikulum, Panitia Ujian, Operator CBT, atau Pengawas Ruang sesi ini yang dapat memutar Token.',
        });
      }

      const nextToken =
        customToken && /^[A-Z0-9]{4,10}$/i.test(String(customToken).trim())
          ? normalizeExamCode(customToken)
          : generateExamToken(6);
      const now = Date.now();
      const expiresAt = now + Math.max(5, sess.tokenIntervalMinutes || 10) * 60 * 1000;

      await pool.query(
        `UPDATE cbt_exam_sessions
         SET active_token = ?, token_updated_at = ?, token_expires_at = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ?`,
        [nextToken, now, expiresAt, now, ctx.tenantId, sessionId]
      );

      await writeCbtAuditLog({
        tenantId: ctx.tenantId,
        actorUid: ctx.user.uid,
        actorName: ctx.user.displayName || ctx.user.email || ctx.user.uid,
        action: 'CBT_TOKEN_ROTATED',
        detail: `Token sesi "${sess.title}" diputar oleh ${capabilities.effectiveExamRoleLabel} (nilai token dirahasiakan dari log).`,
      });

      return res.json({
        success: true,
        sessionId,
        activeToken: nextToken,
        tokenUpdatedAt: now,
        tokenExpiresAt: expiresAt,
      });
    } catch (err) {
      console.error('[cbt/sessions/rotate-token] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memperbarui token ujian.' });
    }
  });

  /**
   * POST /api/cbt/sessions/:sessionId/status
   * Updates CBT session lifecycle status (DRAFT | READY | ACTIVE | CLOSED).
   */
  router.post('/sessions/:sessionId/status', async (req: Request, res: Response) => {
    try {
      const sessionId = String(req.params.sessionId || '').trim();
      const { tenantId: rawTid, status } = req.body || {};
      if (!['DRAFT', 'READY', 'ACTIVE', 'CLOSED'].includes(String(status))) {
        return res.status(400).json({ success: false, error: 'Status sesi CBT tidak valid.' });
      }
      const ctx = await resolveAuthenticatedTenant(req, rawTid);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const { capabilities } = await resolveCallerCbtCapabilities(
        ctx.user.uid,
        ctx.user.email || '',
        ctx.tenantId
      );

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_exam_sessions WHERE tenant_id = ? AND id = ? LIMIT 1`,
        [ctx.tenantId, sessionId]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Sesi CBT tidak ditemukan.' });
      }
      const sess = mapSessionRow(rows[0]);
      const isSupervisor = sess.supervisorUid && sess.supervisorUid === ctx.user.uid;
      if (!capabilities.canControlTokensAndStatus && !isSupervisor) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }

      const now = Date.now();
      let nextToken = sess.activeToken || generateExamToken(6);
      let nextExpires = sess.tokenExpiresAt || now + Math.max(5, sess.tokenIntervalMinutes) * 60 * 1000;
      if (status === 'ACTIVE' && (!sess.tokenExpiresAt || sess.tokenExpiresAt < now)) {
        nextToken = generateExamToken(6);
        nextExpires = now + Math.max(5, sess.tokenIntervalMinutes) * 60 * 1000;
      }

      await pool.query(
        `UPDATE cbt_exam_sessions
         SET status = ?, active_token = ?, token_updated_at = ?, token_expires_at = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ?`,
        [status, nextToken, now, nextExpires, now, ctx.tenantId, sessionId]
      );

      await writeCbtAuditLog({
        tenantId: ctx.tenantId,
        actorUid: ctx.user.uid,
        actorName: ctx.user.displayName || ctx.user.email || ctx.user.uid,
        action: 'CBT_SESSION_STATUS_CHANGED',
        detail: `Status sesi "${sess.title}" diubah menjadi ${status} oleh ${capabilities.effectiveExamRoleLabel}.`,
      });

      return res.json({
        success: true,
        sessionId,
        status,
        activeToken: nextToken,
        tokenExpiresAt: nextExpires,
      });
    } catch (err) {
      console.error('[cbt/sessions/status] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal mengubah status sesi CBT.' });
    }
  });

  return router;
}
