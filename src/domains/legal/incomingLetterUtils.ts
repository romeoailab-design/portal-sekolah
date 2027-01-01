import type {
  DispositionActionCode,
  IncomingLetterDocument,
  IncomingLetterFollowUp,
  IncomingLetterStatus,
} from './incomingLetterTypes';

/**
 * Pure Deterministic Utilities for Incoming Letters & Digital Dispositions.
 * Zero Firebase / DOM / Node-only imports so it runs identically in server, browser, and tests.
 */

export function formatIncomingAgendaNumber(seq: number, calendarYear: string): string {
  const safeSeq = Math.max(1, Math.floor(Number(seq) || 1));
  const safeYear = String(calendarYear || new Date().getFullYear()).slice(0, 4);
  return `SM/${String(safeSeq).padStart(3, '0')}/${safeYear}`;
}

export function computeNextIncomingAgendaNumber(
  existingDocs: Array<Partial<IncomingLetterDocument>>,
  calendarYear: string
): { nextSeq: number; agendaNumber: string } {
  const targetYear = String(calendarYear || new Date().getFullYear()).slice(0, 4);
  let maxSeq = 0;
  for (const d of existingDocs || []) {
    const docYear =
      String(d?.calendarYear || d?.receivedDate || '').slice(0, 4) || targetYear;
    if (docYear !== targetYear) continue;
    const seqVal = Number(d?.agendaSequence || 0);
    if (Number.isFinite(seqVal) && seqVal > maxSeq) {
      maxSeq = seqVal;
    } else if (d?.agendaNumber) {
      const m = String(d.agendaNumber).match(/^SM\/(\d+)\//i);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed) && parsed > maxSeq) maxSeq = parsed;
      }
    }
  }
  const nextSeq = maxSeq + 1;
  return {
    nextSeq,
    agendaNumber: formatIncomingAgendaNumber(nextSeq, targetYear),
  };
}

/**
 * Strict row-level confidentiality evaluator (shared by UI and server RBAC).
 * - Principal (`isPrincipalOrPlatform`) sees all tenant incoming letters.
 * - TU / School Admin sees all non-RAHASIA letters, plus RAHASIA letters they created before disposition or were explicitly assigned to.
 * - Other PTK (Waka, Bendahara, Guru) see ONLY letters explicitly disposed to them (`disposedToUids.includes(uid)`).
 */
export function canUserViewIncomingLetter(
  letter: Partial<IncomingLetterDocument> | null | undefined,
  actor: {
    uid: string;
    isPrincipalOrPlatform: boolean;
    isTuOrSchoolAdmin: boolean;
  }
): boolean {
  if (!letter || !actor?.uid) return false;
  if (actor.isPrincipalOrPlatform) return true;

  const disposedList = Array.isArray(letter.disposedToUids)
    ? letter.disposedToUids.map(String)
    : [];
  const isAssignedRecipient = disposedList.includes(actor.uid);
  if (isAssignedRecipient) return true;

  if (actor.isTuOrSchoolAdmin) {
    const isSecret = String(letter.urgency || '').toUpperCase() === 'RAHASIA';
    if (!isSecret) return true;
    // Secret letters: TU creator can only see while awaiting disposition (before Principal routes it)
    const isCreator = String(letter.createdByUid || '') === actor.uid;
    const isPending = String(letter.status || '') === 'MENUNGGU_DISPOSISI';
    return isCreator && isPending;
  }

  return false;
}

/**
 * Applies a disposition recipient's follow-up status update and deterministically recalculates
 * overall letter status (`TERDISPOSISI` -> `DIPROSES` -> `SELESAI` when all recipients finish).
 */
