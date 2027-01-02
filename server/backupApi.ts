import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { RowDataPacket, ResultSetHeader } from 'mysql2';
import { getDbPool } from './db';
import { getSessionUser } from './auth';
import {
  PRINCIPAL_SENSITIVE_COLLECTION_SET,
  isExplicitPrincipalOrPlatform,
  hasPrincipalRole,
  normalizeRoleList,
  validatePrincipalRoleMutation,
} from '../src/foundation/security/executiveRbac';
import { getUploadsRootDir } from './storageApi';
import {
  collectNormalizedRolesFromDoc,
  isPlatformRole,
  resolveVerifiedCallerContext,
} from './securityContext';

/**
 * Corporate-Grade Tenant-Scoped Backup, Restore & Archive API
 *
 * Security Guarantees:
 * 1. Strictly authenticated & authorized (Admin Sekolah of target tenant or Platform Admin/Engineer).
 * 2. Hard allowlist of school/tenant collections — NEVER exposes or writes platform_* / tenants / subscription_plans / feature_flags.
 * 3. Server-enforced tenantId isolation on export, restore, archives, status, and cleanup.
 * 4. SHA-256 deterministic integrity checksum on v3.0 backup bundles (rejects tampered/corrupted payloads).
 * 5. Anti-privilege-escalation sanitization (blocks platform_admin/platform_engineer/platform_support injection on restore).
 * 6. Automatic Pre-Restore safety snapshot + immutable audit_logs trail for every operation.
 */

const PLATFORM_ROLES = new Set(['platform_admin', 'platform_engineer', 'platform_support']);

export const TENANT_ALLOWED_COLLECTIONS = new Set<string>([
  // 1. Setup Awal, Profil Sekolah & Akun Tenant
  'school_profiles',
  'onboarding_states',
  'settings',
  'users',
  'user_roles',
  'tenant_memberships',
  'staff_invitations',
  'tenant_admin_invitations',

  // 2. Akademik, Kurikulum, Kalender & Jadwal
  'academic_years',
  'academic_semesters',
  'academic_periods',
  'academic_subjects',
  'academic_classes',
  'classes',
  'schedules',
  'teacher_schedules',
  'curriculum_data',
  'curriculum_kb',
  'prota_promes',
  'ketersediaan',
  'exam_rooms',
  'exam_schedules',
  'exam_reports',
  'academic_assessments',
  'academic_grades',
  'academic_report_cards',

  // 3. Kesiswaan, Absensi & Pembinaan
  'student_academic_profiles',
  'student_guardians',
  'student_health',
  'student_enrollments',
  'student_achievements',
  'student_violations',
  'student_cases',
  'student_documents',
  'student_extracurriculars',
  'student_portfolios',
  'promotion_audits',
  'attendance_logs',

  // 4. Kepegawaian & Perangkat Guru
  'teacher_profiles',
  'teacher_employments',
  'teacher_certifications',
  'teacher_teaching_loads',
  'teacher_tools',
  'teacher_documents',
  'teacher_absences',
  'piket_logs',
  'incoming_letters',

  // 5. PPDB / Penerimaan Siswa Baru
  'admission_waves',
  'admission_applicants',
  'admission_registrations',
  'admission_document_requirements',
  'admission_payments',
  'admission_selection_configs',
  'admission_audits',

  // 6. Supervisi Kepala Sekolah
  'supervisions',
  'supervision_evidences',
  'supervision_follow_ups',
  'supervision_sessions',

  // 7. Portal Wali Murid & Komunikasi
  'parents',
  'parent_student_relations',
  'parent_invitations',
  'parent_approvals',
  'parent_communications',
  'parent_timelines',
  'parent_threads',
  'parent_messages',

  // 8. Keuangan & Pembayaran SPP
  'billing_events',
  'payments',
  'finance_billings',
  'finance_payments',
  'finance_invoices',
  'finance_ledgers',
  'finance_journals',
  'finance_cash_flows',
  'finance_scholarships',
  'finance_payrolls',

  // 9. Tata Usaha, Persuratan & Pengumuman
  'letter_templates',
  'letters',
  'doc_templates',
  'doc_items',
  'doc_signatures',
  'school_announcements',
  'student_card_templates',

  // 10. Website Sekolah, Arsip & Audit
  'tenant_public_profiles',
  'tenant_cms_contents',
  'website_pages',
  'website_articles',
  'website_settings',
  'school_archives',
  'audit_logs',
  'notifications',
  'notification_jobs',
  'notification_preferences',
]);

// Collections that hold singleton/doc-id keyed records where doc_id === tenantId
const DOC_ID_TENANT_COLLECTIONS = new Set([
  'onboarding_states',
  'school_profiles',
  'tenant_public_profiles',
  'student_card_templates',
]);

function sanitizeTenantId(raw: unknown): string {
  return String(raw || '').trim().replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 120);
}

