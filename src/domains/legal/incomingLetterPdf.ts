import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import type { SchoolLetterheadInfo } from './legalDocumentTypes';
import {
  DISPOSITION_ACTION_META,
  INCOMING_STATUS_META,
  INCOMING_URGENCY_META,
  type IncomingLetterDocument,
} from './incomingLetterTypes';
import { drawOfficialPdfLetterhead, fetchImageAsDataUrl } from './schoolLetterheadPdf';

function fmtDateId(iso?: string | number): string {
  if (!iso) return '-';
  const d = typeof iso === 'number' ? new Date(iso) : new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
}

/**
 * Generates an official Indonesian "LEMBAR DISPOSISI" A4 PDF with unified School Letterhead.
 */
export async function downloadIncomingDispositionSheetPdf(
  letter: IncomingLetterDocument,
  letterhead: SchoolLetterheadInfo
): Promise<void> {
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const marginX = 18;
  const centerX = pageWidth / 2;

  let y = await drawOfficialPdfLetterhead(pdf, letterhead, { marginX, startY: 12 });

  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(12);
  pdf.setTextColor(15, 23, 42);
  pdf.text('LEMBAR DISPOSISI SURAT MASUK', centerX, y, { align: 'center' });
  y += 6;

  autoTable(pdf, {
    startY: y,
    margin: { left: marginX, right: marginX },
    theme: 'grid',
    styles: { fontSize: 9, cellPadding: 2.8, textColor: [15, 23, 42] },
    columnStyles: {
      0: { fontStyle: 'bold', cellWidth: 38, fillColor: [248, 250, 252] },
      1: { cellWidth: 52 },
      2: { fontStyle: 'bold', cellWidth: 36, fillColor: [248, 250, 252] },
      3: { cellWidth: 48 },
    },
    body: [
      [
        'No. Agenda',
        letter.agendaNumber || '-',
        'Diterima Tanggal',
        fmtDateId(letter.receivedDate),
      ],
      [
        'No. Surat Asli',
        letter.originalNumber || '-',
        'Tanggal Surat',
        fmtDateId(letter.letterDate),
      ],
      [
        'Klasifikasi Arsip',
        letter.classificationCode || '-',
        'Sifat Surat',
        INCOMING_URGENCY_META[letter.urgency]?.label || letter.urgency,
      ],
      [
        'Asal / Pengirim',
        { content: letter.sender || '-', colSpan: 3 },
      ],
      [
        'Perihal',
        { content: letter.subject || '-', colSpan: 3, styles: { fontStyle: 'bold' } },
      ],
      ...(letter.summary
        ? [['Ringkasan Isi', { content: letter.summary, colSpan: 3 }]]
        : []),
      ...(letter.deadlineDate || letter.eventLocation
        ? [
            [
              'Tenggat / Jadwal',
              letter.deadlineDate ? fmtDateId(letter.deadlineDate) : '-',
              'Lokasi',
              letter.eventLocation || '-',
            ],
          ]
        : []),
    ],
  });

  y = (pdf as any).lastAutoTable.finalY + 6;

  // Disposition Section Box
  const disp = letter.disposition;
  const actionsText =
    disp && disp.actions.length > 0
      ? disp.actions.map((a) => `[x] ${DISPOSITION_ACTION_META[a]?.label || a}`).join('   ')
      : 'Belum ada disposisi Kepala Sekolah.';

  autoTable(pdf, {
    startY: y,
    margin: { left: marginX, right: marginX },
    theme: 'grid',
    styles: { fontSize: 9, cellPadding: 3, textColor: [15, 23, 42] },
    head: [['DISPOSISI KEPALA SEKOLAH', '']],
    headStyles: { fillColor: [30, 58, 138], textColor: 255, fontStyle: 'bold' },
    columnStyles: {
      0: { fontStyle: 'bold', cellWidth: 46, fillColor: [248, 250, 252] },
    },
    body: [
      ['Diteruskan Kepada', disp?.targetNames?.join(', ') || '-'],
      ['Instruksi / Tindakan', actionsText],
      ['Catatan Kepala Sekolah', disp?.note || '-'],
      ['Batas Tindak Lanjut', disp?.deadlineDate ? fmtDateId(disp.deadlineDate) : '-'],
      ['Status Akhir', INCOMING_STATUS_META[letter.status]?.label || letter.status],
    ],
  });

  y = (pdf as any).lastAutoTable.finalY + 6;

  // Follow-ups table if any
  if (Array.isArray(letter.followUps) && letter.followUps.length > 0) {
    autoTable(pdf, {
      startY: y,
      margin: { left: marginX, right: marginX },
      theme: 'grid',
      styles: { fontSize: 8.5, cellPadding: 2.5 },
      head: [['Penerima Disposisi', 'Status', 'Catatan Tindak Lanjut', 'Diperbarui']],
      headStyles: { fillColor: [71, 85, 105], textColor: 255, fontStyle: 'bold' },
      body: letter.followUps.map((f) => [
        f.name,
        f.status === 'DONE' ? 'Selesai' : f.status === 'IN_PROGRESS' ? 'Diproses' : 'Menunggu',
        f.note || '-',
        fmtDateId(f.updatedAt),
      ]),
    });
    y = (pdf as any).lastAutoTable.finalY + 8;
  }

  // Signature block
  if (y > 235) {
    pdf.addPage();
    y = 22;
  }
  const sigX = pageWidth - marginX - 65;
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(9.5);
  pdf.setTextColor(15, 23, 42);
  pdf.text(
    `${letterhead.city ? `${letterhead.city}, ` : ''}${fmtDateId(disp?.disposedAt || letter.receivedDate)}`,
    sigX,
    y
  );
  pdf.setFont('helvetica', 'bold');
  pdf.text('Kepala Sekolah,', sigX, y + 5);

  const sigImg = disp ? await fetchImageAsDataUrl(letterhead.principalSignatureUrl) : null;
  if (sigImg) {
    try {
      pdf.addImage(sigImg, 'PNG', sigX + 2, y + 7, 34, 15);
    } catch {
      // ignore
    }
  }

  pdf.setFont('helvetica', 'bold');
  pdf.text(disp?.disposedByName || letterhead.principalName || 'Kepala Sekolah', sigX, y + 26);
  if (letterhead.principalNip) {
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8.5);
    pdf.text(`NIP. ${letterhead.principalNip}`, sigX, y + 30.5);
  }

  const safeName = `Lembar_Disposisi_${letter.agendaNumber || letter.id}`
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 80);
  pdf.save(`${safeName}.pdf`);
}

