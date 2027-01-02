import { Router, Request, Response } from 'express';
import { RowDataPacket } from 'mysql2/promise';
import { getDbPool } from './db';
import { getSessionUser } from './auth';
import {
  DEFAULT_NOTIFICATION_PREFS,
  normalizeHhMm,
} from './notificationUtils';
import {
  dispatchNotificationsToUsers,
  findTenantUserIdsByRoles,
  getUserNotificationPrefs,
  isFcmConfigured,
} from './pushService';
import { resolveVerifiedCallerContext } from './securityContext';

async function getCallerRoles(uid: string): Promise<Set<string>> {
  const pool = getDbPool();
  const roles = new Set<string>();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT data FROM app_documents WHERE collection_path = 'users' AND doc_id = ? LIMIT 1`,
    [uid],
  );
  if (rows.length > 0) {
    try {
      const p = JSON.parse(rows[0].data);
      if (p.role) roles.add(String(p.role).toLowerCase());
      if (Array.isArray(p.roles)) p.roles.forEach((r: any) => r && roles.add(String(r).toLowerCase()));
      if (Array.isArray(p.additionalRoles)) {
        p.additionalRoles.forEach((r: any) => r && roles.add(String(r).toLowerCase()));
      }
    } catch {
      // ignore
    }
  }
  return roles;
}

export function createNotificationsRouter(): Router {
  const router = Router();

  // 1. Register Android/Web FCM device token for the authenticated user (strictly self-scoped)
  router.post('/register-token', async (req: Request, res: Response) => {
    try {
      const user = getSessionUser(req);
      if (!user) {
        return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      }
      const fcmToken = String(req.body?.fcmToken || '').trim();
      const tenantId = String(req.body?.tenantId || 'default').trim().slice(0, 191) || 'default';
      const platform = String(req.body?.platform || 'android').trim().slice(0, 32) || 'android';
      const appVersion = String(req.body?.appVersion || '').trim().slice(0, 40) || null;

      if (!fcmToken || fcmToken.length < 20 || fcmToken.length > 512) {
        return res.status(400).json({ success: false, error: 'Token perangkat tidak valid.' });
      }

      const pool = getDbPool();
      const now = Date.now();
      await pool.query(
        `INSERT INTO user_device_tokens
          (user_uid, tenant_id, fcm_token, platform, app_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           user_uid = VALUES(user_uid),
           tenant_id = VALUES(tenant_id),
           platform = VALUES(platform),
           app_version = VALUES(app_version),
           updated_at = VALUES(updated_at)`,
        [user.uid, tenantId, fcmToken, platform, appVersion, now, now],
      );

      res.json({ success: true, fcmConfigured: isFcmConfigured() });
    } catch (err) {
      console.error('[notifications/register-token] Error:', err);
      res.status(500).json({ success: false, error: 'Gagal mendaftarkan perangkat notifikasi.' });
    }
  });

  // 2. Unregister token on logout (prevents cross-account push leaks on shared phones)
  router.post('/unregister-token', async (req: Request, res: Response) => {
    try {
      const user = getSessionUser(req);
      if (!user) {
        return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      }
      const fcmToken = String(req.body?.fcmToken || '').trim();
      const pool = getDbPool();
      if (fcmToken) {
        await pool.query(
          'DELETE FROM user_device_tokens WHERE user_uid = ? AND fcm_token = ?',
          [user.uid, fcmToken],
        );
      } else {
        await pool.query('DELETE FROM user_device_tokens WHERE user_uid = ?', [user.uid]);
      }
      res.json({ success: true });
    } catch (err) {
      console.error('[notifications/unregister-token] Error:', err);
      res.status(500).json({ success: false, error: 'Gagal menghapus token perangkat.' });
    }
  });

  // 3. Get authenticated user's own notification inbox + unreadCount + quiet-hours prefs
  router.get('/inbox', async (req: Request, res: Response) => {
    try {
      const user = getSessionUser(req);
      if (!user) {
        return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      }
      const limitNum = Math.min(50, Math.max(5, Number(req.query?.limit || 30)));
      const pool = getDbPool();

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT id, tenant_id, category, channel_tier, title, body, deep_link, data_json, is_read, read_at, created_at
         FROM user_notifications
         WHERE user_uid = ?
         ORDER BY created_at DESC
         LIMIT ?`,
        [user.uid, limitNum],
      );

      const [countRows] = await pool.query<RowDataPacket[]>(
        'SELECT COUNT(*) AS cnt FROM user_notifications WHERE user_uid = ? AND is_read = 0',
        [user.uid],
      );

      const prefs = await getUserNotificationPrefs(user.uid);
      const items = rows.map((r) => ({
        id: String(r.id),
        tenantId: String(r.tenant_id || 'default'),
        category: String(r.category || 'system'),
        tier: r.channel_tier === 'urgent' ? 'urgent' : 'soft',
        title: String(r.title || ''),
        body: String(r.body || ''),
        deepLink: String(r.deep_link || '/app'),
        data: r.data_json ? (() => { try { return JSON.parse(r.data_json); } catch { return null; } })() : null,
        isRead: Boolean(r.is_read),
        readAt: r.read_at ? Number(r.read_at) : null,
        createdAt: Number(r.created_at || 0),
      }));

      res.json({
        success: true,
        items,
        unreadCount: Number(countRows[0]?.cnt || 0),
        prefs,
        fcmConfigured: isFcmConfigured(),
      });
    } catch (err) {
      console.error('[notifications/inbox] Error:', err);
      res.status(500).json({ success: false, error: 'Gagal memuat kotak masuk notifikasi.' });
    }
  });

  // 4. Mark single or all notifications as read (strictly self-scoped)
  router.post('/mark-read', async (req: Request, res: Response) => {
    try {
      const user = getSessionUser(req);
      if (!user) {
        return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      }
      const { id, all } = req.body || {};
      const pool = getDbPool();
      const now = Date.now();

      if (all === true) {
        await pool.query(
          'UPDATE user_notifications SET is_read = 1, read_at = ? WHERE user_uid = ? AND is_read = 0',
          [now, user.uid],
        );
      } else if (id) {
        await pool.query(
          'UPDATE user_notifications SET is_read = 1, read_at = ? WHERE user_uid = ? AND id = ?',
          [now, user.uid, String(id)],
        );
      }

      const [countRows] = await pool.query<RowDataPacket[]>(
        'SELECT COUNT(*) AS cnt FROM user_notifications WHERE user_uid = ? AND is_read = 0',
        [user.uid],
      );

      res.json({ success: true, unreadCount: Number(countRows[0]?.cnt || 0) });
    } catch (err) {
      console.error('[notifications/mark-read] Error:', err);
      res.status(500).json({ success: false, error: 'Gagal menandai notifikasi sudah dibaca.' });
    }
  });

  // 5. Update authenticated user's Quiet Hours & Sound preferences (strictly self-scoped)
  router.put('/prefs', async (req: Request, res: Response) => {
    try {
      const user = getSessionUser(req);
      if (!user) {
        return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      }
      const body = req.body || {};
      const quietEnabled = body.quietEnabled !== undefined ? Boolean(body.quietEnabled) : DEFAULT_NOTIFICATION_PREFS.quietEnabled;
      const quietStart = normalizeHhMm(body.quietStart, DEFAULT_NOTIFICATION_PREFS.quietStart);
      const quietEnd = normalizeHhMm(body.quietEnd, DEFAULT_NOTIFICATION_PREFS.quietEnd);
      const soundEnabled = body.soundEnabled !== undefined ? Boolean(body.soundEnabled) : DEFAULT_NOTIFICATION_PREFS.soundEnabled;
      const tzOffsetMinutes = Number.isFinite(Number(body.tzOffsetMinutes))
        ? Math.max(-720, Math.min(840, Math.round(Number(body.tzOffsetMinutes))))
        : DEFAULT_NOTIFICATION_PREFS.tzOffsetMinutes;
      const tenantId = String(body.tenantId || 'default').trim().slice(0, 191) || 'default';

      const pool = getDbPool();
      const now = Date.now();
      await pool.query(
        `INSERT INTO user_notification_prefs
          (user_uid, tenant_id, quiet_enabled, quiet_start, quiet_end, sound_enabled, tz_offset_minutes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           tenant_id = VALUES(tenant_id),
           quiet_enabled = VALUES(quiet_enabled),
           quiet_start = VALUES(quiet_start),
           quiet_end = VALUES(quiet_end),
           sound_enabled = VALUES(sound_enabled),
           tz_offset_minutes = VALUES(tz_offset_minutes),
           updated_at = VALUES(updated_at)`,
        [user.uid, tenantId, quietEnabled ? 1 : 0, quietStart, quietEnd, soundEnabled ? 1 : 0, tzOffsetMinutes, now],
      );

      res.json({
        success: true,
        prefs: { quietEnabled, quietStart, quietEnd, soundEnabled, tzOffsetMinutes },
      });
    } catch (err) {
      console.error('[notifications/prefs] Error:', err);
      res.status(500).json({ success: false, error: 'Gagal menyimpan pengaturan Jam Tenang.' });
    }
  });

  // 6. KS / Admin / Kurikulum sends Urgent SOP Absensi reminder to specific teacher(s) (RBAC + Tenant-Locked)
  router.post('/sop-reminder', async (req: Request, res: Response) => {
    try {
      const user = getSessionUser(req);
      if (!user) {
        return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      }
      const { tenantId, teacherIds, customMessage } = req.body || {};
      const ctx = await resolveVerifiedCallerContext(user, {
        requestedTenantId: tenantId || undefined,
        requireTenant: true,
      });
      if (!ctx.ok || !ctx.tenantId) {
        return res.status(ctx.status || 403).json({
          success: false,
          error: ctx.error || 'Akses ditolak: sekolah tidak valid.',
        });
      }
      const allowed = ctx.isPlatformStaff || ctx.isSchoolAdmin || ctx.isCurriculumManager;
      if (!allowed) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (RBAC): Hanya Kepala Sekolah, Admin, atau Waka Kurikulum yang dapat mengirim pengingat SOP Absensi.',
        });
      }

      const ids: string[] = Array.isArray(teacherIds)
        ? teacherIds.map((x: any) => String(x || '').trim()).filter(Boolean)
        : [];
      if (ids.length === 0) {
        return res.status(400).json({ success: false, error: 'Pilih minimal 1 guru tujuan.' });
      }

      const bodyText =
        String(customMessage || '').trim() ||
        'Pengingat dari Kepala Sekolah: Mohon segera melengkapi absensi & jurnal KBM yang belum tercatat sesuai SOP sekolah.';

      const result = await dispatchNotificationsToUsers({
        tenantId: ctx.tenantId,
        userIds: ids,
        excludeUserId: user.uid,
        category: 'sop_absensi',
        tier: 'urgent',
        title: 'Pengingat SOP Absensi KBM (Kepala Sekolah)',
        body: bodyText.slice(0, 300),
        deepLink: '/app',
        data: { eventType: 'ks_sop_absensi_reminder', senderUid: user.uid },
      });

      res.json({ success: true, ...result });
    } catch (err) {
      console.error('[notifications/sop-reminder] Error:', err);
      res.status(500).json({ success: false, error: 'Gagal mengirim pengingat SOP Absensi.' });
    }
  });

  // 7. Waka Kurikulum notifies all teachers when Jadwal KBM / Ujian is published or revised (RBAC + Tenant-Locked)
  router.post('/schedule-published', async (req: Request, res: Response) => {
    try {
      const user = getSessionUser(req);
      if (!user) {
        return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      }
      const { tenantId, kind, summary } = req.body || {};
      const ctx = await resolveVerifiedCallerContext(user, {
        requestedTenantId: tenantId || undefined,
        requireTenant: true,
      });
      if (!ctx.ok || !ctx.tenantId) {
        return res.status(ctx.status || 403).json({
          success: false,
          error: ctx.error || 'Akses ditolak: sekolah tidak valid.',
        });
      }
      const allowed = ctx.isPlatformStaff || ctx.isSchoolAdmin || ctx.isCurriculumManager;
      if (!allowed) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (RBAC): Hanya Waka Kurikulum atau Admin yang dapat menyiarkan publikasi jadwal.',
        });
      }

      const isExam = String(kind || '').toLowerCase() === 'exam';
      const teacherIds = await findTenantUserIdsByRoles(ctx.tenantId, ['teacher']);

      const result = await dispatchNotificationsToUsers({
        tenantId: ctx.tenantId,
        userIds: teacherIds,
        excludeUserId: user.uid,
        category: 'schedule',
        tier: 'soft',
        title: isExam ? 'Jadwal Ujian Terbaru Dipublikasikan' : 'Jadwal KBM Terbaru Dipublikasikan',
        body:
          String(summary || '').trim().slice(0, 240) ||
          (isExam
            ? 'Waka Kurikulum telah memublikasikan / memperbarui jadwal ujian. Silakan cek di Dashboard Guru.'
            : 'Waka Kurikulum telah memublikasikan / memperbarui jadwal pelajaran KBM. Silakan cek jadwal mengajar Anda.'),
        deepLink: '/app',
        data: { eventType: isExam ? 'exam_published' : 'kbm_schedule_published' },
      });

      res.json({ success: true, ...result });
    } catch (err) {
      console.error('[notifications/schedule-published] Error:', err);
      res.status(500).json({ success: false, error: 'Gagal mengirim notifikasi publikasi jadwal.' });
    }
  });

  // 8. Self-test chime notification (strictly sends ONLY to the authenticated caller)
  router.post('/test-self', async (req: Request, res: Response) => {
    try {
      const user = getSessionUser(req);
      if (!user) {
        return res.status(401).json({ success: false, error: 'Autentikasi diperlukan.' });
      }
      const tier = req.body?.tier === 'urgent' ? 'urgent' : 'soft';
      const tenantId = String(req.body?.tenantId || 'default');
      const result = await dispatchNotificationsToUsers({
        tenantId,
        userIds: [user.uid],
        category: 'system',
        tier,
        title: tier === 'urgent' ? 'Tes Notif Mendesak EduOS' : 'Tes Notif Elegan EduOS',
        body: 'Suara notifikasi, pop-up layar terkunci, dan angka badge ikon EduOS berfungsi dengan baik.',
        deepLink: '/app',
        data: { eventType: 'self_test', tier },
      });
      res.json({ success: true, ...result });
    } catch (err) {
      console.error('[notifications/test-self] Error:', err);
      res.status(500).json({ success: false, error: 'Gagal mengirim tes notifikasi.' });
    }
  });

  return router;
}
