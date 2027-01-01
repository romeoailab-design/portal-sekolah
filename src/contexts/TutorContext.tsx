import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { TutorSpotlightStep } from '../domains/help/eduosHelpCatalog';

interface TutorContextValue {
  isOpen: boolean;
  openTutor: () => void;
  closeTutor: () => void;
  activeTab: string;
  canNavigateTabs: boolean;
  navigateToTab: (tabId: string) => void;
  registerDashboardTabs: (tab: string, setter: (tabId: string) => void) => () => void;
  activeTourSteps: TutorSpotlightStep[] | null;
  activeTourIndex: number;
  startTour: (steps: TutorSpotlightStep[]) => void;
  stopTour: () => void;
  nextTourStep: () => void;
  prevTourStep: () => void;
}

const TutorContext = createContext<TutorContextValue | null>(null);

export function TutorProvider({ children }: { children: React.ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  const [activeTab, setActiveTabState] = useState('');
  const [canNavigateTabs, setCanNavigateTabs] = useState(false);
  const [activeTourSteps, setActiveTourSteps] = useState<TutorSpotlightStep[] | null>(null);
  const [activeTourIndex, setActiveTourIndex] = useState(0);
  const tabSetterRef = useRef<((tabId: string) => void) | null>(null);

  const openTutor = useCallback(() => {
    setActiveTourSteps(null);
    setIsOpen(true);
  }, []);

  const closeTutor = useCallback(() => {
    setIsOpen(false);
  }, []);

  const navigateToTab = useCallback((tabId: string) => {
    if (!tabId) return;
    if (tabSetterRef.current) {
      tabSetterRef.current(tabId);
      setActiveTabState(tabId);
    }
  }, []);

  const registerDashboardTabs = useCallback((tab: string, setter: (tabId: string) => void) => {
    tabSetterRef.current = setter;
    setActiveTabState(tab);
    setCanNavigateTabs(true);
    return () => {
      if (tabSetterRef.current === setter) {
        tabSetterRef.current = null;
        setCanNavigateTabs(false);
      }
    };
  }, []);

  const startTour = useCallback(
    (steps: TutorSpotlightStep[]) => {
      if (!steps || steps.length === 0) return;
      setIsOpen(false);
      setActiveTourSteps(steps);
      setActiveTourIndex(0);
      if (steps[0]?.tabId) {
        navigateToTab(steps[0].tabId);
      }
    },
    [navigateToTab]
  );

  const stopTour = useCallback(() => {
    setActiveTourSteps(null);
    setActiveTourIndex(0);
  }, []);

  const nextTourStep = useCallback(() => {
    setActiveTourSteps((steps) => {
      if (!steps) return null;
      setActiveTourIndex((prev) => {
        const next = prev + 1;
        if (next >= steps.length) {
          setActiveTourSteps(null);
          return 0;
        }
        if (steps[next]?.tabId) {
          navigateToTab(steps[next].tabId!);
        }
        return next;
      });
      return steps;
    });
  }, [navigateToTab]);

  const prevTourStep = useCallback(() => {
    setActiveTourSteps((steps) => {
      if (!steps) return null;
      setActiveTourIndex((prev) => {
        const next = Math.max(0, prev - 1);
        if (steps[next]?.tabId) {
          navigateToTab(steps[next].tabId!);
        }
        return next;
      });
      return steps;
    });
  }, [navigateToTab]);

  return (
    <TutorContext.Provider
      value={{
        isOpen,
        openTutor,
        closeTutor,
        activeTab,
        canNavigateTabs,
        navigateToTab,
        registerDashboardTabs,
        activeTourSteps,
        activeTourIndex,
        startTour,
        stopTour,
        nextTourStep,
        prevTourStep,
      }}
    >
      {children}
    </TutorContext.Provider>
  );
}

export function useTutor(): TutorContextValue {
  const ctx = useContext(TutorContext);
  if (!ctx) {
    throw new Error('useTutor must be used inside TutorProvider');
  }
  return ctx;
}

/**
 * Safe optional hook for dashboards: registers current activeTab and tab switcher
 * so the Lapis-1 Contextual Tutor knows exactly which menu is open and can jump to any tab.
 */
export function useRegisterTutorTab(
  activeTab: string,
  setActiveTab: (tabId: string) => void
) {
  const ctx = useContext(TutorContext);
  const setterRef = useRef(setActiveTab);
  setterRef.current = setActiveTab;

  useEffect(() => {
    if (!ctx) return;
    const stableSetter = (tabId: string) => setterRef.current(tabId);
    return ctx.registerDashboardTabs(activeTab, stableSetter);
  }, [ctx, activeTab]);
}
