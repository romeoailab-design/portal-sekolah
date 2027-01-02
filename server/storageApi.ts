import { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { RowDataPacket } from 'mysql2';
import { getSessionUser } from './auth';
import { resolveVerifiedCallerContext, sanitizeStrictTenantId } from './securityContext';
import { getDbPool } from './db';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 20 * 1024 * 1024, // 20MB max per upload
  },
});

const SAFE_GENERAL_UPLOAD_EXTENSIONS = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.csv',
  '.txt',
  '.zip',
  '.mp3',
  '.wav',
  '.ogg',
  '.mp4',
  '.webm',
]);

const EDUCATOR_HTML_EXTENSIONS = new Set(['.html', '.htm']);

const STAFF_PRIVILEGED_ROLES = new Set([
  'super_admin',
  'school_admin',
  'admin',
  'principal',
  'tu',
  'curriculum',
  'platform_admin',
  'platform_engineer',
  'platform_support',
]);

const EDUCATOR_ROLES = new Set([
  ...STAFF_PRIVILEGED_ROLES,
  'teacher',
  'homeroom',
  'bendahara',
  'admission_staff',
]);

async function resolveStorageUserRoles(
  uid: string,
  email = ''
): Promise<{
  ok: boolean;
  status?: number;
  error?: string;
  isPlatformStaff: boolean;
  isPrivilegedStaff: boolean;
  isEducatorOrStaff: boolean;
  authorizedTenantIds: Set<string>;
}> {
  try {
    const ctx = await resolveVerifiedCallerContext(
      { uid, email },
      { requireTenant: false }
    );
    if (!ctx.ok) {
      return {
        ok: false,
        status: ctx.status || 403,
        error: ctx.error || 'Akun Anda sedang dinonaktifkan.',
        isPlatformStaff: false,
        isPrivilegedStaff: false,
        isEducatorOrStaff: false,
        authorizedTenantIds: new Set(),
      };
    }
    const allRoles = ctx.allAuthorizedRoles;
    const isPrivilegedStaff = Array.from(allRoles).some((r) => STAFF_PRIVILEGED_ROLES.has(r));
    const isEducatorOrStaff = Array.from(allRoles).some((r) => EDUCATOR_ROLES.has(r));
    return {
      ok: true,
      isPlatformStaff: ctx.isPlatformStaff,
      isPrivilegedStaff,
      isEducatorOrStaff,
      authorizedTenantIds: ctx.authorizedTenantIds,
    };
  } catch {
    return {
      ok: true,
      isPlatformStaff: false,
      isPrivilegedStaff: false,
      isEducatorOrStaff: false,
      authorizedTenantIds: new Set(),
    };
  }
}

/**
 * Pure allowlist validator for uploaded file extensions.
 * Blocks executable/script files (.js, .php, .sh, .exe, .svg, etc.) and restricts .html
 * strictly to Educator/Staff archival documents (never index.html/index.htm).
 */
export function isUploadExtensionAllowed(
  rawFilenameOrPath: string,
  isEducatorOrStaff: boolean,
  relPath = ''
): { ok: boolean; ext: string; error?: string } {
  const baseName = path.basename(String(relPath || rawFilenameOrPath || '')).toLowerCase();
  const ext = path.extname(String(rawFilenameOrPath || '')).toLowerCase();
  if (!ext) {
    return {
      ok: false,
      ext: '',
      error: 'Berkas harus memiliki ekstensi resmi (mis. .pdf, .jpg, .png, .docx).',
    };
  }
  if (SAFE_GENERAL_UPLOAD_EXTENSIONS.has(ext)) {
    return { ok: true, ext };
  }
  if (EDUCATOR_HTML_EXTENSIONS.has(ext)) {
    if (baseName === 'index.html' || baseName === 'index.htm') {
      return {
        ok: false,
        ext,
        error: 'Nama berkas index.html / index.htm tidak diizinkan demi keamanan server.',
      };
    }
    const normPath = String(relPath || rawFilenameOrPath).replace(/\\/g, '/').toLowerCase();
    const allowedHtmlFolder =
      normPath.startsWith('teacher-docs/') ||
      normPath.startsWith('legal-docs/') ||
      normPath.startsWith('rpp-archives/');
    if (isEducatorOrStaff && allowedHtmlFolder) {
      return { ok: true, ext };
    }
    return {
      ok: false,
      ext,
      error: 'Unggahan berkas HTML hanya diizinkan untuk arsip dokumen RPP/LKPD Guru atau Staf Sekolah.',
    };
  }
  return {
    ok: false,
    ext,
    error: `Tipe berkas "${ext}" tidak diizinkan demi keamanan server sekolah.`,
  };
}

/**
 * Pure ownership & tenant-isolation guard for file deletion and overwrite protection.
 */
export function canUserDeleteStoragePath(
  safeRelPath: string,
  uid: string,
  isPrivilegedStaff: boolean,
  options?: { isPlatformStaff?: boolean; authorizedTenantIds?: Set<string> }
): boolean {
  if (!uid || !safeRelPath) return false;
  if (options?.isPlatformStaff) return true;
  const cleanUid = uid.replace(/[^a-zA-Z0-9._\-]/g, '_');
  const segments = safeRelPath.split('/').filter(Boolean);
  if (segments.includes(cleanUid)) return true;

  if (isPrivilegedStaff) {
    const authTenants = options?.authorizedTenantIds;
    if (authTenants && authTenants.size > 0) {
      for (const tid of authTenants) {
        const cleanTid = sanitizeStrictTenantId(tid);
        if (cleanTid && segments.includes(cleanTid)) return true;
      }
      return false;
    }
    return true;
  }
  return false;
}

