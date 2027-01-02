import crypto from 'crypto';
import fs from 'fs';
import { GoogleAuth } from 'google-auth-library';
import { RowDataPacket } from 'mysql2/promise';
import { getDbPool } from './db';
import {
  DEFAULT_NOTIFICATION_PREFS,
  NotificationChannelTier,
  UserNotificationPrefs,
  resolveDeliveryAudioMode,
  resolveUniqueRecipientIds,
} from './notificationUtils';
import {
  isAccountDisabledStatus,
  isMembershipActiveStatus,
  sanitizeStrictTenantId,
} from './securityContext';

const SAFE_PUSH_DEEPLINK_PREFIXES = ['/app', '/ujian', '/ppdb', '/login'];

export function sanitizePushDeepLink(raw: unknown): string {
  const s = String(raw || '').trim();
  if (
    !s ||
    !s.startsWith('/') ||
    s.startsWith('//') ||
    s.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(s) ||
    s.startsWith('/api/') ||
    s.startsWith('/uploads/')
  ) {
    return '/app';
  }
  const allowed = SAFE_PUSH_DEEPLINK_PREFIXES.some(
    (p) => s === p || s.startsWith(`${p}/`) || s.startsWith(`${p}?`) || s.startsWith(`${p}#`)
  );
  return allowed ? s.slice(0, 240) : '/app';
}

interface ServiceAccountCreds {
  project_id: string;
  client_email: string;
  private_key: string;
}

let cachedCreds: ServiceAccountCreds | null | undefined = undefined;
let cachedAuthClient: GoogleAuth | null = null;
let warnedMissingFcm = false;

function loadServiceAccountCreds(): ServiceAccountCreds | null {
  if (cachedCreds !== undefined) return cachedCreds;
  try {
    let rawJson = process.env.FCM_SERVICE_ACCOUNT_JSON?.trim() || '';
    if (!rawJson && process.env.FCM_SERVICE_ACCOUNT_PATH?.trim()) {
      const filePath = process.env.FCM_SERVICE_ACCOUNT_PATH.trim();
      if (fs.existsSync(filePath)) {
        rawJson = fs.readFileSync(filePath, 'utf8').trim();
      }
    }
    if (!rawJson) {
      cachedCreds = null;
      return null;
    }
    // Support base64-encoded JSON in .env for cPanel convenience
    if (!rawJson.startsWith('{')) {
      rawJson = Buffer.from(rawJson, 'base64').toString('utf8').trim();
    }
    const parsed = JSON.parse(rawJson);
    if (parsed?.project_id && parsed?.client_email && parsed?.private_key) {
      cachedCreds = {
        project_id: String(parsed.project_id),
        client_email: String(parsed.client_email),
        private_key: String(parsed.private_key).replace(/\\n/g, '\n'),
      };
      cachedAuthClient = new GoogleAuth({
        credentials: {
          client_email: cachedCreds.client_email,
          private_key: cachedCreds.private_key,
        },
        scopes: ['https://www.googleapis.com/auth/firebase.messaging'],
      });
      return cachedCreds;
    }
  } catch (err) {
    console.error('[push] Failed to parse FCM service account credentials:', err);
  }
  cachedCreds = null;
  return null;
}

export function isFcmConfigured(): boolean {
  return Boolean(loadServiceAccountCreds());
}

async function getFcmAccessToken(): Promise<{ token: string; projectId: string } | null> {
  const creds = loadServiceAccountCreds();
  if (!creds || !cachedAuthClient) {
    if (!warnedMissingFcm) {
      warnedMissingFcm = true;
      console.info(
        '[push] FCM_SERVICE_ACCOUNT_JSON not configured; saving notifications to MySQL inbox (in-app fallback mode).',
      );
    }
    return null;
  }
  const client = await cachedAuthClient.getClient();
  const accessTokenResp = await client.getAccessToken();
  const token = typeof accessTokenResp === 'string' ? accessTokenResp : accessTokenResp?.token;
  if (!token) return null;
  return { token, projectId: creds.project_id };
}

