import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getContextualGuides,
  searchRoleGuides,
  shouldHideTutorForPath,
} from './tutorEngine';
import { EDUOS_HELP_CATALOG } from './eduosHelpCatalog';

describe('EduOS Lapis-1 Contextual Tutor Engine', () => {
  it('scopes contextual guides strictly to active role and prioritizes current tab', () => {
    const res = getContextualGuides('admin', 'incoming');
    assert.ok(res.allRoleGuides.length >= 4);
    assert.ok(res.allRoleGuides.every((g) => g.role === 'admin'));
    assert.equal(res.currentTabGuides.length, 1);
    assert.equal(res.currentTabGuides[0].id, 'admin-incoming-disposition');
    assert.ok(res.otherRoleGuides.every((g) => g.tabId !== 'incoming'));
  });

  it('finds LJK studio guide for teacher when searching "ljk" or "grid"', () => {
    const hits = searchRoleGuides('teacher', 'cetak ljk', 'absensi');
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].item.id, 'teacher-ljk-studio');
    assert.equal(hits[0].item.tabId, 'tools');
  });

  it('finds camera + AI incoming mail guide for TU when searching "foto surat"', () => {
    const hits = searchRoleGuides('tu', 'foto kamera surat masuk', 'overview');
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].item.id, 'tu-incoming-camera-ai');
    assert.equal(hits[0].item.tabId, 'incoming');
  });

  it('never leaks guides from other roles during search', () => {
    const studentHits = searchRoleGuides('student', 'disposisi sk e-sign');
    assert.equal(studentHits.length, 0);
  });

  it('hides tutor launcher on CBT/exam and login/verify routes', () => {
    assert.equal(shouldHideTutorForPath('/cbt/session/123'), true);
    assert.equal(shouldHideTutorForPath('/login'), true);
    assert.equal(shouldHideTutorForPath('/verify/abc'), true);
    assert.equal(shouldHideTutorForPath('/app'), false);
    assert.equal(shouldHideTutorForPath('/app/dashboard'), false);
  });

  it('keeps catalog IDs unique across all roles', () => {
    const ids = EDUOS_HELP_CATALOG.map((g) => g.id);
    assert.equal(new Set(ids).size, ids.length);
  });
});
