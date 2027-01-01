import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Compass, X } from 'lucide-react';
import { useTutor } from '../../contexts/TutorContext';

interface HighlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export default function SpotlightTourOverlay() {
  const { activeTourSteps, activeTourIndex, nextTourStep, prevTourStep, stopTour } = useTutor();
  const [rect, setRect] = useState<HighlightRect | null>(null);

  const currentStep = activeTourSteps?.[activeTourIndex] || null;

  useEffect(() => {
    if (!currentStep) {
      setRect(null);
      return;
    }

    const measure = () => {
      if (!currentStep.target) {
        setRect(null);
        return;
      }
      const el = document.querySelector(`[data-tour="${currentStep.target}"]`) as HTMLElement | null;
      if (!el) {
        setRect(null);
        return;
      }
      const box = el.getBoundingClientRect();
      if (box.width === 0 && box.height === 0) {
        setRect(null);
        return;
      }
      const pad = 6;
      setRect({
        top: Math.max(4, box.top - pad),
        left: Math.max(4, box.left - pad),
        width: box.width + pad * 2,
        height: box.height + pad * 2,
      });
    };

    const scrollAndMeasure = () => {
      if (currentStep.target) {
        const el = document.querySelector(`[data-tour="${currentStep.target}"]`) as HTMLElement | null;
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
        }
      }
      measure();
    };

    const timer1 = window.setTimeout(scrollAndMeasure, 120);
    const timer2 = window.setTimeout(measure, 420);

    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') stopTour();
      else if (e.key === 'ArrowRight') nextTourStep();
      else if (e.key === 'ArrowLeft') prevTourStep();
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      window.clearTimeout(timer1);
      window.clearTimeout(timer2);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [currentStep, nextTourStep, prevTourStep, stopTour]);

  if (!activeTourSteps || !currentStep) return null;

  const total = activeTourSteps.length;
  const isLast = activeTourIndex === total - 1;

  // Smart card placement clamped to viewport
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
  const cardWidth = Math.min(340, vw - 24);

  let cardStyle: React.CSSProperties;
  if (rect) {
    const spaceBelow = vh - (rect.top + rect.height);
    const placeBelow = spaceBelow >= 210 || rect.top < 200;
    const rawTop = placeBelow ? rect.top + rect.height + 12 : Math.max(12, rect.top - 195);
    const clampedTop = Math.min(Math.max(12, rawTop), vh - 210);
    const rawLeft = rect.left + rect.width / 2 - cardWidth / 2;
    const clampedLeft = Math.min(Math.max(12, rawLeft), vw - cardWidth - 12);
    cardStyle = {
      position: 'fixed',
      top: clampedTop,
      left: clampedLeft,
      width: cardWidth,
    };
  } else {
    cardStyle = {
      position: 'fixed',
      top: '50%',
      left: '50%',
      transform: 'translate(-50%, -50%)',
      width: cardWidth,
    };
  }

  return (
    <div className="fixed inset-0 z-[70] print:hidden" role="dialog" aria-modal="true" aria-label="Tur Panduan Interaktif">
      {/* Dimmed backdrop (click outside to dismiss) */}
      <div
        className="fixed inset-0 bg-slate-950/45 transition-opacity"
        onClick={stopTour}
      />

      {/* Glowing spotlight cutout box */}
      {rect && (
        <div
          className="fixed rounded-xl pointer-events-none transition-all duration-200 ring-4 ring-blue-500 shadow-[0_0_0_9999px_rgba(15,23,42,0.45)] bg-transparent"
          style={{
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
          }}
        />
      )}

      {/* Floating Tour Step Card */}
      <div
        style={cardStyle}
        className="z-[72] bg-white rounded-2xl border border-blue-200 shadow-2xl p-4 space-y-3"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-blue-100 text-blue-700 shrink-0">
              <Compass className="w-3.5 h-3.5" />
            </span>
            <span className="text-[11px] font-bold uppercase tracking-wider text-blue-700">
              Tur Interaktif · Langkah {activeTourIndex + 1} / {total}
            </span>
          </div>
          <button
            type="button"
            onClick={stopTour}
            className="p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
            title="Tutup Tur (Esc)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-1">
          <h4 className="text-sm font-bold text-slate-900 leading-snug">{currentStep.title}</h4>
          <p className="text-xs text-slate-600 leading-relaxed">{currentStep.body}</p>
        </div>

        <div className="flex items-center justify-between pt-2 border-t border-slate-100 gap-2">
          <button
            type="button"
            onClick={prevTourStep}
            disabled={activeTourIndex === 0}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-40"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
            Sebelumnya
          </button>
          <button
            type="button"
            onClick={nextTourStep}
            className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-lg text-xs font-bold bg-blue-600 hover:bg-blue-700 text-white shadow-xs"
          >
            {isLast ? 'Selesai' : 'Berikutnya'}
            {!isLast && <ChevronRight className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>
    </div>
  );
}