export function getUploadsRootDir(): string {
  const configured = process.env.UPLOAD_DIR;
  const rootDir = configured ? path.resolve(configured) : path.join(process.cwd(), 'uploads');
  if (!fs.existsSync(rootDir)) {
    fs.mkdirSync(rootDir, { recursive: true });
  }
  return rootDir;
}

export function sanitizeRelativeStoragePath(rawPath: string): string {
  const normalized = rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .map((segment) => segment.replace(/[^a-zA-Z0-9._\-]/g, '_'))
    .join('/');

  if (!normalized) {
    throw new Error('Path file tidak valid');
  }
  return normalized;
}

export function createStorageRouter(): Router {
  const router = Router();

  router.post('/upload', upload.single('file'), async (req: Request, res: Response) => {
    try {
      const user = getSessionUser(req);
      if (!user) {
        return res.status(401).json({ success: false, error: 'Autentikasi diperlukan untuk mengunggah file.' });
      }

      const file = req.file;
      if (!file) {
        return res.status(400).json({ success: false, error: 'File tidak ditemukan dalam permintaan.' });
      }

      const requestedPath = String(req.body?.path || `${Date.now()}_${file.originalname || 'file'}`);
      const safeRelPath = sanitizeRelativeStoragePath(requestedPath);

      const roleCtx = await resolveStorageUserRoles(user.uid, user.email);
      if (!roleCtx.ok) {
        return res.status(roleCtx.status || 403).json({ success: false, error: roleCtx.error });
      }
      const extCheck = isUploadExtensionAllowed(
        path.extname(safeRelPath) ? safeRelPath : file.originalname || '',
        roleCtx.isEducatorOrStaff,
        safeRelPath
      );
      if (!extCheck.ok) {
        return res.status(400).json({ success: false, error: extCheck.error });
      }

      if (!roleCtx.isPlatformStaff) {
        const segs = safeRelPath.split('/').filter(Boolean);
        const TENANT_PREFIXED_FOLDERS = new Set([
          'ppdb',
          'lms-books',
          'incoming-letters',
          'legal-vault',
          'tenants',
          'school-branding',
        ]);
        if (segs.length >= 2 && TENANT_PREFIXED_FOLDERS.has(segs[0].toLowerCase())) {
          const pathTenant = sanitizeStrictTenantId(segs[1]);
          if (pathTenant && roleCtx.authorizedTenantIds.size > 0 && !roleCtx.authorizedTenantIds.has(pathTenant)) {
            return res.status(403).json({
              success: false,
              error: 'Akses ditolak (Isolasi Sekolah): Tidak diizinkan mengunggah berkas ke direktori sekolah lain.',
            });
          }
        }
      }

      const rootDir = getUploadsRootDir();
      const targetFullPath = path.resolve(rootDir, safeRelPath);

      if (targetFullPath !== rootDir && !targetFullPath.startsWith(rootDir + path.sep)) {
        return res.status(400).json({ success: false, error: 'Path penyimpanan tidak diizinkan.' });
      }

      if (
        fs.existsSync(targetFullPath) &&
        !canUserDeleteStoragePath(safeRelPath, user.uid, roleCtx.isPrivilegedStaff, {
          isPlatformStaff: roleCtx.isPlatformStaff,
          authorizedTenantIds: roleCtx.authorizedTenantIds,
        })
      ) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (RBAC): Anda tidak berwenang menimpa berkas yang sudah ada milik pengguna/sekolah lain.',
        });
      }

      fs.mkdirSync(path.dirname(targetFullPath), { recursive: true });
      fs.writeFileSync(targetFullPath, file.buffer);

      const publicUrl = `/uploads/${safeRelPath}`;
      res.json({ success: true, path: safeRelPath, url: publicUrl });
    } catch (error: any) {
      console.error('[storage/upload] Error:', error);
      res.status(500).json({ success: false, error: error?.message || 'Gagal mengunggah file' });
    }
  });

  router.post('/delete', async (req: Request, res: Response) => {
    try {
      const user = getSessionUser(req);
      if (!user) {
        return res.status(401).json({ success: false, error: 'Autentikasi diperlukan untuk menghapus file.' });
      }

      const requestedPath = String(req.body?.path || '');
      const safeRelPath = sanitizeRelativeStoragePath(requestedPath);
      const roleCtx = await resolveStorageUserRoles(user.uid, user.email);
      if (!roleCtx.ok) {
        return res.status(roleCtx.status || 403).json({ success: false, error: roleCtx.error });
      }

      if (
        !canUserDeleteStoragePath(safeRelPath, user.uid, roleCtx.isPrivilegedStaff, {
          isPlatformStaff: roleCtx.isPlatformStaff,
          authorizedTenantIds: roleCtx.authorizedTenantIds,
        })
      ) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (RBAC): Anda hanya dapat menghapus berkas milik akun atau sekolah Anda sendiri.',
        });
      }

      const rootDir = getUploadsRootDir();
      const targetFullPath = path.resolve(rootDir, safeRelPath);

      if (targetFullPath !== rootDir && !targetFullPath.startsWith(rootDir + path.sep)) {
        return res.status(400).json({ success: false, error: 'Path penyimpanan tidak diizinkan.' });
      }

      if (fs.existsSync(targetFullPath)) {
        fs.unlinkSync(targetFullPath);
      }

      res.json({ success: true });
    } catch (error: any) {
      console.error('[storage/delete] Error:', error);
      res.status(500).json({ success: false, error: error?.message || 'Gagal menghapus file' });
    }
  });

  return router;
}
