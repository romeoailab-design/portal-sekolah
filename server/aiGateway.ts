import crypto from 'crypto';
import { Request } from 'express';
import { RowDataPacket } from 'mysql2';
import { GoogleGenAI } from '@google/genai';
import { getDbPool } from './db';
import { getSessionUser, SessionUser } from './auth';
import {
  resolveConfiguredSecret,
  resolveVerifiedCallerContext,
  type VerifiedCallerSecurityContext,
} from './securityContext';

/**
 * Corporate Pure-BYOK AI & WhatsApp Gateway (AES-256-GCM Vault)
 *
 * Security & Architectural Guarantees:
 * 1. Pure BYOK: Every tenant uses its own Gemini API Key & Fonnte WA Token (Rp 0 central AI/WA cost).
 * 2. AES-256-GCM encryption at rest in dedicated `tenant_integrations` SQL table (isolated from `app_documents`).
 * 3. Mandatory authenticated session + active tenant verification + `ai_features` module guard.
 * 4. Per-user rate limiting so no single user can accidentally exhaust their school's API quota.
 * 5. Centralized usage metering in `tenant_ai_usage` for Admin Sekolah visibility.
 */

export type AiTaskTier = 'standard' | 'reasoning';

export const SUPPORTED_GEMINI_MODELS = [
  {
    id: 'auto',
    label: 'Otomatis Pintar (Disarankan — Pro/Flash untuk RPP & LKPD, Flash-Lite untuk tugas ringan)',
  },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro (Penalaran Tertinggi — SVG, HOTS & MIPA Presisi)' },
  { id: 'gemini-pro-latest', label: 'Gemini Pro Terbaru (Alias Resmi Google)' },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (Cepat & Akurat — Seimbang)' },
  { id: 'gemini-flash-latest', label: 'Gemini Flash Terbaru (Alias Resmi Google)' },
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite (Paling Hemat Kuota)' },
  { id: 'gemini-flash-lite-latest', label: 'Gemini Flash-Lite Terbaru (Alias Resmi Google)' },
];

const DEFAULT_FALLBACK_MODELS_STANDARD = [
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
];

const DEFAULT_FALLBACK_MODELS_REASONING = [
  'gemini-pro-latest',
  'gemini-2.5-pro',
  'gemini-flash-latest',
  'gemini-2.5-flash',
  'gemini-flash-lite-latest',
  'gemini-2.5-flash-lite',
];

const REASONING_FEATURES = new Set([
  'teacher_rpp_skill',
  'teacher_lkpd_synced',
  'teacher_suggest_promes',
]);

export function resolveAiTaskTier(feature?: string): AiTaskTier {
  if (!feature) return 'standard';
  return REASONING_FEATURES.has(feature) ? 'reasoning' : 'standard';
}

// Cache live-discovered generateContent models per API key hash (30 min TTL, never stores plaintext key)
const discoveredModelsCache = new Map<string, { models: string[]; expiresAt: number }>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function scoreDiscoveredModel(modelId: string, tier: AiTaskTier = 'standard'): number {
  const id = modelId.toLowerCase();

  if (tier === 'reasoning') {
    if (id === 'gemini-pro-latest') return 995;
    if (id === 'gemini-flash-latest') return 960;
    if (id === 'gemini-flash-lite-latest') return 750;

    const verMatch = id.match(/gemini-(\d+(?:\.\d+)?)/);
    const ver = verMatch ? parseFloat(verMatch[1]) : 0;

    let score = Math.round(ver * 200);
    if (id.includes('pro')) score += 320;
    else if (id.includes('flash-lite')) score += 50;
    else if (id.includes('flash')) score += 260;
    else if (id.startsWith('gemma-3-27b') || id.startsWith('gemma-3-12b')) score = 260;

    if (!id.includes('preview') && !id.includes('exp')) score += 15;
    if (ver > 0 && ver < 2.5) score -= 250;
    return score;
  }

  if (id === 'gemini-flash-lite-latest') return 980;
  if (id === 'gemini-flash-latest') return 970;
  if (id === 'gemini-pro-latest') return 720;

  // Parse generation version (e.g. gemini-3.5-flash-lite -> 3.5, gemini-2.5-flash -> 2.5)
  const verMatch = id.match(/gemini-(\d+(?:\.\d+)?)/);
  const ver = verMatch ? parseFloat(verMatch[1]) : 0;

  // Heavily prioritize newer Gemini generations (3.x / 4.x > 2.5 > 2.0) and fast Flash/Flash-Lite tiers
  let score = Math.round(ver * 200);
  if (id.includes('flash-lite')) score += 120;
  else if (id.includes('flash')) score += 100;
  else if (id.includes('pro')) score += 50;
  else if (id.startsWith('gemma-3-27b') || id.startsWith('gemma-3-12b')) score = 320;

  // Slightly prefer stable GA over dated/preview snapshots within the exact same generation
  if (!id.includes('preview') && !id.includes('exp')) score += 15;
  // Deprioritize legacy 2.0/1.5 tiers so newer models are always tried first
  if (ver > 0 && ver < 2.5) score -= 250;
  return score;
}

