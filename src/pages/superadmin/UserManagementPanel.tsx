import React, { useState, useEffect, useMemo } from 'react';
import {
  Users,
  Shield,
  Search,
  CheckCircle,
  AlertTriangle,
  UserCheck,
  UserX,
  Save,
  X,
  KeyRound,
  GraduationCap,
  Trash2,
  Lock,
} from 'lucide-react';
import type { ZeroHistoryDeleteEvaluation } from '../../domains/admin/zeroHistoryUserDeleteUtils';
import { collection, getDocs, query, orderBy, addDoc, where } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { useAuth, UserProfile, UserRole } from '../../contexts/AuthContext';
import { useVirtualMode } from '../../contexts/VirtualModeContext';
import { useTenant } from '../../foundation/tenant/TenantContext';
import {
  roleManagementService,
  ASSIGNABLE_SCHOOL_ROLES,
} from '../../domains/admin/services/RoleManagementService';
import { PLATFORM_ROLE_KEYS, isPlatformAdminUser } from '../../foundation/security/platformRoles';
import {
  hasPrincipalRole,
  isExplicitPrincipalOrPlatform,
  normalizeRoleList,
} from '../../foundation/security/executiveRbac';
import {
  compareClassName,
  comparePersonName,
  compareTextId,
  compareTimestamp,
} from '../../lib/sortUtils';
import { TableSortControl, type TableSortOption } from '../../components/shared/TableSortControl';

type UserSortOption = 'name_asc' | 'name_desc' | 'class_asc' | 'role_asc' | 'newest';

const USER_SORT_OPTIONS: readonly TableSortOption<UserSortOption>[] = [
  { value: 'name_asc', label: 'Nama A → Z' },
  { value: 'name_desc', label: 'Nama Z → A' },
  { value: 'class_asc', label: 'Kelas → Nama' },
  { value: 'role_asc', label: 'Peran A → Z' },
  { value: 'newest', label: 'Terbaru' },
];

interface SchoolRoleMeta {
  key: Exclude<UserRole, null>;
  label: string;
  desc: string;
}

const SCHOOL_ROLES_META: SchoolRoleMeta[] = [
  { key: 'super_admin', label: 'Admin Sekolah', desc: 'Pusat kendali sekolah, pengguna, website, & cadangan data' },
  { key: 'admin', label: 'Kepala Sekolah', desc: 'Overview eksekutif, supervisi guru, pengumuman, & persetujuan' },
  { key: 'curriculum', label: 'Waka Kurikulum', desc: 'Jadwal KBM, beban ajar, kalender, ujian, & verifikasi Prota/Promes' },
  { key: 'exam_committee', label: 'Panitia / Operator Ujian', desc: 'Manajemen ruang & jadwal ujian, kontrol sesi/token CBT, & cetak kartu peserta' },
  { key: 'tu', label: 'Tata Usaha', desc: 'Administrasi persuratan, buku induk, & operasional kantor' },
  { key: 'bendahara', label: 'Bendahara', desc: 'Master tagihan SPP, verifikasi pembayaran, & laporan tunggakan' },
  { key: 'admission_staff', label: 'Panitia PPDB', desc: 'Verifikasi pendaftar, seleksi, dan pengumuman PPDB' },
  { key: 'teacher', label: 'Guru', desc: 'Absensi & jurnal, RPP/LKPD, Prota/Promes, nilai, & guru piket' },
  { key: 'student', label: 'Siswa', desc: 'Jadwal pelajaran, riwayat kehadiran, nilai, & tagihan siswa' },
  { key: 'parent', label: 'Orang Tua', desc: 'Pantau kehadiran, nilai, perkembangan, & pembayaran anak' },
];

const SCHOOL_ROLE_LABELS: Record<string, string> = Object.fromEntries(
  SCHOOL_ROLES_META.map((m) => [m.key, m.label])
);

function getSchoolRoleLabel(role?: string | null): string {
  if (!role) return '-';
  return SCHOOL_ROLE_LABELS[role] || role;
}

function resolveUserPhotoUrl(u?: any): string {
  const raw = String(u?.photoUrl || u?.photoURL || u?.avatarUrl || '').trim();
  if (!raw) return '';
  if (
    /^https?:\/\//i.test(raw) ||
    raw.startsWith('/') ||
    /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,/i.test(raw)
  ) {
    return raw;
  }
  return '';
}

function isHiddenPlatformAccount(u: UserProfile): boolean {
  if (isPlatformAdminUser(u)) return true;
  if (u.role && (PLATFORM_ROLE_KEYS as string[]).includes(u.role)) return true;
  return false;
}

function getVisibleSchoolAdditionalRoles(u: UserProfile): Exclude<UserRole, null>[] {
  const extras = Array.isArray(u.additionalRoles) ? u.additionalRoles : [];
  return Array.from(
    new Set(
      extras.filter(
        (r): r is Exclude<UserRole, null> =>
          Boolean(r) &&
          r !== u.role &&
          !(PLATFORM_ROLE_KEYS as string[]).includes(r) &&
          (ASSIGNABLE_SCHOOL_ROLES as string[]).includes(r)
      )
    )
  );
}

