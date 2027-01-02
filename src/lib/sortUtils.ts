/**
 * Centralized Indonesian Natural & School-Domain Sorting Utilities (`src/lib/sortUtils.ts`)
 *
 * Guarantees consistent, human-friendly ordering across all EduOS tables, dropdowns,
 * attendance sheets, gradebooks, legal documents, and printable exports:
 * - Person names (Guru/PTK, Siswa, Ortu): Indonesian A-Z ignoring front honorific/academic titles
 *   (e.g. "Drs. Ahmad", "Hj. Siti", "Prof. Dr. H. Budi" -> sorted under A, S, B).
 * - Class / Rombel names: Grade-aware natural order (VII < VIII < IX < X < XI < XII,
 *   X-1 < X-2 < X-10, XI-IPA-1 < XI-IPS-1).
 * - General Indonesian text (Mapel, Ruang Ujian, Ekskul): natural numeric A-Z (Ruang 1 < Ruang 2 < Ruang 10).
 * - Chronological records (Surat, SK, Invoice, Log, PPDB): newest first by default.
 */

export type SortDirection = 'asc' | 'desc';

const ID_NATURAL_COLLATOR = new Intl.Collator('id', {
  sensitivity: 'base',
  numeric: true,
});

/**
 * Leading Indonesian honorific & academic title prefixes ignored during alphabetical person sorting.
 * Ordered longest-first inside alternation to cleanly handle chained prefixes like "Prof. Dr. H. Ahmad".
 */
const LEADING_TITLE_PREFIX_RE =
  /^(?:(?:prof|dr|drs|dra|ir|kh|k\.h|hj|h|ust|ustadz|ustadzah|bpk|bapak|ibu|ny|tn|ns|apt|s\.pd|s\.ag|s\.si|s\.kom|s\.e|s\.h|s\.sos|m\.pd|m\.si|m\.ag|m\.kom|st|sh|se)\.?\s+)+/i;

/**
 * Removes leading Indonesian titles (Drs., Dra., Dr., Prof., Ir., H., Hj., KH., Ust., etc.)
 * solely for generating a clean alphabetical sort key. Never mutates display text.
 */
export function stripLeadingPersonTitle(rawName: unknown): string {
  const cleaned = String(rawName || '').trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  const stripped = cleaned.replace(LEADING_TITLE_PREFIX_RE, '').trim();
  return stripped.length > 0 ? stripped : cleaned;
}

/**
 * Compares two person names (Guru, Siswa, Orang Tua, Pendaftar) in Indonesian A-Z order,
 * ignoring leading honorific/academic titles. Empty names always sink to the bottom in asc order.
 */
export function comparePersonName(
  a: unknown,
  b: unknown,
  direction: SortDirection = 'asc'
): number {
  const rawA = String(a || '').trim();
  const rawB = String(b || '').trim();
  if (!rawA && !rawB) return 0;
  if (!rawA) return 1;
  if (!rawB) return -1;

  const keyA = stripLeadingPersonTitle(rawA);
  const keyB = stripLeadingPersonTitle(rawB);
  let cmp = ID_NATURAL_COLLATOR.compare(keyA, keyB);
  if (cmp === 0) {
    cmp = ID_NATURAL_COLLATOR.compare(rawA, rawB);
  }
  return direction === 'desc' ? -cmp : cmp;
}

/**
 * Compares general Indonesian text (Mapel, Ruang Ujian, Asal Sekolah, Judul) using natural numeric order.
 */
export function compareTextId(
  a: unknown,
  b: unknown,
  direction: SortDirection = 'asc'
): number {
  const rawA = String(a || '').trim();
  const rawB = String(b || '').trim();
  if (!rawA && !rawB) return 0;
  if (!rawA) return 1;
  if (!rawB) return -1;
  const cmp = ID_NATURAL_COLLATOR.compare(rawA, rawB);
  return direction === 'desc' ? -cmp : cmp;
}

const ROMAN_GRADE_MAP: Record<string, number> = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
  VII: 7,
  VIII: 8,
  IX: 9,
  X: 10,
  XI: 11,
  XII: 12,
};

