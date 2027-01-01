import React, { useState } from 'react';
import { useAuth, UserRole } from '../contexts/AuthContext';
import { useVirtualMode } from '../contexts/VirtualModeContext';
import { useTenant } from '../foundation/tenant/TenantContext';
import { useOnboarding } from '../contexts/OnboardingContext';
import { LogOut, ChevronDown, UserSquare2, Users, Menu, X } from 'lucide-react';
import { auth } from "../lib/firebase";
import GlobalPeriodContextBar from './GlobalPeriodContextBar';
import VirtualModeBanner from './VirtualModeBanner';
import PublicDemoBar from './PublicDemoBar';
import { DEMO_SCHOOL_LOGO_SVG, DEMO_SCHOOL_NAME } from '../foundation/sandbox/demoSchoolSeed';

import UpdatePrompt from './UpdatePrompt';
import SponsoredAdSlot from './ads/SponsoredAdSlot';
import NotificationBellMenu, { unregisterCurrentDeviceToken } from './notifications/NotificationBellMenu';
import { canSwitchToRole, normalizeRoleList } from '../foundation/security/executiveRbac';
import { isPtkStaffRole } from '../domains/teacher/staffProfileUtils';

const StaffProfilePanel = React.lazy(() => import('./shared/StaffProfilePanel'));

