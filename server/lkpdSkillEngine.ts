import {
  CANONICAL_SYNC_STAGES,
  INDONESIAN_EYD_GRAMMAR_RULE,
  PedagogicalModelId,
  PedagogicalStyleId,
  PhaseCalibrationProfile,
  RppKktpRow,
  RppSyncId,
  StructuredRppDocument,
  buildScienceNotationRule,
  resolvePhaseCalibration,
  resolveSubjectDiscipline,
} from './rppSkillEngine';
import {
  PPA2025_OFFICIAL_CORE_RULES,
  buildModelStageMappingBlock,
} from './ppa2025RuleBase';
import { buildRppInnovationPromptBlock } from '../src/domains/academic/rppInnovationUtils';
import {
  auditDocumentFormulas,
  deepSanitizeScienceObject,
} from './scienceTextSanitizer';
import { sanitizeSafeDiagramSvg } from '../src/components/shared/svgDiagramSanitizer';

/**
 * EduOS Synced LKPD Specialist Skill Engine (pedagogy_rule_engine v1.2-complete)
 *
 * Generates a student-ready + teacher-key LKPD strictly paired 1-to-1 with a StructuredRppDocument:
 * - Internal Sync IDs (`STAGE_1_GATE` .. `STAGE_5_TRANSFER`) rendered externally as formal labels
 *   (`Bagian A: Pemanasan Cepat` .. `Bagian E: Misi Dunia Nyata`) per `sync_id_rendering`.
 * - Phase-calibrated concrete & rapid-intuition tasks (`Fase A–C` vs `D` vs `E–F`).
 * - Global Guardrails: `BBL_01` (no formula before Stage 3), `BBL_02` (non-grading Stage 1–4),
 *   `GASING_01` (no technical jargon first), `SYNC_01` (never multiple-choice-only worksheets).
 * - DIFF_SUPPORT Hint Boxes (Bagian B & C), Mindful Self-Assessment (Bagian D),
 *   Student-Friendly Kriteria Sukses + Refleksi 1 Kalimat + Tantangan Level Bos (Bagian E).
 */

export interface LkpdHintBox {
  judul: string;
  langkahAwalTerisi: string;
  pertanyaanPenuntun: string;
}

export interface LkpdCekMandiri {
  instruksi: string;
  pernyataan: string[];
}

export interface LkpdTantanganLevelBos {
  judul: string;
  skenario: string;
  pertanyaanTantangan: string;
}

export interface LkpdObservationTable {
  caption?: string;
  headers: string[];
  rows: string[][];
}

export interface LkpdErrorAnalysisBox {
  judul: string;
  kutipanSiswa: string;
  pertanyaanAnalisis: string;
}

export interface LkpdStageItem {
  syncId: RppSyncId;
  bagianKode: 'Bagian A' | 'Bagian B' | 'Bagian C' | 'Bagian D' | 'Bagian E';
  pertemuanLabel?: string;
  judulTahap: string;
  estimasiMenit: number;
  statusPenilaian: 'Formatif (Non-Grading)' | 'Sumatif (Dinilai)';
  instruksiSiswa: string[];
  /** Optional safe inline vector diagram (`<svg viewBox="0 0 560 220">...</svg>`) for geometry, graphs, physics FBD, flowcharts */
  diagramSvg?: string | null;
  diagramCaption?: string | null;
  /** Optional structured observation / data-recording / transfer / Punnett table ready for students to fill in */
  observationTable?: LkpdObservationTable | null;
  /** Optional mindful Error Analysis callout box (fictional student misconception to diagnose & fix) */
  errorAnalysisBox?: LkpdErrorAnalysisBox | null;
  aktivitasAtauSoal: string[];
  ruangJawabanHint: string;
  /** Dedicated blank workspace box (e.g. "Ruang Perhitungan / Sketsa", "Ruang Draf / Kerangka Tulisan", "Ruang Sketsa Formasi / Catatan Teknik Gerak") */
  showCalculationBox?: boolean;
  workspaceBoxLabel?: string;
  /** Bagian A: status cek kesiapan ('Siap Lanjut' / 'Perlu Review') tanpa skor */
  statusPemanasanChecklist?: boolean;
  /** Bagian D: mode jawaban cepat tanpa ruang coretan panjang ('Tantangan 60 Detik') */
  compactQuickAnswerMode?: boolean;
  /** Bagian B & C: DIFF_SUPPORT Kotak Bantuan terisi sebagian */
  hintBox?: LkpdHintBox | null;
  /** Bagian D: DL Mindful Cek Mandiri */
  cekMandiri?: LkpdCekMandiri | null;
  /** Bagian E: versi ringkas ramah siswa di atas kotak Misi Dunia Nyata */
  kriteriaSukses?: string[];
  /** Bagian E: kotak khusus Refleksi 1 Kalimat di bawah Misi Dunia Nyata */
  refleksiSatuKalimatPrompt?: string | null;
  /** Bagian E: DIFF_ENRICHMENT Tantangan Level Bos */
  tantanganLevelBos?: LkpdTantanganLevelBos | null;
}

export interface LkpdTeacherAnswerKeyItem {
  syncId: RppSyncId;
  bagianKode: string;
  judulTahap: string;
  kunciAtauContohRespon: string[];
  catatanPenilaian: string;
}

export interface LkpdSyncAudit {
  allFiveSyncIdsPaired: boolean;
  timeAllocationMatchesRpp: boolean;
  formalFormulaDeferredToStage3: boolean;
  formativeSummativeSeparated: boolean;
  differentiationBoxesSynced: boolean;
  notOnlyMultipleChoice: boolean;
  phaseCalibrationApplied: boolean;
  formulaTextClean: boolean;
  formulaIssues: string[];
}

export interface StructuredLkpdDocument {
  judulLkpd: string;
  pedagogicalStyle: PedagogicalStyleId;
  phaseCalibration?: PhaseCalibrationProfile;
  linkedRppTitle: string;
  identitas: {
    satuanPendidikan: string;
    mataPelajaran: string;
    fase: string;
    kelas: string;
    semester: string;
    tahunPelajaran: string;
    pertemuanKe: number;
    pertemuanAkhir?: number;
    jumlahPertemuan?: number;
    jpPerPertemuan?: number;
    alokasiWaktuLabel: string;
    totalMenit: number;
    jpCount: number;
    namaGuru: string;
    kepalaSekolah: string;
  };
  tujuanPembelajaran: string[];
  petunjukUmumSiswa: string[];
  alatDanBahan: string[];
  tahapanLkpd: LkpdStageItem[];
  peganganGuru: {
    kunciJawabanPerTahap: LkpdTeacherAnswerKeyItem[];
    rubrikSumatif: RppKktpRow[];
    catatanIntervensiDiffSupport: string;
    catatanPengayaanDiffEnrichment: string;
  };
  syncAudit: LkpdSyncAudit;
}