export function rankModelsForTier(models: string[], tier: AiTaskTier = 'standard'): string[] {
  return Array.from(new Set(models))
    .sort((a, b) => scoreDiscoveredModel(b, tier) - scoreDiscoveredModel(a, tier) || b.localeCompare(a));
}

export function buildCandidateModelsForTier(
  preferredModel: string,
  discovered: string[],
  tier: AiTaskTier = 'standard'
): string[] {
  const rankedDiscovered = rankModelsForTier(discovered, tier).slice(0, 10);
  const fallbacks =
    tier === 'reasoning' ? DEFAULT_FALLBACK_MODELS_REASONING : DEFAULT_FALLBACK_MODELS_STANDARD;
  if (preferredModel && preferredModel !== 'auto') {
    return Array.from(new Set([preferredModel, ...rankedDiscovered, ...fallbacks])).slice(0, 8);
  }
  return Array.from(new Set([...rankedDiscovered, ...fallbacks])).slice(0, 8);
}

export async function listAvailableGeminiModelsForKey(apiKey: string): Promise<string[]> {
  const ai = new GoogleGenAI({ apiKey });
  return discoverLiveGeminiModels(ai, apiKey);
}

async function discoverLiveGeminiModels(ai: GoogleGenAI, apiKey: string): Promise<string[]> {
  const keyHash = crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
  const cached = discoveredModelsCache.get(keyHash);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.models;
  }

  try {
    const pager: any = await withTimeout(ai.models.list(), 8000);
    const found: string[] = [];
    const excludedRe =
      /embedding|imagen|veo|tts|audio|live|robotics|computer-use|deep-research|aqa|image|banana|bisheng|vision-only|thinking-exp-01-21|gemini-1\./i;

    for await (const m of pager) {
      const rawName = String(m?.name || '').replace(/^models\//, '').trim();
      if (!rawName || excludedRe.test(rawName)) continue;
      const actions: string[] = Array.isArray(m?.supportedActions)
        ? m.supportedActions
        : Array.isArray(m?.supportedGenerationMethods)
          ? m.supportedGenerationMethods
          : [];
      if (actions.length > 0 && !actions.some((a) => String(a).toLowerCase().includes('generatecontent'))) {
        continue;
      }
      if (/^(gemini-|gemma-3-)/i.test(rawName)) {
        found.push(rawName);
      }
      if (found.length >= 60) break;
    }

    const ranked = Array.from(new Set(found))
      .sort((a, b) => scoreDiscoveredModel(b, 'standard') - scoreDiscoveredModel(a, 'standard') || b.localeCompare(a))
      .slice(0, 24);

    discoveredModelsCache.set(keyHash, {
      models: ranked,
      expiresAt: Date.now() + 30 * 60 * 1000,
    });
    return ranked;
  } catch (err: any) {
    console.warn('[aiGateway] Live model discovery skipped:', err?.message || err);
    return [];
  }
}

// Simple in-memory per-user rate limiter (protects each school's own BYOK quota)
const userRateBuckets = new Map<string, { count: number; resetAt: number }>();