export async function getUserNotificationPrefs(userUid: string): Promise<UserNotificationPrefs> {
  const pool = getDbPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT quiet_enabled, quiet_start, quiet_end, sound_enabled, tz_offset_minutes FROM user_notification_prefs WHERE user_uid = ? LIMIT 1',
    [userUid],
  );
  if (rows.length === 0) {
    return { ...DEFAULT_NOTIFICATION_PREFS };
  }
  const r = rows[0];
  return {
    quietEnabled: Boolean(r.quiet_enabled),
    quietStart: String(r.quiet_start || DEFAULT_NOTIFICATION_PREFS.quietStart),
    quietEnd: String(r.quiet_end || DEFAULT_NOTIFICATION_PREFS.quietEnd),
    soundEnabled: Boolean(r.sound_enabled),
    tzOffsetMinutes: Number.isFinite(Number(r.tz_offset_minutes))
      ? Number(r.tz_offset_minutes)
      : DEFAULT_NOTIFICATION_PREFS.tzOffsetMinutes,
  };
}

async function sendSingleFcmDataMessage(params: {
  accessToken: string;
  projectId: string;
  fcmToken: string;
  data: Record<string, string>;
}): Promise<{ ok: boolean; unregistered?: boolean }> {
  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(params.projectId)}/messages:send`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message: {
        token: params.fcmToken,
        android: {
          priority: 'HIGH',
          ttl: '86400s',
        },
        // Data-only payload ensures EduOSMessagingService.onMessageReceived() ALWAYS runs
        // (even when screen is off / app is killed) so custom chime, Quiet Hours, and Badge work reliably.
        data: params.data,
      },
    }),
  });

  if (resp.ok) {
    return { ok: true };
  }

  const errText = await resp.text().catch(() => '');
  const isUnregistered =
    resp.status === 404 ||
    errText.includes('UNREGISTERED') ||
    errText.includes('registration-token-not-registered') ||
    errText.includes('INVALID_ARGUMENT');

  if (!isUnregistered) {
    console.warn(`[push] FCM send failed (${resp.status}):`, errText.slice(0, 240));
  }
  return { ok: false, unregistered: isUnregistered };
}

export interface DispatchNotificationParams {
  tenantId?: string | null;
  userIds: Array<string | null | undefined>;
  category: string;
  tier?: NotificationChannelTier;
  title: string;
  body: string;
  deepLink?: string;
  data?: Record<string, any>;
  excludeUserId?: string | null;
}

export async function dispatchNotificationsToUsers(
  params: DispatchNotificationParams,
): Promise<{ savedCount: number; fcmSentCount: number; fcmConfigured: boolean }> {
  const rawRecipients = resolveUniqueRecipientIds(params.userIds, params.excludeUserId).slice(0, 500);
  if (rawRecipients.length === 0) {
    return { savedCount: 0, fcmSentCount: 0, fcmConfigured: isFcmConfigured() };
  }

  const pool = getDbPool();
  const tenantId = sanitizeStrictTenantId(params.tenantId || '') || 'default';
  const tier: NotificationChannelTier = params.tier === 'urgent' ? 'urgent' : 'soft';
  const cleanTitle = String(params.title || 'Notifikasi Sekolah').trim().slice(0, 240);
  const cleanBody = String(params.body || '').trim().slice(0, 1000);
  const cleanCategory = String(params.category || 'system').trim().slice(0, 48);
  const cleanDeepLink = sanitizePushDeepLink(params.deepLink);
  const dataJson = params.data ? JSON.stringify(params.data) : null;
  const now = Date.now();

  // Enforce recipient tenant membership isolation when dispatching within a specific tenant
  let recipients = rawRecipients;
  if (tenantId && tenantId !== 'default' && tenantId !== 'platform') {
    const allowedInTenant = new Set<string>();
    const [uRows] = await pool.query<RowDataPacket[]>(
      `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'users' AND (tenant_id = ? OR tenant_id IS NULL)`,
      [tenantId],
    );
    for (const r of uRows) {
      try {
        const u = JSON.parse(r.data);
        if (isAccountDisabledStatus(u?.status)) continue;
        const uTenant = sanitizeStrictTenantId(u?.tenantId || r.tenant_id || '');
        if (!uTenant || uTenant === tenantId) {
          allowedInTenant.add(String(u?.uid || r.doc_id));
        }
      } catch {
        // ignore
      }
    }
    const [mRows] = await pool.query<RowDataPacket[]>(
      `SELECT data FROM app_documents WHERE collection_path = 'tenant_memberships' AND tenant_id = ?`,
      [tenantId],
    );
    for (const r of mRows) {
      try {
        const m = JSON.parse(r.data);
        if (!isMembershipActiveStatus(m?.status)) continue;
        if (m?.userId) allowedInTenant.add(String(m.userId));
      } catch {
        // ignore
      }
    }
    recipients = rawRecipients.filter((uid) => allowedInTenant.has(uid));
    if (recipients.length === 0) {
      return { savedCount: 0, fcmSentCount: 0, fcmConfigured: isFcmConfigured() };
    }
  }

  let savedCount = 0;
  let fcmSentCount = 0;

  const fcmAuth = await getFcmAccessToken().catch(() => null);

  for (const uid of recipients) {
    const notifId = `ntf_${now}_${crypto.randomBytes(5).toString('hex')}`;
    try {
      await pool.query(
        `INSERT INTO user_notifications
          (id, tenant_id, user_uid, category, channel_tier, title, body, deep_link, data_json, is_read, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        [notifId, tenantId, uid, cleanCategory, tier, cleanTitle, cleanBody, cleanDeepLink, dataJson, now],
      );
      savedCount++;

      if (!fcmAuth) continue;

      const [tokenRows] = await pool.query<RowDataPacket[]>(
        'SELECT fcm_token FROM user_device_tokens WHERE user_uid = ?',
        [uid],
      );
      if (tokenRows.length === 0) continue;

      const [unreadRows] = await pool.query<RowDataPacket[]>(
        'SELECT COUNT(*) AS cnt FROM user_notifications WHERE user_uid = ? AND is_read = 0',
        [uid],
      );
      const unreadCount = Number(unreadRows[0]?.cnt || 1);

      const prefs = await getUserNotificationPrefs(uid);
      const audio = resolveDeliveryAudioMode(tier, prefs, now);

      for (const row of tokenRows) {
        const fcmToken = String(row.fcm_token || '').trim();
        if (!fcmToken) continue;

        const sendRes = await sendSingleFcmDataMessage({
          accessToken: fcmAuth.token,
          projectId: fcmAuth.projectId,
          fcmToken,
          data: {
            id: notifId,
            title: cleanTitle,
            body: cleanBody,
            category: cleanCategory,
            tier,
            channelId: audio.channelId,
            soundName: audio.soundName,
            silent: audio.silent ? '1' : '0',
            unreadCount: String(unreadCount),
            deepLink: cleanDeepLink,
            createdAt: String(now),
          },
        });

        if (sendRes.ok) {
          fcmSentCount++;
        } else if (sendRes.unregistered) {
          await pool
            .query('DELETE FROM user_device_tokens WHERE fcm_token = ?', [fcmToken])
            .catch(() => null);
        }
      }
    } catch (err) {
      console.error(`[push] Failed dispatching notification for user ${uid}:`, err);
    }
  }

  return { savedCount, fcmSentCount, fcmConfigured: Boolean(fcmAuth) };
}

