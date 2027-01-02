import crypto from 'crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { getDbPool } from './db';

/**
 * Centralized Multi-Tenant Security Context & Fail-Closed Secret Helpers.
 *
 * Enforces:
 * 1. Account suspension / disabled / revoked status checks (users.status + case-insensitive tenant_memberships.status)
 * 2. JWT revocation on password change (auth_users.password_updated_at vs session.iat)
 * 3. Per-tenant role scoping (users.role/additionalRoles/roles only apply to profile.tenantId; memberships only apply to m.tenantId)
 * 4. Strict tenant membership validation (no cross-tenant spoofing, no `'default'` wildcard leakage)
 * 5. Fail-closed secret loading in production (no hardcoded fallback secrets)
 * 6. Prototype pollution key guards for nested object mutations
 */

export const PLATFORM_ROLE_SET = new Set<string>([
  'platform_admin',
  'platform_engineer',
  'platform_support',
  'platform_finance',
  'platform_owner',
]);

export const PLATFORM_ADMIN_ROLE_SET = new Set<string>([
  'platform_admin',
  'platform_engineer',
]);

export const DISABLED_ACCOUNT_STATUS_SET = new Set<string>([
  'suspended',
  'blocked',
  'disabled',
  'revoked',
  'inactive',
  'deleted',
  'withdrawn',
]);

export const DANGEROUS_OBJECT_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

const KNOWN_INSECURE_SECRET_PLACEHOLDERS = new Set<string>([
  'dev-portal-sekolah-jwt-secret-change-me',
  'eduos_local_dev_secret_change_me',
  'changeme',
  'secret',
]);

const EPHEMERAL_DEV_SECRETS = new Map<string, string>();

export function normalizeRoleToken(raw: unknown): string {
  return String(raw || '').trim().toLowerCase();
}

export function isPlatformRole(raw: unknown): boolean {
  return PLATFORM_ROLE_SET.has(normalizeRoleToken(raw));
}

export function isAccountDisabledStatus(status: unknown): boolean {
  const norm = String(status || '').trim().toLowerCase();
  return norm.length > 0 && DISABLED_ACCOUNT_STATUS_SET.has(norm);
}

export function isMembershipActiveStatus(status: unknown): boolean {
  const norm = String(status || '').trim().toLowerCase();
  if (!norm) return true;
  if (norm === 'active') return true;
  return false;
}

export function isDangerousObjectKey(key: string): boolean {
  const raw = String(key || '');
  if (DANGEROUS_OBJECT_KEYS.has(raw)) return true;
  if (raw.includes('.')) {
    return raw.split('.').some((part) => DANGEROUS_OBJECT_KEYS.has(part));
  }
  return false;
}

export function sanitizeStrictTenantId(raw: unknown): string {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_\-]/g, '')
    .slice(0, 120);
}

/**
 * Returns a configured cryptographic secret from environment variables.
 * - In production (`NODE_ENV === 'production'`), fails closed (throws) when unset or set to a known dev placeholder.
 * - In non-production, generates an ephemeral per-process random 256-bit secret when unset (never a hardcoded static literal).
 */
export function resolveConfiguredSecret(
  envNames: readonly string[],
  label: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  for (const name of envNames) {
    const val = String(env[name] || '').trim();
    if (val && !KNOWN_INSECURE_SECRET_PLACEHOLDERS.has(val)) {
      return val;
    }
  }

  if (env.NODE_ENV === 'production') {
    throw new Error(
      `[security] FATAL: ${label} (${envNames.join(' atau ')}) wajib disetel pada environment production.`
    );
  }

  const cacheKey = `${label}:${envNames.join(',')}`;
  let ephemeral = EPHEMERAL_DEV_SECRETS.get(cacheKey);
  if (!ephemeral) {
    ephemeral = crypto.randomBytes(32).toString('hex');
    EPHEMERAL_DEV_SECRETS.set(cacheKey, ephemeral);
    console.warn(
      `[security] ${label} tidak disetel di mode non-production; menggunakan secret acak sementara per-proses.`
    );
  }
  return ephemeral;
}