function isUserRateLimited(key: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  const entry = userRateBuckets.get(key);
  if (!entry || now > entry.resetAt) {
    userRateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  if (entry.count >= maxRequests) return true;
  entry.count++;
  return false;
}

function getEncryptionKey(): Buffer {
  const secret = resolveConfiguredSecret(
    ['INTEGRATION_ENCRYPTION_KEY', 'JWT_SECRET'],
    'INTEGRATION_ENCRYPTION_KEY / JWT_SECRET'
  );
  return crypto.createHash('sha256').update(secret, 'utf8').digest();
}

export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(encoded: string | null | undefined): string | null {
  if (!encoded || typeof encoded !== 'string') return null;
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;

  try {
    const iv = Buffer.from(parts[1], 'hex');
    const authTag = Buffer.from(parts[2], 'hex');
    const ciphertext = Buffer.from(parts[3], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (err) {
    console.error('[aiGateway] Failed to decrypt tenant secret:', err);
    return null;
  }
}

export function maskSecret(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 8) return '••••••••';
  return `${trimmed.slice(0, 4)}••••••••${trimmed.slice(-4)}`;
}

export function sanitizeTenantId(raw: unknown): string {
  return String(raw || '').trim().replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 120);
}

export function getErrorStatus(error: any): number | undefined {
  if (typeof error?.status === 'number') return error.status;
  if (typeof error?.code === 'number') return error.code;
  const msg = String(error?.message || '');
  const match = msg.match(/"code"\s*:\s*(\d{3})/);
  return match ? Number(match[1]) : undefined;
}

function isRetryableGeminiModelError(error: any): boolean {
  const status = getErrorStatus(error);
  if (status === 404 || status === 429 || status === 500 || status === 503 || status === 504) {
    return true;
  }
  const lower = String(error?.message || '').toLowerCase();
  return (
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('high demand') ||
    lower.includes('resource_exhausted') ||
    lower.includes('timeout') ||
    lower.includes('timed out')
  );
}

export function formatGeminiError(error: any, fallbackMessage: string): string {
  const status = getErrorStatus(error);
  const rawMsg = String(error?.message || '');
  const lower = rawMsg.toLowerCase();

  if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('aborted')) {
    return 'Koneksi ke server Google Gemini melebihi batas waktu (timeout). Periksa koneksi internet server lalu coba lagi.';
  }
  if (lower.includes('fetch failed') || lower.includes('enotfound') || lower.includes('econnrefused') || lower.includes('etimedout')) {
    return 'Server tidak dapat terhubung ke API Google Gemini (kendala jaringan/DNS/firewall). Pastikan komputer server terhubung ke internet.';
  }
  if (
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    (status === 400 && lower.includes('api key'))
  ) {
    return 'Gemini API Key tidak valid. Pastikan Anda menyalin seluruh kunci dari Google AI Studio (diawali AIza...) tanpa spasi atau tanda kutip.';
  }
  if (status === 401 || status === 403 || lower.includes('permission_denied')) {
    return 'Gemini API Key ditolak atau tidak memiliki izin akses Generative Language API. Periksa pembatasan kunci di Google AI Studio.';
  }
  if (status === 404) {
    return 'Model Gemini yang dipilih tidak tersedia untuk API Key ini. Ubah pilihan model ke "Otomatis" lalu tes ulang.';
  }
  if (status === 429 || lower.includes('quota') || lower.includes('resource_exhausted')) {
    return 'Kuota Gemini API Key sedang penuh sementara (Rate Limit / Free Tier). Tunggu 1 menit atau periksa kuota di Google AI Studio.';
  }
  if (status === 503 || status === 504) {
    return 'Server AI Google Gemini sedang sibuk sementara. Silakan coba beberapa saat lagi.';
  }
  const shortDetail = rawMsg ? ` (${rawMsg.slice(0, 140)})` : '';
  return `${fallbackMessage}${shortDetail}`;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Gemini API request timeout')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function generateWithGeminiKey(
  apiKey: string,
  preferredModel: string,
  params: Omit<Parameters<GoogleGenAI['models']['generateContent']>[0], 'model'>,
  timeoutMs = 40000,
  taskTier: AiTaskTier = 'standard'
) {
  const ai = new GoogleGenAI({ apiKey });

  // Discover live active newest models FIRST (cached 30 min) and rank by task tier (reasoning vs standard)
  const discovered = await discoverLiveGeminiModels(ai, apiKey);
  const candidates = buildCandidateModelsForTier(preferredModel, discovered, taskTier);

  let lastError: any;
  let primaryNon404Error: any = null;
  const busyModels: string[] = [];

  const attemptModel = async (model: string) => {
    return await withTimeout(
      ai.models.generateContent({
        ...params,
        model,
      }),
      timeoutMs
    );
  };

  // Pass 1: Try newest live-discovered + preferred models in priority order
  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    try {
      const response = await attemptModel(model);
      return { response, model };
    } catch (error: any) {
      lastError = error;
      const st = getErrorStatus(error);
      console.warn(`[aiGateway] model=${model} failed (status=${st ?? 'unknown'}): ${String(error?.message || '').slice(0, 120)}`);
      if (!primaryNon404Error && st !== 404) {
        primaryNon404Error = error;
      }
      if (st === 503 || st === 504) {
        busyModels.push(model);
      }
      if (!isRetryableGeminiModelError(error)) {
        throw error;
      }
      if (st === 503 || st === 504 || st === 429) {
        await sleep(700);
      }
    }
  }

  // Pass 2: Final short-backoff retry on top 2 models that only hit transient 503/504
  if (busyModels.length > 0) {
    await sleep(1800);
    for (const model of busyModels.slice(0, 2)) {
      try {
        const response = await attemptModel(model);
        return { response, model };
      } catch (error: any) {
        lastError = error;
        const st = getErrorStatus(error);
        console.warn(`[aiGateway] Recovery retry model=${model} failed (status=${st ?? 'unknown'})`);
        if (!isRetryableGeminiModelError(error)) {
          throw error;
        }
      }
    }
  }

  throw primaryNon404Error || lastError;
}