export default function Layout({ children }: { children: React.ReactNode }) {
  const { profile, realProfile, isImpersonating, isPublicDemo, impersonateUser, activeRole, switchRole, cbtCapabilities } = useAuth();
  const { isVirtualMode } = useVirtualMode();
  const { activeTenant } = useTenant();
  const { readiness } = useOnboarding();
  const [isRoleDropdownOpen, setIsRoleDropdownOpen] = useState(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isStaffProfileOpen, setIsStaffProfileOpen] = useState(false);
  const canOpenStaffProfile =
    !isPublicDemo && (isPtkStaffRole(activeRole) || isPtkStaffRole(profile?.role));

  const displaySchoolName = isPublicDemo
    ? DEMO_SCHOOL_NAME
    : readiness?.existingData?.schoolName ||
      activeTenant?.name ||
      'SMAS ISLAM DIPONEGORO WAGIR';
  const displaySchoolLogo = isPublicDemo
    ? DEMO_SCHOOL_LOGO_SVG
    : readiness?.existingData?.logoUrl || '/logo.png';

  const handleLogout = async () => {
    await unregisterCurrentDeviceToken();
    auth.signOut();
  };

  const getRoleLabel = (role: UserRole) => {
    switch (role) {
      case 'student': return 'Siswa';
      case 'teacher': return 'Guru';
      case 'curriculum': return 'Kurikulum';
      case 'exam_committee': return 'Panitia / Operator Ujian';
      case 'admin': return 'Kepala Sekolah';
      case 'tu': return 'Tata Usaha';
      case 'bendahara': return 'Bendahara / Kasir';
      case 'super_admin': return 'Admin Sekolah';
      case 'admission_staff': return 'Panitia PPDB';
      case 'platform_admin': return 'Platform Admin';
      case 'platform_support': return 'Platform Support';
      default: return 'User';
    }
  };

  const allRoles: { id: UserRole, label: string }[] = [
    { id: 'platform_admin', label: 'Platform Admin' },
    { id: 'platform_support', label: 'Platform Support' },
    { id: 'super_admin', label: 'Admin Sekolah' },
    { id: 'admin', label: 'Kepala Sekolah' },
    { id: 'curriculum', label: 'Kurikulum' },
    { id: 'exam_committee', label: 'Panitia / Operator Ujian' },
    { id: 'tu', label: 'Tata Usaha' },
    { id: 'admission_staff', label: 'Panitia PPDB' },
    { id: 'bendahara', label: 'Bendahara / Kasir' },
    { id: 'teacher', label: 'Guru' },
    { id: 'student', label: 'Siswa' },
    { id: 'parent', label: 'Orang Tua' },
  ];
  
  const isDevMode = import.meta.env.DEV;
  const effectiveOperator = realProfile || profile;
  const effectiveOperatorRoles = normalizeRoleList(
    effectiveOperator?.role,
    effectiveOperator?.additionalRoles
  );
  if (cbtCapabilities?.hasActiveDelegation && !effectiveOperatorRoles.includes('exam_committee')) {
    effectiveOperatorRoles.push('exam_committee');
  }
  const isSuperAdmin = effectiveOperator?.role === 'super_admin';
  const isTestModeAllowed = isSuperAdmin && (isDevMode || isVirtualMode);
  const isRoleSwitchAllowed =
    !isPublicDemo &&
    (isSuperAdmin ||
      Boolean(cbtCapabilities?.hasActiveDelegation) ||
      Boolean(effectiveOperator?.additionalRoles && effectiveOperator.additionalRoles.length > 0));

  // Enterprise Separation of Duties:
  // Pure Admin Sekolah (`super_admin`) CANNOT switch to Kepala Sekolah (`admin`) in Live or Sandbox
  // unless they explicitly hold the `admin` role or platform staff role.
  const availableRoles = allRoles.filter(
    (r) =>
      r.id !== 'platform_admin' &&
      r.id !== 'platform_support' &&
      canSwitchToRole(effectiveOperatorRoles, r.id)
  );


  return (
    <div className="min-h-screen bg-[#fafafa] text-neutral-900 flex flex-col print:bg-white print:min-h-0">
      {isPublicDemo ? <PublicDemoBar /> : <VirtualModeBanner />}
      <nav className={`bg-white border-b border-neutral-900/[0.08] sticky ${isPublicDemo ? 'top-[49px]' : 'top-0'} z-30 print:hidden`}>
        <div className="max-w-[1600px] mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex justify-between items-center h-16">
            <div className="flex items-center min-w-0">
              {/* Logo Sekolah */}
              <div className="h-10 w-10 bg-white rounded-lg p-1 border border-neutral-900/[0.08] flex items-center justify-center overflow-hidden flex-shrink-0">
                <img src={displaySchoolLogo} alt={`Logo ${displaySchoolName}`} className="h-full w-full object-contain" onError={(e) => { e.currentTarget.src = 'https://ui-avatars.com/api/?name=S+M+A&background=e0f2fe&color=0369a1&font-size=0.4'; }} />
              </div>
              <div className="ml-3 flex flex-col justify-center min-w-0">
                <span className="font-semibold text-neutral-900 text-[15px] sm:text-base leading-tight truncate max-w-[200px] sm:max-w-xs md:max-w-md lg:max-w-none">{displaySchoolName}</span>
                <span className="block text-xs text-blue-700 font-medium leading-tight mt-0.5">{getRoleLabel(activeRole)}</span>
              </div>
            </div>
            
            <div className="hidden sm:flex sm:items-center sm:gap-3">
              {isRoleSwitchAllowed && (
                <div className="relative">
                  <button 
                    onClick={() => setIsRoleDropdownOpen(!isRoleDropdownOpen)}
                    className={`flex items-center gap-2 px-3 py-1.5 rounded-lg border text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600/30 ${
                      isTestModeAllowed || isImpersonating
                        ? 'bg-amber-50 hover:bg-amber-100/80 text-amber-900 border-amber-300/80'
                        : 'bg-neutral-100/80 hover:bg-neutral-200/70 text-neutral-800 border-neutral-900/[0.08]'
                    }`}
                  >
                    <UserSquare2 className={`w-4 h-4 ${isTestModeAllowed || isImpersonating ? 'text-amber-700' : 'text-neutral-500'}`} strokeWidth={1.5} />
                    <span>{isTestModeAllowed ? 'Test Mode' : 'Mode'}: {getRoleLabel(activeRole)}</span>
                    <ChevronDown className={`w-4 h-4 ${isTestModeAllowed || isImpersonating ? 'text-amber-700' : 'text-neutral-500'}`} strokeWidth={1.5} />
                  </button>
                  
                  {isRoleDropdownOpen && (
                    <div className="absolute right-0 mt-2 w-60 bg-white rounded-xl shadow-[0_8px_24px_rgba(0,0,0,0.06)] border border-neutral-900/[0.08] p-1.5 z-50">
                      {isVirtualMode && isSuperAdmin && (
                        <div className="p-2 mb-1 rounded-lg border border-violet-200/80 bg-violet-50/70 space-y-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setIsRoleDropdownOpen(false);
                              window.dispatchEvent(new CustomEvent('open-virtual-persona-picker'));
                            }}
                            className="w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md bg-violet-700 hover:bg-violet-800 text-white text-xs font-medium transition-colors duration-150"
                          >
                            <Users className="w-4 h-4" strokeWidth={1.5} />
                            <span>{isImpersonating ? 'Ganti akun uji' : 'Pilih akun uji spesifik'}</span>
                          </button>
                          {isImpersonating && (
                            <button
                              type="button"
                              onClick={() => {
                                impersonateUser(null);
                                setIsRoleDropdownOpen(false);
                              }}
                              className="w-full text-center text-xs font-medium text-amber-800 hover:underline py-0.5"
                            >
                              Reset ke akun admin asli
                            </button>
                          )}
                        </div>
                      )}
                      <div className="px-2.5 py-1.5 text-xs font-medium text-neutral-500 border-b border-neutral-900/[0.06] mb-1">
                        {isTestModeAllowed ? 'Uji peran (Sandbox)' : 'Ganti peran'}
                      </div>
                      <div className="space-y-0.5">
                        {availableRoles.map(role => (
                          <button
                            key={role.id}
                            onClick={() => {
                              switchRole(role.id);
                              setIsRoleDropdownOpen(false);
                            }}
                            className={`w-full text-left px-2.5 py-1.5 text-sm rounded-lg transition-colors duration-150 ${
                              activeRole === role.id
                                ? (isTestModeAllowed || isImpersonating
                                    ? 'bg-amber-50 text-amber-900 font-medium'
                                    : 'bg-neutral-100 text-neutral-900 font-medium')
                                : 'text-neutral-700 hover:bg-neutral-50'
                            }`}
                          >
                            {role.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
              <div data-tour="tour-notif-bell" className="inline-flex">
                <NotificationBellMenu />
              </div>
              <div className="h-5 w-px bg-neutral-900/[0.08]" aria-hidden="true" />
              {canOpenStaffProfile ? (
                <button
                  type="button"
                  data-tour="tour-staff-profile"
                  onClick={() => setIsStaffProfileOpen(true)}
                  className="flex items-center gap-2.5 px-2 py-1 rounded-xl hover:bg-neutral-100/90 transition-colors duration-150 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600/30"
                  title="Buka Profil PTK & Rekam Jejak Penugasan"
                >
                  <div className="text-right">
                    <div className="text-sm font-medium text-neutral-900 flex items-center justify-end gap-1.5">
                      {isImpersonating && (
                        <span className="px-1.5 py-0.5 rounded-md bg-amber-100 text-amber-900 border border-amber-300 text-xs font-medium">
                          Akun uji
                        </span>
                      )}
                      <span>{profile?.name}</span>
                    </div>
                    <div className="text-xs text-neutral-500">
                      {isImpersonating
                        ? `${profile?.email || profile?.uid} · Operator: ${realProfile?.name}`
                        : `${profile?.email} · Profil & SK`}
                    </div>
                  </div>
                  <div className="h-9 w-9 rounded-full overflow-hidden bg-neutral-100 flex items-center justify-center text-neutral-700 font-medium text-sm border border-neutral-900/[0.12] flex-shrink-0">
                    {profile?.photoUrl ? (
                      <img src={profile.photoUrl} alt={profile.name} className="h-full w-full object-cover" />
                    ) : (
                      profile?.name?.charAt(0)?.toUpperCase() || 'U'
                    )}
                  </div>
                </button>
              ) : (
                <>
                  <div className="text-right">
                    <div className="text-sm font-medium text-neutral-900 flex items-center justify-end gap-1.5">
                      {isImpersonating && (
                        <span className="px-1.5 py-0.5 rounded-md bg-amber-100 text-amber-900 border border-amber-300 text-xs font-medium">
                          Akun uji
                        </span>
                      )}
                      <span>{profile?.name}</span>
                    </div>
                    <div className="text-xs text-neutral-500">
                      {isImpersonating
                        ? `${profile?.email || profile?.uid} · Operator: ${realProfile?.name}`
                        : profile?.email}
                    </div>
                  </div>
                  <div className="h-9 w-9 rounded-full overflow-hidden bg-neutral-100 flex items-center justify-center text-neutral-700 font-medium text-sm border border-neutral-900/[0.08] flex-shrink-0">
                    {profile?.photoUrl ? (
                      <img src={profile.photoUrl} alt={profile.name} className="h-full w-full object-cover" />
                    ) : (
                      profile?.name?.charAt(0)?.toUpperCase() || 'U'
                    )}
                  </div>
                </>
              )}
              {!isPublicDemo && (
              <button
                onClick={handleLogout}
                className="p-2 text-neutral-500 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600/25"
                title="Keluar"
                aria-label="Keluar"
              >
                <LogOut className="h-[18px] w-[18px]" strokeWidth={1.5} />
              </button>
              )}
            </div>

            <div className="flex items-center sm:hidden gap-2">
              <NotificationBellMenu />
              <button
                onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen)}
                className="p-2 rounded-lg text-neutral-500 hover:text-neutral-800 hover:bg-neutral-100 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600/30"
                aria-label={isMobileMenuOpen ? 'Tutup menu' : 'Buka menu'}
              >
                {isMobileMenuOpen ? (
                  <X className="block h-5 w-5" strokeWidth={1.5} aria-hidden="true" />
                ) : (
                  <Menu className="block h-5 w-5" strokeWidth={1.5} aria-hidden="true" />
                )}
              </button>
            </div>
          </div>
        </div>

        {/* Mobile menu */}
        {isMobileMenuOpen && (
          <div className="sm:hidden border-t border-neutral-900/[0.08] bg-white">
            <div className="py-3 px-4 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="flex-shrink-0">
                  <div className="h-10 w-10 rounded-full overflow-hidden bg-neutral-100 flex items-center justify-center text-neutral-700 font-medium text-base border border-neutral-900/[0.08]">
                    {profile?.photoUrl ? (
                      <img src={profile.photoUrl} alt={profile.name} className="h-full w-full object-cover" />
                    ) : (
                      profile?.name?.charAt(0)?.toUpperCase() || 'U'
                    )}
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="text-sm font-medium text-neutral-900 truncate">{profile?.name}</div>
                  <div className="text-xs text-neutral-500 truncate">{profile?.email}</div>
                </div>
              </div>
              {canOpenStaffProfile && (
                <button
                  type="button"
                  onClick={() => {
                    setIsMobileMenuOpen(false);
                    setIsStaffProfileOpen(true);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-blue-50 text-blue-700 border border-blue-200 text-xs font-semibold shrink-0"
                >
                  Profil &amp; SK
                </button>
              )}
            </div>
            
              {isRoleSwitchAllowed && (
              <div className="px-4 py-3 border-t border-neutral-900/[0.08] space-y-2.5">
                {isVirtualMode && isSuperAdmin && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setIsMobileMenuOpen(false);
                        window.dispatchEvent(new CustomEvent('open-virtual-persona-picker'));
                      }}
                      className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-violet-700 text-white text-xs font-medium"
                    >
                      <Users className="w-4 h-4" strokeWidth={1.5} />
                      <span>{isImpersonating ? 'Ganti akun uji Sandbox' : 'Pilih akun uji Sandbox'}</span>
                    </button>
                    {isImpersonating && (
                      <button
                        type="button"
                        onClick={() => {
                          impersonateUser(null);
                          setIsMobileMenuOpen(false);
                        }}
                        className="px-3 py-2 rounded-lg bg-amber-100 text-amber-900 text-xs font-medium border border-amber-300"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                )}
                <p className="text-xs font-medium text-neutral-500">{isTestModeAllowed ? 'Uji peran (Sandbox)' : 'Ganti peran'}</p>
                <div className="grid grid-cols-2 gap-2">
                  {availableRoles.map(role => (
                    <button
                      key={role.id}
                      onClick={() => {
                        switchRole(role.id);
                        setIsMobileMenuOpen(false);
                      }}
                      className={`text-left px-3 py-2 text-sm rounded-lg border transition-colors duration-150 ${
                        activeRole === role.id
                          ? (isTestModeAllowed || isImpersonating
                              ? 'bg-amber-50 text-amber-900 border-amber-300 font-medium'
                              : 'bg-neutral-900 text-white border-neutral-900 font-medium')
                          : 'bg-neutral-50 text-neutral-700 border-neutral-900/[0.08]'
                      }`}
                    >
                      {role.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="p-2 border-t border-neutral-900/[0.08]">
              <button
                onClick={handleLogout}
                className="flex items-center gap-2.5 w-full px-3 py-2 rounded-lg text-sm font-medium text-red-600 hover:bg-red-50 transition-colors duration-150"
              >
                <LogOut className="h-4 w-4" strokeWidth={1.5} />
                Keluar
              </button>
            </div>
          </div>
        )}
      </nav>
      <GlobalPeriodContextBar />
      <main className="flex-1 w-full max-w-[1600px] mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 print:p-0 print:m-0 print:max-w-none">
        {children}
        <SponsoredAdSlot
          slot="DASHBOARD_BANNER"
          role={activeRole}
          className={(profile as any)?.className}
          schoolName={displaySchoolName}
          schoolAddress={readiness?.existingData?.address}
          adExempt={Boolean((activeTenant as any)?.adExempt)}
          wrapperClassName="mt-8"
        />
      </main>
      <UpdatePrompt />

      {/* Universal PTK Self-Service Profile & SK Career Timeline Modal */}
      {isStaffProfileOpen && canOpenStaffProfile && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-6">
          <div className="bg-neutral-50 rounded-2xl shadow-2xl border border-neutral-200 w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="bg-white px-5 py-3.5 border-b border-neutral-200 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <UserSquare2 className="w-5 h-5 text-blue-600" />
                <div>
                  <h3 className="text-sm sm:text-base font-bold text-neutral-900">
                    Profil Mandiri PTK &amp; Rekam Jejak Penugasan
                  </h3>
                  <p className="text-xs text-neutral-500">
                    Kelola identitas, pasfoto, tanda tangan, serta riwayat SK resmi Kepala Sekolah.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsStaffProfileOpen(false)}
                className="p-2 rounded-lg text-neutral-500 hover:text-neutral-900 hover:bg-neutral-100"
                aria-label="Tutup profil"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 sm:p-6">
              <React.Suspense
                fallback={
                  <div className="py-12 text-center text-sm text-neutral-500">
                    Memuat Profil PTK &amp; Rekam Jejak SK...
                  </div>
                }
              >
                <StaffProfilePanel compact />
              </React.Suspense>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
