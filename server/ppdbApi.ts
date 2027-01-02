import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { RowDataPacket } from 'mysql2/promise';
import { getDbPool } from './db';
import { getUploadsRootDir } from './storageApi';
import { getSessionUser } from './auth';
import { sendTenantWhatsAppSystem } from './aiGateway';
import {
  computeNextPpdbAcademicYear,
  getPpdbTargetStartYear,
  resolveEffectivePpdbWaveDisplay,
  normalizeWaPhoneToIntl,
  buildWhatsAppFallbackUrl,
  buildPpdbStatusCheckUrl,
  formatPpdbStudentRegistrationWa,
  formatPpdbCommitteeNewApplicantWa,
  formatPpdbCommitteeRevisionWa,
  formatPpdbStatusUpdateWa,
  collectAdmissionStaffWaRecipients,
  buildPpdbCommitteeWaTargets,
} from '../src/domains/admission/ppdbUtils';
import {
  detectPpdbFileTypeFromMagicBytes,
  evaluateConversionEligibility,
  buildConvertedStudentRecords,
  buildWithdrawalPlan,
  canSafelyDeleteUserAccount,
} from '../src/domains/admission/ppdbLifecycleUtils';
import {
  collectNormalizedRolesFromDoc,
  isAccountDisabledStatus,
  isMembershipActiveStatus,
  isPlatformRole,
} from './securityContext';

const MAX_PPDB_FILE_BYTES = 5 * 1024 * 1024; // 5 MB strict limit for KK & KTP

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_PPDB_FILE_BYTES,
    files: 1,
  },
});

// Lightweight in-memory sliding-window rate limiter per IP + bucket
const rateBuckets = new Map<string, number[]>();
function isRateLimited(ip: string, bucket: string, maxReq: number, windowMs: number): boolean {
  const key = `${bucket}:${ip || 'unknown'}`;
  const now = Date.now();
  const recent = (rateBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= maxReq) {
    rateBuckets.set(key, recent);
    return true;
  }
  recent.push(now);
  rateBuckets.set(key, recent);
  return false;
}

/**
 * Inspects file header magic bytes to prevent disguised executable/HTML uploads.
 */
function verifyFileMagicBytes(buf: Buffer, mimeType: string): boolean {
  if (!buf || buf.length < 12) return false;
  if (mimeType === 'image/jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (mimeType === 'image/webp') {
    return (
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP'
    );
  }
  if (mimeType === 'application/pdf') {
    return buf.toString('ascii', 0, 5) === '%PDF-';
  }
  return false;
}

function sanitizeTenantId(raw: unknown): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
}

function normalizePhoneDigits(raw: unknown): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('62')) return `0${digits.slice(2)}`;
  if (digits.startsWith('8')) return `0${digits}`;
  return digits;
}

function sanitizeText(raw: unknown, maxLen = 200): string {
  return String(raw || '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLen);
}

async function validateActivePpdbTenant(
  tenantId: string
): Promise<{ ok: boolean; schoolName?: string; status?: number; error?: string }> {
  if (!tenantId || tenantId.length < 2 || tenantId.length > 120) {
    return { ok: false, status: 400, error: 'Identitas sekolah (tenantId) tidak valid.' };
  }

  const pool = getDbPool();
  const [tenantRows] = await pool.query<RowDataPacket[]>(
    `SELECT data FROM app_documents WHERE collection_path = 'tenants' AND doc_id = ? LIMIT 1`,
    [tenantId]
  );

  if (tenantRows.length === 0) {
    return { ok: false, status: 404, error: 'Sekolah tidak ditemukan.' };
  }

  const tenant = JSON.parse(tenantRows[0].data);
  if (tenant.status === 'SUSPENDED' || tenant.status === 'ARCHIVED') {
    return { ok: false, status: 403, error: 'Portal sekolah ini sedang tidak aktif.' };
  }

  const entitlements: string[] | null = Array.isArray(tenant.entitlements)
    ? tenant.entitlements
    : Array.isArray(tenant.features)
      ? tenant.features
      : null;

  if (entitlements && !entitlements.includes('admission')) {
    return { ok: false, status: 403, error: 'Modul PPDB belum diaktifkan untuk sekolah ini.' };
  }

  // Check Global Module Control Plane status for 'admission'
  const [modRows] = await pool.query<RowDataPacket[]>(
    `SELECT data FROM app_documents WHERE collection_path = 'platform_modules' AND doc_id = 'admission' LIMIT 1`
  );
  if (modRows.length > 0) {
    const mod = JSON.parse(modRows[0].data);
    if (mod.status === 'MAINTENANCE' || mod.status === 'ARCHIVED') {
      return {
        ok: false,
        status: 503,
        error: mod.maintenanceMessage || 'Layanan PPDB sedang dalam pemeliharaan sistem pusat. Silakan coba beberapa saat lagi.',
      };
    }
  }

  return { ok: true, schoolName: tenant.name || tenantId };
}

function generateRegNumber(targetYear?: number): string {
  const year = targetYear && targetYear >= 2000 && targetYear <= 2100 ? targetYear : getPpdbTargetStartYear(null);
  const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  let suffix = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) {
    suffix += chars[bytes[i] % chars.length];
  }
  return `PPDB-${year}-${suffix}`;
}

function isSafePpdbUploadUrl(url: string, tenantId: string): boolean {
  const clean = String(url || '').trim();
  const expectedPrefix = `/uploads/ppdb/${tenantId}/`;
  if (!clean.startsWith(expectedPrefix)) return false;
  if (
    clean.includes('..') ||
    clean.includes('\\') ||
    clean.includes('%') ||
    clean.includes('?') ||
    clean.includes('#') ||
    /[\u0000-\u001f\u007f]/.test(clean)
  ) {
    return false;
  }
  const fileSegment = clean.slice(expectedPrefix.length);
  if (!fileSegment || fileSegment.includes('/')) return false;
  return /^(kk|ktp)_[a-zA-Z0-9_-]+\.(jpg|png|webp|pdf)$/i.test(fileSegment);
}

export function validatePpdbRevisionInput(input: {
  tenantId: string;
  kkUrl?: string;
  ktpUrl?: string;
}): { ok: boolean; kkUrl?: string; ktpUrl?: string; error?: string } {
  const tenantId = sanitizeTenantId(input.tenantId);
  if (!tenantId) {
    return { ok: false, error: 'Identitas sekolah (tenantId) tidak valid.' };
  }
  const rawKk = String(input.kkUrl || '').trim();
  const rawKtp = String(input.ktpUrl || '').trim();
  if (!rawKk && !rawKtp) {
    return { ok: false, error: 'Unggah minimal satu berkas perbaikan (KK atau KTP).' };
  }
  if (rawKk && !isSafePpdbUploadUrl(rawKk, tenantId)) {
    return { ok: false, error: 'Tautan berkas Kartu Keluarga (KK) tidak valid.' };
  }
  if (rawKtp && !isSafePpdbUploadUrl(rawKtp, tenantId)) {
    return { ok: false, error: 'Tautan berkas KTP Orang Tua/Wali tidak valid.' };
  }
  return {
    ok: true,
    kkUrl: rawKk || undefined,
    ktpUrl: rawKtp || undefined,
  };
}

export function resolvePpdbPublicOrigin(req: Request, configuredBaseUrl?: string | null): string {
  const configured = String(configuredBaseUrl || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^/\s]+/i.test(configured)) {
    return configured;
  }
  const forwardedProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .split(',')[0]
    .trim();
  const host = String(req.get('host') || req.headers.host || '').trim();
  if (!host) return '';
  return `${forwardedProto}://${host}`.replace(/\/+$/, '');
}

function sanitizeBasePath(raw: unknown): string {
  const clean = String(raw || '').trim();
  if (!clean || !clean.startsWith('/') || clean.startsWith('//') || clean.includes('..')) {
    return '';
  }
  if (/^\/s\/[a-z0-9-]+$/i.test(clean)) return clean;
  return '';
}

export function resolveTenantPpdbBasePath(input: {
  origin: string;
  configuredBaseUrl?: string | null;
  subdomain?: string | null;
  customDomain?: string | null;
  requestedBasePath?: string | null;
}): string {
  const configured = String(input.configuredBaseUrl || '').trim();
  const cleanCustom = String(input.customDomain || '').trim().toLowerCase().replace(/^www\./, '');
  let originHost = '';
  try {
    originHost = new URL(input.origin).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    originHost = '';
  }

  if (configured || (cleanCustom && originHost && originHost === cleanCustom)) {
    return '';
  }

  const cleanSub = String(input.subdomain || '').trim();
  if (/^[a-z0-9-]+$/i.test(cleanSub)) {
    return `/s/${cleanSub}`;
  }

  return sanitizeBasePath(input.requestedBasePath);
}

const PPDB_STAFF_ROLES = new Set([
  'super_admin',
  'school_admin',
  'admin',
  'tu',
  'admission_staff',
]);
const PLATFORM_STAFF_ROLES = new Set(['platform_admin', 'platform_engineer']);

