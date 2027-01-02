import { comparePersonName } from '../../lib/sortUtils';

export type PublicStaffCategory = 'pimpinan' | 'guru' | 'staf';

export interface PublicStaffDirectoryItem {
  id: string;
  name: string;
  photoUrl: string;
  roleLabel: string;
  category: PublicStaffCategory;
  specialization: string;
  education: string;
  bio: string;
  sortRank: number;
}

const PUBLIC_STAFF_ROLE_CONFIG: Record<
  string,
  { label: string; category: PublicStaffCategory; rank: number }
> = {
  admin: { label: 'Kepala Sekolah', category: 'pimpinan', rank: 1 },
  curriculum: { label: 'Waka Kurikulum', category: 'pimpinan', rank: 2 },
  teacher: { label: 'Guru Mata Pelajaran', category: 'guru', rank: 3 },
  tu: { label: 'Tata Usaha', category: 'staf', rank: 4 },
  bendahara: { label: 'Bendahara Sekolah', category: 'staf', rank: 5 },
  admission_staff: { label: 'Panitia PPDB', category: 'staf', rank: 6 },
};

const PLATFORM_ROLES = new Set<string>([
  'platform_admin',
  'platform_engineer',
  'platform_support',
]);

const SYSTEM_OR_NON_STAFF_PRIMARY_ROLES = new Set<string>([
  'platform_admin',
  'platform_engineer',
  'platform_support',
  'super_admin',
  'school_admin',
  'student',
  'parent',
  'applicant',
]);

/**
 * Resolves the highest-ranking public school PTK role for a user.
 * Strictly excludes:
 * - Any Platform SaaS account (`platform_admin`, `platform_support`, `isPlatformAdmin === true`)
 * - Any technical School Operator / Admin account (`role === 'super_admin'` / `'school_admin'`, e.g. OFFC account)
 *   even if it holds operational `additionalRoles` like `curriculum` or `tu`
 * - Students, parents, and PPDB applicants
 */
export function resolvePublicStaffRole(
  rawUser: Record<string, any>
): { label: string; category: PublicStaffCategory; rank: number } | null {
  if (!rawUser || typeof rawUser !== 'object') return null;

  // 1. Strict Zero-Trust Platform Isolation
  if (rawUser.isPlatformAdmin === true) return null;

  const primaryRole = String(rawUser.role || '').trim();
  const extraRoles = Array.isArray(rawUser.additionalRoles)
    ? rawUser.additionalRoles.map((r: any) => String(r || '').trim()).filter(Boolean)
    : [];

  if (PLATFORM_ROLES.has(primaryRole) || extraRoles.some((r) => PLATFORM_ROLES.has(r))) {
    return null;
  }

  // 2. Exclude technical School Admin (`super_admin`) & non-staff primary roles
  if (SYSTEM_OR_NON_STAFF_PRIMARY_ROLES.has(primaryRole)) {
    return null;
  }

  // 3. Genuine school PTK accounts only
  const candidates = [primaryRole, ...extraRoles].filter(Boolean);
  const matched = candidates
    .map((r) => PUBLIC_STAFF_ROLE_CONFIG[r])
    .filter(Boolean)
    .sort((a, b) => a.rank - b.rank);

  return matched[0] || null;
}

/**
 * Builds a strictly Zero-PII public staff directory list from raw `users` records.
 * Respects DOUBLE CONSENT:
 * 1) Individual PTK consent (`showOnPublicWebsite !== false`), AND
 * 2) School CMS curation (`!hiddenStaffUids.includes(uid)`).
 *
 * NEVER outputs email, waNumber, nip, nuptk, nik, address, birthDate, or signatureUrl.
 */
export function buildPublicStaffDirectory(params: {
  rawUsers: Array<Record<string, any>>;
  tenantId: string;
  hiddenStaffUids?: string[];
  sectionEnabled?: boolean;
}): PublicStaffDirectoryItem[] {
  if (params.sectionEnabled === false) return [];

  const tid = String(params.tenantId || '').trim();
  const hiddenSet = new Set((params.hiddenStaffUids || []).map((id) => String(id)));

  const items: PublicStaffDirectoryItem[] = [];

  for (const raw of params.rawUsers || []) {
    if (!raw || typeof raw !== 'object') continue;
    const uid = String(raw.uid || raw.id || '').trim();
    if (!uid) continue;

    // Tenant isolation
    if (tid && tid !== 'default' && raw.tenantId && String(raw.tenantId) !== tid) {
      continue;
    }

    // Skip inactive / suspended / virtual test accounts
    const status = String(raw.status || 'active').toLowerCase();
    if (status === 'inactive' || status === 'suspended' || status === 'deleted' || raw.isVirtual === true) {
      continue;
    }

    // Double consent gate: teacher privacy opt-out ALWAYS wins
    if (raw.showOnPublicWebsite === false) continue;
    if (hiddenSet.has(uid)) continue;

    const roleInfo = resolvePublicStaffRole(raw);
    if (!roleInfo) continue;

    const name = String(raw.name || raw.displayName || '').trim();
    if (!name || name.length < 2) continue;

    // Strictly whitelisted public fields ONLY (Zero-PII Leak)
    items.push({
      id: uid,
      name,
      photoUrl: String(raw.photoUrl || raw.photoURL || '').trim(),
      roleLabel: roleInfo.label,
      category: roleInfo.category,
      specialization: String(raw.specialization || '').trim(),
      education: String(raw.education || '').trim(),
      bio: String(raw.bio || '').trim().slice(0, 220),
      sortRank: roleInfo.rank,
    });
  }

  return items.sort((a, b) => {
    if (a.sortRank !== b.sortRank) return a.sortRank - b.sortRank;
    return comparePersonName(a.name, b.name, 'asc');
  });
}
