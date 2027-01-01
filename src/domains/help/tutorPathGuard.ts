/**
 * Lightweight path check (zero dependency on the help catalog) so the floating launcher
 * stays ultra-tiny and the full help catalog is 100% lazy-loaded only when opened.
 */
export function shouldHideTutorForPath(pathname: string): boolean {
  const p = String(pathname || '').toLowerCase();
  return (
    p.startsWith('/cbt') ||
    p.includes('/exam-session') ||
    p.includes('/ujian/') ||
    p.startsWith('/login') ||
    p.startsWith('/verify')
  );
}