export function evaluatePpdbCallerAccess(input: {
  targetTenantId: string;
  userUid: string;
  userEmail: string;
  userDoc: Record<string, any> | null;
  memberships: Array<Record<string, any>>;
}): { ok: boolean; status?: number; error?: string } {
  const targetTenant = sanitizeTenantId(input.targetTenantId);
  if (!targetTenant) {
    return { ok: false, status: 400, error: 'Identitas sekolah (tenantId) tidak valid.' };
  }

  const emailLower = String(input.userEmail || '').toLowerCase().trim();
  const u = input.userDoc;
  // 1. Immediately deny if user account profile is suspended/blocked/disabled/revoked
  if (u && isAccountDisabledStatus(u.status)) {
    return {
      ok: false,
      status: 403,
      error: 'Akses ditolak: Akun Anda sedang dinonaktifkan.',
    };
  }

  // 2. Check memberships first so an explicitly suspended/revoked membership for targetTenant overrides profile fallback
  let hasActiveMembershipGrant = false;
  let hasDisabledMembershipInTarget = false;
  for (const m of input.memberships || []) {
    const memUid = String(m.userId || '').trim();
    const isCaller =
      (memUid.length > 0 && memUid === input.userUid) ||
      (memUid.length === 0 && emailLower && String(m.email || '').toLowerCase().trim() === emailLower);
    if (!isCaller) continue;

    const mTenant = sanitizeTenantId(m.tenantId);
    if (!isMembershipActiveStatus(m.status)) {
      if (mTenant === targetTenant) hasDisabledMembershipInTarget = true;
      continue;
    }

    const mRoles = collectNormalizedRolesFromDoc(m);
    if (mRoles.some((r) => PLATFORM_STAFF_ROLES.has(r))) {
      hasActiveMembershipGrant = true;
      break;
    }
    if (mTenant === targetTenant && mRoles.some((r) => PPDB_STAFF_ROLES.has(r))) {
      hasActiveMembershipGrant = true;
      break;
    }
  }

  if (hasDisabledMembershipInTarget && !hasActiveMembershipGrant) {
    return {
      ok: false,
      status: 403,
      error: 'Akses ditolak: Keanggotaan Anda pada sekolah ini sedang dinonaktifkan.',
    };
  }

  if (hasActiveMembershipGrant) {
    return { ok: true };
  }

  if (u) {
    const uRoles = collectNormalizedRolesFromDoc(u);
    if (uRoles.some((r) => PLATFORM_STAFF_ROLES.has(r))) {
      return { ok: true };
    }
    if (
      sanitizeTenantId(u.tenantId) === targetTenant &&
      uRoles.some((r) => PPDB_STAFF_ROLES.has(r))
    ) {
      return { ok: true };
    }
  }

  return {
    ok: false,
    status: 403,
    error: 'Akses ditolak (RBAC): Hanya Panitia PPDB / TU / Admin sekolah terkait yang diizinkan.',
  };
}

export async function dispatchCommitteeWaNotifications(
  targets: string[],
  sendFn: (target: string) => Promise<{ ok?: boolean }>
): Promise<{ attemptedCount: number; sentCount: number; anySent: boolean }> {
  const validTargets = Array.from(
    new Set((targets || []).map((t) => String(t || '').trim()).filter(Boolean))
  );
  if (validTargets.length === 0) {
    return { attemptedCount: 0, sentCount: 0, anySent: false };
  }
  const results = await Promise.allSettled(validTargets.map((target) => sendFn(target)));
  let sentCount = 0;
  for (const r of results) {
    if (r.status === 'fulfilled' && Boolean(r.value?.ok)) {
      sentCount += 1;
    }
  }
  return {
    attemptedCount: validTargets.length,
    sentCount,
    anySent: sentCount > 0,
  };
}

async function loadPpdbTenantContext(
  tenantId: string,
  options: { includeCommitteeRecipients?: boolean } = {}
): Promise<{
  committeeWaPhone: string;
  hotlineWaPhone: string;
  committeeWaTargets: string[];
  defaultGroupId: string;
  portalBaseUrl: string;
  subdomain: string;
  customDomain: string;
  activeAcademicYear: string | null;
}> {
  const includeCommitteeRecipients = options.includeCommitteeRecipients !== false;
  const pool = getDbPool();
  let hotlineWaPhone = '';
  let defaultGroupId = '';
  let portalBaseUrl = '';
  let subdomain = '';
  let customDomain = '';
  let activeAcademicYear: string | null = null;
  const tenantUsers: Array<Record<string, any>> = [];
  const tenantMemberships: Array<Record<string, any>> = [];

  try {
    const [settingsRows] = await pool.query<RowDataPacket[]>(
      `SELECT data FROM app_documents WHERE collection_path = 'ppdb_settings' AND doc_id = ? LIMIT 1`,
      [tenantId]
    );
    if (settingsRows.length > 0) {
      const parsed = JSON.parse(settingsRows[0].data);
      hotlineWaPhone = String(parsed?.committeeWaPhone || '').trim();
    }
  } catch {
    // ignore
  }

  try {
    const [integRows] = await pool.query<RowDataPacket[]>(
      `SELECT portal_base_url, fonnte_group_id FROM tenant_integrations WHERE tenant_id = ? LIMIT 1`,
      [tenantId]
    );
    if (integRows.length > 0) {
      portalBaseUrl = String(integRows[0].portal_base_url || '').trim();
      defaultGroupId = String(integRows[0].fonnte_group_id || '').trim();
    }
  } catch {
    // ignore
  }

  try {
    const [profileRows] = await pool.query<RowDataPacket[]>(
      `SELECT data FROM app_documents WHERE collection_path = 'tenant_public_profiles' AND doc_id = ? LIMIT 1`,
      [tenantId]
    );
    if (profileRows.length > 0) {
      const prof = JSON.parse(profileRows[0].data);
      subdomain = String(prof?.domainMappings?.subdomain || '').trim();
      customDomain = String(prof?.domainMappings?.customDomain || '').trim();
    }
  } catch {
    // ignore
  }

  try {
    const [ayRows] = await pool.query<RowDataPacket[]>(
      `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'academic_years' AND (tenant_id = ? OR tenant_id IS NULL)`,
      [tenantId]
    );
    let fallbackGlobalYear: string | null = null;
    for (const row of ayRows) {
      try {
        const ay = JSON.parse(row.data);
        if (ay?.isActive || String(ay?.state || ay?.status || '').toUpperCase() === 'ACTIVE') {
          const candidate = String(ay.name || ay.academicYear || ay.year || '').trim();
          if (/^\d{4}\s*\/\s*\d{4}$/.test(candidate)) {
            const clean = candidate.replace(/\s+/g, '');
            if (sanitizeTenantId(row.tenant_id || ay.tenantId) === tenantId) {
              activeAcademicYear = clean;
              break;
            } else if (!row.tenant_id && !ay.tenantId && !fallbackGlobalYear) {
              fallbackGlobalYear = clean;
            }
          }
        }
      } catch {
        // ignore
      }
    }
    if (!activeAcademicYear && fallbackGlobalYear) {
      activeAcademicYear = fallbackGlobalYear;
    }
  } catch {
    // ignore
  }

  if (includeCommitteeRecipients) {
    try {
      const [memRows] = await pool.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'tenant_memberships' AND (tenant_id = ? OR tenant_id IS NULL)`,
        [tenantId]
      );
      const extraUserIds = new Set<string>();
      for (const row of memRows) {
        try {
          const m = JSON.parse(row.data);
          if (sanitizeTenantId(m?.tenantId) !== tenantId) continue;
          tenantMemberships.push(m);
          const mRoles = [m.role, ...(Array.isArray(m.roles) ? m.roles : [])];
          if (
            String(m.status || '').toUpperCase() === 'ACTIVE' &&
            mRoles.some((r) => String(r || '').trim() === 'admission_staff') &&
            m.userId
          ) {
            extraUserIds.add(String(m.userId));
          }
        } catch {
          // ignore malformed membership row
        }
      }

      const [userRows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, data FROM app_documents WHERE collection_path = 'users' AND (tenant_id = ? OR tenant_id IS NULL)`,
        [tenantId]
      );
      const loadedUserIds = new Set<string>();
      for (const row of userRows) {
        try {
          const u = JSON.parse(row.data);
          const docId = String(row.doc_id || '');
          const uid = String(u?.uid || docId);
          if (docId) loadedUserIds.add(docId);
          if (uid) loadedUserIds.add(uid);
          tenantUsers.push({ ...u, uid });
        } catch {
          // ignore malformed user row
        }
      }

      const missingIds = Array.from(extraUserIds)
        .filter((id) => id && !loadedUserIds.has(id))
        .slice(0, 100);
      if (missingIds.length > 0) {
        const placeholders = missingIds.map(() => '?').join(', ');
        const [extraUserRows] = await pool.query<RowDataPacket[]>(
          `SELECT doc_id, data FROM app_documents WHERE collection_path = 'users' AND doc_id IN (${placeholders})`,
          missingIds
        );
        for (const row of extraUserRows) {
          try {
            const u = JSON.parse(row.data);
            tenantUsers.push({ ...u, uid: String(u?.uid || row.doc_id || '') });
          } catch {
            // ignore malformed user row
          }
        }
      }
    } catch (err) {
      console.warn('[ppdb] Failed to load committee WA recipients:', err);
    }
  }

  const staffRecipients = collectAdmissionStaffWaRecipients({
    targetTenantId: tenantId,
    users: tenantUsers,
    memberships: tenantMemberships,
  });
  const { targets: committeeWaTargets, primaryFallbackPhone } = buildPpdbCommitteeWaTargets({
    recipients: staffRecipients,
    hotlineWaPhone,
    defaultGroupId,
  });

  return {
    committeeWaPhone: primaryFallbackPhone,
    hotlineWaPhone,
    committeeWaTargets,
    defaultGroupId,
    portalBaseUrl,
    subdomain,
    customDomain,
    activeAcademicYear,
  };
}

