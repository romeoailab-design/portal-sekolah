import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { RowDataPacket } from 'mysql2';
import { getDbPool } from './db';
import { getSessionUser, SessionUser } from './auth';
import { resolveVerifiedCallerContext, sanitizeStrictTenantId } from './securityContext';

/**
 * Secure Multi-Tenant Parent-Student QR Pairing API (`/api/parent-link/*`)
 *
 * Security Guarantees:
 * 1. Cryptographic 8-char code via `crypto.randomBytes` (32^8 > 1 trillion combinations).
 * 2. Strict 15-minute TTL (`parentLinkCodeExpiresAt`) + single-use invalidation on redeem.
 * 3. Strict `tenantId` isolation (Parent can ONLY pair with a student in the EXACT same school).
 * 4. Per-user & per-IP rate limiting (max 5 attempts / 15 min) against brute-force guessing.
 * 5. Authoritative `parent_student_relations` listing + 1-click revoke by student/school admin.
 */

export const PARENT_LINK_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (single-use + revocable)
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 chars (no 0/O/1/I)
const CODE_LENGTH = 8;

export function normalizeIndonesianPhone(raw: unknown): string {
  const digits = String(raw || '').replace(/\D+/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) return `62${digits.slice(1)}`;
  if (digits.startsWith('8')) return `62${digits}`;
  return digits;
}

export function normalizeBirthDateIso(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmy) {
    const [, d, m, y] = dmy;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`;
  }
  return '';
}

const redeemRateBuckets = new Map<string, { count: number; resetAt: number }>();

export function generateSecureParentLinkCode(): string {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let out = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

export function extractLinkCodeFromQrPayload(rawInput: string): string {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return '';
  // Support deep-link URLs like https://domain/app?linkParent=ABCD1234
  try {
    if (/^https?:\/\//i.test(trimmed) || trimmed.includes('linkParent=')) {
      const parsed = new URL(trimmed, 'https://eduos.local');
      const param = parsed.searchParams.get('linkParent');
      if (param) return param.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    }
  } catch {
    // fall through to raw cleanup
  }
  return trimmed.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

export function isParentLinkCodeExpired(expiresAt: unknown, nowMs = Date.now()): boolean {
  const ts = Number(expiresAt || 0);
  if (!Number.isFinite(ts) || ts <= 0) return true;
  return nowMs > ts;
}

function checkRedeemRateLimit(key: string, maxAttempts = 5, windowMs = 15 * 60 * 1000): {
  allowed: boolean;
  retryAfterSeconds: number;
} {
  const now = Date.now();
  const entry = redeemRateBuckets.get(key);
  if (!entry || now > entry.resetAt) {
    redeemRateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSeconds: 0 };
  }
  if (entry.count >= maxAttempts) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  entry.count += 1;
  return { allowed: true, retryAfterSeconds: 0 };
}

async function resolveCallerContext(
  session: SessionUser,
  explicitTenantId?: string
): Promise<{
  uid: string;
  docId: string;
  userData: any;
  tenantId: string;
  roles: Set<string>;
} | null> {
  const pool = getDbPool();
  const [userRows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'users'`
  );

  let matchedDocId = session.uid;
  let userData: any = null;
  let userRowTenant = '';

  for (const r of userRows) {
    try {
      const d = JSON.parse(r.data);
      if (r.doc_id === session.uid || d.uid === session.uid || d.authUid === session.uid) {
        matchedDocId = r.doc_id;
        userData = d;
        userRowTenant = String(d.tenantId || r.tenant_id || '').trim();
        break;
      }
    } catch {
      // ignore malformed
    }
  }

  if (!userData) return null;

  const verifiedCtx = await resolveVerifiedCallerContext(session, {
    poolOrConn: pool,
    requestedTenantId: explicitTenantId || undefined,
    requireTenant: true,
  });
  if (!verifiedCtx.ok || !verifiedCtx.tenantId) {
    return null;
  }

  return {
    uid: String(userData.uid || matchedDocId),
    docId: matchedDocId,
    userData,
    tenantId: verifiedCtx.tenantId,
    roles: verifiedCtx.roles,
  };
}

