import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { RowDataPacket } from 'mysql2';
import { getDbPool } from './db';
import { getSessionUser } from './auth';
import {
  SUPPORTED_GEMINI_MODELS,
  listAvailableGeminiModelsForKey,
  encryptSecret,
  decryptSecret,
  maskSecret,
  sanitizeTenantId,
  generateWithGeminiKey,
  formatGeminiError,
  resolveAuthenticatedTenant,
} from './aiGateway';
import {
  computeTenantMonthlyParentReports,
  dispatchTenantMonthlyParentWa,
  getPreviousMonthKey,
  buildShortParentMonthlyMessage,
  formatMonthLabelId,
} from './parentMonthlyWaJob';
import { resolveVerifiedCallerContext } from './securityContext';

/**
 * Corporate Admin Sekolah BYOK Integrations Router (/api/tenant-integrations)
 *
 * Manages encrypted per-tenant API keys for:
 * - Google Gemini AI (BYOK)
 * - Fonnte WhatsApp Gateway (BYOK)
 *
 * Security Guarantees:
 * - Strictly restricted to authenticated Admin Sekolah (super_admin) of the target tenant
 *   or Platform Admin / Platform Engineer.
 * - Never returns plaintext secrets to the browser (masked preview only).
 * - Logs every key change/removal to tenant `audit_logs`.
 */

interface IntegrationAuthResult {
  ok: boolean;
  status?: number;
  error?: string;
  actorUid?: string;
  actorEmail?: string;
  actorName?: string;
  schoolName?: string;
}

