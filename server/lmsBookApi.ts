import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { RowDataPacket } from 'mysql2';
import { getDbPool } from './db';
import { getSessionUser, SessionUser } from './auth';
import { getUploadsRootDir } from './storageApi';
import { callTenantAI } from './aiGateway';
import { resolveVerifiedCallerContext, sanitizeStrictTenantId } from './securityContext';

const ALLOWED_BOOK_ASSET_EXTS = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.mp3',
  '.wav',
  '.ogg',
]);

function matchesAllowedAssetMagic(buf: Buffer, assetType: 'pdf' | 'image' | 'audio'): boolean {
  if (!buf || buf.length < 4) return false;
  if (assetType === 'pdf') {
    return buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46; // %PDF
  }
  if (assetType === 'image') {
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    const isJpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    const isGif = buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38;
    const isWebp =
      buf.length >= 12 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP';
    return isPng || isJpg || isGif || isWebp;
  }
  // audio: ID3 / MPEG sync / RIFF WAVE / OggS
  const isId3 = buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33;
  const isMp3Sync = buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
  const isWav = buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE';
  const isOgg = buf.toString('ascii', 0, 4) === 'OggS';
  return isId3 || isMp3Sync || isWav || isOgg;
}

/**
 * EduOS Phase 2: Interactive Book Engine API Router (`/api/lms/books/*`)
 *
 * Architectural Guarantees:
 * - 100% Additive Multi-Tenant SQL (`lms_books`, `lms_book_pages`, `lms_book_assets`).
 * - Strict RBAC: Only room owner teacher or Curriculum/School Admin can create/edit/delete/upload/run AI.
 * - Students can ONLY read `published` books belonging to their official `className` room.
 * - Pure BYOK AI Authoring via centralized `callTenantAI` (uses tenant's encrypted Gemini API key).
 * - Safe cPanel-compatible local file uploads under `/uploads/lms-books/<tenantId>/<bookId>/`.
 */

const bookUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25MB max for PDF / video
  },
});

const ALLOWED_MIMES: Record<string, { type: 'pdf' | 'image' | 'audio'; maxBytes: number }> = {
  'application/pdf': { type: 'pdf', maxBytes: 25 * 1024 * 1024 },
  'image/png': { type: 'image', maxBytes: 10 * 1024 * 1024 },
  'image/jpeg': { type: 'image', maxBytes: 10 * 1024 * 1024 },
  'image/webp': { type: 'image', maxBytes: 10 * 1024 * 1024 },
  'image/gif': { type: 'image', maxBytes: 10 * 1024 * 1024 },
  'audio/mpeg': { type: 'audio', maxBytes: 15 * 1024 * 1024 },
  'audio/mp3': { type: 'audio', maxBytes: 15 * 1024 * 1024 },
  'audio/wav': { type: 'audio', maxBytes: 15 * 1024 * 1024 },
  'audio/ogg': { type: 'audio', maxBytes: 15 * 1024 * 1024 },
  'audio/webm': { type: 'audio', maxBytes: 15 * 1024 * 1024 },
};

function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function norm(v: unknown): string {
  return String(v || '').trim().toLowerCase();
}

function safeSegment(v: unknown): string {
  return String(v || '').replace(/[^a-zA-Z0-9._\-]/g, '_').slice(0, 120) || 'default';
}

interface ResolvedUserInfo {
  uid: string;
  email: string;
  name: string;
  tenantId: string;
  className: string;
  roles: Set<string>;
  isSchoolAdmin: boolean;
  isCurriculumManager: boolean;
  isTeacher: boolean;
  isStudent: boolean;
  isGraduated: boolean;
}

async function resolveUserInfo(session: SessionUser, explicitTenantId?: string): Promise<ResolvedUserInfo> {
  const ctx = await resolveVerifiedCallerContext(session, {
    requestedTenantId: explicitTenantId,
    requireTenant: true,
  });
  if (!ctx.ok) {
    const err: any = new Error(ctx.error || 'Akses ditolak.');
    err.httpStatus = ctx.status || 403;
    throw err;
  }

  const isSchoolAdmin = ctx.isSchoolAdmin;
  const isCurriculumManager = ctx.isCurriculumManager || ctx.roles.has('headmaster');
  const isTeacher = ctx.isTeacher || ctx.roles.has('wali_kelas');
  const isGraduated = String(ctx.profile?.status || '').toLowerCase() === 'graduated';

  return {
    uid: ctx.uid,
    email: ctx.email,
    name: ctx.displayName,
    tenantId: ctx.tenantId,
    className: String(ctx.profile?.className || ''),
    roles: ctx.roles,
    isSchoolAdmin,
    isCurriculumManager,
    isTeacher,
    isStudent: ctx.isStudent,
    isGraduated,
  };
}