export interface ResolvedTenantContext {
  ok: boolean;
  status?: number;
  code?: string;
  error?: string;
  user?: SessionUser;
  tenantId?: string;
  tenantData?: Record<string, any>;
  callerCtx?: VerifiedCallerSecurityContext;
}

/**
 * Resolves and verifies the authenticated user's active tenant (blocks suspended/revoked users and unenrolled visitors).
 */
export async function resolveAuthenticatedTenant(
  req: Request,
  explicitTenantId?: unknown
): Promise<ResolvedTenantContext> {
  const user = getSessionUser(req);
  if (!user) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHENTICATED',
      error: 'Sesi login diperlukan untuk menggunakan layanan AI/WhatsApp sekolah.',
    };
  }

  const pool = getDbPool();
  const callerCtx = await resolveVerifiedCallerContext(user, {
    poolOrConn: pool,
    requestedTenantId: explicitTenantId,
    requireTenant: true,
  });

  if (!callerCtx.ok) {
    return {
      ok: false,
      status: callerCtx.status || 403,
      code: callerCtx.code || 'TENANT_ACCESS_DENIED',
      error: callerCtx.error || 'Akses ditolak: Anda tidak terdaftar sebagai anggota sekolah ini.',
    };
  }

  const targetTenantId = callerCtx.tenantId;
  if (!targetTenantId) {
    return {
      ok: false,
      status: 400,
      code: 'TENANT_REQUIRED',
      error: 'Identitas sekolah aktif tidak ditemukan.',
    };
  }

  const [tenantRows] = await pool.query<RowDataPacket[]>(
    `SELECT doc_id, data FROM app_documents WHERE collection_path = 'tenants' AND doc_id = ? LIMIT 1`,
    [targetTenantId]
  );
  if (tenantRows.length === 0) {
    return {
      ok: false,
      status: 404,
      code: 'TENANT_NOT_FOUND',
      error: 'Sekolah tidak ditemukan.',
    };
  }

  const tenantData = JSON.parse(tenantRows[0].data);
  if (tenantData.status === 'SUSPENDED' || tenantData.status === 'ARCHIVED') {
    return {
      ok: false,
      status: 403,
      code: 'TENANT_INACTIVE',
      error: 'Portal sekolah ini sedang tidak aktif.',
    };
  }

  return {
    ok: true,
    user,
    tenantId: targetTenantId,
    tenantData,
    callerCtx,
  };
}