export function collectNormalizedRolesFromDoc(doc: Record<string, any> | null | undefined): string[] {
  if (!doc || typeof doc !== 'object') return [];
  const out = new Set<string>();
  const addOne = (r: unknown) => {
    const n = normalizeRoleToken(r);
    if (n) out.add(n);
  };
  if (doc.role) addOne(doc.role);
  if (Array.isArray(doc.additionalRoles)) doc.additionalRoles.forEach(addOne);
  if (Array.isArray(doc.roles)) doc.roles.forEach(addOne);
  if (doc.isPlatformAdmin === true) out.add('platform_admin');
  return Array.from(out);
}

export interface BasicSessionInfo {
  uid: string;
  email: string;
  displayName?: string;
  iat?: number;
}

export interface VerifiedCallerSecurityContext {
  ok: boolean;
  status?: number;
  code?: string;
  error?: string;
  uid: string;
  email: string;
  displayName: string;
  profile: Record<string, any> | null;
  profileTenantId: string;
  tenantId: string;
  authorizedTenantIds: Set<string>;
  rolesByTenant: Map<string, Set<string>>;
  /** Roles scoped STRICTLY to the resolved `tenantId` (plus verified platform roles if platform staff). */
  roles: Set<string>;
  /** All active roles across caller's authorized tenants (only for inspecting membership list, NOT for authorizing writes on another tenant). */
  allAuthorizedRoles: Set<string>;
  isPlatformStaff: boolean;
  /** Zero-Trust: true ONLY when caller explicitly holds `admin` or `principal` in the resolved `tenantId`. */
  isPrincipal: boolean;
  isSuperAdmin: boolean;
  isSchoolAdmin: boolean;
  isCurriculumManager: boolean;
  isTeacher: boolean;
  isTu: boolean;
  isBendahara: boolean;
  isAdmissionStaff: boolean;
  isStudent: boolean;
  isParent: boolean;
}

function makeDeniedContext(
  session: BasicSessionInfo,
  status: number,
  code: string,
  error: string
): VerifiedCallerSecurityContext {
  return {
    ok: false,
    status,
    code,
    error,
    uid: session.uid,
    email: session.email,
    displayName: session.displayName || '',
    profile: null,
    profileTenantId: '',
    tenantId: '',
    authorizedTenantIds: new Set(),
    rolesByTenant: new Map(),
    roles: new Set(),
    allAuthorizedRoles: new Set(),
    isPlatformStaff: false,
    isPrincipal: false,
    isSuperAdmin: false,
    isSchoolAdmin: false,
    isCurriculumManager: false,
    isTeacher: false,
    isTu: false,
    isBendahara: false,
    isAdmissionStaff: false,
    isStudent: false,
    isParent: false,
  };
}

/**
 * Resolves and verifies an authenticated caller's account status, session revocation,
 * authorized tenants, and per-tenant roles.
 *
 * Options:
 * - `requestedTenantId`: explicit tenantId from request query/body (optional).
 * - `requireTenant`: if true (default), rejects callers without any verified tenant (unless platform staff with explicit tenant).
 * - `allowPlatformCrossTenant`: if true (default), platform_admin / platform_engineer may select any tenantId.
 */