function parseClassSortParts(raw: unknown): { grade: number; rest: string; full: string } {
  const full = String(raw || '')
    .trim()
    .replace(/^kelas\s+/i, '')
    .replace(/\s+/g, ' ');
  if (!full) return { grade: 999, rest: '', full: '' };

  // Match leading Roman numeral grade (XII, XI, IX, VIII, VII, VI, X, ...)
  const romanMatch = full.match(/^(XII|XI|IX|VIII|VII|VI|IV|V|III|II|I|X)(?:[\s\-_/.]+(.*)|$)/i);
  if (romanMatch) {
    const token = romanMatch[1].toUpperCase();
    const grade = ROMAN_GRADE_MAP[token] ?? 999;
    return { grade, rest: String(romanMatch[2] || '').trim(), full };
  }

  // Match leading Arabic grade number (1..12)
  const numMatch = full.match(/^(1[0-2]|[1-9])(?:[\s\-_/.]+(.*)|$)/);
  if (numMatch) {
    return { grade: Number(numMatch[1]), rest: String(numMatch[2] || '').trim(), full };
  }

  return { grade: 999, rest: full, full };
}

/**
 * Compares Indonesian school class/rombel names naturally:
 * Grade level first (VII < VIII < IX < X < XI < XII), then natural numeric suffix
 * (X-1 < X-2 < X-10, XI-IPA-1 < XI-IPS-1).
 */
export function compareClassName(
  a: unknown,
  b: unknown,
  direction: SortDirection = 'asc'
): number {
  const pa = parseClassSortParts(a);
  const pb = parseClassSortParts(b);
  if (!pa.full && !pb.full) return 0;
  if (!pa.full) return 1;
  if (!pb.full) return -1;

  let cmp = pa.grade - pb.grade;
  if (cmp === 0) {
    cmp = ID_NATURAL_COLLATOR.compare(pa.rest || pa.full, pb.rest || pb.full);
  }
  if (cmp === 0) {
    cmp = ID_NATURAL_COLLATOR.compare(pa.full, pb.full);
  }
  return direction === 'desc' ? -cmp : cmp;
}

/**
 * Extracts a numeric epoch timestamp (ms) from Date, number, ISO string, or Firestore Timestamp object.
 */
export function toComparableTimestamp(raw: unknown): number {
  if (raw === null || raw === undefined || raw === '') return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.getTime() : 0;
  if (typeof raw === 'object') {
    const obj = raw as Record<string, any>;
    if (typeof obj.seconds === 'number') {
      return obj.seconds * 1000 + Math.floor((Number(obj.nanoseconds) || 0) / 1_000_000);
    }
    if (typeof obj.toMillis === 'function') {
      try {
        return Number(obj.toMillis()) || 0;
      } catch {
        return 0;
      }
    }
  }
  const str = String(raw).trim();
  if (/^\d+$/.test(str)) return Number(str);
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function compareTimestamp(
  a: unknown,
  b: unknown,
  direction: SortDirection = 'desc'
): number {
  const ta = toComparableTimestamp(a);
  const tb = toComparableTimestamp(b);
  const cmp = ta - tb;
  return direction === 'desc' ? -cmp : cmp;
}

/**
 * Non-mutating helper to sort people objects (users, teachers, students, parents) by display name ignoring titles.
 */
export function sortByPersonName<T>(
  items: readonly T[],
  getName: (item: T) => unknown,
  direction: SortDirection = 'asc'
): T[] {
  return [...items].sort((a, b) => comparePersonName(getName(a), getName(b), direction));
}

/**
 * Non-mutating helper to sort students by class (natural grade order) then name A-Z.
 */
export function sortByClassThenName<T>(
  items: readonly T[],
  getClass: (item: T) => unknown,
  getName: (item: T) => unknown,
  direction: SortDirection = 'asc'
): T[] {
  return [...items].sort((a, b) => {
    const clsCmp = compareClassName(getClass(a), getClass(b), direction);
    if (clsCmp !== 0) return clsCmp;
    return comparePersonName(getName(a), getName(b), direction);
  });
}

/**
 * Non-mutating helper to sort class strings or class objects in natural school grade order.
 */
export function sortClassNames(items: readonly string[], direction: SortDirection = 'asc'): string[] {
  return [...items].sort((a, b) => compareClassName(a, b, direction));
}

/**
 * Non-mutating helper to sort general strings (subjects, rooms, labels) in Indonesian natural A-Z order.
 */
export function sortTextsId(items: readonly string[], direction: SortDirection = 'asc'): string[] {
  return [...items].sort((a, b) => compareTextId(a, b, direction));
}
