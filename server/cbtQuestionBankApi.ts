import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { RowDataPacket } from 'mysql2';
import { getDbPool } from './db';
import { invalidateCbtCache } from './cbtCache';
import { callTenantAI, resolveAuthenticatedTenant } from './aiGateway';
import { resolveCbtCapabilities } from '../src/domains/cbt/cbtAccessUtils';
import { resolveVerifiedCallerContext } from './securityContext';
import {
  buildCognitiveDifficultyCalibrationRule,
  evaluatePackageEquivalence,
  generateItemCode,
  normalizeDifficultyLevel,
} from '../src/domains/cbt/cbtQuestionBankUtils';
import { deepSanitizeScienceObject } from './scienceTextSanitizer';
import { isScienceFormulaSubject } from './rppSkillEngine';
import type {
  CbtAnswerKey,
  CbtCapabilities,
  CbtCognitiveLevel,
  CbtCurationStatus,
  CbtDifficultyLevel,
  CbtPackageItemDetail,
  CbtQuestionBankItem,
  CbtQuestionContent,
  CbtQuestionType,
} from '../src/domains/cbt/cbtTypes';

const VALID_Q_TYPES = new Set<string>(['pg', 'pgk', 'bs', 'matching', 'short', 'essay']);
const VALID_COG_LEVELS = new Set<string>(['LOTS', 'MOTS', 'HOTS']);
const VALID_CURATION_STATUSES = new Set<string>([
  'DRAFT',
  'SIAP_UJI',
  'SOAL_EMAS',
  'PERLU_REVISI',
  'GUGUR',
  'COOLDOWN',
]);

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (!raw) return fallback;
  if (typeof raw === 'object') return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

