import type { UserRole } from '../../contexts/AuthContext';
import { EDUOS_HELP_CATALOG, type TutorGuideItem } from './eduosHelpCatalog';
export { shouldHideTutorForPath } from './tutorPathGuard';

export interface TutorSearchResult {
  item: TutorGuideItem;
  score: number;
  isCurrentTab: boolean;
}

const STORAGE_PREFIX = 'eduos_tutor_completed_v1_';

function normalizeQuery(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Pure helper: returns all guides strictly scoped to the user's active role,
 * placing guides for the currently open tab first.
 */
export function getContextualGuides(
  role: UserRole | null | undefined,
  activeTab: string | null | undefined,
  catalog: TutorGuideItem[] = EDUOS_HELP_CATALOG
): {
  currentTabGuides: TutorGuideItem[];
  otherRoleGuides: TutorGuideItem[];
  allRoleGuides: TutorGuideItem[];
} {
  if (!role) {
    return { currentTabGuides: [], otherRoleGuides: [], allRoleGuides: [] };
  }
  const allRoleGuides = catalog.filter((g) => g.role === role);
  const cleanTab = String(activeTab || '').trim();
  const currentTabGuides = cleanTab
    ? allRoleGuides.filter((g) => g.tabId === cleanTab)
    : [];
  const otherRoleGuides = cleanTab
    ? allRoleGuides.filter((g) => g.tabId !== cleanTab)
    : allRoleGuides;

  return { currentTabGuides, otherRoleGuides, allRoleGuides };
}

/**
 * Pure local fuzzy search (0 tokens, < 5ms) scoped strictly to the user's active role.
 * Ranks exact keyword/title matches highest and gives a mild boost to the currently active tab.
 */
export function searchRoleGuides(
  role: UserRole | null | undefined,
  query: string,
  activeTab?: string | null,
  catalog: TutorGuideItem[] = EDUOS_HELP_CATALOG
): TutorSearchResult[] {
  if (!role) return [];
  const roleItems = catalog.filter((g) => g.role === role);
  const cleanQuery = normalizeQuery(query);
  const cleanTab = String(activeTab || '').trim();

  if (!cleanQuery) {
    return roleItems
      .map((item) => {
        const isCurrentTab = Boolean(cleanTab && item.tabId === cleanTab);
        return { item, score: isCurrentTab ? 10 : 1, isCurrentTab };
      })
      .sort((a, b) => b.score - a.score);
  }

  const tokens = cleanQuery.split(' ').filter(Boolean);
  const results: TutorSearchResult[] = [];

  for (const item of roleItems) {
    const titleNorm = normalizeQuery(item.title);
    const summaryNorm = normalizeQuery(item.summary);
    const tabNorm = normalizeQuery(item.tabLabel);
    const keywordsNorm = item.keywords.map(normalizeQuery);
    const stepsNorm = normalizeQuery(item.steps.join(' '));
    const haystack = `${titleNorm} ${tabNorm} ${keywordsNorm.join(' ')} ${summaryNorm} ${stepsNorm}`;

    let score = 0;
    if (titleNorm.includes(cleanQuery)) score += 35;
    if (keywordsNorm.some((k) => k === cleanQuery)) score += 40;
    else if (keywordsNorm.some((k) => k.includes(cleanQuery))) score += 25;
    if (tabNorm.includes(cleanQuery)) score += 20;
    if (summaryNorm.includes(cleanQuery)) score += 15;

    let matchedTokenCount = 0;
    for (const tok of tokens) {
      if (tok.length < 2) continue;
      let tokHit = false;
      if (keywordsNorm.some((k) => k.includes(tok))) {
        score += 12;
        tokHit = true;
      }
      if (titleNorm.includes(tok)) {
        score += 10;
        tokHit = true;
      }
      if (tabNorm.includes(tok)) {
        score += 8;
        tokHit = true;
      }
      if (summaryNorm.includes(tok)) {
        score += 5;
        tokHit = true;
      }
      if (!tokHit && haystack.includes(tok)) {
        score += 3;
        tokHit = true;
      }
      if (tokHit) matchedTokenCount += 1;
    }

    if (score > 0 && (tokens.length <= 1 || matchedTokenCount >= Math.ceil(tokens.length / 2))) {
      const isCurrentTab = Boolean(cleanTab && item.tabId === cleanTab);
      if (isCurrentTab) score += 6;
      results.push({ item, score, isCurrentTab });
    }
  }

  return results.sort((a, b) => b.score - a.score);
}

export function loadCompletedGuideIds(role: UserRole | null | undefined): string[] {
  if (!role || typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${role}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function saveCompletedGuideIds(role: UserRole | null | undefined, ids: string[]): void {
  if (!role || typeof window === 'undefined') return;
  try {
    const unique = Array.from(new Set(ids));
    window.localStorage.setItem(`${STORAGE_PREFIX}${role}`, JSON.stringify(unique));
  } catch {
    // ignore storage quota errors
  }
}