export function resolveLkpdStageMeetingLabel(
  syncId: RppSyncId,
  startMeeting: number,
  meetingCount: number
): string | undefined {
  const safeCount = Math.max(1, Math.min(6, Math.round(meetingCount || 1)));
  if (safeCount <= 1) return undefined;
  const s = Math.max(1, Math.round(startMeeting || 1));
  const e = s + safeCount - 1;

  if (safeCount === 2) {
    return syncId === 'STAGE_4_REFLEX' || syncId === 'STAGE_5_TRANSFER'
      ? `Pertemuan Ke-${s + 1}`
      : `Pertemuan Ke-${s}`;
  }
  if (safeCount === 3) {
    if (syncId === 'STAGE_1_GATE' || syncId === 'STAGE_2_CONCRETE') return `Pertemuan Ke-${s}`;
    if (syncId === 'STAGE_3_ABSTRACT' || syncId === 'STAGE_4_REFLEX') return `Pertemuan Ke-${s + 1}`;
    return `Pertemuan Ke-${s + 2}`;
  }
  // 4 to 6 meetings
  if (syncId === 'STAGE_1_GATE' || syncId === 'STAGE_2_CONCRETE') return `Pertemuan Ke-${s}`;
  if (syncId === 'STAGE_3_ABSTRACT') return s + 1 < e - 1 ? `Pertemuan Ke-${s + 1} s.d. ${e - 1}` : `Pertemuan Ke-${s + 1}`;
  if (syncId === 'STAGE_4_REFLEX') return `Pertemuan Ke-${e - 1}`;
  return `Pertemuan Ke-${e}`;
}

