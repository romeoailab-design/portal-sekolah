import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyIncomingLetterFollowUp,
  buildSuratTugasPrefillFromIncoming,
  canUserViewIncomingLetter,
  computeNextIncomingAgendaNumber,
} from './incomingLetterUtils';
import type { IncomingLetterDocument } from './incomingLetterTypes';

test('computeNextIncomingAgendaNumber increments SM/XXX/YYYY cleanly per year independently of outgoing letters', () => {
  const first = computeNextIncomingAgendaNumber([], '2027');
  assert.equal(first.nextSeq, 1);
  assert.equal(first.agendaNumber, 'SM/001/2027');

  const next = computeNextIncomingAgendaNumber(
    [
      { agendaNumber: 'SM/001/2027', agendaSequence: 1, calendarYear: '2027' },
      { agendaNumber: 'SM/004/2027', agendaSequence: 4, calendarYear: '2027' },
      { agendaNumber: 'SM/099/2026', agendaSequence: 99, calendarYear: '2026' },
    ],
    '2027'
  );
  assert.equal(next.nextSeq, 5);
  assert.equal(next.agendaNumber, 'SM/005/2027');
});

test('canUserViewIncomingLetter enforces RAHASIA confidentiality and strict disposition recipient scoping', () => {
  const secretDisposed: Partial<IncomingLetterDocument> = {
    urgency: 'RAHASIA',
    status: 'TERDISPOSISI',
    createdByUid: 'tu-1',
    disposedToUids: ['waka-1'],
  };

  // Principal can always see
  assert.equal(
    canUserViewIncomingLetter(secretDisposed, {
      uid: 'ks-1',
      isPrincipalOrPlatform: true,
      isTuOrSchoolAdmin: false,
    }),
    true
  );
  // Assigned recipient can see
  assert.equal(
    canUserViewIncomingLetter(secretDisposed, {
      uid: 'waka-1',
      isPrincipalOrPlatform: false,
      isTuOrSchoolAdmin: false,
    }),
    true
  );
  // TU creator CANNOT see RAHASIA letter after disposition unless explicitly assigned
  assert.equal(
    canUserViewIncomingLetter(secretDisposed, {
      uid: 'tu-1',
      isPrincipalOrPlatform: false,
      isTuOrSchoolAdmin: true,
    }),
    false
  );
  // Unassigned teacher CANNOT see normal or secret letters
  assert.equal(
    canUserViewIncomingLetter(
      { urgency: 'BIASA', status: 'TERDISPOSISI', disposedToUids: ['waka-1'] },
      { uid: 'guru-2', isPrincipalOrPlatform: false, isTuOrSchoolAdmin: false }
    ),
    false
  );
});

test('applyIncomingLetterFollowUp transitions TERDISPOSISI -> DIPROSES -> SELESAI only when all recipients finish', () => {
  const base: IncomingLetterDocument = {
    id: 'inc-1',
    tenantId: 't1',
    agendaNumber: 'SM/001/2027',
    agendaSequence: 1,
    calendarYear: '2027',
    originalNumber: '421/12/CABDIN/2027',
    sender: 'Cabdin Wilayah Malang',
    letterDate: '2027-01-01',
    receivedDate: '2027-01-01',
    subject: 'Undangan Rapat ANBK',
    classificationCode: '400.3.8.1',
    urgency: 'PENTING',
    storageMode: 'uploaded_file',
    status: 'TERDISPOSISI',
    disposedToUids: ['u1', 'u2'],
    disposition: {
      disposedByUid: 'ks-1',
      disposedByName: 'Kepala Sekolah',
      disposedAt: 1000,
      targetUids: ['u1', 'u2'],
      targetNames: ['Bu Ririn', 'Pak Budi'],
      actions: ['WAKILI_HADIRI'],
      note: 'Mohon dihadiri tepat waktu',
    },
    followUps: [],
    createdByUid: 'tu-1',
    createdByName: 'TU',
    createdAt: 900,
    updatedAt: 1000,
  };

  const step1 = applyIncomingLetterFollowUp({
    letter: base,
    actorUid: 'u1',
    actorName: 'Bu Ririn',
    nextRecipientStatus: 'DONE',
    note: 'Sudah hadir & lapor',
    nowMs: 2000,
  });
  assert.equal(step1.status, 'DIPROSES'); // u2 still PENDING!

  const step2 = applyIncomingLetterFollowUp({
    letter: { ...base, followUps: step1.followUps, status: step1.status },
    actorUid: 'u2',
    actorName: 'Pak Budi',
    nextRecipientStatus: 'DONE',
    note: 'Selesai koordinasi',
    nowMs: 3000,
  });
  assert.equal(step2.status, 'SELESAI'); // Both u1 & u2 DONE!
});

test('buildSuratTugasPrefillFromIncoming produces clean pre-filled legalBasis and recipient', () => {
  const prefill = buildSuratTugasPrefillFromIncoming({
    id: 'inc-2',
    tenantId: 't1',
    agendaNumber: 'SM/002/2027',
    agendaSequence: 2,
    calendarYear: '2027',
    originalNumber: '099/OSN/2027',
    sender: 'Dinas Pendidikan Provinsi',
    letterDate: '2027-01-02',
    receivedDate: '2027-01-02',
    subject: 'Undangan Technical Meeting OSN',
    classificationCode: '400.3.8.6',
    urgency: 'PENTING',
    deadlineDate: '2027-01-10',
    eventLocation: 'Aula Cabdin Malang',
    storageMode: 'metadata_only',
    status: 'TERDISPOSISI',
    disposedToUids: ['guru-fisika'],
    followUps: [],
    createdByUid: 'tu-1',
    createdByName: 'TU',
    createdAt: 1000,
    updatedAt: 1000,
  });

  assert.ok(prefill.legalBasis.includes('099/OSN/2027'));
  assert.ok(prefill.legalBasis.includes('SM/002/2027'));
  assert.equal(prefill.taskPeriod, '2027-01-10');
  assert.equal(prefill.taskLocation, 'Aula Cabdin Malang');
  assert.equal(prefill.recipientUid, 'guru-fisika');
});
