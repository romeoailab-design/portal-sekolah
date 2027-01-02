import test from 'node:test';
import assert from 'node:assert/strict';
import {
  stripLeadingPersonTitle,
  comparePersonName,
  compareClassName,
  compareTextId,
  compareTimestamp,
  sortByPersonName,
  sortByClassThenName,
  sortClassNames,
  sortTextsId,
} from './sortUtils';

test('stripLeadingPersonTitle removes single and chained Indonesian front titles', () => {
  assert.equal(stripLeadingPersonTitle('Drs. Ahmad Fauzi, M.Pd'), 'Ahmad Fauzi, M.Pd');
  assert.equal(stripLeadingPersonTitle('Dra. Hj. Siti Aminah'), 'Siti Aminah');
  assert.equal(stripLeadingPersonTitle('Prof. Dr. H. Budi Santoso'), 'Budi Santoso');
  assert.equal(stripLeadingPersonTitle('KH. Abdul Wahid'), 'Abdul Wahid');
  assert.equal(stripLeadingPersonTitle('Ustadzah Rahma'), 'Rahma');
  assert.equal(stripLeadingPersonTitle('Ir. Hendra Wijaya'), 'Hendra Wijaya');
  assert.equal(stripLeadingPersonTitle('Lely Anggraini'), 'Lely Anggraini');
  assert.equal(stripLeadingPersonTitle('Dr.'), 'Dr.');
});

test('comparePersonName sorts teachers & students A-Z ignoring front titles', () => {
  const input = [
    { name: 'Zaki Pratama' },
    { name: 'Drs. Ahmad Fauzi' },
    { name: 'Budi Santoso' },
    { name: 'Hj. Aisyah Albariroh' },
    { name: 'Prof. Dr. H. Candra Wijaya' },
    { name: '' },
  ];
  const sortedAsc = sortByPersonName(input, (x) => x.name, 'asc').map((x) => x.name);
  assert.deepEqual(sortedAsc, [
    'Drs. Ahmad Fauzi',
    'Hj. Aisyah Albariroh',
    'Budi Santoso',
    'Prof. Dr. H. Candra Wijaya',
    'Zaki Pratama',
    '',
  ]);

  const sortedDesc = sortByPersonName(
    input.filter((x) => x.name),
    (x) => x.name,
    'desc'
  ).map((x) => x.name);
  assert.equal(sortedDesc[0], 'Zaki Pratama');
  assert.equal(sortedDesc[sortedDesc.length - 1], 'Drs. Ahmad Fauzi');
});

test('compareClassName orders Indonesian grades (VII..XII, 1..12) and numeric rombels naturally', () => {
  const classes = ['XII-IPS-1', 'X-10', 'XI-IPA-2', 'X-2', 'IX-A', 'VII-B', 'XI-IPA-1', 'X-1', 'VIII-A'];
  assert.deepEqual(sortClassNames(classes), [
    'VII-B',
    'VIII-A',
    'IX-A',
    'X-1',
    'X-2',
    'X-10',
    'XI-IPA-1',
    'XI-IPA-2',
    'XII-IPS-1',
  ]);
});

test('compareTextId orders rooms and subjects naturally', () => {
  assert.deepEqual(sortTextsId(['Ruang 10', 'Ruang 2', 'Ruang 1', 'Lab Komputer']), [
    'Lab Komputer',
    'Ruang 1',
    'Ruang 2',
    'Ruang 10',
  ]);
  assert.ok(compareTextId('Biologi', 'Matematika') < 0);
});

test('sortByClassThenName sorts multi-class students by grade/rombel then A-Z name', () => {
  const students = [
    { name: 'Rina', className: 'XI-IPA-1' },
    { name: 'Zainal', className: 'X-2' },
    { name: 'Ahmad', className: 'X-2' },
    { name: 'Budi', className: 'X-10' },
  ];
  const out = sortByClassThenName(students, (s) => s.className, (s) => s.name);
  assert.deepEqual(
    out.map((s) => `${s.className}:${s.name}`),
    ['X-2:Ahmad', 'X-2:Zainal', 'X-10:Budi', 'XI-IPA-1:Rina']
  );
});

test('compareTimestamp handles numbers, ISO dates, and Firestore Timestamp objects', () => {
  assert.ok(compareTimestamp(2000, 1000, 'desc') < 0);
  assert.ok(compareTimestamp('2026-12-30', '2026-01-01', 'desc') < 0);
  assert.ok(compareTimestamp({ seconds: 1700000200, nanoseconds: 0 }, { seconds: 1700000100, nanoseconds: 0 }, 'desc') < 0);
});