/**
 * Generates an official A4 Landscape "BUKU AGENDA SURAT MASUK" PDF for Accreditation & Audit.
 */
export async function downloadIncomingAgendaBookPdf(
  letters: IncomingLetterDocument[],
  letterhead: SchoolLetterheadInfo,
  periodLabel: string
): Promise<void> {
  const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const marginX = 14;
  const centerX = pageWidth / 2;

  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(13);
  pdf.setTextColor(15, 23, 42);
  pdf.text(`BUKU AGENDA SURAT MASUK — ${(letterhead.schoolName || 'SEKOLAH').toUpperCase()}`, centerX, 15, {
    align: 'center',
  });
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(9.5);
  pdf.setTextColor(71, 85, 105);
  pdf.text(
    `Periode: ${periodLabel} • Total: ${letters.length} surat • Klasifikasi Permendagri No. 83 Tahun 2022`,
    centerX,
    21,
    { align: 'center' }
  );

  autoTable(pdf, {
    startY: 26,
    margin: { left: marginX, right: marginX },
    styles: { fontSize: 8, cellPadding: 2.2 },
    headStyles: { fillColor: [30, 58, 138], textColor: 255, fontStyle: 'bold' },
    head: [
      [
        'No. Agenda',
        'Tgl Terima',
        'Klasifikasi',
        'Asal / Pengirim',
        'No. & Tgl Surat Asli',
        'Perihal',
        'Sifat',
        'Disposisi Ke',
        'Status',
      ],
    ],
    body: letters.map((l) => [
      l.agendaNumber || '-',
      fmtDateId(l.receivedDate),
      l.classificationCode || '-',
      l.sender || '-',
      `${l.originalNumber || '-'}\n(${fmtDateId(l.letterDate)})`,
      l.subject || '-',
      INCOMING_URGENCY_META[l.urgency]?.label || l.urgency,
      l.disposition?.targetNames?.join(', ') || '-',
      INCOMING_STATUS_META[l.status]?.label || l.status,
    ]),
  });

  const safePeriod = periodLabel.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 40);
  pdf.save(`Buku_Agenda_Surat_Masuk_${safePeriod}.pdf`);
}