export async function findTenantUserIdsByRoles(
  tenantId: string | null | undefined,
  roles: string[],
): Promise<string[]> {
  const cleanTenant = sanitizeStrictTenantId(tenantId || '');
  if (!cleanTenant || cleanTenant === 'default') return [];
  const pool = getDbPool();
  const wanted = new Set(roles.map((r) => r.toLowerCase()));
  const matched = new Set<string>();

  const [userRows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'users' AND (tenant_id = ? OR tenant_id IS NULL)`,
    [cleanTenant],
  );

  for (const r of userRows) {
    try {
      const u = JSON.parse(r.data);
      if (isAccountDisabledStatus(u?.status)) continue;
      const docTenant = sanitizeStrictTenantId(u.tenantId || r.tenant_id || '');
      if (docTenant && docTenant !== cleanTenant) continue;
      const userRoles = [
        u.role,
        ...(Array.isArray(u.roles) ? u.roles : []),
        ...(Array.isArray(u.additionalRoles) ? u.additionalRoles : []),
      ]
        .filter(Boolean)
        .map((x: any) => String(x).toLowerCase());

      if (userRoles.some((ur) => wanted.has(ur))) {
        const uid = String(u.uid || r.doc_id || '').trim();
        if (uid) matched.add(uid);
      }
    } catch {
      // ignore malformed doc
    }
  }

  return Array.from(matched);
}

export async function findPiketTeacherIdsForDay(
  tenantId: string | null | undefined,
  dayIndex?: number,
): Promise<string[]> {
  const cleanTenant = sanitizeStrictTenantId(tenantId || '');
  if (!cleanTenant || cleanTenant === 'default') return [];
  const pool = getDbPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'curriculum_data' AND (tenant_id = ? OR tenant_id IS NULL)`,
    [cleanTenant],
  );

  const exactDayIds = new Set<string>();
  const allPiketIds = new Set<string>();

  for (const r of rows) {
    if (String(r.doc_id || '').startsWith('academic_calendar')) continue;
    try {
      const d = JSON.parse(r.data);
      const docTenant = sanitizeStrictTenantId(d.tenantId || r.tenant_id || '');
      if (docTenant && docTenant !== cleanTenant) continue;
      if (!Array.isArray(d.piketTeachers)) continue;
      for (const p of d.piketTeachers) {
        const tid = String(p?.teacherId || '').trim();
        if (!tid) continue;
        allPiketIds.add(tid);
        if (typeof dayIndex === 'number' && Number(p?.dayIndex) === dayIndex) {
          exactDayIds.add(tid);
        }
      }
    } catch {
      // ignore
    }
  }

  return exactDayIds.size > 0 ? Array.from(exactDayIds) : Array.from(allPiketIds);
}

