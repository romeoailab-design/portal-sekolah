import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { RowDataPacket, PoolConnection } from 'mysql2/promise';
import { getDbPool } from './db';
import { getSessionUser, SessionUser } from './auth';
import {
  handleDocumentWriteNotificationTrigger,
  dispatchNotificationsToUsers,
} from './pushService';
import {
  hasPrincipalRole,
  normalizeRoleList,
  validatePrincipalRoleMutation,
} from '../src/foundation/security/executiveRbac';
import { canUserViewIncomingLetter } from '../src/domains/legal/incomingLetterUtils';
import {
  collectNormalizedRolesFromDoc,
  isDangerousObjectKey,
  isPlatformRole,
  normalizeRoleToken,
  resolveVerifiedCallerContext,
  sanitizeStrictTenantId,
} from './securityContext';

// Collections that unauthenticated visitors may read (public website, PPDB landing, domain lookup)
const PUBLIC_READ_COLLECTIONS = new Set([
  'tenant_public_profiles',
  'tenant_cms_contents',
  'website_pages',
  'website_articles',
  'website_settings',
  'tenants',
  'school_profiles',
  'platform_settings',
  'settings',
  'admission_waves',
  'admission_document_requirements',
  'admission_selection_configs',
  'subscription_plans',
  'platform_releases',
  'platform_modules',
  'feature_flags',
  'tenant_modules',
  'tenant_feature_overrides',
  'academic_years',
  'academic_semesters',
  'academic_periods',
  'platform_ad_campaigns',
]);

// Collections where public visitors may submit forms without signing in
const PUBLIC_CREATE_COLLECTIONS = new Set([
  'subscription_requests',
  'platform_ad_inquiries',
]);

function isValidCollectionPath(col: unknown): col is string {
  return (
    typeof col === 'string' &&
    col.length > 0 &&
    col.length <= 191 &&
    /^[a-zA-Z0-9_\-\/]+$/.test(col) &&
    !col.includes('..')
  );
}

function isValidDocId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 191 && !id.includes('..');
}

function generateDocId(): string {
  return crypto.randomBytes(12).toString('base64url');
}

function makeServerTimestamp() {
  const now = Date.now();
  return {
    __firestoreTimestamp: true,
    seconds: Math.floor(now / 1000),
    nanoseconds: (now % 1000) * 1_000_000,
  };
}

function resolveSentinelsForCreate(obj: any): any {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) return obj.map(resolveSentinelsForCreate);
  if (typeof obj === 'object') {
    if (obj.__firestoreSentinel === 'serverTimestamp') {
      return makeServerTimestamp();
    }
    if (obj.__firestoreSentinel === 'deleteField') {
      return undefined;
    }
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (isDangerousObjectKey(k)) continue;
      const resolved = resolveSentinelsForCreate(v);
      if (resolved !== undefined) {
        out[k] = resolved;
      }
    }
    return out;
  }
  return obj;
}

function setNestedField(target: Record<string, any>, keyPath: string, value: any) {
  if (isDangerousObjectKey(keyPath)) return;
  const parts = keyPath.split('.');
  let current = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (isDangerousObjectKey(part)) return;
    if (
      !Object.prototype.hasOwnProperty.call(current, part) ||
      !current[part] ||
      typeof current[part] !== 'object' ||
      Array.isArray(current[part])
    ) {
      current[part] = {};
    }
    current = current[part];
  }
  const last = parts[parts.length - 1];
  if (isDangerousObjectKey(last)) return;
  if (value && typeof value === 'object' && value.__firestoreSentinel === 'deleteField') {
    delete current[last];
  } else {
    const resolved = resolveSentinelsForCreate(value);
    if (resolved !== undefined) {
      current[last] = resolved;
    }
  }
}

function applyMergeOrUpdate(existing: Record<string, any>, patch: Record<string, any>, isDotNotationUpdate: boolean): Record<string, any> {
  const clone = JSON.parse(JSON.stringify(existing || {}));
  for (const [key, val] of Object.entries(patch || {})) {
    if (isDangerousObjectKey(key)) continue;
    if (val && typeof val === 'object' && val.__firestoreSentinel === 'deleteField') {
      if (isDotNotationUpdate && key.includes('.')) {
        setNestedField(clone, key, val);
      } else {
        delete clone[key];
      }
    } else if (isDotNotationUpdate && key.includes('.')) {
      setNestedField(clone, key, val);
    } else {
      const resolved = resolveSentinelsForCreate(val);
      if (resolved !== undefined) {
        clone[key] = resolved;
      }
    }
  }
  return clone;
}