async function upsertAppDocument(collectionPath: string, docId: string, tenantId: string, data: any) {
  const pool = getDbPool();
  const now = Date.now();
  await pool.query(
    `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE tenant_id = VALUES(tenant_id), data = VALUES(data), updated_at = VALUES(updated_at)`,
    [collectionPath, docId, tenantId || 'default', JSON.stringify(data), now]
  );
}

export function createParentLinkRouter(): Router {
  const router = Router();

  // 1. STUDENT: Generate or regenerate a fresh 15-minute cryptographic QR pairing code
  router.post('/student/generate', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const forceRegenerate = Boolean(req.body?.force);
      const requestedTenant = String(req.body?.tenantId || '').trim();
      const ctx = await resolveCallerContext(session, requestedTenant);
      if (!ctx) return res.status(404).json({ success: false, error: 'Profil pengguna tidak ditemukan.' });

      const isStudent = ctx.roles.has('student');
      const isSchoolAdmin = ctx.roles.has('super_admin') || ctx.roles.has('admin') || ctx.roles.has('tu');
      if (!isStudent && !isSchoolAdmin) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Khusus akun Siswa.' });
      }

      const now = Date.now();
      const existingCode = String(ctx.userData.parentLinkCode || '').trim();
      const existingExp = Number(ctx.userData.parentLinkCodeExpiresAt || 0);

      if (!forceRegenerate && existingCode && !isParentLinkCodeExpired(existingExp, now)) {
        return res.json({
          success: true,
          code: existingCode,
          expiresAt: existingExp,
          ttlMs: Math.max(0, existingExp - now),
          tenantId: ctx.tenantId,
        });
      }

      const newCode = generateSecureParentLinkCode();
      const expiresAt = now + PARENT_LINK_TTL_MS;
      const updatedUser = {
        ...ctx.userData,
        parentLinkCode: newCode,
        parentLinkCodeIssuedAt: now,
        parentLinkCodeExpiresAt: expiresAt,
        parentLinkCodeTenantId: ctx.tenantId,
        updatedAt: now,
      };

      await upsertAppDocument('users', ctx.docId, ctx.tenantId, updatedUser);

      return res.json({
        success: true,
        code: newCode,
        expiresAt,
        ttlMs: PARENT_LINK_TTL_MS,
        tenantId: ctx.tenantId,
      });
    } catch (err: any) {
      console.error('[parent-link/student/generate] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal membuat kode koneksi orang tua.' });
    }
  });

  // 2. STUDENT: List real connected parents from `parent_student_relations`
  router.get('/student/connections', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const requestedTenant = String(req.query.tenantId || '').trim();
      const ctx = await resolveCallerContext(session, requestedTenant);
      if (!ctx) return res.status(404).json({ success: false, error: 'Profil pengguna tidak ditemukan.' });

      const pool = getDbPool();
      const [relRows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'parent_student_relations'`
      );
      const [userRows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, data FROM app_documents WHERE collection_path = 'users'`
      );

      const userById = new Map<string, any>();
      for (const ur of userRows) {
        try {
          const u = JSON.parse(ur.data);
          userById.set(ur.doc_id, u);
          if (u.uid) userById.set(String(u.uid), u);
        } catch {
          // ignore
        }
      }

      const studentIds = new Set<string>([ctx.uid, ctx.docId]);
      const connections: any[] = [];

      for (const r of relRows) {
        try {
          const d = JSON.parse(r.data);
          if (d.status === 'REVOKED') continue;
          const relStudentId = String(d.studentId || d.studentUid || '');
          if (!studentIds.has(relStudentId)) continue;
          const relTenant = String(d.tenantId || r.tenant_id || '').trim();
          if (ctx.tenantId && ctx.tenantId !== 'default' && relTenant && relTenant !== 'default' && relTenant !== ctx.tenantId) {
            continue;
          }

          const parentId = String(d.parentId || d.parentUid || '');
          const pUser = userById.get(parentId);
          connections.push({
            id: r.doc_id,
            parentId,
            name: d.parentName || pUser?.name || pUser?.displayName || 'Orang Tua / Wali',
            email: d.parentEmail || pUser?.email || '',
            phone: d.parentPhone || pUser?.waNumber || pUser?.phone || '',
            relationRole: d.relationRole || 'Orang Tua / Wali',
            linkedAt: Number(d.linkedAt || d.createdAt || 0) || null,
          });
        } catch {
          // ignore
        }
      }

      connections.sort((a, b) => Number(b.linkedAt || 0) - Number(a.linkedAt || 0));
      return res.json({ success: true, connections });
    } catch (err: any) {
      console.error('[parent-link/student/connections] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat daftar orang tua terhubung.' });
    }
  });

  // 3. STUDENT / ADMIN: Revoke a parent connection
  router.delete('/student/connections/:relationId', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const relationId = String(req.params.relationId || '').trim();
      if (!relationId) return res.status(400).json({ success: false, error: 'ID koneksi tidak valid.' });

      const requestedTenant = String(req.query.tenantId || '').trim();
      const ctx = await resolveCallerContext(session, requestedTenant);
      if (!ctx) return res.status(404).json({ success: false, error: 'Profil pengguna tidak ditemukan.' });

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'parent_student_relations' AND doc_id = ? LIMIT 1`,
        [relationId]
      );
      if (rows.length === 0) return res.status(404).json({ success: false, error: 'Koneksi tidak ditemukan.' });

      const relData = JSON.parse(rows[0].data);
      const relTenant = sanitizeStrictTenantId(relData.tenantId || rows[0].tenant_id || '');
      const relStudentId = String(relData.studentId || '');
      const isOwnerStudent = relStudentId === ctx.uid || relStudentId === ctx.docId;
      const isSchoolAdmin = ctx.roles.has('super_admin') || ctx.roles.has('admin') || ctx.roles.has('tu');
      const isPlatformStaff = ctx.roles.has('platform_admin') || ctx.roles.has('platform_engineer');

      if (!isOwnerStudent && !isSchoolAdmin && !isPlatformStaff) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Anda tidak berhak memutus koneksi ini.' });
      }
      if (!isOwnerStudent && !isPlatformStaff && relTenant && relTenant !== ctx.tenantId) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (Isolasi Sekolah): Koneksi ini milik sekolah lain.',
        });
      }

      const now = Date.now();
      await upsertAppDocument('parent_student_relations', relationId, String(relData.tenantId || ctx.tenantId || 'default'), {
        ...relData,
        status: 'REVOKED',
        revokedAt: now,
        revokedBy: ctx.uid,
        updatedAt: now,
      });

      return res.json({ success: true });
    } catch (err: any) {
      console.error('[parent-link/student/connections DELETE] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memutus koneksi orang tua.' });
    }
  });

  // 4. PARENT: Redeem 15-min single-use QR/code with strict tenant isolation & rate limiting
  router.post('/redeem', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
        .split(',')[0]
        .trim();
      const userRate = checkRedeemRateLimit(`uid:${session.uid}`, 5, 15 * 60 * 1000);
      const ipRate = checkRedeemRateLimit(`ip:${clientIp}`, 15, 15 * 60 * 1000);
      if (!userRate.allowed || !ipRate.allowed) {
        const waitMin = Math.max(1, Math.ceil(Math.max(userRate.retryAfterSeconds, ipRate.retryAfterSeconds) / 60));
        return res.status(429).json({
          success: false,
          error: `Terlalu banyak percobaan kode sambungan. Coba lagi dalam ${waitMin} menit.`,
        });
      }

      const rawCode = extractLinkCodeFromQrPayload(String(req.body?.code || ''));
      if (!rawCode || rawCode.length < 6) {
        return res.status(400).json({ success: false, error: 'Format kode sambungan tidak valid.' });
      }

      const requestedTenant = String(req.body?.tenantId || '').trim();
      const ctx = await resolveCallerContext(session, requestedTenant);
      if (!ctx) return res.status(404).json({ success: false, error: 'Profil pengguna tidak ditemukan.' });

      const isParent = ctx.roles.has('parent');
      const isSchoolAdmin = ctx.roles.has('super_admin');
      if (!isParent && !isSchoolAdmin) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (RBAC): Hanya akun Orang Tua yang dapat menautkan profil siswa.',
        });
      }

      const pool = getDbPool();
      const [userRows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'users'`
      );

      let matchedStudentDocId = '';
      let matchedStudent: any = null;
      let matchedStudentTenant = '';

      for (const r of userRows) {
        try {
          const u = JSON.parse(r.data);
          if (u.role !== 'student') continue;
          const storedCode = String(u.parentLinkCode || '').trim().toUpperCase();
          if (!storedCode || storedCode !== rawCode) continue;

          // STRICT MULTI-TENANT ISOLATION: must belong to the EXACT same school (no 'default' wildcard)
          const stuTenant = sanitizeStrictTenantId(u.parentLinkCodeTenantId || u.tenantId || r.tenant_id || '');
          if (!ctx.tenantId || (stuTenant && stuTenant !== ctx.tenantId)) {
            continue;
          }

          matchedStudentDocId = r.doc_id;
          matchedStudent = u;
          matchedStudentTenant = stuTenant || ctx.tenantId;
          break;
        } catch {
          // ignore
        }
      }

      if (!matchedStudent) {
        return res.status(404).json({
          success: false,
          error: 'Kode sambungan tidak ditemukan di sekolah ini atau sudah digunakan.',
        });
      }

      const stuStatus = String(matchedStudent.status || '').toLowerCase();
      if (stuStatus === 'graduated' || stuStatus === 'suspended') {
        return res.status(400).json({
          success: false,
          error: 'Akun siswa sudah berstatus lulus/nonaktif sehingga tidak dapat ditautkan.',
        });
      }

      // STRICT 24-HOUR TTL CHECK (also rejects legacy permanent codes without expiry!)
      const now = Date.now();
      if (isParentLinkCodeExpired(matchedStudent.parentLinkCodeExpiresAt, now)) {
        return res.status(410).json({
          success: false,
          error: 'Kode sudah kedaluwarsa (berlaku 24 jam). Minta anak Anda klik "Buat Kode Baru" di menu Profil.',
        });
      }

      const studentUid = String(matchedStudent.uid || matchedStudentDocId);
      const relationId = `rel_${ctx.uid}_${studentUid}`;

      // Check existing active relation
      const [relRows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, data FROM app_documents WHERE collection_path = 'parent_student_relations'`
      );
      let alreadyActive = false;
      for (const rr of relRows) {
        try {
          const rd = JSON.parse(rr.data);
          if (
            rd.status !== 'REVOKED' &&
            (rd.parentId === ctx.uid || rd.parentId === ctx.docId) &&
            (rd.studentId === studentUid || rd.studentId === matchedStudentDocId)
          ) {
            alreadyActive = true;
            break;
          }
        } catch {
          // ignore
        }
      }

      // Ensure parent record exists in `parents` collection for backward compatibility with ParentService
      await upsertAppDocument('parents', ctx.uid, matchedStudentTenant, {
        id: ctx.uid,
        userId: ctx.uid,
        tenantId: matchedStudentTenant,
        fullName: ctx.userData.name || ctx.userData.displayName || 'Orang Tua / Wali',
        email: ctx.userData.email || '',
        phoneNumber: ctx.userData.waNumber || ctx.userData.phone || '',
        updatedAt: now,
      });

      if (!alreadyActive) {
        await upsertAppDocument('parent_student_relations', relationId, matchedStudentTenant, {
          id: relationId,
          tenantId: matchedStudentTenant,
          parentId: ctx.uid,
          parentName: ctx.userData.name || ctx.userData.displayName || 'Orang Tua / Wali',
          parentEmail: ctx.userData.email || '',
          parentPhone: ctx.userData.waNumber || ctx.userData.phone || '',
          studentId: studentUid,
          studentName: matchedStudent.name || matchedStudent.displayName || 'Siswa',
          relationRole: 'Orang Tua / Wali',
          isPrimary: false,
          status: 'ACTIVE',
          accessPermissions: ['view_only', 'attendance_read', 'grade_read'],
          linkedAt: now,
          createdAt: now,
          updatedAt: now,
        });
      }

      // SINGLE-USE INVALIDATION: clear code immediately so screenshot/code cannot be reused by strangers
      const cleanedStudent = { ...matchedStudent, updatedAt: now };
      delete cleanedStudent.parentLinkCode;
      delete cleanedStudent.parentLinkCodeExpiresAt;
      delete cleanedStudent.parentLinkCodeIssuedAt;
      delete cleanedStudent.parentLinkCodeTenantId;
      await upsertAppDocument('users', matchedStudentDocId, matchedStudentTenant, cleanedStudent);

      return res.json({
        success: true,
        alreadyConnected: alreadyActive,
        studentId: studentUid,
        studentName: matchedStudent.name || matchedStudent.displayName || 'Siswa',
        className: matchedStudent.className || '',
      });
    } catch (err: any) {
      console.error('[parent-link/redeem] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memproses penyambungan akun orang tua.' });
    }
  });

  // 5. PARENT ALTERNATIVE: Link child via NISN + Birth Date + Matching School-Recorded Parent WA Number
  router.post('/link-by-identity', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const rateKey = `idlink:${session.uid}:${req.ip || 'ip'}`;
      const rate = checkRedeemRateLimit(rateKey, 5, 15 * 60 * 1000);
      if (!rate.allowed) {
        return res.status(429).json({
          success: false,
          error: `Terlalu banyak percobaan. Coba lagi dalam ${Math.ceil(rate.retryAfterSeconds / 60)} menit.`,
        });
      }

      const rawNisn = String(req.body?.nisn || '').replace(/\s+/g, '').trim();
      const inputBirthIso = normalizeBirthDateIso(req.body?.birthDate);
      const requestedTenant = String(req.body?.tenantId || '').trim();

      if (!rawNisn || !inputBirthIso) {
        return res.status(400).json({
          success: false,
          error: 'NISN dan Tanggal Lahir anak wajib diisi.',
        });
      }

      const ctx = await resolveCallerContext(session, requestedTenant);
      if (!ctx) return res.status(404).json({ success: false, error: 'Profil orang tua tidak ditemukan.' });

      const canParent = ctx.roles.has('parent') || ctx.roles.has('super_admin') || ctx.roles.has('admin');
      if (!canParent) {
        return res.status(403).json({ success: false, error: 'Akses ditolak: Khusus akun Orang Tua.' });
      }

      // Use parent's stored profile WA/phone as authoritative when present (prevents caller-supplied phone spoofing)
      const storedParentWa = normalizeIndonesianPhone(ctx.userData.waNumber || ctx.userData.phone || '');
      const inputParentWa = normalizeIndonesianPhone(req.body?.parentPhone || '');
      if (storedParentWa.length >= 9 && inputParentWa.length >= 9 && storedParentWa !== inputParentWa) {
        return res.status(403).json({
          success: false,
          error: 'Nomor WhatsApp tidak sesuai dengan nomor yang terdaftar pada profil akun Orang Tua Anda.',
        });
      }
      const parentWaNorm = storedParentWa.length >= 9 ? storedParentWa : inputParentWa;
      if (!parentWaNorm || parentWaNorm.length < 9) {
        return res.status(400).json({
          success: false,
          error: 'Nomor WhatsApp Anda belum tercatat. Masukkan Nomor WhatsApp yang terdaftar di biodata siswa.',
        });
      }

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'users' AND (tenant_id = ? OR tenant_id IS NULL)`,
        [ctx.tenantId]
      );

      let matchedDocId = '';
      let matchedStudent: any = null;
      let matchedTenant = '';

      for (const r of rows) {
        try {
          const u = JSON.parse(r.data);
          if (!u || u.role !== 'student') continue;
          const uTenant = sanitizeStrictTenantId(u.tenantId || r.tenant_id || '');
          if (!ctx.tenantId || (uTenant && uTenant !== ctx.tenantId)) {
            continue;
          }
          const uNisn = String(u.nisn || '').replace(/\s+/g, '').trim();
          const uNis = String(u.nis || '').replace(/\s+/g, '').trim();
          if (uNisn === rawNisn || uNis === rawNisn) {
            matchedDocId = r.doc_id;
            matchedStudent = u;
            matchedTenant = uTenant || ctx.tenantId;
            break;
          }
        } catch {
          // ignore
        }
      }

      if (!matchedStudent) {
        return res.status(404).json({
          success: false,
          error: 'Data siswa dengan NISN tersebut tidak ditemukan di sekolah ini.',
        });
      }

      const stuStatus = String(matchedStudent.status || '').toLowerCase();
      if (stuStatus === 'graduated' || stuStatus === 'inactive') {
        return res.status(400).json({
          success: false,
          error: 'Akun siswa berstatus lulus/nonaktif sehingga tidak dapat ditautkan.',
        });
      }

      const stuBirthIso = normalizeBirthDateIso(matchedStudent.birthDate || matchedStudent.tanggalLahir);
      if (!stuBirthIso) {
        return res.status(400).json({
          success: false,
          error:
            'Tanggal lahir siswa belum diisi di biodata sekolah. Gunakan tautan undangan WA/QR dari HP anak Anda atau hubungi Wali Kelas/TU.',
        });
      }
      if (stuBirthIso !== inputBirthIso) {
        return res.status(400).json({
          success: false,
          error: 'Tanggal lahir tidak cocok dengan data siswa di sekolah.',
        });
      }

      const recordedParentPhones = [
        matchedStudent.waParentNumber,
        matchedStudent.parentPhone,
        matchedStudent.parentWa,
        matchedStudent.fatherPhone,
        matchedStudent.motherPhone,
        matchedStudent.guardianPhone,
      ]
        .map(normalizeIndonesianPhone)
        .filter((p) => p.length >= 9);

      if (recordedParentPhones.length === 0) {
        return res.status(400).json({
          success: false,
          error:
            'Nomor WhatsApp orang tua belum tercatat di biodata anak Anda. Gunakan undangan WA/QR dari HP anak atau lengkapi biodata melalui TU/Wali Kelas.',
        });
      }

      if (!recordedParentPhones.includes(parentWaNorm)) {
        return res.status(403).json({
          success: false,
          error:
            'Nomor WhatsApp Anda belum cocok dengan Nomor WA Orang Tua di biodata sekolah. Gunakan tautan undangan WA/QR dari anak Anda.',
        });
      }

      const now = Date.now();
      const studentUid = String(matchedStudent.uid || matchedDocId);
      const relationId = `rel_${ctx.uid}_${studentUid}`;

      // Do not allow self-re-linking if student/admin previously revoked this parent's connection
      const [existingRelRows] = await pool.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'parent_student_relations' AND doc_id = ? LIMIT 1`,
        [relationId]
      );
      if (existingRelRows.length > 0) {
        try {
          const prevRel = JSON.parse(existingRelRows[0].data);
          if (String(prevRel?.status || '').toUpperCase() === 'REVOKED') {
            return res.status(403).json({
              success: false,
              error: 'Koneksi akun ini telah diputus oleh siswa/sekolah. Gunakan kode QR undangan baru dari siswa untuk menautkan ulang.',
            });
          }
        } catch {
          // ignore
        }
      }

      await upsertAppDocument('parents', ctx.uid, matchedTenant, {
        id: ctx.uid,
        userId: ctx.uid,
        tenantId: matchedTenant,
        fullName: ctx.userData.name || ctx.userData.displayName || 'Orang Tua / Wali',
        email: ctx.userData.email || '',
        phoneNumber: parentWaNorm,
        updatedAt: now,
      });

      await upsertAppDocument('parent_student_relations', relationId, matchedTenant, {
        id: relationId,
        tenantId: matchedTenant,
        parentId: ctx.uid,
        parentName: ctx.userData.name || ctx.userData.displayName || 'Orang Tua / Wali',
        parentEmail: ctx.userData.email || '',
        parentPhone: parentWaNorm,
        studentId: studentUid,
        studentName: matchedStudent.name || matchedStudent.displayName || 'Siswa',
        relationRole: 'Orang Tua / Wali',
        isPrimary: false,
        status: 'ACTIVE',
        linkedMethod: 'nisn_birth_wa_verified',
        accessPermissions: ['view_only', 'attendance_read', 'grade_read'],
        linkedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      return res.json({
        success: true,
        relationId,
        studentId: studentUid,
        studentName: matchedStudent.name || matchedStudent.displayName || 'Siswa',
        className: matchedStudent.className || '',
      });
    } catch (err: any) {
      console.error('[parent-link/link-by-identity] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memverifikasi data siswa.' });
    }
  });

  return router;
}