function mapQuestionRow(row: RowDataPacket): CbtQuestionBankItem {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    itemCode: String(row.item_code || ''),
    version: Number(row.version || 1),
    parentItemId: row.parent_item_id ? String(row.parent_item_id) : null,
    subject: String(row.subject || ''),
    phase: String(row.phase || 'E'),
    classLevel: String(row.class_level || ''),
    tpId: row.tp_id ? String(row.tp_id) : null,
    tpText: row.tp_text ? String(row.tp_text) : null,
    questionType: (VALID_Q_TYPES.has(String(row.question_type))
      ? String(row.question_type)
      : 'pg') as CbtQuestionType,
    cognitiveLevel: (VALID_COG_LEVELS.has(String(row.cognitive_level))
      ? String(row.cognitive_level)
      : 'MOTS') as CbtCognitiveLevel,
    difficultyLevel: normalizeDifficultyLevel(row.difficulty_level),
    stimulusGroupId: row.stimulus_group_id ? String(row.stimulus_group_id) : null,
    content: safeJsonParse<CbtQuestionContent>(row.content_json, { questionText: '' }),
    answerKey: safeJsonParse<CbtAnswerKey>(row.answer_key_json, {}),
    defaultWeight: Number(row.default_weight ?? 2),
    curationStatus: (VALID_CURATION_STATUSES.has(String(row.curation_status))
      ? String(row.curation_status)
      : 'DRAFT') as CbtCurationStatus,
    usageCount: Number(row.usage_count || 0),
    lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
    createdBy: String(row.created_by || ''),
    createdByName: row.created_by_name ? String(row.created_by_name) : null,
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

async function resolveBankCaller(
  uid: string,
  email: string,
  tenantId: string
): Promise<{
  roles: Set<string>;
  capabilities: CbtCapabilities;
  isTeacher: boolean;
  canReviewAll: boolean;
}> {
  const pool = getDbPool();
  const ctx = await resolveVerifiedCallerContext(
    { uid, email },
    {
      poolOrConn: pool,
      requestedTenantId: tenantId,
      requireTenant: true,
    }
  );
  const roles = ctx.ok ? ctx.roles : new Set<string>();

  const [delRows] = ctx.ok
    ? await pool.query<RowDataPacket[]>(
        `SELECT delegation_level, is_active, expires_at FROM cbt_delegations WHERE tenant_id = ? AND user_uid = ? AND is_active = 1 LIMIT 1`,
        [tenantId, uid]
      )
    : ([[]] as unknown as [RowDataPacket[]]);
  const del =
    delRows.length > 0
      ? {
          delegationLevel: (String(delRows[0].delegation_level) === 'COMMITTEE'
            ? 'COMMITTEE'
            : 'OPERATOR') as 'COMMITTEE' | 'OPERATOR',
          isActive: Boolean(delRows[0].is_active),
          expiresAt: delRows[0].expires_at ? Number(delRows[0].expires_at) : null,
        }
      : null;

  const capabilities = resolveCbtCapabilities({ schoolRoles: roles, delegation: del });
  const isTeacher = roles.has('teacher');
  const canReviewAll = capabilities.canReviewAllQuestionBanks;

  return { roles, capabilities, isTeacher, canReviewAll };
}

async function getNextSubjectSequence(tenantId: string, subject: string): Promise<number> {
  const pool = getDbPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM cbt_question_bank WHERE tenant_id = ? AND subject = ?`,
    [tenantId, subject]
  );
  return Number(rows[0]?.cnt || 0) + 1;
}

function extractJsonArrayLenient(rawText: string): any[] | null {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const tryParse = (s: string): any[] | null => {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.questions)) return parsed.questions;
      return null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(cleaned);
  if (direct) return direct;

  const first = cleaned.indexOf('[');
  const last = cleaned.lastIndexOf(']');
  if (first >= 0 && last > first) {
    const slice = cleaned.slice(first, last + 1);
    const parsed = tryParse(slice);
    if (parsed) return parsed;
    // Repair unescaped LaTeX backslashes inside JSON strings
    const repaired = slice.replace(/\\(?![\\"\/bfnrtu])/g, '\\\\');
    return tryParse(repaired);
  }
  return null;
}

export function createCbtQuestionBankRouter(): Router {
  const router = Router();

  // =========================================================================
  // 1. LIST LIVING ITEM BANK QUESTIONS (Teacher own/subject + Committee/Kurikulum all)
  // =========================================================================
  router.get('/questions', async (req: Request, res: Response) => {
    try {
      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const caller = await resolveBankCaller(ctx.user.uid, ctx.user.email || '', ctx.tenantId);
      if (!caller.isTeacher && !caller.canReviewAll) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (RBAC): Bank Soal CBT khusus Guru Mapel, Waka Kurikulum, Panitia Ujian, Kepala Sekolah, atau Admin.',
        });
      }

      const subject = String(req.query.subject || '').trim();
      const classLevel = String(req.query.classLevel || '').trim();
      const qType = String(req.query.type || '').trim();
      const difficulty = String(req.query.difficulty || '').trim().toUpperCase();
      const status = String(req.query.status || '').trim();
      const mineOnly = String(req.query.mineOnly || '') === '1';
      const search = String(req.query.search || '').trim().toLowerCase();

      const pool = getDbPool();
      const whereParts: string[] = ['tenant_id = ?'];
      const params: any[] = [ctx.tenantId];

      if (subject) {
        whereParts.push('LOWER(TRIM(subject)) = LOWER(?)');
        params.push(subject);
      }
      if (classLevel) {
        whereParts.push('class_level = ?');
        params.push(classLevel);
      }
      if (qType && VALID_Q_TYPES.has(qType)) {
        whereParts.push('question_type = ?');
        params.push(qType);
      }
      if (difficulty === 'EASY' || difficulty === 'MEDIUM' || difficulty === 'HARD') {
        whereParts.push('difficulty_level = ?');
        params.push(difficulty);
      }
      if (status && VALID_CURATION_STATUSES.has(status)) {
        whereParts.push('curation_status = ?');
        params.push(status);
      }
      if (mineOnly || (!caller.canReviewAll && !subject)) {
        whereParts.push('created_by = ?');
        params.push(ctx.user.uid);
      }

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_question_bank WHERE ${whereParts.join(' AND ')} ORDER BY updated_at DESC LIMIT 500`,
        params
      );

      let items = rows.map(mapQuestionRow);
      if (search) {
        items = items.filter((it) => {
          const hay = [
            it.itemCode,
            it.subject,
            it.classLevel,
            it.tpText || '',
            it.content.questionText || '',
            it.content.stimulusText || '',
            it.createdByName || '',
          ]
            .join(' ')
            .toLowerCase();
          return hay.includes(search);
        });
      }

      return res.json({
        success: true,
        canReviewAll: caller.canReviewAll,
        questions: items,
      });
    } catch (err) {
      console.error('[cbt/bank/questions] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat Bank Soal CBT.' });
    }
  });

  // =========================================================================
  // 2. SAVE QUESTION (CREATE / UPDATE DRAFT / IMMUTABLE VERSIONING v1 -> v2)
  // =========================================================================
  router.post('/questions/save', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const ctx = await resolveAuthenticatedTenant(req, body.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const caller = await resolveBankCaller(ctx.user.uid, ctx.user.email || '', ctx.tenantId);
      if (!caller.isTeacher && !caller.canReviewAll) {
        return res.status(403).json({
          success: false,
          error: 'Akses ditolak (RBAC): Hanya Guru Mapel atau Panitia/Kurikulum yang dapat menyimpan soal.',
        });
      }

      const subject = String(body.subject || '').trim();
      const questionType = (VALID_Q_TYPES.has(String(body.questionType))
        ? String(body.questionType)
        : 'pg') as CbtQuestionType;
      const cognitiveLevel = (VALID_COG_LEVELS.has(String(body.cognitiveLevel))
        ? String(body.cognitiveLevel)
        : 'MOTS') as CbtCognitiveLevel;
      const difficultyLevel: CbtDifficultyLevel = normalizeDifficultyLevel(body.difficultyLevel);
      const curationStatus = (VALID_CURATION_STATUSES.has(String(body.curationStatus))
        ? String(body.curationStatus)
        : 'SIAP_UJI') as CbtCurationStatus;
      const phase = String(body.phase || 'E').trim().slice(0, 16);
      const classLevel = String(body.classLevel || 'X').trim().slice(0, 32);
      const defaultWeight = Math.max(0.5, Math.min(100, Number(body.defaultWeight ?? (questionType === 'essay' ? 10 : 2))));

      const cleanTpText = String(body.tpText || '').trim();
      const cleanTpId = body.tpId ? String(body.tpId).trim() : '';
      if (!cleanTpText && !cleanTpId) {
        return res.status(400).json({
          success: false,
          error:
            'Tujuan Pembelajaran (TP) / Nama Modul wajib diisi agar Bank Soal tersusun rapi per modul dan terhubung ke E-Raport.',
        });
      }

      let content: CbtQuestionContent = body.content || { questionText: '' };
      if (!String(content.questionText || '').trim()) {
        return res.status(400).json({ success: false, error: 'Teks pertanyaan wajib diisi.' });
      }
      if (isScienceFormulaSubject(subject)) {
        content = deepSanitizeScienceObject(content) as CbtQuestionContent;
      }
      const answerKey: CbtAnswerKey = body.answerKey || {};
      const pool = getDbPool();
      const now = Date.now();
      const createNewVersion = Boolean(body.createNewVersion);

      let existingRow: CbtQuestionBankItem | null = null;
      if (body.id) {
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT * FROM cbt_question_bank WHERE tenant_id = ? AND id = ? LIMIT 1`,
          [ctx.tenantId, String(body.id)]
        );
        if (rows.length > 0) {
          existingRow = mapQuestionRow(rows[0]);
          if (!caller.canReviewAll && existingRow.createdBy !== ctx.user.uid) {
            return res.status(403).json({
              success: false,
              error: 'Anda hanya dapat mengedit butir soal milik Anda sendiri.',
            });
          }
        }
      }

      // Immutable Versioning: if explicitly requested OR item was already used in an exam, fork as v(N+1)
      const mustForkVersion = Boolean(existingRow && (createNewVersion || existingRow.usageCount > 0));

      if (existingRow && !mustForkVersion) {
        await pool.query(
          `UPDATE cbt_question_bank
           SET subject = ?, phase = ?, class_level = ?, tp_id = ?, tp_text = ?,
               question_type = ?, cognitive_level = ?, difficulty_level = ?, stimulus_group_id = ?,
               content_json = ?, answer_key_json = ?, default_weight = ?,
               curation_status = ?, updated_at = ?
           WHERE tenant_id = ? AND id = ?`,
          [
            subject || existingRow.subject,
            phase,
            classLevel,
            body.tpId ? String(body.tpId) : null,
            body.tpText ? String(body.tpText) : null,
            questionType,
            cognitiveLevel,
            difficultyLevel,
            body.stimulusGroupId ? String(body.stimulusGroupId) : null,
            JSON.stringify(content),
            JSON.stringify(answerKey),
            defaultWeight,
            curationStatus,
            now,
            ctx.tenantId,
            existingRow.id,
          ]
        );
        const [fresh] = await pool.query<RowDataPacket[]>(
          `SELECT * FROM cbt_question_bank WHERE tenant_id = ? AND id = ? LIMIT 1`,
          [ctx.tenantId, existingRow.id]
        );
        invalidateCbtCache(ctx.tenantId);
        return res.json({ success: true, versioned: false, question: mapQuestionRow(fresh[0]) });
      }

      const newId = `cbtq_${now}_${crypto.randomBytes(3).toString('hex')}`;
      const seq = existingRow ? 1 : await getNextSubjectSequence(ctx.tenantId, subject || 'Umum');
      const itemCode = existingRow
        ? existingRow.itemCode
        : generateItemCode({ subject: subject || 'Umum', phase, sequence: seq });
      const version = existingRow ? existingRow.version + 1 : 1;
      const parentItemId = existingRow ? existingRow.id : null;

      await pool.query(
        `INSERT INTO cbt_question_bank (
          id, tenant_id, item_code, version, parent_item_id, subject, phase, class_level,
          tp_id, tp_text, question_type, cognitive_level, difficulty_level, stimulus_group_id,
          content_json, answer_key_json, default_weight, curation_status,
          usage_count, last_used_at, created_by, created_by_name, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?)`,
        [
          newId,
          ctx.tenantId,
          itemCode,
          version,
          parentItemId,
          subject || 'Umum',
          phase,
          classLevel,
          body.tpId ? String(body.tpId) : null,
          body.tpText ? String(body.tpText) : null,
          questionType,
          cognitiveLevel,
          difficultyLevel,
          body.stimulusGroupId ? String(body.stimulusGroupId) : null,
          JSON.stringify(content),
          JSON.stringify(answerKey),
          defaultWeight,
          curationStatus,
          ctx.user.uid,
          ctx.user.displayName || ctx.user.email || 'Guru',
          now,
          now,
        ]
      );

      const [fresh] = await pool.query<RowDataPacket[]>(
        `SELECT * FROM cbt_question_bank WHERE tenant_id = ? AND id = ? LIMIT 1`,
        [ctx.tenantId, newId]
      );
      invalidateCbtCache(ctx.tenantId);
      return res.json({
        success: true,
        versioned: Boolean(existingRow),
        question: mapQuestionRow(fresh[0]),
      });
    } catch (err) {
      console.error('[cbt/bank/questions/save] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyimpan butir soal CBT.' });
    }
  });

  // =========================================================================
  // 3. BULK IMPORT QUESTIONS (Word .docx / PDF / Tagged Text / AI Output)
  // =========================================================================
  router.post('/questions/bulk-import', async (req: Request, res: Response) => {
    try {
      const {
        tenantId: rawTid,
        subject = 'Umum',
        phase = 'E',
        classLevel = 'X',
        tpId = null,
        tpText = null,
        curationStatus = 'SIAP_UJI',
        questions = [],
      } = req.body || {};

      const ctx = await resolveAuthenticatedTenant(req, rawTid);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const caller = await resolveBankCaller(ctx.user.uid, ctx.user.email || '', ctx.tenantId);
      if (!caller.isTeacher && !caller.canReviewAll) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }
      if (!Array.isArray(questions) || questions.length === 0) {
        return res.status(400).json({ success: false, error: 'Tidak ada soal untuk diimpor.' });
      }
      if (!String(tpText || '').trim() && !String(tpId || '').trim()) {
        return res.status(400).json({
          success: false,
          error:
            'Tujuan Pembelajaran (TP) / Nama Modul wajib dipilih atau diisi sebelum mengimpor soal massal.',
        });
      }
      if (questions.length > 200) {
        return res.status(400).json({ success: false, error: 'Maksimal 200 butir soal per sekali impor.' });
      }

      const pool = getDbPool();
      const now = Date.now();
      let nextSeq = await getNextSubjectSequence(ctx.tenantId, String(subject));
      const cleanSubj = String(subject || 'Umum').trim();
      const isStem = isScienceFormulaSubject(cleanSubj);
      const safeStatus = (VALID_CURATION_STATUSES.has(String(curationStatus))
        ? String(curationStatus)
        : 'SIAP_UJI') as CbtCurationStatus;
      const insertedIds: string[] = [];

      for (const rawItem of questions) {
        let content: CbtQuestionContent = rawItem?.content || { questionText: '' };
        if (!String(content.questionText || '').trim()) continue;
        if (isStem) {
          content = deepSanitizeScienceObject(content) as CbtQuestionContent;
        }
        const qType = (VALID_Q_TYPES.has(String(rawItem?.questionType))
          ? String(rawItem.questionType)
          : 'pg') as CbtQuestionType;
        const cog = (VALID_COG_LEVELS.has(String(rawItem?.cognitiveLevel))
          ? String(rawItem.cognitiveLevel)
          : 'MOTS') as CbtCognitiveLevel;
        const diff: CbtDifficultyLevel = normalizeDifficultyLevel(rawItem?.difficultyLevel);
        const weight = Math.max(0.5, Math.min(100, Number(rawItem?.defaultWeight ?? (qType === 'essay' ? 10 : 2))));
        const answerKey: CbtAnswerKey = rawItem?.answerKey || {};
        const itemId = `cbtq_${now}_${crypto.randomBytes(3).toString('hex')}`;
        const itemCode = generateItemCode({ subject: cleanSubj, phase: String(phase), sequence: nextSeq++ });

        await pool.query(
          `INSERT INTO cbt_question_bank (
            id, tenant_id, item_code, version, parent_item_id, subject, phase, class_level,
            tp_id, tp_text, question_type, cognitive_level, difficulty_level, stimulus_group_id,
            content_json, answer_key_json, default_weight, curation_status,
            usage_count, last_used_at, created_by, created_by_name, created_at, updated_at
          ) VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?)`,
          [
            itemId,
            ctx.tenantId,
            itemCode,
            cleanSubj,
            String(phase || 'E').slice(0, 16),
            String(classLevel || 'X').slice(0, 32),
            rawItem?.tpId ? String(rawItem.tpId) : tpId ? String(tpId) : null,
            rawItem?.tpText ? String(rawItem.tpText) : tpText ? String(tpText) : null,
            qType,
            cog,
            diff,
            JSON.stringify(content),
            JSON.stringify(answerKey),
            weight,
            safeStatus,
            ctx.user.uid,
            ctx.user.displayName || ctx.user.email || 'Guru',
            now,
            now,
          ]
        );
        insertedIds.push(itemId);
      }

      invalidateCbtCache(ctx.tenantId);
      return res.json({
        success: true,
        importedCount: insertedIds.length,
        insertedIds,
      });
    } catch (err) {
      console.error('[cbt/bank/questions/bulk-import] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal mengimpor soal massal.' });
    }
  });

  // =========================================================================
  // 4. UPDATE CURATION STATUS & DELETE UNUSED QUESTION
  // =========================================================================
  router.post('/questions/:id/status', async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id || '').trim();
      const { tenantId: rawTid, status } = req.body || {};
      if (!VALID_CURATION_STATUSES.has(String(status))) {
        return res.status(400).json({ success: false, error: 'Status kurasi soal tidak valid.' });
      }
      const ctx = await resolveAuthenticatedTenant(req, rawTid);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const caller = await resolveBankCaller(ctx.user.uid, ctx.user.email || '', ctx.tenantId);
      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT created_by FROM cbt_question_bank WHERE tenant_id = ? AND id = ? LIMIT 1`,
        [ctx.tenantId, id]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Butir soal tidak ditemukan.' });
      }
      if (!caller.canReviewAll && String(rows[0].created_by) !== ctx.user.uid) {
        return res.status(403).json({ success: false, error: 'Akses ditolak.' });
      }

      await pool.query(
        `UPDATE cbt_question_bank SET curation_status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?`,
        [String(status), Date.now(), ctx.tenantId, id]
      );
      invalidateCbtCache(ctx.tenantId);
      return res.json({ success: true, id, curationStatus: status });
    } catch (err) {
      console.error('[cbt/bank/questions/status] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memperbarui status soal.' });
    }
  });

  // Bulk assign TP / Module to existing questions (e.g. organizing legacy unlinked items into Library shelves)
  router.post('/questions/assign-tp', async (req: Request, res: Response) => {
    try {
      const { tenantId: rawTid, questionIds = [], tpId = null, tpText = '' } = req.body || {};
      const ctx = await resolveAuthenticatedTenant(req, rawTid);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const caller = await resolveBankCaller(ctx.user.uid, ctx.user.email || '', ctx.tenantId);
      if (!caller.isTeacher && !caller.canReviewAll) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }

      const cleanTpText = String(tpText || '').trim();
      const cleanTpId = tpId ? String(tpId).trim() : null;
      if (!cleanTpText) {
        return res.status(400).json({ success: false, error: 'Nama Modul / TP wajib diisi.' });
      }
      if (!Array.isArray(questionIds) || questionIds.length === 0) {
        return res.status(400).json({ success: false, error: 'Pilih minimal 1 soal untuk ditautkan.' });
      }

      const pool = getDbPool();
      const now = Date.now();
      let updatedCount = 0;

      for (const rawId of questionIds.slice(0, 200)) {
        const qid = String(rawId || '').trim();
        if (!qid) continue;
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT created_by FROM cbt_question_bank WHERE tenant_id = ? AND id = ? LIMIT 1`,
          [ctx.tenantId, qid]
        );
        if (rows.length === 0) continue;
        if (!caller.canReviewAll && String(rows[0].created_by) !== ctx.user.uid) continue;

        await pool.query(
          `UPDATE cbt_question_bank SET tp_id = ?, tp_text = ?, updated_at = ? WHERE tenant_id = ? AND id = ?`,
          [cleanTpId, cleanTpText, now, ctx.tenantId, qid]
        );
        updatedCount += 1;
      }

      invalidateCbtCache(ctx.tenantId);
      return res.json({ success: true, updatedCount });
    } catch (err) {
      console.error('[cbt/bank/questions/assign-tp] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menautkan modul/TP pada soal.' });
    }
  });

  router.delete('/questions/:id', async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id || '').trim();
      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const caller = await resolveBankCaller(ctx.user.uid, ctx.user.email || '', ctx.tenantId);
      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT created_by, usage_count FROM cbt_question_bank WHERE tenant_id = ? AND id = ? LIMIT 1`,
        [ctx.tenantId, id]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Butir soal tidak ditemukan.' });
      }
      if (!caller.canReviewAll && String(rows[0].created_by) !== ctx.user.uid) {
        return res.status(403).json({ success: false, error: 'Anda tidak berhak menghapus soal milik guru lain.' });
      }
      if (Number(rows[0].usage_count || 0) > 0) {
        return res.status(409).json({
          success: false,
          error: 'Soal yang sudah pernah diujikan tidak boleh dihapus demi integritas arsip. Ubah statusnya menjadi COOLDOWN atau GUGUR.',
        });
      }

      await pool.query(`DELETE FROM cbt_package_items WHERE tenant_id = ? AND question_id = ?`, [ctx.tenantId, id]);
      await pool.query(`DELETE FROM cbt_question_bank WHERE tenant_id = ? AND id = ?`, [ctx.tenantId, id]);
      invalidateCbtCache(ctx.tenantId);
      return res.json({ success: true, deletedId: id });
    } catch (err) {
      console.error('[cbt/bank/questions/delete] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menghapus butir soal.' });
    }
  });

  // =========================================================================
  // 5. PURE-BYOK AI QUESTION GENERATOR GROUNDED IN PROTA/PROMES TP
  // =========================================================================
  router.post('/ai-generate', async (req: Request, res: Response) => {
    try {
      const {
        tenantId: rawTid,
        subject = '',
        classLevel = 'X',
        phase = 'E',
        tpText = '',
        topicHint = '',
        questionType = 'pg',
        cognitiveLevel = 'MOTS',
        difficultyLevel = 'MEDIUM',
        count = 5,
      } = req.body || {};

      const ctx = await resolveAuthenticatedTenant(req, rawTid);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const caller = await resolveBankCaller(ctx.user.uid, ctx.user.email || '', ctx.tenantId);
      if (!caller.isTeacher && !caller.canReviewAll) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }

      const cleanSubject = String(subject || '').trim();
      if (!cleanSubject) {
        return res.status(400).json({ success: false, error: 'Mata pelajaran wajib dipilih.' });
      }
      const cleanTpText = String(tpText || '').trim();
      if (!cleanTpText) {
        return res.status(400).json({
          success: false,
          error:
            'Tujuan Pembelajaran (TP) / Nama Modul wajib diisi terlebih dahulu sebelum menghasilkan soal AI.',
        });
      }
      const safeType = (VALID_Q_TYPES.has(String(questionType)) ? String(questionType) : 'pg') as CbtQuestionType;
      const safeCog = (VALID_COG_LEVELS.has(String(cognitiveLevel)) ? String(cognitiveLevel) : 'MOTS') as CbtCognitiveLevel;
      const rawDiffUpper = String(difficultyLevel || 'MEDIUM').trim().toUpperCase();
      const safeDiffMode: CbtDifficultyLevel | 'MIXED' =
        rawDiffUpper === 'MIXED' ? 'MIXED' : normalizeDifficultyLevel(rawDiffUpper);
      const schemaDiffExample = safeDiffMode === 'MIXED' ? 'MEDIUM' : safeDiffMode;
      const safeCount = Math.max(1, Math.min(10, Number(count) || 5));
      const isStem = isScienceFormulaSubject(cleanSubject);
      const calibrationBlock = buildCognitiveDifficultyCalibrationRule(safeCog, safeDiffMode);

      const typeSchemaHint: Record<CbtQuestionType, string> = {
        pg: `{"questionType":"pg","cognitiveLevel":"${safeCog}","difficultyLevel":"${schemaDiffExample}","defaultWeight":2,"content":{"stimulusText":"opsional stimulus kontekstual","questionText":"pertanyaan","options":[{"id":"A","text":"..."},{"id":"B","text":"..."},{"id":"C","text":"..."},{"id":"D","text":"..."},{"id":"E","text":"..."}],"explanation":"pembahasan ringkas"},"answerKey":{"correctOptionId":"B"}}`,
        pgk: `{"questionType":"pgk","cognitiveLevel":"${safeCog}","difficultyLevel":"${schemaDiffExample}","defaultWeight":4,"content":{"stimulusText":"opsional","questionText":"Pilih semua pernyataan yang benar:","options":[{"id":"A","text":"..."},{"id":"B","text":"..."},{"id":"C","text":"..."},{"id":"D","text":"..."}],"explanation":"..."},"answerKey":{"correctOptionIds":["A","C"]}}`,
        bs: `{"questionType":"bs","cognitiveLevel":"${safeCog}","difficultyLevel":"${schemaDiffExample}","defaultWeight":3,"content":{"stimulusText":"opsional","questionText":"Tentukan Benar atau Salah untuk setiap pernyataan berikut:","statements":[{"id":"S1","statement":"..."},{"id":"S2","statement":"..."},{"id":"S3","statement":"..."}],"trueLabel":"Benar","falseLabel":"Salah","explanation":"..."},"answerKey":{"statementAnswers":{"S1":"Benar","S2":"Salah","S3":"Benar"}}}`,
        matching: `{"questionType":"matching","cognitiveLevel":"${safeCog}","difficultyLevel":"${schemaDiffExample}","defaultWeight":4,"content":{"questionText":"Pasangkan pernyataan di kolom kiri dengan jawaban tepat di kolom kanan:","premises":[{"id":"P1","text":"..."},{"id":"P2","text":"..."},{"id":"P3","text":"..."}],"responses":[{"id":"R1","text":"..."},{"id":"R2","text":"..."},{"id":"R3","text":"..."}],"explanation":"..."},"answerKey":{"correctPairs":{"P1":"R1","P2":"R2","P3":"R3"}}}`,
        short: `{"questionType":"short","cognitiveLevel":"${safeCog}","difficultyLevel":"${schemaDiffExample}","defaultWeight":2,"content":{"questionText":"pertanyaan isian singkat / numerik","placeholder":"Tulis jawaban singkat...","explanation":"..."},"answerKey":{"acceptedShortAnswers":["jawaban utama","variasi jawaban"]}}`,
        essay: `{"questionType":"essay","cognitiveLevel":"${safeCog}","difficultyLevel":"${schemaDiffExample}","defaultWeight":10,"content":{"stimulusText":"opsional studi kasus","questionText":"pertanyaan uraian","explanation":"..."},"answerKey":{"essaySampleAnswer":"contoh jawaban ideal lengkap","essayRubric":"rincian rubrik penskoran 0-10"}}`,
      };

      const prompt = `Anda adalah pakar asesmen Kurikulum Merdeka (PPA Revisi 2025 & standar AKM Pusmendik).
Buat tepat ${safeCount} butir soal CBT bermutu tinggi dalam Bahasa Indonesia baku (EYD V):
- Mata Pelajaran: ${cleanSubject}
- Kelas / Fase: Kelas ${classLevel} (Fase ${phase})
- Tujuan Pembelajaran (TP): ${cleanTpText}
- Catatan Topik Tambahan: ${topicHint || '-'}
- Tipe Soal: ${safeType}

MATRIKS KALIBRASI KOGNITIF × TINGKAT KESULITAN (WAJIB DIPATUHI):
${calibrationBlock}
${isStem ? '- WAJIB STEM KaTeX: Bungkus rumus matematika/fisika/kimia dengan $...$ (misal $\\frac{1}{2}$, $x^2 + 3x = 0$, $\\text{H}_2\\text{O}$). Gunakan double backslash pada JSON agar valid JSON.' : '- Hindari simbol matematika yang tidak relevan dengan disiplin ilmu ini.'}

Kembalikan HANYA JSON ARRAY murni berisi ${safeCount} objek dengan skema persis seperti contoh ini:
[${typeSchemaHint[safeType]}]`;

      const aiRes = await callTenantAI(req, {
        tenantId: ctx.tenantId,
        feature: 'cbt_question_generator',
        taskTier: 'reasoning',
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          responseMimeType: 'application/json',
          temperature: 0.35,
        },
        fallbackErrorMessage: 'Gagal menghasilkan draf soal dengan AI.',
      });

      if (!aiRes.ok) {
        return res.status(aiRes.status || 500).json({
          success: false,
          code: aiRes.code,
          error: aiRes.error,
        });
      }

      const rawText =
        typeof aiRes.response?.text === 'string'
          ? aiRes.response.text
          : String(aiRes.response?.candidates?.[0]?.content?.parts?.[0]?.text || '');
      const rawArr = extractJsonArrayLenient(rawText);
      if (!rawArr || rawArr.length === 0) {
        return res.status(502).json({
          success: false,
          error: 'Format keluaran AI belum valid JSON. Silakan klik Generate ulang.',
        });
      }

      const drafts = rawArr.slice(0, safeCount).map((item) => {
        const content = isStem
          ? (deepSanitizeScienceObject(item?.content || {}) as CbtQuestionContent)
          : ((item?.content || {}) as CbtQuestionContent);
        return {
          questionType: safeType,
          cognitiveLevel: safeCog,
          difficultyLevel:
            safeDiffMode === 'MIXED'
              ? normalizeDifficultyLevel(item?.difficultyLevel)
              : safeDiffMode,
          defaultWeight: Number(item?.defaultWeight) > 0 ? Number(item.defaultWeight) : safeType === 'essay' ? 10 : 2,
          content,
          answerKey: (item?.answerKey || {}) as CbtAnswerKey,
        };
      });

      return res.json({
        success: true,
        model: aiRes.model || 'gemini',
        drafts,
      });
    } catch (err) {
      console.error('[cbt/bank/ai-generate] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memanggil Generator Soal AI.' });
    }
  });

  // =========================================================================
  // 6. MULTI-PACKAGE STUDIO (Paket A / B / C) + 0-TOKEN EQUIVALENCE GUARD
  // =========================================================================
  async function loadSessionPackagesWithEquivalence(tenantId: string, sessionId: string) {
    const pool = getDbPool();
    const [pkgRows] = await pool.query<RowDataPacket[]>(
      `SELECT * FROM cbt_exam_packages WHERE tenant_id = ? AND session_id = ? ORDER BY package_code ASC`,
      [tenantId, sessionId]
    );
    const [piRows] = await pool.query<RowDataPacket[]>(
      `SELECT pi.*, qb.item_code, qb.version, qb.parent_item_id, qb.subject, qb.phase, qb.class_level,
              qb.tp_id, qb.tp_text, qb.question_type, qb.cognitive_level, qb.stimulus_group_id,
              qb.content_json, qb.answer_key_json, qb.default_weight, qb.curation_status,
              qb.usage_count, qb.last_used_at, qb.created_by, qb.created_by_name,
              qb.created_at AS q_created_at, qb.updated_at AS q_updated_at
       FROM cbt_package_items pi
       INNER JOIN cbt_question_bank qb ON qb.id = pi.question_id AND qb.tenant_id = pi.tenant_id
       WHERE pi.tenant_id = ? AND pi.package_id IN (SELECT id FROM cbt_exam_packages WHERE tenant_id = ? AND session_id = ?)
       ORDER BY pi.order_index ASC`,
      [tenantId, tenantId, sessionId]
    );

    const itemsByPkg = new Map<string, CbtPackageItemDetail[]>();
    for (const r of piRows) {
      const pid = String(r.package_id);
      if (!itemsByPkg.has(pid)) itemsByPkg.set(pid, []);
      const q = mapQuestionRow({
        ...r,
        id: r.question_id,
        created_at: r.q_created_at,
        updated_at: r.q_updated_at,
      } as RowDataPacket);
      const effWeight =
        r.weight_override !== null && r.weight_override !== undefined
          ? Number(r.weight_override)
          : q.defaultWeight;
      itemsByPkg.get(pid)!.push({
        packageItemId: String(r.id),
        packageId: pid,
        questionId: String(r.question_id),
        orderIndex: Number(r.order_index || 0),
        weightOverride: r.weight_override !== null && r.weight_override !== undefined ? Number(r.weight_override) : null,
        effectiveWeight: effWeight,
        question: q,
      });
    }

    const packages = pkgRows.map((pr) => {
      const pid = String(pr.id);
      const items = itemsByPkg.get(pid) || [];
      return {
        id: pid,
        tenantId: String(pr.tenant_id),
        sessionId: String(pr.session_id),
        packageCode: String(pr.package_code || 'A'),
        title: String(pr.title || 'Paket A'),
        subject: String(pr.subject || ''),
        targetClass: String(pr.target_class || ''),
        totalWeight: Number(pr.total_weight || 0),
        questionCount: items.length,
        equivalenceStatus: (String(pr.equivalence_status) === 'MISMATCH' ? 'MISMATCH' : 'VALID') as 'VALID' | 'MISMATCH',
        items,
      };
    });

    const equivalence = evaluatePackageEquivalence(
      packages.map((p) => ({
        packageId: p.id,
        packageCode: p.packageCode,
        title: p.title,
        items: p.items,
      }))
    );

    return { packages, equivalence };
  }

  router.get('/packages/:sessionId', async (req: Request, res: Response) => {
    try {
      const sessionId = String(req.params.sessionId || '').trim();
      const ctx = await resolveAuthenticatedTenant(req, req.query.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const caller = await resolveBankCaller(ctx.user.uid, ctx.user.email || '', ctx.tenantId);
      if (!caller.isTeacher && !caller.canReviewAll) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }
      const data = await loadSessionPackagesWithEquivalence(ctx.tenantId, sessionId);
      return res.json({ success: true, ...data });
    } catch (err) {
      console.error('[cbt/bank/packages/get] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memuat Multi-Paket CBT.' });
    }
  });

  router.post('/packages/:sessionId/add-package', async (req: Request, res: Response) => {
    try {
      const sessionId = String(req.params.sessionId || '').trim();
      const ctx = await resolveAuthenticatedTenant(req, req.body?.tenantId);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const caller = await resolveBankCaller(ctx.user.uid, ctx.user.email || '', ctx.tenantId);
      if (!caller.isTeacher && !caller.canReviewAll) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }

      const pool = getDbPool();
      const [sessRows] = await pool.query<RowDataPacket[]>(
        `SELECT subject, class_scope FROM cbt_exam_sessions WHERE tenant_id = ? AND id = ? LIMIT 1`,
        [ctx.tenantId, sessionId]
      );
      if (sessRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Sesi CBT tidak ditemukan.' });
      }
      const [existing] = await pool.query<RowDataPacket[]>(
        `SELECT package_code FROM cbt_exam_packages WHERE tenant_id = ? AND session_id = ? ORDER BY package_code ASC`,
        [ctx.tenantId, sessionId]
      );
      const used = new Set(existing.map((r) => String(r.package_code)));
      const nextCode = ['A', 'B', 'C', 'D', 'E'].find((c) => !used.has(c));
      if (!nextCode) {
        return res.status(400).json({ success: false, error: 'Maksimal 5 paket setara (A–E) per sesi.' });
      }

      const now = Date.now();
      const pkgId = `cbtpkg_${sessionId.slice(-12)}_${nextCode}_${crypto.randomBytes(2).toString('hex')}`;
      await pool.query(
        `INSERT INTO cbt_exam_packages (
          id, tenant_id, session_id, package_code, title, subject, target_class,
          total_weight, question_count, equivalence_status, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'MISMATCH', ?, ?, ?)`,
        [
          pkgId,
          ctx.tenantId,
          sessionId,
          nextCode,
          `Paket ${nextCode}`,
          String(sessRows[0].subject || ''),
          String(sessRows[0].class_scope || ''),
          ctx.user.uid,
          now,
          now,
        ]
      );

      invalidateCbtCache(ctx.tenantId);
      const data = await loadSessionPackagesWithEquivalence(ctx.tenantId, sessionId);
      return res.json({ success: true, createdPackageCode: nextCode, ...data });
    } catch (err) {
      console.error('[cbt/bank/packages/add] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menambahkan paket baru.' });
    }
  });

  router.post('/packages/:sessionId/save-items', async (req: Request, res: Response) => {
    try {
      const sessionId = String(req.params.sessionId || '').trim();
      const { tenantId: rawTid, packageId, items = [] } = req.body || {};
      const ctx = await resolveAuthenticatedTenant(req, rawTid);
      if (!ctx.ok || !ctx.tenantId || !ctx.user) {
        return res.status(ctx.status || 401).json({ success: false, error: ctx.error || 'Autentikasi diperlukan.' });
      }
      const caller = await resolveBankCaller(ctx.user.uid, ctx.user.email || '', ctx.tenantId);
      if (!caller.isTeacher && !caller.canReviewAll) {
        return res.status(403).json({ success: false, error: 'Akses ditolak (RBAC).' });
      }
      if (!packageId || !Array.isArray(items)) {
        return res.status(400).json({ success: false, error: 'packageId dan daftar items wajib diisi.' });
      }

      const pool = getDbPool();
      const [pkgCheck] = await pool.query<RowDataPacket[]>(
        `SELECT id FROM cbt_exam_packages WHERE tenant_id = ? AND session_id = ? AND id = ? LIMIT 1`,
        [ctx.tenantId, sessionId, String(packageId)]
      );
      if (pkgCheck.length === 0) {
        return res.status(404).json({ success: false, error: 'Paket ujian tidak ditemukan pada sesi ini.' });
      }

      const now = Date.now();
      await pool.query(
        `DELETE FROM cbt_package_items WHERE tenant_id = ? AND package_id = ?`,
        [ctx.tenantId, String(packageId)]
      );

      const seenQ = new Set<string>();
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const qId = String(it?.questionId || '').trim();
        if (!qId || seenQ.has(qId)) continue;
        seenQ.add(qId);
        const wOver =
          it?.weightOverride !== null && it?.weightOverride !== undefined && it?.weightOverride !== ''
            ? Math.max(0.5, Number(it.weightOverride))
            : null;
        const piId = `cbtpi_${now}_${i}_${crypto.randomBytes(2).toString('hex')}`;
        await pool.query(
          `INSERT INTO cbt_package_items (id, tenant_id, package_id, question_id, order_index, weight_override, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [piId, ctx.tenantId, String(packageId), qId, i + 1, wOver, now]
        );
      }

      // Recompute weights & Equivalence Guard across ALL sibling packages in this session
      const data = await loadSessionPackagesWithEquivalence(ctx.tenantId, sessionId);
      for (const summary of data.equivalence.packages) {
        const eqStatus =
          summary.weightMatchesReference && summary.questionCount > 0 ? 'VALID' : 'MISMATCH';
        await pool.query(
          `UPDATE cbt_exam_packages
           SET question_count = ?, total_weight = ?, equivalence_status = ?, updated_at = ?
           WHERE tenant_id = ? AND id = ?`,
          [summary.questionCount, summary.totalWeight, eqStatus, now, ctx.tenantId, summary.packageId]
        );
      }

      invalidateCbtCache(ctx.tenantId);
      const fresh = await loadSessionPackagesWithEquivalence(ctx.tenantId, sessionId);
      return res.json({ success: true, ...fresh });
    } catch (err) {
      console.error('[cbt/bank/packages/save-items] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal menyimpan komposisi soal paket.' });
    }
  });

  return router;
}