export async function resolveVerifiedCallerContext(
  session: BasicSessionInfo,
  options: {
    poolOrConn?: { query: Function };
    requestedTenantId?: unknown;
    requireTenant?: boolean;
    allowPlatformCrossTenant?: boolean;
  } = {}
): Promise<VerifiedCallerSecurityContext> {
  const poolOrConn = options.poolOrConn || getDbPool();
  const requireTenant = options.requireTenant !== false;
  const allowPlatformCrossTenant = options.allowPlatformCrossTenant !== false;
  const normEmail = String(session.email || '').trim().toLowerCase();

  // 1. Load user profile & auth_users password_updated_at in parallel
  const [[userRows], [authRows], [memRows]] = (await Promise.all([
    poolOrConn.query(
      `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'users' AND doc_id = ? LIMIT 1`,
      [session.uid]
    ),
    poolOrConn.query(
      `SELECT password_updated_at FROM auth_users WHERE uid = ? LIMIT 1`,
      [session.uid]
    ),
    poolOrConn.query(
      `SELECT tenant_id, data FROM app_documents WHERE collection_path = 'tenant_memberships'`
    ),
  ])) as [[RowDataPacket[], any], [RowDataPacket[], any], [RowDataPacket[], any]];

  // 2. Enforce JWT revocation after password reset / change (5s clock grace)
  if (typeof session.iat === 'number' && session.iat > 0 && authRows.length > 0) {
    const pwdUpdatedAt = Number(authRows[0].password_updated_at || 0);
    if (pwdUpdatedAt > 0 && pwdUpdatedAt > session.iat * 1000 + 5000) {
      return makeDeniedContext(
        session,
        401,
        'SESSION_REVOKED',
        'Sesi Anda telah kedaluwarsa karena password diubah. Silakan masuk kembali.'
      );
    }
  }

  let profile: Record<string, any> | null = null;
  let profileTenantId = '';
  if (userRows.length > 0) {
    try {
      profile = JSON.parse(userRows[0].data);
      profileTenantId = sanitizeStrictTenantId(profile?.tenantId || userRows[0].tenant_id || '');
    } catch {
      profile = null;
    }
  }

  // 3. Enforce account suspension / disabled / revoked status
  if (profile && isAccountDisabledStatus(profile.status)) {
    return makeDeniedContext(
      session,
      403,
      'ACCOUNT_SUSPENDED',
      'Akun Anda sedang dinonaktifkan atau ditangguhkan. Silakan hubungi Admin Sekolah.'
    );
  }

  const rolesByTenant = new Map<string, Set<string>>();
  const allAuthorizedRoles = new Set<string>();
  const platformRoles = new Set<string>();

  const addTenantRole = (tId: string, roleToken: string) => {
    const cleanRole = normalizeRoleToken(roleToken);
    if (!cleanRole) return;
    allAuthorizedRoles.add(cleanRole);
    if (PLATFORM_ADMIN_ROLE_SET.has(cleanRole)) {
      platformRoles.add(cleanRole);
    }
    if (!tId) return;
    let set = rolesByTenant.get(tId);
    if (!set) {
      set = new Set<string>();
      rolesByTenant.set(tId, set);
    }
    set.add(cleanRole);
  };

  // Profile roles apply ONLY to profile's own home tenant (except platform roles)
  if (profile) {
    const profileRoles = collectNormalizedRolesFromDoc(profile);
    for (const r of profileRoles) {
      if (PLATFORM_ADMIN_ROLE_SET.has(r)) {
        platformRoles.add(r);
        allAuthorizedRoles.add(r);
      }
      if (profileTenantId) {
        addTenantRole(profileTenantId, r);
      } else {
        allAuthorizedRoles.add(r);
      }
    }
  }

  // Track whether this user has any explicit memberships in tenant_memberships
  let hasAnyMembershipForUser = false;
  let hasDisabledMembershipForRequestedTenant = false;
  const rawReqTenant = sanitizeStrictTenantId(options.requestedTenantId);

  for (const row of memRows) {
    try {
      const m = JSON.parse(row.data);
      const memUid = String(m.userId || '').trim();
      const memEmail = String(m.email || '').trim().toLowerCase();
      // Match strictly by uid; only fall back to email when membership has no userId bound yet
      const matchesUser =
        (memUid.length > 0 && memUid === session.uid) ||
        (memUid.length === 0 && normEmail.length > 0 && memEmail === normEmail);
      if (!matchesUser) continue;

      hasAnyMembershipForUser = true;
      const mTenantId = sanitizeStrictTenantId(m.tenantId || row.tenant_id || '');
      if (!isMembershipActiveStatus(m.status)) {
        if (rawReqTenant && mTenantId === rawReqTenant) {
          hasDisabledMembershipForRequestedTenant = true;
        }
        // If the user's home tenant membership is explicitly suspended/disabled, strip profile roles for that tenant!
        if (mTenantId && mTenantId === profileTenantId) {
          rolesByTenant.delete(mTenantId);
        }
        continue;
      }

      if (!mTenantId) continue;
      const mRoles = collectNormalizedRolesFromDoc(m);
      if (mRoles.length === 0) {
        // Ensure membership tenant is still recorded as authorized
        if (!rolesByTenant.has(mTenantId)) rolesByTenant.set(mTenantId, new Set<string>());
      } else {
        for (const r of mRoles) {
          addTenantRole(mTenantId, r);
        }
      }
    } catch {
      // ignore malformed membership row
    }
  }

  const isPlatformStaff = platformRoles.size > 0;
  const authorizedTenantIds = new Set<string>(rolesByTenant.keys());

  // Resolve requestedTenantId safely (never allow 'default' to act as a cross-tenant wildcard!)
  let resolvedTenantId = '';
  if (rawReqTenant && rawReqTenant !== 'default') {
    if (authorizedTenantIds.has(rawReqTenant)) {
      resolvedTenantId = rawReqTenant;
    } else if (isPlatformStaff && allowPlatformCrossTenant) {
      resolvedTenantId = rawReqTenant;
    } else {
      return makeDeniedContext(
        session,
        403,
        hasDisabledMembershipForRequestedTenant ? 'MEMBERSHIP_SUSPENDED' : 'TENANT_ACCESS_DENIED',
        hasDisabledMembershipForRequestedTenant
          ? 'Keanggotaan Anda pada sekolah ini sedang dinonaktifkan.'
          : 'Akses ditolak: Anda tidak terdaftar sebagai anggota aktif sekolah ini.'
      );
    }
  } else if (rawReqTenant === 'default') {
    // Legacy client passed 'default': resolve strictly to caller's own verified tenant (or 'default' if that IS their tenant)
    if (authorizedTenantIds.has('default')) {
      resolvedTenantId = 'default';
    } else if (profileTenantId && authorizedTenantIds.has(profileTenantId)) {
      resolvedTenantId = profileTenantId;
    } else if (authorizedTenantIds.size > 0) {
      resolvedTenantId = Array.from(authorizedTenantIds)[0];
    } else if (isPlatformStaff) {
      resolvedTenantId = 'default';
    }
  } else {
    // No explicit tenantId requested: use home tenant or first active membership
    if (profileTenantId && authorizedTenantIds.has(profileTenantId)) {
      resolvedTenantId = profileTenantId;
    } else if (authorizedTenantIds.size > 0) {
      resolvedTenantId = Array.from(authorizedTenantIds)[0];
    }
  }

  if (requireTenant && !resolvedTenantId && !isPlatformStaff) {
    return makeDeniedContext(
      session,
      403,
      hasAnyMembershipForUser ? 'MEMBERSHIP_SUSPENDED' : 'TENANT_ACCESS_DENIED',
      'Akses ditolak: Akun Anda belum terdaftar aktif pada sekolah mana pun.'
    );
  }

  // Scoped roles ONLY for resolvedTenantId
  const scopedRoles = new Set<string>(rolesByTenant.get(resolvedTenantId) || []);
  for (const pr of platformRoles) {
    scopedRoles.add(pr);
  }

  // Zero-Trust Separation of Duties: ONLY explicit `admin` or `principal` in this tenant is Principal
  const isPrincipal = scopedRoles.has('admin') || scopedRoles.has('principal');
  const isSuperAdmin = scopedRoles.has('super_admin') || scopedRoles.has('school_admin');
  const isSchoolAdmin = isPlatformStaff || isPrincipal || isSuperAdmin;
  const isCurriculumManager = isSchoolAdmin || scopedRoles.has('curriculum');
  const isTeacher = isCurriculumManager || scopedRoles.has('teacher') || scopedRoles.has('homeroom');
  const isTu = isSchoolAdmin || scopedRoles.has('tu');
  const isBendahara = isSchoolAdmin || scopedRoles.has('bendahara');
  const isAdmissionStaff = isSchoolAdmin || isTu || scopedRoles.has('admission_staff');
  const isStudent = scopedRoles.has('student');
  const isParent = scopedRoles.has('parent');

  return {
    ok: true,
    uid: session.uid,
    email: normEmail,
    displayName: String(profile?.name || profile?.displayName || session.displayName || normEmail),
    profile,
    profileTenantId,
    tenantId: resolvedTenantId,
    authorizedTenantIds,
    rolesByTenant,
    roles: scopedRoles,
    allAuthorizedRoles,
    isPlatformStaff,
    isPrincipal,
    isSuperAdmin,
    isSchoolAdmin,
    isCurriculumManager,
    isTeacher,
    isTu,
    isBendahara,
    isAdmissionStaff,
    isStudent,
    isParent,
  };
}