export default function UserManagementPanel() {
  const { user: currentUser, profile, realProfile, refreshProfile } = useAuth();
  const { activeTenant } = useTenant();
  const { isVirtualMode, vUsers } = useVirtualMode();

  const [users, setUsers] = useState<(UserProfile & { status?: string; lastLoginAt?: number; tenantId?: string })[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [roleFilter, setRoleFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'graduated' | 'suspended'>('all');
  const [sortBy, setSortBy] = useState<UserSortOption>('name_asc');

  const [selectedUser, setSelectedUser] = useState<(UserProfile & { status?: string }) | null>(null);
  const [isManagingRoles, setIsManagingRoles] = useState(false);

  // Modal draft state
  const [draftPrimaryRole, setDraftPrimaryRole] = useState<Exclude<UserRole, null>>('teacher');
  const [draftAdditionalRoles, setDraftAdditionalRoles] = useState<Exclude<UserRole, null>[]>([]);
  const [draftStatus, setDraftStatus] = useState<'active' | 'suspended' | 'graduated'>('active');
  const [savingAccess, setSavingAccess] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  // Admin Password Reset state
  const [resetPasswordVal, setResetPasswordVal] = useState('');
  const [resetMustChange, setResetMustChange] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordMsg, setPasswordMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Zero-History Clean User Delete state (strictly NO force-delete)
  const [checkingDelete, setCheckingDelete] = useState(false);
  const [deleteEligibility, setDeleteEligibility] = useState<ZeroHistoryDeleteEvaluation | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleteReason, setDeleteReason] = useState('');
  const [deletingUser, setDeletingUser] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [brokenPhotoUids, setBrokenPhotoUids] = useState<Record<string, boolean>>({});
  const [zoomedUser, setZoomedUser] = useState<{
    name: string;
    email: string;
    roleLabel: string;
    photoUrl: string;
  } | null>(null);

  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10;

  useEffect(() => {
    if (!zoomedUser) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoomedUser(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [zoomedUser]);

  useEffect(() => {
    if (isVirtualMode) {
      const tenantId = activeTenant?.id;
      setUsers(
        (vUsers as any[]).filter(
          (u) =>
            !isHiddenPlatformAccount(u) &&
            (!tenantId ||
              !u.tenantId ||
              u.tenantId === 'default' ||
              u.tenantId === tenantId ||
              (currentUser && (u.uid === currentUser.uid || u.id === currentUser.uid)))
        )
      );
      setLoading(false);
    } else {
      fetchUsers();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVirtualMode, vUsers, activeTenant?.id, currentUser?.uid]);

  const fetchUsers = async () => {
    setLoading(true);
    try {
      const usersRef = collection(db, 'users');
      const q = query(usersRef, orderBy('createdAt', 'desc'));
      const tenantId = activeTenant?.id;

      const [querySnapshot, membershipSnap] = await Promise.all([
        getDocs(q),
        tenantId
          ? getDocs(query(collection(db, 'tenant_memberships'), where('tenantId', '==', tenantId))).catch(
              () => null
            )
          : Promise.resolve(null),
      ]);

      const memberUserIds = new Set<string>();
      const memberEmails = new Set<string>();
      if (membershipSnap) {
        membershipSnap.forEach((mDoc) => {
          const m = mDoc.data() as any;
          if (m?.userId) memberUserIds.add(String(m.userId));
          if (m?.email) memberEmails.add(String(m.email).trim().toLowerCase());
        });
      }

      const usersList: (UserProfile & { status?: string; lastLoginAt?: number; tenantId?: string })[] = [];
      querySnapshot.forEach((docSnap) => {
        const data = docSnap.data() as any;
        const normalized = { ...data, uid: data.uid || docSnap.id };
        if (isHiddenPlatformAccount(normalized)) return;

        const isCurrentActor = Boolean(currentUser && normalized.uid === currentUser.uid);
        const isTenantMember =
          memberUserIds.has(String(normalized.uid)) ||
          Boolean(normalized.email && memberEmails.has(String(normalized.email).trim().toLowerCase()));
        const matchesTenantField =
          !tenantId ||
          !normalized.tenantId ||
          normalized.tenantId === 'default' ||
          normalized.tenantId === tenantId;

        if (!matchesTenantField && !isTenantMember && !isCurrentActor) return;
        usersList.push(normalized);
      });

      setUsers(usersList);
    } catch (error) {
      console.error('Error fetching users:', error);
    } finally {
      setLoading(false);
    }
  };

  const openManageModal = (target: UserProfile & { status?: string }) => {
    setSelectedUser(target);
    const safePrimary = (
      target.role && (ASSIGNABLE_SCHOOL_ROLES as string[]).includes(target.role) ? target.role : 'teacher'
    ) as Exclude<UserRole, null>;
    setDraftPrimaryRole(safePrimary);
    setDraftAdditionalRoles(getVisibleSchoolAdditionalRoles(target).filter((r) => r !== safePrimary));
    setDraftStatus(
      target.status === 'suspended' ? 'suspended' : target.status === 'graduated' ? 'graduated' : 'active'
    );
    setModalError(null);
    setActionError(null);
    setActionSuccess(null);
    setResetPasswordVal('');
    setResetMustChange(false);
    setPasswordMsg(null);
    setCheckingDelete(false);
    setDeleteEligibility(null);
    setDeleteConfirmText('');
    setDeleteReason('');
    setDeletingUser(false);
    setDeleteError(null);
    setIsManagingRoles(true);
  };

  const handleCheckDeleteEligibility = async () => {
    if (!selectedUser) return;
    setCheckingDelete(true);
    setDeleteError(null);
    setDeleteEligibility(null);
    setDeleteConfirmText('');
    try {
      const qs = new URLSearchParams({
        targetUid: selectedUser.uid,
        ...(activeTenant?.id ? { tenantId: activeTenant.id } : {}),
      });
      const res = await fetch(`/api/auth/admin/delete-user-eligibility?${qs.toString()}`, {
        credentials: 'include',
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setDeleteError(json?.error || 'Gagal memeriksa kelayakan hapus akun.');
      } else {
        setDeleteEligibility({
          eligible: Boolean(json.eligible),
          code: json.code,
          reason: String(json.reason || ''),
          blockingTraces: Array.isArray(json.blockingTraces) ? json.blockingTraces : [],
          totalBlockingRecords: Number(json.totalBlockingRecords || 0),
        });
      }
    } catch {
      setDeleteError('Gagal terhubung ke server untuk memeriksa jejak data akun.');
    } finally {
      setCheckingDelete(false);
    }
  };

  const handleDeleteCleanUser = async () => {
    if (!selectedUser || !deleteEligibility?.eligible) return;
    if (deleteConfirmText.trim().toUpperCase() !== 'HAPUS') {
      setDeleteError('Ketik kata HAPUS pada kotak konfirmasi untuk melanjutkan.');
      return;
    }
    setDeletingUser(true);
    setDeleteError(null);
    try {
      const res = await fetch('/api/auth/admin/delete-user', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          targetUid: selectedUser.uid,
          tenantId: activeTenant?.id,
          confirmText: deleteConfirmText.trim(),
          reason: deleteReason.trim(),
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setDeleteError(json?.error || 'Gagal menghapus akun.');
        if (Array.isArray(json?.blockingTraces) && json.blockingTraces.length > 0) {
          setDeleteEligibility({
            eligible: false,
            code: json.code || 'HAS_OPERATIONAL_HISTORY',
            reason: json.error || 'Akun memiliki jejak data operasional.',
            blockingTraces: json.blockingTraces,
            totalBlockingRecords: json.blockingTraces.reduce(
              (s: number, t: any) => s + Number(t?.count || 0),
              0
            ),
          });
        }
        return;
      }

      setActionSuccess(
        json.message || `Akun bersih ${selectedUser.name || selectedUser.email} berhasil dihapus permanen.`
      );
      setIsManagingRoles(false);
      setSelectedUser(null);
      await fetchUsers();
    } catch {
      setDeleteError('Gagal terhubung ke server saat menghapus akun.');
    } finally {
      setDeletingUser(false);
    }
  };

  const handleAdminResetPassword = async () => {
    if (!selectedUser || !resetPasswordVal.trim()) return;
    setSavingPassword(true);
    setPasswordMsg(null);
    try {
      const res = await fetch('/api/auth/admin/set-user-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          targetUid: selectedUser.uid,
          newPassword: resetPasswordVal.trim(),
          mustChangePassword: resetMustChange,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setPasswordMsg({ type: 'err', text: json?.error || 'Gagal mengatur password.' });
      } else {
        setPasswordMsg({ type: 'ok', text: json.message || 'Password berhasil diperbarui.' });
        setResetPasswordVal('');
      }
    } catch {
      setPasswordMsg({ type: 'err', text: 'Gagal terhubung ke server autentikasi.' });
    } finally {
      setSavingPassword(false);
    }
  };

  const toggleDraftAdditionalRole = (roleKey: Exclude<UserRole, null>) => {
    if (roleKey === draftPrimaryRole) return;
    setDraftAdditionalRoles((prev) =>
      prev.includes(roleKey) ? prev.filter((r) => r !== roleKey) : [...prev, roleKey]
    );
  };

  const handlePrimaryRoleChange = (nextRole: Exclude<UserRole, null>) => {
    setDraftPrimaryRole(nextRole);
    setDraftAdditionalRoles((prev) => prev.filter((r) => r !== nextRole));
  };

  const handleSaveUserAccess = async () => {
    if (!currentUser || !selectedUser) return;
    setSavingAccess(true);
    setModalError(null);
    try {
      const res = await roleManagementService.updateUserAccess({
        actorId: currentUser.uid,
        actorEmail: currentUser.email || undefined,
        tenantId: activeTenant?.id,
        targetUserId: selectedUser.uid,
        primaryRole: draftPrimaryRole,
        additionalRoles: draftAdditionalRoles,
        status: draftStatus,
      });

      if (res.isFailure) {
        setModalError(res.getError() || 'Gagal memperbarui peran & status pengguna.');
        return;
      }

      setActionSuccess(
        `Akses ${selectedUser.name || selectedUser.email} diperbarui: Utama ${getSchoolRoleLabel(draftPrimaryRole)}${
          draftAdditionalRoles.length > 0
            ? ` (+ ${draftAdditionalRoles.map(getSchoolRoleLabel).join(', ')})`
            : ''
        } • Status ${draftStatus === 'suspended' ? 'Nonaktif' : draftStatus === 'graduated' ? 'Lulus (Alumni)' : 'Aktif'}.`
      );
      setIsManagingRoles(false);
      setSelectedUser(null);

      if (isVirtualMode) {
        setUsers((prev) =>
          prev.map((u) =>
            u.uid === selectedUser.uid
              ? { ...u, role: draftPrimaryRole, additionalRoles: draftAdditionalRoles, status: draftStatus }
              : u
          )
        );
      } else {
        await fetchUsers();
      }
      if (selectedUser.uid === currentUser.uid) {
        await refreshProfile();
      }
    } catch (err: any) {
      setModalError(err?.message || 'Terjadi kesalahan saat menyimpan perubahan akses.');
    } finally {
      setSavingAccess(false);
    }
  };

  const handleSyncMemberships = async () => {
    if (!activeTenant?.id) {
      setActionError('Tenant aktif tidak ditemukan. Muat ulang halaman terlebih dahulu.');
      return;
    }
    setIsSyncing(true);
    setActionError(null);
    setActionSuccess(null);
    try {
      let syncCount = 0;
      for (const u of users) {
        if (!u.role || isHiddenPlatformAccount(u)) continue;
        const q = query(
          collection(db, 'tenant_memberships'),
          where('userId', '==', u.uid),
          where('tenantId', '==', activeTenant.id)
        );
        const snap = await getDocs(q);
        if (snap.empty) {
          await addDoc(collection(db, 'tenant_memberships'), {
            userId: u.uid,
            tenantId: activeTenant.id,
            roles: [u.role, ...getVisibleSchoolAdditionalRoles(u)],
            permissions: u.role === 'super_admin' || u.role === 'admin' ? ['*'] : ['dashboard:access'],
            status: u.status === 'suspended' ? 'SUSPENDED' : 'ACTIVE',
            joinedAt: Date.now(),
          });
          syncCount++;
        }
      }
      setActionSuccess(
        syncCount > 0
          ? `Berhasil mensinkronisasi ${syncCount} pengguna ke tenant ${activeTenant.name || activeTenant.id}.`
          : `Semua pengguna sekolah sudah tersinkronisasi dengan ${activeTenant.name || activeTenant.id}.`
      );
    } catch (err: any) {
      setActionError('Gagal sinkronisasi: ' + err.message);
    } finally {
      setIsSyncing(false);
    }
  };

  const filteredUsers = useMemo(() => {
    const filtered = users.filter((u) => {
      const search = searchTerm.toLowerCase();
      const visibleExtras = getVisibleSchoolAdditionalRoles(u);
      const matchesSearch =
        (u.name || '').toLowerCase().includes(search) ||
        (u.email || '').toLowerCase().includes(search) ||
        getSchoolRoleLabel(u.role).toLowerCase().includes(search) ||
        (u.role && u.role.toLowerCase().includes(search));

      const matchesRole =
        roleFilter === 'all' || u.role === roleFilter || visibleExtras.includes(roleFilter as any);

      const isSuspended = u.status === 'suspended';
      const isGraduated = u.status === 'graduated';
      const matchesStatus =
        statusFilter === 'all' ||
        (statusFilter === 'active' && !isSuspended && !isGraduated) ||
        (statusFilter === 'graduated' && isGraduated) ||
        (statusFilter === 'suspended' && isSuspended);

      return matchesSearch && matchesRole && matchesStatus;
    });

    return [...filtered].sort((a, b) => {
      if (sortBy === 'name_desc') {
        return comparePersonName(a.name || a.email, b.name || b.email, 'desc');
      }
      if (sortBy === 'class_asc') {
        const clsCmp = compareClassName((a as any).className, (b as any).className, 'asc');
        return clsCmp !== 0 ? clsCmp : comparePersonName(a.name || a.email, b.name || b.email, 'asc');
      }
      if (sortBy === 'role_asc') {
        const roleCmp = compareTextId(getSchoolRoleLabel(a.role), getSchoolRoleLabel(b.role), 'asc');
        return roleCmp !== 0 ? roleCmp : comparePersonName(a.name || a.email, b.name || b.email, 'asc');
      }
      if (sortBy === 'newest') {
        const tsCmp = compareTimestamp((a as any).createdAt, (b as any).createdAt, 'desc');
        return tsCmp !== 0 ? tsCmp : comparePersonName(a.name || a.email, b.name || b.email, 'asc');
      }
      return comparePersonName(a.name || a.email, b.name || b.email, 'asc');
    });
  }, [users, searchTerm, roleFilter, statusFilter, sortBy]);

  const paginatedUsers = filteredUsers.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);
  const selectedPrimaryMeta = SCHOOL_ROLES_META.find((m) => m.key === draftPrimaryRole);

  const actorOperator = realProfile || profile;
  const actorCanSelfAssignPrincipal = isExplicitPrincipalOrPlatform(
    normalizeRoleList(actorOperator?.role, actorOperator?.additionalRoles)
  );
  const isEditingOwnAccount = Boolean(
    selectedUser && currentUser && selectedUser.uid === currentUser.uid
  );
  const selectedUserAlreadyPrincipal = hasPrincipalRole(
    normalizeRoleList(selectedUser?.role, selectedUser?.additionalRoles)
  );
  const blockSelfPrincipalAssignment =
    isEditingOwnAccount && !actorCanSelfAssignPrincipal && !selectedUserAlreadyPrincipal;
  const draftWillTouchPrincipalRole = Boolean(
    selectedUser &&
      selectedUserAlreadyPrincipal !==
        (draftPrimaryRole === 'admin' || draftAdditionalRoles.includes('admin'))
  );

  return (
    <div className="space-y-6">
      {actionError && (
        <div className="p-4 bg-red-50 text-red-800 border border-red-200 rounded-lg flex items-center text-sm">
          <AlertTriangle className="w-5 h-5 mr-2 flex-shrink-0" /> {actionError}
        </div>
      )}
      {actionSuccess && (
        <div className="p-4 bg-green-50 text-green-800 border border-green-200 rounded-lg flex items-center text-sm">
          <CheckCircle className="w-5 h-5 mr-2 flex-shrink-0" /> {actionSuccess}
        </div>
      )}

      <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
        <div className="p-4 sm:p-5 border-b border-gray-100 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h3 className="text-lg font-bold text-gray-900 flex items-center gap-2">
              <Users className="w-5 h-5 text-blue-600" />
              Manajemen Pengguna &amp; Rotasi Peran Sekolah
            </h3>
            <p className="text-xs text-gray-500 mt-0.5">
              Total {filteredUsers.length} pengguna sekolah — ubah jabatan pokok, peran rangkap, atau status akun mutasi/pensiun.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleSyncMemberships}
              disabled={isSyncing}
              className="bg-blue-50 text-blue-700 hover:bg-blue-100 px-3.5 py-2 rounded-lg font-medium text-sm transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              {isSyncing ? 'Sinkronisasi...' : 'Sinkronisasi Keanggotaan'}
            </button>
            <select
              value={roleFilter}
              onChange={(e) => {
                setRoleFilter(e.target.value);
                setCurrentPage(1);
              }}
              className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
            >
              <option value="all">Semua Peran</option>
              {SCHOOL_ROLES_META.map((r) => (
                <option key={r.key} value={r.key}>
                  {r.label}
                </option>
              ))}
            </select>

            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as any);
                setCurrentPage(1);
              }}
              className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
            >
              <option value="all">Semua Status</option>
              <option value="active">Aktif</option>
              <option value="graduated">Lulus (Alumni)</option>
              <option value="suspended">Nonaktif</option>
            </select>

            <TableSortControl
              value={sortBy}
              onChange={(next) => {
                setSortBy(next);
                setCurrentPage(1);
              }}
              options={USER_SORT_OPTIONS}
            />

            <div className="relative flex-1 sm:flex-initial">
              <Search className="w-4 h-4 absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                placeholder="Cari nama, email..."
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  setCurrentPage(1);
                }}
                className="pl-9 pr-4 py-2 border border-gray-300 rounded-lg text-sm w-full sm:w-56 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          </div>
        </div>

        {loading ? (
          <div className="p-10 flex justify-center">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead className="bg-gray-50 border-b border-gray-100">
                <tr>
                  <th className="px-6 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wider">Profil</th>
                  <th className="px-6 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wider">Peran Sekolah</th>
                  <th className="px-6 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wider">Status</th>
                  <th className="px-6 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wider text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {paginatedUsers.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-6 py-10 text-center text-sm text-gray-500">
                      Tidak ada pengguna sekolah yang cocok dengan filter pencarian.
                    </td>
                  </tr>
                ) : (
                  paginatedUsers.map((user) => {
                    const visibleExtras = getVisibleSchoolAdditionalRoles(user);
                    const isSuspended = user.status === 'suspended';
                    const photoUrl = !brokenPhotoUids[user.uid] ? resolveUserPhotoUrl(user) : '';
                    const displayName = user.name || 'Tanpa Nama';
                    return (
                      <tr key={user.uid} className={`hover:bg-gray-50 transition-colors ${isSuspended ? 'bg-gray-50/70 opacity-75' : ''}`}>
                        <td className="px-6 py-4">
                          <div className="flex items-center">
                            {photoUrl ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setZoomedUser({
                                    name: displayName,
                                    email: user.email || '',
                                    roleLabel: getSchoolRoleLabel(user.role),
                                    photoUrl,
                                  })
                                }
                                title="Klik untuk memperbesar foto profil"
                                className="h-[52px] w-[52px] flex-shrink-0 rounded-xl overflow-hidden border border-gray-200 bg-gray-100 shadow-2xs hover:ring-2 hover:ring-blue-400 transition-all cursor-zoom-in focus:outline-none focus:ring-2 focus:ring-blue-500"
                              >
                                <img
                                  src={photoUrl}
                                  alt={displayName}
                                  loading="lazy"
                                  referrerPolicy="no-referrer"
                                  onError={() =>
                                    setBrokenPhotoUids((prev) => ({ ...prev, [user.uid]: true }))
                                  }
                                  className="h-full w-full object-cover object-top"
                                />
                              </button>
                            ) : (
                              <div
                                className={`h-[52px] w-[52px] flex-shrink-0 rounded-xl flex items-center justify-center font-bold text-base border ${
                                  isSuspended
                                    ? 'bg-red-50 text-red-700 border-red-100'
                                    : 'bg-blue-50 text-blue-700 border-blue-100'
                                }`}
                              >
                                {(user.name || user.email || '?').charAt(0).toUpperCase()}
                              </div>
                            )}
                            <div className="ml-4">
                              <div className="text-sm font-bold text-gray-900 flex items-center gap-2">
                                {displayName}
                                {user.uid === currentUser?.uid && (
                                  <span className="text-[10px] font-semibold bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded">
                                    Anda
                                  </span>
                                )}
                              </div>
                              <div className="text-xs text-gray-500">{user.email}</div>
                              <div className="text-[11px] text-gray-400 mt-0.5">
                                Login terakhir: {user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString('id-ID') : '-'}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-6 py-4">
                          <div className="flex flex-wrap gap-1.5">
                            <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold bg-blue-100 text-blue-800 border border-blue-200">
                              Utama: {getSchoolRoleLabel(user.role)}
                            </span>
                            {visibleExtras.map((ar) => (
                              <span
                                key={ar}
                                className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium bg-gray-100 text-gray-700 border border-gray-200"
                              >
                                + {getSchoolRoleLabel(ar)}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          {isSuspended ? (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-red-100 text-red-700">
                              <UserX className="w-3.5 h-3.5" /> Nonaktif
                            </span>
                          ) : user.status === 'graduated' ? (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-violet-100 text-violet-800">
                              <GraduationCap className="w-3.5 h-3.5" /> Alumni
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-700">
                              <UserCheck className="w-3.5 h-3.5" /> Aktif
                            </span>
                          )}
                        </td>
                        <td className="px-6 py-4 text-right text-sm font-medium whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => openManageModal(user)}
                            className="text-blue-600 hover:text-blue-900 bg-blue-50 hover:bg-blue-100 px-3 py-1.5 rounded-lg transition-colors inline-flex items-center"
                          >
                            <Shield className="w-4 h-4 mr-1.5" /> Kelola Peran
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {!loading && filteredUsers.length > itemsPerPage && (
          <div className="px-6 py-4 border-t border-gray-100 flex items-center justify-between bg-gray-50">
            <span className="text-sm text-gray-500">
              Menampilkan {(currentPage - 1) * itemsPerPage + 1} -{' '}
              {Math.min(currentPage * itemsPerPage, filteredUsers.length)} dari {filteredUsers.length} pengguna
            </span>
            <div className="flex space-x-2">
              <button
                onClick={() => setCurrentPage((prev) => Math.max(prev - 1, 1))}
                disabled={currentPage === 1}
                className="px-3 py-1 border border-gray-300 rounded-md text-sm font-medium text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                Sebelumnya
              </button>
              <button
                onClick={() => setCurrentPage((prev) => Math.min(prev + 1, Math.ceil(filteredUsers.length / itemsPerPage)))}
                disabled={currentPage >= Math.ceil(filteredUsers.length / itemsPerPage)}
                className="px-3 py-1 border border-gray-300 rounded-md text-sm font-medium text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                Selanjutnya
              </button>
            </div>
          </div>
        )}
      </div>

      {/* MODAL KELOLA PERAN UTAMA, PERAN RANGKAP, & STATUS AKUN */}
      {isManagingRoles && selectedUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl shadow-xl max-w-2xl w-full max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center">
              <h2 className="text-lg font-bold text-gray-900 flex items-center">
                <Shield className="w-5 h-5 mr-2 text-blue-600" />
                Kelola Peran &amp; Status Pengguna
              </h2>
              <button
                type="button"
                onClick={() => setIsManagingRoles(false)}
                className="text-gray-400 hover:text-gray-600 p-1 rounded-full hover:bg-gray-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-6">
              {(() => {
                const modalPhotoUrl = !brokenPhotoUids[selectedUser.uid]
                  ? resolveUserPhotoUrl(selectedUser)
                  : '';
                const modalDisplayName = selectedUser.name || 'Tanpa Nama';
                return (
                  <div className="bg-gray-50 p-4 rounded-xl border border-gray-200 flex items-center justify-between gap-4">
                    <div className="flex items-center gap-3.5 min-w-0">
                      {modalPhotoUrl ? (
                        <button
                          type="button"
                          onClick={() =>
                            setZoomedUser({
                              name: modalDisplayName,
                              email: selectedUser.email || '',
                              roleLabel: getSchoolRoleLabel(selectedUser.role),
                              photoUrl: modalPhotoUrl,
                            })
                          }
                          title="Klik untuk memperbesar foto profil"
                          className="h-16 w-16 flex-shrink-0 rounded-xl overflow-hidden border border-gray-200 bg-white shadow-xs hover:ring-2 hover:ring-blue-400 transition-all cursor-zoom-in"
                        >
                          <img
                            src={modalPhotoUrl}
                            alt={modalDisplayName}
                            referrerPolicy="no-referrer"
                            onError={() =>
                              setBrokenPhotoUids((prev) => ({ ...prev, [selectedUser.uid]: true }))
                            }
                            className="h-full w-full object-cover object-top"
                          />
                        </button>
                      ) : (
                        <div className="h-16 w-16 flex-shrink-0 rounded-xl bg-blue-50 border border-blue-100 text-blue-700 flex items-center justify-center font-bold text-xl">
                          {(selectedUser.name || selectedUser.email || '?').charAt(0).toUpperCase()}
                        </div>
                      )}
                      <div className="min-w-0">
                        <h4 className="font-bold text-gray-900 truncate">{modalDisplayName}</h4>
                        <p className="text-sm text-gray-500 truncate">{selectedUser.email}</p>
                      </div>
                    </div>
                    <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-blue-100 text-blue-800 shrink-0">
                      Saat ini: {getSchoolRoleLabel(selectedUser.role)}
                    </span>
                  </div>
                );
              })()}

              {modalError && (
                <div className="p-3.5 bg-red-50 text-red-800 border border-red-200 rounded-xl flex items-start gap-2 text-xs font-medium">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{modalError}</span>
                </div>
              )}

              {/* 1. PERAN UTAMA */}
              <div className="space-y-2">
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider">
                  1. Peran Utama (Jabatan Pokok)
                </label>
                <select
                  value={draftPrimaryRole}
                  onChange={(e) => handlePrimaryRoleChange(e.target.value as Exclude<UserRole, null>)}
                  className="w-full border border-gray-300 rounded-xl px-3.5 py-2.5 text-sm font-medium bg-white outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                >
                  {SCHOOL_ROLES_META.map((r) => (
                    <option
                      key={r.key}
                      value={r.key}
                      disabled={r.key === 'admin' && blockSelfPrincipalAssignment}
                    >
                      {r.label}
                      {r.key === 'admin' && blockSelfPrincipalAssignment
                        ? ' (Terkunci — Pemisahan Wewenang)'
                        : ''}
                    </option>
                  ))}
                </select>
                {selectedPrimaryMeta && (
                  <p className="text-xs text-gray-500">{selectedPrimaryMeta.desc}</p>
                )}
                {blockSelfPrincipalAssignment && (
                  <p className="text-[11px] font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                    <strong>Pemisahan Wewenang (Enterprise RBAC):</strong> Admin Sekolah tidak dapat mengangkat akunnya sendiri menjadi Kepala Sekolah.
                  </p>
                )}
                {draftWillTouchPrincipalRole && !blockSelfPrincipalAssignment && (
                  <p className="text-[11px] font-medium text-blue-800 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">
                    <strong>Audit Keamanan Aktif:</strong> Penetapan atau pencabutan peran <strong>Kepala Sekolah</strong> akan dicatat otomatis di Log Sistem dan mengirim notifikasi peringatan ke akun Kepala Sekolah aktif.
                  </p>
                )}
              </div>

              {/* 2. PERAN RANGKAP SEKOLAH */}
              <div className="space-y-2.5">
                <div>
                  <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider">
                    2. Peran Rangkap Sekolah (Multi-Jabatan)
                  </label>
                  <p className="text-xs text-gray-500 mt-0.5">
                    Centang jabatan tambahan jika pengguna merangkap tugas (misal Guru yang juga menjabat Kepala Sekolah, Waka Kurikulum, Bendahara, atau Panitia PPDB).
                  </p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {SCHOOL_ROLES_META.map((r) => {
                    const isPrimary = r.key === draftPrimaryRole;
                    const isLockedPrincipal = r.key === 'admin' && blockSelfPrincipalAssignment;
                    const checked = isPrimary || draftAdditionalRoles.includes(r.key);
                    return (
                      <label
                        key={r.key}
                        className={`flex items-start gap-2.5 p-3 rounded-xl border transition-colors ${
                          isPrimary
                            ? 'bg-blue-50/70 border-blue-200 cursor-not-allowed'
                            : isLockedPrincipal
                            ? 'bg-gray-100/80 border-gray-200 opacity-65 cursor-not-allowed'
                            : checked
                            ? 'bg-indigo-50/60 border-indigo-300 cursor-pointer'
                            : 'bg-white border-gray-200 hover:bg-gray-50 cursor-pointer'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={isPrimary || isLockedPrincipal}
                          onChange={() => {
                            if (isLockedPrincipal) return;
                            toggleDraftAdditionalRole(r.key);
                          }}
                          className="mt-0.5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                        />
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-gray-900 flex items-center gap-1.5 flex-wrap">
                            <span>{r.label}</span>
                            {isPrimary && (
                              <span className="text-[10px] font-bold bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded">
                                Utama
                              </span>
                            )}
                            {isLockedPrincipal && (
                              <span className="text-[10px] font-bold bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded">
                                Terkunci
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-gray-500 leading-snug mt-0.5">{r.desc}</p>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* 3. STATUS AKUN */}
              <div className="space-y-2.5 pt-2 border-t border-gray-100">
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider">
                  3. Status Akses Akun di Sekolah
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setDraftStatus('active')}
                    className={`p-3 rounded-xl border text-left transition-colors ${
                      draftStatus === 'active'
                        ? 'bg-emerald-50 border-emerald-400 ring-1 ring-emerald-200'
                        : 'bg-white border-gray-200 hover:bg-gray-50'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 font-bold text-xs text-emerald-800">
                      <UserCheck className="w-4 h-4 shrink-0" /> Aktif
                    </div>
                    <p className="text-[11px] text-gray-600 mt-0.5">
                      Login penuh sesuai peran di sekolah.
                    </p>
                  </button>
                  <button
                    type="button"
                    disabled={draftPrimaryRole !== 'student' && selectedUser.status !== 'graduated'}
                    onClick={() => setDraftStatus('graduated')}
                    className={`p-3 rounded-xl border text-left transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                      draftStatus === 'graduated'
                        ? 'bg-violet-50 border-violet-400 ring-1 ring-violet-200'
                        : 'bg-white border-gray-200 hover:bg-gray-50'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 font-bold text-xs text-violet-800">
                      <GraduationCap className="w-4 h-4 shrink-0" /> Lulus (Alumni)
                    </div>
                    <p className="text-[11px] text-gray-600 mt-0.5">
                      Login Google-Only khusus baca buku berlisensi miliknya.
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDraftStatus('suspended')}
                    className={`p-3 rounded-xl border text-left transition-colors ${
                      draftStatus === 'suspended'
                        ? 'bg-red-50 border-red-400 ring-1 ring-red-200'
                        : 'bg-white border-gray-200 hover:bg-gray-50'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 font-bold text-xs text-red-800">
                      <UserX className="w-4 h-4 shrink-0" /> Nonaktif
                    </div>
                    <p className="text-[11px] text-gray-600 mt-0.5">
                      Cabut akses login tanpa menghapus arsip.
                    </p>
                  </button>
                </div>
              </div>

              {/* 4. ATUR / RESET PASSWORD LOGIN HYBRID */}
              {!isVirtualMode && (
                <div className="space-y-2.5 pt-3 border-t border-gray-100">
                  <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider flex items-center gap-1.5">
                    <KeyRound className="w-3.5 h-3.5 text-amber-600" />
                    4. Atur / Reset Password Login Hybrid
                  </label>
                  {draftStatus === 'graduated' || selectedUser.status === 'graduated' ? (
                    <div className="p-3 rounded-xl bg-violet-50 border border-violet-200 text-xs text-violet-800">
                      Akun <strong>Alumni</strong> dikunci hanya menggunakan <strong>Login Google</strong> demi keamanan lisensi buku digital dan mencegah pembagian password.
                    </div>
                  ) : (
                    <div className="p-3.5 rounded-xl bg-amber-50/60 border border-amber-200 space-y-2.5">
                      <p className="text-[11px] text-amber-900">
                        Opsional: Berikan password awal agar pengguna dapat masuk memakai <strong>Email / NISN + Password</strong> (selain tombol Google).
                      </p>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="text"
                          value={resetPasswordVal}
                          onChange={(e) => setResetPasswordVal(e.target.value)}
                          placeholder="Password baru (min. 6 karakter)"
                          className="flex-1 px-3 py-2 text-xs rounded-lg border border-amber-300 bg-white focus:outline-none focus:ring-2 focus:ring-amber-400"
                        />
                        <button
                          type="button"
                          disabled={savingPassword || resetPasswordVal.trim().length < 6}
                          onClick={handleAdminResetPassword}
                          className="px-3.5 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white text-xs font-bold whitespace-nowrap"
                        >
                          {savingPassword ? 'Menyimpan...' : 'Simpan Password'}
                        </button>
                      </div>
                      <label className="flex items-center gap-2 text-[11px] text-amber-900 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={resetMustChange}
                          onChange={(e) => setResetMustChange(e.target.checked)}
                          className="rounded accent-amber-600"
                        />
                        Sarankan pengguna mengganti password setelah login
                      </label>
                      {passwordMsg && (
                        <p className={`text-xs font-semibold ${passwordMsg.type === 'ok' ? 'text-emerald-700' : 'text-red-700'}`}>
                          {passwordMsg.text}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* 5. HAPUS PERMANEN KHUSUS AKUN BERSIH (ZERO-HISTORY ONLY — NO FORCE DELETE) */}
              {!isVirtualMode && selectedUser.uid !== currentUser?.uid && (
                <div className="space-y-2.5 pt-3 border-t border-gray-100">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-bold text-gray-700 uppercase tracking-wider flex items-center gap-1.5">
                      <Trash2 className="w-3.5 h-3.5 text-rose-600" />
                      5. Hapus Permanen Khusus Akun Bersih
                    </label>
                    <button
                      type="button"
                      disabled={checkingDelete || deletingUser}
                      onClick={handleCheckDeleteEligibility}
                      className="px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold transition-colors disabled:opacity-50"
                    >
                      {checkingDelete
                        ? 'Memeriksa jejak data...'
                        : deleteEligibility
                          ? 'Periksa Ulang Jejak Data'
                          : 'Cek Kelayakan Hapus Akun Bersih'}
                    </button>
                  </div>
                  <p className="text-[11px] text-gray-500">
                    Khusus membersihkan <strong>akun kembar atau salah pendaftaran awal</strong> dengan <strong>0 jejak data</strong> (jadwal, absensi, nilai, SPP, SK, RPP/Prota, LMS, maupun CBT). Akun yang sudah beraktivitas otomatis terkunci demi keutuhan arsip sekolah.
                  </p>

                  {deleteError && (
                    <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                      <span>{deleteError}</span>
                    </div>
                  )}

                  {deleteEligibility && !deleteEligibility.eligible && (
                    <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                      <div className="flex items-start gap-2 text-xs font-semibold text-slate-800">
                        <Lock className="w-4 h-4 shrink-0 mt-0.5 text-slate-500" />
                        <span>Hapus Permanen Terkunci</span>
                      </div>
                      <p className="text-xs text-slate-600 leading-relaxed">{deleteEligibility.reason}</p>
                      {deleteEligibility.blockingTraces.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {deleteEligibility.blockingTraces.map((tr) => (
                            <span
                              key={tr.key}
                              className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200"
                            >
                              {tr.label}: {tr.count}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {deleteEligibility && deleteEligibility.eligible && (
                    <div className="p-4 rounded-xl bg-rose-50/70 border border-rose-200 space-y-3">
                      <div className="flex items-start gap-2 text-xs text-rose-900">
                        <CheckCircle className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
                        <div>
                          <div className="font-bold text-rose-950">Akun Bersih Terverifikasi (0 Jejak Data)</div>
                          <p className="text-[11px] text-rose-800 mt-0.5">
                            Penghapusan ini akan membersihkan profil pengguna, keanggotaan sekolah, dan kredensial login (email/Google/NISN) secara permanen serta dicatat di Log Sistem. Tindakan ini tidak dapat dibatalkan.
                          </p>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <input
                          type="text"
                          value={deleteReason}
                          onChange={(e) => setDeleteReason(e.target.value)}
                          placeholder="Alasan hapus (misal: Akun kembar / salah ketik email)"
                          className="w-full px-3 py-2 text-xs rounded-lg border border-rose-200 bg-white focus:outline-none focus:ring-2 focus:ring-rose-400"
                        />
                        <div className="flex flex-col sm:flex-row gap-2">
                          <input
                            type="text"
                            value={deleteConfirmText}
                            onChange={(e) => setDeleteConfirmText(e.target.value)}
                            placeholder="Ketik HAPUS untuk konfirmasi"
                            className="flex-1 px-3 py-2 text-xs font-mono rounded-lg border border-rose-300 bg-white focus:outline-none focus:ring-2 focus:ring-rose-400"
                          />
                          <button
                            type="button"
                            disabled={
                              deletingUser || deleteConfirmText.trim().toUpperCase() !== 'HAPUS'
                            }
                            onClick={handleDeleteCleanUser}
                            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white text-xs font-bold whitespace-nowrap transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            {deletingUser ? 'Menghapus...' : 'Hapus Permanen Akun'}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded-lg p-3">
                Setiap perubahan peran &amp; status otomatis menyinkronkan keanggotaan sekolah (<code>tenant_memberships</code>) dan tercatat di <strong>Log Sistem</strong> untuk audit internal.
              </div>
            </div>

            <div className="px-6 py-4 bg-gray-50 border-t border-gray-100 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setIsManagingRoles(false)}
                disabled={savingAccess}
                className="px-4 py-2 rounded-xl border border-gray-300 bg-white text-gray-700 text-sm font-medium hover:bg-gray-50"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={handleSaveUserAccess}
                disabled={savingAccess}
                className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold shadow-sm disabled:opacity-50"
              >
                <Save className="w-4 h-4" />
                {savingAccess ? 'Menyimpan...' : 'Simpan Perubahan Akses'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* LIGHTBOX PRATINJAU FOTO PROFIL (RINGAN, TANPA QUERY TAMBAHAN) */}
      {zoomedUser && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/65 backdrop-blur-xs p-4"
          onClick={() => setZoomedUser(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl max-w-xs w-full p-4 space-y-3 relative"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setZoomedUser(null)}
              aria-label="Tutup pratinjau foto"
              className="absolute top-3 right-3 p-1.5 rounded-full bg-white/90 text-gray-500 hover:text-gray-800 hover:bg-gray-100 shadow-xs"
            >
              <X className="w-4 h-4" />
            </button>
            <div className="w-60 h-60 mx-auto rounded-2xl overflow-hidden border border-gray-200 bg-gray-100">
              <img
                src={zoomedUser.photoUrl}
                alt={zoomedUser.name}
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover object-top"
              />
            </div>
            <div className="text-center space-y-0.5">
              <div className="font-bold text-sm text-gray-900">{zoomedUser.name}</div>
              {zoomedUser.email && <div className="text-xs text-gray-500 break-all">{zoomedUser.email}</div>}
              <div className="pt-1">
                <span className="inline-block text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">
                  {zoomedUser.roleLabel}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
