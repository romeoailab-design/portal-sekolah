import React from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useVirtualMode } from '../contexts/VirtualModeContext';
import { useTenant } from '../foundation/tenant/TenantContext';
import Layout from '../components/Layout';
import { PermissionGuard } from '../components/PermissionGuard';
import { ModuleGuard } from '../components/ModuleGuard';
import { OnboardingProvider } from '../contexts/OnboardingContext';
import { TutorProvider } from '../contexts/TutorContext';
import TutorFloatingLauncher from '../components/help/TutorFloatingLauncher';

const StudentDashboard = React.lazy(() => import('./student/StudentDashboard'));
const TeacherDashboard = React.lazy(() => import('./teacher/TeacherDashboard'));
const CurriculumDashboard = React.lazy(() => import('./curriculum/CurriculumDashboard'));
const ExamCommitteeDashboard = React.lazy(() => import('./curriculum/ExamCommitteeDashboard'));
const AdminDashboard = React.lazy(() => import('./admin/AdminDashboard'));
const AdmissionStaffDashboard = React.lazy(() => import('./admin/admission/AdmissionStaffDashboard'));
const SuperAdminDashboard = React.lazy(() => import('./superadmin/SuperAdminDashboard'));
const TUDashboard = React.lazy(() => import('./tu/TUDashboard'));
const BendaharaDashboard = React.lazy(() => import('./bendahara/BendaharaDashboard'));
const ParentDashboard = React.lazy(() => import('./parent/ParentDashboard'));
const SchoolOnboardingWizard = React.lazy(() => import('../components/onboarding/SchoolOnboardingWizard'));

const DashboardLoadingFallback = () => (
  <div className="flex items-center justify-center min-h-[50vh]">
    <div className="flex items-center gap-3 text-sm text-neutral-500">
      <div className="animate-spin h-5 w-5 border-2 border-blue-600 rounded-full border-t-transparent" />
      <span>Memuat modul dashboard...</span>
    </div>
  </div>
);

export default function DashboardRouter() {
  const { profile, activeRole, isPublicDemo } = useAuth();
  const { isVirtualMode } = useVirtualMode();
  const { activeTenant, loading } = useTenant();
  
  if (!profile) return <Navigate to="/setup-profile" replace />;

  if (loading) {
    return (
      <Layout>
        <div className="flex items-center justify-center min-h-[50vh]">
          <div className="text-gray-500 font-medium">Memuat konteks aplikasi...</div>
        </div>
      </Layout>
    );
  }

  // Zero-Trust Tenant Privacy: EVERY school portal user MUST have an active school tenant membership.
  if (!activeTenant) {
    return (
      <Layout>
        <div className="flex flex-col items-center justify-center min-h-[50vh] space-y-4 pt-16">
          <h2 className="text-2xl font-bold text-gray-800">Tenant Belum Ditentukan</h2>
          <p className="text-gray-600">Anda tidak tergabung ke dalam instansi / sekolah (Tenant) manapun yang aktif.</p>
          <p className="text-sm text-gray-500">Silakan hubungi administrator sistem untuk mendapatkan akses.</p>
        </div>
      </Layout>
    );
  }

  // Scope React subtree key to effective user + role + sandbox mode so switching Virtual Persona
  // guarantees 100% clean state isolation with zero leftover tabs/homeroom/student selections.
  const dashboardIdentityKey = `${profile.uid}_${activeRole || 'none'}_${isVirtualMode ? 'virtual' : 'live'}`;

  const getDashboardByRole = () => {
    switch (activeRole) {
      case 'student': 
        return (
          <PermissionGuard key={dashboardIdentityKey} permission="dashboard:access" fallback={<div>Akses Ditolak</div>}>
            <ModuleGuard moduleCode="student"><StudentDashboard /></ModuleGuard>
          </PermissionGuard>
        );
      case 'teacher': 
        return (
          <PermissionGuard key={dashboardIdentityKey} permission="dashboard:access" fallback={<div>Akses Ditolak</div>}>
            <ModuleGuard moduleCode="teacher"><TeacherDashboard /></ModuleGuard>
          </PermissionGuard>
        );
      case 'curriculum': 
        return (
          <PermissionGuard key={dashboardIdentityKey} permission="dashboard:access" fallback={<div>Akses Ditolak</div>}>
            <ModuleGuard moduleCode="academic"><CurriculumDashboard /></ModuleGuard>
          </PermissionGuard>
        );
      case 'exam_committee':
        return (
          <PermissionGuard key={dashboardIdentityKey} permission="dashboard:access" fallback={<div>Akses Ditolak</div>}>
            <ModuleGuard moduleCode="academic"><ExamCommitteeDashboard /></ModuleGuard>
          </PermissionGuard>
        );
      case 'admin':
        return (
          <PermissionGuard key={dashboardIdentityKey} permission="dashboard:access" fallback={<div>Akses Ditolak</div>}>
            <ModuleGuard moduleCode="admin"><AdminDashboard /></ModuleGuard>
          </PermissionGuard>
        );
      case 'admission_staff':
        return (
          <PermissionGuard key={dashboardIdentityKey} permission="dashboard:access" fallback={<div>Akses Ditolak</div>}>
            <ModuleGuard moduleCode="admission"><AdmissionStaffDashboard /></ModuleGuard>
          </PermissionGuard>
        );
      case 'tu': 
        return (
          <PermissionGuard key={dashboardIdentityKey} permission="dashboard:access" fallback={<div>Akses Ditolak</div>}>
            <ModuleGuard moduleCode="tu"><TUDashboard /></ModuleGuard>
          </PermissionGuard>
        );
      case 'parent': 
         return (
          <PermissionGuard key={dashboardIdentityKey} permission="dashboard:access" fallback={<div>Akses Ditolak</div>}>
            <ModuleGuard moduleCode="parent"><ParentDashboard /></ModuleGuard>
          </PermissionGuard>
        );

      case 'bendahara': 
        return (
          <PermissionGuard key={dashboardIdentityKey} permission="dashboard:access" fallback={<div>Akses Ditolak</div>}>
            <ModuleGuard moduleCode="finance"><BendaharaDashboard /></ModuleGuard>
          </PermissionGuard>
        );
      case 'super_admin':
        return <SuperAdminDashboard key={dashboardIdentityKey} />;

      case 'platform_admin':
      case 'platform_support':
        return <Navigate to="/platform" replace />;

      default: return <div>Role not recognized</div>;
    }
  };

  return (
    <OnboardingProvider>
      <TutorProvider>
        <Layout>
          <React.Suspense fallback={<DashboardLoadingFallback />}>
            {!isPublicDemo && <SchoolOnboardingWizard />}
            <Routes>
              <Route path="/" element={getDashboardByRole()} />
              {/* Add more nested routes for specific roles if needed here */}
            </Routes>
          </React.Suspense>
          <TutorFloatingLauncher />
        </Layout>
      </TutorProvider>
    </OnboardingProvider>
  );
}