export function buildSyncedLkpdPrompt(
  rpp: StructuredRppDocument,
  teacherNotes?: string
): string {
  const style: PedagogicalStyleId = rpp.pedagogicalStyle || 'gasing_bbl_dl';
  const phaseCal = rpp.phaseCalibration || resolvePhaseCalibration(rpp.identitas.fase);
  const discipline = resolveSubjectDiscipline(rpp.identitas.mataPelajaran);
  const resolvedModelId: PedagogicalModelId = rpp.pedagogicalModelId || 'pbl';
  const activeInnovation =
    rpp.pedagogicalInnovation && rpp.pedagogicalInnovation.mode !== 'none'
      ? rpp.pedagogicalInnovation
      : undefined;
  const modelStageMapping =
    activeInnovation?.mode === 'standalone'
      ? ''
      : buildModelStageMappingBlock(resolvedModelId, 'lkpd');
  const innovationPromptBlock = buildRppInnovationPromptBlock(
    activeInnovation,
    rpp.identitas?.modelPembelajaranLabel || resolvedModelId,
    'lkpd'
  );
  const scienceRule = buildScienceNotationRule(rpp.identitas.mataPelajaran);

  const stageSummary = (rpp.pengalamanBelajar || [])
    .map((st, idx) => {
      const canonical = CANONICAL_SYNC_STAGES[idx] || CANONICAL_SYNC_STAGES[0];
      const syncId = st.syncId || canonical.syncId;
      return `- [${syncId} → ${canonical.displayLabelLkpd}] ${st.tahap} (${st.durasiMenit} menit) | ${st.namaFaseGasing || ''}
  Aktivitas Guru: ${(st.aktivitasGuru || []).join(' ; ')}
  Aktivitas Murid: ${(st.aktivitasMurid || []).join(' ; ')}`;
    })
    .join('\n');

  const rubricSummary = (rpp.asesmen?.rubrikKktp || [])
    .map((r, i) => `${i + 1}. ${r.aspek}`)
    .join('\n');

  const startMeeting = Math.max(1, Math.round(rpp.identitas.pertemuanKe || 1));
  const meetingCount = Math.max(
    1,
    Math.min(
      6,
      Math.round(
        rpp.identitas.jumlahPertemuan ||
          (rpp.identitas.pertemuanAkhir ? rpp.identitas.pertemuanAkhir - startMeeting + 1 : 1)
      )
    )
  );
  const endMeeting = startMeeting + meetingCount - 1;
  const isMultiMeeting = meetingCount >= 2;
  const multiMeetingInfo = isMultiMeeting
    ? `- Cakupan Multi-Pertemuan (Paket LKPD 1 Bab): Pertemuan ke-${startMeeting} s.d. ke-${endMeeting} (${meetingCount} Pertemuan) — sesuaikan kedalaman aktivitas tiap bagian dengan eskalasi pertemuan di RPP:\n${(rpp.pertemuanSesi || [])
        .map((s) => `  * ${s.judulSesi} (${s.bagianSinkronLkpd}) — Target SOLO: ${s.targetSolo}`)
        .join('\n')}`
    : `- Pertemuan ke-${startMeeting} | Alokasi Waktu WAJIB SAMA: ${rpp.identitas.alokasiWaktuLabel}`;

  return `Anda adalah Pakar Perancang Lembar Kerja Peserta Didik (LKPD) Indonesia yang menyusun LKPD TERSINKRONISASI 100% dengan RPP Guru berbasis Pedagogy Rule Engine v1.2-complete (GASING × Brain-Based Learning × Deep Learning).

RPP SUMBER (WAJIB DISINKRONKAN 1-TO-1 — JANGAN MENYIMPANG DARI RPP INI):
- Judul RPP: ${rpp.judulRpp}
- Satuan Pendidikan: ${rpp.identitas.satuanPendidikan}
- Mata Pelajaran / Kelas / Fase: ${rpp.identitas.mataPelajaran} / ${rpp.identitas.kelas} / Fase ${rpp.identitas.fase}
- Kalibrasi Jenjang (${phaseCal.label}) & Disiplin Ilmu (${discipline.label}):
  * Tahap Konkret (Bagian B): ${phaseCal.concreteType}
  * Tantangan Cepat (Bagian D): ${discipline.stage4NameOverride}${discipline.isStemFormula ? ` (${phaseCal.mencongakMode})` : ''} — dilakukan ${discipline.stage4ToolNote}
  * Aturan BBL_01 Teradaptasi: ${discipline.bbl01AdaptedRule}
- Semester / Tahun Pelajaran: ${rpp.identitas.semester} / ${rpp.identitas.tahunPelajaran}
${multiMeetingInfo}
- Alokasi Waktu WAJIB SAMA: ${rpp.identitas.alokasiWaktuLabel}
- Tujuan Pembelajaran (TP) WAJIB PERSIS SAMA:
${(rpp.desainPembelajaran?.tujuanPembelajaran || []).map((tp, i) => `  ${i + 1}. ${tp}`).join('\n')}
- Pemahaman Bermakna: ${rpp.desainPembelajaran?.pemahamanBermakna || '-'}
- Alur 5 Tahap RPP:
${stageSummary}
- Diferensiasi RPP:
  * Pendampingan / Kotak Bantuan: ${rpp.diferensiasi?.perluBimbingan || '-'}
  * Reguler / Cukup: ${rpp.diferensiasi?.cukup || '-'}
  * Pengayaan / Level Bos: ${rpp.diferensiasi?.mahir || '-'}
- Kriteria Rubrik Sumatif Bagian E di RPP:
${rubricSummary}
${teacherNotes ? `- Catatan Tambahan Guru untuk LKPD: "${teacherNotes}"` : ''}

GUARDRAILS & ATURAN SINKRONISASI KETAT v1.2-COMPLETE (WAJIB DIPENUHI SELURUHNYA):
1. SYNC_01_STRICT_MAPPING: DILARANG membuat LKPD yang hanya berupa kumpulan soal pilihan ganda! Setiap bagian harus menyajikan ruang eksplorasi, pencatatan pola, kalimat rumpang, estimasi cepat, dan studi kasus terbuka.
2. SYNC_ID_RENDERING: JANGAN pernah menulis kode mentah seperti "STAGE_1_GATE" atau "DIFF_SUPPORT" di teks yang dibaca siswa! Gunakan judul formal yang ramah baca: "Bagian A: Pemanasan Cepat", "Bagian B: Eksplorasi Konkret", "Bagian C: Temukan Polanya", "Bagian D: Tantangan 60 Detik", "Bagian E: Misi Dunia Nyata". Kode "syncId" hanya diisi pada properti JSON "syncId".
3. Bagian A (syncId: "STAGE_1_GATE" — Formatif Non-Grading): Kotak 'Pemanasan Cepat' berisi MAKSIMAL 3 soal/pemantik mini tanpa kolom skor (peserta didik cukup menandai status 'Siap Lanjut' atau 'Perlu Review'). BBL_01 & GASING_01: DILARANG memunculkan jargon teknis formal/abstrak di bagian ini!
4. Bagian B (syncId: "STAGE_2_CONCRETE" — Formatif Non-Grading): Aktivitas 'Eksplorasi Konkret' sesuai kalibrasi fase (${phaseCal.concreteType}) dan karakter ${discipline.label} berupa panduan tabel observasi, ruang sketsa/analisis, atau pencatatan pola agar siswa menemukan pola sendiri. BBL_01 & GASING_01: DILARANG membocorkan jargon teknis abstrak! WAJIB menyertakan "hintBox" (Kotak Bantuan berisi 1 contoh awal terisi sebagian).
5. Bagian C (syncId: "STAGE_3_ABSTRACT" — Formatif Non-Grading): Bagian 'Temukan Polanya' WAJIB menyertakan kalimat rumpang (fill-in-the-blank, mis. "Berdasarkan pengamatan di Bagian B, ...") agar siswa merumuskan sendiri ${discipline.abstractionNoun}, diikuti 1–2 latihan terbimbing + WAJIB menyertakan "hintBox" (Kotak Bantuan berisi langkah awal terisi sebagian).
6. Bagian D (syncId: "STAGE_4_REFLEX" — Formatif Non-Grading): Kotak 'Tantangan 60 Detik' berisi 3–5 soal/identifikasi cepat (${discipline.stage4NameOverride}) yang dikerjakan ${discipline.stage4ToolNote} + WAJIB menyertakan "cekMandiri" (self-assessment 3 pernyataan sadar belajar — DL: Mindful).
7. Bagian E (syncId: "STAGE_5_TRANSFER" — Sumatif Dinilai): 1 halaman 'Misi Dunia Nyata' (studi kasus terbuka lintas konteks dengan panduan analisis) + WAJIB menyertakan:
   - "kriteriaSukses": 3 poin versi ringkas berbahasa ramah siswa yang diturunkan langsung dari 3 kriteria Rubrik Sumatif RPP (ditampilkan tepat di atas Misi Dunia Nyata).
   - "refleksiSatuKalimatPrompt": pertanyaan pemantik khusus untuk kotak 'Refleksi 1 Kalimat' di bagian paling bawah Misi Dunia Nyata.
   - "tantanganLevelBos": 1 soal terbuka lintas konteks atau meminta siswa mengubah variabel studi kasus lalu memprediksi dampaknya (BUKAN soal rutin berangka besar).
8. Versi Siswa ("tahapanLkpd") TIDAK BOLEH membocorkan kunci jawaban! Seluruh kunci jawaban, contoh respons ideal, dan panduan penilaian WAJIB diletakkan hanya di objek "peganganGuru".

FITUR PREMIUM LKPD SIAP CETAK (WAJIB DITERAPKAN AGAR SETARA BUKU KERJA PENERBIT):
A. TABEL PENGAMATAN / TABEL ISIAN NYATA ("observationTable"):
   - WAJIB sertakan "observationTable" pada Bagian B (Eksplorasi Konkret) berisi header kolom jelas dan 3–6 baris siap diisi siswa (isi kolom jawaban siswa dengan string kosong "" atau ".......... satuan"). Boleh juga menyertakan "observationTable" di Bagian C (tabel Uji Transfer Posisi / Punnett Square) atau Bagian E (tabel pengukuran/analisis data kasus nyata).
B. DIAGRAM SVG VEKTOR PRESISI ("diagramSvg" & "diagramCaption"):
   - Jika topik memerlukan ilustrasi visual (Geometri/Trigonometri segitiga berbagai orientasi, lingkaran satuan, grafik fungsi, Diagram Benda Bebas/vektor Fisika, skema percobaan, diagram alir mekanisme Biologi/Kimia, peta alur proses), WAJIB buat SVG vektor bersih pada field "diagramSvg" (mis. di Bagian B, C, atau E)!
   - Aturan SVG bersih: gunakan \`viewBox="0 0 560 210"\` (atau tinggi proporsional 180–240), HANYA tag geometri standar (\`<svg>\`, \`<g>\`, \`<line>\`, \`<path>\`, \`<circle>\`, \`<rect>\`, \`<polygon>\`, \`<text>\`), palet korporat (\`#1e3a5f\` navy, \`#0f766e\` teal, \`#dc2626\` aksen merah, \`#f0f9ff\` isi lembut), font sans-serif ukuran 12–14px, pastikan koordinat teks TIDAK saling menimpa garis atau huruf lain! Jika topik murni teks/bahasa tanpa butuh gambar, isi \`"diagramSvg": null\`.
C. 3 POLA SOAL BERKESADARAN ANTI-HAFALAN (SESUAI DISIPLIN ${discipline.label.toUpperCase()}):
   - Terapkan secara nyata di Bagian C, D, atau E:
     1) **Uji Transfer Konteks / Anti-Hafalan**: ${discipline.transferPatternExample}.
     2) **Analisis Kesalahan ("errorAnalysisBox")**: WAJIB sertakan minimal 1 kotak "errorAnalysisBox" (di Bagian C atau Bagian E) berisi kutipan pekerjaan/kesimpulan/teknik siswa fiktif yang mengandung miskonsepsi umum pada ${discipline.label}, lalu minta siswa menemukan letak kesalahannya dan menuliskan perbaikan yang benar!
     3) **Penalaran Batas & Pola (What-If / HOTS)**: sertakan pertanyaan prediksi perubahan situasi/variabel atau keputusan kritis (mis. "Apa dampaknya jika ... diubah?", "Mengapa pilihan A tidak tepat pada situasi ini?").
D. RUANG KERJA / SKETSA LEGA ("showCalculationBox"):
   - Set \`"showCalculationBox": true\` pada Bagian C atau Bagian E jika kegiatan memerlukan kotak kosong lega (${discipline.workspaceBoxLabel}).

${modelStageMapping}
${innovationPromptBlock}
${PPA2025_OFFICIAL_CORE_RULES}

${INDONESIAN_EYD_GRAMMAR_RULE}${scienceRule}

KEMBALIKAN JSON MURNI (tanpa markdown codefence) dengan skema PERSIS berikut:
{
  "judulLkpd": "LKPD: [Judul spesifik sesuai topik RPP & EYD V]",
  "petunjukUmumSiswa": [
    "Bacalah tujuan pembelajaran dan setiap instruksi bagian dengan saksama.",
    "Bagian A hingga Bagian D adalah ruang belajar tanpa nilai rapor; jangan ragu mencoba dan berdiskusi.",
    "Manfaatkan Kotak Bantuan pada Bagian B atau Bagian C apabila kamu membutuhkan pijakan awal."
  ],
  "alatDanBahan": ["Alat tulis", "Buku catatan", "..."],
  "tahapanLkpd": [
    {
      "syncId": "STAGE_1_GATE",
      "judulTahap": "Bagian A: Pemanasan Cepat",
      "estimasiMenit": 14,
      "statusPenilaian": "Formatif (Non-Grading)",
      "instruksiSiswa": ["Jawablah maksimal 3 pertanyaan pemanasan berikut dengan bahasa sehari-hari (tanpa skor nilai)."],
      "aktivitasAtauSoal": ["Soal mini prasyarat 1 (bahasa sehari-hari, tanpa rumus)", "Soal mini prasyarat 2"],
      "ruangJawabanHint": "Tuliskan jawaban singkatmu lalu centang status kesiapan di bawah."
    },
    {
      "syncId": "STAGE_2_CONCRETE",
      "judulTahap": "Bagian B: Eksplorasi Konkret",
      "estimasiMenit": 22,
      "statusPenilaian": "Formatif (Non-Grading)",
      "instruksiSiswa": ["Lakukan pengamatan/simulasi kasus berikut dan catat pola yang kamu temukan (belum menggunakan rumus formal)."],
      "diagramSvg": "<svg viewBox='0 0 560 200' xmlns='http://www.w3.org/2000/svg'>...</svg> (atau null jika topik murni teks)",
      "diagramCaption": "Gambar 1. Skema ilustrasi pengamatan konkret (opsional)",
      "observationTable": {
        "caption": "Tabel 1. Pencatatan Hasil Pengamatan & Pola",
        "headers": ["Kasus / Percobaan", "Data A", "Data B", "Pola yang Diamati"],
        "rows": [
          ["Percobaan 1", "", "", ""],
          ["Percobaan 2", "", "", ""],
          ["Percobaan 3", "", "", ""]
        ]
      },
      "aktivitasAtauSoal": ["Panduan pengamatan / pencatatan data pada Tabel 1", "Pertanyaan penemuan pola dari data yang kamu catat"],
      "ruangJawabanHint": "Catat data pengamatan pada Tabel 1 dan tuliskan pola yang kamu temukan.",
      "hintBox": {
        "judul": "Kotak Bantuan (Opsional) — Contoh Terisi Sebagian",
        "langkahAwalTerisi": "Langkah awal sudah terisi sebagai contoh pijakan...",
        "pertanyaanPenuntun": "Dari baris contoh tersebut, pola apa yang berubah pada langkah selanjutnya?"
      }
    },
    {
      "syncId": "STAGE_3_ABSTRACT",
      "judulTahap": "Bagian C: Temukan Polanya",
      "estimasiMenit": 18,
      "statusPenilaian": "Formatif (Non-Grading)",
      "instruksiSiswa": ["Lengkapi kalimat rumpang terbimbing di bawah untuk merumuskan konsep/rumus formal dari pola Bagian B."],
      "diagramSvg": null,
      "diagramCaption": null,
      "observationTable": null,
      "errorAnalysisBox": {
        "judul": "Analisis Kesalahan (Temukan Miskonsepsi!)",
        "kutipanSiswa": "Contoh pernyataan/langkah siswa fiktif yang mengandung kekeliruan konsep umum pada materi ini...",
        "pertanyaanAnalisis": "Di mana letak kesalahan penalaran tersebut? Jelaskan mengapa keliru dan tuliskan perbaikan yang benar!"
      },
      "showCalculationBox": true,
      "aktivitasAtauSoal": [
        "Kalimat rumpang terbimbing: Dari pola di Bagian B, apabila ... maka konsep/rumusnya dapat ditulis sebagai ______.",
        "Uji Transfer Posisi / Variasi Konteks (anti-hafalan) 1",
        "Latihan terbimbing menerapkan konsep/rumus formal 2"
      ],
      "ruangJawabanHint": "Lengkapi bagian rumpang dan tuliskan langkah penyelesaianmu secara runtut.",
      "hintBox": {
        "judul": "Kotak Bantuan (Opsional) — Langkah Awal Terisi Sebagian",
        "langkahAwalTerisi": "Diketahui ... Langkah substitusi awal: ...",
        "pertanyaanPenuntun": "Lanjutkan langkah terakhir dari baris contoh di atas."
      }
    },
    {
      "syncId": "STAGE_4_REFLEX",
      "judulTahap": "Bagian D: Tantangan 60 Detik",
      "estimasiMenit": 14,
      "statusPenilaian": "Formatif (Non-Grading)",
      "instruksiSiswa": ["Jawablah 3–5 soal tebak pola / estimasi cepat berikut tanpa kalkulator dan tanpa coretan panjang!"],
      "aktivitasAtauSoal": ["Tebak cepat 1", "Tebak cepat 2", "Tebak cepat 3", "Tebak cepat 4"],
      "ruangJawabanHint": "Isi jawaban cepat secara langsung.",
      "cekMandiri": {
        "instruksi": "Berilah tanda centang (✓) sesuai pemahamanmu saat ini (tanpa memengaruhi nilai rapor).",
        "pernyataan": [
          "Saya memahami pola konkret pada Bagian B sebelum memakai rumus.",
          "Saya mampu menyusun dan menerapkan rumus/aturan pada Bagian C.",
          "Saya siap menyelesaikan Misi Dunia Nyata pada Bagian E."
        ]
      }
    },
    {
      "syncId": "STAGE_5_TRANSFER",
      "judulTahap": "Bagian E: Misi Dunia Nyata",
      "estimasiMenit": 22,
      "statusPenilaian": "Sumatif (Dinilai)",
      "kriteriaSukses": [
        "Konsep dan langkah penyelesaian yang saya gunakan tepat sesuai Bagian C.",
        "Saya mampu menyelesaikan studi kasus nyata ini dengan analisis yang logis.",
        "Saya menjelaskan alasan keputusan secara runtut dan menulis Refleksi 1 Kalimat yang jujur."
      ],
      "instruksiSiswa": ["Bacalah Kriteria Sukses terlebih dahulu, lalu selesaikan Misi Dunia Nyata berikut secara mendalam."],
      "aktivitasAtauSoal": [
        "Studi Kasus Misi Dunia Nyata (terbuka, kontekstual, dengan panduan analisis langkah demi langkah)",
        "Penalaran What-If / Batas Pola: Jelaskan apa yang terjadi jika salah satu kondisi utama berubah dan berikan alasan berbasis bukti."
      ],
      "showCalculationBox": true,
      "ruangJawabanHint": "Tuliskan analisis lengkap, perhitungan/argumen, dan kesimpulan misimu di sini.",
      "refleksiSatuKalimatPrompt": "Tuliskan tepat 1 kalimat yang merangkum pemahaman terpenting atau perubahan cara berpikirmu setelah menyelesaikan misi hari ini:",
      "tantanganLevelBos": {
        "judul": "Tantangan Level Bos (Opsional — Pengayaan)",
        "skenario": "Skenario lintas konteks atau perubahan satu variabel utama pada Misi Dunia Nyata...",
        "pertanyaanTantangan": "Prediksikan dampaknya beserta pembuktiannya, atau rancanglah satu soal balik (reverse problem) untuk teman kelompokmu!"
      }
    }
  ],
  "peganganGuru": {
    "kunciJawabanPerTahap": [
      {
        "syncId": "STAGE_1_GATE",
        "judulTahap": "Bagian A: Pemanasan Cepat",
        "kunciAtauContohRespon": ["Contoh respons prasyarat 1", "Contoh respons prasyarat 2"],
        "catatanPenilaian": "Non-grading; jika peserta didik menandai 'Perlu Review', jalankan remedial singkat 2 menit sebelum Bagian B."
      },
      {
        "syncId": "STAGE_2_CONCRETE",
        "judulTahap": "Bagian B: Eksplorasi Konkret",
        "kunciAtauContohRespon": ["..."],
        "catatanPenilaian": "Non-grading; pantau observasi pola dan aktifkan Kotak Bantuan bagi peserta didik yang macet."
      },
      {
        "syncId": "STAGE_3_ABSTRACT",
        "judulTahap": "Bagian C: Temukan Polanya",
        "kunciAtauContohRespon": ["Jawaban kalimat rumpang & latihan terbimbing..."],
        "catatanPenilaian": "Non-grading; pastikan hubungan pola konkret ke rumus/istilah formal dipahami utuh."
      },
      {
        "syncId": "STAGE_4_REFLEX",
        "judulTahap": "Bagian D: Tantangan 60 Detik",
        "kunciAtauContohRespon": ["Kunci cepat 1..4"],
        "catatanPenilaian": "Non-grading; peserta didik yang tuntas 100% dalam separuh waktu ditugaskan menjadi Konsultan Kelompok / diarahkan ke Tantangan Level Bos."
      },
      {
        "syncId": "STAGE_5_TRANSFER",
        "judulTahap": "Bagian E: Misi Dunia Nyata",
        "kunciAtauContohRespon": ["Penyelesaian lengkap Misi Dunia Nyata...", "Contoh Refleksi 1 Kalimat berkualitas...", "Panduan jawaban Tantangan Level Bos..."],
        "catatanPenilaian": "Sumatif (Grading) menggunakan Rubrik Analitik 4 Level yang tersinkron dengan RPP."
      }
    ],
    "catatanIntervensiDiffSupport": "Panduan teknis guru menggunakan Kotak Bantuan & intervensi langkah mikro 3–5 menit.",
    "catatanPengayaanDiffEnrichment": "Panduan guru memfasilitasi Konsultan Kelompok & Tantangan Level Bos."
  }
}
Gaya aktif: ${style}. Kembalikan JSON valid saja.`;
}