function getFieldValue(docObj: Record<string, any>, docId: string, fieldPath: string): any {
  if (fieldPath === '__name__') return docId;
  if (isDangerousObjectKey(fieldPath)) return undefined;
  const parts = fieldPath.split('.');
  let cur: any = docObj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function normalizeComparable(val: any): any {
  if (val && typeof val === 'object') {
    if (val.__firestoreTimestamp && typeof val.seconds === 'number') {
      return val.seconds * 1000 + Math.floor((val.nanoseconds || 0) / 1_000_000);
    }
    if (typeof val.seconds === 'number' && typeof val.nanoseconds === 'number') {
      return val.seconds * 1000 + Math.floor(val.nanoseconds / 1_000_000);
    }
  }
  return val;
}

function matchesWhere(docObj: Record<string, any>, docId: string, field: string, op: string, target: any): boolean {
  const rawVal = getFieldValue(docObj, docId, field);
  const val = normalizeComparable(rawVal);
  const cmpTarget = normalizeComparable(target);

  switch (op) {
    case '==':
      return val === cmpTarget;
    case '!=':
      return val !== cmpTarget;
    case '<':
      return val !== undefined && val !== null && val < cmpTarget;
    case '<=':
      return val !== undefined && val !== null && val <= cmpTarget;
    case '>':
      return val !== undefined && val !== null && val > cmpTarget;
    case '>=':
      return val !== undefined && val !== null && val >= cmpTarget;
    case 'in':
      return Array.isArray(target) && target.map(normalizeComparable).includes(val);
    case 'not-in':
      return Array.isArray(target) && !target.map(normalizeComparable).includes(val);
    case 'array-contains':
      return Array.isArray(rawVal) && rawVal.map(normalizeComparable).includes(cmpTarget);
    case 'array-contains-any':
      return (
        Array.isArray(rawVal) &&
        Array.isArray(target) &&
        rawVal.map(normalizeComparable).some((item) => target.map(normalizeComparable).includes(item))
      );
    default:
      return true;
  }
}

function extractTenantId(data: Record<string, any>): string | null {
  if (data && typeof data.tenantId === 'string' && data.tenantId.length > 0 && data.tenantId.length <= 191) {
    return data.tenantId;
  }
  return null;
}

function checkAccess(
  action: 'read' | 'create' | 'write' | 'delete',
  collectionPath: string,
  user: SessionUser | null
): { allowed: boolean; error?: string } {
  if (user) {
    // Supervision deletion restriction mirrored from firestore.rules
    if (collectionPath === 'supervisions' && action === 'delete') {
      return { allowed: false, error: 'Menghapus dokumen supervisi secara langsung tidak diizinkan.' };
    }
    return { allowed: true };
  }

  if (action === 'read' && PUBLIC_READ_COLLECTIONS.has(collectionPath)) {
    return { allowed: true };
  }
  if (action === 'create' && PUBLIC_CREATE_COLLECTIONS.has(collectionPath)) {
    return { allowed: true };
  }

  return { allowed: false, error: 'Autentikasi diperlukan untuk mengakses data ini.' };
}

async function checkSupervisionOwnerOrAdmin(
  poolOrConn: { query: Function },
  user: SessionUser,
  docData: Record<string, any> | null,
  action: 'read' | 'create' | 'update'
): Promise<boolean> {
  if (!docData) return true;
  if (action === 'create') {
    if (!docData.createdBy || docData.createdBy === user.uid) return true;
  }
  if (docData.teacherId === user.uid || docData.principalId === user.uid) {
    return true;
  }
  // Zero-Trust: ONLY explicit Kepala Sekolah (`admin` / `principal`) or Waka Kurikulum (`curriculum`)
  const [userRows] = (await poolOrConn.query(
    'SELECT data FROM app_documents WHERE collection_path = ? AND doc_id = ? LIMIT 1',
    ['users', user.uid]
  )) as [RowDataPacket[], any];
  if (userRows.length > 0) {
    try {
      const profile = JSON.parse(userRows[0].data);
      const roles = [profile.role, ...(profile.additionalRoles || [])];
      if (roles.some((r) => ['admin', 'principal', 'curriculum'].includes(r))) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

const SUPERVISION_COLLECTIONS = new Set([
  'supervisions',
  'supervision_sessions',
  'supervision_evidences',
  'supervision_follow_ups',
]);

async function notifyPrincipalRoleChangeIfNeeded(
  pool: { query: Function },
  actorUser: SessionUser,
  targetDocId: string,
  previousData: Record<string, any> | null,
  finalData: Record<string, any> | null
): Promise<void> {
  if (!finalData) return;
  const prevRoles = normalizeRoleList(previousData?.role, previousData?.additionalRoles);
  const nextRoles = normalizeRoleList(finalData?.role, finalData?.additionalRoles);
  const prevHad = hasPrincipalRole(prevRoles);
  const nextHas = hasPrincipalRole(nextRoles);
  if (prevHad === nextHas) return;

  const tenantId = String(finalData.tenantId || previousData?.tenantId || '').trim();
  const targetName = String(finalData.name || finalData.email || targetDocId);
  const actorLabel = actorUser.displayName || actorUser.email || actorUser.uid;
  const granted = !prevHad && nextHas;
  const now = Date.now();

  const actionCode = granted ? 'SECURITY_PRINCIPAL_ROLE_GRANTED' : 'SECURITY_PRINCIPAL_ROLE_REVOKED';
  const detail = granted
    ? `[KEAMANAN] Peran Kepala Sekolah diberikan kepada ${targetName} (${finalData.email || targetDocId}) oleh ${actorLabel}.`
    : `[KEAMANAN] Peran Kepala Sekolah dicabut dari ${targetName} (${finalData.email || targetDocId}) oleh ${actorLabel}.`;

  // 1. Write immutable server-side audit log
  try {
    const auditId = `sec_ks_${now}_${crypto.randomBytes(3).toString('hex')}`;
    const auditDoc = {
      id: auditId,
      tenantId: tenantId || 'default',
      action: actionCode,
      detail,
      user: actorLabel,
      actorUid: actorUser.uid,
      actorEmail: actorUser.email || actorUser.uid,
      targetUid: targetDocId,
      severity: 'HIGH',
      time: new Date(now).toISOString(),
      timestamp: now,
      status: 'Success',
    };
    await pool.query(
      `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['audit_logs', auditId, tenantId || null, JSON.stringify(auditDoc), now, now]
    );
  } catch (err: any) {
    console.warn('[security-audit] Failed writing principal role audit log:', err?.message || err);
  }

  // 2. Notify all active Principal accounts in this tenant (plus target user)
  if (!tenantId) return;
  try {
    const [uRows] = (await pool.query(
      `SELECT doc_id, data FROM app_documents WHERE collection_path = 'users'`
    )) as [RowDataPacket[], any];
    const principalUids = new Set<string>([targetDocId]);
    for (const row of uRows) {
      try {
        const u = JSON.parse(row.data);
        if (u.tenantId && u.tenantId !== tenantId) continue;
        if (u.status === 'suspended' || u.status === 'disabled') continue;
        const rList = normalizeRoleList(u.role, u.additionalRoles);
        if (hasPrincipalRole(rList)) {
          principalUids.add(String(u.uid || row.doc_id));
        }
      } catch {
        // ignore
      }
    }
    const recipients = Array.from(principalUids).filter((uid) => uid && uid !== actorUser.uid);
    if (recipients.length > 0) {
      await dispatchNotificationsToUsers({
        tenantId,
        userIds: recipients,
        category: 'principal_security_alert',
        tier: 'urgent',
        title: granted
          ? 'Peringatan Keamanan: Penetapan Peran Kepala Sekolah'
          : 'Peringatan Keamanan: Pencabutan Peran Kepala Sekolah',
        body: detail,
        deepLink: '/app',
      });
    }
  } catch (err: any) {
    console.warn('[security-audit] Failed notifying principals of role change:', err?.message || err);
  }
}

// Collections where only Waka Kurikulum / Admin Sekolah / Platform Admin may write/delete
const CURRICULUM_ADMIN_WRITE_COLLECTIONS = new Set([
  'curriculum_data',
  'curriculum_kb',
  'schedules',
  'exam_rooms',
  'exam_schedules',
  'academic_years',
  'academic_semesters',
  'academic_periods',
  'academic_classes',
  'academic_subjects',
]);

const PLATFORM_PRIVILEGED_ROLES = new Set(['platform_admin', 'platform_engineer', 'platform_support']);

const PRESENT_ATTENDANCE_STATUSES = new Set(['H', 'HADIR', 'T', 'TERLAMBAT', 'PRESENT', 'LATE']);

/**
 * Verifies whether a student UID is recorded as physically present (Hadir / Terlambat)
 * in a teacher's attendance_logs entry. Absent students (Sakit/Izin/Alpa) or non-classmates return false.
 */
export function isStudentPresentInAttendanceRecord(
  attendanceLog: Record<string, any> | null | undefined,
  studentUid: string
): boolean {
  if (!attendanceLog || !studentUid) return false;
  const target = String(studentUid).trim();
  const list = Array.isArray(attendanceLog.students)
    ? attendanceLog.students
    : Array.isArray(attendanceLog.records)
      ? attendanceLog.records
      : [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const itemUid = String(item.uid || item.studentId || item.id || '').trim();
    if (itemUid && itemUid === target) {
      const st = String(item.status || '').trim().toUpperCase();
      return PRESENT_ATTENDANCE_STATUSES.has(st);
    }
  }
  return false;
}

/**
 * Enforces a fresh reflection submission window (default max 7 days after session date)
 * so ratings remain objective and cannot be submitted weeks/months later.
 */
export function isWithinReflectionWindow(
  sessionDateIso: string | null | undefined,
  nowMs = Date.now(),
  maxDays = 7
): boolean {
  const raw = String(sessionDateIso || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return true;
  const parsedMs = Date.parse(`${raw}T23:59:59Z`);
  if (Number.isNaN(parsedMs)) return true;
  const elapsedDays = (nowMs - parsedMs) / (24 * 60 * 60 * 1000);
  return elapsedDays <= maxDays;
}

/**
 * Strips all student-identifying fields from a lesson_reflections document before sending to
 * teachers, curriculum managers, or principals (strict 100% anonymity, even against Network Tab inspection).
 */
export function anonymizeLessonReflectionForReader(
  docId: string,
  data: Record<string, any>
): { id: string; data: Record<string, any> } {
  const anonId = `anon_${crypto.createHash('sha256').update(String(docId)).digest('hex').slice(0, 12)}`;
  const redacted: Record<string, any> = {
    ...data,
    id: anonId,
    studentId: '',
    studentName: 'Siswa (Anonim)',
    isAnonymous: true,
  };
  return { id: anonId, data: redacted };
}

interface EffectiveUserRoles {
  roles: Set<string>;
  ok: boolean;
  status?: number;
  error?: string;
  authorizedTenantIds: Set<string>;
  rolesByTenant: Map<string, Set<string>>;
  isPlatformStaff: boolean;
  isPrincipalOrPlatform: boolean;
  isSuperAdmin: boolean;
  isSchoolAdmin: boolean;
  isCurriculumManager: boolean;
  isTeacher: boolean;
}

async function getUserEffectiveRoles(
  poolOrConn: { query: Function },
  user: SessionUser,
  requestedTenantId?: string
): Promise<EffectiveUserRoles> {
  const ctx = await resolveVerifiedCallerContext(user, {
    poolOrConn,
    requestedTenantId: requestedTenantId || undefined,
    requireTenant: false,
  });

  if (!ctx.ok) {
    return {
      ok: false,
      status: ctx.status || 403,
      error: ctx.error || 'Akses ditolak.',
      roles: new Set<string>(),
      authorizedTenantIds: new Set<string>(),
      rolesByTenant: new Map(),
      isPlatformStaff: false,
      isPrincipalOrPlatform: false,
      isSuperAdmin: false,
      isSchoolAdmin: false,
      isCurriculumManager: false,
      isTeacher: false,
    };
  }

  return {
    ok: true,
    roles: ctx.roles,
    authorizedTenantIds: ctx.authorizedTenantIds,
    rolesByTenant: ctx.rolesByTenant,
    isPlatformStaff: ctx.isPlatformStaff,
    // Zero-Trust: ONLY explicit Kepala Sekolah (`admin` / `principal`) in this tenant holds executive Principal access.
    isPrincipalOrPlatform: ctx.isPrincipal,
    isSuperAdmin: ctx.isSuperAdmin,
    isSchoolAdmin: ctx.isSchoolAdmin,
    isCurriculumManager: ctx.isCurriculumManager,
    isTeacher: ctx.isTeacher,
  };
}

const PLATFORM_ONLY_WRITE_COLLECTIONS = new Set([
  'tenant_modules',
  'tenant_feature_overrides',
  'subscription_plans',
  'platform_settings',
  'platform_releases',
  'platform_modules',
  'platform_invitations',
  'platform_ad_campaigns',
  'feature_flags',
  'billing_events',
  'tenant_subscriptions',
  'role_permissions',
]);

const SCHOOL_ADMIN_OR_TU_WRITE_COLLECTIONS = new Set([
  'school_profiles',
  'settings',
  'tenant_public_profiles',
  'tenant_cms_contents',
  'website_pages',
  'website_articles',
  'website_settings',
  'onboarding_states',
  'tenant_admin_invitations',
  'staff_invitations',
  'school_announcements',
  'doc_templates',
  'letter_templates',
  'doc_items',
  'letters',
  'school_letter_numbering',
  'admission_waves',
  'admission_document_requirements',
  'admission_selection_configs',
  'admission_applicants',
  'admission_documents',
  'admission_audits',
  'school_archives',
  'tenant_issues',
]);

const FINANCE_WRITE_COLLECTIONS = new Set([
  'finance_billings',
  'finance_invoices',
  'finance_ledgers',
  'finance_payments',
  'payments',
]);

const STAFF_OPERATIONAL_WRITE_COLLECTIONS = new Set([
  'teacher_tools',
  'teacher_profiles',
  'teacher_employments',
  'teacher_absences',
  'piket_logs',
  'ljk_print_requests',
  'student_raport_records',
  'academic_report_cards',
  'student_academic_profiles',
  'student_enrollments',
  'student_extracurriculars',
  'student_talent_profiles',
  'student_cases',
  'student_consultations',
  'student_health',
  'student_guardians',
  'parents',
  'parent_student_relations',
  'parent_student_links',
  'notification_jobs',
  'classes',
  'academic_classes',
  'academic_subjects',
  'academic_years',
  'academic_semesters',
  'academic_periods',
  'extracurricular_catalog',
  'promotion_audits',
  'raport_subject_overrides',
]);

const ADMIN_OR_TU_SENSITIVE_READ_COLLECTIONS = new Set([
  'audit_logs',
  'staff_invitations',
  'tenant_admin_invitations',
  'platform_invitations',
  'billing_events',
  'tenant_subscriptions',
]);

const OWNER_OR_STAFF_SENSITIVE_READ_COLLECTIONS = new Set([
  'student_health',
  'student_cases',
  'student_consultations',
  'student_guardians',
  'payments',
  'finance_billings',
  'finance_invoices',
  'finance_ledgers',
  'finance_payments',
]);

function isDocAllowedForTenant(
  collectionPath: string,
  docId: string,
  docObj: Record<string, any> | null,
  user: SessionUser,
  eff: EffectiveUserRoles
): boolean {
  if (eff.isPlatformStaff) return true;
  if (PUBLIC_READ_COLLECTIONS.has(collectionPath)) return true;
  if (collectionPath === 'users' && docId === user.uid) return true;
  if (collectionPath === 'tenant_memberships' && docObj) {
    const mUid = String(docObj.userId || '').trim();
    const mEmail = String(docObj.email || '').trim().toLowerCase();
    if (mUid === user.uid || (!mUid && mEmail === user.email.toLowerCase())) {
      return true;
    }
  }
  const docTenantId = sanitizeStrictTenantId(docObj?.tenantId || '');
  if (docTenantId) {
    return eff.authorizedTenantIds.has(docTenantId);
  }
  // Legacy untagged doc (tenantId missing/null): only allow if caller has at least one active tenant
  return eff.authorizedTenantIds.size > 0;
}

function isSensitiveReadAuthorized(
  collectionPath: string,
  docId: string,
  docObj: Record<string, any>,
  user: SessionUser,
  eff: EffectiveUserRoles
): boolean {
  if (eff.isPlatformStaff) return true;

  if (ADMIN_OR_TU_SENSITIVE_READ_COLLECTIONS.has(collectionPath)) {
    return eff.isSchoolAdmin || eff.roles.has('tu') || eff.roles.has('bendahara');
  }

  if (
    collectionPath === 'admission_applicants' ||
    collectionPath === 'admission_documents' ||
    collectionPath === 'admission_audits'
  ) {
    if (eff.isSchoolAdmin || eff.roles.has('tu') || eff.roles.has('admission_staff')) {
      return true;
    }
    return (
      String(docObj?.createdBy || '') === user.uid ||
      String(docObj?.userId || '') === user.uid ||
      String(docObj?.convertedStudentUid || '') === user.uid
    );
  }

  if (OWNER_OR_STAFF_SENSITIVE_READ_COLLECTIONS.has(collectionPath)) {
    const isStaff =
      eff.isSchoolAdmin ||
      eff.isCurriculumManager ||
      eff.isTeacher ||
      eff.roles.has('tu') ||
      eff.roles.has('bendahara') ||
      eff.roles.has('homeroom');
    if (isStaff) return true;
    return (
      String(docObj?.studentId || '') === user.uid ||
      String(docObj?.studentUid || '') === user.uid ||
      String(docObj?.userId || '') === user.uid ||
      String(docObj?.parentId || '') === user.uid ||
      String(docObj?.parentUid || '') === user.uid ||
      docId === user.uid
    );
  }

  return true;
}

async function isTeacherAssignedToClassSubject(
  poolOrConn: { query: Function },
  teacherUid: string,
  className: string,
  subject: string
): Promise<boolean> {
  const normClass = String(className || '').trim().toLowerCase();
  const normSubj = String(subject || '').trim().toLowerCase();
  if (!normClass || !normSubj) return false;

  const [schedRows] = (await poolOrConn.query(
    `SELECT data FROM app_documents WHERE collection_path = 'schedules'`
  )) as [RowDataPacket[], any];

  for (const r of schedRows) {
    try {
      const s = JSON.parse(r.data);
      if (
        s.teacherId === teacherUid &&
        String(s.className || '').trim().toLowerCase() === normClass &&
        String(s.subject || '').trim().toLowerCase() === normSubj
      ) {
        return true;
      }
    } catch {
      // ignore
    }
  }

  const [currRows] = (await poolOrConn.query(
    `SELECT doc_id, data FROM app_documents WHERE collection_path = 'curriculum_data'`
  )) as [RowDataPacket[], any];

  for (const r of currRows) {
    if (String(r.doc_id || '').startsWith('academic_calendar')) continue;
    try {
      const d = JSON.parse(r.data);
      if (!Array.isArray(d.teachingLoads)) continue;
      const found = d.teachingLoads.some(
        (l: any) =>
          l.teacherId === teacherUid &&
          String(l.className || '').trim().toLowerCase() === normClass &&
          String(l.subject || '').trim().toLowerCase() === normSubj
      );
      if (found) return true;
    } catch {
      // ignore
    }
  }

  return false;
}

async function isTeacherScheduledPiket(
  poolOrConn: { query: Function },
  teacherUid: string
): Promise<boolean> {
  const [currRows] = (await poolOrConn.query(
    `SELECT doc_id, data FROM app_documents WHERE collection_path = 'curriculum_data'`
  )) as [RowDataPacket[], any];

  for (const r of currRows) {
    if (String(r.doc_id || '').startsWith('academic_calendar')) continue;
    try {
      const d = JSON.parse(r.data);
      if (!Array.isArray(d.piketTeachers)) continue;
      if (d.piketTeachers.some((p: any) => p.teacherId === teacherUid)) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

async function enforceCollectionWriteRBAC(
  poolOrConn: { query: Function },
  user: SessionUser | null,
  action: 'create' | 'write' | 'delete',
  collectionPath: string,
  docId: string | null,
  incomingData: Record<string, any> | null,
  existingObj: Record<string, any> | null,
  precomputedRoles?: EffectiveUserRoles
): Promise<{ allowed: boolean; status?: number; error?: string }> {
  if (!user) {
    if (action === 'create' && PUBLIC_CREATE_COLLECTIONS.has(collectionPath)) {
      return { allowed: true };
    }
    return { allowed: false, status: 401, error: 'Autentikasi diperlukan untuk mengubah data.' };
  }

  const existingTenantId = sanitizeStrictTenantId(existingObj?.tenantId || '');
  const incomingTenantId = sanitizeStrictTenantId(incomingData?.tenantId || '');
  const effectiveTargetTenantId = existingTenantId || incomingTenantId || undefined;

  const eff = precomputedRoles || (await getUserEffectiveRoles(poolOrConn, user, effectiveTargetTenantId));
  if (!eff.ok) {
    return {
      allowed: false,
      status: eff.status || 403,
      error: eff.error || 'Akses ditolak: akun tidak aktif atau sesi kedaluwarsa.',
    };
  }

  // 0. Mandatory multi-tenant isolation on writes for non-platform callers
  if (!eff.isPlatformStaff && !PUBLIC_CREATE_COLLECTIONS.has(collectionPath)) {
    const isBrandNewSelfProfile =
      collectionPath === 'users' && !existingObj && docId === user.uid;
    const isBrandNewSelfMembership =
      collectionPath === 'tenant_memberships' && !existingObj && String(incomingData?.userId || '') === user.uid;

    if (!isBrandNewSelfProfile && !isBrandNewSelfMembership) {
      if (existingTenantId && !eff.authorizedTenantIds.has(existingTenantId)) {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (Isolasi Sekolah): Anda tidak berwenang mengubah data milik sekolah lain.',
        };
      }
      if (incomingTenantId && !eff.authorizedTenantIds.has(incomingTenantId)) {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (Isolasi Sekolah): tenantId tujuan bukan sekolah tempat Anda terdaftar.',
        };
      }
      if (existingTenantId && incomingTenantId && existingTenantId !== incomingTenantId) {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (Isolasi Sekolah): Tidak diizinkan memindahkan tenantId dokumen.',
        };
      }
    }
  }

  // 1. Curriculum & Academic Core Collections: strictly curriculum / admin / super_admin / platform
  // Exception: delegated Panitia Ujian (`COMMITTEE` in `cbt_delegations` or `exam_committee` role)
  // may write ONLY `exam_rooms` and `exam_schedules` (never daily KBM schedules or academic years).
  if (CURRICULUM_ADMIN_WRITE_COLLECTIONS.has(collectionPath)) {
    if (!eff.isCurriculumManager) {
      let allowedByExamCommittee = false;
      if (collectionPath === 'exam_rooms' || collectionPath === 'exam_schedules') {
        if (eff.roles.has('exam_committee')) {
          allowedByExamCommittee = true;
        } else {
          try {
            const [delRows] = (await poolOrConn.query(
              `SELECT delegation_level, expires_at FROM cbt_delegations
               WHERE user_uid = ? AND is_active = 1 AND delegation_level = 'COMMITTEE' LIMIT 1`,
              [user.uid]
            )) as [RowDataPacket[], any];
            if (delRows.length > 0) {
              const exp = delRows[0].expires_at ? Number(delRows[0].expires_at) : null;
              if (!exp || Date.now() <= exp) {
                allowedByExamCommittee = true;
              }
            }
          } catch {
            // table may not exist yet in unit test mocks
          }
        }
      }
      if (!allowedByExamCommittee) {
        return {
          allowed: false,
          status: 403,
          error: `Akses ditolak (RBAC): Hanya Waka Kurikulum, Panitia Ujian (COMMITTEE), atau Admin Sekolah yang diizinkan mengubah ${collectionPath}.`,
        };
      }
    }
    return { allowed: true };
  }

  // 2. Prota & Promes Separation of Duties
  if (collectionPath === 'prota_promes') {
    if (eff.isCurriculumManager) {
      return { allowed: true };
    }
    if (!eff.isTeacher) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Hanya Guru atau Waka Kurikulum yang dapat mengelola Prota/Promes.',
      };
    }
    if (action === 'delete') {
      if (existingObj?.teacherId && existingObj.teacherId !== user.uid) {
        return { allowed: false, status: 403, error: 'Anda hanya dapat menghapus Prota/Promes milik Anda sendiri.' };
      }
      return { allowed: true };
    }
    if (existingObj?.teacherId && existingObj.teacherId !== user.uid) {
      return { allowed: false, status: 403, error: 'Anda hanya dapat mengubah Prota/Promes milik Anda sendiri.' };
    }
    if (incomingData?.teacherId && incomingData.teacherId !== user.uid) {
      return { allowed: false, status: 403, error: 'Identitas guru pada Prota/Promes tidak sesuai sesi login.' };
    }
    if (incomingData?.status === 'VERIFIED' && existingObj?.status !== 'VERIFIED') {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Status VERIFIED hanya dapat diberikan oleh Waka Kurikulum.',
      };
    }
    return { allowed: true };
  }

  // 2b. Teacher-Scoped Academic Collections (academic_assessments, academic_grades, teacher_documents, attendance_logs)
  // Strictly locks pure teachers to ONLY (className, subject) assigned by Waka Kurikulum in `schedules` or `teachingLoads`
  // (or scheduled Piket substitute for `attendance_logs` with source === 'piket').
  if (
    collectionPath === 'academic_assessments' ||
    collectionPath === 'academic_grades' ||
    collectionPath === 'teacher_documents' ||
    collectionPath === 'attendance_logs'
  ) {
    if (eff.isCurriculumManager) {
      return { allowed: true };
    }
    if (!eff.isTeacher) {
      return {
        allowed: false,
        status: 403,
        error: `Akses ditolak (RBAC): Hanya Guru pengampu atau Waka Kurikulum yang dapat mengubah ${collectionPath}.`,
      };
    }

    const effectiveDoc = { ...(existingObj || {}), ...(incomingData || {}) };
    if (collectionPath !== 'academic_grades') {
      if (existingObj?.teacherId && existingObj.teacherId !== user.uid) {
        return {
          allowed: false,
          status: 403,
          error: `Akses ditolak (RBAC): Anda tidak dapat mengubah ${collectionPath} milik guru lain.`,
        };
      }
      if (incomingData?.teacherId && incomingData.teacherId !== user.uid) {
        return {
          allowed: false,
          status: 403,
          error: 'Identitas guru pada dokumen tidak sesuai dengan sesi login.',
        };
      }
    }

    let targetClass = String(effectiveDoc.className || '');
    let targetSubject = String(effectiveDoc.subject || '');

    if (collectionPath === 'academic_grades' && (!targetClass || !targetSubject) && effectiveDoc.assessmentId) {
      const [assRows] = (await poolOrConn.query(
        `SELECT data FROM app_documents WHERE collection_path = 'academic_assessments' AND doc_id = ? LIMIT 1`,
        [String(effectiveDoc.assessmentId)]
      )) as [RowDataPacket[], any];
      if (assRows.length > 0) {
        try {
          const ass = JSON.parse(assRows[0].data);
          targetClass = targetClass || String(ass.className || '');
          targetSubject = targetSubject || String(ass.subject || '');
        } catch {
          // ignore
        }
      }
    }

    const assigned = await isTeacherAssignedToClassSubject(poolOrConn, user.uid, targetClass, targetSubject);
    if (!assigned) {
      // Allow scheduled Guru Piket writing substitute mirror in attendance_logs
      if (collectionPath === 'attendance_logs' && effectiveDoc.source === 'piket') {
        const piketOk = await isTeacherScheduledPiket(poolOrConn, user.uid);
        if (piketOk) return { allowed: true };
      }
      return {
        allowed: false,
        status: 403,
        error: `Akses ditolak (RBAC): Anda tidak terdaftar sebagai pengampu mata pelajaran "${targetSubject || '-'}" di kelas "${targetClass || '-'}" pada jadwal / beban mengajar Waka Kurikulum.`,
      };
    }
    return { allowed: true };
  }

  // 2b-bis. Principal AI Executive Reports: strictly Kepala Sekolah / Platform ONLY
  if (collectionPath === 'principal_ai_reports') {
    if (!eff.isPrincipalOrPlatform) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (Pemisahan Wewenang): Laporan AI Eksekutif khusus Kepala Sekolah.',
      };
    }
    return { allowed: true };
  }

  // 2c. Supervision Governance & Separation of Duties (supervisions, supervision_sessions, supervision_evidences, supervision_follow_ups)
  if (collectionPath === 'supervisions' || collectionPath === 'supervision_sessions') {
    if (eff.isPrincipalOrPlatform) {
      return { allowed: true };
    }
    if (!eff.roles.has('teacher') && !eff.roles.has('curriculum')) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (Pemisahan Wewenang): Data supervisi akademik hanya dapat diubah oleh Kepala Sekolah, Waka Kurikulum, atau Guru terkait.',
      };
    }

    const patch = incomingData || {};
    const fieldChanged = (key: string) =>
      patch[key] !== undefined &&
      JSON.stringify(patch[key] ?? null) !== JSON.stringify(existingObj?.[key] ?? null);

    // Waka Kurikulum (non-admin): can schedule, review/request revision, cancel — CANNOT score/finalize COMPLETED
    if (eff.roles.has('curriculum')) {
      if (action === 'delete') {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (RBAC): Hanya Kepala Sekolah / Admin Sekolah yang dapat menghapus data supervisi.',
        };
      }
      if (patch.status === 'COMPLETED' && existingObj?.status !== 'COMPLETED') {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (RBAC): Finalisasi supervisi (COMPLETED) hanya dapat dilakukan oleh Kepala Sekolah.',
        };
      }
      if (fieldChanged('observation') || fieldChanged('finalResult') || fieldChanged('finalFeedback')) {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (RBAC): Penilaian rubrik & umpan balik akhir supervisi adalah wewenang Kepala Sekolah.',
        };
      }
      return { allowed: true };
    }

    // Pure teacher: can ONLY submit/resubmit their own supervision session
    if (action === 'create' || action === 'delete' || !existingObj) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Hanya Kepala Sekolah atau Waka Kurikulum yang dapat menjadwalkan atau menghapus supervisi.',
      };
    }
    if (existingObj.teacherId !== user.uid) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Anda tidak dapat mengubah jadwal supervisi milik guru lain.',
      };
    }
    if (
      fieldChanged('teacherId') ||
      fieldChanged('principalId') ||
      fieldChanged('scheduledDate') ||
      fieldChanged('observation') ||
      fieldChanged('feedback') ||
      fieldChanged('finalResult') ||
      fieldChanged('finalFeedback')
    ) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Guru tidak diizinkan mengubah jadwal, skor, atau umpan balik supervisor.',
      };
    }
    const prevStatus = String(existingObj.status || '');
    const nextStatus = String(patch.status ?? prevStatus);
    const allowedTeacherTransition =
      nextStatus === prevStatus ||
      ((prevStatus === 'SCHEDULED' || prevStatus === 'DRAFT') && nextStatus === 'SUBMITTED') ||
      (prevStatus === 'REVISION_REQUIRED' && nextStatus === 'RESUBMITTED');
    if (!allowedTeacherTransition) {
      return {
        allowed: false,
        status: 403,
        error: `Akses ditolak (RBAC): Guru hanya dapat mengubah status supervisi menjadi SUBMITTED / RESUBMITTED (bukan ${nextStatus}).`,
      };
    }
    return { allowed: true };
  }

  if (collectionPath === 'supervision_evidences') {
    if (eff.isPrincipalOrPlatform || eff.roles.has('curriculum')) {
      return { allowed: true };
    }
    if (!eff.roles.has('teacher')) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Hanya Guru atau Supervisor yang dapat mengakses bukti supervisi.',
      };
    }
    const patch = incomingData || {};
    if (action === 'delete') {
      if (existingObj?.teacherId !== user.uid || existingObj?.status === 'APPROVED') {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (RBAC): Anda tidak dapat menghapus bukti supervisi yang sudah disetujui atau milik guru lain.',
        };
      }
      return { allowed: true };
    }
    if (existingObj?.teacherId && existingObj.teacherId !== user.uid) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Anda hanya dapat melampirkan bukti untuk supervisi milik Anda sendiri.',
      };
    }
    if (patch.teacherId && patch.teacherId !== user.uid) {
      return {
        allowed: false,
        status: 403,
        error: 'Identitas guru pada bukti supervisi tidak sesuai sesi login.',
      };
    }
    const nextEvStatus = String(patch.status ?? existingObj?.status ?? 'DRAFT');
    if (['APPROVED', 'REJECTED', 'REVISION_REQUIRED', 'UNDER_REVIEW'].includes(nextEvStatus) && nextEvStatus !== existingObj?.status) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Status persetujuan / revisi bukti hanya dapat ditetapkan oleh Supervisor.',
      };
    }
    const reviewerTampered =
      (patch.reviewerId !== undefined && JSON.stringify(patch.reviewerId ?? null) !== JSON.stringify(existingObj?.reviewerId ?? null)) ||
      (patch.reviewerNotes !== undefined && JSON.stringify(patch.reviewerNotes ?? null) !== JSON.stringify(existingObj?.reviewerNotes ?? null)) ||
      (patch.reviewHistory !== undefined && JSON.stringify(patch.reviewHistory ?? []) !== JSON.stringify(existingObj?.reviewHistory ?? []));
    if (reviewerTampered) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Guru tidak diizinkan mengubah catatan atau riwayat review supervisor.',
      };
    }
    return { allowed: true };
  }

  if (collectionPath === 'supervision_follow_ups') {
    if (eff.isPrincipalOrPlatform) {
      return { allowed: true };
    }
    if (!eff.roles.has('teacher')) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Anda tidak memiliki izin mengubah tindak lanjut supervisi.',
      };
    }
    if (action === 'create' || action === 'delete' || !existingObj) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Hanya Kepala Sekolah / Admin Sekolah yang dapat membuat atau menghapus tindak lanjut supervisi.',
      };
    }
    if (existingObj.teacherId !== user.uid) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Anda hanya dapat memperbarui progres tindak lanjut milik Anda sendiri.',
      };
    }
    const nextFuStatus = String(incomingData?.status ?? existingObj.status);
    if (nextFuStatus !== existingObj.status && !(existingObj.status === 'OPEN' && nextFuStatus === 'IN_PROGRESS')) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Guru hanya dapat memperbarui tindak lanjut dari OPEN ke IN_PROGRESS; penyelesaian diverifikasi Kepala Sekolah.',
      };
    }
    return { allowed: true };
  }

  // 2d-bis. Incoming Letters & Digital Dispositions Governance (`incoming_letters`)
  // - Create: TU, Kepala Sekolah, Admin Sekolah, or Platform Staff
  // - Set/modify `disposition` or delete disposed letters: Kepala Sekolah (or Platform Staff) ONLY
  // - Assigned recipients (`disposedToUids.includes(uid)`): may update ONLY their own follow-up progress
  if (collectionPath === 'incoming_letters') {
    if (eff.isPrincipalOrPlatform) {
      return { allowed: true };
    }
    const isTuOrSchoolAdmin = eff.roles.has('tu') || eff.isSchoolAdmin;
    const patch = incomingData || {};
    const dispositionChanged =
      patch.disposition !== undefined &&
      JSON.stringify(patch.disposition ?? null) !== JSON.stringify(existingObj?.disposition ?? null);
    const disposedToChanged =
      patch.disposedToUids !== undefined &&
      JSON.stringify(patch.disposedToUids ?? []) !== JSON.stringify(existingObj?.disposedToUids ?? []);

    if (dispositionChanged || disposedToChanged) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (Pemisahan Wewenang): Hanya Kepala Sekolah yang berwenang menerbitkan atau mengubah Disposisi.',
      };
    }

    if (action === 'create') {
      if (isTuOrSchoolAdmin) return { allowed: true };
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Hanya Tata Usaha (TU) atau Kepala Sekolah yang dapat mencatat surat masuk.',
      };
    }

    if (action === 'delete') {
      if (isTuOrSchoolAdmin && existingObj?.status === 'MENUNGGU_DISPOSISI') {
        return { allowed: true };
      }
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Surat masuk yang sudah didisposisi hanya dapat dikelola Kepala Sekolah.',
      };
    }

    const existingRecipients = Array.isArray(existingObj?.disposedToUids)
      ? existingObj.disposedToUids.map(String)
      : [];
    const isAssignedRecipient = existingRecipients.includes(user.uid);
    if (isAssignedRecipient) {
      // Recipient may update follow-ups & progress status cleanly
      const allowedStatus = new Set(['TERDISPOSISI', 'DIPROSES', 'SELESAI']);
      const nextSt = String(patch.status ?? existingObj?.status ?? '');
      if (nextSt && !allowedStatus.has(nextSt)) {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (RBAC): Penerima disposisi hanya dapat memperbarui progres tindak lanjut.',
        };
      }
      return { allowed: true };
    }

    if (isTuOrSchoolAdmin && existingObj?.status === 'MENUNGGU_DISPOSISI') {
      return { allowed: true };
    }

    return {
      allowed: false,
      status: 403,
      error: 'Akses ditolak (RBAC): Anda tidak memiliki izin mengubah surat masuk ini.',
    };
  }

  // 2d. Student ID Card Template Governance (student_card_templates)
  // Strictly TU, Kepala Sekolah, Admin Sekolah, or Platform Staff may edit/delete.
  if (collectionPath === 'student_card_templates') {
    if (eff.isSchoolAdmin || eff.roles.has('tu')) {
      return { allowed: true };
    }
    return {
      allowed: false,
      status: 403,
      error: 'Akses ditolak (RBAC): Hanya Tata Usaha (TU) atau Admin Sekolah yang dapat mengatur template Kartu Pelajar.',
    };
  }

  // 2e. PPDB Tenant Settings Governance (ppdb_settings)
  // Strictly scoped to active PPDB/Admin/TU staff of the matching tenantId (docId) or Platform Staff.
  if (collectionPath === 'ppdb_settings') {
    if (eff.isPlatformStaff) {
      return { allowed: true };
    }
    const targetTenantId = String(docId || incomingData?.tenantId || existingObj?.tenantId || '').trim();
    if (!targetTenantId) {
      return { allowed: false, status: 400, error: 'Identitas sekolah (tenantId) wajib disertakan untuk pengaturan PPDB.' };
    }
    const allowedPpdbRoles = new Set(['super_admin', 'school_admin', 'admin', 'tu', 'admission_staff']);
    let authorizedForTenant = false;

    const [uRows] = await poolOrConn.query(
      `SELECT data FROM app_documents WHERE collection_path = 'users' AND doc_id = ? LIMIT 1`,
      [user.uid]
    );
    if (Array.isArray(uRows) && uRows.length > 0) {
      try {
        const u = JSON.parse(uRows[0].data);
        const uStatus = String(u?.status || 'ACTIVE').toUpperCase();
        if (String(u?.tenantId || '') === targetTenantId && uStatus !== 'SUSPENDED' && uStatus !== 'BLOCKED') {
          const uRoles = [u.role, ...(Array.isArray(u.additionalRoles) ? u.additionalRoles : [])].map((r) => String(r || ''));
          if (uRoles.some((r) => allowedPpdbRoles.has(r))) {
            authorizedForTenant = true;
          }
        }
      } catch {
        // ignore
      }
    }

    if (!authorizedForTenant) {
      const [mRows] = await poolOrConn.query(
        `SELECT data FROM app_documents WHERE collection_path = 'tenant_memberships' AND tenant_id = ?`,
        [targetTenantId]
      );
      for (const row of Array.isArray(mRows) ? mRows : []) {
        try {
          const m = JSON.parse(row.data);
          const isMatch = m.userId === user.uid || String(m.email || '').toLowerCase() === user.email.toLowerCase();
          if (isMatch && String(m.status || '').toUpperCase() === 'ACTIVE') {
            const mRoles = [m.role, ...(Array.isArray(m.roles) ? m.roles : [])].map((r) => String(r || ''));
            if (mRoles.some((r) => allowedPpdbRoles.has(r))) {
              authorizedForTenant = true;
              break;
            }
          }
        } catch {
          // ignore
        }
      }
    }

    if (!authorizedForTenant) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Hanya Panitia PPDB / TU / Admin sekolah terkait yang dapat mengubah pengaturan PPDB.',
      };
    }
    return { allowed: true };
  }

  // 2f. Student Lesson Reflections & Satisfaction Ratings (lesson_reflections)
  // Strict rules:
  // - Only students physically marked Hadir/Terlambat in `attendance_logs` may submit (blocks Sakit/Izin/Alpa).
  // - Deterministic docId `${attendanceLogId}_${studentId}` enforces strictly 1 vote per student per meeting.
  // - Must be submitted within 7 days of the session date.
  // - Teachers/Curriculum/Principals CANNOT forge or alter student ratings (only School Admin may delete).
  if (collectionPath === 'lesson_reflections') {
    if (action === 'delete') {
      if (eff.isSchoolAdmin) return { allowed: true };
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Hanya Admin Sekolah yang dapat menghapus data refleksi pembelajaran.',
      };
    }

    const effectiveDoc = { ...(existingObj || {}), ...(incomingData || {}) };
    const attendanceLogId = String(effectiveDoc.attendanceLogId || '').trim();
    const targetStudentId = String(effectiveDoc.studentId || '').trim();

    if (!attendanceLogId || !targetStudentId) {
      return {
        allowed: false,
        status: 400,
        error: 'Data sesi pertemuan (attendanceLogId) dan identitas siswa wajib lengkap.',
      };
    }

    // Pure teachers / curriculum managers (non-admin) may NEVER create or alter student satisfaction scores
    if ((eff.isTeacher || eff.isCurriculumManager) && !eff.isSchoolAdmin) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Guru tidak dapat mengisi atau mengubah rating kepuasan siswa.',
      };
    }

    // Non-admin caller (real student) MUST match their own authenticated session UID
    if (!eff.isSchoolAdmin && targetStudentId !== user.uid) {
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (RBAC): Anda hanya dapat mengisi refleksi atas nama akun Anda sendiri.',
      };
    }

    // Enforce deterministic 1-student-1-vote docId per session
    const expectedDocId = `${attendanceLogId}_${targetStudentId}`;
    if (docId && docId !== expectedDocId) {
      return {
        allowed: false,
        status: 403,
        error: 'Format ID refleksi tidak valid. Setiap siswa hanya berhak mengisi 1 kali per pertemuan.',
      };
    }

    // Verify attendance_logs record exists and student was physically Hadir/Terlambat
    const [attRows] = (await poolOrConn.query(
      `SELECT data FROM app_documents WHERE collection_path = 'attendance_logs' AND doc_id = ? LIMIT 1`,
      [attendanceLogId]
    )) as [RowDataPacket[], any];

    if (attRows.length === 0) {
      return {
        allowed: false,
        status: 404,
        error: 'Catatan absensi sesi pertemuan ini tidak ditemukan.',
      };
    }

    let attLog: Record<string, any> = {};
    try {
      attLog = JSON.parse(attRows[0].data);
    } catch {
      attLog = {};
    }

    if (!isStudentPresentInAttendanceRecord(attLog, targetStudentId)) {
      return {
        allowed: false,
        status: 403,
        error:
          'Hanya siswa yang tercatat Hadir pada pertemuan ini yang berhak memberikan refleksi & penilaian pembelajaran (siswa Sakit/Izin/Alpa tidak dapat mengisi).',
      };
    }

    const sessionDate = String(attLog.date || attLog.tanggal || effectiveDoc.date || '').slice(0, 10);
    if (!isWithinReflectionWindow(sessionDate)) {
      return {
        allowed: false,
        status: 403,
        error:
          'Batas waktu pengisian refleksi untuk pertemuan ini telah berakhir (maksimal 7 hari setelah tanggal KBM).',
      };
    }

    // Enforce strict anonymity flag on the stored payload
    if (incomingData && typeof incomingData === 'object') {
      incomingData.isAnonymous = true;
    }

    return { allowed: true };
  }

  // 3. Users collection anti-privilege-escalation guard (inspects role, additionalRoles, roles, and isPlatformAdmin)
  if (collectionPath === 'users') {
    const patch = incomingData || {};
    const isTenantUserManager =
      eff.isPlatformStaff || eff.roles.has('super_admin') || eff.roles.has('school_admin');

    const prevRolesAll = normalizeRoleList(
      existingObj?.role,
      existingObj?.additionalRoles,
      existingObj?.roles
    );
    const nextRolesAll = normalizeRoleList(
      patch.role !== undefined ? patch.role : existingObj?.role,
      patch.additionalRoles !== undefined ? patch.additionalRoles : existingObj?.additionalRoles,
      patch.roles !== undefined ? patch.roles : existingObj?.roles
    );

    // 3a. Nobody except platform staff may grant/revoke platform roles or touch platform staff accounts
    if (!eff.isPlatformStaff) {
      const targetIsPlatformStaff =
        existingObj?.isPlatformAdmin === true ||
        prevRolesAll.some((r) => isPlatformRole(r));

      if (targetIsPlatformStaff && docId !== user.uid) {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (RBAC): Admin Sekolah tidak diizinkan mengubah atau menghapus akun staf Platform.',
        };
      }

      if (patch.isPlatformAdmin === true && existingObj?.isPlatformAdmin !== true) {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (RBAC): Tidak diizinkan menetapkan hak isPlatformAdmin.',
        };
      }

      const prevPlatformSet = new Set(prevRolesAll.filter((r) => isPlatformRole(r)));
      const injectedPlatformRole = nextRolesAll.some(
        (r) => isPlatformRole(r) && !prevPlatformSet.has(r)
      );
      if (injectedPlatformRole) {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (RBAC): Admin Sekolah tidak diizinkan memberikan peran Platform.',
        };
      }

      // 3a-bis. Enterprise Separation of Duties: non-Principal CANNOT self-promote to Kepala Sekolah (`admin`/`principal`)
      const ksCheck = validatePrincipalRoleMutation({
        actorUid: user.uid,
        actorRoles: eff.roles,
        targetUid: String(docId || patch.uid || ''),
        prevTargetRoles: prevRolesAll,
        nextTargetRoles: nextRolesAll,
      });
      if (!ksCheck.allowed) {
        return {
          allowed: false,
          status: 403,
          error: ksCheck.error,
        };
      }
    }

    // 3b. Non-super_admin (including Kepala Sekolah, Kurikulum, Guru, TU, Siswa, Ortu) cannot alter roles/status or delete real users
    if (!isTenantUserManager) {
      if (action === 'delete') {
        if (eff.isCurriculumManager && existingObj?.isVirtual === true) {
          return { allowed: true };
        }
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (RBAC): Hanya Admin Sekolah yang dapat menghapus akun pengguna.',
        };
      }

      if (existingObj) {
        const rolesChanged =
          JSON.stringify([...prevRolesAll].sort()) !== JSON.stringify([...nextRolesAll].sort());
        const statusChanged =
          patch.status !== undefined &&
          String(patch.status).trim().toLowerCase() !== String(existingObj.status || '').trim().toLowerCase();
        if (rolesChanged || statusChanged || patch.isPlatformAdmin === true) {
          return {
            allowed: false,
            status: 403,
            error: 'Akses ditolak (RBAC): Hanya Admin Sekolah yang dapat mengubah peran atau status akun.',
          };
        }
        // Only self, curriculum/admin (for academic fields), or teacher/tu updating allowed fields
        if (docId && docId !== user.uid && !eff.isCurriculumManager && !eff.roles.has('tu') && !eff.isTeacher) {
          return {
            allowed: false,
            status: 403,
            error: 'Akses ditolak (RBAC): Anda tidak memiliki izin mengubah profil pengguna lain.',
          };
        }
      } else {
        // Creating a brand-new user doc as non-admin: allow self-profile setup strictly for low-privilege roles,
        // or curriculum creating virtual teacher placeholder
        const requestedRole = normalizeRoleToken(patch.role || 'student');
        const SELF_SAFE_ROLES = new Set(['student', 'parent', 'applicant']);
        const isVirtualTeacherByCurr =
          eff.isCurriculumManager &&
          patch.isVirtual === true &&
          requestedRole === 'teacher' &&
          nextRolesAll.every((r) => r === 'teacher');
        const isSelfSafeSetup =
          docId === user.uid &&
          SELF_SAFE_ROLES.has(requestedRole) &&
          nextRolesAll.every((r) => SELF_SAFE_ROLES.has(r)) &&
          patch.isPlatformAdmin !== true;
        if (!isVirtualTeacherByCurr && !isSelfSafeSetup) {
          return {
            allowed: false,
            status: 403,
            error: 'Akses ditolak (RBAC): Tidak diizinkan membuat akun dengan peran tersebut.',
          };
        }
      }
    }
    return { allowed: true };
  }

  // 3c. Tenant memberships strict RBAC + anti-escalation guard
  if (collectionPath === 'tenant_memberships') {
    const patch = incomingData || {};
    const nextMemRoles = normalizeRoleList(
      patch.role !== undefined ? patch.role : existingObj?.role,
      patch.additionalRoles !== undefined ? patch.additionalRoles : existingObj?.additionalRoles,
      patch.roles !== undefined ? patch.roles : existingObj?.roles
    );
    const prevMemRoles = normalizeRoleList(
      existingObj?.role,
      existingObj?.additionalRoles,
      existingObj?.roles
    );

    const canManageMemberships =
      eff.isPlatformStaff || eff.isSuperAdmin || eff.isPrincipalOrPlatform;

    if (!canManageMemberships) {
      // Allow brand-new user during SetupProfile to create ONLY their own initial low-privilege membership
      const SELF_SAFE_ROLES = new Set(['student', 'parent', 'applicant']);
      const targetTenant = sanitizeStrictTenantId(patch.tenantId || '');
      const expectedSelfMemId = targetTenant ? `${targetTenant}_${user.uid}` : '';
      const isInitialSelfMembership =
        action !== 'delete' &&
        !existingObj &&
        targetTenant.length > 0 &&
        docId === expectedSelfMemId &&
        String(patch.userId || '') === user.uid &&
        nextMemRoles.length > 0 &&
        nextMemRoles.every((r) => SELF_SAFE_ROLES.has(r)) &&
        patch.isPlatformAdmin !== true;
      if (!isInitialSelfMembership) {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (RBAC): Hanya Admin Sekolah atau Platform Admin yang dapat mengelola keanggotaan sekolah.',
        };
      }
      return { allowed: true };
    }

    if (!eff.isPlatformStaff) {
      // Non-platform admins can NEVER grant platform roles or set isPlatformAdmin via tenant_memberships
      if (
        patch.isPlatformAdmin === true ||
        nextMemRoles.some((r) => isPlatformRole(r)) ||
        prevMemRoles.some((r) => isPlatformRole(r))
      ) {
        return {
          allowed: false,
          status: 403,
          error: 'Akses ditolak (RBAC): Admin Sekolah tidak diizinkan mengubah atau memberikan peran Platform pada keanggotaan.',
        };
      }

      // Check both userId AND email (case-insensitive) for Principal self-promotion
      const targetUid = String(patch.userId || existingObj?.userId || '').trim();
      const targetEmail = String(patch.email || existingObj?.email || '').trim().toLowerCase();
      const isSelfByUidOrEmail =
        targetUid.toLowerCase() === user.uid.toLowerCase() ||
        (targetEmail.length > 0 && targetEmail === user.email.toLowerCase());

      if (isSelfByUidOrEmail && !eff.isPrincipalOrPlatform && hasPrincipalRole(nextMemRoles)) {
        return {
          allowed: false,
          status: 403,
          error:
            'Akses ditolak (Pemisahan Wewenang): Admin Sekolah tidak diizinkan menambahkan peran Kepala Sekolah ke keanggotaannya sendiri.',
        };
      }
    }

    return { allowed: true };
  }

  // 4. Platform-only infrastructure collections
  if (PLATFORM_ONLY_WRITE_COLLECTIONS.has(collectionPath)) {
    if (!eff.isPlatformStaff) {
      return {
        allowed: false,
        status: 403,
        error: `Akses ditolak (RBAC): Hanya tim Platform yang diizinkan mengubah ${collectionPath}.`,
      };
    }
    return { allowed: true };
  }

  // 5. Tenants collection: Platform Staff full access; School Admin may update non-billing metadata of their own tenant only
  if (collectionPath === 'tenants') {
    if (eff.isPlatformStaff) return { allowed: true };
    if (
      action !== 'delete' &&
      existingObj &&
      eff.isSuperAdmin &&
      docId &&
      eff.authorizedTenantIds.has(docId)
    ) {
      const patch = incomingData || {};
      const restrictedTenantFields = ['status', 'plan', 'planId', 'subscriptionStatus', 'maxStudents', 'maxTeachers'];
      const tampered = restrictedTenantFields.some(
        (k) => patch[k] !== undefined && JSON.stringify(patch[k]) !== JSON.stringify(existingObj[k])
      );
      if (!tampered) return { allowed: true };
    }
    return {
      allowed: false,
      status: 403,
      error: 'Akses ditolak (RBAC): Perubahan data tenant sekolah dibatasi untuk Admin Platform atau metadata sekolah terkait.',
    };
  }

  // 6. Audit logs: append-only create by authenticated staff/admin; NEVER update or delete by non-platform users
  if (collectionPath === 'audit_logs') {
    if (eff.isPlatformStaff) return { allowed: true };
    if (action === 'create' && (eff.isSchoolAdmin || eff.isCurriculumManager || eff.isTeacher || eff.roles.has('tu') || eff.roles.has('bendahara'))) {
      return { allowed: true };
    }
    return {
      allowed: false,
      status: 403,
      error: 'Akses ditolak (Integritas Audit): Log audit bersifat append-only dan tidak dapat diubah atau dihapus.',
    };
  }

  // 7. Teacher Legal Docs (`teacher_legal_docs`): Principal/Platform full access; TU drafts; teachers only own personal uploads
  if (collectionPath === 'teacher_legal_docs') {
    if (eff.isPrincipalOrPlatform || eff.isPlatformStaff) {
      return { allowed: true };
    }
    const effectiveDoc = incomingData || existingObj || {};
    if (eff.roles.has('tu') || eff.isSuperAdmin) {
      const isSignedMutation =
        String(effectiveDoc.status || '').toUpperCase() === 'SIGNED' ||
        String(existingObj?.status || '').toUpperCase() === 'SIGNED';
      if (!isSignedMutation) return { allowed: true };
      return {
        allowed: false,
        status: 403,
        error: 'Akses ditolak (Pemisahan Wewenang): Hanya Kepala Sekolah yang berwenang menerbitkan atau mengubah dokumen bertanda tangan E-Sign.',
      };
    }
    if (eff.isTeacher) {
      const isOwnUpload =
        String(effectiveDoc.recipientUid || effectiveDoc.teacherId || effectiveDoc.userId || '') === user.uid &&
        String(effectiveDoc.sourceType || '').toUpperCase() !== 'APP_GENERATED' &&
        String(effectiveDoc.status || '').toUpperCase() !== 'SIGNED' &&
        String(existingObj?.status || '').toUpperCase() !== 'SIGNED';
      if (isOwnUpload) return { allowed: true };
    }
    return {
      allowed: false,
      status: 403,
      error: 'Akses ditolak (RBAC): Anda tidak berwenang mengubah dokumen legal guru ini.',
    };
  }

  // 8. School Admin / Principal / TU / Website CMS / PPDB Config collections
  if (SCHOOL_ADMIN_OR_TU_WRITE_COLLECTIONS.has(collectionPath)) {
    if (
      eff.isSchoolAdmin ||
      eff.roles.has('tu') ||
      eff.roles.has('admission_staff') ||
      (eff.isCurriculumManager && (collectionPath === 'school_announcements' || collectionPath === 'onboarding_states'))
    ) {
      return { allowed: true };
    }
    return {
      allowed: false,
      status: 403,
      error: `Akses ditolak (RBAC): Hanya Admin Sekolah, Kepala Sekolah, atau Tata Usaha yang dapat mengubah ${collectionPath}.`,
    };
  }

  // 9. Finance collections
  if (FINANCE_WRITE_COLLECTIONS.has(collectionPath)) {
    if (eff.isSchoolAdmin || eff.roles.has('bendahara') || eff.roles.has('tu')) {
      return { allowed: true };
    }
    return {
      allowed: false,
      status: 403,
      error: `Akses ditolak (RBAC): Hanya Bendahara, Tata Usaha, atau Admin Sekolah yang dapat mengubah ${collectionPath}.`,
    };
  }

  // 10. Staff operational collections (teachers, homeroom, curriculum, TU, school admins)
  if (STAFF_OPERATIONAL_WRITE_COLLECTIONS.has(collectionPath)) {
    const isStaff =
      eff.isSchoolAdmin ||
      eff.isCurriculumManager ||
      eff.isTeacher ||
      eff.roles.has('tu') ||
      eff.roles.has('bendahara') ||
      eff.roles.has('homeroom') ||
      eff.roles.has('admission_staff');
    if (isStaff) {
      return { allowed: true };
    }
    // Allow students/parents to update ONLY their own talent/academic biodata record when doc belongs to them
    if (
      (collectionPath === 'student_talent_profiles' || collectionPath === 'student_guardians') &&
      action !== 'delete'
    ) {
      const targetOwner = String(incomingData?.studentId || incomingData?.userId || existingObj?.studentId || existingObj?.userId || '');
      if (targetOwner === user.uid || docId === user.uid) {
        return { allowed: true };
      }
    }
    return {
      allowed: false,
      status: 403,
      error: `Akses ditolak (RBAC): Hanya Guru atau Staf Sekolah yang dapat mengubah ${collectionPath}.`,
    };
  }

  // 11. Deny-by-default for any unlisted collection (only verified Platform Staff may write unlisted collections)
  if (eff.isPlatformStaff) {
    return { allowed: true };
  }
  return {
    allowed: false,
    status: 403,
    error: `Akses ditolak (Deny-by-Default RBAC): Koleksi "${collectionPath}" tidak terbuka untuk modifikasi langsung.`,
  };
}

const PUBLIC_READ_RATE_BUCKETS = new Map<string, { count: number; resetAt: number }>();

function isPublicReadRateLimited(ip: string, maxPerMinute = 180): boolean {
  const key = String(ip || 'unknown').trim();
  const now = Date.now();
  const entry = PUBLIC_READ_RATE_BUCKETS.get(key);
  if (!entry || now > entry.resetAt) {
    if (PUBLIC_READ_RATE_BUCKETS.size > 2000) {
      for (const [k, v] of PUBLIC_READ_RATE_BUCKETS.entries()) {
        if (now > v.resetAt) PUBLIC_READ_RATE_BUCKETS.delete(k);
      }
    }
    PUBLIC_READ_RATE_BUCKETS.set(key, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  if (entry.count >= maxPerMinute) return true;
  entry.count += 1;
  return false;
}

function scrubSensitiveUserFields(collectionPath: string, data: Record<string, any>): Record<string, any> {
  if (collectionPath !== 'users' || !data || typeof data !== 'object') return data;
  if (
    'password' in data ||
    'passwordHash' in data ||
    'resetToken' in data ||
    'secretKey' in data
  ) {
    const clean = { ...data };
    delete clean.password;
    delete clean.passwordHash;
    delete clean.resetToken;
    delete clean.secretKey;
    return clean;
  }
  return data;
}

export function createFirestoreRouter(): Router {
  const router = Router();

  // GET SINGLE DOC
  router.post('/get-doc', async (req: Request, res: Response) => {
    try {
      const { collectionPath, docId } = req.body || {};
      if (!isValidCollectionPath(collectionPath) || !isValidDocId(docId)) {
        return res.status(400).json({ success: false, error: 'Invalid collectionPath or docId' });
      }

      const user = getSessionUser(req);
      if (!user && isPublicReadRateLimited(req.ip || '')) {
        return res.status(429).json({
          success: false,
          error: 'Terlalu banyak permintaan dari perangkat ini. Tunggu sebentar lalu coba lagi.',
        });
      }
      const access = checkAccess('read', collectionPath, user);
      if (!access.allowed) {
        return res.status(401).json({ success: false, error: access.error });
      }

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT doc_id, data FROM app_documents WHERE collection_path = ? AND doc_id = ? LIMIT 1',
        [collectionPath, docId]
      );

      if (rows.length === 0) {
        return res.json({ success: true, exists: false, id: docId, data: null });
      }

      let finalId = rows[0].doc_id;
      let finalData = JSON.parse(rows[0].data);

      if (user) {
        const docTenant = sanitizeStrictTenantId(finalData?.tenantId || '');
        const eff = await getUserEffectiveRoles(pool, user, docTenant || undefined);
        if (!eff.ok) {
          return res.status(eff.status || 403).json({ success: false, error: eff.error });
        }
        if (!isDocAllowedForTenant(collectionPath, String(finalId), finalData, user, eff)) {
          return res.status(403).json({
            success: false,
            error: 'Akses ditolak (Isolasi Sekolah): Dokumen ini milik sekolah lain.',
          });
        }
        if (!isSensitiveReadAuthorized(collectionPath, String(finalId), finalData, user, eff)) {
          return res.status(403).json({
            success: false,
            error: 'Akses ditolak (RBAC): Anda tidak memiliki izin membaca dokumen ini.',
          });
        }

        if (collectionPath === 'principal_ai_reports' && !eff.isPrincipalOrPlatform) {
          return res.status(403).json({
            success: false,
            error: 'Akses ditolak (Pemisahan Wewenang): Arsip AI Eksekutif khusus Kepala Sekolah.',
          });
        }

        if (SUPERVISION_COLLECTIONS.has(collectionPath)) {
          const ok = await checkSupervisionOwnerOrAdmin(pool, user, finalData, 'read');
          if (!ok) {
            return res.status(403).json({ success: false, error: 'Akses supervisi ditolak.' });
          }
        }

        if (collectionPath === 'teacher_legal_docs') {
          const isOwnDoc =
            String(finalData?.recipientUid || '') === user.uid ||
            String(finalData?.createdByUid || '') === user.uid ||
            String(finalData?.teacherId || '') === user.uid ||
            String(finalData?.userId || '') === user.uid ||
            String(finalData?.createdBy || '') === user.uid;
          if (!eff.isPrincipalOrPlatform && !eff.roles.has('tu') && !isOwnDoc) {
            return res.status(403).json({
              success: false,
              error: 'Akses ditolak (Pemisahan Wewenang): Dokumen legal guru khusus Kepala Sekolah, TU, atau guru terkait.',
            });
          }
        }

        if (collectionPath === 'incoming_letters') {
          const canRead = canUserViewIncomingLetter(finalData, {
            uid: user.uid,
            isPrincipalOrPlatform: eff.isPrincipalOrPlatform,
            isTuOrSchoolAdmin: eff.roles.has('tu') || eff.isSchoolAdmin,
          });
          if (!canRead) {
            return res.status(403).json({
              success: false,
              error: 'Akses ditolak (Kerahasiaan Surat Masuk): Hanya Kepala Sekolah, TU berwenang, atau penerima disposisi yang dapat membuka surat ini.',
            });
          }
        }

        if (collectionPath === 'lesson_reflections') {
          const isOwnStudentDoc = String(finalData?.studentId || '') === user.uid;
          if (!isOwnStudentDoc) {
            const canReadAllReflections = eff.isPrincipalOrPlatform || eff.roles.has('curriculum');
            const isOwnTeacherDoc =
              eff.roles.has('teacher') && String(finalData?.teacherId || '') === user.uid;
            if (!canReadAllReflections && !isOwnTeacherDoc) {
              return res.status(403).json({
                success: false,
                error: 'Akses ditolak (Pemisahan Wewenang): Refleksi pembelajaran hanya dapat diakses Kepala Sekolah, Waka Kurikulum, atau guru pengampu sesi.',
              });
            }
            const anon = anonymizeLessonReflectionForReader(String(finalId), finalData);
            finalId = anon.id;
            finalData = anon.data;
          }
        }
      }

      finalData = scrubSensitiveUserFields(collectionPath, finalData);
      res.json({ success: true, exists: true, id: finalId, data: finalData });
    } catch (error) {
      console.error('[db/get-doc] Error:', error);
      res.status(500).json({ success: false, error: 'Gagal membaca dokumen dari MySQL' });
    }
  });

  // QUERY DOCS
  router.post('/query', async (req: Request, res: Response) => {
    try {
      const { collectionPath, constraints = [] } = req.body || {};
      if (!isValidCollectionPath(collectionPath)) {
        return res.status(400).json({ success: false, error: 'Invalid collectionPath' });
      }

      const user = getSessionUser(req);
      if (!user && isPublicReadRateLimited(req.ip || '')) {
        return res.status(429).json({
          success: false,
          error: 'Terlalu banyak permintaan dari perangkat ini. Tunggu sebentar lalu coba lagi.',
        });
      }
      const access = checkAccess('read', collectionPath, user);
      if (!access.allowed) {
        return res.status(401).json({ success: false, error: access.error });
      }

      const whereList = Array.isArray(constraints)
        ? constraints.filter((c: any) => c?.type === 'where')
        : [];
      const orderList = Array.isArray(constraints)
        ? constraints.filter((c: any) => c?.type === 'orderBy')
        : [];
      const limitClause = Array.isArray(constraints)
        ? constraints.find((c: any) => c?.type === 'limit')
        : null;

      // Fast-path SQL filter on indexed tenant_id when available
      const tenantEq = whereList.find(
        (w: any) => w.field === 'tenantId' && w.op === '==' && typeof w.value === 'string'
      );

      const pool = getDbPool();
      const requestedTenantFromQuery = tenantEq ? sanitizeStrictTenantId(tenantEq.value) : undefined;
      let eff: EffectiveUserRoles | null = null;
      if (user) {
        eff = await getUserEffectiveRoles(pool, user, requestedTenantFromQuery);
        if (!eff.ok) {
          return res.status(eff.status || 403).json({ success: false, error: eff.error });
        }
      }

      let rows: RowDataPacket[];
      if (tenantEq) {
        const [r] = await pool.query<RowDataPacket[]>(
          'SELECT doc_id, data FROM app_documents WHERE collection_path = ? AND tenant_id = ?',
          [collectionPath, tenantEq.value]
        );
        rows = r;
      } else {
        const [r] = await pool.query<RowDataPacket[]>(
          'SELECT doc_id, data FROM app_documents WHERE collection_path = ?',
          [collectionPath]
        );
        rows = r;
      }

      let docs = rows
        .map((row) => {
          try {
            return { id: String(row.doc_id), data: JSON.parse(row.data) };
          } catch {
            return null;
          }
        })
        .filter((d): d is { id: string; data: Record<string, any> } => d !== null);

      // Enforce multi-tenant isolation & sensitive-read RBAC on every authenticated query
      if (user && eff) {
        docs = docs.filter(
          (d) =>
            isDocAllowedForTenant(collectionPath, d.id, d.data, user, eff!) &&
            isSensitiveReadAuthorized(collectionPath, d.id, d.data, user, eff!)
        );
      }

      // Enterprise Separation of Duties: Principal AI reports strictly Kepala Sekolah
      if (collectionPath === 'principal_ai_reports' && user && eff) {
        if (!eff.isPrincipalOrPlatform) {
          docs = [];
        }
      }

      // Apply supervision ownership filter (pure super_admin excluded)
      if (SUPERVISION_COLLECTIONS.has(collectionPath) && user) {
        const filtered: typeof docs = [];
        for (const d of docs) {
          if (await checkSupervisionOwnerOrAdmin(pool, user, d.data, 'read')) {
            filtered.push(d);
          }
        }
        docs = filtered;
      }

      // Apply confidentiality scoping on teacher_legal_docs (KS / TU / own PTK recipient only)
      if (collectionPath === 'teacher_legal_docs' && user && eff) {
        if (!eff.isPrincipalOrPlatform && !eff.roles.has('tu')) {
          docs = docs.filter(
            (d) =>
              String(d.data?.recipientUid || '') === user.uid ||
              String(d.data?.createdByUid || '') === user.uid ||
              String(d.data?.teacherId || '') === user.uid ||
              String(d.data?.userId || '') === user.uid ||
              String(d.data?.createdBy || '') === user.uid
          );
        }
      }

      // Apply strict confidentiality & disposition recipient scoping on incoming_letters
      if (collectionPath === 'incoming_letters' && user && eff) {
        const actorScope = {
          uid: user.uid,
          isPrincipalOrPlatform: eff.isPrincipalOrPlatform,
          isTuOrSchoolAdmin: eff.roles.has('tu') || eff.isSchoolAdmin,
        };
        docs = docs.filter((d) => canUserViewIncomingLetter(d.data, actorScope));
      }

      // Apply strict anonymity & privacy scoping on lesson_reflections BEFORE where filters
      if (collectionPath === 'lesson_reflections' && user && eff) {
        const canReadAllReflections = eff.isPrincipalOrPlatform || eff.roles.has('curriculum');
        const hasTeacherRole = eff.roles.has('teacher');
        const isStudent = eff.roles.has('student');

        if (canReadAllReflections) {
          docs = docs.map((d) => anonymizeLessonReflectionForReader(d.id, d.data));
        } else if (hasTeacherRole) {
          docs = docs
            .filter((d) => String(d.data?.teacherId || '') === user.uid)
            .map((d) => anonymizeLessonReflectionForReader(d.id, d.data));
        } else if (isStudent) {
          docs = docs.filter((d) => String(d.data?.studentId || '') === user.uid);
        } else {
          docs = [];
        }
      }

      // Apply all where filters
      for (const w of whereList) {
        docs = docs.filter((d) => matchesWhere(d.data, d.id, w.field, w.op, w.value));
      }

      // Apply orderBy sorting
      if (orderList.length > 0) {
        docs.sort((a, b) => {
          for (const ord of orderList) {
            const av = normalizeComparable(getFieldValue(a.data, a.id, ord.field));
            const bv = normalizeComparable(getFieldValue(b.data, b.id, ord.field));
            if (av === bv) continue;
            if (av === undefined || av === null) return ord.direction === 'desc' ? 1 : -1;
            if (bv === undefined || bv === null) return ord.direction === 'desc' ? -1 : 1;
            const cmp = av < bv ? -1 : 1;
            return ord.direction === 'desc' ? -cmp : cmp;
          }
          return 0;
        });
      }

      // Apply limit
      if (limitClause && typeof limitClause.value === 'number' && limitClause.value >= 0) {
        docs = docs.slice(0, limitClause.value);
      }

      if (collectionPath === 'users') {
        docs = docs.map((d) => ({ ...d, data: scrubSensitiveUserFields(collectionPath, d.data) }));
      }

      res.json({ success: true, docs });
    } catch (error) {
      console.error('[db/query] Error:', error);
      res.status(500).json({ success: false, error: 'Gagal menjalankan query MySQL' });
    }
  });

  // SET DOC
  router.post('/set-doc', async (req: Request, res: Response) => {
    try {
      const { collectionPath, docId, data, merge = false } = req.body || {};
      if (!isValidCollectionPath(collectionPath) || !isValidDocId(docId)) {
        return res.status(400).json({ success: false, error: 'Invalid collectionPath or docId' });
      }

      const user = getSessionUser(req);
      const access = checkAccess('write', collectionPath, user);
      if (!access.allowed) {
        return res.status(401).json({ success: false, error: access.error });
      }

      const pool = getDbPool();
      const [existing] = await pool.query<RowDataPacket[]>(
        'SELECT data FROM app_documents WHERE collection_path = ? AND doc_id = ? LIMIT 1',
        [collectionPath, docId]
      );
      const existingObj = existing.length > 0 ? JSON.parse(existing[0].data) : null;

      const now = Date.now();
      let finalData: Record<string, any>;

      if (merge) {
        finalData = applyMergeOrUpdate(existingObj || {}, data || {}, false);
      } else {
        finalData = resolveSentinelsForCreate(data || {});
      }

      // Validate RBAC against the materialized finalData (prevents merge=false & dot-notation bypasses)
      const rbac = await enforceCollectionWriteRBAC(pool, user, existingObj ? 'write' : 'create', collectionPath, docId, finalData, existingObj);
      if (!rbac.allowed) {
        return res.status(rbac.status || 403).json({ success: false, error: rbac.error });
      }

      const tenantId = extractTenantId(finalData);
      await pool.query(
        `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           tenant_id = VALUES(tenant_id),
           data = VALUES(data),
           updated_at = VALUES(updated_at)`,
        [collectionPath, docId, tenantId, JSON.stringify(finalData), now, now]
      );

      if (user) {
        if (collectionPath === 'users') {
          void notifyPrincipalRoleChangeIfNeeded(pool, user, docId, existingObj, finalData).catch((e) =>
            console.warn('[security-audit] set-doc warning:', e?.message || e)
          );
        }
        void handleDocumentWriteNotificationTrigger({
          collectionPath,
          docId,
          action: existingObj ? 'write' : 'create',
          finalData,
          previousData: existingObj,
          actorUid: user.uid,
        }).catch((e) => console.warn('[push] set-doc trigger warning:', e?.message || e));
      }

      res.json({ success: true, id: docId });
    } catch (error) {
      console.error('[db/set-doc] Error:', error);
      res.status(500).json({ success: false, error: 'Gagal menyimpan dokumen ke MySQL' });
    }
  });

  // ADD DOC
  router.post('/add-doc', async (req: Request, res: Response) => {
    try {
      const { collectionPath, data } = req.body || {};
      if (!isValidCollectionPath(collectionPath)) {
        return res.status(400).json({ success: false, error: 'Invalid collectionPath' });
      }

      const user = getSessionUser(req);
      const access = checkAccess('create', collectionPath, user);
      if (!access.allowed) {
        return res.status(401).json({ success: false, error: access.error });
      }

      const pool = getDbPool();
      const rbac = await enforceCollectionWriteRBAC(pool, user, 'create', collectionPath, null, data || {}, null);
      if (!rbac.allowed) {
        return res.status(rbac.status || 403).json({ success: false, error: rbac.error });
      }

      const docId = generateDocId();
      const now = Date.now();
      const finalData = resolveSentinelsForCreate(data || {});
      const tenantId = extractTenantId(finalData);

      await pool.query(
        `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [collectionPath, docId, tenantId, JSON.stringify(finalData), now, now]
      );

      if (user) {
        void handleDocumentWriteNotificationTrigger({
          collectionPath,
          docId,
          action: 'create',
          finalData,
          previousData: null,
          actorUid: user.uid,
        }).catch((e) => console.warn('[push] add-doc trigger warning:', e?.message || e));
      }

      res.json({ success: true, id: docId });
    } catch (error) {
      console.error('[db/add-doc] Error:', error);
      res.status(500).json({ success: false, error: 'Gagal menambahkan dokumen ke MySQL' });
    }
  });

  // UPDATE DOC
  router.post('/update-doc', async (req: Request, res: Response) => {
    try {
      const { collectionPath, docId, data } = req.body || {};
      if (!isValidCollectionPath(collectionPath) || !isValidDocId(docId)) {
        return res.status(400).json({ success: false, error: 'Invalid collectionPath or docId' });
      }

      const user = getSessionUser(req);
      const access = checkAccess('write', collectionPath, user);
      if (!access.allowed) {
        return res.status(401).json({ success: false, error: access.error });
      }

      const pool = getDbPool();
      const [existing] = await pool.query<RowDataPacket[]>(
        'SELECT data FROM app_documents WHERE collection_path = ? AND doc_id = ? LIMIT 1',
        [collectionPath, docId]
      );

      if (existing.length === 0) {
        return res.status(404).json({ success: false, error: `Dokumen ${collectionPath}/${docId} tidak ditemukan` });
      }

      const existingObj = JSON.parse(existing[0].data);
      const finalData = applyMergeOrUpdate(existingObj, data || {}, true);

      // Validate RBAC against the materialized post-merge document (blocks dot-notation field-RBAC bypasses)
      const rbac = await enforceCollectionWriteRBAC(pool, user, 'write', collectionPath, docId, finalData, existingObj);
      if (!rbac.allowed) {
        return res.status(rbac.status || 403).json({ success: false, error: rbac.error });
      }

      if (collectionPath === 'supervisions' && user) {
        const ok = await checkSupervisionOwnerOrAdmin(pool, user, existingObj, 'update');
        if (!ok) {
          return res.status(403).json({ success: false, error: 'Tidak diizinkan mengubah supervisi ini.' });
        }
      }

      const tenantId = extractTenantId(finalData);
      const now = Date.now();

      await pool.query(
        'UPDATE app_documents SET tenant_id = ?, data = ?, updated_at = ? WHERE collection_path = ? AND doc_id = ?',
        [tenantId, JSON.stringify(finalData), now, collectionPath, docId]
      );

      if (user) {
        if (collectionPath === 'users') {
          void notifyPrincipalRoleChangeIfNeeded(pool, user, docId, existingObj, finalData).catch((e) =>
            console.warn('[security-audit] update-doc warning:', e?.message || e)
          );
        }
        void handleDocumentWriteNotificationTrigger({
          collectionPath,
          docId,
          action: 'write',
          finalData,
          previousData: existingObj,
          actorUid: user.uid,
        }).catch((e) => console.warn('[push] update-doc trigger warning:', e?.message || e));
      }

      res.json({ success: true, id: docId });
    } catch (error) {
      console.error('[db/update-doc] Error:', error);
      res.status(500).json({ success: false, error: 'Gagal memperbarui dokumen di MySQL' });
    }
  });

  // DELETE DOC
  router.post('/delete-doc', async (req: Request, res: Response) => {
    try {
      const { collectionPath, docId } = req.body || {};
      if (!isValidCollectionPath(collectionPath) || !isValidDocId(docId)) {
        return res.status(400).json({ success: false, error: 'Invalid collectionPath or docId' });
      }

      const user = getSessionUser(req);
      const access = checkAccess('delete', collectionPath, user);
      if (!access.allowed) {
        return res.status(user ? 403 : 401).json({ success: false, error: access.error });
      }

      const pool = getDbPool();
      const [existing] = await pool.query<RowDataPacket[]>(
        'SELECT data FROM app_documents WHERE collection_path = ? AND doc_id = ? LIMIT 1',
        [collectionPath, docId]
      );
      const existingObj = existing.length > 0 ? JSON.parse(existing[0].data) : null;
      const rbac = await enforceCollectionWriteRBAC(pool, user, 'delete', collectionPath, docId, null, existingObj);
      if (!rbac.allowed) {
        return res.status(rbac.status || 403).json({ success: false, error: rbac.error });
      }

      await pool.query(
        'DELETE FROM app_documents WHERE collection_path = ? AND doc_id = ?',
        [collectionPath, docId]
      );

      res.json({ success: true });
    } catch (error) {
      console.error('[db/delete-doc] Error:', error);
      res.status(500).json({ success: false, error: 'Gagal menghapus dokumen di MySQL' });
    }
  });

  // WRITE BATCH (ATOMIC MYSQL TRANSACTION)
  router.post('/batch', async (req: Request, res: Response) => {
    const { operations = [] } = req.body || {};
    if (!Array.isArray(operations)) {
      return res.status(400).json({ success: false, error: 'Invalid operations array' });
    }
    if (operations.length > 5000) {
      return res.status(400).json({ success: false, error: 'Jumlah operasi batch melebihi batas maksimum (5000).' });
    }

    const user = getSessionUser(req);
    if (!user) {
      return res.status(401).json({ success: false, error: 'Autentikasi diperlukan untuk batch write.' });
    }
    if (operations.length === 0) {
      return res.json({ success: true, count: 0 });
    }

    const pool = getDbPool();
    let conn: PoolConnection | null = null;

    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();
      const now = Date.now();
      const cachedRolesByTenant = new Map<string, EffectiveUserRoles>();

      for (const op of operations) {
        const { type, collectionPath, docId, data, merge = false } = op || {};
        if (!isValidCollectionPath(collectionPath) || !isValidDocId(docId)) {
          const err: any = new Error('Invalid batch operation target');
          err.httpStatus = 400;
          throw err;
        }
        const actionType = type === 'delete' ? 'delete' : 'write';
        const access = checkAccess(actionType, collectionPath, user);
        if (!access.allowed) {
          const err: any = new Error(access.error || 'Akses ditolak');
          err.httpStatus = 403;
          throw err;
        }

        const [existingCheck] = await conn.query<RowDataPacket[]>(
          'SELECT data FROM app_documents WHERE collection_path = ? AND doc_id = ? LIMIT 1',
          [collectionPath, docId]
        );
        const existingForRbac: Record<string, any> | null =
          existingCheck.length > 0 ? JSON.parse(existingCheck[0].data) : null;

        let materializedData: Record<string, any> | null = null;
        if (type === 'set') {
          materializedData = merge
            ? applyMergeOrUpdate(existingForRbac || {}, data || {}, false)
            : resolveSentinelsForCreate(data || {});
        } else if (type === 'update') {
          materializedData = applyMergeOrUpdate(existingForRbac || {}, data || {}, true);
        }

        const opTenantKey =
          sanitizeStrictTenantId(existingForRbac?.tenantId || materializedData?.tenantId || '') || '__default__';
        let cachedRoles = cachedRolesByTenant.get(opTenantKey);
        if (!cachedRoles) {
          cachedRoles = await getUserEffectiveRoles(
            conn,
            user,
            opTenantKey === '__default__' ? undefined : opTenantKey
          );
          cachedRolesByTenant.set(opTenantKey, cachedRoles);
        }

        const rbac = await enforceCollectionWriteRBAC(
          conn,
          user,
          actionType === 'delete' ? 'delete' : existingForRbac ? 'write' : 'create',
          collectionPath,
          docId,
          materializedData,
          existingForRbac,
          cachedRoles
        );
        if (!rbac.allowed) {
          const err: any = new Error(rbac.error || 'Akses ditolak (RBAC)');
          err.httpStatus = rbac.status || 403;
          throw err;
        }

        if (type === 'set' || type === 'update') {
          const finalData = materializedData || {};
          const tenantId = extractTenantId(finalData);
          await conn.query(
            `INSERT INTO app_documents (collection_path, doc_id, tenant_id, data, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               tenant_id = VALUES(tenant_id),
               data = VALUES(data),
               updated_at = VALUES(updated_at)`,
            [collectionPath, docId, tenantId, JSON.stringify(finalData), now, now]
          );
        } else if (type === 'delete') {
          await conn.query(
            'DELETE FROM app_documents WHERE collection_path = ? AND doc_id = ?',
            [collectionPath, docId]
          );
        }

        if (collectionPath === 'tenant_memberships' || (collectionPath === 'users' && docId === user.uid)) {
          cachedRolesByTenant.clear();
        }
      }

      await conn.commit();
      res.json({ success: true, count: operations.length });
    } catch (error: any) {
      if (conn) {
        try {
          await conn.rollback();
        } catch {
          // ignore rollback error
        }
      }
      console.error('[db/batch] Error:', error);
      const status = typeof error?.httpStatus === 'number' ? error.httpStatus : 500;
      res.status(status).json({ success: false, error: error?.message || 'Gagal menjalankan batch write' });
    } finally {
      if (conn) conn.release();
    }
  });

  return router;
}
