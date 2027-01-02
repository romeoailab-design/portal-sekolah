import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAccountDisabledStatus,
  isDangerousObjectKey,
  isMembershipActiveStatus,
  resolveConfiguredSecret,
  collectNormalizedRolesFromDoc,
} from './securityContext';
import { isUploadExtensionAllowed, canUserDeleteStoragePath } from './storageApi';
import { sanitizePushDeepLink } from './pushService';
import { sanitizeScienceText } from './scienceTextSanitizer';
import { evaluatePpdbCallerAccess } from './ppdbApi';
import { validatePrincipalRoleMutation, normalizeRoleList } from '../src/foundation/security/executiveRbac';

test('resolveConfiguredSecret fails closed in production when unset or placeholder', () => {
  assert.throws(
    () => resolveConfiguredSecret(['JWT_SECRET'], 'JWT_SECRET', { NODE_ENV: 'production' }),
    /FATAL/
  );
  assert.throws(
    () =>
      resolveConfiguredSecret(['JWT_SECRET'], 'JWT_SECRET', {
        NODE_ENV: 'production',
        JWT_SECRET: 'dev-portal-sekolah-jwt-secret-change-me',
      }),
    /FATAL/
  );
  assert.equal(
    resolveConfiguredSecret(['JWT_SECRET'], 'JWT_SECRET', {
      NODE_ENV: 'production',
      JWT_SECRET: 'real-strong-secret-1234567890',
    }),
    'real-strong-secret-1234567890'
  );
  const devSecret = resolveConfiguredSecret(['NON_EXISTENT_TEST_SECRET'], 'TEST', {
    NODE_ENV: 'development',
  });
  assert.ok(devSecret.length >= 32);
  assert.notEqual(devSecret, 'dev-portal-sekolah-jwt-secret-change-me');
});

test('isDangerousObjectKey blocks prototype pollution keys and nested segments', () => {
  assert.equal(isDangerousObjectKey('__proto__'), true);
  assert.equal(isDangerousObjectKey('constructor'), true);
  assert.equal(isDangerousObjectKey('prototype'), true);
  assert.equal(isDangerousObjectKey('__proto__.isPlatformAdmin'), true);
  assert.equal(isDangerousObjectKey('a.constructor.prototype.polluted'), true);
  assert.equal(isDangerousObjectKey('profile.displayName'), false);
  assert.equal(isDangerousObjectKey('roles'), false);
});

test('account & membership status helpers enforce case-insensitive suspension/revocation', () => {
  for (const s of ['suspended', 'SUSPENDED', 'blocked', 'DISABLED', 'Revoked', 'inactive', 'withdrawn']) {
    assert.equal(isAccountDisabledStatus(s), true, `Expected disabled for ${s}`);
    assert.equal(isMembershipActiveStatus(s), false, `Expected inactive membership for ${s}`);
  }
  assert.equal(isAccountDisabledStatus('active'), false);
  assert.equal(isAccountDisabledStatus(''), false);
  assert.equal(isMembershipActiveStatus('ACTIVE'), true);
  assert.equal(isMembershipActiveStatus('active'), true);
  assert.equal(isMembershipActiveStatus(''), true);
});

test('validatePrincipalRoleMutation blocks case/trailing-space UID bypass and roles array injection', () => {
  const prev = normalizeRoleList('super_admin', [], []);
  const next = normalizeRoleList('super_admin', [], ['Admin ']);
  const res = validatePrincipalRoleMutation({
    actorUid: 'user_abc',
    actorRoles: ['super_admin'],
    targetUid: 'USER_ABC ',
    prevTargetRoles: prev,
    nextTargetRoles: next,
  });
  assert.equal(res.allowed, false);

  const roles = collectNormalizedRolesFromDoc({
    role: 'teacher',
    roles: ['Platform_Admin '],
    isPlatformAdmin: true,
  });
  assert.ok(roles.includes('platform_admin'));
});

test('evaluatePpdbCallerAccess blocks suspended user even with active membership and revoked membership even with active profile', () => {
  const suspendedWithActiveMem = evaluatePpdbCallerAccess({
    targetTenantId: 'school-a',
    userUid: 'u1',
    userEmail: 'u1@school.id',
    userDoc: { role: 'tu', tenantId: 'school-a', status: 'disabled' },
    memberships: [{ userId: 'u1', tenantId: 'school-a', roles: ['tu'], status: 'ACTIVE' }],
  });
  assert.equal(suspendedWithActiveMem.ok, false);

  const activeUserWithRevokedMem = evaluatePpdbCallerAccess({
    targetTenantId: 'school-a',
    userUid: 'u2',
    userEmail: 'u2@school.id',
    userDoc: { role: 'tu', tenantId: 'school-a', status: 'active' },
    memberships: [{ userId: 'u2', tenantId: 'school-a', roles: ['tu'], status: 'REVOKED' }],
  });
  assert.equal(activeUserWithRevokedMem.ok, false);
});

test('storageApi blocks index.html upload and cross-tenant staff file deletion', () => {
  assert.equal(isUploadExtensionAllowed('index.html', true, 'teacher-docs/u1/index.html').ok, false);
  assert.equal(isUploadExtensionAllowed('INDEX.HTM', true, 'rpp-archives/u1/INDEX.HTM').ok, false);
  assert.equal(isUploadExtensionAllowed('rpp_matematika.html', true, 'rpp-archives/u1/rpp_matematika.html').ok, true);

  assert.equal(
    canUserDeleteStoragePath('ppdb/school-b/kk_123.jpg', 'admin-a', true, {
      isPlatformStaff: false,
      authorizedTenantIds: new Set(['school-a']),
    }),
    false
  );
  assert.equal(
    canUserDeleteStoragePath('ppdb/school-a/kk_123.jpg', 'admin-a', true, {
      isPlatformStaff: false,
      authorizedTenantIds: new Set(['school-a']),
    }),
    true
  );
});

test('sanitizePushDeepLink blocks /api/*, /uploads/*, and protocol-relative injection while allowing SPA paths', () => {
  assert.equal(sanitizePushDeepLink('/app'), '/app');
  assert.equal(sanitizePushDeepLink('/app?tab=surat'), '/app?tab=surat');
  assert.equal(sanitizePushDeepLink('/ujian'), '/ujian');
  assert.equal(sanitizePushDeepLink('/api/auth/mobile-handoff/redeem?code=abc'), '/app');
  assert.equal(sanitizePushDeepLink('/uploads/teacher-docs/x.html'), '/app');
  assert.equal(sanitizePushDeepLink('//evil.com/phish'), '/app');
});

test('sanitizeScienceText executes in linear time without ReDoS on adversarial whitespace input', () => {
  const payload = `$${' '.repeat(25000)}x`;
  const start = Date.now();
  sanitizeScienceText(payload);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 200, `Expected < 200ms, took ${elapsed}ms`);
});
