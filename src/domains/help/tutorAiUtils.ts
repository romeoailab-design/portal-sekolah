import type { UserRole } from '../../contexts/AuthContext';
import { EDUOS_HELP_CATALOG, type TutorGuideItem } from './eduosHelpCatalog';

export const TUTOR_AI_DAILY_LIMIT = 12;

export interface TutorQuotaBucket {
  dayKey: string;
  count: number;
}

export interface CompactRoleKnowledge {
  roleLabel: string;
  contextText: string;
  allowedTabIds: string[];
  allowedGuideIds: string[];
}

const ROLE_LABELS: Record<string, string> = {
  admin: 'Kepala Sekolah',
  tu: 'Tata Usaha (TU)',
  curriculum: 'Waka Kurikulum',
  teacher: 'Guru',
  bendahara: 'Bendahara / Kasir',
  student: 'Siswa',
  super_admin: 'Admin Sekolah',
  exam_committee: 'Panitia / Operator Ujian',
  admission_staff: 'Panitia PPDB',
  parent: 'Orang Tua / Wali',
};

/**
 * Returns YYYY-MM-DD in WIB (UTC+7) so daily AI tutor quota resets neatly at midnight Indonesian time.
 */
export function getWibDayKey(nowMs: number = Date.now()): string {
  const wibDate = new Date(nowMs + 7 * 60 * 60 * 1000);
  const y = wibDate.getUTCFullYear();
  const m = String(wibDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(wibDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Checks whether a user still has remaining daily AI Tutor quota (pure in-memory, 0 DB load).
 */
export function checkTutorDailyQuota(
  buckets: Map<string, TutorQuotaBucket>,
  userKey: string,
  dailyLimit: number = TUTOR_AI_DAILY_LIMIT,
  nowMs: number = Date.now()
): { allowed: boolean; used: number; remaining: number; dailyLimit: number; dayKey: string } {
  const dayKey = getWibDayKey(nowMs);
  const existing = buckets.get(userKey);
  const used = existing && existing.dayKey === dayKey ? existing.count : 0;
  const remaining = Math.max(0, dailyLimit - used);
  return {
    allowed: used < dailyLimit,
    used,
    remaining,
    dailyLimit,
    dayKey,
  };
}

/**
 * Increments a user's daily AI Tutor usage count and opportunistically prunes stale day buckets.
 */
export function recordTutorDailyQuotaUse(
  buckets: Map<string, TutorQuotaBucket>,
  userKey: string,
  dailyLimit: number = TUTOR_AI_DAILY_LIMIT,
  nowMs: number = Date.now()
): { used: number; remaining: number; dailyLimit: number; dayKey: string } {
  const dayKey = getWibDayKey(nowMs);
  // Keep in-memory map lean by purging old days when map grows
  if (buckets.size > 300) {
    for (const [k, v] of buckets.entries()) {
      if (v.dayKey !== dayKey) buckets.delete(k);
    }
  }
  const existing = buckets.get(userKey);
  const nextCount = existing && existing.dayKey === dayKey ? existing.count + 1 : 1;
  buckets.set(userKey, { dayKey, count: nextCount });
  return {
    used: nextCount,
    remaining: Math.max(0, dailyLimit - nextCount),
    dailyLimit,
    dayKey,
  };
}

/**
 * Builds an ultra-compact, role-isolated knowledge digest from EDUOS_HELP_CATALOG
 * so Lapis-3 AI Tutor stays super token-efficient and never leaks menus from other roles.
 */
export function buildCompactRoleKnowledgeForAi(
  role: UserRole | string | null | undefined,
  activeTab?: string | null,
  catalog: TutorGuideItem[] = EDUOS_HELP_CATALOG
): CompactRoleKnowledge {
  const safeRole = String(role || '').trim();
  const roleLabel = ROLE_LABELS[safeRole] || 'Pengguna EduOS';
  const roleGuides = catalog.filter((g) => g.role === safeRole);
  const cleanTab = String(activeTab || '').trim();

  const allowedTabIds = Array.from(new Set(roleGuides.map((g) => g.tabId).filter(Boolean)));
  const allowedGuideIds = roleGuides.map((g) => g.id);

  const lines = roleGuides.map((g) => {
    const isHere = cleanTab && g.tabId === cleanTab ? ' [HALAMAN AKTIF]' : '';
    const stepsCompact = g.steps.map((s, idx) => `${idx + 1}) ${s}`).join(' ');
    const tipPart = g.tip ? ` Catatan: ${g.tip}` : '';
    return `- guideId="${g.id}" | tabId="${g.tabId}" (${g.tabLabel})${isHere} | ${g.title}: ${stepsCompact}${tipPart}`;
  });

  const contextText =
    lines.length > 0
      ? lines.join('\n')
      : `- Tidak ada peta menu spesifik untuk peran ${roleLabel}. Jawab singkat dan sarankan cek menu utama di dasbor.`;

  return {
    roleLabel,
    contextText,
    allowedTabIds,
    allowedGuideIds,
  };
}