async function checkAiModuleGuard(
  tenantData: Record<string, any>
): Promise<{ ok: boolean; status?: number; code?: string; error?: string }> {
  const entitlements: string[] | null = Array.isArray(tenantData.entitlements)
    ? tenantData.entitlements
    : Array.isArray(tenantData.features)
      ? tenantData.features
      : null;

  if (entitlements && !entitlements.includes('ai') && !entitlements.includes('ai_features')) {
    return {
      ok: false,
      status: 403,
      code: 'AI_MODULE_DISABLED',
      error: 'Modul AI belum diaktifkan untuk sekolah ini.',
    };
  }

  const pool = getDbPool();
  const [modRows] = await pool.query<RowDataPacket[]>(
    `SELECT data FROM app_documents WHERE collection_path = 'platform_modules' AND doc_id IN ('ai', 'ai_features') LIMIT 1`
  );
  if (modRows.length > 0) {
    try {
      const mod = JSON.parse(modRows[0].data);
      if (mod.status === 'MAINTENANCE' || mod.status === 'ARCHIVED') {
        return {
          ok: false,
          status: 503,
          code: 'AI_MODULE_MAINTENANCE',
          error: mod.maintenanceMessage || 'Modul AI sedang dalam pemeliharaan sistem pusat.',
        };
      }
    } catch {
      // ignore
    }
  }

  return { ok: true };
}

export type AiKeySource = 'personal' | 'school' | 'school_fallback';

export interface ByokKeyCandidate {
  apiKey: string;
  model: string;
  source: 'personal' | 'school';
}

export interface ByokKeyPlan {
  primary: ByokKeyCandidate | null;
  fallback: ByokKeyCandidate | null;
}

/**
 * Pure 2-tier BYOK resolver:
 * - Priority 1: Personal user Gemini API Key (if configured)
 * - Priority 2: School tenant Gemini API Key (primary if no personal key, or automatic fallback on personal quota/429)
 */
export function resolveByokKeyPlan(params: {
  personalKey?: string | null;
  personalModel?: string | null;
  schoolKey?: string | null;
  schoolModel?: string | null;
}): ByokKeyPlan {
  const cleanPersonal = (params.personalKey || '').trim();
  const cleanSchool = (params.schoolKey || '').trim();
  const personalCandidate: ByokKeyCandidate | null = cleanPersonal
    ? {
        apiKey: cleanPersonal,
        model: (params.personalModel || 'auto').trim() || 'auto',
        source: 'personal',
      }
    : null;
  const schoolCandidate: ByokKeyCandidate | null = cleanSchool
    ? {
        apiKey: cleanSchool,
        model: (params.schoolModel || 'auto').trim() || 'auto',
        source: 'school',
      }
    : null;

  if (personalCandidate) {
    return {
      primary: personalCandidate,
      fallback: schoolCandidate,
    };
  }
  return {
    primary: schoolCandidate,
    fallback: null,
  };
}

export function isQuotaOrBusyAiError(err: any): boolean {
  const msg = String(err?.message || err || '').toLowerCase();
  const status = Number(err?.status || err?.code || 0);
  return (
    status === 429 ||
    status === 503 ||
    msg.includes('429') ||
    msg.includes('503') ||
    msg.includes('quota') ||
    msg.includes('resource_exhausted') ||
    msg.includes('rate limit') ||
    msg.includes('unavailable') ||
    msg.includes('overloaded') ||
    msg.includes('high demand')
  );
}

export function isInvalidAiKeyError(err: any): boolean {
  const msg = String(err?.message || err || '').toLowerCase();
  const status = Number(err?.status || err?.code || 0);
  return (
    status === 401 ||
    status === 403 ||
    msg.includes('api_key_invalid') ||
    msg.includes('api key not valid') ||
    msg.includes('invalid api key') ||
    msg.includes('permission_denied') ||
    msg.includes('api key expired')
  );
}