export function validateAndNormalizeStructuredLkpd(
  rawJson: any,
  rpp: StructuredRppDocument
): StructuredLkpdDocument {
  const sanitized = deepSanitizeScienceObject(rawJson || {});
  const style: PedagogicalStyleId = rpp.pedagogicalStyle || 'gasing_bbl_dl';
  const phaseCal = rpp.phaseCalibration || resolvePhaseCalibration(rpp.identitas.fase);

  const rawStages: any[] = Array.isArray(sanitized?.tahapanLkpd) ? sanitized.tahapanLkpd : [];
  const stageBySync = new Map<string, any>();
  for (const st of rawStages) {
    const sid = String(st?.syncId || '').trim().toUpperCase();
    if (sid) stageBySync.set(sid, st);
  }

  const startMeeting = Math.max(1, Math.round(rpp.identitas.pertemuanKe || 1));
  const meetingCount = Math.max(
    1,
    Math.min(
      6,
      Math.round(
        rpp.identitas.jumlahPertemuan ||
          (rpp.identitas.pertemuanAkhir ? rpp.identitas.pertemuanAkhir - startMeeting + 1 : 1)
      )
    )
  );
  const endMeeting = startMeeting + meetingCount - 1;

  const tahapanLkpd: LkpdStageItem[] = CANONICAL_SYNC_STAGES.map((canonical, idx) => {
    const rppStage = rpp.pengalamanBelajar?.[idx];
    const src = stageBySync.get(canonical.syncId) || rawStages[idx] || {};
    const isSummative = canonical.syncId === 'STAGE_5_TRANSFER';
    const rppDuration = Number(rppStage?.durasiMenit || 15);
    const pertemuanLabel = resolveLkpdStageMeetingLabel(canonical.syncId, startMeeting, meetingCount);

    const instruksiSiswa = Array.isArray(src.instruksiSiswa)
      ? src.instruksiSiswa.map(String).filter(Boolean)
      : [`Ikuti kegiatan ${canonical.displayLabelLkpd} sesuai arahan guru.`];

    let aktivitasAtauSoal = Array.isArray(src.aktivitasAtauSoal)
      ? src.aktivitasAtauSoal
          .map((s: any) => String(s).replace(/^\s*\d+\.\s+/, '').trim())
          .filter(Boolean)
      : rppStage?.aktivitasMurid?.length
        ? rppStage.aktivitasMurid.map((s) => String(s).replace(/^\s*\d+\.\s+/, '').trim()).filter(Boolean)
        : [`Kerjakan aktivitas ${canonical.displayLabelLkpd} dengan cermat.`];

    // Enforce max 3 mini items on Bagian A (Pemanasan Cepat)
    if (canonical.syncId === 'STAGE_1_GATE' && aktivitasAtauSoal.length > 3) {
      aktivitasAtauSoal = aktivitasAtauSoal.slice(0, 3);
    }

    // Ensure formal friendly title (strip any raw STAGE_X_... prefix if AI leaked one)
    const rawTitle = String(src.judulTahap || '').replace(/STAGE_[1-5]_[A-Z]+\s*[:\-–]?\s*/gi, '').trim();
    const judulTahap = rawTitle
      ? rawTitle.startsWith(canonical.bagianKode)
        ? rawTitle
        : `${canonical.bagianKode}: ${rawTitle.replace(/^Tahap\s*\d+\s*[:\-–]?\s*/i, '')}`
      : canonical.displayLabelLkpd;

    // Normalize optional safe SVG diagram, observationTable, errorAnalysisBox, and showCalculationBox
    const safeSvg = sanitizeSafeDiagramSvg(src.diagramSvg);
    const diagramCaption =
      safeSvg && src.diagramCaption ? String(src.diagramCaption).trim() : null;

    let observationTable: LkpdObservationTable | null = null;
    if (
      src.observationTable &&
      Array.isArray(src.observationTable.headers) &&
      src.observationTable.headers.length >= 2 &&
      Array.isArray(src.observationTable.rows) &&
      src.observationTable.rows.length >= 1
    ) {
      const headers = src.observationTable.headers.map((h: any) => String(h ?? '').trim()).filter(Boolean);
      if (headers.length >= 2) {
        const rows = src.observationTable.rows.slice(0, 14).map((row: any) => {
          const arr = Array.isArray(row) ? row : [];
          return headers.map((_h: string, colIdx: number) => String(arr[colIdx] ?? ''));
        });
        observationTable = {
          ...(src.observationTable.caption
            ? { caption: String(src.observationTable.caption).trim() }
            : {}),
          headers,
          rows,
        };
      }
    }

    let errorAnalysisBox: LkpdErrorAnalysisBox | null = null;
    if (
      src.errorAnalysisBox &&
      String(src.errorAnalysisBox.kutipanSiswa || '').trim()
    ) {
      errorAnalysisBox = {
        judul: String(
          src.errorAnalysisBox.judul || 'Analisis Kesalahan (Temukan Miskonsepsi!)'
        ).trim(),
        kutipanSiswa: String(src.errorAnalysisBox.kutipanSiswa).trim(),
        pertanyaanAnalisis: String(
          src.errorAnalysisBox.pertanyaanAnalisis ||
            'Di mana letak kekeliruan penalaran di atas? Jelaskan alasanmu dan tuliskan perbaikan yang tepat!'
        ).trim(),
      };
    }

    const discipline = resolveSubjectDiscipline(rpp.identitas.mataPelajaran);
    const shouldShowWorkspaceBox =
      src.showCalculationBox === true ||
      (isSummative && (discipline.isStemFormula || discipline.id === 'seni_prakarya' || discipline.id === 'pjok'));

    const item: LkpdStageItem = {
      syncId: canonical.syncId,
      bagianKode: canonical.bagianKode,
      ...(pertemuanLabel ? { pertemuanLabel } : {}),
      judulTahap,
      estimasiMenit: rppDuration,
      statusPenilaian: isSummative ? 'Sumatif (Dinilai)' : 'Formatif (Non-Grading)',
      instruksiSiswa,
      ...(safeSvg ? { diagramSvg: safeSvg, diagramCaption } : {}),
      ...(observationTable ? { observationTable } : {}),
      ...(errorAnalysisBox ? { errorAnalysisBox } : {}),
      ...(shouldShowWorkspaceBox
        ? {
            showCalculationBox: true,
            workspaceBoxLabel: String(src.workspaceBoxLabel || discipline.workspaceBoxLabel).trim(),
          }
        : {}),
      aktivitasAtauSoal,
      ruangJawabanHint: String(
        src.ruangJawabanHint ||
          (isSummative
            ? 'Tuliskan analisis, karya/penyelesaian lengkap, dan alasan pengambilan keputusanmu di sini.'
            : canonical.syncId === 'STAGE_4_REFLEX'
              ? 'Isi jawaban singkat dan spontan secara langsung pada lembar kerja ini.'
              : 'Tuliskan hasil pengamatan atau jawabanmu secara ringkas dan jelas.')
      ),
    };

    if (canonical.syncId === 'STAGE_1_GATE') {
      item.statusPemanasanChecklist = true;
    }

    if (canonical.syncId === 'STAGE_4_REFLEX') {
      item.compactQuickAnswerMode = true;
    }

    // Guarantee DIFF_SUPPORT Hint Box at Bagian B & Bagian C
    if (canonical.syncId === 'STAGE_2_CONCRETE' || canonical.syncId === 'STAGE_3_ABSTRACT') {
      const hb = src.hintBox;
      item.hintBox = {
        judul: String(hb?.judul || 'Kotak Bantuan (Opsional) — Contoh Terisi Sebagian')
          .replace(/(?:\(\s*DIFF_SUPPORT\s*\)|DIFF_SUPPORT)/gi, ' ')
          .replace(/\s{2,}/g, ' ')
          .trim(),
        langkahAwalTerisi: String(
          hb?.langkahAwalTerisi ||
            'Contoh langkah awal terisi sebagian: identifikasi data utama yang diketahui terlebih dahulu, lalu amati pola perubahannya secara bertahap.'
        ),
        pertanyaanPenuntun: String(
          hb?.pertanyaanPenuntun ||
            'Berdasarkan langkah awal di atas, langkah sederhana apa yang dapat kamu lanjutkan sekarang?'
        ),
      };
    }

    // Guarantee Mindful Self-Assessment at Bagian D
    if (canonical.syncId === 'STAGE_4_REFLEX') {
      const cm = src.cekMandiri;
      item.cekMandiri = {
        instruksi: String(
          cm?.instruksi ||
            'Beri tanda centang (✓) sesuai kondisi pemahamanmu saat ini (Belum Paham | Mulai Paham | Sangat Paham). Cek ini tidak memengaruhi nilai rapor.'
        ),
        pernyataan:
          Array.isArray(cm?.pernyataan) && cm.pernyataan.length > 0
            ? cm.pernyataan.map(String).filter(Boolean)
            : [
                'Saya memahami pola dasar dari Eksplorasi Konkret pada Bagian B.',
                'Saya mampu merumuskan dan menerapkan konsep/rumus pada Bagian C.',
                'Saya siap menyelesaikan Misi Dunia Nyata pada Bagian E.',
              ],
      };
    }

    // Guarantee Student-Friendly Success Criteria, Refleksi 1 Kalimat, & Boss-Level Challenge at Bagian E
    if (isSummative) {
      item.kriteriaSukses =
        Array.isArray(src.kriteriaSukses) && src.kriteriaSukses.length > 0
          ? src.kriteriaSukses.map(String).filter(Boolean)
          : [
              'Konsep, pola, dan langkah penyelesaian yang saya gunakan tepat sesuai Bagian C.',
              'Saya berhasil menggunakan konsep untuk memecahkan studi kasus dunia nyata secara logis.',
              'Saya menjelaskan alasan keputusan dengan jelas dan menuliskan Refleksi 1 Kalimat yang jujur.',
            ];

      item.refleksiSatuKalimatPrompt = String(
        src.refleksiSatuKalimatPrompt ||
          'Tuliskan 1 kalimat yang merangkum hal paling bermakna atau perubahan cara berpikirmu setelah menyelesaikan Misi Dunia Nyata hari ini:'
      );

      const bos = src.tantanganLevelBos;
      item.tantanganLevelBos = {
        judul: String(bos?.judul || 'Tantangan Level Bos (Opsional — Pengayaan)')
          .replace(/(?:\(\s*DIFF_ENRICHMENT\s*\)|DIFF_ENRICHMENT)/gi, ' ')
          .replace(/\s{2,}/g, ' ')
          .trim(),
        skenario: String(
          bos?.skenario ||
            'Jika salah satu kondisi atau variabel utama pada Misi Dunia Nyata di atas diubah, situasi baru akan muncul.'
        ),
        pertanyaanTantangan: String(
          bos?.pertanyaanTantangan ||
            'Prediksikan perubahan hasil yang terjadi beserta pembuktiannya, atau rancanglah satu soal balik (reverse problem) untuk teman kelompokmu!'
        ),
      };
    }

    return item;
  });

  // Normalize Teacher Answer Key (Pegangan Guru) per Sync ID
  const rawKeys: any[] = Array.isArray(sanitized?.peganganGuru?.kunciJawabanPerTahap)
    ? sanitized.peganganGuru.kunciJawabanPerTahap
    : [];
  const keyBySync = new Map<string, any>();
  for (const k of rawKeys) {
    const sid = String(k?.syncId || '').trim().toUpperCase();
    if (sid) keyBySync.set(sid, k);
  }

  const kunciJawabanPerTahap: LkpdTeacherAnswerKeyItem[] = tahapanLkpd.map((st, idx) => {
    const srcKey = keyBySync.get(st.syncId) || rawKeys[idx] || {};
    const responses = Array.isArray(srcKey.kunciAtauContohRespon)
      ? srcKey.kunciAtauContohRespon
          .map((s: any) => String(s).replace(/^\s*\d+\.\s+/, '').trim())
          .filter(Boolean)
      : ['Contoh respons kunci diselaraskan dengan aktivitas peserta didik pada bagian ini.'];
    return {
      syncId: st.syncId,
      bagianKode: st.bagianKode,
      judulTahap: st.judulTahap,
      kunciAtauContohRespon: responses,
      catatanPenilaian: String(
        srcKey.catatanPenilaian ||
          (st.syncId === 'STAGE_5_TRANSFER'
            ? 'Sumatif (Grading): nilai menggunakan Rubrik Analitik 4 Level.'
            : 'Formatif (Non-Grading): gunakan untuk pemetaan cepat dan umpan balik langsung.')
      ),
    };
  });

  const lkpdDoc: StructuredLkpdDocument = deepSanitizeScienceObject({
    judulLkpd: String(
      sanitized?.judulLkpd || `LKPD Tersinkron: ${rpp.judulRpp.replace(/^Perencanaan Pembelajaran[^:]*:\s*/i, '')}`
    ),
    pedagogicalStyle: style,
    phaseCalibration: phaseCal,
    linkedRppTitle: rpp.judulRpp,
    identitas: {
      satuanPendidikan: rpp.identitas.satuanPendidikan,
      mataPelajaran: rpp.identitas.mataPelajaran,
      fase: rpp.identitas.fase,
      kelas: rpp.identitas.kelas,
      semester: rpp.identitas.semester,
      tahunPelajaran: rpp.identitas.tahunPelajaran,
      pertemuanKe: startMeeting,
      pertemuanAkhir: endMeeting,
      jumlahPertemuan: meetingCount,
      jpPerPertemuan: rpp.identitas.jpPerPertemuan,
      alokasiWaktuLabel: rpp.identitas.alokasiWaktuLabel,
      totalMenit: rpp.identitas.totalMenit,
      jpCount: rpp.identitas.jpCount,
      namaGuru: rpp.identitas.namaGuru,
      kepalaSekolah: rpp.identitas.kepalaSekolah,
    },
    // Lock TP 100% verbatim to RPP
    tujuanPembelajaran:
      Array.isArray(rpp.desainPembelajaran?.tujuanPembelajaran) &&
      rpp.desainPembelajaran.tujuanPembelajaran.length > 0
        ? [...rpp.desainPembelajaran.tujuanPembelajaran]
        : ['Peserta didik mampu memahami dan menerapkan konsep pembelajaran pada konteks nyata.'],
    petunjukUmumSiswa:
      Array.isArray(sanitized?.petunjukUmumSiswa) && sanitized.petunjukUmumSiswa.length > 0
        ? sanitized.petunjukUmumSiswa.map(String).filter(Boolean)
        : [
            'Tuliskan identitas dirimu secara lengkap pada kolom yang tersedia.',
            'Bagian A hingga Bagian D adalah ruang belajar tanpa tekanan nilai rapor; beranilah mencoba dan bertanya.',
            'Gunakan Kotak Bantuan pada Bagian B atau Bagian C apabila kamu membutuhkan pijakan awal.',
            'Baca Kriteria Sukses sebelum mengerjakan Misi Dunia Nyata pada Bagian E.',
          ],
    alatDanBahan:
      Array.isArray(sanitized?.alatDanBahan) && sanitized.alatDanBahan.length > 0
        ? sanitized.alatDanBahan.map(String).filter(Boolean)
        : ['Alat tulis', 'Buku catatan', 'Lembar LKPD ini'],
    tahapanLkpd,
    peganganGuru: {
      kunciJawabanPerTahap,
      rubrikSumatif: Array.isArray(rpp.asesmen?.rubrikKktp) ? [...rpp.asesmen.rubrikKktp] : [],
      catatanIntervensiDiffSupport: String(
        sanitized?.peganganGuru?.catatanIntervensiDiffSupport || rpp.diferensiasi?.perluBimbingan || ''
      ),
      catatanPengayaanDiffEnrichment: String(
        sanitized?.peganganGuru?.catatanPengayaanDiffEnrichment || rpp.diferensiasi?.mahir || ''
      ),
    },
    syncAudit: {
      allFiveSyncIdsPaired: false,
      timeAllocationMatchesRpp: false,
      formalFormulaDeferredToStage3: true,
      formativeSummativeSeparated: false,
      differentiationBoxesSynced: false,
      notOnlyMultipleChoice: true,
      phaseCalibrationApplied: true,
      formulaTextClean: true,
      formulaIssues: [],
    },
  });

  // Compute deterministic Sync Audit matching v1.2-complete guardrails + checklist + STEM cleanliness
  const allFiveSyncIdsPaired = CANONICAL_SYNC_STAGES.every(
    (c, i) =>
      lkpdDoc.tahapanLkpd[i]?.syncId === c.syncId &&
      (rpp.pengalamanBelajar?.[i]?.syncId || c.syncId) === c.syncId
  );

  const lkpdTotalMin = lkpdDoc.tahapanLkpd.reduce((s, st) => s + st.estimasiMenit, 0);
  const rppTotalMin = (rpp.pengalamanBelajar || []).reduce((s, st) => s + Number(st.durasiMenit || 0), 0);
  const timeAllocationMatchesRpp = lkpdTotalMin === rppTotalMin && lkpdTotalMin === rpp.identitas.totalMenit;

  // BBL_01 heuristic: Bagian A & B should not introduce display math `$$` or formal `\frac`
  const stage1And2Text = [
    ...(lkpdDoc.tahapanLkpd[0]?.aktivitasAtauSoal || []),
    ...(lkpdDoc.tahapanLkpd[1]?.aktivitasAtauSoal || []),
  ].join(' ');
  const formalFormulaDeferredToStage3 = !/\$\$|\\frac|\\dfrac|\\int|\\sum/.test(stage1And2Text);

  const formativeSummativeSeparated =
    lkpdDoc.tahapanLkpd.slice(0, 4).every((st) => st.statusPenilaian === 'Formatif (Non-Grading)') &&
    lkpdDoc.tahapanLkpd[4]?.statusPenilaian === 'Sumatif (Dinilai)' &&
    lkpdDoc.peganganGuru.rubrikSumatif.length >= 3;

  const differentiationBoxesSynced =
    Boolean(lkpdDoc.tahapanLkpd[1]?.hintBox) &&
    Boolean(lkpdDoc.tahapanLkpd[2]?.hintBox) &&
    Boolean(lkpdDoc.tahapanLkpd[3]?.cekMandiri) &&
    Boolean(lkpdDoc.tahapanLkpd[4]?.kriteriaSukses?.length) &&
    Boolean(lkpdDoc.tahapanLkpd[4]?.refleksiSatuKalimatPrompt) &&
    Boolean(lkpdDoc.tahapanLkpd[4]?.tantanganLevelBos);

  // SYNC_01 heuristic: reject multiple-choice-only worksheets (linear-time O(n) check, immune to ReDoS)
  const allItems = lkpdDoc.tahapanLkpd.flatMap((st) => st.aktivitasAtauSoal);
  const mcLikeCount = allItems.filter((q) => {
    const s = String(q || '');
    const idxA = s.search(/\bA\.\s/);
    if (idxA < 0) return false;
    const afterA = s.slice(idxA + 2);
    const idxB = afterA.search(/\bB\.\s/);
    if (idxB < 0) return false;
    return afterA.slice(idxB + 2).search(/\bC\.\s/) >= 0;
  }).length;
  const notOnlyMultipleChoice = allItems.length === 0 || mcLikeCount / allItems.length < 0.7;

  const formulaIssues = auditDocumentFormulas(lkpdDoc);

  lkpdDoc.syncAudit = {
    allFiveSyncIdsPaired,
    timeAllocationMatchesRpp,
    formalFormulaDeferredToStage3,
    formativeSummativeSeparated,
    differentiationBoxesSynced,
    notOnlyMultipleChoice,
    phaseCalibrationApplied: Boolean(lkpdDoc.phaseCalibration),
    formulaTextClean: formulaIssues.length === 0,
    formulaIssues,
  };

  return lkpdDoc;
}