async function resolveCallerPpdbAccess(
  req: Request,
  tenantId: string
): Promise<{ ok: boolean; status?: number; error?: string; uid?: string; displayName?: string }> {
  const session = getSessionUser(req);
  if (!session) {
    return { ok: false, status: 401, error: 'Autentikasi diperlukan untuk aksi Panitia PPDB.' };
  }
  const pool = getDbPool();
  let userDoc: Record<string, any> | null = null;
  const memberships: Array<Record<string, any>> = [];

  try {
    const [userRows] = await pool.query<RowDataPacket[]>(
      `SELECT data FROM app_documents WHERE collection_path = 'users' AND doc_id = ? LIMIT 1`,
      [session.uid]
    );
    if (userRows.length > 0) {
      userDoc = JSON.parse(userRows[0].data);
    }

    const [memRows] = await pool.query<RowDataPacket[]>(
      `SELECT data FROM app_documents WHERE collection_path = 'tenant_memberships'`
    );
    for (const row of memRows) {
      try {
        memberships.push(JSON.parse(row.data));
      } catch {
        // ignore
      }
    }
  } catch {
    return { ok: false, status: 500, error: 'Gagal memverifikasi hak akses panitia.' };
  }

  const verdict = evaluatePpdbCallerAccess({
    targetTenantId: tenantId,
    userUid: session.uid,
    userEmail: session.email,
    userDoc,
    memberships,
  });
  if (!verdict.ok) return verdict;
  return {
    ok: true,
    uid: session.uid,
    displayName: String(userDoc?.name || session.displayName || session.email || 'Petugas TU'),
  };
}