async function hasActiveBookEntitlement(bookId: string, userId: string): Promise<boolean> {
  const pool = getDbPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id FROM lms_book_entitlements WHERE book_id = ? AND user_id = ? AND status = 'active' LIMIT 1`,
    [bookId, userId]
  );
  return rows.length > 0;
}

async function getActiveRoomStudents(
  tenantId: string,
  className: string
): Promise<{ uid: string; name: string; email: string }[]> {
  if (!className || !tenantId) return [];
  const pool = getDbPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'users' AND (tenant_id = ? OR tenant_id IS NULL)`,
    [tenantId]
  );
  const targetCls = norm(className);
  const result: { uid: string; name: string; email: string }[] = [];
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
        result.push({
          uid: String(u.uid || r.doc_id),
          name: String(u.name || u.displayName || 'Siswa'),
          email: String(u.email || ''),
        });
      }
    } catch {
      // ignore
    }
  }
  return result;
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function createLmsBookRouter(): Router {
  const router = Router();

  // Router-level auth, account status, and multi-tenant gate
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

  // 0. ALUMNI / PERSONAL LICENSED BOOK SHELF (ONLY books with active lms_book_entitlements for this user!)
  router.get('/alumni', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const tenantId = String(req.query.tenantId || '').trim();
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT b.*, e.grant_type, e.created_at AS granted_at, r.class_name, r.subject, r.teacher_name
         FROM lms_book_entitlements e
         JOIN lms_books b ON b.id = e.book_id
         LEFT JOIN lms_rooms r ON r.id = b.room_id AND r.tenant_id = b.tenant_id
         WHERE e.user_id = ? AND e.status = 'active' AND b.status = 'published'
         ORDER BY e.created_at DESC`,
        [info.uid]
      );

      const bookIds = rows.map((r) => r.id);
      const progressMap = new Map<string, number>();
      if (bookIds.length > 0) {
        const [progRows] = await pool.query<RowDataPacket[]>(
          `SELECT material_id, progress_percent FROM lms_student_progress WHERE student_id = ?`,
          [info.uid]
        );
        const progByMat = new Map<string, number>();
        progRows.forEach((p) => progByMat.set(String(p.material_id), Number(p.progress_percent || 0)));

        const placeholders = bookIds.map(() => '?').join(',');
        const [matRows] = await pool.query<RowDataPacket[]>(
          `SELECT id, source_ref_id FROM lms_materials WHERE source_type = 'interactive_book' AND source_ref_id IN (${placeholders})`,
          bookIds
        );
        const matByBook = new Map<string, string>();
        matRows.forEach((m) => m.source_ref_id && matByBook.set(String(m.source_ref_id), String(m.id)));

        for (const bId of bookIds) {
          const matId = matByBook.get(bId);
          progressMap.set(bId, (matId && progByMat.get(matId)) || progByMat.get(`book_${bId}`) || 0);
        }
      }

      return res.json({
        success: true,
        isGraduated: info.isGraduated,
        books: rows.map((b) => ({
          id: b.id,
          roomId: b.room_id || '',
          className: b.class_name || '',
          subject: b.subject || 'Materi Digital',
          teacherName: b.teacher_name || 'Guru Penyusun',
          title: b.title,
          description: b.description || '',
          pdfUrl: b.pdf_url || '',
          pageCount: Number(b.page_count || 1),
          status: b.status,
          grantType: b.grant_type || 'class_grant',
          grantedAt: Number(b.granted_at || b.created_at),
          myProgressPercent: progressMap.get(b.id) || 0,
          updatedAt: Number(b.updated_at),
        })),
      });
    } catch (err) {
      console.error('[lms/books/alumni GET] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat rak buku lisensi Anda.' });
    }
  });

  // 0A. LIST ALL INTERACTIVE BOOKS AUTHORED BY CURRENT TEACHER (Personal Library + Room-Linked)
  router.get('/mine', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const tenantId = String(req.query.tenantId || '').trim();
      const info = await resolveUserInfo(session, tenantId);
      if (!info.isTeacher) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Khusus Guru / Kurikulum.' });
      }

      const pool = getDbPool();
      const [bookRows] = await pool.query<RowDataPacket[]>(
        `SELECT b.*, r.class_name, r.subject
         FROM lms_books b LEFT JOIN lms_rooms r ON r.id = b.room_id AND r.tenant_id = b.tenant_id
         WHERE b.tenant_id = ? AND b.teacher_id = ?
         ORDER BY b.updated_at DESC`,
        [info.tenantId, info.uid]
      );

      const bookIds = bookRows.map((b) => b.id);
      const pageObjCounts = new Map<string, number>();
      if (bookIds.length > 0) {
        const placeholders = bookIds.map(() => '?').join(',');
        const [pageRows] = await pool.query<RowDataPacket[]>(
          `SELECT book_id, objects_json FROM lms_book_pages WHERE tenant_id = ? AND book_id IN (${placeholders})`,
          [info.tenantId, ...bookIds]
        );
        for (const p of pageRows) {
          const objs = parseJsonSafe<any[]>(p.objects_json, []);
          pageObjCounts.set(p.book_id, (pageObjCounts.get(p.book_id) || 0) + objs.length);
        }
      }

      return res.json({
        success: true,
        books: bookRows.map((b) => ({
          id: b.id,
          roomId: b.room_id || '',
          className: b.class_name || '',
          subject: b.subject || '',
          teacherId: b.teacher_id,
          title: b.title,
          description: b.description || '',
          pdfUrl: b.pdf_url || '',
          pageCount: Number(b.page_count || 1),
          objectCount: pageObjCounts.get(b.id) || 0,
          status: b.status,
          version: Number(b.version || 1),
          createdAt: Number(b.created_at),
          updatedAt: Number(b.updated_at),
        })),
      });
    } catch (err) {
      console.error('[lms/books/mine GET] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat perpustakaan buku guru.' });
    }
  });

  // 0B. CREATE STANDALONE PERSONAL INTERACTIVE BOOK (Teacher productivity — no schedule required!)
  router.post('/mine', async (req: Request, res: Response) => {
    const conn = await getDbPool().getConnection();
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { tenantId, title, description, pageCount, roomId } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);
      if (!info.isTeacher) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Khusus Guru / Kurikulum.' });
      }

      const cleanTitle = String(title || '').trim();
      if (!cleanTitle) {
        return res.status(400).json({ success: false, error: 'Judul buku interaktif wajib diisi.' });
      }

      let targetRoomId = '';
      if (roomId && String(roomId).trim()) {
        const [roomRows] = await conn.query<RowDataPacket[]>(
          `SELECT * FROM lms_rooms WHERE id = ? AND tenant_id = ? LIMIT 1`,
          [String(roomId).trim(), info.tenantId]
        );
        if (roomRows.length === 0) return res.status(404).json({ success: false, error: 'Ruang kelas tujuan tidak ditemukan.' });
        if (roomRows[0].teacher_id !== info.uid && !info.isCurriculumManager) {
          return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Anda bukan pengampu ruang kelas tujuan.' });
        }
        targetRoomId = String(roomId).trim();
      }

      const pagesNum = Math.max(1, Math.min(200, Number(pageCount || 1)));
      const bookId = genId('book');
      const now = Date.now();

      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO lms_books (id, tenant_id, room_id, teacher_id, title, description, pdf_url, page_count, status, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'draft', 1, ?, ?)`,
        [bookId, info.tenantId, targetRoomId, info.uid, cleanTitle, description ? String(description).trim() : null, pagesNum, now, now]
      );

      for (let p = 1; p <= pagesNum; p++) {
        await conn.query(
          `INSERT INTO lms_book_pages (id, tenant_id, book_id, page_number, width, height, objects_json, updated_at)
           VALUES (?, ?, ?, ?, 800, 1131, '[]', ?)`,
          [genId('pg'), info.tenantId, bookId, p, now]
        );
      }
      await conn.commit();

      return res.json({ success: true, id: bookId });
    } catch (err) {
      try { await conn.rollback(); } catch {}
      console.error('[lms/books/mine POST] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal membuat buku interaktif.' });
    } finally {
      conn.release();
    }
  });

  // 0C. ASSIGN / LINK STANDALONE BOOK TO AN OFFICIAL LMS ROOM (Strict Teacher Ownership RBAC)
  router.post('/:bookId/assign-room', async (req: Request, res: Response) => {
    const conn = await getDbPool().getConnection();
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { bookId } = req.params;
      const { tenantId, roomId, publishNow } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);
      if (!info.isTeacher) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Khusus Guru.' });
      }
      if (!roomId || !String(roomId).trim()) {
        return res.status(400).json({ success: false, error: 'Ruang kelas tujuan wajib dipilih.' });
      }

      const [bookRows] = await conn.query<RowDataPacket[]>(
        `SELECT * FROM lms_books WHERE id = ? AND tenant_id = ? LIMIT 1`,
        [bookId, info.tenantId]
      );
      if (bookRows.length === 0) return res.status(404).json({ success: false, error: 'Buku tidak ditemukan.' });
      const b = bookRows[0];
      if (b.teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Hanya penyusun buku yang dapat menautkannya.' });
      }

      const targetRoomId = String(roomId).trim();
      const [roomRows] = await conn.query<RowDataPacket[]>(
        `SELECT * FROM lms_rooms WHERE id = ? AND tenant_id = ? LIMIT 1`,
        [targetRoomId, info.tenantId]
      );
      if (roomRows.length === 0) return res.status(404).json({ success: false, error: 'Ruang kelas tujuan tidak ditemukan.' });
      const room = roomRows[0];
      if (room.teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Anda hanya dapat memasang buku ke ruang kelas yang Anda ampu.' });
      }

      const nextStatus = publishNow ? 'published' : b.status;
      const now = Date.now();

      await conn.beginTransaction();
      // Remove stale material sync if moving from a different room
      if (b.room_id && b.room_id !== targetRoomId) {
        await conn.query(
          `DELETE FROM lms_materials WHERE tenant_id = ? AND room_id = ? AND source_type = 'interactive_book' AND source_ref_id = ?`,
          [info.tenantId, b.room_id, bookId]
        );
      }

      await conn.query(
        `UPDATE lms_books SET room_id = ?, status = ?, updated_at = ? WHERE id = ?`,
        [targetRoomId, nextStatus, now, bookId]
      );

      if (nextStatus === 'published') {
        const [existingMat] = await conn.query<RowDataPacket[]>(
          `SELECT id FROM lms_materials WHERE tenant_id = ? AND room_id = ? AND source_type = 'interactive_book' AND source_ref_id = ? LIMIT 1`,
          [info.tenantId, targetRoomId, bookId]
        );
        if (existingMat.length > 0) {
          await conn.query(
            `UPDATE lms_materials SET title = ?, description = ?, is_published = 1, updated_at = ? WHERE id = ?`,
            [b.title, b.description || `Buku Digital Interaktif (${b.page_count} halaman)`, now, existingMat[0].id]
          );
        } else {
          await conn.query(
            `INSERT INTO lms_materials (id, tenant_id, room_id, teacher_id, source_type, source_ref_id, title, description, file_url, pertemuan, is_published, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'interactive_book', ?, ?, ?, NULL, ?, 1, ?, ?)`,
            [genId('mat'), info.tenantId, targetRoomId, b.teacher_id, bookId, b.title, b.description || `Buku Digital Interaktif (${b.page_count} halaman)`, `${b.page_count} Hal`, now, now]
          );
        }
      }
      await conn.commit();

      return res.json({
        success: true,
        roomId: targetRoomId,
        className: room.class_name,
        subject: room.subject,
        status: nextStatus,
      });
    } catch (err) {
      try { await conn.rollback(); } catch {}
      console.error('[lms/books/assign-room] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menautkan buku ke ruang kelas.' });
    } finally {
      conn.release();
    }
  });

  // 1. LIST BOOKS IN A ROOM
  router.get('/room/:roomId', async (req: Request, res: Response) => {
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

      const isOwner = room.teacher_id === info.uid || info.isCurriculumManager;
      const isClassStudent = info.isStudent && norm(info.className) === norm(room.class_name);
      const forceStudentView = String(req.query.viewAs || '') === 'student' && info.isSchoolAdmin;
      if (!isOwner && !isClassStudent) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Anda tidak terdaftar di ruang kelas ini.' });
      }

      const showDrafts = isOwner && !forceStudentView;
      const [bookRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_books WHERE tenant_id = ? AND room_id = ? ${showDrafts ? '' : "AND status = 'published'"} ORDER BY updated_at DESC`,
        [info.tenantId, roomId]
      );

      const bookIds = bookRows.map((b) => b.id);
      const pageObjCounts = new Map<string, number>();
      const progressMap = new Map<string, number>();

      if (bookIds.length > 0) {
        const placeholders = bookIds.map(() => '?').join(',');
        const [pageRows] = await pool.query<RowDataPacket[]>(
          `SELECT book_id, objects_json FROM lms_book_pages WHERE tenant_id = ? AND book_id IN (${placeholders})`,
          [info.tenantId, ...bookIds]
        );
        for (const p of pageRows) {
          const objs = parseJsonSafe<any[]>(p.objects_json, []);
          pageObjCounts.set(p.book_id, (pageObjCounts.get(p.book_id) || 0) + objs.length);
        }

        const [matRows] = await pool.query<RowDataPacket[]>(
          `SELECT id, source_ref_id FROM lms_materials WHERE tenant_id = ? AND room_id = ? AND source_type = 'interactive_book'`,
          [info.tenantId, roomId]
        );
        const matIdByBook = new Map<string, string>();
        matRows.forEach((m) => m.source_ref_id && matIdByBook.set(String(m.source_ref_id), String(m.id)));

        const [progRows] = await pool.query<RowDataPacket[]>(
          `SELECT material_id, progress_percent FROM lms_student_progress WHERE tenant_id = ? AND room_id = ? AND student_id = ?`,
          [info.tenantId, roomId, info.uid]
        );
        const progByMat = new Map<string, number>();
        progRows.forEach((p) => progByMat.set(String(p.material_id), Number(p.progress_percent || 0)));

        for (const bId of bookIds) {
          const matId = matIdByBook.get(bId);
          const pct = (matId && progByMat.get(matId)) || progByMat.get(`book_${bId}`) || 0;
          progressMap.set(bId, pct);
        }
      }

      return res.json({
        success: true,
        books: bookRows.map((b) => ({
          id: b.id,
          roomId: b.room_id,
          teacherId: b.teacher_id,
          title: b.title,
          description: b.description || '',
          pdfUrl: b.pdf_url || '',
          pageCount: Number(b.page_count || 1),
          objectCount: pageObjCounts.get(b.id) || 0,
          status: b.status,
          version: Number(b.version || 1),
          myProgressPercent: progressMap.get(b.id) || 0,
          createdAt: Number(b.created_at),
          updatedAt: Number(b.updated_at),
        })),
      });
    } catch (err) {
      console.error('[lms/books/room GET] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat daftar buku interaktif.' });
    }
  });

  // 2. CREATE NEW INTERACTIVE BOOK IN ROOM (Teacher Owner / Curriculum)
  router.post('/room/:roomId', async (req: Request, res: Response) => {
    const conn = await getDbPool().getConnection();
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { roomId } = req.params;
      const { tenantId, title, description, pageCount } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);

      const [roomRows] = await conn.query<RowDataPacket[]>(
        `SELECT * FROM lms_rooms WHERE id = ? AND tenant_id = ? LIMIT 1`,
        [roomId, info.tenantId]
      );
      if (roomRows.length === 0) return res.status(404).json({ success: false, error: 'Ruang kelas tidak ditemukan.' });
      const room = roomRows[0];

      if (room.teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Hanya guru pengampu yang dapat membuat buku interaktif.' });
      }

      const cleanTitle = String(title || '').trim();
      if (!cleanTitle) {
        return res.status(400).json({ success: false, error: 'Judul buku interaktif wajib diisi.' });
      }

      const pagesNum = Math.max(1, Math.min(200, Number(pageCount || 1)));
      const bookId = genId('book');
      const now = Date.now();

      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO lms_books (id, tenant_id, room_id, teacher_id, title, description, pdf_url, page_count, status, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'draft', 1, ?, ?)`,
        [bookId, info.tenantId, roomId, info.uid, cleanTitle, description ? String(description).trim() : null, pagesNum, now, now]
      );

      for (let p = 1; p <= pagesNum; p++) {
        await conn.query(
          `INSERT INTO lms_book_pages (id, tenant_id, book_id, page_number, width, height, objects_json, updated_at)
           VALUES (?, ?, ?, ?, 800, 1131, '[]', ?)`,
          [genId('pg'), info.tenantId, bookId, p, now]
        );
      }
      await conn.commit();

      return res.json({ success: true, id: bookId });
    } catch (err) {
      try { await conn.rollback(); } catch {}
      console.error('[lms/books/room POST] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal membuat buku interaktif.' });
    } finally {
      conn.release();
    }
  });

  // 3. GET FULL BOOK DETAIL (Book + Pages + Assets + Room + Reading Progress)
  router.get('/:bookId', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { bookId } = req.params;
      const tenantId = String(req.query.tenantId || '').trim();
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [bookRows] = await pool.query<RowDataPacket[]>(
        `SELECT b.*, r.class_name, r.subject, r.teacher_id AS room_teacher_id, r.teacher_name
         FROM lms_books b LEFT JOIN lms_rooms r ON r.id = b.room_id AND r.tenant_id = b.tenant_id
         WHERE b.id = ? AND b.tenant_id = ? LIMIT 1`,
        [bookId, info.tenantId]
      );
      if (bookRows.length === 0) return res.status(404).json({ success: false, error: 'Buku interaktif tidak ditemukan.' });
      const b = bookRows[0];

      const isOwner = b.room_teacher_id === info.uid || b.teacher_id === info.uid || info.isCurriculumManager;
      const hasEntitlement = await hasActiveBookEntitlement(bookId, info.uid);
      const isClassStudent =
        !info.isGraduated && Boolean(b.class_name) && info.isStudent && norm(info.className) === norm(b.class_name);
      const forceStudentView = String(req.query.viewAs || '') === 'student' && info.isSchoolAdmin;

      // Strict Alumni Isolation: graduated accounts can ONLY view published books they hold an active entitlement for!
      if (info.isGraduated && !info.isSchoolAdmin) {
        if (!hasEntitlement || b.status !== 'published') {
          return res.status(403).json({
            success: false,
            error: 'Akses ditolak (RBAC): Akun Alumni hanya dapat membaca buku yang terdaftar pada lisensi pribadi Anda.',
          });
        }
      } else if (!isOwner && !isClassStudent && !hasEntitlement) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Buku ini bukan untuk kelas Anda.' });
      } else if ((!isOwner || forceStudentView) && b.status !== 'published') {
        return res.status(403).json({ success: false, error: 'Buku interaktif ini masih berupa draf dan belum diterbitkan guru.' });
      }

      // Auto-record permanent class entitlement for active class students when teacher enabled grant_alumni_access
      if (isClassStudent && Number(b.grant_alumni_access || 0) === 1 && !hasEntitlement && b.status === 'published') {
        const now = Date.now();
        await pool.query(
          `INSERT IGNORE INTO lms_book_entitlements (id, tenant_id, book_id, user_id, grant_type, granted_by, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'class_grant', ?, 'active', ?, ?)`,
          [genId('ent'), info.tenantId, bookId, info.uid, b.teacher_id, now, now]
        );
      }

      const [pageRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_book_pages WHERE tenant_id = ? AND book_id = ? ORDER BY page_number ASC`,
        [info.tenantId, bookId]
      );
      const [assetRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_book_assets WHERE tenant_id = ? AND book_id = ? ORDER BY created_at DESC`,
        [info.tenantId, bookId]
      );

      // Ensure at least `page_count` pages are returned in order
      const pageMap = new Map<number, any>();
      for (const p of pageRows) {
        pageMap.set(Number(p.page_number), {
          id: p.id,
          pageNumber: Number(p.page_number),
          width: Number(p.width || 800),
          height: Number(p.height || 1131),
          objects: parseJsonSafe<any[]>(p.objects_json, []),
        });
      }
      const totalPages = Math.max(1, Number(b.page_count || pageRows.length || 1));
      const pages = [];
      for (let i = 1; i <= totalPages; i++) {
        pages.push(
          pageMap.get(i) || {
            id: `pg_virtual_${bookId}_${i}`,
            pageNumber: i,
            width: 800,
            height: 1131,
            objects: [],
          }
        );
      }

      const isAlumniView = Boolean(info.isGraduated && !info.isSchoolAdmin);
      return res.json({
        success: true,
        canEdit: isOwner && !forceStudentView && !isAlumniView,
        isAlumniView,
        watermarkText: isAlumniView || hasEntitlement ? `${info.name} • ${info.email}` : '',
        book: {
          id: b.id,
          roomId: b.room_id,
          className: b.class_name,
          subject: b.subject,
          teacherName: b.teacher_name || 'Guru Mapel',
          title: b.title,
          description: b.description || '',
          pdfUrl: b.pdf_url || '',
          pageCount: totalPages,
          status: b.status,
          visibility: b.visibility || 'room_only',
          priceIdr: Number(b.price_idr || 0),
          grantAlumniAccess: Boolean(Number(b.grant_alumni_access || 0)),
          version: Number(b.version || 1),
          updatedAt: Number(b.updated_at),
        },
        pages,
        assets: assetRows.map((a) => ({
          id: a.id,
          type: a.asset_type,
          name: a.file_name,
          url: a.file_url,
          mimeType: a.mime_type,
          size: Number(a.file_size || 0),
          createdAt: Number(a.created_at),
        })),
      });
    } catch (err) {
      console.error('[lms/books/:bookId GET] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal membuka buku interaktif.' });
    }
  });

  // 4. UPDATE BOOK METADATA, PAGES, OBJECTS & PUBLISH SYNC
  router.put('/:bookId', async (req: Request, res: Response) => {
    const conn = await getDbPool().getConnection();
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { bookId } = req.params;
      const { tenantId, title, description, pdfUrl, pageCount, status, pages, visibility, priceIdr, grantAlumniAccess } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);

      const [bookRows] = await conn.query<RowDataPacket[]>(
        `SELECT b.*, r.teacher_id AS room_teacher_id, r.class_name AS room_class_name
         FROM lms_books b LEFT JOIN lms_rooms r ON r.id = b.room_id AND r.tenant_id = b.tenant_id
         WHERE b.id = ? AND b.tenant_id = ? LIMIT 1`,
        [bookId, info.tenantId]
      );
      if (bookRows.length === 0) return res.status(404).json({ success: false, error: 'Buku interaktif tidak ditemukan.' });
      const b = bookRows[0];

      if (b.room_teacher_id !== info.uid && b.teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Hanya guru pengampu yang dapat mengubah buku ini.' });
      }

      const nextTitle = title !== undefined ? String(title).trim() || b.title : b.title;
      const nextDesc = description !== undefined ? String(description).trim() : b.description;
      const nextPdfUrl = pdfUrl !== undefined ? (String(pdfUrl).trim() || null) : b.pdf_url;
      const nextStatus = status === 'published' || status === 'draft' ? status : b.status;
      if (nextStatus === 'published' && !b.room_id) {
        return res.status(400).json({
          success: false,
          error: 'Buku ini masih Draf Mandiri. Tautkan dulu ke salah satu Ruang Kelas Anda sebelum menerbitkannya ke siswa.',
        });
      }
      const nextVisibility =
        visibility === 'room_only' || visibility === 'school_catalog' || visibility === 'marketplace'
          ? visibility
          : b.visibility || 'room_only';
      const nextPriceIdr = priceIdr !== undefined ? Math.max(0, Math.round(Number(priceIdr) || 0)) : Number(b.price_idr || 0);
      const nextGrantAlumni =
        grantAlumniAccess !== undefined ? (grantAlumniAccess ? 1 : 0) : Number(b.grant_alumni_access || 0);
      const nextPageCount = pageCount !== undefined ? Math.max(1, Math.min(200, Number(pageCount))) : Number(b.page_count || 1);
      const nextVersion = Number(b.version || 1) + 1;
      const now = Date.now();

      await conn.beginTransaction();
      await conn.query(
        `UPDATE lms_books SET title = ?, description = ?, pdf_url = ?, page_count = ?, status = ?, visibility = ?, price_idr = ?, grant_alumni_access = ?, version = ?, updated_at = ? WHERE id = ?`,
        [nextTitle, nextDesc, nextPdfUrl, nextPageCount, nextStatus, nextVisibility, nextPriceIdr, nextGrantAlumni, nextVersion, now, bookId]
      );

      if (nextStatus === 'published' && nextGrantAlumni === 1 && b.room_id && b.room_class_name) {
        const activeStudents = await getActiveRoomStudents(info.tenantId, String(b.room_class_name));
        for (const st of activeStudents) {
          await conn.query(
            `INSERT IGNORE INTO lms_book_entitlements (id, tenant_id, book_id, user_id, grant_type, granted_by, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'class_grant', ?, 'active', ?, ?)`,
            [genId('ent'), info.tenantId, bookId, st.uid, info.uid, now, now]
          );
        }
      }

      if (Array.isArray(pages)) {
        for (const p of pages) {
          const pNum = Math.max(1, Math.min(200, Number(p.pageNumber || 1)));
          const w = Number(p.width || 800);
          const h = Number(p.height || 1131);
          const objs = Array.isArray(p.objects) ? p.objects : [];
          await conn.query(
            `INSERT INTO lms_book_pages (id, tenant_id, book_id, page_number, width, height, objects_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE width = VALUES(width), height = VALUES(height), objects_json = VALUES(objects_json), updated_at = VALUES(updated_at)`,
            [genId('pg'), info.tenantId, bookId, pNum, w, h, JSON.stringify(objs), now]
          );
        }
      }

      // Sync with lms_materials only when book is linked to a room
      if (b.room_id) {
        const [existingMat] = await conn.query<RowDataPacket[]>(
          `SELECT id FROM lms_materials WHERE tenant_id = ? AND room_id = ? AND source_type = 'interactive_book' AND source_ref_id = ? LIMIT 1`,
          [info.tenantId, b.room_id, bookId]
        );
        if (nextStatus === 'published') {
          if (existingMat.length > 0) {
            await conn.query(
              `UPDATE lms_materials SET title = ?, description = ?, is_published = 1, updated_at = ? WHERE id = ?`,
              [nextTitle, nextDesc || `Buku Digital Interaktif (${nextPageCount} halaman)`, now, existingMat[0].id]
            );
          } else {
            await conn.query(
              `INSERT INTO lms_materials (id, tenant_id, room_id, teacher_id, source_type, source_ref_id, title, description, file_url, pertemuan, is_published, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'interactive_book', ?, ?, ?, NULL, ?, 1, ?, ?)`,
              [genId('mat'), info.tenantId, b.room_id, b.teacher_id, bookId, nextTitle, nextDesc || `Buku Digital Interaktif (${nextPageCount} halaman)`, `${nextPageCount} Hal`, now, now]
            );
          }
        } else if (existingMat.length > 0) {
          await conn.query(`UPDATE lms_materials SET is_published = 0, updated_at = ? WHERE id = ?`, [now, existingMat[0].id]);
        }
      }

      await conn.commit();
      return res.json({ success: true, version: nextVersion, status: nextStatus });
    } catch (err) {
      try { await conn.rollback(); } catch {}
      console.error('[lms/books/:bookId PUT] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyimpan perubahan buku interaktif.' });
    } finally {
      conn.release();
    }
  });

  // 5. DELETE BOOK (Teacher Owner / Curriculum)
  router.delete('/:bookId', async (req: Request, res: Response) => {
    const conn = await getDbPool().getConnection();
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { bookId } = req.params;
      const tenantId = String(req.query.tenantId || '').trim();
      const info = await resolveUserInfo(session, tenantId);

      const [bookRows] = await conn.query<RowDataPacket[]>(
        `SELECT b.*, r.teacher_id AS room_teacher_id
         FROM lms_books b LEFT JOIN lms_rooms r ON r.id = b.room_id AND r.tenant_id = b.tenant_id
         WHERE b.id = ? AND b.tenant_id = ? LIMIT 1`,
        [bookId, info.tenantId]
      );
      if (bookRows.length === 0) return res.status(404).json({ success: false, error: 'Buku tidak ditemukan.' });
      const b = bookRows[0];

      if (b.room_teacher_id !== info.uid && b.teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Anda tidak berwenang menghapus buku ini.' });
      }

      await conn.beginTransaction();
      await conn.query(`DELETE FROM lms_book_entitlements WHERE book_id = ? AND tenant_id = ?`, [bookId, info.tenantId]);
      await conn.query(`DELETE FROM lms_book_pages WHERE book_id = ? AND tenant_id = ?`, [bookId, info.tenantId]);
      await conn.query(`DELETE FROM lms_book_assets WHERE book_id = ? AND tenant_id = ?`, [bookId, info.tenantId]);
      if (b.room_id) {
        await conn.query(
          `DELETE FROM lms_materials WHERE tenant_id = ? AND room_id = ? AND source_type = 'interactive_book' AND source_ref_id = ?`,
          [info.tenantId, b.room_id, bookId]
        );
      }
      await conn.query(`DELETE FROM lms_books WHERE id = ? AND tenant_id = ?`, [bookId, info.tenantId]);
      await conn.commit();

      return res.json({ success: true });
    } catch (err) {
      try { await conn.rollback(); } catch {}
      console.error('[lms/books/:bookId DELETE] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menghapus buku interaktif.' });
    } finally {
      conn.release();
    }
  });

  // 6. UPLOAD PDF OR MEDIA ASSET FOR A BOOK (Safe MIME & Size Verification)
  router.post('/:bookId/upload-asset', bookUpload.single('file'), async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { bookId } = req.params;
      const tenantId = String(req.body?.tenantId || req.query.tenantId || '').trim();
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [bookRows] = await pool.query<RowDataPacket[]>(
        `SELECT b.*, r.teacher_id AS room_teacher_id
         FROM lms_books b LEFT JOIN lms_rooms r ON r.id = b.room_id AND r.tenant_id = b.tenant_id
         WHERE b.id = ? AND b.tenant_id = ? LIMIT 1`,
        [bookId, info.tenantId]
      );
      if (bookRows.length === 0) return res.status(404).json({ success: false, error: 'Buku tidak ditemukan.' });
      const b = bookRows[0];

      if (b.room_teacher_id !== info.uid && b.teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Hanya guru pengampu yang dapat mengunggah aset buku.' });
      }

      const file = req.file;
      if (!file) return res.status(400).json({ success: false, error: 'Berkas tidak ditemukan.' });

      const mimeSpec = ALLOWED_MIMES[String(file.mimetype || '').toLowerCase()];
      if (!mimeSpec) {
        const isVideo = String(file.mimetype || '').toLowerCase().startsWith('video/');
        return res.status(400).json({
          success: false,
          error: isVideo
            ? 'Demi efisiensi ruang server sekolah, unggah file video langsung dinonaktifkan. Gunakan fitur Video Embed (YouTube / Google Drive / Vimeo).'
            : 'Format berkas tidak didukung. Gunakan PDF, PNG/JPG/WebP/GIF, atau MP3/WAV/OGG.',
        });
      }
      if (file.size > mimeSpec.maxBytes) {
        return res.status(400).json({
          success: false,
          error: `Ukuran berkas melebihi batas maksimum (${Math.round(mimeSpec.maxBytes / (1024 * 1024))} MB).`,
        });
      }

      const rootDir = getUploadsRootDir();
      const safeTenant = safeSegment(info.tenantId);
      const safeBook = safeSegment(bookId);
      const rawExt = path.extname(file.originalname || '').toLowerCase();
      if (!ALLOWED_BOOK_ASSET_EXTS.has(rawExt)) {
        return res.status(400).json({
          success: false,
          error: 'Ekstensi berkas tidak diizinkan. Gunakan ekstensi PDF, PNG/JPG/WebP/GIF, atau MP3/WAV/OGG.',
        });
      }
      if (!matchesAllowedAssetMagic(file.buffer, mimeSpec.type)) {
        return res.status(400).json({
          success: false,
          error: 'Isi berkas tidak sesuai dengan format yang diklaim (validasi signature berkas gagal).',
        });
      }
      const safeOrig = safeSegment(file.originalname || `asset_${Date.now()}${rawExt}`);
      const fileName = `${Date.now()}_${safeOrig}`;
      const relPath = `lms-books/${safeTenant}/${safeBook}/${fileName}`;
      const targetFull = path.resolve(rootDir, relPath);
      const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;

      if (!targetFull.startsWith(rootPrefix)) {
        return res.status(400).json({ success: false, error: 'Path penyimpanan tidak valid.' });
      }

      fs.mkdirSync(path.dirname(targetFull), { recursive: true });
      fs.writeFileSync(targetFull, file.buffer);

      const fileUrl = `/uploads/${relPath}`;
      const assetId = genId('ast');
      const now = Date.now();

      await pool.query(
        `INSERT INTO lms_book_assets (id, tenant_id, book_id, owner_id, asset_type, file_name, file_url, mime_type, file_size, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [assetId, info.tenantId, bookId, info.uid, mimeSpec.type, file.originalname || fileName, fileUrl, file.mimetype, file.size, now]
      );

      if (mimeSpec.type === 'pdf') {
        const incomingPageCount = Number(req.body?.pageCount || 0);
        if (incomingPageCount > 0) {
          await pool.query(
            `UPDATE lms_books SET pdf_url = ?, page_count = ?, updated_at = ? WHERE id = ?`,
            [fileUrl, Math.min(200, incomingPageCount), now, bookId]
          );
        } else {
          await pool.query(`UPDATE lms_books SET pdf_url = ?, updated_at = ? WHERE id = ?`, [fileUrl, now, bookId]);
        }
      }

      return res.json({
        success: true,
        asset: {
          id: assetId,
          type: mimeSpec.type,
          name: file.originalname || fileName,
          url: fileUrl,
          mimeType: file.mimetype,
          size: file.size,
        },
      });
    } catch (err) {
      console.error('[lms/books/upload-asset] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal mengunggah aset buku interaktif.' });
    }
  });

  // 7. STUDENT READING PROGRESS FOR INTERACTIVE BOOK
  router.post('/:bookId/progress', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { bookId } = req.params;
      const { tenantId, currentPage, totalPages } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [bookRows] = await pool.query<RowDataPacket[]>(
        `SELECT b.*, r.class_name FROM lms_books b JOIN lms_rooms r ON r.id = b.room_id
         WHERE b.id = ? AND b.tenant_id = ? LIMIT 1`,
        [bookId, info.tenantId]
      );
      if (bookRows.length === 0) return res.status(404).json({ success: false, error: 'Buku tidak ditemukan.' });
      const b = bookRows[0];

      const isClassStudent = !info.isGraduated && info.isStudent && norm(info.className) === norm(b.class_name);
      const hasEntitlement = await hasActiveBookEntitlement(bookId, info.uid);
      if (!isClassStudent && !hasEntitlement && !info.isSchoolAdmin) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }
      if (!info.isSchoolAdmin && b.status !== 'published') {
        return res.status(403).json({ success: false, error: 'Buku belum diterbitkan.' });
      }

      const tot = Math.max(1, Number(totalPages || b.page_count || 1));
      const cur = Math.max(1, Math.min(tot, Number(currentPage || 1)));
      const pct = Math.min(100, Math.round((cur / tot) * 100));
      const status = pct >= 90 ? 'completed' : 'in_progress';
      const now = Date.now();

      // Link progress to the published lms_materials row if present, else fallback id `book_<bookId>`
      const [matRows] = await pool.query<RowDataPacket[]>(
        `SELECT id FROM lms_materials WHERE tenant_id = ? AND room_id = ? AND source_type = 'interactive_book' AND source_ref_id = ? LIMIT 1`,
        [info.tenantId, b.room_id, bookId]
      );
      const materialKey = matRows.length > 0 ? String(matRows[0].id) : `book_${bookId}`;

      await pool.query(
        `INSERT INTO lms_student_progress (id, tenant_id, room_id, material_id, student_id, status, progress_percent, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           status = IF(progress_percent >= VALUES(progress_percent), status, VALUES(status)),
           progress_percent = GREATEST(progress_percent, VALUES(progress_percent)),
           updated_at = VALUES(updated_at)`,
        [genId('prog'), info.tenantId, b.room_id, materialKey, info.uid, status, pct, now]
      );

      return res.json({ success: true, progressPercent: pct, status });
    } catch (err) {
      console.error('[lms/books/progress] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal mencatat progres membaca buku.' });
    }
  });

  // 7B. TEACHER: LIST BOOK ENTITLEMENTS (Who holds permanent / alumni license to this book)
  router.get('/:bookId/entitlements', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { bookId } = req.params;
      const tenantId = String(req.query.tenantId || '').trim();
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [bookRows] = await pool.query<RowDataPacket[]>(
        `SELECT b.*, r.teacher_id AS room_teacher_id, r.class_name AS room_class_name
         FROM lms_books b LEFT JOIN lms_rooms r ON r.id = b.room_id AND r.tenant_id = b.tenant_id
         WHERE b.id = ? AND b.tenant_id = ? LIMIT 1`,
        [bookId, info.tenantId]
      );
      if (bookRows.length === 0) return res.status(404).json({ success: false, error: 'Buku tidak ditemukan.' });
      const b = bookRows[0];

      if (b.room_teacher_id !== info.uid && b.teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Khusus guru penyusun buku.' });
      }

      const [entRows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM lms_book_entitlements WHERE book_id = ? AND tenant_id = ? ORDER BY created_at DESC`,
        [bookId, info.tenantId]
      );

      // Enrich user names/emails/status strictly scoped to info.tenantId (no cross-tenant PII leak)
      const [userDocs] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'users' AND (tenant_id = ? OR tenant_id IS NULL)`,
        [info.tenantId]
      );
      const userMap = new Map<string, any>();
      for (const r of userDocs) {
        try {
          const u = JSON.parse(r.data);
          const docTenant = sanitizeStrictTenantId(u.tenantId || r.tenant_id || '');
          if (docTenant && docTenant !== info.tenantId) continue;
          userMap.set(String(u.uid || r.doc_id), u);
        } catch {}
      }

      const roomStudents = b.room_class_name
        ? await getActiveRoomStudents(info.tenantId, String(b.room_class_name))
        : [];

      return res.json({
        success: true,
        roomClassName: b.room_class_name || '',
        roomStudentCount: roomStudents.length,
        entitlements: entRows.map((e) => {
          const u = userMap.get(String(e.user_id));
          return {
            id: e.id,
            userId: e.user_id,
            userName: u?.name || u?.displayName || 'Pengguna',
            userEmail: u?.email || '',
            userStatus: u?.status || 'active',
            grantType: e.grant_type,
            status: e.status,
            createdAt: Number(e.created_at),
          };
        }),
      });
    } catch (err) {
      console.error('[lms/books/entitlements GET] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat daftar penerima lisensi buku.' });
    }
  });

  // 7C. TEACHER: GRANT OR REVOKE PERMANENT BOOK ENTITLEMENTS (Class Grant / Individual / Revoke)
  router.post('/:bookId/entitlements', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { bookId } = req.params;
      const { tenantId, action, userId, grantType } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [bookRows] = await pool.query<RowDataPacket[]>(
        `SELECT b.*, r.teacher_id AS room_teacher_id, r.class_name AS room_class_name
         FROM lms_books b LEFT JOIN lms_rooms r ON r.id = b.room_id AND r.tenant_id = b.tenant_id
         WHERE b.id = ? AND b.tenant_id = ? LIMIT 1`,
        [bookId, info.tenantId]
      );
      if (bookRows.length === 0) return res.status(404).json({ success: false, error: 'Buku tidak ditemukan.' });
      const b = bookRows[0];

      if (b.room_teacher_id !== info.uid && b.teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Khusus guru penyusun buku.' });
      }

      const now = Date.now();
      const safeAction = String(action || 'grant_room');

      if (safeAction === 'grant_room') {
        if (!b.room_class_name) {
          return res.status(400).json({ success: false, error: 'Buku belum ditautkan ke ruang kelas mana pun.' });
        }
        const students = await getActiveRoomStudents(info.tenantId, String(b.room_class_name));
        let granted = 0;
        for (const st of students) {
          await pool.query(
            `INSERT INTO lms_book_entitlements (id, tenant_id, book_id, user_id, grant_type, granted_by, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'class_grant', ?, 'active', ?, ?)
             ON DUPLICATE KEY UPDATE status = 'active', updated_at = VALUES(updated_at)`,
            [genId('ent'), info.tenantId, bookId, st.uid, info.uid, now, now]
          );
          granted++;
        }
        return res.json({ success: true, grantedCount: granted, message: `Akses permanen diberikan kepada ${granted} siswa Kelas ${b.room_class_name}.` });
      }

      const targetUid = String(userId || '').trim();
      if (!targetUid) return res.status(400).json({ success: false, error: 'userId wajib diisi.' });

      if (safeAction === 'revoke_user') {
        await pool.query(
          `UPDATE lms_book_entitlements SET status = 'revoked', updated_at = ? WHERE book_id = ? AND user_id = ? AND tenant_id = ?`,
          [now, bookId, targetUid, info.tenantId]
        );
        return res.json({ success: true, message: 'Lisensi baca pengguna berhasil dicabut.' });
      }

      const safeGrantType =
        grantType === 'purchased' || grantType === 'school_license' ? grantType : 'class_grant';
      await pool.query(
        `INSERT INTO lms_book_entitlements (id, tenant_id, book_id, user_id, grant_type, granted_by, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
         ON DUPLICATE KEY UPDATE status = 'active', grant_type = VALUES(grant_type), updated_at = VALUES(updated_at)`,
        [genId('ent'), info.tenantId, bookId, targetUid, safeGrantType, info.uid, now, now]
      );
      return res.json({ success: true, message: 'Lisensi baca permanen berhasil diberikan.' });
    } catch (err) {
      console.error('[lms/books/entitlements POST] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memperbarui lisensi buku.' });
    }
  });

  // 8. PURE-BYOK AI AUTHORING ASSISTANT FOR INTERACTIVE BOOKS (Teacher Owner / Curriculum)
  router.post('/:bookId/ai-assist', async (req: Request, res: Response) => {
    try {
      const session = getSessionUser(req);
      if (!session) return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });

      const { bookId } = req.params;
      const { tenantId, action, pageNumber, pageText, prompt: userPrompt } = req.body || {};
      const info = await resolveUserInfo(session, tenantId);
      const pool = getDbPool();

      const [bookRows] = await pool.query<RowDataPacket[]>(
        `SELECT b.*, r.class_name, r.subject, r.teacher_id AS room_teacher_id
         FROM lms_books b LEFT JOIN lms_rooms r ON r.id = b.room_id AND r.tenant_id = b.tenant_id
         WHERE b.id = ? AND b.tenant_id = ? LIMIT 1`,
        [bookId, info.tenantId]
      );
      if (bookRows.length === 0) return res.status(404).json({ success: false, error: 'Buku tidak ditemukan.' });
      const b = bookRows[0];

      if (b.room_teacher_id !== info.uid && b.teacher_id !== info.uid && !info.isCurriculumManager) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC): Khusus guru pengampu buku ini.' });
      }

      const safeAction = String(action || 'analyze_page');
      const excerpt = String(pageText || '').trim().slice(0, 4000);
      const contextHeader = `Mata Pelajaran: ${b.subject || 'Umum / Sesuai Judul'} | Kelas: ${b.class_name || 'Persiapan Mandiri'} | Judul Buku: ${b.title} | Halaman ke-${Number(pageNumber || 1)}.`;

      let systemPrompt = '';
      let featureKey = 'lms_book_ai';

      if (safeAction === 'analyze_page') {
        featureKey = 'lms_book_analyze';
        systemPrompt = `Anda adalah desainer instruksional Kurikulum Merdeka ahli.
${contextHeader}
Teks halaman buku:
"""
${excerpt || '(Halaman belum memiliki teks ekstrak — analisis berdasarkan judul buku dan mapel)'}
"""

Kembalikan JSON MURNI (tanpa markdown \`\`\`json) dengan struktur:
{
  "summary": "Ringkasan padat 2-3 kalimat materi halaman ini dalam Bahasa Indonesia",
  "difficulty": "Dasar" | "Menengah" | "Lanjut",
  "keyConcepts": ["Konsep 1", "Konsep 2", "Konsep 3"],
  "learningObjectives": ["Tujuan belajar 1", "Tujuan belajar 2"],
  "quickCheckQuestions": [
    { "question": "Pertanyaan pemahaman singkat?", "answer": "Jawaban kunci ringkas" }
  ]
}`;
      } else if (safeAction === 'recommend_interactive') {
        featureKey = 'lms_book_recommend';
        systemPrompt = `Anda adalah arsitek buku digital interaktif pendidikan.
${contextHeader}
Teks halaman buku:
"""
${excerpt || '(Analisis berdasarkan judul buku dan mapel)'}
"""

Rekomendasikan 3 sampai 4 objek interaktif yang sangat membantu siswa memahami halaman ini.
Tipe objek yang didukung engine kami:
- "text": kotak catatan penting / rangkuman singkat (mendukung rumus inline $...$ dan kimia \\ce{...}; data: { text, bgColor, textColor })
- "formula": kartu persamaan Matematika/Fisika/Kimia khusus KaTeX + mhchem (data: { latex, caption, formulaTheme: "academic" | "amber" | "transparent" | "dark", fontSize: 17 })
- "button": tombol interaktif yang membuka popup penjelasan konsep atau mini-kuis (mendukung $...$ & \\ce{...}; data: { label, actionType: "popup", popupTitle, popupContent, color })
- "canvas": simulasi fisika bawaan jika relevan, component: "physics.newton" (gravitasi & tumbukan) atau "physics.wave" (gelombang sinus)
- "simulation_iframe": lab virtual interaktif jika relevan, pilih salah satu src resmi:
  * "/simulations/precision-measurement.html" (Jangka Sorong & Mikrometer)
  * "https://phet.colorado.edu/sims/html/circuit-construction-kit-dc-virtual-lab/latest/circuit-construction-kit-dc-virtual-lab_all.html?locale=in" (Rangkaian Listrik DC)
  * "https://phet.colorado.edu/sims/html/projectile-motion/latest/projectile-motion_all.html?locale=in" (Gerak Parabola)
  * "https://phet.colorado.edu/sims/html/ph-scale/latest/ph-scale_all.html?locale=in" (Skala pH Kimia)
  * "https://phet.colorado.edu/sims/html/build-an-atom/latest/build-an-atom_all.html?locale=in" (Struktur Atom Kimia)
  * "https://phet.colorado.edu/sims/html/balancing-chemical-equations/latest/balancing-chemical-equations_all.html?locale=in" (Penyetaraan Reaksi Kimia)
  * "https://phet.colorado.edu/sims/html/molecule-shapes/latest/molecule-shapes_all.html?locale=in" (Bentuk Molekul 3D VSEPR Kimia)
  * "https://phet.colorado.edu/sims/html/molarity/latest/molarity_all.html?locale=in" (Molaritas Larutan Kimia)
  * "https://phet.colorado.edu/sims/html/acid-base-solutions/latest/acid-base-solutions_all.html?locale=in" (Larutan Asam-Basa Kimia)
  * "https://embed.molview.org/v1/?mode=balls&smiles=O" (MolView 3D Molekul Kimia — bisa ganti parameter smiles)
  * "https://www.desmos.com/calculator?embed" (Grafik Fungsi Matematika)
  * "https://www.geogebra.org/graphing?embed" (Geometri & Grafik Matematika)

Kembalikan JSON MURNI (tanpa markdown) dengan struktur:
{
  "recommendations": [
    {
      "title": "Judul singkat rekomendasi",
      "reason": "Kenapa cocok untuk halaman ini",
      "objectTemplate": {
        "type": "text" | "formula" | "button" | "canvas" | "simulation_iframe",
        "x": 10,
        "y": 15,
        "width": 35,
        "height": 18,
        "component": "(khusus type canvas: physics.newton atau physics.wave)",
        "data": {}
      }
    }
  ]
}`;
      } else {
        featureKey = 'lms_book_generate';
        const instruction = String(userPrompt || '').trim();
        if (!instruction) {
          return res.status(400).json({ success: false, error: 'Instruksi pembuatan objek wajib diisi.' });
        }
        systemPrompt = `Anda adalah generator objek interaktif untuk buku digital EduOS.
${contextHeader}
Konteks teks halaman:
"""
${excerpt || '(Tidak ada teks halaman)'}
"""
Permintaan Guru: "${instruction}"

Hasilkan 1 objek interaktif siap pasang dalam JSON MURNI (tanpa markdown) dengan struktur:
{
  "explanation": "Penjelasan singkat apa yang dibuat",
  "object": {
    "type": "text" | "formula" | "button" | "canvas" | "simulation_iframe",
    "x": 12,
    "y": 18,
    "width": 38,
    "height": 20,
    "component": "(isi hanya jika type=canvas: physics.newton atau physics.wave)",
    "data": {
      "text": "(jika type=text, boleh pakai $...$ atau \\ce{...})",
      "latex": "(jika type=formula, tulis ekspresi LaTeX/mhchem tanpa tanda $ pembungkus)",
      "caption": "(keterangan singkat jika type=formula)",
      "formulaTheme": "academic",
      "bgColor": "#eef2ff",
      "textColor": "#1e1b4b",
      "label": "(jika type=button)",
      "actionType": "popup",
      "popupTitle": "(judul popup jika type=button)",
      "popupContent": "(isi penjelasan / soal & pembahasan jika type=button)",
      "color": "#4f46e5",
      "title": "(jika type=simulation_iframe)",
      "src": "/simulations/precision-measurement.html"
    }
  }
}`;
      }

      const aiRes = await callTenantAI(req, {
        tenantId: info.tenantId,
        feature: featureKey,
        contents: systemPrompt,
        config: {
          responseMimeType: 'application/json',
          temperature: 0.35,
        },
        fallbackErrorMessage: 'Gagal memproses Asisten AI Buku Interaktif.',
      });

      if (!aiRes.ok) {
        return res.status(aiRes.status || 500).json({
          success: false,
          code: aiRes.code,
          error: aiRes.error,
        });
      }

      let rawText = String(aiRes.response?.text || '{}').trim();
      rawText = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();
      const parsed = parseJsonSafe<any>(rawText, null);
      if (!parsed) {
        return res.status(500).json({ success: false, error: 'Format respons AI tidak valid. Silakan coba ulang.' });
      }

      return res.json({
        success: true,
        action: safeAction,
        model: aiRes.model,
        result: parsed,
      });
    } catch (err) {
      console.error('[lms/books/ai-assist] Error:', err);
      return res.status(500).json({ success: false, error: 'Terjadi kesalahan pada Asisten AI Buku.' });
    }
  });

  return router;
}