export function applyIncomingLetterFollowUp(params: {
  letter: IncomingLetterDocument;
  actorUid: string;
  actorName: string;
  actorRoleLabel?: string;
  nextRecipientStatus: 'IN_PROGRESS' | 'DONE';
  note?: string;
  nowMs?: number;
}): {
  followUps: IncomingLetterFollowUp[];
  status: IncomingLetterStatus;
} {
  const now = params.nowMs ?? Date.now();
  const targetUids = Array.isArray(params.letter.disposedToUids)
    ? params.letter.disposedToUids.map(String)
    : [];
  const existing = Array.isArray(params.letter.followUps) ? [...params.letter.followUps] : [];

  // Ensure every disposed recipient has an entry
  const byUid = new Map<string, IncomingLetterFollowUp>();
  for (const f of existing) {
    if (f?.uid) byUid.set(String(f.uid), { ...f });
  }
  const targetNames = params.letter.disposition?.targetNames || [];
  targetUids.forEach((uid, idx) => {
    if (!byUid.has(uid)) {
      byUid.set(uid, {
        uid,
        name: targetNames[idx] || 'PTK',
        status: 'PENDING',
        updatedAt: params.letter.disposition?.disposedAt || now,
      });
    }
  });

  const prevEntry = byUid.get(params.actorUid);
  byUid.set(params.actorUid, {
    uid: params.actorUid,
    name: prevEntry?.name || params.actorName || 'PTK',
    roleLabel: params.actorRoleLabel || prevEntry?.roleLabel,
    status: params.nextRecipientStatus,
    note: String(params.note ?? prevEntry?.note ?? '').trim(),
    updatedAt: now,
  });

  const nextFollowUps = Array.from(byUid.values());
  const allDone =
    nextFollowUps.length > 0 && nextFollowUps.every((f) => f.status === 'DONE');
  const anyStarted = nextFollowUps.some(
    (f) => f.status === 'IN_PROGRESS' || f.status === 'DONE'
  );

  const nextStatus: IncomingLetterStatus = allDone
    ? 'SELESAI'
    : anyStarted
      ? 'DIPROSES'
      : 'TERDISPOSISI';

  return {
    followUps: nextFollowUps,
    status: nextStatus,
  };
}

/**
 * Builds clean pre-fill payload for 1-click jump from an Incoming Letter to `Buat Surat Tugas / SK`.
 */
export function buildSuratTugasPrefillFromIncoming(letter: IncomingLetterDocument): {
  title: string;
  legalBasis: string;
  taskPeriod: string;
  taskLocation: string;
  contentText: string;
  recipientUid?: string;
} {
  const formattedDate = letter.letterDate
    ? new Date(`${letter.letterDate}T00:00:00`).toLocaleDateString('id-ID', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      })
    : '-';

  const basisLine = `1. Surat dari ${letter.sender} Nomor ${letter.originalNumber || '-'} tanggal ${formattedDate} perihal ${letter.subject}.\n2. Disposisi Kepala Sekolah (No. Agenda ${letter.agendaNumber}).`;

  const actionNote = letter.disposition?.note
    ? ` (${letter.disposition.note})`
    : '';

  return {
    title: `Penugasan Menindaklanjuti ${letter.subject}`.slice(0, 140),
    legalBasis: basisLine,
    taskPeriod: letter.deadlineDate || '',
    taskLocation: letter.eventLocation || '',
    contentText: `Menugaskan kepada yang bersangkutan untuk mewakili / menindaklanjuti surat dari ${letter.sender} perihal "${letter.subject}"${actionNote} serta melaporkan hasilnya kepada Kepala Sekolah setelah pelaksanaan selesai.`,
    recipientUid: letter.disposedToUids?.[0],
  };
}

export function sanitizeDispositionActions(raw: unknown): DispositionActionCode[] {
  const valid = new Set<DispositionActionCode>([
    'TINDAK_LANJUTI',
    'WAKILI_HADIRI',
    'KOORDINASIKAN',
    'BUAT_SURAT_TUGAS',
    'BUAT_SURAT_BALASAN',
    'ARSIPKAN',
  ]);
  if (!Array.isArray(raw)) return ['TINDAK_LANJUTI'];
  const clean = Array.from(
    new Set(
      raw
        .map((x) => String(x || '').trim().toUpperCase() as DispositionActionCode)
        .filter((x) => valid.has(x))
    )
  );
  return clean.length > 0 ? clean : ['TINDAK_LANJUTI'];
}