export function createPpdbRouter(): Router {
  const router = Router();

  /**
   * 1. Secure Public Upload for KK & KTP only (JPG/PNG/WEBP/PDF, max 5MB, magic-byte verified)
   */
  router.post('/upload', (req: Request, res: Response) => {
    if (isRateLimited(req.ip || '', 'ppdb_upload', 25, 15 * 60 * 1000)) {
      return res.status(429).json({ success: false, error: 'Terlalu banyak unggahan. Silakan coba lagi beberapa menit lagi.' });
    }

    upload.single('file')(req, res, async (multerErr: any) => {
      if (multerErr) {
        if (multerErr.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ success: false, error: 'Ukuran file terlalu besar. Maksimal 5 MB.' });
        }
        return res.status(400).json({ success: false, error: multerErr.message || 'Gagal membaca file unggahan.' });
      }

      try {
        const tenantId = sanitizeTenantId(req.body?.tenantId);
        const docType = String(req.body?.docType || '').toLowerCase();
        if (docType !== 'kk' && docType !== 'ktp') {
          return res.status(400).json({ success: false, error: 'Jenis dokumen harus KK atau KTP.' });
        }

        const check = await validateActivePpdbTenant(tenantId);
        if (!check.ok) {
          return res.status(check.status || 403).json({ success: false, error: check.error || 'Akses ditolak.' });
        }

        const file = req.file;
        if (!file) {
          return res.status(400).json({ success: false, error: 'File dokumen wajib dilampirkan.' });
        }

        const detected = detectPpdbFileTypeFromMagicBytes(file.buffer, file.mimetype);
        if (!detected) {
          return res.status(400).json({
            success: false,
            error: 'Format file tidak valid. Silakan unggah foto (JPG, PNG, WEBP) dari kamera/galeri atau file PDF asli.',
          });
        }

        const { ext, mimeType: resolvedMime } = detected;
        const randomId = crypto.randomBytes(14).toString('hex');
        const safeRelPath = `ppdb/${tenantId}/${docType}_${Date.now()}_${randomId}.${ext}`;
        const rootDir = getUploadsRootDir();
        const targetFullPath = path.resolve(rootDir, safeRelPath);

        if (!targetFullPath.startsWith(rootDir)) {
          return res.status(400).json({ success: false, error: 'Path penyimpanan tidak valid.' });
        }

        fs.mkdirSync(path.dirname(targetFullPath), { recursive: true });
        fs.writeFileSync(targetFullPath, file.buffer);

        return res.json({
          success: true,
          url: `/uploads/${safeRelPath}`,
          fileName: `${docType.toUpperCase()}.${ext}`,
          mimeType: resolvedMime,
          size: file.size,
        });
      } catch (err: any) {
        console.error('[ppdb/upload] Error:', err);
        return res.status(500).json({ success: false, error: 'Gagal menyimpan berkas unggahan.' });
      }
    });
  });

  /**
   * 2. Secure Public PPDB Registration Submission (server-enforced tenantId & SUBMITTED status)
   */
  router.post('/register', async (req: Request, res: Response) => {
    try {
      if (isRateLimited(req.ip || '', 'ppdb_register', 5, 15 * 60 * 1000)) {
        return res.status(429).json({ success: false, error: 'Terlalu banyak percobaan pendaftaran. Silakan tunggu beberapa menit.' });
      }

      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const check = await validateActivePpdbTenant(tenantId);
      if (!check.ok) {
        return res.status(check.status || 403).json({ success: false, error: check.error || 'Akses ditolak.' });
      }

      const fullName = sanitizeText(req.body?.fullName, 120);
      const phoneRaw = sanitizeText(req.body?.phone, 30);
      const phoneNormalized = normalizePhoneDigits(phoneRaw);
      const schoolOrigin = sanitizeText(req.body?.schoolOrigin, 150);
      const kkUrl = String(req.body?.kkUrl || '').trim();
      const ktpUrl = String(req.body?.ktpUrl || '').trim();

      if (fullName.length < 3) {
        return res.status(400).json({ success: false, error: 'Nama lengkap calon siswa wajib diisi (minimal 3 karakter).' });
      }
      if (phoneNormalized.length < 9 || phoneNormalized.length > 16) {
        return res.status(400).json({ success: false, error: 'Nomor HP / WhatsApp aktif tidak valid.' });
      }
      if (schoolOrigin.length < 3) {
        return res.status(400).json({ success: false, error: 'Asal sekolah wajib diisi.' });
      }

      if (!isSafePpdbUploadUrl(kkUrl, tenantId)) {
        return res.status(400).json({ success: false, error: 'Berkas Kartu Keluarga (KK) wajib diunggah.' });
      }
      if (!isSafePpdbUploadUrl(ktpUrl, tenantId)) {
        return res.status(400).json({ success: false, error: 'Berkas KTP Orang Tua / Wali wajib diunggah.' });
      }

      const tenantCtx = await loadPpdbTenantContext(tenantId);
      const now = Date.now();
      const applicantId = `app_${now}_${crypto.randomBytes(5).toString('hex')}`;
      const requestedYear = sanitizeText(req.body?.academicYear, 20);
      const academicYear = resolveEffectivePpdbWaveDisplay({
        waveAcademicYear: requestedYear,
        activeAcademicYear: tenantCtx.activeAcademicYear,
      }).effectiveAcademicYear;
      const registrationNumber = generateRegNumber(getPpdbTargetStartYear(academicYear));
      const waveId = sanitizeText(req.body?.waveId, 80) || 'DEFAULT';
      const applicantType = sanitizeText(req.body?.applicantType, 60) || 'REGULER';
      const genderRaw = String(req.body?.gender || 'L').toUpperCase();
      const gender = genderRaw === 'P' ? 'P' : 'L';
      const origin = resolvePpdbPublicOrigin(req, tenantCtx.portalBaseUrl);
      const basePath = resolveTenantPpdbBasePath({
        origin,
        configuredBaseUrl: tenantCtx.portalBaseUrl,
        subdomain: tenantCtx.subdomain,
        customDomain: tenantCtx.customDomain,
        requestedBasePath: req.body?.basePath,
      });
      const statusCheckUrl = buildPpdbStatusCheckUrl(origin, basePath, registrationNumber);

      const applicantDoc = {
        id: applicantId,
        tenantId,
        registrationNumber,
        academicYear,
        waveId,
        status: 'SUBMITTED', // Server-enforced, immune to client mass-assignment
        applicantType,
        fullName,
        nationalId: sanitizeText(req.body?.nationalId, 32),
        nisn: sanitizeText(req.body?.nisn, 20),
        birthPlace: sanitizeText(req.body?.birthPlace, 80),
        birthDate: sanitizeText(req.body?.birthDate, 20),
        gender,
        address: sanitizeText(req.body?.address, 300),
        phone: phoneRaw,
        phoneNormalized,
        parentName: sanitizeText(req.body?.parentName, 120),
        email: sanitizeText(req.body?.email, 120).toLowerCase(),
        schoolOrigin,
        kkUrl,
        ktpUrl,
        source: 'PUBLIC_DIRECT_FORM',
        createdAt: now,
        updatedAt: now,
        createdBy: 'public_ppdb',
      };

      const pool = getDbPool();
      await pool.query(
        `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
         VALUES ('admission_applicants', ?, ?, ?, ?, ?)`,
        [applicantId, tenantId, JSON.stringify(applicantDoc), now, now]
      );

      // Also write an immutable admission audit entry
      const auditId = `aud_ppdb_${now}_${crypto.randomBytes(4).toString('hex')}`;
      const auditDoc = {
        id: auditId,
        tenantId,
        applicantId,
        action: 'PUBLIC_REGISTRATION_SUBMITTED',
        performedBy: 'public_ppdb',
        performedByName: fullName,
        details: `Pendaftaran online mandiri dengan No. Registrasi ${registrationNumber} (KK & KTP terlampir).`,
        timestamp: now,
      };
      await pool.query(
        `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
         VALUES ('admission_audits', ?, ?, ?, ?, ?)`,
        [auditId, tenantId, JSON.stringify(auditDoc), now, now]
      );

      // Non-blocking WhatsApp notifications with anti-abuse relay/fan-out protection:
      // - Max 2 student WA messages per target phone per 15 min
      // - Max 25 public PPDB WA bursts per tenant per 15 min
      // - Max 5 committee targets per public registration fan-out
      const schoolName = check.schoolName || tenantId;
      const studentWaTarget = normalizeWaPhoneToIntl(phoneRaw);
      const allowStudentWa =
        Boolean(studentWaTarget) &&
        !isRateLimited(studentWaTarget, `ppdb_wa_phone:${tenantId}`, 2, 15 * 60 * 1000) &&
        !isRateLimited(tenantId, 'ppdb_wa_tenant_burst', 25, 15 * 60 * 1000);
      const cappedCommitteeTargets = tenantCtx.committeeWaTargets.slice(0, 5);
      const allowCommitteeWa =
        cappedCommitteeTargets.length > 0 &&
        !isRateLimited(tenantId, 'ppdb_wa_committee_burst', 25, 15 * 60 * 1000);

      const studentMsg = formatPpdbStudentRegistrationWa({
        schoolName,
        fullName,
        registrationNumber,
        academicYear,
        statusCheckUrl,
      });
      const committeeMsg = formatPpdbCommitteeNewApplicantWa({
        schoolName,
        fullName,
        schoolOrigin,
        applicantType,
        phone: phoneRaw,
        registrationNumber,
        academicYear,
      });

      const [studentWaRes, committeeDispatchRes] = await Promise.allSettled([
        allowStudentWa
          ? sendTenantWhatsAppSystem(tenantId, studentWaTarget, studentMsg)
          : Promise.resolve({ ok: false, code: 'WA_RATE_LIMITED' }),
        allowCommitteeWa
          ? dispatchCommitteeWaNotifications(cappedCommitteeTargets, (target) =>
              sendTenantWhatsAppSystem(tenantId, target, committeeMsg)
            )
          : Promise.resolve({ attemptedCount: 0, sentCount: 0, anySent: false }),
      ]);

      const studentWaSent = studentWaRes.status === 'fulfilled' && Boolean(studentWaRes.value?.ok);
      const committeeDispatch =
        committeeDispatchRes.status === 'fulfilled'
          ? committeeDispatchRes.value
          : { attemptedCount: 0, sentCount: 0, anySent: false };

      return res.json({
        success: true,
        applicantId,
        registrationNumber,
        academicYear,
        fullName,
        schoolOrigin,
        schoolName,
        status: 'SUBMITTED',
        createdAt: now,
        statusCheckUrl,
        committeeWaPhone: tenantCtx.committeeWaPhone || '',
        studentWaSent,
        committeeWaSent: committeeDispatch.anySent,
        committeeWaSentCount: committeeDispatch.sentCount,
      });
    } catch (err: any) {
      console.error('[ppdb/register] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyimpan formulir pendaftaran.' });
    }
  });

  /**
   * 3. Secure Public Status Check (requires BOTH Registration Number + Phone match; exposes zero PII/documents)
   */
  router.post('/check-status', async (req: Request, res: Response) => {
    try {
      if (isRateLimited(req.ip || '', 'ppdb_status', 30, 15 * 60 * 1000)) {
        return res.status(429).json({ success: false, error: 'Terlalu banyak permintaan pengecekan. Silakan coba sebentar lagi.' });
      }

      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const regNo = sanitizeText(req.body?.registrationNumber, 40).toUpperCase();
      const phoneNorm = normalizePhoneDigits(req.body?.phone);

      if (!tenantId || !regNo || phoneNorm.length < 9) {
        return res.status(400).json({
          success: false,
          error: 'Masukkan Nomor Pendaftaran dan Nomor HP yang digunakan saat mendaftar.',
        });
      }

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'admission_applicants' AND tenant_id = ?`,
        [tenantId]
      );

      let matched: any = null;
      for (const row of rows) {
        const d = JSON.parse(row.data);
        const docReg = String(d.registrationNumber || '').trim().toUpperCase();
        const docPhone = normalizePhoneDigits(d.phoneNormalized || d.phone);
        if (docReg === regNo && docPhone === phoneNorm) {
          matched = d;
          break;
        }
      }

      if (!matched) {
        return res.status(404).json({
          success: false,
          error: 'Data pendaftaran tidak ditemukan. Pastikan Nomor Pendaftaran dan Nomor HP sesuai.',
        });
      }

      const tenantCtx = await loadPpdbTenantContext(tenantId);

      // Return ONLY non-sensitive public status fields (never return KK/KTP URLs, NIK, or address)
      return res.json({
        success: true,
        data: {
          registrationNumber: matched.registrationNumber,
          fullName: matched.fullName,
          schoolOrigin: matched.schoolOrigin,
          applicantType: matched.applicantType || 'REGULER',
          academicYear: matched.academicYear || '',
          status: matched.status,
          createdAt: matched.createdAt,
          adminNotes: matched.adminNotes || '',
          reRegistrationStatus: matched.reRegistrationStatus || null,
          acceptanceMessage: matched.acceptanceMessage || '',
          voucherCode: matched.voucherCode || '',
          voucherTitle: matched.voucherTitle || '',
          voucherExpiresAt: matched.voucherExpiresAt || null,
          voucherRedeemedAt: matched.voucherRedeemedAt || null,
          voucherRedeemedBy: matched.voucherRedeemedBy || '',
          canReviseDocuments: matched.status === 'DOCUMENT_REVISION',
          committeeWaPhone: tenantCtx.committeeWaPhone || '',
        },
      });
    } catch (err: any) {
      console.error('[ppdb/check-status] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memeriksa status pendaftaran.' });
    }
  });

  /**
   * 4. Secure Public Revision Document Re-Upload (only allowed when status === DOCUMENT_REVISION and RegNo + Phone match)
   */
  router.post('/revise-documents', async (req: Request, res: Response) => {
    try {
      if (isRateLimited(req.ip || '', 'ppdb_revise', 15, 15 * 60 * 1000)) {
        return res.status(429).json({ success: false, error: 'Terlalu banyak percobaan unggah revisi. Silakan coba lagi nanti.' });
      }

      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const check = await validateActivePpdbTenant(tenantId);
      if (!check.ok) {
        return res.status(check.status || 403).json({ success: false, error: check.error || 'Akses ditolak.' });
      }

      const regNo = sanitizeText(req.body?.registrationNumber, 40).toUpperCase();
      const phoneNorm = normalizePhoneDigits(req.body?.phone);
      if (!regNo || phoneNorm.length < 9) {
        return res.status(400).json({ success: false, error: 'Nomor Pendaftaran dan Nomor HP wajib diisi.' });
      }

      const revCheck = validatePpdbRevisionInput({
        tenantId,
        kkUrl: req.body?.kkUrl,
        ktpUrl: req.body?.ktpUrl,
      });
      if (!revCheck.ok) {
        return res.status(400).json({ success: false, error: revCheck.error });
      }

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, data FROM app_documents WHERE collection_path = 'admission_applicants' AND tenant_id = ?`,
        [tenantId]
      );

      let matchedRow: { docId: string; data: any } | null = null;
      for (const row of rows) {
        const d = JSON.parse(row.data);
        const docReg = String(d.registrationNumber || '').trim().toUpperCase();
        const docPhone = normalizePhoneDigits(d.phoneNormalized || d.phone);
        if (docReg === regNo && docPhone === phoneNorm) {
          matchedRow = { docId: String(row.doc_id), data: d };
          break;
        }
      }

      if (!matchedRow) {
        return res.status(404).json({ success: false, error: 'Data pendaftaran tidak ditemukan.' });
      }

      if (matchedRow.data.status !== 'DOCUMENT_REVISION') {
        return res.status(400).json({
          success: false,
          error: 'Unggah ulang berkas hanya tersedia saat status pendaftaran memerlukan perbaikan berkas.',
        });
      }

      const now = Date.now();
      const previousAdminNotes = String(matchedRow.data.adminNotes || '').trim();
      const updatedDocs: string[] = [];
      if (revCheck.kkUrl) {
        matchedRow.data.kkUrl = revCheck.kkUrl;
        updatedDocs.push('KK');
      }
      if (revCheck.ktpUrl) {
        matchedRow.data.ktpUrl = revCheck.ktpUrl;
        updatedDocs.push('KTP');
      }
      matchedRow.data.status = 'SUBMITTED';
      matchedRow.data.adminNotes = '';
      matchedRow.data.updatedAt = now;

      await pool.query(
        `UPDATE app_documents SET data = ?, updated_at = ? WHERE collection_path = 'admission_applicants' AND doc_id = ? AND tenant_id = ?`,
        [JSON.stringify(matchedRow.data), now, matchedRow.docId, tenantId]
      );

      const auditReason = previousAdminNotes
        ? `Calon siswa (${matchedRow.data.fullName}) mengunggah ulang berkas revisi (${updatedDocs.join(', ')}). Catatan sebelumnya: ${previousAdminNotes}`
        : `Calon siswa (${matchedRow.data.fullName}) mengunggah ulang berkas revisi (${updatedDocs.join(', ')}).`;
      const auditId = `aud_ppdb_rev_${now}_${crypto.randomBytes(4).toString('hex')}`;
      const auditDoc = {
        id: auditId,
        tenantId,
        applicantId: matchedRow.docId,
        action: 'PUBLIC_REVISION_UPLOADED',
        actorId: matchedRow.data.fullName || 'public_ppdb',
        reason: auditReason,
        performedBy: 'public_ppdb',
        performedByName: matchedRow.data.fullName,
        details: auditReason,
        timestamp: now,
      };
      await pool.query(
        `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
         VALUES ('admission_audits', ?, ?, ?, ?, ?)`,
        [auditId, tenantId, JSON.stringify(auditDoc), now, now]
      );

      const tenantCtx = await loadPpdbTenantContext(tenantId);
      const revisionMsg = formatPpdbCommitteeRevisionWa({
        schoolName: check.schoolName || tenantId,
        fullName: matchedRow.data.fullName,
        registrationNumber: regNo,
        updatedDocs,
      });
      const committeeDispatch = await dispatchCommitteeWaNotifications(
        tenantCtx.committeeWaTargets,
        (target) => sendTenantWhatsAppSystem(tenantId, target, revisionMsg)
      );

      return res.json({
        success: true,
        status: 'SUBMITTED',
        updatedDocs,
        committeeWaSent: committeeDispatch.anySent,
        committeeWaSentCount: committeeDispatch.sentCount,
      });
    } catch (err: any) {
      console.error('[ppdb/revise-documents] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyimpan perbaikan berkas.' });
    }
  });

  /**
   * 5. Authenticated Staff Status Notification Dispatch (strictly reads persisted applicant state, rate-limited, non-blocking WA + wa.me fallback)
   */
  router.post('/notify-status', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const applicantId = sanitizeText(req.body?.applicantId, 120);
      if (!tenantId || !applicantId) {
        return res.status(400).json({ success: false, error: 'tenantId dan applicantId wajib diisi.' });
      }

      const access = await resolveCallerPpdbAccess(req, tenantId);
      if (!access.ok) {
        return res.status(access.status || 403).json({ success: false, error: access.error });
      }

      if (isRateLimited(`${tenantId}:${access.uid || req.ip}`, 'ppdb_notify', 30, 15 * 60 * 1000)) {
        return res.status(429).json({
          success: false,
          error: 'Terlalu banyak pengiriman notifikasi WA dalam waktu singkat. Silakan coba beberapa menit lagi.',
        });
      }

      const check = await validateActivePpdbTenant(tenantId);
      if (!check.ok) {
        return res.status(check.status || 403).json({ success: false, error: check.error });
      }

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'admission_applicants' AND doc_id = ? AND tenant_id = ? LIMIT 1`,
        [applicantId, tenantId]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Data pendaftar tidak ditemukan pada sekolah ini.' });
      }

      const applicant = JSON.parse(rows[0].data);
      const tenantCtx = await loadPpdbTenantContext(tenantId, { includeCommitteeRecipients: false });
      const origin = resolvePpdbPublicOrigin(req, tenantCtx.portalBaseUrl);
      const basePath = resolveTenantPpdbBasePath({
        origin,
        configuredBaseUrl: tenantCtx.portalBaseUrl,
        subdomain: tenantCtx.subdomain,
        customDomain: tenantCtx.customDomain,
      });
      const regNo = String(applicant.registrationNumber || applicantId);
      const statusCheckUrl = buildPpdbStatusCheckUrl(origin, basePath, regNo);

      // Strictly use persisted DB state (never allow client-supplied status/voucher forgery)
      const persistedStatus = String(applicant.status || '');
      const isAccepted = persistedStatus === 'SELECTED' || persistedStatus === 'ENROLLED';
      const message = formatPpdbStatusUpdateWa({
        schoolName: check.schoolName || tenantId,
        fullName: String(applicant.fullName || 'Calon Siswa'),
        registrationNumber: regNo,
        status: persistedStatus,
        statusCheckUrl,
        adminNotes: String(applicant.adminNotes || ''),
        acceptanceMessage: isAccepted ? String(applicant.acceptanceMessage || '') : '',
        voucherCode: isAccepted ? String(applicant.voucherCode || '') : '',
        voucherTitle: isAccepted ? String(applicant.voucherTitle || '') : '',
        voucherExpiresAt: isAccepted ? applicant.voucherExpiresAt || null : null,
      });

      const targetPhone = normalizeWaPhoneToIntl(applicant.phone);
      const waFallbackUrl = buildWhatsAppFallbackUrl(applicant.phone, message);

      let waSent = false;
      let waError = '';
      if (targetPhone.length >= 10) {
        const waRes = await sendTenantWhatsAppSystem(tenantId, targetPhone, message);
        waSent = Boolean(waRes.ok);
        if (!waSent) {
          waError = waRes.error || 'Token Fonnte belum diatur.';
        }
      } else {
        waError = 'Nomor HP/WA calon siswa tidak valid.';
      }

      return res.json({
        success: true,
        waSent,
        waError,
        waFallbackUrl,
        statusCheckUrl,
      });
    } catch (err: any) {
      console.error('[ppdb/notify-status] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memproses notifikasi WhatsApp PPDB.' });
    }
  });

  /**
   * 6. Atomic Server-Side Single-Use Acceptance Voucher Redemption (SELECT ... FOR UPDATE + expiry check)
   */
  router.post('/redeem-voucher', async (req: Request, res: Response) => {
    const tenantId = sanitizeTenantId(req.body?.tenantId);
    const applicantId = sanitizeText(req.body?.applicantId, 120);
    if (!tenantId || !applicantId) {
      return res.status(400).json({ success: false, error: 'tenantId dan applicantId wajib diisi.' });
    }

    const access = await resolveCallerPpdbAccess(req, tenantId);
    if (!access.ok) {
      return res.status(access.status || 403).json({ success: false, error: access.error });
    }

    const pool = getDbPool();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'admission_applicants' AND doc_id = ? AND tenant_id = ? FOR UPDATE`,
        [applicantId, tenantId]
      );
      if (rows.length === 0) {
        await conn.rollback();
        return res.status(404).json({ success: false, error: 'Data pendaftar tidak ditemukan pada sekolah ini.' });
      }

      const applicant = JSON.parse(rows[0].data);
      const now = Date.now();
      if (applicant.status === 'WITHDRAWN' || applicant.voucherVoidedAt) {
        await conn.rollback();
        return res.status(400).json({ success: false, error: 'Kupon tidak berlaku karena pendaftar telah mengundurkan diri / dibatalkan.' });
      }
      if (!String(applicant.voucherCode || '').trim()) {
        await conn.rollback();
        return res.status(400).json({ success: false, error: 'Pendaftar ini tidak memiliki kupon manfaat aktif.' });
      }
      if (applicant.voucherRedeemedAt) {
        await conn.rollback();
        return res.status(409).json({ success: false, error: 'Kupon manfaat ini sudah pernah diambil sebelumnya.' });
      }
      if (applicant.voucherExpiresAt && now > Number(applicant.voucherExpiresAt)) {
        await conn.rollback();
        return res.status(400).json({ success: false, error: 'Kupon manfaat sudah melewati masa berlaku (kedaluwarsa).' });
      }

      const actorName = sanitizeText(req.body?.actorName, 120) || access.displayName || 'Petugas TU';
      applicant.voucherRedeemedAt = now;
      applicant.voucherRedeemedBy = actorName;
      applicant.updatedAt = now;

      await conn.query(
        `UPDATE app_documents SET data = ?, updated_at = ? WHERE collection_path = 'admission_applicants' AND doc_id = ? AND tenant_id = ?`,
        [JSON.stringify(applicant), now, applicantId, tenantId]
      );

      const auditId = `aud_ppdb_vch_${now}_${crypto.randomBytes(4).toString('hex')}`;
      const reason = `Kupon ${applicant.voucherCode} (${applicant.voucherTitle || 'Manfaat Penerimaan'}) diserahkan oleh ${actorName}.`;
      const auditDoc = {
        id: auditId,
        tenantId,
        applicantId,
        action: 'VOUCHER_REDEEMED',
        actorId: access.uid || actorName,
        reason,
        timestamp: now,
      };
      await conn.query(
        `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
         VALUES ('admission_audits', ?, ?, ?, ?, ?)`,
        [auditId, tenantId, JSON.stringify(auditDoc), now, now]
      );

      await conn.commit();
      return res.json({
        success: true,
        voucherRedeemedAt: now,
        voucherRedeemedBy: actorName,
      });
    } catch (err: any) {
      await conn.rollback();
      console.error('[ppdb/redeem-voucher] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memproses pengambilan kupon.' });
    } finally {
      conn.release();
    }
  });

  /**
   * 7. Panitia Confirms Re-Registration (Daftar Ulang) for a SELECTED applicant (works for both Public & Portal applicants)
   */
  router.post('/confirm-reregistration', async (req: Request, res: Response) => {
    const tenantId = sanitizeTenantId(req.body?.tenantId);
    const applicantId = sanitizeText(req.body?.applicantId, 120);
    if (!tenantId || !applicantId) {
      return res.status(400).json({ success: false, error: 'tenantId dan applicantId wajib diisi.' });
    }

    const access = await resolveCallerPpdbAccess(req, tenantId);
    if (!access.ok) {
      return res.status(access.status || 403).json({ success: false, error: access.error });
    }

    const pool = getDbPool();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'admission_applicants' AND doc_id = ? AND tenant_id = ? FOR UPDATE`,
        [applicantId, tenantId]
      );
      if (rows.length === 0) {
        await conn.rollback();
        return res.status(404).json({ success: false, error: 'Data pendaftar tidak ditemukan.' });
      }

      const applicant = JSON.parse(rows[0].data);
      if (applicant.status !== 'SELECTED' && applicant.status !== 'ENROLLED') {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          error: 'Daftar ulang hanya dapat dikonfirmasi untuk pendaftar berstatus Lulus (SELECTED).',
        });
      }

      const now = Date.now();
      applicant.status = 'ENROLLED';
      applicant.reRegistrationStatus = 'COMPLETED';
      applicant.publishedAt = applicant.publishedAt || now;
      applicant.enrolledBy = access.uid;
      applicant.updatedAt = now;

      await conn.query(
        `UPDATE app_documents SET data = ?, updated_at = ? WHERE collection_path = 'admission_applicants' AND doc_id = ? AND tenant_id = ?`,
        [JSON.stringify(applicant), now, applicantId, tenantId]
      );

      const auditId = `aud_ppdb_rereg_${now}_${crypto.randomBytes(4).toString('hex')}`;
      const auditDoc = {
        id: auditId,
        tenantId,
        applicantId,
        action: 'RE_REGISTRATION_COMPLETED',
        actorId: access.uid || 'panitia',
        reason: `Daftar ulang dikonfirmasi oleh Panitia (${access.displayName || access.uid}).`,
        timestamp: now,
      };
      await conn.query(
        `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
         VALUES ('admission_audits', ?, ?, ?, ?, ?)`,
        [auditId, tenantId, JSON.stringify(auditDoc), now, now]
      );

      await conn.commit();
      return res.json({ success: true, status: 'ENROLLED', reRegistrationStatus: 'COMPLETED' });
    } catch (err: any) {
      await conn.rollback();
      console.error('[ppdb/confirm-reregistration] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal mengonfirmasi daftar ulang.' });
    } finally {
      conn.release();
    }
  });

  /**
   * 8. Single or Bulk Conversion of PPDB Applicants -> Active Students (works for BOTH PUBLIC_DIRECT_FORM & PORTAL_ACCOUNT)
   */
  router.post('/convert-to-student', async (req: Request, res: Response) => {
    const tenantId = sanitizeTenantId(req.body?.tenantId);
    const rawIds: string[] = Array.isArray(req.body?.applicantIds)
      ? req.body.applicantIds
      : req.body?.applicantId
        ? [req.body.applicantId]
        : [];
    const applicantIds = Array.from(
      new Set(rawIds.map((id) => sanitizeText(id, 120)).filter(Boolean))
    );
    const assignedClassName = sanitizeText(req.body?.className, 80);
    const autoCompleteReRegistration = Boolean(req.body?.autoCompleteReRegistration);

    if (!tenantId || applicantIds.length === 0) {
      return res.status(400).json({ success: false, error: 'tenantId dan minimal 1 applicantId wajib diisi.' });
    }
    if (applicantIds.length > 200) {
      return res.status(400).json({ success: false, error: 'Maksimal 200 pendaftar per sekali tarik massal.' });
    }

    const access = await resolveCallerPpdbAccess(req, tenantId);
    if (!access.ok) {
      return res.status(access.status || 403).json({ success: false, error: access.error });
    }

    const pool = getDbPool();
    const results: Array<{
      applicantId: string;
      fullName?: string;
      ok: boolean;
      studentUid?: string;
      skipped?: boolean;
      error?: string;
    }> = [];

    for (const applicantId of applicantIds) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const [appRows] = await conn.query<RowDataPacket[]>(
          `SELECT data FROM app_documents WHERE collection_path = 'admission_applicants' AND doc_id = ? AND tenant_id = ? FOR UPDATE`,
          [applicantId, tenantId]
        );
        if (appRows.length === 0) {
          await conn.rollback();
          results.push({ applicantId, ok: false, error: 'Pendaftar tidak ditemukan.' });
          continue;
        }

        const applicant = JSON.parse(appRows[0].data);
        applicant.id = applicant.id || applicantId;

        let existingUser: Record<string, any> | null = null;
        const candidateUserId =
          String(applicant.convertedStudentUid || '').trim() ||
          (applicant.createdBy && applicant.createdBy !== 'public_ppdb' ? String(applicant.createdBy).trim() : '');

        if (candidateUserId) {
          const [uRows] = await conn.query<RowDataPacket[]>(
            `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'users' AND doc_id = ? LIMIT 1 FOR UPDATE`,
            [candidateUserId]
          );
          if (uRows.length > 0) {
            const parsedUser = JSON.parse(uRows[0].data);
            const uTenant = sanitizeTenantId(parsedUser?.tenantId || uRows[0].tenant_id || '');
            const uRoles = collectNormalizedRolesFromDoc(parsedUser);
            const hasPrivilegedOrNonApplicantRole = uRoles.some(
              (r) => r !== 'applicant' && r !== 'student'
            );
            const isSameTenantApplicant =
              (!uTenant || uTenant === tenantId) &&
              !hasPrivilegedOrNonApplicantRole &&
              parsedUser?.isPlatformAdmin !== true;
            if (isSameTenantApplicant) {
              existingUser = parsedUser;
            } else {
              // Never overwrite cross-tenant or staff/privileged user accounts; force fresh ppdb_stu_* UID
              applicant.createdBy = 'public_ppdb';
              if (applicant.convertedStudentUid === candidateUserId) {
                await conn.rollback();
                results.push({
                  applicantId,
                  fullName: applicant.fullName,
                  ok: false,
                  error: 'UID target milik akun lain/berhak istimewa; konversi dibatalkan demi keamanan.',
                });
                continue;
              }
            }
          }
        }

        const eligibility = evaluateConversionEligibility(applicant, existingUser, {
          autoCompleteReRegistration,
        });
        if (!eligibility.ok) {
          await conn.rollback();
          results.push({
            applicantId,
            fullName: applicant.fullName,
            ok: false,
            skipped: String(eligibility.error || '').includes('sudah dikonversi'),
            error: eligibility.error,
          });
          continue;
        }

        const now = Date.now();
        const built = buildConvertedStudentRecords({
          applicant,
          tenantId,
          existingUser,
          assignedClassName,
          actorUid: access.uid || 'panitia',
          now,
        });

        // Strip any residual privileged fields defensively before persisting
        delete (built.userDoc as any).isPlatformAdmin;
        delete (built.userDoc as any).roles;
        if (Array.isArray((built.userDoc as any).additionalRoles)) {
          (built.userDoc as any).additionalRoles = [];
        }

        // Verify neither target user doc nor academic profile belongs to another tenant
        const [conflictUserRows] = await conn.query<RowDataPacket[]>(
          `SELECT tenant_id FROM app_documents WHERE collection_path = 'users' AND doc_id = ? LIMIT 1 FOR UPDATE`,
          [built.studentUid]
        );
        if (
          conflictUserRows.length > 0 &&
          conflictUserRows[0].tenant_id &&
          sanitizeTenantId(conflictUserRows[0].tenant_id) !== tenantId
        ) {
          await conn.rollback();
          results.push({
            applicantId,
            fullName: applicant.fullName,
            ok: false,
            error: 'Konflik kepemilikan akun lintas sekolah; konversi ditolak.',
          });
          continue;
        }

        // 1. Upsert users doc (active student, scoped strictly to tenantId)
        await conn.query(
          `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
           VALUES ('users', ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = VALUES(updated_at)`,
          [built.studentUid, tenantId, JSON.stringify(built.userDoc), built.userDoc.createdAt || now, now]
        );

        // 2. Upsert tenant_memberships doc
        await conn.query(
          `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
           VALUES ('tenant_memberships', ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = VALUES(updated_at)`,
          [built.membershipDocId, tenantId, JSON.stringify(built.membershipDoc), now, now]
        );

        // 3. Upsert student_academic_profiles doc
        await conn.query(
          `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
           VALUES ('student_academic_profiles', ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = VALUES(updated_at)`,
          [built.academicProfileDocId, tenantId, JSON.stringify(built.academicProfileDoc), now, now]
        );

        // 4. Update admission_applicants doc
        const updatedApplicant = { ...applicant, ...built.applicantPatch };
        await conn.query(
          `UPDATE app_documents SET data = ?, updated_at = ? WHERE collection_path = 'admission_applicants' AND doc_id = ? AND tenant_id = ?`,
          [JSON.stringify(updatedApplicant), now, applicantId, tenantId]
        );

        // 5. Audit trail
        const auditId = `aud_ppdb_conv_${now}_${crypto.randomBytes(4).toString('hex')}`;
        const auditDoc = {
          id: auditId,
          tenantId,
          applicantId,
          action: 'CONVERSION_COMPLETED',
          actorId: access.uid || 'panitia',
          reason: `Berhasil ditarik menjadi Siswa Aktif (UID: ${built.studentUid}${assignedClassName ? `, Kelas: ${assignedClassName}` : ''}) oleh ${access.displayName || access.uid}.`,
          timestamp: now,
        };
        await conn.query(
          `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
           VALUES ('admission_audits', ?, ?, ?, ?, ?)`,
          [auditId, tenantId, JSON.stringify(auditDoc), now, now]
        );

        await conn.commit();
        results.push({
          applicantId,
          fullName: applicant.fullName,
          ok: true,
          studentUid: built.studentUid,
        });
      } catch (err: any) {
        await conn.rollback();
        console.error('[ppdb/convert-to-student] Error:', err);
        results.push({ applicantId, ok: false, error: err?.message || 'Gagal mengonversi pendaftar.' });
      } finally {
        conn.release();
      }
    }

    const convertedCount = results.filter((r) => r.ok).length;
    const skippedCount = results.filter((r) => r.skipped).length;
    const failedCount = results.filter((r) => !r.ok && !r.skipped).length;

    if (applicantIds.length === 1 && convertedCount === 0) {
      return res.status(400).json({
        success: false,
        error: results[0]?.error || 'Gagal mengonversi pendaftar menjadi siswa.',
        results,
      });
    }

    return res.json({
      success: true,
      convertedCount,
      skippedCount,
      failedCount,
      studentUid: results[0]?.studentUid,
      results,
    });
  });

  /**
   * 9. Withdraw / Cancel Accepted or Enrolled Applicant (WITHDRAWN) with Safe Student Data Rollback
   */
  router.post('/withdraw', async (req: Request, res: Response) => {
    const tenantId = sanitizeTenantId(req.body?.tenantId);
    const applicantId = sanitizeText(req.body?.applicantId, 120);
    const reason = sanitizeText(req.body?.reason, 400);
    const studentDataAction: 'delete' | 'deactivate' =
      req.body?.studentDataAction === 'deactivate' ? 'deactivate' : 'delete';

    if (!tenantId || !applicantId) {
      return res.status(400).json({ success: false, error: 'tenantId dan applicantId wajib diisi.' });
    }
    if (!reason || reason.length < 3) {
      return res.status(400).json({ success: false, error: 'Alasan pembatalan / pengunduran diri wajib diisi.' });
    }

    const access = await resolveCallerPpdbAccess(req, tenantId);
    if (!access.ok) {
      return res.status(access.status || 403).json({ success: false, error: access.error });
    }

    const pool = getDbPool();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [appRows] = await conn.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'admission_applicants' AND doc_id = ? AND tenant_id = ? FOR UPDATE`,
        [applicantId, tenantId]
      );
      if (appRows.length === 0) {
        await conn.rollback();
        return res.status(404).json({ success: false, error: 'Data pendaftar tidak ditemukan.' });
      }

      const applicant = JSON.parse(appRows[0].data);
      applicant.id = applicant.id || applicantId;

      const candidateStudentUid =
        String(applicant.convertedStudentUid || '').trim() ||
        (applicant.createdBy && applicant.createdBy !== 'public_ppdb' ? String(applicant.createdBy).trim() : '');

      let existingUser: Record<string, any> | null = null;
      if (candidateStudentUid) {
        const [uRows] = await conn.query<RowDataPacket[]>(
          `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'users' AND doc_id = ? AND tenant_id = ? LIMIT 1 FOR UPDATE`,
          [candidateStudentUid, tenantId]
        );
        if (uRows.length > 0) {
          const parsedU = JSON.parse(uRows[0].data);
          const uRoles = collectNormalizedRolesFromDoc(parsedU);
          const isSafeTarget =
            !uRoles.some((r) => isPlatformRole(r) || (r !== 'student' && r !== 'applicant')) &&
            canSafelyDeleteUserAccount(parsedU);
          if (isSafeTarget) {
            existingUser = parsedU;
          }
        }
      }

      const now = Date.now();
      const plan = buildWithdrawalPlan({
        applicant,
        existingUser,
        reason,
        actorUid: access.uid || 'panitia',
        actorName: access.displayName || access.uid || 'Panitia PPDB',
        studentDataAction,
        now,
      });

      // 1. Update applicant status -> WITHDRAWN (+ void voucher & free quota)
      await conn.query(
        `UPDATE app_documents SET data = ?, updated_at = ? WHERE collection_path = 'admission_applicants' AND doc_id = ? AND tenant_id = ?`,
        [JSON.stringify(plan.applicantPatch), now, applicantId, tenantId]
      );

      // 2. Rollback student data ONLY when verified same-tenant non-privileged student account
      if (plan.targetStudentUid && existingUser) {
        if (plan.studentAction === 'delete') {
          await conn.query(
            `DELETE FROM app_documents WHERE collection_path = 'users' AND doc_id = ? AND tenant_id = ?`,
            [plan.targetStudentUid, tenantId]
          );
          await conn.query(
            `DELETE FROM app_documents WHERE collection_path = 'tenant_memberships' AND tenant_id = ? AND (doc_id = ? OR JSON_UNQUOTE(JSON_EXTRACT(data, '$.userId')) = ?)`,
            [tenantId, `mem_${tenantId}_${plan.targetStudentUid}`.slice(0, 190), plan.targetStudentUid]
          );
          await conn.query(
            `DELETE FROM app_documents WHERE collection_path = 'student_academic_profiles' AND tenant_id = ? AND (doc_id = ? OR JSON_UNQUOTE(JSON_EXTRACT(data, '$.userId')) = ?)`,
            [tenantId, `sap_${plan.targetStudentUid}`.slice(0, 190), plan.targetStudentUid]
          );
        } else if (plan.studentAction === 'deactivate' && plan.deactivatedUserPatch) {
          await conn.query(
            `UPDATE app_documents SET data = ?, updated_at = ? WHERE collection_path = 'users' AND doc_id = ? AND tenant_id = ?`,
            [JSON.stringify(plan.deactivatedUserPatch), now, plan.targetStudentUid, tenantId]
          );
          // Mark academic profile withdrawn (scoped to tenantId)
          const [profRows] = await conn.query<RowDataPacket[]>(
            `SELECT doc_id, data FROM app_documents WHERE collection_path = 'student_academic_profiles' AND tenant_id = ? AND (doc_id = ? OR JSON_UNQUOTE(JSON_EXTRACT(data, '$.userId')) = ?)`,
            [tenantId, `sap_${plan.targetStudentUid}`.slice(0, 190), plan.targetStudentUid]
          );
          for (const pr of profRows) {
            try {
              const pObj = JSON.parse(pr.data);
              pObj.status = 'withdrawn';
              delete pObj.className;
              pObj.updatedAt = now;
              await conn.query(
                `UPDATE app_documents SET data = ?, updated_at = ? WHERE collection_path = 'student_academic_profiles' AND doc_id = ? AND tenant_id = ?`,
                [JSON.stringify(pObj), now, pr.doc_id, tenantId]
              );
            } catch {
              // ignore
            }
          }
          // Disable tenant membership (scoped to tenantId)
          const [memRows] = await conn.query<RowDataPacket[]>(
            `SELECT doc_id, data FROM app_documents WHERE collection_path = 'tenant_memberships' AND tenant_id = ? AND (doc_id = ? OR JSON_UNQUOTE(JSON_EXTRACT(data, '$.userId')) = ?)`,
            [tenantId, `mem_${tenantId}_${plan.targetStudentUid}`.slice(0, 190), plan.targetStudentUid]
          );
          for (const mr of memRows) {
            try {
              const mObj = JSON.parse(mr.data);
              mObj.status = 'disabled';
              mObj.updatedAt = now;
              await conn.query(
                `UPDATE app_documents SET data = ?, updated_at = ? WHERE collection_path = 'tenant_memberships' AND doc_id = ? AND tenant_id = ?`,
                [JSON.stringify(mObj), now, mr.doc_id, tenantId]
              );
            } catch {
              // ignore
            }
          }
        }
      }

      // 3. Cancel any unpaid ADM-* invoices linked to this applicant
      const [invRows] = await conn.query<RowDataPacket[]>(
        `SELECT doc_id, data FROM app_documents WHERE collection_path = 'finance_invoices' AND tenant_id = ?`,
        [tenantId]
      );
      for (const ir of invRows) {
        try {
          const inv = JSON.parse(ir.data);
          const isMatch =
            String(inv.invoiceNumber || '').startsWith('ADM-') &&
            inv.status === 'unpaid' &&
            (inv.applicantId === applicantId ||
              inv.studentId === applicantId ||
              (plan.targetStudentUid && inv.studentId === plan.targetStudentUid));
          if (isMatch) {
            inv.status = 'cancelled';
            inv.cancelledReason = `PPDB Dibatalkan: ${reason}`;
            inv.updatedAt = now;
            await conn.query(
              `UPDATE app_documents SET data = ?, updated_at = ? WHERE collection_path = 'finance_invoices' AND doc_id = ?`,
              [JSON.stringify(inv), now, ir.doc_id]
            );
          }
        } catch {
          // ignore
        }
      }

      // 4. Write immutable audit entry
      const auditId = `aud_ppdb_wdr_${now}_${crypto.randomBytes(4).toString('hex')}`;
      const actionNote =
        plan.studentAction === 'delete'
          ? 'Data akun siswa dihapus.'
          : plan.studentAction === 'deactivate'
            ? 'Akun siswa dinonaktifkan (withdrawn).'
            : 'Belum dikonversi ke data siswa.';
      const auditDoc = {
        id: auditId,
        tenantId,
        applicantId,
        action: 'APPLICANT_WITHDRAWN',
        actorId: access.uid || 'panitia',
        reason: `Mengundurkan diri / dibatalkan: ${reason}. ${actionNote}${plan.voidedVoucher ? ' Kupon manfaat dihanguskan.' : ''}`,
        timestamp: now,
      };
      await conn.query(
        `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
         VALUES ('admission_audits', ?, ?, ?, ?, ?)`,
        [auditId, tenantId, JSON.stringify(auditDoc), now, now]
      );

      await conn.commit();
      return res.json({
        success: true,
        status: 'WITHDRAWN',
        studentAction: plan.studentAction,
        voidedVoucher: plan.voidedVoucher,
      });
    } catch (err: any) {
      await conn.rollback();
      console.error('[ppdb/withdraw] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memproses pembatalan pendaftar.' });
    } finally {
      conn.release();
    }
  });

  /**
   * 10. Permanently Delete Applicant Record (for duplicate/fake/withdrawn entries) + Safe Cleanup of PPDB Student Data & Uploaded Files
   */
  router.post('/delete-applicant', async (req: Request, res: Response) => {
    const tenantId = sanitizeTenantId(req.body?.tenantId);
    const applicantId = sanitizeText(req.body?.applicantId, 120);
    if (!tenantId || !applicantId) {
      return res.status(400).json({ success: false, error: 'tenantId dan applicantId wajib diisi.' });
    }

    const access = await resolveCallerPpdbAccess(req, tenantId);
    if (!access.ok) {
      return res.status(access.status || 403).json({ success: false, error: access.error });
    }

    const pool = getDbPool();
    const conn = await pool.getConnection();
    const filesToRemove: string[] = [];

    try {
      await conn.beginTransaction();
      const [appRows] = await conn.query<RowDataPacket[]>(
        `SELECT data FROM app_documents WHERE collection_path = 'admission_applicants' AND doc_id = ? AND tenant_id = ? FOR UPDATE`,
        [applicantId, tenantId]
      );
      if (appRows.length === 0) {
        await conn.rollback();
        return res.status(404).json({ success: false, error: 'Data pendaftar tidak ditemukan.' });
      }

      const applicant = JSON.parse(appRows[0].data);
      const targetStudentUid = String(applicant.convertedStudentUid || '').trim();

      // If applicant was converted, clean up pure same-tenant PPDB student account safely
      if (targetStudentUid) {
        const [uRows] = await conn.query<RowDataPacket[]>(
          `SELECT data FROM app_documents WHERE collection_path = 'users' AND doc_id = ? AND tenant_id = ? LIMIT 1 FOR UPDATE`,
          [targetStudentUid, tenantId]
        );
        const existingUser = uRows.length > 0 ? JSON.parse(uRows[0].data) : null;
        if (existingUser && canSafelyDeleteUserAccount(existingUser)) {
          await conn.query(
            `DELETE FROM app_documents WHERE collection_path = 'users' AND doc_id = ? AND tenant_id = ?`,
            [targetStudentUid, tenantId]
          );
          await conn.query(
            `DELETE FROM app_documents WHERE collection_path = 'tenant_memberships' AND tenant_id = ? AND (doc_id = ? OR JSON_UNQUOTE(JSON_EXTRACT(data, '$.userId')) = ?)`,
            [tenantId, `mem_${tenantId}_${targetStudentUid}`.slice(0, 190), targetStudentUid]
          );
          await conn.query(
            `DELETE FROM app_documents WHERE collection_path = 'student_academic_profiles' AND tenant_id = ? AND (doc_id = ? OR JSON_UNQUOTE(JSON_EXTRACT(data, '$.userId')) = ?)`,
            [tenantId, `sap_${targetStudentUid}`.slice(0, 190), targetStudentUid]
          );
        }
      }

      // Collect uploaded KK & KTP file paths for post-commit cleanup
      const expectedPrefix = `/uploads/ppdb/${tenantId}/`;
      for (const rawUrl of [applicant.kkUrl, applicant.ktpUrl]) {
        if (typeof rawUrl === 'string' && rawUrl.startsWith(expectedPrefix)) {
          filesToRemove.push(rawUrl.slice('/uploads/'.length));
        }
      }

      // Delete admission documents, audits, and applicant record
      await conn.query(
        `DELETE FROM app_documents WHERE collection_path = 'admission_documents' AND tenant_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(data, '$.applicantId')) = ?`,
        [tenantId, applicantId]
      );
      await conn.query(
        `DELETE FROM app_documents WHERE collection_path = 'admission_audits' AND tenant_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(data, '$.applicantId')) = ?`,
        [tenantId, applicantId]
      );
      await conn.query(
        `DELETE FROM app_documents WHERE collection_path = 'admission_applicants' AND doc_id = ? AND tenant_id = ?`,
        [applicantId, tenantId]
      );

      await conn.commit();

      // Best-effort cleanup of KK/KTP files on disk strictly inside uploads/ppdb/<tenantId>/
      const rootDir = getUploadsRootDir();
      const tenantUploadDir = path.resolve(rootDir, 'ppdb', tenantId);
      const tenantUploadPrefix = tenantUploadDir.endsWith(path.sep)
        ? tenantUploadDir
        : `${tenantUploadDir}${path.sep}`;
      for (const relPath of filesToRemove) {
        try {
          const full = path.resolve(rootDir, relPath);
          if (full.startsWith(tenantUploadPrefix) && fs.existsSync(full)) {
            fs.unlinkSync(full);
          }
        } catch {
          // non-blocking file cleanup
        }
      }

      return res.json({ success: true, deletedApplicantId: applicantId });
    } catch (err: any) {
      await conn.rollback();
      console.error('[ppdb/delete-applicant] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menghapus data pendaftar.' });
    } finally {
      conn.release();
    }
  });

  return router;
}
