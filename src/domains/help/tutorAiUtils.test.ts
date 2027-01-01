import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TUTOR_AI_DAILY_LIMIT,
  buildCompactRoleKnowledgeForAi,
  checkTutorDailyQuota,
  getWibDayKey,
  recordTutorDailyQuotaUse,
  type TutorQuotaBucket,
} from './tutorAiUtils';

describe('EduOS Lapis-3 AI Tutor Utils & Rate Limiting', () => {
  it('builds strictly role-scoped compact context and valid tab/guide allowlists', () => {
    const ctx = buildCompactRoleKnowledgeForAi('teacher', 'tools');
    assert.equal(ctx.roleLabel, 'Guru');
    assert.ok(ctx.allowedTabIds.includes('tools'));
    assert.ok(ctx.allowedGuideIds.includes('teacher-ljk-studio'));
    assert.ok(ctx.contextText.includes('[HALAMAN AKTIF]'));
    // Must never include Principal-only or TU-only guide IDs
    assert.ok(!ctx.allowedGuideIds.includes('admin-legal-sk'));
    assert.ok(!ctx.allowedGuideIds.includes('tu-incoming-camera-ai'));
  });

  it('enforces daily WIB quota and resets cleanly on the next WIB day', () => {
    const buckets = new Map<string, TutorQuotaBucket>();
    const day1 = Date.UTC(2027, 0, 1, 10, 0, 0); // 17:00 WIB Jan 1
    const day2 = Date.UTC(2027, 0, 1, 17, 5, 0); // 00:05 WIB Jan 2

    assert.equal(getWibDayKey(day1), '2027-01-01');
    assert.equal(getWibDayKey(day2), '2027-01-02');

    const limit = 3;
    for (let i = 0; i < limit; i++) {
      const check = checkTutorDailyQuota(buckets, 'u1:t1', limit, day1);
      assert.equal(check.allowed, true);
      recordTutorDailyQuotaUse(buckets, 'u1:t1', limit, day1);
    }

    const blocked = checkTutorDailyQuota(buckets, 'u1:t1', limit, day1);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.remaining, 0);
    assert.equal(blocked.used, 3);

    // Next WIB day resets automatically
    const resetCheck = checkTutorDailyQuota(buckets, 'u1:t1', limit, day2);
    assert.equal(resetCheck.allowed, true);
    assert.equal(resetCheck.used, 0);
    assert.equal(resetCheck.remaining, limit);
  });

  it('keeps default daily limit conservative to protect school BYOK AI quota', () => {
    assert.ok(TUTOR_AI_DAILY_LIMIT >= 5 && TUTOR_AI_DAILY_LIMIT <= 20);
  });
});