async function authorizeTenantIntegrationAdmin(
  req: Request,
  rawTenantId: unknown
): Promise<IntegrationAuthResult> {
  const session = getSessionUser(req);
  if (!session) {
    return { ok: false, status: 401, error: 'Autentikasi diperlukan. Silakan login kembali.' };
  }

  const tenantId = sanitizeTenantId(rawTenantId);
  if (!tenantId || tenantId.length < 2) {
    return { ok: false, status: 400, error: 'Identitas sekolah (tenantId) wajib disertakan.' };
  }

  const pool = getDbPool();
  const [tenantRows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, data, created_at FROM app_documents WHERE collection_path = 'tenants' ORDER BY created_at ASC`
  );
  const tenantRow = tenantRows.find((r) => r.doc_id === tenantId);
  if (!tenantRow) {
    return { ok: false, status: 404, error: 'Tenant sekolah tidak ditemukan.' };
  }

  const tenantData = JSON.parse(tenantRow.data);
  const isPrimaryTenant = tenantRows.length === 1 || tenantRows[0].doc_id === tenantId;

  const [userRows] = await pool.query<RowDataPacket[]>(
    `SELECT data FROM app_documents WHERE collection_path = 'users' AND doc_id = ? LIMIT 1`,
    [session.uid]
  );

  let primaryRole = '';
  let additionalRoles: string[] = [];
  let userTenantId = '';
  let actorName = session.displayName || session.email;

  if (userRows.length > 0) {
    try {
      const profile = JSON.parse(userRows[0].data);
      primaryRole = String(profile.role || '');
      additionalRoles = Array.isArray(profile.additionalRoles) ? profile.additionalRoles.map(String) : [];
      userTenantId = String(profile.tenantId || '');
      actorName = profile.name || profile.displayName || actorName;
    } catch {
      // ignore
    }
  }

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

  if (!ctx.isPlatformStaff && !ctx.isSuperAdmin) {
    return {
      ok: false,
      status: 403,
      error: 'Akses ditolak. Hanya Admin Sekolah yang berhak mengelola integrasi AI & WhatsApp.',
    };
  }

  return {
    ok: true,
    actorUid: session.uid,
    actorEmail: session.email,
    actorName: ctx.displayName,
    schoolName: tenantData.name || tenantId,
  };
}

async function writeIntegrationAudit(params: {
  tenantId: string;
  action: string;
  detail: string;
  actorUid: string;
  actorEmail: string;
  actorName: string;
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
      status: 'Success',
    };
    await pool.query(
      `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
       VALUES ('audit_logs', ?, ?, ?, ?, ?)`,
      [docId, params.tenantId, JSON.stringify(payload), now, now]
    );
  } catch (err) {
    console.warn('[tenant-integrations/audit] Failed to log:', err);
  }
}

export function createTenantIntegrationsRouter(): Router {
  const router = Router();

  /**
   * 1. GET Integration Status (Masked Only) + Monthly AI Usage Stats
   */
  router.get('/', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.query.tenantId);
      const auth = await authorizeTenantIntegrationAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT ai_provider, ai_model, gemini_api_key_enc, gemini_key_mask, gemini_key_updated_at, gemini_key_updated_by,
                fonnte_token_mask, fonnte_group_id, fonnte_updated_at, fonnte_updated_by,
                monthly_parent_wa_enabled, monthly_parent_wa_last_month, monthly_parent_wa_last_count, portal_base_url
         FROM tenant_integrations WHERE tenant_id = ? LIMIT 1`,
        [tenantId]
      );

      const row = rows[0] || null;
      const monthKey = new Date().toISOString().slice(0, 7);

      // Dynamically enrich model dropdown with live active models from this school's Gemini API Key
      let dynamicModels = [...SUPPORTED_GEMINI_MODELS];
      const existingApiKey = row?.gemini_api_key_enc ? decryptSecret(row.gemini_api_key_enc) : null;
      if (existingApiKey) {
        try {
          const liveIds = await listAvailableGeminiModelsForKey(existingApiKey);
          if (liveIds.length > 0) {
            const seen = new Set<string>(['auto']);
            const liveEntries: Array<{ id: string; label: string }> = [SUPPORTED_GEMINI_MODELS[0]];
            for (const id of liveIds) {
              if (seen.has(id)) continue;
              seen.add(id);
              liveEntries.push({ id, label: `${id} (Aktif di API Key)` });
            }
            for (const base of SUPPORTED_GEMINI_MODELS.slice(1)) {
              if (!seen.has(base.id)) {
                seen.add(base.id);
                liveEntries.push(base);
              }
            }
            dynamicModels = liveEntries;
          }
        } catch {
          // fallback to SUPPORTED_GEMINI_MODELS
        }
      }

      const [usageRows] = await pool.query<RowDataPacket[]>(
        `SELECT feature, key_source, status, COUNT(*) as cnt
         FROM tenant_ai_usage
         WHERE tenant_id = ? AND month_key = ?
         GROUP BY feature, key_source, status`,
        [tenantId, monthKey]
      );

      const [personalCountRows] = await pool.query<RowDataPacket[]>(
        `SELECT COUNT(*) as cnt
         FROM user_ai_integrations
         WHERE tenant_id = ? AND gemini_api_key_enc IS NOT NULL`,
        [tenantId]
      );
      const personalKeyUsersCount = Number(personalCountRows[0]?.cnt || 0);

      let totalRequests = 0;
      let successRequests = 0;
      const byFeature: Record<string, number> = {};
      const byKeySource: Record<string, number> = { school: 0, personal: 0, school_fallback: 0 };

      for (const u of usageRows) {
        const cnt = Number(u.cnt || 0);
        totalRequests += cnt;
        if (u.status === 'success') successRequests += cnt;
        byFeature[u.feature] = (byFeature[u.feature] || 0) + cnt;
        const ks = String(u.key_source || 'school');
        byKeySource[ks] = (byKeySource[ks] || 0) + cnt;
      }

      return res.json({
        success: true,
        supportedModels: dynamicModels,
        integration: {
          tenantId,
          schoolName: auth.schoolName,
          ai: {
            provider: row?.ai_provider || 'gemini',
            model: row?.ai_model || 'auto',
            configured: Boolean(row?.gemini_key_mask),
            maskedKey: row?.gemini_key_mask || null,
            updatedAt: row?.gemini_key_updated_at ? new Date(Number(row.gemini_key_updated_at)).toISOString() : null,
            updatedBy: row?.gemini_key_updated_by || null,
            personalKeyUsersCount,
          },
          whatsapp: {
            provider: 'fonnte',
            configured: Boolean(row?.fonnte_token_mask),
            maskedToken: row?.fonnte_token_mask || null,
            defaultGroupId: row?.fonnte_group_id || '',
            monthlyParentWaEnabled: Boolean(row?.monthly_parent_wa_enabled),
            monthlyParentWaLastMonth: row?.monthly_parent_wa_last_month || null,
            monthlyParentWaLastCount: Number(row?.monthly_parent_wa_last_count || 0),
            portalBaseUrl: row?.portal_base_url || '',
            updatedAt: row?.fonnte_updated_at ? new Date(Number(row.fonnte_updated_at)).toISOString() : null,
            updatedBy: row?.fonnte_updated_by || null,
          },
          usageThisMonth: {
            monthKey,
            totalRequests,
            successRequests,
            byFeature,
            byKeySource,
            personalKeyUsersCount,
          },
        },
      });
    } catch (err: any) {
      console.error('[tenant-integrations GET] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat konfigurasi integrasi sekolah.' });
    }
  });

  /**
   * 2. Save / Update Encrypted Gemini API Key & Preferred Model
   */
  router.put('/ai', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const auth = await authorizeTenantIntegrationAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const rawKey =
        typeof req.body?.geminiApiKey === 'string'
          ? req.body.geminiApiKey.replace(/['"\s]/g, '').trim()
          : '';
      const rawModel = typeof req.body?.model === 'string' ? req.body.model.trim() : 'auto';
      const isSafeModelId =
        rawModel === 'auto' || /^(?:gemini|gemma)-[a-z0-9._-]{2,80}$/i.test(rawModel);
      const model = isSafeModelId ? rawModel : 'auto';

      const pool = getDbPool();
      const [existingRows] = await pool.query<RowDataPacket[]>(
        `SELECT gemini_api_key_enc, gemini_key_mask FROM tenant_integrations WHERE tenant_id = ? LIMIT 1`,
        [tenantId]
      );
      const hasExistingKey = Boolean(existingRows[0]?.gemini_api_key_enc);

      if (!rawKey && !hasExistingKey) {
        return res.status(400).json({
          success: false,
          error: 'Masukkan Gemini API Key milik sekolah terlebih dahulu.',
        });
      }

      if (rawKey && (rawKey.length < 20 || /\s/.test(rawKey))) {
        return res.status(400).json({
          success: false,
          error: 'Format Gemini API Key tidak valid (minimal 20 karakter tanpa spasi).',
        });
      }

      const now = Date.now();
      const encryptedKey = rawKey ? encryptSecret(rawKey) : existingRows[0].gemini_api_key_enc;
      const maskedKey = rawKey ? maskSecret(rawKey) : existingRows[0].gemini_key_mask;

      await pool.query(
        `INSERT INTO tenant_integrations
          (tenant_id, ai_provider, ai_model, gemini_api_key_enc, gemini_key_mask, gemini_key_updated_at, gemini_key_updated_by, updated_at)
         VALUES (?, 'gemini', ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           ai_model = VALUES(ai_model),
           gemini_api_key_enc = VALUES(gemini_api_key_enc),
           gemini_key_mask = VALUES(gemini_key_mask),
           gemini_key_updated_at = VALUES(gemini_key_updated_at),
           gemini_key_updated_by = VALUES(gemini_key_updated_by),
           updated_at = VALUES(updated_at)`,
        [tenantId, model, encryptedKey, maskedKey, now, auth.actorEmail, now]
      );

      await writeIntegrationAudit({
        tenantId,
        action: 'TENANT_AI_INTEGRATION_UPDATED',
        detail: rawKey
          ? `Gemini API Key BYOK disimpan terenkripsi (${maskedKey}), model: ${model}.`
          : `Model AI sekolah diperbarui menjadi ${model}.`,
        actorUid: auth.actorUid!,
        actorEmail: auth.actorEmail!,
        actorName: auth.actorName!,
      });

      return res.json({
        success: true,
        maskedKey,
        model,
        message: 'Gemini API Key sekolah berhasil dienkripsi (AES-256-GCM) dan disimpan.',
      });
    } catch (err: any) {
      console.error('[tenant-integrations/ai PUT] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyimpan Gemini API Key.' });
    }
  });

  /**
   * 3. Remove Gemini API Key
   */
  router.delete('/ai', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.query.tenantId || req.body?.tenantId);
      const auth = await authorizeTenantIntegrationAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const pool = getDbPool();
      const now = Date.now();
      await pool.query(
        `UPDATE tenant_integrations
         SET gemini_api_key_enc = NULL, gemini_key_mask = NULL, gemini_key_updated_at = ?, gemini_key_updated_by = ?, updated_at = ?
         WHERE tenant_id = ?`,
        [now, auth.actorEmail, now, tenantId]
      );

      await writeIntegrationAudit({
        tenantId,
        action: 'TENANT_AI_INTEGRATION_REMOVED',
        detail: 'Gemini API Key BYOK sekolah diputuskan oleh Admin Sekolah.',
        actorUid: auth.actorUid!,
        actorEmail: auth.actorEmail!,
        actorName: auth.actorName!,
      });

      return res.json({ success: true, message: 'Integrasi Gemini AI sekolah berhasil diputuskan.' });
    } catch (err: any) {
      console.error('[tenant-integrations/ai DELETE] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memutus integrasi AI.' });
    }
  });

  /**
   * 4. Test Gemini API Key Connection (Either freshly typed key or stored encrypted key)
   */
  router.post('/ai/test', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const auth = await authorizeTenantIntegrationAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const typedKey =
        typeof req.body?.geminiApiKey === 'string'
          ? req.body.geminiApiKey.replace(/['"\s]/g, '').trim()
          : '';
      const rawModel = typeof req.body?.model === 'string' ? req.body.model.trim() : 'auto';

      let keyToTest = typedKey;
      let modelToTest = rawModel;

      if (!keyToTest) {
        const pool = getDbPool();
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT ai_model, gemini_api_key_enc FROM tenant_integrations WHERE tenant_id = ? LIMIT 1`,
          [tenantId]
        );
        keyToTest = rows[0]?.gemini_api_key_enc ? decryptSecret(rows[0].gemini_api_key_enc) || '' : '';
        if (!rawModel && rows[0]?.ai_model) modelToTest = rows[0].ai_model;
      }

      if (!keyToTest) {
        return res.status(400).json({
          success: false,
          error: 'Belum ada Gemini API Key untuk diuji. Masukkan API Key terlebih dahulu.',
        });
      }

      const started = Date.now();
      const { response, model } = await generateWithGeminiKey(
        keyToTest,
        modelToTest,
        {
          contents: [{ role: 'user', parts: [{ text: 'Balas tepat 1 kata: OK' }] }],
          config: { temperature: 0, maxOutputTokens: 64 },
        },
        20000
      );

      const latencyMs = Date.now() - started;
      const reply = String(response.text || '').trim();

      return res.json({
        success: true,
        model,
        latencyMs,
        reply,
        message: `Koneksi Gemini AI berhasil! Model aktif: ${model} (${latencyMs} ms).`,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        error: formatGeminiError(err, 'Tes koneksi Gemini AI gagal. Periksa API Key Anda.'),
      });
    }
  });

  /**
   * 5. Save / Update Encrypted Fonnte WhatsApp Token & Default Group ID
   */
  router.put('/whatsapp', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const auth = await authorizeTenantIntegrationAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const rawToken = typeof req.body?.fonnteToken === 'string' ? req.body.fonnteToken.trim() : '';
      const defaultGroupId = typeof req.body?.defaultGroupId === 'string' ? req.body.defaultGroupId.trim().slice(0, 191) : '';
      const monthlyParentWaEnabled = req.body?.monthlyParentWaEnabled ? 1 : 0;
      const portalBaseUrl = typeof req.body?.portalBaseUrl === 'string' ? req.body.portalBaseUrl.trim().slice(0, 255) : '';

      const pool = getDbPool();
      const [existingRows] = await pool.query<RowDataPacket[]>(
        `SELECT fonnte_token_enc, fonnte_token_mask FROM tenant_integrations WHERE tenant_id = ? LIMIT 1`,
        [tenantId]
      );
      const hasExistingToken = Boolean(existingRows[0]?.fonnte_token_enc);

      if (!rawToken && !hasExistingToken) {
        return res.status(400).json({
          success: false,
          error: 'Masukkan Token Fonnte WhatsApp milik sekolah terlebih dahulu.',
        });
      }

      if (rawToken && (rawToken.length < 8 || /\s/.test(rawToken))) {
        return res.status(400).json({
          success: false,
          error: 'Format Token Fonnte tidak valid (tanpa spasi).',
        });
      }

      const now = Date.now();
      const encryptedToken = rawToken ? encryptSecret(rawToken) : existingRows[0].fonnte_token_enc;
      const maskedToken = rawToken ? maskSecret(rawToken) : existingRows[0].fonnte_token_mask;

      await pool.query(
        `INSERT INTO tenant_integrations
          (tenant_id, fonnte_token_enc, fonnte_token_mask, fonnte_group_id, monthly_parent_wa_enabled, portal_base_url, fonnte_updated_at, fonnte_updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           fonnte_token_enc = VALUES(fonnte_token_enc),
           fonnte_token_mask = VALUES(fonnte_token_mask),
           fonnte_group_id = VALUES(fonnte_group_id),
           monthly_parent_wa_enabled = VALUES(monthly_parent_wa_enabled),
           portal_base_url = VALUES(portal_base_url),
           fonnte_updated_at = VALUES(fonnte_updated_at),
           fonnte_updated_by = VALUES(fonnte_updated_by),
           updated_at = VALUES(updated_at)`,
        [tenantId, encryptedToken, maskedToken, defaultGroupId || null, monthlyParentWaEnabled, portalBaseUrl || null, now, auth.actorEmail, now]
      );

      await writeIntegrationAudit({
        tenantId,
        action: 'TENANT_WA_INTEGRATION_UPDATED',
        detail: rawToken
          ? `Token Fonnte WhatsApp BYOK disimpan terenkripsi (${maskedToken}). Jadwal WA bulanan tgl 1: ${monthlyParentWaEnabled ? 'AKTIF' : 'NONAKTIF'}.`
          : `Pengaturan WhatsApp sekolah diperbarui. Jadwal WA bulanan tgl 1: ${monthlyParentWaEnabled ? 'AKTIF' : 'NONAKTIF'}.`,
        actorUid: auth.actorUid!,
        actorEmail: auth.actorEmail!,
        actorName: auth.actorName!,
      });

      return res.json({
        success: true,
        maskedToken,
        defaultGroupId,
        monthlyParentWaEnabled: Boolean(monthlyParentWaEnabled),
        portalBaseUrl,
        message: 'Konfigurasi WhatsApp Gateway (Fonnte) & jadwal laporan bulanan berhasil disimpan.',
      });
    } catch (err: any) {
      console.error('[tenant-integrations/whatsapp PUT] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyimpan konfigurasi WhatsApp.' });
    }
  });

  /**
   * 6. Remove Fonnte WhatsApp Token
   */
  router.delete('/whatsapp', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.query.tenantId || req.body?.tenantId);
      const auth = await authorizeTenantIntegrationAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const pool = getDbPool();
      const now = Date.now();
      await pool.query(
        `UPDATE tenant_integrations
         SET fonnte_token_enc = NULL, fonnte_token_mask = NULL, fonnte_group_id = NULL,
             fonnte_updated_at = ?, fonnte_updated_by = ?, updated_at = ?
         WHERE tenant_id = ?`,
        [now, auth.actorEmail, now, tenantId]
      );

      await writeIntegrationAudit({
        tenantId,
        action: 'TENANT_WA_INTEGRATION_REMOVED',
        detail: 'Integrasi WhatsApp Fonnte sekolah diputuskan oleh Admin Sekolah.',
        actorUid: auth.actorUid!,
        actorEmail: auth.actorEmail!,
        actorName: auth.actorName!,
      });

      return res.json({ success: true, message: 'Integrasi WhatsApp sekolah berhasil diputuskan.' });
    } catch (err: any) {
      console.error('[tenant-integrations/whatsapp DELETE] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memutus integrasi WhatsApp.' });
    }
  });

  /**
   * 7. Test WhatsApp Send via Fonnte
   */
  router.post('/whatsapp/test', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const auth = await authorizeTenantIntegrationAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const typedToken = typeof req.body?.fonnteToken === 'string' ? req.body.fonnteToken.trim() : '';
      const typedTarget = typeof req.body?.target === 'string' ? req.body.target.trim() : '';

      let token = typedToken;
      let target = typedTarget;

      if (!token || !target) {
        const pool = getDbPool();
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT fonnte_token_enc, fonnte_group_id FROM tenant_integrations WHERE tenant_id = ? LIMIT 1`,
          [tenantId]
        );
        if (!token && rows[0]?.fonnte_token_enc) {
          token = decryptSecret(rows[0].fonnte_token_enc) || '';
        }
        if (!target && rows[0]?.fonnte_group_id) {
          target = String(rows[0].fonnte_group_id);
        }
      }

      if (!token) {
        return res.status(400).json({ success: false, error: 'Masukkan Token Fonnte terlebih dahulu untuk menguji.' });
      }
      if (!target) {
        return res.status(400).json({ success: false, error: 'Masukkan Nomor WA / ID Grup tujuan tes terlebih dahulu.' });
      }

      const response = await fetch('https://api.fonnte.com/send', {
        method: 'POST',
        headers: {
          Authorization: token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          target,
          message: `✅ *Tes Koneksi WhatsApp Gateway Berhasil*\nSekolah: ${auth.schoolName}\nWaktu: ${new Date().toLocaleString('id-ID')}\n\nIntegrasi BYOK Fonnte siap digunakan.`,
          delay: '1',
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.status === false) {
        return res.status(400).json({
          success: false,
          error: data?.reason || 'Fonnte menolak pengiriman. Periksa Token dan status device WhatsApp di akun Fonnte Anda.',
        });
      }

      return res.json({
        success: true,
        message: `Pesan tes WhatsApp berhasil dikirim ke ${target}!`,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: 'Gagal menghubungi server Fonnte.',
      });
    }
  });

  /**
   * 8. Preview Monthly Parent Performance WA Message & Target Count (Scheduled 1st of Month)
   */
  router.post('/whatsapp/monthly-preview', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const auth = await authorizeTenantIntegrationAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const monthKey = typeof req.body?.monthKey === 'string' && /^\d{4}-\d{2}$/.test(req.body.monthKey)
        ? req.body.monthKey
        : getPreviousMonthKey();
      const portalBaseUrl = typeof req.body?.portalBaseUrl === 'string' ? req.body.portalBaseUrl.trim() : undefined;

      const summary = await computeTenantMonthlyParentReports(tenantId, monthKey, portalBaseUrl);
      const sampleMessage =
        summary.reports[0]?.message ||
        buildShortParentMonthlyMessage({
          schoolName: summary.schoolName,
          monthLabel: formatMonthLabelId(monthKey),
          studentName: 'Contoh Nama Siswa',
          className: 'X-1',
          performancePercent: 95,
          presentSessions: 19,
          totalSessions: 20,
          avgGrade: 88,
          notesCount: 1,
          portalUrl: summary.portalUrl,
        });

      return res.json({
        success: true,
        preview: {
          monthKey: summary.monthKey,
          monthLabel: summary.monthLabel,
          portalUrl: summary.portalUrl,
          totalStudents: summary.totalStudents,
          matchedParentCount: summary.matchedParentCount,
          sampleMessage,
        },
      });
    } catch (err: any) {
      console.error('[tenant-integrations/whatsapp/monthly-preview] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyusun pratinjau laporan bulanan.' });
    }
  });

  /**
   * 9. Manual Dispatch of Monthly Parent Performance WA
   */
  router.post('/whatsapp/monthly-dispatch', async (req: Request, res: Response) => {
    try {
      const tenantId = sanitizeTenantId(req.body?.tenantId);
      const auth = await authorizeTenantIntegrationAdmin(req, tenantId);
      if (!auth.ok) {
        return res.status(auth.status || 403).json({ success: false, error: auth.error });
      }

      const monthKey = typeof req.body?.monthKey === 'string' && /^\d{4}-\d{2}$/.test(req.body.monthKey)
        ? req.body.monthKey
        : getPreviousMonthKey();

      const result = await dispatchTenantMonthlyParentWa(tenantId, {
        monthKey,
        actorEmail: auth.actorEmail,
        trigger: 'manual',
      });

      if (!result.success) {
        return res.status(400).json({ success: false, error: result.error });
      }

      return res.json({
        success: true,
        ...result,
        message:
          result.totalTargets === 0
            ? 'Tidak ada siswa dengan nomor WA orang tua yang terhubung. Lengkapi data wali murid terlebih dahulu.'
            : `Ringkasan bulanan (${result.monthKey}) selesai dikirim: ${result.sentCount} berhasil, ${result.failedCount} gagal.`,
      });
    } catch (err: any) {
      console.error('[tenant-integrations/whatsapp/monthly-dispatch] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal mengirim ringkasan performa bulanan.' });
    }
  });

  // =========================================================================
  // BYOK TIER-2: Personal Teacher / Educator Encrypted Gemini API Key Vault
  // Strictly scoped to authenticated user's own (tenant_id, user_uid).
  // School Admins cannot view or decrypt a teacher's personal API key.
  // =========================================================================

  const PERSONAL_AI_ALLOWED_ROLES = new Set([
    'teacher',
    'guru',
    'curriculum',
    'kurikulum',
    'super_admin',
    'principal',
    'kepala_sekolah',
    'staff',
    'tu',
    'bendahara',
    'finance',
    'piket',
    'platform_admin',
    'platform_engineer',
  ]);

  async function authorizePersonalAiUser(req: Request, rawTenantId: unknown) {
    const ctx = await resolveAuthenticatedTenant(req, rawTenantId);
    if (!ctx.ok || !ctx.user || !ctx.tenantId || !ctx.callerCtx) {
      return {
        ok: false as const,
        status: ctx.status || 401,
        error: ctx.error || 'Autentikasi diperlukan.',
      };
    }

    const hasAllowedRole = Array.from(ctx.callerCtx.roles).some((r) => PERSONAL_AI_ALLOWED_ROLES.has(r));
    if (!hasAllowedRole) {
      return {
        ok: false as const,
        status: 403,
        error: 'Pengaturan API Key AI pribadi hanya tersedia untuk akun Guru & Tendik.',
      };
    }

    return {
      ok: true as const,
      tenantId: ctx.tenantId,
      user: ctx.user,
    };
  }

  /**
   * 10. GET Personal AI Key Status (Masked Only) + School Fallback Availability
   */
  router.get('/personal-ai', async (req: Request, res: Response) => {
    try {
      const auth = await authorizePersonalAiUser(req, req.query.tenantId);
      if (!auth.ok) {
        return res.status(auth.status).json({ success: false, error: auth.error });
      }

      const pool = getDbPool();
      const monthKey = new Date().toISOString().slice(0, 7);

      const [[userRows], [schoolRows], [usageRows]] = await Promise.all([
        pool.query<RowDataPacket[]>(
          `SELECT ai_model, gemini_api_key_enc, gemini_key_mask, updated_at
           FROM user_ai_integrations
           WHERE tenant_id = ? AND user_uid = ? LIMIT 1`,
          [auth.tenantId, auth.user.uid]
        ),
        pool.query<RowDataPacket[]>(
          `SELECT ai_model, gemini_key_mask
           FROM tenant_integrations
           WHERE tenant_id = ? LIMIT 1`,
          [auth.tenantId]
        ),
        pool.query<RowDataPacket[]>(
          `SELECT key_source, COUNT(*) as cnt
           FROM tenant_ai_usage
           WHERE tenant_id = ? AND user_uid = ? AND month_key = ? AND status = 'success'
           GROUP BY key_source`,
          [auth.tenantId, auth.user.uid, monthKey]
        ),
      ]);

      const userRow = userRows[0] || null;
      const schoolRow = schoolRows[0] || null;

      let dynamicModels = [...SUPPORTED_GEMINI_MODELS];
      const existingPersonalKey = userRow?.gemini_api_key_enc ? decryptSecret(userRow.gemini_api_key_enc) : null;
      if (existingPersonalKey) {
        try {
          const liveIds = await listAvailableGeminiModelsForKey(existingPersonalKey);
          if (liveIds.length > 0) {
            const seen = new Set<string>(['auto']);
            const liveEntries: Array<{ id: string; label: string }> = [SUPPORTED_GEMINI_MODELS[0]];
            for (const id of liveIds) {
              if (seen.has(id)) continue;
              seen.add(id);
              liveEntries.push({ id, label: `${id} (Aktif di API Key)` });
            }
            for (const base of SUPPORTED_GEMINI_MODELS.slice(1)) {
              if (!seen.has(base.id)) {
                seen.add(base.id);
                liveEntries.push(base);
              }
            }
            dynamicModels = liveEntries;
          }
        } catch {
          // fallback to SUPPORTED_GEMINI_MODELS
        }
      }

      let personalRequests = 0;
      let schoolRequests = 0;
      for (const u of usageRows) {
        const cnt = Number(u.cnt || 0);
        if (String(u.key_source) === 'personal') personalRequests += cnt;
        else schoolRequests += cnt;
      }

      const personalConfigured = Boolean(userRow?.gemini_key_mask && userRow?.gemini_api_key_enc);
      const schoolConfigured = Boolean(schoolRow?.gemini_key_mask);
      const activeSource = personalConfigured ? 'personal' : schoolConfigured ? 'school' : 'none';

      return res.json({
        success: true,
        supportedModels: dynamicModels,
        personalAi: {
          configured: personalConfigured,
          maskedKey: personalConfigured ? userRow.gemini_key_mask : null,
          model: userRow?.ai_model || 'auto',
          updatedAt: userRow?.updated_at ? new Date(Number(userRow.updated_at)).toISOString() : null,
        },
        schoolAi: {
          configured: schoolConfigured,
          model: schoolRow?.ai_model || 'auto',
        },
        activeSource,
        usageThisMonth: {
          monthKey,
          personalRequests,
          schoolRequests,
        },
      });
    } catch (err: any) {
      console.error('[tenant-integrations/personal-ai GET] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat status API Key AI pribadi.' });
    }
  });

  /**
   * 11. Save / Update Personal Encrypted Gemini API Key
   */
  router.put('/personal-ai', async (req: Request, res: Response) => {
    try {
      const auth = await authorizePersonalAiUser(req, req.body?.tenantId);
      if (!auth.ok) {
        return res.status(auth.status).json({ success: false, error: auth.error });
      }

      const rawKey =
        typeof req.body?.geminiApiKey === 'string'
          ? req.body.geminiApiKey.replace(/['"\s]/g, '').trim()
          : '';
      const rawModel = typeof req.body?.model === 'string' ? req.body.model.trim() : 'auto';
      const isSafeModelId = rawModel === 'auto' || /^(?:gemini|gemma)-[a-z0-9._-]{2,80}$/i.test(rawModel);
      const model = isSafeModelId ? rawModel : 'auto';

      const pool = getDbPool();
      const [existingRows] = await pool.query<RowDataPacket[]>(
        `SELECT gemini_api_key_enc, gemini_key_mask
         FROM user_ai_integrations
         WHERE tenant_id = ? AND user_uid = ? LIMIT 1`,
        [auth.tenantId, auth.user.uid]
      );
      const hasExistingKey = Boolean(existingRows[0]?.gemini_api_key_enc);

      if (!rawKey && !hasExistingKey) {
        return res.status(400).json({
          success: false,
          error: 'Masukkan Gemini API Key pribadi Anda terlebih dahulu.',
        });
      }

      if (rawKey && (rawKey.length < 20 || /\s/.test(rawKey))) {
        return res.status(400).json({
          success: false,
          error: 'Format Gemini API Key tidak valid (minimal 20 karakter tanpa spasi).',
        });
      }

      const now = Date.now();
      const encryptedKey = rawKey ? encryptSecret(rawKey) : existingRows[0].gemini_api_key_enc;
      const maskedKey = rawKey ? maskSecret(rawKey) : existingRows[0].gemini_key_mask;

      await pool.query(
        `INSERT INTO user_ai_integrations
          (tenant_id, user_uid, user_email, ai_provider, ai_model, gemini_api_key_enc, gemini_key_mask, updated_at)
         VALUES (?, ?, ?, 'gemini', ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           user_email = VALUES(user_email),
           ai_model = VALUES(ai_model),
           gemini_api_key_enc = VALUES(gemini_api_key_enc),
           gemini_key_mask = VALUES(gemini_key_mask),
           updated_at = VALUES(updated_at)`,
        [auth.tenantId, auth.user.uid, auth.user.email, model, encryptedKey, maskedKey, now]
      );

      return res.json({
        success: true,
        maskedKey,
        model,
        message: 'API Key AI pribadi Anda berhasil dienkripsi dan aktif sebagai prioritas utama.',
      });
    } catch (err: any) {
      console.error('[tenant-integrations/personal-ai PUT] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyimpan API Key AI pribadi.' });
    }
  });

  /**
   * 12. Delete Personal Gemini API Key (Revert to School API Key Fallback)
   */
  router.delete('/personal-ai', async (req: Request, res: Response) => {
    try {
      const auth = await authorizePersonalAiUser(req, req.query.tenantId || req.body?.tenantId);
      if (!auth.ok) {
        return res.status(auth.status).json({ success: false, error: auth.error });
      }

      const pool = getDbPool();
      await pool.query(
        `DELETE FROM user_ai_integrations WHERE tenant_id = ? AND user_uid = ?`,
        [auth.tenantId, auth.user.uid]
      );

      return res.json({
        success: true,
        message: 'API Key pribadi dihapus. Fitur AI otomatis kembali menggunakan API Key sekolah.',
      });
    } catch (err: any) {
      console.error('[tenant-integrations/personal-ai DELETE] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menghapus API Key AI pribadi.' });
    }
  });

  /**
   * 13. Test Personal Gemini API Key Connection
   */
  router.post('/personal-ai/test', async (req: Request, res: Response) => {
    try {
      const auth = await authorizePersonalAiUser(req, req.body?.tenantId);
      if (!auth.ok) {
        return res.status(auth.status).json({ success: false, error: auth.error });
      }

      const typedKey =
        typeof req.body?.geminiApiKey === 'string'
          ? req.body.geminiApiKey.replace(/['"\s]/g, '').trim()
          : '';
      const rawModel = typeof req.body?.model === 'string' ? req.body.model.trim() : 'auto';

      let keyToTest = typedKey;
      let modelToTest = rawModel;

      if (!keyToTest) {
        const pool = getDbPool();
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT ai_model, gemini_api_key_enc
           FROM user_ai_integrations
           WHERE tenant_id = ? AND user_uid = ? LIMIT 1`,
          [auth.tenantId, auth.user.uid]
        );
        keyToTest = rows[0]?.gemini_api_key_enc ? decryptSecret(rows[0].gemini_api_key_enc) || '' : '';
        if (!rawModel && rows[0]?.ai_model) modelToTest = rows[0].ai_model;
      }

      if (!keyToTest) {
        return res.status(400).json({
          success: false,
          error: 'Masukkan Gemini API Key pribadi terlebih dahulu sebelum menguji koneksi.',
        });
      }

      const started = Date.now();
      const { response, model } = await generateWithGeminiKey(
        keyToTest,
        modelToTest,
        {
          contents: [{ role: 'user', parts: [{ text: 'Balas tepat 1 kata: OK' }] }],
          config: { temperature: 0, maxOutputTokens: 64 },
        },
        20000
      );

      const latencyMs = Date.now() - started;
      const reply = String(response.text || '').trim();

      return res.json({
        success: true,
        model,
        latencyMs,
        reply,
        message: `Koneksi API Key pribadi berhasil! Model aktif: ${model} (${latencyMs} ms).`,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        error: formatGeminiError(err, 'Tes koneksi API Key pribadi gagal. Periksa kembali API Key Anda.'),
      });
    }
  });

  return router;
}
