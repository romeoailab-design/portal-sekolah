import React from 'react';
import { useLocation } from 'react-router-dom';
import { HelpCircle } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { useTutor } from '../../contexts/TutorContext';
import { shouldHideTutorForPath } from '../../domains/help/tutorPathGuard';

const TutorDrawer = React.lazy(() => import('./TutorDrawer'));
const SpotlightTourOverlay = React.lazy(() => import('./SpotlightTourOverlay'));

export default function TutorFloatingLauncher() {
  const { activeRole, profile } = useAuth();
  const { isOpen, openTutor, activeTourSteps } = useTutor();
  const location = useLocation();

  if (!profile || !activeRole) return null;
  if (activeRole === 'platform_admin' || activeRole === 'platform_support') return null;
  if (shouldHideTutorForPath(location.pathname)) return null;

  return (
    <>
      {!isOpen && !activeTourSteps && (
        <button
          type="button"
          onClick={openTutor}
          className="fixed bottom-4 right-4 z-40 print:hidden inline-flex items-center gap-2 px-3.5 py-2.5 rounded-full bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-lg shadow-blue-900/20 border border-blue-500/40 transition-all hover:scale-[1.02] active:scale-[0.98]"
          title="Buka Asisten Panduan Interaktif EduOS (0 beban server)"
          aria-label="Buka Asisten Panduan EduOS"
        >
          <HelpCircle className="w-4 h-4" />
          <span className="hidden sm:inline">Panduan</span>
        </button>
      )}

      {isOpen && (
        <React.Suspense fallback={null}>
          <TutorDrawer />
        </React.Suspense>
      )}

      {activeTourSteps && (
        <React.Suspense fallback={null}>
          <SpotlightTourOverlay />
        </React.Suspense>
      )}
    </>
  );
}