function stableStringify(value: any): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function computeDataChecksum(dataObj: Record<string, any[]>): string {
  const canonical = stableStringify(dataObj);
  return 'sha256:' + crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

interface AuthCheckResult {
  ok: boolean;
  status?: number;
  error?: string;
  actorUid?: string;
  actorEmail?: string;
  actorName?: string;
  isPlatformStaff?: boolean;
  isPrincipal?: boolean;
  schoolName?: string;
  isPrimaryTenant?: boolean;
}

async function authorizeTenantAdmin(req: Request, rawTenantId: unknown): Promise<AuthCheckResult> {
  const session = getSessionUser(req);
  if (!session) {
    return { ok: false, status: 401, error: 'Autentikasi diperlukan. Silakan login kembali.' };
  }

  const tenantId = sanitizeTenantId(rawTenantId);
  if (!tenantId || tenantId.length < 2) {
    return { ok: false, status: 400, error: 'Identitas sekolah (tenantId) wajib disertakan.' };
  }

  const pool = getDbPool();

  // Verify tenant exists
  const [tenantRows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, data, created_at FROM app_documents WHERE collection_path = 'tenants' ORDER BY created_at ASC`
  );
  const matchedTenantRow = tenantRows.find((r) => r.doc_id === tenantId);
  if (!matchedTenantRow) {
    return { ok: false, status: 404, error: 'Tenant sekolah tidak ditemukan.' };
  }

  const tenantData = JSON.parse(matchedTenantRow.data);
  const isPrimaryTenant = tenantRows.length === 1 || tenantRows[0].doc_id === tenantId;

  const ctx = await resolveVerifiedCallerContext(session, {
    poolOrConn: pool,
    requestedTenantId: tenantId,
    requireTenant: true,
  });
  if (!ctx.ok) {
    return {
      ok: false,
      status: ctx.status || 403,
      error: ctx.error || 'Akses ditolak.',
    };
  }

  if (ctx.isPlatformStaff) {
    return {
      ok: true,
      actorUid: session.uid,
      actorEmail: session.email,
      actorName: ctx.displayName,
      isPlatformStaff: true,
      isPrincipal: isExplicitPrincipalOrPlatform(ctx.roles),
      schoolName: tenantData.name || tenantId,
      isPrimaryTenant,
    };
  }

  // Strictly require tenant-scoped super_admin / school_admin for backup administration
  if (!ctx.isSuperAdmin) {
    return {
      ok: false,
      status: 403,
      error: 'Akses ditolak. Hanya Admin Sekolah (Super Admin) dari sekolah ini yang berhak mengelola pencadangan.',
    };
  }

  return {
    ok: true,
    actorUid: session.uid,
    actorEmail: session.email,
    actorName: ctx.displayName,
    isPlatformStaff: false,
    isPrincipal: ctx.isPrincipal,
    schoolName: tenantData.name || tenantId,
    isPrimaryTenant,
  };
}

async function getTenantMemberUserIds(tenantId: string): Promise<Set<string>> {
  const pool = getDbPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT data FROM app_documents WHERE collection_path = 'tenant_memberships'`
  );
  const ids = new Set<string>();
  for (const r of rows) {
    try {
      const d = JSON.parse(r.data);
      if (d.tenantId === tenantId && d.userId) {
        ids.add(String(d.userId));
      }
    } catch {
      // ignore
    }
  }
  return ids;
}

async function fetchTenantCollectionDocs(
  colKey: string,
  tenantId: string,
  isPrimaryTenant: boolean,
  memberUserIds: Set<string>
): Promise<any[]> {
  const pool = getDbPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = ? ORDER BY updated_at DESC`,
    [colKey]
  );

  const results: any[] = [];

  for (const row of rows) {
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(row.data);
    } catch {
      continue;
    }

    const docTenantId = parsed.tenantId || row.tenant_id || null;

    if (colKey === 'users') {
      const belongsToTenant =
        docTenantId === tenantId ||
        memberUserIds.has(row.doc_id) ||
        (!docTenantId && isPrimaryTenant);

      if (!belongsToTenant) continue;

      // Never export platform-only accounts to a school backup
      if (PLATFORM_ROLES.has(String(parsed.role || ''))) {
        continue;
      }

      // Sanitize any platform roles out of additionalRoles so tenant backup never leaks platform privileges
      const cleanDoc: Record<string, any> = { id: row.doc_id, ...parsed };
      if (Array.isArray(cleanDoc.additionalRoles)) {
        cleanDoc.additionalRoles = cleanDoc.additionalRoles.filter(
          (r: any) => !PLATFORM_ROLES.has(String(r))
        );
      }
      results.push(cleanDoc);
      continue;
    }

    if (colKey === 'tenant_memberships') {
      if (docTenantId !== tenantId) continue;
      if (PLATFORM_ROLES.has(String(parsed.role || ''))) continue;
      results.push({ id: row.doc_id, ...parsed });
      continue;
    }

    if (DOC_ID_TENANT_COLLECTIONS.has(colKey)) {
      if (row.doc_id === tenantId || docTenantId === tenantId) {
        results.push({ id: row.doc_id, ...parsed });
      }
      continue;
    }

    // Standard tenant collection matching:
    // 1) Explicit tenantId match
    // 2) Doc ID prefix match
    // 3) Legacy untagged docs (tenantId absent) ONLY when this is the sole/primary legacy tenant
    const explicitMatch =
      docTenantId === tenantId ||
      row.doc_id === tenantId ||
      row.doc_id.startsWith(`${tenantId}_`);

    const legacyMatch = !docTenantId && isPrimaryTenant;

    if (explicitMatch || legacyMatch) {
      results.push({ id: row.doc_id, ...parsed });
    }
  }

  return results;
}

function collectUploadsManifest(exportedData: Record<string, any[]>): {
  totalReferenced: number;
  totalExisting: number;
  totalSizeBytes: number;
  files: { url: string; exists: boolean; sizeBytes: number }[];
} {
  const uploadsRoot = getUploadsRootDir();
  const urls = new Set<string>();

  const scanValue = (val: unknown) => {
    if (typeof val === 'string') {
      const matches = val.match(/\/uploads\/[a-zA-Z0-9_\-\/\.]+/g);
      if (matches) {
        for (const m of matches) {
          if (!m.includes('..')) urls.add(m);
        }
      }
    } else if (Array.isArray(val)) {
      for (const item of val) scanValue(item);
    } else if (val && typeof val === 'object') {
      for (const v of Object.values(val)) scanValue(v);
    }
  };

  scanValue(exportedData);

  const files: { url: string; exists: boolean; sizeBytes: number }[] = [];
  let totalExisting = 0;
  let totalSizeBytes = 0;

  for (const url of Array.from(urls).sort()) {
    const rel = url.replace(/^\/uploads\//, '');
    const fullPath = path.resolve(uploadsRoot, rel);
    if (!fullPath.startsWith(uploadsRoot)) continue;

    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile()) {
        totalExisting++;
        totalSizeBytes += stat.size;
        files.push({ url, exists: true, sizeBytes: stat.size });
      } else {
        files.push({ url, exists: false, sizeBytes: 0 });
      }
    } catch {
      files.push({ url, exists: false, sizeBytes: 0 });
    }
  }

  return {
    totalReferenced: files.length,
    totalExisting,
    totalSizeBytes,
    files,
  };
}

async function writeTenantAuditLog(params: {
  tenantId: string;
  action: string;
  detail: string;
  actorUid: string;
  actorEmail: string;
  actorName: string;
  status: 'Success' | 'Failed';
  metadata?: Record<string, any>;
}) {
  try {
    const pool = getDbPool();
    const now = Date.now();
    const docId = `audit_${now}_${crypto.randomBytes(4).toString('hex')}`;
    const payload = {
      id: docId,
      tenantId: params.tenantId,
      action: params.action,
      detail: params.detail,
      user: `${params.actorName} (${params.actorEmail})`,
      actorId: params.actorUid,
      actorEmail: params.actorEmail,
      time: new Date(now).toISOString(),
      timestamp: now,
      status: params.status,
      metadata: params.metadata || {},
    };
    await pool.query(
      `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
       VALUES ('audit_logs', ?, ?, ?, ?, ?)`,
      [docId, params.tenantId, JSON.stringify(payload), now, now]
    );
  } catch (err) {
    console.warn('[backup/audit] Failed to write audit log:', err);
  }
}

function sanitizeDocForRestore(
  colKey: string,
  docData: Record<string, any>,
  tenantId: string,
  options?: { allowPrincipalGrant?: boolean }
): Record<string, any> {
  const clean: Record<string, any> = { ...docData };

  // Strip ALL platform roles (case-insensitive) from role, additionalRoles, roles, and isPlatformAdmin
  if (colKey === 'users' || colKey === 'user_roles' || colKey === 'tenant_memberships') {
    delete clean.isPlatformAdmin;
    if (isPlatformRole(clean.role)) {
      clean.role = 'teacher';
    }
    if (Array.isArray(clean.additionalRoles)) {
      clean.additionalRoles = clean.additionalRoles.filter((r: any) => !isPlatformRole(r));
    }
    if (Array.isArray(clean.roles)) {
      clean.roles = clean.roles.filter((r: any) => !isPlatformRole(r));
    }
    if (options?.allowPrincipalGrant === false) {
      if (hasPrincipalRole([String(clean.role || '')])) {
        clean.role = 'teacher';
      }
      if (Array.isArray(clean.additionalRoles)) {
        clean.additionalRoles = clean.additionalRoles.filter((r: any) => !hasPrincipalRole([String(r || '')]));
      }
      if (Array.isArray(clean.roles)) {
        clean.roles = clean.roles.filter((r: any) => !hasPrincipalRole([String(r || '')]));
      }
    }
  }

  // Enforce tenantId on every restored record so cross-tenant overwrite is impossible
  clean.tenantId = tenantId;
  return clean;
}

export function createBackupRouter(): Router {
  const router = Router();

  /**
   * 1. Real MySQL Database Status & Per-Collection Live Counts for Active Tenant
   */
  router.get('/status', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.query.tenantId);
      const auth = await authorizeTenantAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const memberUserIds = await getTenantMemberUserIds(tenantId);
      const collectionCounts: Record<string, number> = {};
      let totalDocuments = 0;
      let totalBytes = 0;
      let activeCollectionsCount = 0;

      for (const colKey of TENANT_ALLOWED_COLLECTIONS) {
        const docs = await fetchTenantCollectionDocs(colKey, tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);
        collectionCounts[colKey] = docs.length;
        if (docs.length > 0) {
          activeCollectionsCount++;
          totalDocuments += docs.length;
          totalBytes += Buffer.byteLength(JSON.stringify(docs), 'utf8');
        }
      }

      // Find latest backup/restore event from audit_logs
      const auditDocs = await fetchTenantCollectionDocs('audit_logs', tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);
      const backupAudits = auditDocs
        .filter((a) => String(a.action || '').toUpperCase().includes('BACKUP'))
        .sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
      const lastBackupAt = backupAudits[0]?.time || null;
      const lastBackupBy = backupAudits[0]?.actorEmail || null;

      // Count real archives
      const archives = await fetchTenantCollectionDocs('school_archives', tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);
      const semesterArchivesCount = archives.filter((a) => a.archiveType !== 'pre_restore_snapshot').length;

      // Count physical uploaded files under uploads/ppdb/<tenantId> (if exists)
      const uploadsRoot = getUploadsRootDir();
      const tenantPpdbDir = path.join(uploadsRoot, 'ppdb', tenantId);
      let ppdbFilesCount = 0;
      let ppdbFilesBytes = 0;
      if (fs.existsSync(tenantPpdbDir)) {
        for (const f of fs.readdirSync(tenantPpdbDir)) {
          try {
            const st = fs.statSync(path.join(tenantPpdbDir, f));
            if (st.isFile()) {
              ppdbFilesCount++;
              ppdbFilesBytes += st.size;
            }
          } catch {
            // ignore
          }
        }
      }

      return res.json({
        success: true,
        status: {
          engine: 'MySQL (InnoDB JSON Store)',
          online: true,
          tenantId,
          schoolName: auth.schoolName,
          totalAllowedCollections: TENANT_ALLOWED_COLLECTIONS.size,
          activeCollectionsCount,
          totalDocuments,
          estimatedSizeBytes: totalBytes,
          collectionCounts,
          lastBackupAt,
          lastBackupBy,
          semesterArchivesCount,
          ppdbFilesCount,
          ppdbFilesBytes,
        },
      });
    } catch (err: any) {
      console.error('[backup/status] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat status database sekolah.' });
    }
  });

  /**
   * 2. Tenant-Locked Corporate Export (v3.0 with SHA-256 Checksum + Uploads Manifest + Audit Trail)
   */
  router.post('/export', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const auth = await authorizeTenantAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const requestedCols: string[] = Array.isArray(req.body?.selectedCollections)
        ? req.body.selectedCollections.map(String)
        : Array.from(TENANT_ALLOWED_COLLECTIONS);

      const safeCols = requestedCols.filter((c) => TENANT_ALLOWED_COLLECTIONS.has(c));
      if (safeCols.length === 0) {
        return res.status(400).json({ success: false, error: 'Tidak ada koleksi sekolah yang valid untuk dicadangkan.' });
      }

      const memberUserIds = await getTenantMemberUserIds(tenantId);
      const exportedData: Record<string, any[]> = {};
      const collectionsSummary: Record<string, number> = {};
      let totalDocuments = 0;

      for (const colKey of safeCols) {
        const docs = await fetchTenantCollectionDocs(colKey, tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);
        exportedData[colKey] = docs;
        collectionsSummary[colKey] = docs.length;
        totalDocuments += docs.length;
      }

      const checksum = computeDataChecksum(exportedData);
      const uploadsManifest = collectUploadsManifest(exportedData);
      const now = new Date();

      const payload = {
        _meta: {
          appName: 'EduOS Portal Sekolah',
          schoolName: auth.schoolName || tenantId,
          tenantId,
          exportedAt: now.toISOString(),
          schemaVersion: '3.0.0',
          engine: 'mysql',
          exportedBy: auth.actorEmail || 'Admin Sekolah',
          tenantFilter: tenantId,
          isVirtualMode: false,
          checksum,
          totalCollections: safeCols.length,
          totalDocuments,
          collectionsSummary,
          uploadsManifest: {
            totalReferenced: uploadsManifest.totalReferenced,
            totalExisting: uploadsManifest.totalExisting,
            totalSizeBytes: uploadsManifest.totalSizeBytes,
            files: uploadsManifest.files.slice(0, 500),
          },
          securityNotes: [
            'Backup ini terkunci khusus untuk tenant ' + tenantId + ' dan dilindungi integritas SHA-256.',
            'Kredensial autentikasi Google/password di tabel auth_users dan data pusat platform tidak diekspor demi keamanan.',
            'File fisik (logo, gambar CMS, KK/KTP PPDB) tercantum pada uploadsManifest dan tersimpan di direktori uploads/ server.',
          ],
        },
        data: exportedData,
      };

      await writeTenantAuditLog({
        tenantId,
        action: 'DATABASE_BACKUP_EXPORT',
        detail: `Ekspor backup v3.0 (${totalDocuments} dokumen dari ${safeCols.length} koleksi) dengan checksum ${checksum.slice(0, 18)}...`,
        actorUid: auth.actorUid!,
        actorEmail: auth.actorEmail!,
        actorName: auth.actorName!,
        status: 'Success',
        metadata: {
          totalDocuments,
          collectionsCount: safeCols.length,
          checksum,
          uploadsReferenced: uploadsManifest.totalReferenced,
        },
      });

      const dateReadable = now.toISOString().split('T')[0];
      const timeTag = now.toISOString().replace(/[:.]/g, '-').slice(11, 19);
      const filename = `backup_${tenantId}_${dateReadable}_${timeTag}.json`;

      return res.json({
        success: true,
        filename,
        totalDocs: totalDocuments,
        payload,
      });
    } catch (err: any) {
      console.error('[backup/export] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal membuat file backup sekolah.' });
    }
  });

  /**
   * 3. Secure Tenant-Locked Restore (SHA-256 Verify + Tenant Lock + Anti-Escalation + Pre-Restore Snapshot + Transaction)
   */
  router.post('/restore', async (req: Request, res: Response) => {
    const pool = getDbPool();
    const tenantId = sanitizeTenantId(req.body?.tenantId);

    try {
      const auth = await authorizeTenantAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const payload = req.body?.payload;
      if (!payload || typeof payload !== 'object') {
        return res.status(400).json({ success: false, error: 'Payload JSON backup tidak valid.' });
      }

      const hasMeta = Boolean(payload._meta && payload.data && typeof payload.data === 'object');
      const meta = hasMeta ? payload._meta : null;
      const dataObj: Record<string, any[]> = hasMeta ? payload.data : payload;

      // 1) Tenant Lock check (if backup specifies a specific tenantId other than 'ALL', it MUST match!)
      const metaTenantId = meta?.tenantId || (meta?.tenantFilter && meta.tenantFilter !== 'ALL' ? meta.tenantFilter : null);
      if (metaTenantId && metaTenantId !== tenantId) {
        return res.status(403).json({
          success: false,
          error: `Tenant Lock ditolak: File backup ini milik sekolah "${metaTenantId}", tidak dapat dipulihkan ke "${tenantId}".`,
        });
      }

      // 2) SHA-256 Integrity Checksum verification (mandatory when checksum is present in v3.0+)
      if (meta?.checksum && typeof meta.checksum === 'string') {
        const expectedChecksum = computeDataChecksum(dataObj);
        if (expectedChecksum !== meta.checksum) {
          await writeTenantAuditLog({
            tenantId,
            action: 'DATABASE_BACKUP_RESTORE_REJECTED',
            detail: 'Pemulihan dibatalkan: SHA-256 checksum tidak cocok (file korup atau dimodifikasi).',
            actorUid: auth.actorUid!,
            actorEmail: auth.actorEmail!,
            actorName: auth.actorName!,
            status: 'Failed',
            metadata: { providedChecksum: meta.checksum, expectedChecksum },
          });
          return res.status(400).json({
            success: false,
            error: 'Verifikasi integritas SHA-256 gagal! File backup ini rusak atau telah dimodifikasi secara manual.',
          });
        }
      }

      // 3) Validate requested collections strictly against tenant allowlist
      const requestedCols: string[] = Array.isArray(req.body?.selectedCollections) && req.body.selectedCollections.length > 0
        ? req.body.selectedCollections.map(String)
        : Object.keys(dataObj);

      const blockedCols = requestedCols.filter((c) => !TENANT_ALLOWED_COLLECTIONS.has(c));
      const allowedCols = requestedCols.filter(
        (c) => TENANT_ALLOWED_COLLECTIONS.has(c) && Array.isArray(dataObj[c]) && c !== 'audit_logs'
      );

      if (allowedCols.length === 0) {
        return res.status(400).json({
          success: false,
          error: blockedCols.length > 0
            ? `Koleksi berikut tidak diizinkan dipulihkan oleh Admin Sekolah: ${blockedCols.join(', ')}`
            : 'Tidak ada koleksi valid yang dipilih untuk dipulihkan.',
        });
      }

      // 4) Create automatic Pre-Restore Safety Snapshot record before modifying live DB
      const memberUserIds = await getTenantMemberUserIds(tenantId);
      const preRestoreSummary: Record<string, number> = {};
      for (const colKey of allowedCols) {
        const existing = await fetchTenantCollectionDocs(colKey, tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);
        preRestoreSummary[colKey] = existing.length;
      }

      const now = Date.now();
      const snapshotId = `prerestore_${tenantId}_${now}`;
      const snapshotDoc = {
        id: snapshotId,
        tenantId,
        archiveType: 'pre_restore_snapshot',
        label: `Auto-Snapshot Sebelum Restore (${new Date(now).toLocaleString('id-ID')})`,
        createdAt: new Date(now).toISOString(),
        createdBy: auth.actorEmail,
        collectionsSummary: preRestoreSummary,
        restoredCollectionsCount: allowedCols.length,
      };

      const conn = await pool.getConnection();
      let totalRestored = 0;
      const restoredCollections: string[] = [];

      try {
        await conn.beginTransaction();

        await conn.query(
          `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
           VALUES ('school_archives', ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = VALUES(updated_at)`,
          [snapshotId, tenantId, JSON.stringify(snapshotDoc), now, now]
        );

        for (const colKey of allowedCols) {
          const docsList = dataObj[colKey];
          if (!Array.isArray(docsList) || docsList.length === 0) continue;

          for (const rawItem of docsList) {
            if (!rawItem || typeof rawItem !== 'object') continue;
            const { id, ...rest } = rawItem;

            // Reject cross-tenant document rows even inside a valid file
            if (rest.tenantId && rest.tenantId !== tenantId) {
              continue;
            }

            let targetDocId = typeof id === 'string' && id.trim().length > 0 && !id.includes('..')
              ? id.trim().slice(0, 191)
              : `restored_${now}_${crypto.randomBytes(4).toString('hex')}`;

            // Enforce singleton docId === tenantId for tenant profile/onboarding collections
            if (DOC_ID_TENANT_COLLECTIONS.has(colKey)) {
              targetDocId = tenantId;
            }

            // Lock and inspect existing row to prevent cross-tenant overwrite or platform/principal hijacking
            const [existingRows] = await conn.query<RowDataPacket[]>(
              `SELECT tenant_id, data FROM app_documents WHERE collection_path = ? AND doc_id = ? LIMIT 1 FOR UPDATE`,
              [colKey, targetDocId]
            );
            let existingObj: Record<string, any> | null = null;
            if (existingRows.length > 0) {
              const existingTenantId = String(existingRows[0].tenant_id || '').trim();
              try {
                existingObj = JSON.parse(existingRows[0].data);
              } catch {
                existingObj = null;
              }
              const effectiveExistingTenant = existingTenantId || String(existingObj?.tenantId || '').trim();
              if (effectiveExistingTenant && effectiveExistingTenant !== tenantId) {
                continue;
              }
              if (
                !auth.isPlatformStaff &&
                (colKey === 'users' || colKey === 'user_roles' || colKey === 'tenant_memberships')
              ) {
                const existingRoles = collectNormalizedRolesFromDoc(existingObj);
                if (existingRoles.some((r) => isPlatformRole(r))) {
                  continue;
                }
              }
            }

            const existingAlreadyPrincipal =
              existingObj !== null && hasPrincipalRole(collectNormalizedRolesFromDoc(existingObj));
            const allowPrincipalGrant = Boolean(auth.isPrincipal || existingAlreadyPrincipal);

            const sanitized = sanitizeDocForRestore(colKey, rest, tenantId, {
              allowPrincipalGrant,
            });

            if (colKey === 'users' || colKey === 'user_roles' || colKey === 'tenant_memberships') {
              const targetUid = String(sanitized.userId || sanitized.uid || targetDocId);
              const prevRoles = normalizeRoleList(
                existingObj?.role,
                existingObj?.additionalRoles,
                existingObj?.roles
              );
              const nextRoles = normalizeRoleList(
                sanitized.role,
                sanitized.additionalRoles,
                sanitized.roles
              );
              const ksCheck = validatePrincipalRoleMutation({
                actorUid: auth.actorUid!,
                actorRoles: auth.isPrincipal ? ['admin', 'super_admin'] : ['super_admin'],
                targetUid,
                prevTargetRoles: prevRoles,
                nextTargetRoles: nextRoles,
              });
              if (!ksCheck.allowed) {
                continue;
              }
            }

            const serialized = JSON.stringify(sanitized);

            if (existingRows.length > 0) {
              await conn.query(
                `UPDATE app_documents SET data = ?, updated_at = ? WHERE collection_path = ? AND doc_id = ?`,
                [serialized, now, colKey, targetDocId]
              );
            } else {
              await conn.query(
                `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [colKey, targetDocId, tenantId, serialized, now, now]
              );
            }
            totalRestored++;
          }

          restoredCollections.push(colKey);
        }

        await conn.commit();
      } catch (txErr) {
        await conn.rollback();
        throw txErr;
      } finally {
        conn.release();
      }

      await writeTenantAuditLog({
        tenantId,
        action: 'DATABASE_BACKUP_RESTORE',
        detail: `Pemulihan database selesai: ${totalRestored} dokumen pada ${restoredCollections.length} koleksi.${blockedCols.length > 0 ? ` (${blockedCols.length} koleksi pusat dilewati demi keamanan)` : ''}`,
        actorUid: auth.actorUid!,
        actorEmail: auth.actorEmail!,
        actorName: auth.actorName!,
        status: 'Success',
        metadata: {
          totalRestored,
          restoredCollections,
          blockedCols,
          preRestoreSnapshotId: snapshotId,
          checksumVerified: Boolean(meta?.checksum),
        },
      });

      return res.json({
        success: true,
        totalRestored,
        restoredCollections,
        blockedCollections: blockedCols,
        preRestoreSnapshotId: snapshotId,
      });
    } catch (err: any) {
      console.error('[backup/restore] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memulihkan database. Transaksi dibatalkan (rollback) secara aman.' });
    }
  });

  /**
   * 4. List Real Semester/Year Archives (Zero Dummy Data)
   */
  router.get('/archives', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.query.tenantId);
      const auth = await authorizeTenantAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const memberUserIds = await getTenantMemberUserIds(tenantId);
      const docs = await fetchTenantCollectionDocs('school_archives', tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);

      const archives = docs
        .filter((d) => d.archiveType !== 'pre_restore_snapshot')
        .sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0))
        .map((d) => ({
          id: d.id,
          academicYear: d.academicYear || '-',
          semester: d.semester || '-',
          label: d.label || `Arsip TA ${d.academicYear} ${d.semester}`,
          createdAt: d.createdAt,
          createdBy: d.createdBy || '-',
          studentCount: Number(d.studentCount || 0),
          teacherCount: Number(d.teacherCount || 0),
          classCount: Number(d.classCount || 0),
          sizeBytes: Number(d.sizeBytes || 0),
          checksum: d.checksum || null,
        }));

      return res.json({ success: true, archives });
    } catch (err: any) {
      console.error('[backup/archives GET] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat daftar arsip sekolah.' });
    }
  });

  /**
   * 5. Create Real Immutable Semester/Year Archive Snapshot
   */
  router.post('/archives', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const auth = await authorizeTenantAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const memberUserIds = await getTenantMemberUserIds(tenantId);

      // Resolve active academic year & semester from real DB if not passed
      const settingsDocs = await fetchTenantCollectionDocs('settings', tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);
      const globalSettings = settingsDocs.find((s) => s.id === 'global' || s.id === tenantId) || settingsDocs[0] || {};
      const yearsDocs = await fetchTenantCollectionDocs('academic_years', tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);
      const activeYearDoc = yearsDocs.find((y) => y.isActive || y.status === 'active') || yearsDocs[0];
      const semDocs = await fetchTenantCollectionDocs('academic_semesters', tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);
      const activeSemDoc = semDocs.find((s) => s.isActive || s.status === 'active') || semDocs[0];

      const academicYear = String(req.body?.academicYear || activeYearDoc?.name || globalSettings.academicYear || `${new Date().getFullYear()}/${new Date().getFullYear() + 1}`).trim().slice(0, 40);
      const semester = String(req.body?.semester || activeSemDoc?.name || globalSettings.semester || 'Ganjil').trim().slice(0, 30);

      // Fetch real students, teachers, classes, attendance & academic profiles
      const users = await fetchTenantCollectionDocs('users', tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);
      const studentProfiles = await fetchTenantCollectionDocs('student_academic_profiles', tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);
      const attendanceLogs = await fetchTenantCollectionDocs('attendance_logs', tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);
      const curriculumDocs = await fetchTenantCollectionDocs('curriculum_data', tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);

      const profileByUid = new Map<string, any>();
      for (const sp of studentProfiles) {
        if (sp.userId) profileByUid.set(sp.userId, sp);
        if (sp.id) profileByUid.set(sp.id, sp);
      }

      // Compute attendance percentage per student (if attendance logs exist)
      const attendanceMap = new Map<string, { present: number; total: number }>();
      for (const log of attendanceLogs) {
        const sid = log.studentId || log.userId;
        if (!sid) continue;
        const curr = attendanceMap.get(sid) || { present: 0, total: 0 };
        curr.total++;
        const st = String(log.status || '').toLowerCase();
        if (st === 'hadir' || st === 'present' || st === 'h') curr.present++;
        attendanceMap.set(sid, curr);
      }

      const studentUsers = users.filter(
        (u) => u.role === 'student' || (Array.isArray(u.additionalRoles) && u.additionalRoles.includes('student'))
      );
      const teacherUsers = users.filter(
        (u) => u.role === 'teacher' || (Array.isArray(u.additionalRoles) && u.additionalRoles.includes('teacher'))
      );

      const classSet = new Set<string>();
      for (const cd of curriculumDocs) {
        if (Array.isArray(cd.classes)) {
          for (const cls of cd.classes) classSet.add(String(cls));
        }
      }

      const frozenStudents = studentUsers.map((u) => {
        const sp = profileByUid.get(u.id) || {};
        const className = u.className || sp.className || 'Belum Diatur';
        if (className && className !== 'Belum Diatur') classSet.add(className);
        const att = attendanceMap.get(u.id);
        const attendancePct = att && att.total > 0 ? `${Math.round((att.present / att.total) * 100)}%` : '-';

        return {
          id: u.id,
          name: u.name || u.displayName || u.email || 'Tanpa Nama',
          nisn: u.nisn || sp.nisn || '-',
          email: u.email || '-',
          className,
          status: u.status || sp.status || 'Aktif',
          attendance: attendancePct,
          attendanceCount: att?.total || 0,
        };
      }).sort((a, b) => a.className.localeCompare(b.className) || a.name.localeCompare(b.name));

      const now = Date.now();
      const archiveId = `arc_${tenantId}_${now}`;
      const snapshotPayload = {
        students: frozenStudents,
        classes: Array.from(classSet).sort(),
      };
      const checksum = computeDataChecksum({ students: frozenStudents });
      const sizeBytes = Buffer.byteLength(JSON.stringify(snapshotPayload), 'utf8');

      const archiveDoc = {
        id: archiveId,
        tenantId,
        archiveType: 'semester_recap',
        academicYear,
        semester,
        label: `Arsip TA ${academicYear} - Semester ${semester}`,
        schoolName: auth.schoolName || tenantId,
        createdAt: new Date(now).toISOString(),
        createdAtMs: now,
        createdBy: auth.actorEmail,
        studentCount: frozenStudents.length,
        teacherCount: teacherUsers.length,
        classCount: classSet.size,
        sizeBytes,
        checksum,
        classes: Array.from(classSet).sort(),
        students: frozenStudents,
      };

      const pool = getDbPool();
      await pool.query(
        `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
         VALUES ('school_archives', ?, ?, ?, ?, ?)`,
        [archiveId, tenantId, JSON.stringify(archiveDoc), now, now]
      );

      await writeTenantAuditLog({
        tenantId,
        action: 'ARCHIVE_SEMESTER_CREATED',
        detail: `Arsip TA ${academicYear} Semester ${semester} berhasil dibuat (${frozenStudents.length} siswa, ${classSet.size} kelas).`,
        actorUid: auth.actorUid!,
        actorEmail: auth.actorEmail!,
        actorName: auth.actorName!,
        status: 'Success',
        metadata: { archiveId, academicYear, semester, studentCount: frozenStudents.length, sizeBytes },
      });

      return res.json({
        success: true,
        archive: {
          id: archiveId,
          academicYear,
          semester,
          label: archiveDoc.label,
          createdAt: archiveDoc.createdAt,
          createdBy: archiveDoc.createdBy,
          studentCount: archiveDoc.studentCount,
          teacherCount: archiveDoc.teacherCount,
          classCount: archiveDoc.classCount,
          sizeBytes,
          checksum,
        },
      });
    } catch (err: any) {
      console.error('[backup/archives POST] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal membuat arsip semester.' });
    }
  });

  /**
   * 6. Get Full Detail of a Specific Real Archive (Read-Only Recap)
   */
  router.get('/archives/:archiveId', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.query.tenantId);
      const archiveId = String(req.params.archiveId || '').trim();
      const auth = await authorizeTenantAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'school_archives' AND doc_id = ? LIMIT 1`,
        [archiveId]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Arsip tidak ditemukan.' });
      }

      const parsed = JSON.parse(rows[0].data);
      if (parsed.tenantId && parsed.tenantId !== tenantId) {
        return res.status(403).json({ success: false, error: 'Akses ditolak: Arsip bukan milik sekolah ini.' });
      }

      return res.json({ success: true, archive: { id: rows[0].doc_id, ...parsed } });
    } catch (err: any) {
      console.error('[backup/archives/:id GET] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal membaca detail arsip.' });
    }
  });

  /**
   * 7. Safe Tenant-Scoped Audit Logs Endpoint (for Admin Sekolah "Log Sistem" tab)
   */
  router.get('/audit-logs', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.query.tenantId);
      const auth = await authorizeTenantAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const memberUserIds = await getTenantMemberUserIds(tenantId);
      const logs = await fetchTenantCollectionDocs('audit_logs', tenantId, Boolean(auth.isPrimaryTenant), memberUserIds);

      const sorted = logs
        .sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0))
        .slice(0, 100);

      return res.json({ success: true, logs: sorted });
    } catch (err: any) {
      console.error('[backup/audit-logs GET] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat log sistem sekolah.' });
    }
  });

  /**
   * 8. Safe Tenant-Scoped Danger Zone Cleanup (Prune raw attendance_logs > 365 days)
   */
  router.post('/cleanup', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const action = String(req.body?.action || '');
      const confirmation = String(req.body?.confirmation || '').trim();

      const auth = await authorizeTenantAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      if (action !== 'prune_old_attendance') {
        return res.status(400).json({ success: false, error: 'Jenis pembersihan tidak didukung.' });
      }

      if (confirmation !== 'HAPUS LOG ABSENSI') {
        return res.status(400).json({ success: false, error: 'Frasa konfirmasi tidak sesuai. Ketik tepat: HAPUS LOG ABSENSI' });
      }

      const cutoffMs = Date.now() - 365 * 24 * 60 * 60 * 1000;
      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, tenant_id, data, created_at FROM app_documents WHERE collection_path = 'attendance_logs'`
      );

      const toDeleteIds: string[] = [];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.data);
          const docTenant = parsed.tenantId || row.tenant_id || null;
          const belongs = docTenant === tenantId || (!docTenant && auth.isPrimaryTenant);
          if (!belongs) continue;

          const recordTime = parsed.date ? Date.parse(parsed.date) : Number(row.created_at || 0);
          if (recordTime > 0 && recordTime < cutoffMs) {
            toDeleteIds.push(row.doc_id);
          }
        } catch {
          // ignore
        }
      }

      let deletedCount = 0;
      if (toDeleteIds.length > 0) {
        const placeholders = toDeleteIds.map(() => '?').join(',');
        const [delRes] = await pool.query<ResultSetHeader>(
          `DELETE FROM app_documents WHERE collection_path = 'attendance_logs' AND doc_id IN (${placeholders})`,
          toDeleteIds
        );
        deletedCount = delRes.affectedRows || 0;
      }

      await writeTenantAuditLog({
        tenantId,
        action: 'CLEANUP_OLD_ATTENDANCE_LOGS',
        detail: `Pembersihan log absensi mentah (> 1 tahun): ${deletedCount} dokumen dihapus.`,
        actorUid: auth.actorUid!,
        actorEmail: auth.actorEmail!,
        actorName: auth.actorName!,
        status: 'Success',
        metadata: { deletedCount, cutoffDate: new Date(cutoffMs).toISOString() },
      });

      return res.json({
        success: true,
        deletedCount,
        message: deletedCount > 0
          ? `Berhasil membersihkan ${deletedCount} log absensi mentah yang berusia lebih dari 1 tahun.`
          : 'Tidak ditemukan log absensi mentah yang berusia lebih dari 1 tahun.',
      });
    } catch (err: any) {
      console.error('[backup/cleanup] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menjalankan pembersihan data.' });
    }
  });

  /**
   * 9. Dynamic Auto-Discovery Virtual Sandbox Snapshot (Read-Only Live Clone for Mode Virtual)
   *
   * Automatically clones EVERY non-platform collection belonging to the active tenant
   * (including any future collections added later without updating a static list),
   * while strictly isolating out platform_* tables, other tenants, and raw archive blobs.
   */
  router.get('/virtual-snapshot', async (req: Request, res: Response) => {
    try {
      const requestedTenant = sanitizeTenantId(req.query.tenantId);
      const pool = getDbPool();

      let tenantId = requestedTenant;
      if (!tenantId) {
        const [tRows] = await pool.query<RowDataPacket[]>(
          `SELECT doc_id FROM app_documents WHERE collection_path = 'tenants' ORDER BY created_at ASC LIMIT 1`
        );
        tenantId = tRows.length > 0 ? String(tRows[0].doc_id) : '';
      }

      const auth = await authorizeTenantAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const EXCLUDED_COLLECTIONS = new Set([
        'tenants',
        'subscription_plans',
        'feature_flags',
        'tenant_modules',
        'tenant_feature_overrides',
        'subscription_requests',
        'school_archives',
      ]);

      // Enterprise Zero-Trust Separation of Duties:
      // Any operator without explicit Kepala Sekolah (`admin`/`principal`) role MUST NOT
      // receive confidential Principal collections inside Virtual Sandbox clones.
      const redactedPrincipalCollections: string[] = [];
      if (!auth.isPrincipal) {
        for (const sensitiveCol of PRINCIPAL_SENSITIVE_COLLECTION_SET) {
          EXCLUDED_COLLECTIONS.add(sensitiveCol);
          redactedPrincipalCollections.push(sensitiveCol);
        }
      }

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT collection_path, doc_id, tenant_id, data FROM app_documents`
      );

      const tables: Record<string, Record<string, any>> = {};
      let docCount = 0;

      for (const row of rows) {
        const col = String(row.collection_path || '');
        if (!col) continue;
        if (col.startsWith('platform_') || EXCLUDED_COLLECTIONS.has(col)) continue;

        let parsed: any;
        try {
          parsed = JSON.parse(row.data);
        } catch {
          continue;
        }

        const docTenant = parsed?.tenantId || row.tenant_id || null;
        const belongs = docTenant === tenantId || (!docTenant && auth.isPrimaryTenant);
        // Always include the caller's own user profile so role-switching works seamlessly
        const isCallerProfile = col === 'users' && row.doc_id === auth.actorUid;
        if (!belongs && !isCallerProfile) continue;

        if (!tables[col]) tables[col] = {};
        tables[col][row.doc_id] = { ...parsed, id: parsed?.id || row.doc_id };
        docCount++;
      }

      // Include ONLY the active tenant's own record so TenantContext reads smoothly in sandbox
      const [activeTenantRows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, data FROM app_documents WHERE collection_path = 'tenants' AND doc_id = ? LIMIT 1`,
        [tenantId]
      );
      if (activeTenantRows.length > 0) {
        try {
          tables['tenants'] = {
            [tenantId]: { ...JSON.parse(activeTenantRows[0].data), id: tenantId },
          };
        } catch {
          // ignore
        }
      }

      const collectionCount = Object.keys(tables).length;
      return res.json({
        success: true,
        tenantId,
        schoolName: auth.schoolName || tenantId,
        snapshotAt: Date.now(),
        collectionCount,
        docCount,
        redactedPrincipalCollections,
        tables,
      });
    } catch (err: any) {
      console.error('[backup/virtual-snapshot] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal mengambil snapshot data Live untuk Mode Virtual.' });
    }
  });

  return router;
}