/**
 * Automatic server-side notification triggers fired AFTER RBAC passes & MySQL commits
 * in `server/firestoreApi.ts`. Non-blocking and tenant-isolated.
 */
export async function handleDocumentWriteNotificationTrigger(params: {
  collectionPath: string;
  docId: string;
  action: 'create' | 'write';
  finalData: Record<string, any>;
  previousData: Record<string, any> | null;
  actorUid: string;
}): Promise<void> {
  const { collectionPath, action, finalData, previousData, actorUid } = params;
  const tenantId = String(finalData?.tenantId || previousData?.tenantId || 'default');

  // 0. Surat Masuk & Disposisi Digital (TU -> KS -> Penerima Disposisi -> Selesai)
  if (collectionPath === 'incoming_letters') {
    const prevStatus = String(previousData?.status || '').toUpperCase();
    const nextStatus = String(finalData?.status || '').toUpperCase();
    const agendaNo = String(finalData?.agendaNumber || 'Surat Masuk');
    const sender = String(finalData?.sender || 'Instansi Luar');
    const subject = String(finalData?.subject || 'Surat Masuk');
    const summary = String(finalData?.summary || '').trim();
    const urgency = String(finalData?.urgency || 'BIASA').toUpperCase();
    const isUrgent = urgency === 'SEGERA' || urgency === 'PENTING';

    // 0a. New incoming letter registered by TU -> Notify Kepala Sekolah
    if ((action === 'create' || !previousData) && nextStatus === 'MENUNGGU_DISPOSISI') {
      const ksIds = await findTenantUserIdsByRoles(tenantId, ['admin']);
      await dispatchNotificationsToUsers({
        tenantId,
        userIds: ksIds,
        excludeUserId: actorUid,
        category: 'incoming_letter',
        tier: isUrgent ? 'urgent' : 'soft',
        title: `Surat Masuk Baru (${agendaNo})${urgency !== 'BIASA' ? ` [${urgency}]` : ''}`,
        body: summary
          ? `Dari ${sender}: ${subject} — ${summary.slice(0, 120)}`
          : `Dari ${sender}: ${subject}. Menunggu disposisi Kepala Sekolah.`,
        deepLink: '/app',
        data: { eventType: 'incoming_letter_registered', docId: params.docId },
      });
      return;
    }

    // 0b. Principal issued/updated disposition -> Notify all assigned recipients
    const prevTargets = new Set(
      Array.isArray(previousData?.disposedToUids) ? previousData.disposedToUids.map(String) : []
    );
    const nextTargets = Array.isArray(finalData?.disposedToUids)
      ? finalData.disposedToUids.map(String).filter(Boolean)
      : [];
    const newlyDisposedTargets =
      prevStatus !== 'TERDISPOSISI' && nextStatus === 'TERDISPOSISI'
        ? nextTargets
        : nextTargets.filter((uid) => !prevTargets.has(uid));

    if (newlyDisposedTargets.length > 0) {
      const ksNote = String(finalData?.disposition?.note || '').trim();
      const deadline = String(finalData?.disposition?.deadlineDate || finalData?.deadlineDate || '').trim();
      await dispatchNotificationsToUsers({
        tenantId,
        userIds: newlyDisposedTargets,
        excludeUserId: actorUid,
        category: 'disposition',
        tier: isUrgent ? 'urgent' : 'soft',
        title: `Disposisi Kepala Sekolah: ${subject.slice(0, 60)}`,
        body:
          `Surat dari ${sender} (${agendaNo}).` +
          (ksNote ? ` Catatan KS: ${ksNote.slice(0, 120)}.` : '') +
          (deadline ? ` Tenggat: ${deadline}.` : ''),
        deepLink: '/app',
        data: { eventType: 'incoming_letter_disposed', docId: params.docId },
      });
      return;
    }

    // 0c. All recipients completed follow-up -> Notify KS only for RAHASIA letters; KS & TU for non-RAHASIA
    if (prevStatus !== 'SELESAI' && nextStatus === 'SELESAI') {
      const isSecret = String(finalData?.confidentiality || '').toUpperCase() === 'RAHASIA';
      const notifyRoles = isSecret ? ['admin', 'principal'] : ['admin', 'principal', 'tu'];
      const targetIds = await findTenantUserIdsByRoles(tenantId, notifyRoles);
      await dispatchNotificationsToUsers({
        tenantId,
        userIds: targetIds,
        excludeUserId: actorUid,
        category: 'disposition',
        tier: 'soft',
        title: `Disposisi Selesai (${agendaNo})`,
        body: isSecret
          ? `Tindak lanjut disposisi surat rahasia (${agendaNo}) telah diselesaikan oleh penerima disposisi.`
          : `Tindak lanjut surat dari ${sender} perihal "${subject}" telah diselesaikan oleh penerima disposisi.`,
        deepLink: '/app',
        data: { eventType: 'incoming_letter_completed', docId: params.docId },
      });
      return;
    }
    return;
  }

  // 1. Prota & Promes workflow (Guru -> Kurikulum, Kurikulum/KS -> Guru)
  if (collectionPath === 'prota_promes') {
    const prevStatus = String(previousData?.status || '').toUpperCase();
    const nextStatus = String(finalData?.status || '').toUpperCase();
    if (!nextStatus || nextStatus === prevStatus) return;

    const subject = String(finalData?.subject || 'Mapel');
    const className = String(finalData?.className || '');
    const teacherId = String(finalData?.teacherId || '');
    const teacherName = String(finalData?.teacherName || 'Guru');
    const label = `${subject}${className ? ` (${className})` : ''}`;

    if (nextStatus === 'SUBMITTED') {
      const currIds = await findTenantUserIdsByRoles(tenantId, ['curriculum']);
      await dispatchNotificationsToUsers({
        tenantId,
        userIds: currIds,
        excludeUserId: actorUid,
        category: 'academic',
        tier: 'soft',
        title: 'Pengajuan Prota/Promes Baru',
        body: `${teacherName} mengajukan Prota/Promes ${label} untuk diverifikasi.`,
        deepLink: '/app',
        data: { eventType: 'prota_submitted', docId: params.docId },
      });
      return;
    }

    if (nextStatus === 'NEEDS_REVISION' || nextStatus === 'REVISION' || nextStatus === 'REJECTED') {
      const note = String(finalData?.curriculumNotes || finalData?.principalNotes || finalData?.rejectionReason || '').trim();
      await dispatchNotificationsToUsers({
        tenantId,
        userIds: [teacherId],
        excludeUserId: actorUid,
        category: 'academic',
        tier: 'urgent',
        title: 'Revisi Prota/Promes Diperlukan',
        body: note
          ? `Prota/Promes ${label} perlu revisi: ${note.slice(0, 140)}`
          : `Prota/Promes ${label} dikembalikan untuk revisi. Silakan cek catatan Kurikulum/KS.`,
        deepLink: '/app',
        data: { eventType: 'prota_revision', docId: params.docId },
      });
      return;
    }

    if (nextStatus === 'CURRICULUM_VERIFIED' || nextStatus === 'VERIFIED') {
      const adminIds = await findTenantUserIdsByRoles(tenantId, ['admin']);
      await dispatchNotificationsToUsers({
        tenantId,
        userIds: [teacherId],
        excludeUserId: actorUid,
        category: 'academic',
        tier: 'soft',
        title: 'Prota/Promes Lolos Verifikasi Kurikulum',
        body: `Prota/Promes ${label} telah diverifikasi Waka Kurikulum dan diteruskan ke Kepala Sekolah.`,
        deepLink: '/app',
        data: { eventType: 'prota_verified', docId: params.docId },
      });
      await dispatchNotificationsToUsers({
        tenantId,
        userIds: adminIds,
        excludeUserId: actorUid,
        category: 'academic',
        tier: 'soft',
        title: 'Prota/Promes Menunggu Pengesahan KS',
        body: `Prota/Promes ${label} (${teacherName}) sudah diverifikasi Kurikulum dan siap disahkan.`,
        deepLink: '/app',
        data: { eventType: 'prota_pending_ks', docId: params.docId },
      });
      return;
    }

    if (nextStatus === 'PRINCIPAL_APPROVED' || nextStatus === 'APPROVED') {
      await dispatchNotificationsToUsers({
        tenantId,
        userIds: [teacherId],
        excludeUserId: actorUid,
        category: 'academic',
        tier: 'soft',
        title: 'Prota/Promes Disahkan Kepala Sekolah',
        body: `Selamat! Prota/Promes ${label} telah resmi disahkan oleh Kepala Sekolah.`,
        deepLink: '/app',
        data: { eventType: 'prota_approved', docId: params.docId },
      });
      return;
    }
    return;
  }

  // 2. Pengajuan Izin / Titip Tugas Kelas Kosong ke Guru Piket (URGENT)
  if (collectionPath === 'teacher_absences' && (action === 'create' || !previousData)) {
    const dayIndex =
      typeof finalData?.dayIndex === 'number'
        ? finalData.dayIndex
        : [6, 0, 1, 2, 3, 4, 5][new Date().getDay()];
    const piketIds = await findPiketTeacherIdsForDay(tenantId, dayIndex);
    const currIds = await findTenantUserIdsByRoles(tenantId, ['curriculum']);
    const teacherName = String(finalData?.teacherName || 'Guru');
    const cls = String(finalData?.className || '-');
    const subj = String(finalData?.subject || 'KBM');
    const reason = String(finalData?.reason || 'Izin');

    await dispatchNotificationsToUsers({
      tenantId,
      userIds: [...piketIds, ...currIds],
      excludeUserId: actorUid,
      category: 'piket',
      tier: 'urgent',
      title: `Izin & Titip Tugas: Kelas ${cls}`,
      body: `${teacherName} (${reason}) menitipkan tugas ${subj} untuk kelas ${cls}. Mohon segera ditangani.`,
      deepLink: '/app',
      data: { eventType: 'teacher_absence_piket', docId: params.docId, className: cls },
    });
    return;
  }

  // 3. Supervisi & Generic Enqueued Notifications (`notification_jobs`)
  if (collectionPath === 'notification_jobs' && (action === 'create' || !previousData)) {
    const targetUid = String(finalData?.userId || '').trim();
    const payload = finalData?.payload || {};
    const title = String(payload?.title || 'Notifikasi Baru');
    const body = String(payload?.body || 'Anda memiliki pembaruan baru di portal sekolah.');
    const prio = String(finalData?.priority || 'normal').toLowerCase();
    const tier: NotificationChannelTier = prio === 'high' || prio === 'urgent' ? 'urgent' : 'soft';

    if (targetUid) {
      await dispatchNotificationsToUsers({
        tenantId: String(payload?.data?.tenantId || tenantId),
        userIds: [targetUid],
        excludeUserId: actorUid,
        category: String(finalData?.category || 'task'),
        tier,
        title,
        body,
        deepLink: String(payload?.actionUrl || '/app'),
        data: payload?.data || { docId: params.docId },
      });
    }
    return;
  }

  // 4. Feedback & Refleksi Siswa (`lesson_reflections`): strictly preserve student anonymity!
  if (collectionPath === 'lesson_reflections' && (action === 'create' || !previousData)) {
    const teacherId = String(finalData?.teacherId || '').trim();
    if (!teacherId) return;
    const subj = String(finalData?.subject || 'Pelajaran');
    const cls = String(finalData?.className || '');

    await dispatchNotificationsToUsers({
      tenantId,
      userIds: [teacherId],
      excludeUserId: actorUid,
      category: 'feedback',
      tier: 'soft',
      title: `Refleksi Siswa Baru — ${subj}${cls ? ` (${cls})` : ''}`,
      body: `Siswa (Anonim) mengirimkan refleksi pemahaman pelajaran ${subj}. Buka panel Evaluasi Sesi untuk melihat ringkasan.`,
      deepLink: '/app',
      data: { eventType: 'student_reflection' },
    });
    return;
  }

  if (collectionPath === 'student_consultations' && (action === 'create' || !previousData)) {
    const targetTeacherId = String(
      finalData?.teacherId || finalData?.targetTeacherId || finalData?.counselorId || '',
    ).trim();
    if (!targetTeacherId) return;
    const studentName = String(finalData?.studentName || 'Siswa');
    const topic = String(finalData?.topic || finalData?.subject || 'Konsultasi Siswa');

    await dispatchNotificationsToUsers({
      tenantId,
      userIds: [targetTeacherId],
      excludeUserId: actorUid,
      category: 'feedback',
      tier: 'soft',
      title: `Pesan / Konsultasi Siswa`,
      body: `${studentName} mengirim pesan terkait "${topic}".`,
      deepLink: '/app',
      data: { eventType: 'student_consultation', docId: params.docId },
    });
    return;
  }

  // 5. Pengumuman Resmi Kepala Sekolah / Admin (`school_announcements`)
  if (collectionPath === 'school_announcements' && (action === 'create' || !previousData)) {
    const staffIds = await findTenantUserIdsByRoles(tenantId, [
      'teacher',
      'curriculum',
      'tu',
      'bendahara',
      'admin',
    ]);
    const authorName = String(finalData?.authorName || 'Kepala Sekolah');
    const title = String(finalData?.title || `Pengumuman dari ${authorName}`);
    const body = String(finalData?.text || finalData?.content || finalData?.message || '').trim();
    if (!body) return;

    await dispatchNotificationsToUsers({
      tenantId,
      userIds: staffIds,
      excludeUserId: actorUid,
      category: 'announcement',
      tier: 'soft',
      title,
      body: body.slice(0, 220),
      deepLink: '/app',
      data: { eventType: 'school_announcement', docId: params.docId },
    });
    return;
  }

  // 6. Publikasi Jadwal Ujian (`exam_schedules` transitioning to published)
  if (collectionPath === 'exam_schedules') {
    const prevStatus = String(previousData?.status || '').toLowerCase();
    const nextStatus = String(finalData?.status || '').toLowerCase();
    if (nextStatus === 'published' && prevStatus !== 'published') {
      const teacherId = String(finalData?.teacherId || '').trim();
      if (!teacherId) return;
      const subj = String(finalData?.subject || 'Ujian');
      const dateStr = String(finalData?.date || '');
      await dispatchNotificationsToUsers({
        tenantId,
        userIds: [teacherId],
        excludeUserId: actorUid,
        category: 'schedule',
        tier: 'soft',
        title: 'Jadwal Pengawas Ujian Dipublikasikan',
        body: `Anda dijadwalkan pada sesi ujian ${subj}${dateStr ? ` tanggal ${dateStr}` : ''}.`,
        deepLink: '/app',
        data: { eventType: 'exam_schedule_published', docId: params.docId },
      });
    }
  }
}
