/**
 * Incoming Mail & Digital Disposition Domain Types (Tata Naskah Dinas / Permendagri 83/2022)
 *
 * Stored in `incoming_letters` (`app_documents` — MySQL multi-tenant isolated & auto-included in Full Backup).
 * Supports 3 disk-saving storage modes:
 *   1. `uploaded_file`: client-side compressed image (~150-250 KB) or PDF (<= 3 MB) in `/uploads/incoming-letters/`
 *   2. `external_link`: Google Drive / external URL for heavy attachments (0 KB on cPanel disk)
 *   3. `metadata_only`: AI scans photo/PDF then saves only structured metadata & summary (0 KB on cPanel disk)
 */

export type IncomingLetterUrgency = 'BIASA' | 'PENTING' | 'SEGERA' | 'RAHASIA';

export type IncomingLetterStatus =
  | 'MENUNGGU_DISPOSISI'
  | 'TERDISPOSISI'
  | 'DIPROSES'
  | 'SELESAI'
  | 'DIARSIPKAN';

export type IncomingStorageMode = 'uploaded_file' | 'external_link' | 'metadata_only';

export type DispositionActionCode =
  | 'TINDAK_LANJUTI'
  | 'WAKILI_HADIRI'
  | 'KOORDINASIKAN'
  | 'BUAT_SURAT_TUGAS'
  | 'BUAT_SURAT_BALASAN'
  | 'ARSIPKAN';

export interface IncomingLetterAiSuggestion {
  recommendedUids: string[];
  recommendedNames: string[];
  recommendedActions: DispositionActionCode[];
  rationale: string;
}

export interface IncomingLetterDisposition {
  disposedByUid: string;
  disposedByName: string;
  disposedAt: number;
  targetUids: string[];
  targetNames: string[];
  actions: DispositionActionCode[];
  note: string;
  deadlineDate?: string; // ISO YYYY-MM-DD
  acceptedFromAi?: boolean;
}

export interface IncomingLetterFollowUp {
  uid: string;
  name: string;
  roleLabel?: string;
  status: 'PENDING' | 'IN_PROGRESS' | 'DONE';
  note?: string;
  updatedAt: number;
}

export interface IncomingLetterDocument {
  id: string;
  tenantId: string;
  agendaNumber: string; // e.g. SM/001/2027 (strictly separate from outgoing continuous sequence)
  agendaSequence: number;
  calendarYear: string;

  originalNumber: string; // Nomor surat asli dari pengirim
  sender: string; // Asal / Instansi pengirim
  letterDate: string; // ISO YYYY-MM-DD
  receivedDate: string; // ISO YYYY-MM-DD
  subject: string; // Perihal
  summary?: string; // Ringkasan singkat (AI / manual)
  classificationCode: string; // Kode Permendagri No. 83/2022
  urgency: IncomingLetterUrgency;
  deadlineDate?: string; // Tanggal kegiatan / batas waktu
  eventLocation?: string; // Lokasi kegiatan jika undangan

  storageMode: IncomingStorageMode;
  fileUrl?: string;
  fileName?: string;
  fileMimeType?: string;
  fileSizeKb?: number;

  status: IncomingLetterStatus;
  aiSuggestion?: IncomingLetterAiSuggestion;
  disposition?: IncomingLetterDisposition;
  disposedToUids: string[]; // Top-level array for strict RBAC scoping
  followUps: IncomingLetterFollowUp[];

  createdByUid: string;
  createdByName: string;
  createdAt: number;
  updatedAt: number;
}

export const INCOMING_URGENCY_META: Record<
  IncomingLetterUrgency,
  { label: string; badgeClass: string }
> = {
  BIASA: {
    label: 'Biasa',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
  },
  PENTING: {
    label: 'Penting',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  SEGERA: {
    label: 'Segera / Mendesak',
    badgeClass: 'bg-rose-50 text-rose-700 border-rose-200',
  },
  RAHASIA: {
    label: 'Rahasia (KS & Penerima)',
    badgeClass: 'bg-purple-50 text-purple-800 border-purple-200',
  },
};

export const INCOMING_STATUS_META: Record<
  IncomingLetterStatus,
  { label: string; badgeClass: string }
> = {
  MENUNGGU_DISPOSISI: {
    label: 'Menunggu Disposisi KS',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-300',
  },
  TERDISPOSISI: {
    label: 'Terdisposisi',
    badgeClass: 'bg-blue-50 text-blue-800 border-blue-200',
  },
  DIPROSES: {
    label: 'Sedang Diproses',
    badgeClass: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  },
  SELESAI: {
    label: 'Selesai Ditindaklanjuti',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  },
  DIARSIPKAN: {
    label: 'Diarsipkan',
    badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
  },
};

export const DISPOSITION_ACTION_META: Record<DispositionActionCode, { label: string }> = {
  TINDAK_LANJUTI: { label: 'Tindak Lanjuti' },
  WAKILI_HADIRI: { label: 'Wakili / Hadiri' },
  KOORDINASIKAN: { label: 'Koordinasikan' },
  BUAT_SURAT_TUGAS: { label: 'Buat Surat Tugas' },
  BUAT_SURAT_BALASAN: { label: 'Siapkan Surat Balasan' },
  ARSIPKAN: { label: 'Arsipkan / Untuk Diketahui' },
};

export const DISPOSITION_ACTION_CODES: DispositionActionCode[] = [
  'TINDAK_LANJUTI',
  'WAKILI_HADIRI',
  'KOORDINASIKAN',
  'BUAT_SURAT_TUGAS',
  'BUAT_SURAT_BALASAN',
  'ARSIPKAN',
];
