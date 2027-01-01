import type { UserRole } from '../../contexts/AuthContext';

export interface TutorSpotlightStep {
  /** Matches `data-tour="<target>"` in the DOM. If omitted or not found, renders as centered guide card. */
  target?: string;
  /** Optional tab to switch to before highlighting this step. */
  tabId?: string;
  title: string;
  body: string;
}

export interface TutorGuideItem {
  id: string;
  role: UserRole;
  /** Dashboard tab ID this guide belongs to (matches each dashboard's activeTab). */
  tabId: string;
  tabLabel: string;
  title: string;
  summary: string;
  category: 'utama' | 'harian' | 'administrasi' | 'ai_otomatisasi' | 'tips';
  keywords: string[];
  steps: string[];
  tip?: string;
  /** Optional interactive spotlight walkthrough steps on live UI elements. */
  tourSteps?: TutorSpotlightStep[];
}

/**
 * Single Source of Truth for EduOS Lapis-1 Contextual Tutor, Local Search, and Spotlight Tours.
 * 100% client-side, lazy-loaded, 0 server load, 0 AI tokens.
 */
export const EDUOS_HELP_CATALOG: TutorGuideItem[] = [
  // =========================================================================
  // KEPALA SEKOLAH (`admin`)
  // =========================================================================
  {
    id: 'admin-overview',
    role: 'admin',
    tabId: 'overview',
    tabLabel: 'Ringkasan',
    title: 'Memantau Kesehatan Portal & Kesiapan Sekolah',
    summary: 'Pantau statistik kehadiran, status kesiapan portal, dan pintasan cepat supervisi dari layar utama.',
    category: 'utama',
    keywords: ['ringkasan', 'overview', 'dashboard', 'kesiapan', 'statistik', 'kepala sekolah'],
    steps: [
      'Periksa bilah Kesiapan Portal Sekolah di bagian atas untuk memastikan profil, kop surat, dan jadwal sudah 100%.',
      'Gunakan kartu ringkasan harian untuk memantau keaktifan guru, kelas, dan agenda supervisi.',
      'Klik ikon Lonceng di pojok kanan atas untuk melihat notifikasi surat masuk baru atau pengajuan E-Sign.',
    ],
    tip: 'Jika Anda juga mengajar atau punya peran ganda, gunakan pemilih "Mode" di bagian atas layar untuk berpindah peran tanpa logout.',
    tourSteps: [
      {
        target: 'tour-tab-overview',
        tabId: 'overview',
        title: 'Tab Ringkasan Kepala Sekolah',
        body: 'Pusat pantauan cepat kondisi operasional sekolah setiap hari.',
      },
      {
        target: 'tour-notif-bell',
        title: 'Pusat Notifikasi Real-Time',
        body: 'Setiap surat masuk baru dari TU atau laporan tindak lanjut disposisi akan muncul di lonceng ini.',
      },
      {
        target: 'tour-staff-profile',
        title: 'Profil & Rekam Jejak Pribadi',
        body: 'Klik nama/foto Anda di kanan atas untuk melengkapi biodata, foto profil, atau melihat SK Yayasan Anda.',
      },
    ],
  },
  {
    id: 'admin-incoming-disposition',
    role: 'admin',
    tabId: 'incoming',
    tabLabel: 'Surat Masuk & Disposisi',
    title: 'Mendisposisikan Surat Masuk (1-Klik ACC AI)',
    summary: 'Tinjau surat masuk dari TU, gunakan 1-Klik ACC rekomendasi AI atau pilih penerima disposisi secara manual, lalu cetak Lembar Disposisi A4.',
    category: 'harian',
    keywords: ['surat masuk', 'disposisi', 'acc', 'ai', 'lembar disposisi', 'agenda', 'surat tugas', 'rahasia'],
    steps: [
      'Buka tab "Surat Masuk & Disposisi" (angka merah menunjukkan jumlah surat menunggu disposisi Anda).',
      'Baca ringkasan surat atau klik "Lihat Lampiran" untuk membuka foto/PDF asli.',
      'Jika TU sudah memindai surat dengan AI, Anda bisa langsung klik "1-Klik ACC Rekomendasi AI" atau klik "Disposisi" untuk mengubah penerima, instruksi, dan tenggat.',
      'Setelah didisposisikan, notifikasi langsung masuk ke akun Waka/TU/Bendahara/Guru penerima.',
      'Perlu menerbitkan Surat Tugas dari surat undangan dinas? Klik "Buat Surat Tugas" pada kartu surat — data dasar surat dan penerima otomatis terisi di menu Dokumen Legal!',
    ],
    tip: 'Surat berlabel RAHASIA otomatis dikunci oleh server: hanya Kepala Sekolah dan penerima disposisi yang dapat membukanya.',
    tourSteps: [
      {
        target: 'tour-tab-incoming',
        tabId: 'incoming',
        title: 'Tab Surat Masuk & Disposisi',
        body: 'Semua surat yang dicatat TU masuk ke sini dengan lencana jumlah antrean disposisi.',
      },
      {
        target: 'tour-incoming-header',
        tabId: 'incoming',
        title: 'Cetak Buku Agenda & Tambah Surat',
        body: 'Gunakan tombol Buku Agenda A4 untuk mencetak rekap resmi atau catat surat masuk langsung dari sini.',
      },
    ],
  },
  {
    id: 'admin-legal-sk',
    role: 'admin',
    tabId: 'legal',
    tabLabel: 'Dokumen Legal & E-Sign',
    title: 'Menerbitkan SK Mengajar (JTM Permendikdasmen 11/2025) & E-Sign',
    summary: 'Susun SK Pembagian Tugas Mengajar massal maupun khusus dengan perhitungan otomatis 24 JTM, pratinjau A4 wajib, dan tanda tangan digital QR.',
    category: 'administrasi',
    keywords: ['sk', 'legal', 'e-sign', 'tanda tangan', 'jtm', 'beban kerja', 'permendikdasmen', 'brankas', 'surat tugas'],
    steps: [
      'Pastikan Spesimen Tanda Tangan & Stempel KS sudah diunggah di sub-tab "Spesimen E-Sign KS".',
      'Untuk SK Mengajar massal, buka sub-tab "Generate Massal SK Mengajar" — beban mengajar langsung ditarik dari Kurikulum.',
      'Untuk guru dengan tugas tambahan khusus (mis. Ka. Lab 12 JTM, Wali Kelas 2 JTM, Guru Wali), buka "Buat Surat Tugas / SK", pilih guru, lalu klik "Tarik Beban dari Kurikulum" dan tambahkan preset tugas tambahannya.',
      'Ikuti SOP Pratinjau Draf A4: periksa tata naskah (Menimbang, Mengingat, KESATU–KETIGA) di modal pratinjau, lalu klik "Terbitkan & E-Sign Digital".',
      'Dokumen legal kelembagaan (Kemenkumham, NPSN, Izin Operasional, Sertifikat Tanah) disimpan aman di sub-tab "Brankas Legal Sekolah".',
    ],
    tip: 'SK yang sudah terbit tidak bisa dihapus permanen demi jejak audit, tetapi dapat dicabut statusnya ("Dicabut / Tidak Berlaku") jika terjadi kesalahan.',
    tourSteps: [
      {
        target: 'tour-tab-legal',
        tabId: 'legal',
        title: 'Tab Dokumen Legal & E-Sign',
        body: 'Pusat Brankas Legal Sekolah, Antrean E-Sign, Generate Massal SK KBM, dan Surat Tugas Khusus.',
      },
    ],
  },
  {
    id: 'admin-performance',
    role: 'admin',
    tabId: 'performance',
    tabLabel: 'Kinerja Guru (IPKG)',
    title: 'Membaca Rapor & Peringkat Kinerja Guru (IPKG 6 Pilar)',
    summary: 'Evaluasi kinerja guru secara objektif berbasis data nyata: SOP KBM, Perangkat RPP sesuai kalender TP, LMS, Refleksi, Supervisi, dan Pembinaan.',
    category: 'administrasi',
    keywords: ['ipkg', 'kinerja', 'rapor guru', 'peringkat', 'evaluasi', '6 pilar', 'apresiasi'],
    steps: [
      'Buka tab "Kinerja Guru" lalu pilih mode Bulanan atau Semester Aktif.',
      'Periksa rincian 6 pilar penilaian tiap guru — nilai Perangkat (20%) dihitung kumulatif terhadap target TP terjadwal di Kalender Akademik.',
      'Gunakan tombol "Kirim Apresiasi KS" pada Top 3 Guru untuk memberi pengakuan langsung ke akun guru.',
      'Ekspor laporan ke CSV atau Cetak/PDF untuk bahan rapat evaluasi bulanan.',
    ],
    tourSteps: [
      {
        target: 'tour-tab-performance',
        tabId: 'performance',
        title: 'Tab Rapor Kinerja Guru (IPKG)',
        body: 'Nilai dihitung otomatis dan adil dari aktivitas nyata guru tanpa input manual berulang.',
      },
    ],
  },
  {
    id: 'admin-supervision',
    role: 'admin',
    tabId: 'supervision',
    tabLabel: 'Supervisi',
    title: 'Menjalankan Supervisi Akademik & Tindak Lanjut',
    summary: 'Jadwalkan supervisi kelas, isi instrumen observasi, dan catat umpan balik pembinaan guru.',
    category: 'administrasi',
    keywords: ['supervisi', 'observasi', 'pembinaan', 'kelas', 'guru'],
    steps: [
      'Buka tab "Supervisi" untuk melihat daftar guru yang sudah atau belum disupervisi.',
      'Pilih guru lalu isi instrumen supervisi administrasi maupun observasi pembelajaran.',
      'Simpan hasil supervisi — skor otomatis masuk ke pilar Supervisi & Pembinaan pada Rapor Kinerja Guru.',
    ],
    tourSteps: [
      {
        target: 'tour-tab-supervision',
        tabId: 'supervision',
        title: 'Tab Supervisi Akademik',
        body: 'Hasil supervisi di sini langsung terhubung dengan nilai kinerja guru dan catatan pembinaan.',
      },
    ],
  },

  // =========================================================================
  // TATA USAHA (`tu`)
  // =========================================================================
  {
    id: 'tu-incoming-camera-ai',
    role: 'tu',
    tabId: 'incoming',
    tabLabel: 'Surat Masuk',
    title: 'Mencatat Surat Masuk dengan Foto Kamera & AI Otomatis',
    summary: 'Foto surat kertas langsung dari HP/APK atau pilih PDF, biarkan AI mengisi form + draf disposisi, sambil menghemat ruang disk server.',
    category: 'ai_otomatisasi',
    keywords: ['surat masuk', 'kamera', 'foto', 'scan', 'ai', 'hemat disk', 'disposisi', 'agenda', 'google drive'],
    steps: [
      'Buka tab "Surat Masuk", lalu klik tombol "+ Catat Surat Masuk".',
      'Pilih mode penyimpanan: "Foto Kompresi / PDF Ringan" (default, foto otomatis dikecilkan ~180 KB), "Metadata Saja" (0 KB di server), atau "Tautan Google Drive" untuk lampiran > 3 MB.',
      'Klik "Foto Langsung (Kamera)" untuk langsung memotret surat fisik, atau "Pilih Galeri / PDF" untuk berkas dari WhatsApp/email.',
      'Jika centang "Otomatis baca AI" aktif, AI langsung mengisi Pengirim, Nomor Surat, Tanggal, Perihal, Klasifikasi Permendagri 83, dan rekomendasi disposisi.',
      'Cek sekilas hasilnya lalu klik "Simpan & Kirim Notif ke KS" — nomor agenda SM/XXX/YYYY terbuat otomatis terpisah dari nomor surat keluar.',
    ],
    tip: 'Di APK Android v1.2.1+, tombol "Foto Langsung (Kamera)" langsung membuka kamera belakang HP tanpa perlu lewat File Manager.',
    tourSteps: [
      {
        target: 'tour-tab-incoming',
        tabId: 'incoming',
        title: 'Tab Surat Masuk TU',
        body: 'Semua surat masuk dicatat di sini dengan penomoran agenda terpisah (SM/001/YYYY).',
      },
      {
        target: 'tour-incoming-header',
        tabId: 'incoming',
        title: 'Catat Surat & Cetak Buku Agenda',
        body: 'Klik "+ Catat Surat Masuk" untuk memotret surat dan membaca otomatis dengan AI.',
      },
    ],
  },
  {
    id: 'tu-letters-mailmerge',
    role: 'tu',
    tabId: 'letters',
    tabLabel: 'Surat Keluar',
    title: 'Membuat Surat Keluar & Undangan Massal (Mail Merge A4)',
    summary: 'Terbitkan surat tunggal atau undangan serentak untuk seluruh siswa/kelas dengan nomor kontinu Permendagri 83 dan pratinjau draf wajib.',
    category: 'harian',
    keywords: ['surat keluar', 'undangan', 'raport', 'massal', 'mail merge', 'permendagri', 'nomor surat', 'cetak', 'a4'],
    steps: [
      'Buka tab "Surat Keluar" dan pilih template surat yang tersedia.',
      'Sistem otomatis menyambung nomor urut kontinu sekolah (gabungan Surat Keluar TU + SK Kepala Sekolah) sesuai klasifikasi Permendagri 83/2022.',
      'Untuk undangan massal (mis. Undangan Pembagian Raport), pilih mode penerima massal (per kelas / semua siswa / PTK) agar nama & kelas otomatis terisi dari database.',
      'Klik Pratinjau Draf terlebih dahulu untuk memeriksa kerapian tata letak A4, lalu terbitkan & cetak PDF.',
    ],
    tourSteps: [
      {
        target: 'tour-tab-letters',
        tabId: 'letters',
        title: 'Tab Surat Keluar TU',
        body: 'Penomoran surat di sini berjalan kontinu bersama SK Kepala Sekolah agar tidak pernah dobel.',
      },
    ],
  },
  {
    id: 'tu-templates-ai',
    role: 'tu',
    tabId: 'templates',
    tabLabel: 'Template Surat',
    title: 'Membuat Template Surat Otomatis dari Foto/Scan dengan AI',
    summary: 'Cukup unggah tangkapan layar atau foto contoh surat lama sekolah agar AI menyusun template rapi yang bisa dipakai ulang berkali-kali.',
    category: 'ai_otomatisasi',
    keywords: ['template', 'contoh surat', 'screenshot', 'tangkapan layar', 'ai', 'format surat'],
    steps: [
      'Buka tab "Template Surat" lalu pilih fitur buat template dengan bantuan AI.',
      'Unggah foto/screenshot contoh surat sekolah atau tempelkan teks suratnya.',
      'AI mengekstrak struktur resmi rata atas-bawah lengkap dengan variabel otomatis (nama siswa, kelas, tanggal, nomor surat).',
      'Simpan template agar langsung muncul di menu Surat Keluar.',
    ],
    tourSteps: [
      {
        target: 'tour-tab-templates',
        tabId: 'templates',
        title: 'Tab Template Surat',
        body: 'Kelola dan buat template surat standar sekolah di sini menggunakan bantuan AI.',
      },
    ],
  },
  {
    id: 'tu-exam-print',
    role: 'tu',
    tabId: 'exam_print',
    tabLabel: 'Cetak Ujian & LJK',
    title: 'Mencetak Antrean LJK & Berkas Ujian dari Guru',
    summary: 'Terima permintaan cetak LJK yang dikirim guru dari Studio LJK dan cetak siap pakai sesuai kelas dan warna kode guru.',
    category: 'harian',
    keywords: ['ljk', 'cetak', 'ujian', 'antrean', 'print', 'lembar jawab'],
    steps: [
      'Buka tab "Cetak Ujian & LJK" untuk melihat antrean cetak yang dikirim para guru.',
      'Periksa jumlah lembar, kelas sasaran, dan kode warna pojok kanan atas tiap guru.',
      'Klik Cetak / Unduh PDF lalu tandai selesai setelah selesai dicetak agar guru tahu berkas siap diambil.',
    ],
    tourSteps: [
      {
        target: 'tour-tab-exam_print',
        tabId: 'exam_print',
        title: 'Tab Antrean Cetak Ujian & LJK',
        body: 'Semua LJK yang dikirim guru dari menu Alat Guru masuk otomatis ke antrean ini.',
      },
    ],
  },
  {
    id: 'tu-students-cards',
    role: 'tu',
    tabId: 'student_cards',
    tabLabel: 'Kartu Pelajar',
    title: 'Mengelola Data Siswa & Mencetak Kartu Pelajar',
    summary: 'Perbarui biodata siswa di tab Data Siswa, lalu desain & cetak Kartu Pelajar massal di tab Kartu Pelajar.',
    category: 'administrasi',
    keywords: ['siswa', 'kartu pelajar', 'nisn', 'biodata', 'orang tua', 'cetak kartu'],
    steps: [
      'Pastikan data NISN, kelas, dan foto siswa sudah lengkap di tab "Data Siswa".',
      'Buka tab "Kartu Pelajar" untuk memilih kelas dan mencetak kartu secara massal.',
      'Gunakan tab "Data Orang Tua" bila perlu memperbarui nomor WhatsApp atau identitas wali murid.',
    ],
    tourSteps: [
      {
        target: 'tour-tab-student_cards',
        tabId: 'student_cards',
        title: 'Tab Studio Kartu Pelajar',
        body: 'Cetak kartu pelajar ber-QR langsung dari database siswa aktif.',
      },
    ],
  },

  // =========================================================================
  // WAKA KURIKULUM (`curriculum`)
  // =========================================================================
  {
    id: 'curriculum-schedule-flow',
    role: 'curriculum',
    tabId: 'beban',
    tabLabel: 'Beban Mengajar',
    title: 'Alur Menyusun Beban Mengajar hingga Jadwal Otomatis',
    summary: 'Isi struktur waktu, kelas, beban mengajar, dan ketersediaan guru, lalu generate jadwal otomatis yang juga menjadi sumber data SK Mengajar KS.',
    category: 'utama',
    keywords: ['jadwal', 'beban mengajar', 'jp', 'otomatisasi', 'struktur waktu', 'ketersediaan', 'kode guru'],
    steps: [
      'Lengkapi urutan dasar: "Struktur Waktu" → "Parameter Kelas" → "Ketersediaan Guru".',
      'Di tab "Beban Mengajar", tetapkan mata pelajaran, rombel, JP per minggu, dan Kode Guru (kode ini juga otomatis muncul di LJK guru).',
      'Buka tab "Otomatisasi Jadwal" untuk menyusun jadwal bebas bentrok secara otomatis.',
      'Data Beban Mengajar di sini langsung tersinkronisasi ke fitur "Generate Massal SK" dan "Tarik Beban dari Kurikulum" di akun Kepala Sekolah.',
    ],
    tip: 'Pastikan Kalender Akademik (tab Kalender Akademik) diisi jadwal efektif bulanannya karena sistem IPKG memakai kalender tersebut sebagai target bulanan RPP guru.',
    tourSteps: [
      {
        target: 'tour-tab-beban',
        tabId: 'beban',
        title: 'Tab Beban Mengajar',
        body: 'Sumber data utama JP guru, Wali Kelas, dan Kode Guru untuk jadwal, LJK, serta SK Kepala Sekolah.',
      },
      {
        target: 'tour-tab-otomatisasi',
        tabId: 'otomatisasi',
        title: 'Tab Otomatisasi Jadwal',
        body: 'Setelah beban mengajar lengkap, jalankan penyusunan jadwal otomatis di tab ini.',
      },
    ],
  },
  {
    id: 'curriculum-exam-cbt',
    role: 'curriculum',
    tabId: 'exam',
    tabLabel: 'Manajemen Ujian',
    title: 'Mengelola Jadwal Ujian, Token CBT, & Panitia Ujian',
    summary: 'Atur sesi ujian, kartu peserta, token CBT, pengawas, serta pendelegasian peran Panitia/Operator Ujian.',
    category: 'harian',
    keywords: ['ujian', 'cbt', 'token', 'jadwal ujian', 'panitia', 'kartu ujian', 'pts', 'pas', 'uas'],
    steps: [
      'Buka tab "Manajemen Ujian" untuk membuat periode ujian baru (PTS/PAS/PAT/Tryout).',
      'Susun jadwal sesi ujian, hubungkan dengan Bank Soal CBT guru, dan kelola token masuk siswa.',
      'Delegasikan tugas ke Panitia/Operator Ujian bila diperlukan agar operasional saat hari-H lebih ringan.',
    ],
    tourSteps: [
      {
        target: 'tour-tab-exam',
        tabId: 'exam',
        title: 'Tab Manajemen Ujian & CBT',
        body: 'Semua pengaturan sesi ujian, token, dan kartu peserta dikelola terpusat di sini.',
      },
    ],
  },
  {
    id: 'curriculum-kb-prota',
    role: 'curriculum',
    tabId: 'kb_kurikulum',
    tabLabel: 'Basis Pengetahuan AI',
    title: 'Mengisi Basis Pengetahuan AI (KOSP & CP) & Verifikasi Prota/Promes',
    summary: 'Unggah KOSP/CP sekolah agar AI pembuat RPP guru selaras dengan kurikulum sekolah, lalu verifikasi Prota/Promes guru.',
    category: 'ai_otomatisasi',
    keywords: ['kosp', 'cp', 'basis pengetahuan', 'prota', 'promes', 'verifikasi', 'supervisi', 'kalender'],
    steps: [
      'Buka tab "Basis Pengetahuan AI (KOSP & CP)" untuk menaruh dokumen CP/KOSP acuan sekolah.',
      'AI generator RPP guru akan otomatis mengacu pada dokumen di sini agar perangkat ajar seragam.',
      'Periksa dan setujui Prota/Promes kiriman guru di tab "Verifikasi Prota/Promes".',
    ],
    tourSteps: [
      {
        target: 'tour-tab-kb_kurikulum',
        tabId: 'kb_kurikulum',
        title: 'Basis Pengetahuan AI Kurikulum',
        body: 'Dokumen KOSP & CP di sini menjadi referensi otomatis saat guru menyusun RPP dengan AI.',
      },
    ],
  },

  // =========================================================================
  // GURU (`teacher`)
  // =========================================================================
  {
    id: 'teacher-absensi-jurnal',
    role: 'teacher',
    tabId: 'absensi',
    tabLabel: 'Absensi & Jurnal',
    title: 'Mengisi Absensi Siswa & Jurnal Mengajar Harian',
    summary: 'Catat kehadiran siswa (H/D/T/I/S/A) dan ringkasan materi KBM setiap jam pelajaran untuk membangun skor SOP KBM.',
    category: 'harian',
    keywords: ['absensi', 'jurnal', 'kbm', 'kehadiran', 'hadir', 'alfa', 'disposisi'],
    steps: [
      'Buka tab "Absensi & Jurnal" (tampilan awal saat login Guru).',
      'Pilih jadwal kelas hari ini, tandai siswa yang tidak hadir (secara default siswa ditandai Hadir agar cepat), lalu isi ringkasan materi KBM.',
      'Klik Simpan — data langsung tercatat di rekap kehadiran kelas dan pilar SOP KBM Anda.',
      'Jika Kepala Sekolah mendisposisikan surat masuk untuk Anda, kotak "Disposisi Masuk" akan otomatis muncul di atas halaman.',
    ],
    tourSteps: [
      {
        target: 'tour-tab-absensi',
        tabId: 'absensi',
        title: 'Tab Absensi & Jurnal Harian',
        body: 'Isi presensi kelas dan jurnal mengajar setiap pertemuan dari sini.',
      },
    ],
  },
  {
    id: 'teacher-rpp-ai',
    role: 'teacher',
    tabId: 'materi',
    tabLabel: 'RPP & LKPD',
    title: 'Membuat RPP / Modul Ajar AI (Termasuk Inovasi Model) & Simpan Arsip',
    summary: 'Susun RPP & LKPD otomatis dari Prota/Promes Anda, tambahkan inovasi model pembelajaran bila diinginkan, lalu klik Simpan Arsip RPP.',
    category: 'ai_otomatisasi',
    keywords: ['rpp', 'modul ajar', 'lkpd', 'ai', 'inovasi', 'arsip rpp', 'prota', 'promes', 'tp'],
    steps: [
      'Pastikan Tujuan Pembelajaran (TP) sudah disusun di tab "Prota & Promes".',
      'Buka tab "RPP & LKPD", pilih Mapel, Kelas, dan TP yang ingin dibuatkan modul ajar.',
      'Jika ingin berinovasi dengan model pembelajaran baru (Injeksi ke Model Utama atau Model Inovasi Mandiri), wajib tuliskan langkah/desain pembelajarannya agar AI mengintegrasikannya secara utuh.',
      'Setelah AI selesai menyusun, WAJIB klik tombol "Simpan Arsip RPP" agar muncul di daftar arsip dan terhitung pada skor Perangkat Kinerja Guru.',
    ],
    tip: 'Target kelengkapan RPP bulanan mengikuti jadwal TP yang Anda rencanakan di Prota/Promes sesuai Kalender Akademik.',
    tourSteps: [
      {
        target: 'tour-tab-promes',
        tabId: 'promes',
        title: '1. Susun Prota & Promes',
        body: 'Rencanakan daftar TP per semester di sini sebelum membuat RPP.',
      },
      {
        target: 'tour-tab-materi',
        tabId: 'materi',
        title: '2. Generator & Arsip RPP / LKPD',
        body: 'Buat RPP dengan AI lalu klik "Simpan Arsip RPP" agar tercatat resmi.',
      },
    ],
  },
  {
    id: 'teacher-ljk-studio',
    role: 'teacher',
    tabId: 'tools',
    tabLabel: 'Alat Guru',
    title: 'Membuat & Mencetak LJK (Kode Guru Otomatis + Kirim ke TU)',
    summary: 'Buat Lembar Jawab Komputer/Ujian sesuai tipe soal (PG, Esai bergaris, atau Grid kotak untuk Matematika/Sains) dengan identitas siswa dan kode warna guru.',
    category: 'harian',
    keywords: ['ljk', 'lembar jawab', 'cetak ljk', 'kode guru', 'esai', 'grid', 'alat guru', 'kirim tu'],
    steps: [
      'Buka tab "Alat Guru" lalu pilih Studio Cetak LJK.',
      'Atur jumlah soal Pilihan Ganda dan Esai; untuk mapel eksakta (Matematika/Fisika/Kimia/Biologi), pilih mode Esai Grid/Kotak agar siswa lebih rapi menulis rumus atau grafik.',
      'Pilih kelas/siswa agar nama & identitas siswa terisi otomatis; kode guru + warna pembeda di pojok kanan atas otomatis diambil dari data Kurikulum.',
      'Cetak langsung ke PDF atau klik "Kirim ke Antrean Cetak TU" agar staf TU yang mencetakkan.',
    ],
    tourSteps: [
      {
        target: 'tour-tab-tools',
        tabId: 'tools',
        title: 'Tab Alat Guru (Studio LJK)',
        body: 'Buat LJK siap cetak berkode warna guru dan kirim langsung ke TU dari tab ini.',
      },
    ],
  },
  {
    id: 'teacher-cbt-nilai',
    role: 'teacher',
    tabId: 'cbt_bank',
    tabLabel: 'Bank Soal CBT',
    title: 'Menyusun Bank Soal CBT & Input Nilai (Termasuk Nilai Luar CBT)',
    summary: 'Buat bank soal CBT dengan AI atau impor Word, serta input nilai harian/UTS/UAS termasuk ujian eksternal seperti UAMNU.',
    category: 'harian',
    keywords: ['cbt', 'bank soal', 'word', 'nilai', 'input nilai', 'uas', 'uts', 'uamnu', 'lms'],
    steps: [
      'Buka tab "Bank Soal CBT" untuk membuat soal baru, generate soal dengan AI, atau impor dari dokumen Word (.docx).',
      'Gunakan tab "Kelas Digital (LMS)" untuk membagikan materi, tugas harian, atau Buku Interaktif kepada siswa.',
      'Buka tab "Input Nilai" untuk memasukkan atau menarik nilai tugas/CBT; jika ada ujian di luar sistem CBT (mis. UAMNU), Anda cukup menginput nilai jadinya langsung di kolom UAS.',
    ],
    tourSteps: [
      {
        target: 'tour-tab-cbt_bank',
        tabId: 'cbt_bank',
        title: 'Tab Bank Soal CBT',
        body: 'Kelola soal pilihan ganda, esai, dan impor dokumen Word untuk ujian CBT.',
      },
      {
        target: 'tour-tab-nilai',
        tabId: 'nilai',
        title: 'Tab Input Nilai',
        body: 'Kelola seluruh nilai harian, UTS, UAS, dan rekap rapor mata pelajaran Anda.',
      },
    ],
  },
  {
    id: 'teacher-profile-legal',
    role: 'teacher',
    tabId: 'profil',
    tabLabel: 'Profil & Rekam Jejak',
    title: 'Memperbarui Profil Mandiri, Izin Tampil Website, & Melihat SK Resmi',
    summary: 'Perbaiki ejaan nama/gelar, ganti foto profil, atur izin tampil di website sekolah, dan pantau timeline seluruh SK penugasan dari Kepala Sekolah.',
    category: 'administrasi',
    keywords: ['profil', 'foto', 'nama', 'gelar', 'website', 'sk', 'rekam jejak', 'berkas legal', 'timeline'],
    steps: [
      'Buka tab "Profil & Rekam Jejak" (atau klik nama Anda di pojok kanan atas layar).',
      'Perbarui nama lengkap/gelar, NUPTK/NIP, unggah foto profil baru, dan centang izin jika bersedia ditampilkan pada Direktori Guru di website sekolah.',
      'Lihat riwayat timeline seluruh penugasan resmi Anda yang otomatis tercatat setiap kali Kepala Sekolah menerbitkan SK.',
      'Untuk mengunduh PDF SK ber-QR resmi, buka tab "Berkas Legal".',
    ],
    tourSteps: [
      {
        target: 'tour-tab-profil',
        tabId: 'profil',
        title: 'Tab Profil & Rekam Jejak Guru',
        body: 'Edit foto/nama mandiri dan pantau timeline seluruh SK penugasan Anda di sini.',
      },
      {
        target: 'tour-tab-legal',
        tabId: 'legal',
        title: 'Tab Berkas Legal',
        body: 'Unduh PDF SK Mengajar & Surat Tugas ber-tanda tangan digital (QR) milik Anda.',
      },
    ],
  },

  // =========================================================================
  // BENDAHARA (`bendahara`)
  // =========================================================================
  {
    id: 'bendahara-approval',
    role: 'bendahara',
    tabId: 'persetujuan',
    tabLabel: 'Persetujuan Pembayaran',
    title: 'Memverifikasi Pembayaran Siswa & Mengelola Tunggakan',
    summary: 'Periksa bukti transfer SPP/tagihan dari siswa, setujui pembayaran, dan pantau laporan tunggakan per kelas.',
    category: 'harian',
    keywords: ['pembayaran', 'spp', 'persetujuan', 'verifikasi', 'tunggakan', 'tagihan', 'master', 'keuangan'],
    steps: [
      'Atur jenis dan nominal tagihan sekolah di tab "Master Tagihan" serta pastikan periode aktif di "Periode Keuangan".',
      'Buka tab "Persetujuan Pembayaran" untuk mengecek bukti transfer masuk dan klik Setujui/Tolak.',
      'Pantau daftar siswa yang belum lunas di tab "Laporan Tunggakan" dan arsip transaksi di "Riwayat Pembayaran".',
    ],
    tourSteps: [
      {
        target: 'tour-tab-persetujuan',
        tabId: 'persetujuan',
        title: 'Tab Persetujuan Pembayaran',
        body: 'Verifikasi bukti bayar dari siswa/orang tua secara cepat dari tab ini.',
      },
      {
        target: 'tour-tab-laporan',
        tabId: 'laporan',
        title: 'Tab Laporan Tunggakan',
        body: 'Rekap otomatis tagihan belum terbayar per kelas dan periode.',
      },
    ],
  },

  // =========================================================================
  // SISWA (`student`)
  // =========================================================================
  {
    id: 'student-daily-flow',
    role: 'student',
    tabId: 'dashboard',
    tabLabel: 'Beranda',
    title: 'Melihat Jadwal, Mengerjakan Tugas LMS, & Mengisi Refleksi',
    summary: 'Akses jadwal pelajaran harian, buka materi/tugas guru di Kelas Digital, dan isi refleksi belajar harian.',
    category: 'utama',
    keywords: ['siswa', 'jadwal', 'tugas', 'lms', 'ujian', 'refleksi', 'pembayaran', 'profil'],
    steps: [
      'Buka tab "Jadwal" untuk melihat mata pelajaran dan jam masuk hari ini.',
      'Buka tab "Kelas Digital (LMS)" untuk membaca materi, membuka Buku Interaktif, dan mengumpulkan tugas.',
      'Isi refleksi belajar singkat di tab "Refleksi & Keaktifan" setelah kegiatan belajar selesai.',
      'Cek status pembayaran SPP atau unggah bukti bayar di tab "Pembayaran".',
    ],
    tourSteps: [
      {
        target: 'tour-tab-dashboard',
        tabId: 'dashboard',
        title: 'Beranda Siswa',
        body: 'Ringkasan aktivitas belajar, pengumuman, dan status harianmu.',
      },
      {
        target: 'tour-tab-lms',
        tabId: 'lms',
        title: 'Kelas Digital (LMS)',
        body: 'Semua materi guru, buku interaktif, dan pengumpulan tugas ada di sini.',
      },
    ],
  },

  // =========================================================================
  // ADMIN SEKOLAH (`super_admin`)
  // =========================================================================
  {
    id: 'superadmin-users-settings',
    role: 'super_admin',
    tabId: 'users',
    tabLabel: 'Pengguna',
    title: 'Mengelola Akun PTK/Siswa, Kunci AI BYOK, & Hapus Akun Bersih',
    summary: 'Atur peran pengguna (termasuk peran ganda), hapus akun duplikat yang belum punya riwayat data, serta atur kop surat & kunci API AI sekolah.',
    category: 'administrasi',
    keywords: ['pengguna', 'user', 'role', 'hapus akun', 'duplikat', 'pengaturan', 'byok', 'api key', 'kop surat', 'backup'],
    steps: [
      'Di tab "Pengguna", Anda dapat menyetujui akun baru, mengatur peran ganda (mis. Guru + Waka Kurikulum), atau menghapus permanen akun salah daftar khusus yang berstatus "Akun Bersih (0 riwayat)".',
      'Buka tab "Pengaturan" untuk mengisi Kop Surat resmi sekolah dan memasukkan Kunci API Gemini (BYOK) agar fitur AI RPP, CBT, dan Surat Masuk aktif.',
      'Gunakan tab "Arsip & Database" untuk mengunduh cadangan (backup) berkala seluruh data sekolah.',
    ],
    tip: 'Demi keamanan dan privasi, akun Admin Sekolah tidak dapat mengintip menu khusus Kepala Sekolah kecuali memang diberi peran Kepala Sekolah secara resmi.',
    tourSteps: [
      {
        target: 'tour-tab-users',
        tabId: 'users',
        title: 'Tab Manajemen Pengguna',
        body: 'Kelola peran guru/staf/siswa serta pembersihan akun duplikat tanpa riwayat.',
      },
      {
        target: 'tour-tab-settings',
        tabId: 'settings',
        title: 'Tab Pengaturan & Kunci AI (BYOK)',
        body: 'Atur identitas sekolah, kop surat resmi, dan kunci API Gemini di sini.',
      },
    ],
  },

  // =========================================================================
  // PERAN KHUSUS (Panitia Ujian, Panitia PPDB, Orang Tua)
  // =========================================================================
  {
    id: 'exam-committee-guide',
    role: 'exam_committee',
    tabId: 'overview',
    tabLabel: 'Panel Panitia Ujian',
    title: 'Menjalankan Operasional Ujian & Token CBT',
    summary: 'Pantau sesi ujian aktif, distribusi token, kehadiran peserta ujian, dan kendala teknis ruang ujian.',
    category: 'utama',
    keywords: ['panitia', 'ujian', 'cbt', 'token', 'pengawas', 'peserta'],
    steps: [
      'Pantau daftar sesi ujian yang aktif hari ini dan pastikan token ujian siap dibagikan ke pengawas ruang.',
      'Gunakan fitur reset sesi bila ada peserta yang terputus perangkatnya saat ujian berlangsung.',
      'Rekap daftar hadir dan berita acara ujian setelah sesi selesai.',
    ],
  },
  {
    id: 'admission-staff-guide',
    role: 'admission_staff',
    tabId: 'overview',
    tabLabel: 'Panel PPDB',
    title: 'Memverifikasi Pendaftar PPDB / SPMB Baru',
    summary: 'Cek berkas KK/KTP calon siswa baru, ubah status verifikasi, dan kelola daftar diterima.',
    category: 'utama',
    keywords: ['ppdb', 'spmb', 'pendaftar', 'calon siswa', 'verifikasi', 'berkas'],
    steps: [
      'Buka daftar pendaftar masuk dan periksa kelengkapan biodata serta lampiran berkas.',
      'Ubah status pendaftar (Terverifikasi / Diterima / Perlu Perbaikan) agar orang tua mendapat kabar terbaru.',
      'Ekspor rekap data pendaftar bila diperlukan untuk laporan panitia.',
    ],
  },
  {
    id: 'parent-guide',
    role: 'parent',
    tabId: 'overview',
    tabLabel: 'Portal Orang Tua',
    title: 'Memantau Kehadiran, Nilai, & Tagihan Putra/Putri',
    summary: 'Lihat perkembangan belajar harian, absensi, dan status pembayaran sekolah anak Anda secara langsung.',
    category: 'utama',
    keywords: ['orang tua', 'wali', 'absensi', 'nilai', 'rapor', 'spp', 'anak'],
    steps: [
      'Periksa ringkasan kehadiran harian anak di halaman utama Portal Orang Tua.',
      'Pantau pengumuman sekolah, jadwal, serta status tagihan pembayaran.',
    ],
  },
];