async function recordAiUsage(params: {
  tenantId: string;
  userUid: string;
  userEmail: string;
  feature: string;
  modelUsed?: string;
  keySource?: AiKeySource;
  status: 'success' | 'error';
}) {
  try {
    const pool = getDbPool();
    const now = Date.now();
    const monthKey = new Date(now).toISOString().slice(0, 7);
    await pool.query(
      `INSERT INTO tenant_ai_usage (tenant_id, user_uid, user_email, feature, model_used, key_source, status, month_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.tenantId,
        params.userUid,
        params.userEmail,
        params.feature.slice(0, 80),
        params.modelUsed ? params.modelUsed.slice(0, 100) : null,
        params.keySource || 'school',
        params.status,
        monthKey,
        now,
      ]
    );
  } catch (err) {
    console.warn('[aiGateway] Failed to log AI usage:', err);
  }
}

export interface CallTenantAIResult {
  ok: boolean;
  status?: number;
  code?: string;
  error?: string;
  response?: any;
  model?: string;
  keySource?: AiKeySource;
}

/**
 * Single centralized Pure-BYOK entry point for ALL AI features across every module.
 * Supports 2-tier BYOK: Priority 1 = Personal Teacher/User API Key, Priority 2 = School API Key.
 */
export async function callTenantAI(
  req: Request,
  options: {
    tenantId?: unknown;
    feature: string;
    taskTier?: AiTaskTier;
    contents: Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'];
    config?: Parameters<GoogleGenAI['models']['generateContent']>[0]['config'];
    fallbackErrorMessage?: string;
  }
): Promise<CallTenantAIResult> {
  const ctx = await resolveAuthenticatedTenant(req, options.tenantId);
  if (!ctx.ok || !ctx.user || !ctx.tenantId || !ctx.tenantData) {
    return { ok: false, status: ctx.status || 401, code: ctx.code, error: ctx.error };
  }

  const modCheck = await checkAiModuleGuard(ctx.tenantData);
  if (!modCheck.ok) {
    return { ok: false, status: modCheck.status, code: modCheck.code, error: modCheck.error };
  }

  const pool = getDbPool();
  const [[userKeyRows], [tenantKeyRows]] = await Promise.all([
    pool.query<RowDataPacket[]>(
      `SELECT ai_model, gemini_api_key_enc FROM user_ai_integrations WHERE tenant_id = ? AND user_uid = ? LIMIT 1`,
      [ctx.tenantId, ctx.user.uid]
    ),
    pool.query<RowDataPacket[]>(
      `SELECT ai_model, gemini_api_key_enc FROM tenant_integrations WHERE tenant_id = ? LIMIT 1`,
      [ctx.tenantId]
    ),
  ]);

  const personalKey = userKeyRows.length > 0 ? decryptSecret(userKeyRows[0].gemini_api_key_enc) : null;
  const personalModel = userKeyRows.length > 0 && userKeyRows[0].ai_model ? String(userKeyRows[0].ai_model) : 'auto';
  const schoolKey = tenantKeyRows.length > 0 ? decryptSecret(tenantKeyRows[0].gemini_api_key_enc) : null;
  const schoolModel = tenantKeyRows.length > 0 && tenantKeyRows[0].ai_model ? String(tenantKeyRows[0].ai_model) : 'auto';

  const plan = resolveByokKeyPlan({ personalKey, personalModel, schoolKey, schoolModel });

  if (!plan.primary) {
    return {
      ok: false,
      status: 422,
      code: 'AI_KEY_NOT_CONFIGURED',
      error:
        'Fitur AI belum terhubung. Anda dapat memasang Gemini API Key pribadi langsung dari Dashboard Guru (tombol AI di kanan atas) atau meminta Admin Sekolah mengisi API Key sekolah.',
    };
  }

  // Per-user rate limit: more generous (60/10m) when using personal key; 30/10m when using shared school key
  const rateLimitMax = plan.primary.source === 'personal' ? 60 : 30;
  const rateBucketKey =
    plan.primary.source === 'personal'
      ? `ai:personal:${ctx.tenantId}:${ctx.user.uid}`
      : `ai:school:${ctx.tenantId}:${ctx.user.uid}`;
  if (isUserRateLimited(rateBucketKey, rateLimitMax, 10 * 60 * 1000)) {
    return {
      ok: false,
      status: 429,
      code: 'USER_RATE_LIMITED',
      error: 'Terlalu banyak permintaan AI dalam waktu singkat. Tunggu beberapa menit sebelum mencoba lagi.',
    };
  }

  const taskTier = options.taskTier || resolveAiTaskTier(options.feature);
  const effectiveTimeoutMs = taskTier === 'reasoning' ? 75000 : 40000;

  try {
    const { response, model } = await generateWithGeminiKey(
      plan.primary.apiKey,
      plan.primary.model,
      {
        contents: options.contents,
        config: options.config,
      },
      effectiveTimeoutMs,
      taskTier
    );

    await recordAiUsage({
      tenantId: ctx.tenantId,
      userUid: ctx.user.uid,
      userEmail: ctx.user.email,
      feature: options.feature,
      modelUsed: model,
      keySource: plan.primary.source,
      status: 'success',
    });

    return { ok: true, response, model, keySource: plan.primary.source };
  } catch (err: any) {
    // Automatic graceful fallback: if personal key hits quota/busy (429/503) and school key exists, seamlessly retry with school key
    if (
      plan.primary.source === 'personal' &&
      plan.fallback &&
      isQuotaOrBusyAiError(err) &&
      !isUserRateLimited(`ai:school:${ctx.tenantId}:${ctx.user.uid}`, 30, 10 * 60 * 1000)
    ) {
      console.warn(
        `[aiGateway:${options.feature}] Personal key quota/busy for ${ctx.user.email}, falling back to school key.`
      );
      try {
        const { response, model } = await generateWithGeminiKey(
          plan.fallback.apiKey,
          plan.fallback.model,
          {
            contents: options.contents,
            config: options.config,
          },
          effectiveTimeoutMs,
          taskTier
        );

        await recordAiUsage({
          tenantId: ctx.tenantId,
          userUid: ctx.user.uid,
          userEmail: ctx.user.email,
          feature: options.feature,
          modelUsed: model,
          keySource: 'school_fallback',
          status: 'success',
        });

        return { ok: true, response, model, keySource: 'school_fallback' };
      } catch (fallbackErr: any) {
        console.error(`[aiGateway:${options.feature}] School fallback Gemini error:`, fallbackErr);
        await recordAiUsage({
          tenantId: ctx.tenantId,
          userUid: ctx.user.uid,
          userEmail: ctx.user.email,
          feature: options.feature,
          keySource: 'school_fallback',
          status: 'error',
        });
        return {
          ok: false,
          status: 500,
          code: 'AI_PROVIDER_ERROR',
          error: formatGeminiError(fallbackErr, options.fallbackErrorMessage || 'Gagal memproses permintaan AI.'),
        };
      }
    }

    console.error(`[aiGateway:${options.feature}] Gemini error (${plan.primary.source}):`, err);
    await recordAiUsage({
      tenantId: ctx.tenantId,
      userUid: ctx.user.uid,
      userEmail: ctx.user.email,
      feature: options.feature,
      keySource: plan.primary.source,
      status: 'error',
    });

    if (plan.primary.source === 'personal' && isInvalidAiKeyError(err)) {
      return {
        ok: false,
        status: 400,
        code: 'PERSONAL_AI_KEY_INVALID',
        error:
          'API Key AI pribadi Anda tidak valid atau dinonaktifkan di Google AI Studio. Perbarui key Anda di menu API Key AI Pribadi, atau hapus untuk kembali memakai API Key sekolah.',
      };
    }

    return {
      ok: false,
      status: 500,
      code: 'AI_PROVIDER_ERROR',
      error: formatGeminiError(err, options.fallbackErrorMessage || 'Gagal memproses permintaan AI.'),
    };
  }
}

/**
 * Single centralized Pure-BYOK entry point for tenant WhatsApp notifications (Fonnte).
 */
export async function sendTenantWhatsApp(
  req: Request,
  options: {
    tenantId?: unknown;
    target?: string;
    message: string;
  }
): Promise<{ ok: boolean; status?: number; code?: string; error?: string; data?: any }> {
  const ctx = await resolveAuthenticatedTenant(req, options.tenantId);
  if (!ctx.ok || !ctx.user || !ctx.tenantId) {
    return { ok: false, status: ctx.status || 401, code: ctx.code, error: ctx.error };
  }

  // Enforce staff-only RBAC for official school WhatsApp gateway (students & parents cannot trigger /api/send-wa)
  const c = ctx.callerCtx;
  const canSendSchoolWa = Boolean(
    c &&
      (c.isPlatformStaff ||
        c.isSchoolAdmin ||
        c.isCurriculumManager ||
        c.isTeacher ||
        c.isTu ||
        c.isBendahara ||
        c.isAdmissionStaff)
  );
  if (!canSendSchoolWa) {
    return {
      ok: false,
      status: 403,
      code: 'WA_STAFF_ONLY',
      error: 'Akses ditolak (RBAC): Hanya guru dan staf sekolah berwenang yang dapat mengirim pesan WhatsApp resmi sekolah.',
    };
  }

  if (isUserRateLimited(`wa:${ctx.tenantId}:${ctx.user.uid}`, 20, 10 * 60 * 1000)) {
    return {
      ok: false,
      status: 429,
      code: 'USER_RATE_LIMITED',
      error: 'Terlalu banyak pengiriman WhatsApp dalam waktu singkat. Coba lagi nanti.',
    };
  }

  const message = String(options.message || '').trim();
  if (!message) {
    return { ok: false, status: 400, code: 'EMPTY_MESSAGE', error: 'Isi pesan WhatsApp tidak boleh kosong.' };
  }

  const pool = getDbPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT fonnte_token_enc, fonnte_group_id FROM tenant_integrations WHERE tenant_id = ? LIMIT 1`,
    [ctx.tenantId]
  );

  const token = rows.length > 0 ? decryptSecret(rows[0].fonnte_token_enc) : null;
  const defaultGroup = rows.length > 0 && rows[0].fonnte_group_id ? String(rows[0].fonnte_group_id) : '';
  const actualTarget = String(options.target || defaultGroup || '').trim();

  if (!token) {
    return {
      ok: false,
      status: 422,
      code: 'WA_TOKEN_NOT_CONFIGURED',
      error:
        'WhatsApp Gateway sekolah belum dihubungkan. Minta Admin Sekolah mengisi Token Fonnte sekolah di menu Pengaturan → Integrasi AI & WhatsApp.',
    };
  }

  if (!actualTarget) {
    return {
      ok: false,
      status: 400,
      code: 'WA_TARGET_REQUIRED',
      error: 'Nomor tujuan atau ID Grup Laporan WhatsApp belum diatur oleh Admin Sekolah.',
    };
  }

  try {
    const response = await fetch('https://api.fonnte.com/send', {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        target: actualTarget,
        message,
        delay: '1',
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.status === false) {
      return {
        ok: false,
        status: 502,
        code: 'WA_PROVIDER_ERROR',
        error: data?.reason || 'Gagal mengirim pesan melalui Fonnte. Periksa Token Fonnte & nomor/grup tujuan.',
      };
    }

    return { ok: true, data };
  } catch (err: any) {
    console.error('[aiGateway:send-wa] Error:', err);
    return {
      ok: false,
      status: 502,
      code: 'WA_NETWORK_ERROR',
      error: 'Gagal menghubungi server Fonnte WhatsApp Gateway.',
    };
  }
}

/**
 * Server-side non-blocking WhatsApp dispatch for public/system workflows (e.g. PPDB submit & status updates).
 * Uses the tenant's own encrypted Fonnte token stored in `tenant_integrations`. Never throws.
 */
export async function sendTenantWhatsAppSystem(
  rawTenantId: unknown,
  target: string,
  message: string
): Promise<{ ok: boolean; code?: string; error?: string; data?: any }> {
  const tenantId = sanitizeTenantId(rawTenantId);
  const cleanMsg = String(message || '').trim();
  const actualTarget = String(target || '').trim();
  if (!tenantId || !cleanMsg) {
    return { ok: false, code: 'INVALID_INPUT', error: 'Tenant atau pesan WhatsApp tidak valid.' };
  }
  if (!actualTarget) {
    return { ok: false, code: 'WA_TARGET_REQUIRED', error: 'Nomor tujuan WhatsApp belum diatur.' };
  }

  try {
    const pool = getDbPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT fonnte_token_enc FROM tenant_integrations WHERE tenant_id = ? LIMIT 1`,
      [tenantId]
    );

    const token = rows.length > 0 ? decryptSecret(rows[0].fonnte_token_enc) : null;

    if (!token) {
      return {
        ok: false,
        code: 'WA_TOKEN_NOT_CONFIGURED',
        error: 'Token Fonnte sekolah belum diatur.',
      };
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch('https://api.fonnte.com/send', {
        method: 'POST',
        headers: {
          Authorization: token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          target: actualTarget,
          message: cleanMsg,
          delay: '1',
        }),
        signal: controller.signal,
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.status === false) {
        return {
          ok: false,
          code: 'WA_PROVIDER_ERROR',
          error: data?.reason || 'Gagal mengirim pesan melalui Fonnte.',
        };
      }
      return { ok: true, data };
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (err: any) {
    console.error('[aiGateway:send-wa-system] Error:', err?.message || err);
    return {
      ok: false,
      code: 'WA_NETWORK_ERROR',
      error: 'Gagal menghubungi server Fonnte WhatsApp Gateway.',
    };
  }
}
