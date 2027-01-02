import 'dotenv/config';
import express from 'express';
import cookieParser from 'cookie-parser';
import fs from 'fs';
import path from 'path';
import { initDatabase, getDbPool } from './server/db';
import type { RowDataPacket } from 'mysql2';
import { createAuthRouter, getSessionUser } from './server/auth';
import { createFirestoreRouter } from './server/firestoreApi';
import { createStorageRouter, getUploadsRootDir } from './server/storageApi';
import { createPpdbRouter } from './server/ppdbApi';
import { createBackupRouter } from './server/backupApi';
import { createTenantIntegrationsRouter } from './server/tenantIntegrationsApi';
import { createTeacherAiRouter } from './server/teacherAiApi';
import { createCurriculumKbRouter } from './server/curriculumKbApi';
import { createLmsRouter } from './server/lmsApi';
import { createDisciplinePointsRouter } from './server/disciplinePointsApi';
import { createParentLinkRouter } from './server/parentLinkApi';
import { createLmsBookRouter } from './server/lmsBookApi';
import { createLegalDocPublicRouter } from './server/legalDocApi';
import { createSchoolLegalVaultRouter } from './server/schoolLegalVaultApi';
import { createPrincipalAnalyticsRouter } from './server/principalAnalyticsApi';
import { createNotificationsRouter } from './server/notificationsApi';
import { createCbtRouter } from './server/cbtApi';
import { callTenantAI, sendTenantWhatsApp } from './server/aiGateway';
import { startMonthlyParentWaScheduler } from './server/parentMonthlyWaJob';
import {
  DOC_TYPE_INFIX_OPTIONS,
  getPermendagri83Catalog,
} from './src/domains/legal/permendagri83Numbering';
import { buildPublicStaffDirectory } from './src/domains/website/publicStaffDirectoryUtils';
import {
  TUTOR_AI_DAILY_LIMIT,
  buildCompactRoleKnowledgeForAi,
  checkTutorDailyQuota,
  recordTutorDailyQuotaUse,
  type TutorQuotaBucket,
} from './src/domains/help/tutorAiUtils';

async function startServer() {
  const app = express();
  const PORT = process.env.PORT || 3000;

  // Trust proxy for cPanel / Passenger / Nginx reverse proxy
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Global HTTP Security Headers (preserves SAMEORIGIN iframe PDF printing for RPP/LKPD)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    }
    next();
  });

  app.use(express.json({ limit: '10mb', inflate: false }));
  app.use(cookieParser());

  // Initialize MySQL tables on startup
  try {
    await initDatabase();
    console.log(`[db] Connected to MySQL database "${process.env.DB_NAME || 'portal_sekolah'}"`);
    startMonthlyParentWaScheduler();
  } catch (err) {
    console.error('[db] Failed to connect/initialize MySQL:', err);
  }

  // Health check endpoint
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', database: 'mysql', timestamp: Date.now() });
  });

  // Public Zero-PII School Staff Directory (double-consent: teacher permission + school CMS curation)
  app.get('/api/public/school-staff-directory', async (req, res) => {
    try {
      const tenantId = String(req.query.tenantId || '').trim();
      if (!tenantId) {
        return res.status(400).json({ success: false, error: 'tenantId wajib disertakan.' });
      }
      const pool = getDbPool();
      const [[profileRows], [userRows]] = await Promise.all([
        pool.query<RowDataPacket[]>(
          `SELECT data FROM app_documents WHERE collection_path = 'tenant_public_profiles' AND doc_id = ? LIMIT 1`,
          [tenantId]
        ),
        pool.query<RowDataPacket[]>(
          `SELECT doc_id, data FROM app_documents WHERE collection_path = 'users'`
        ),
      ]);

      let sectionEnabled = true;
      let hiddenStaffUids: string[] = [];
      let title = 'Pendidik & Tenaga Kependidikan';
      let subtitle = 'Mengenal jajaran pimpinan, dewan guru, dan staf yang berdedikasi mendampingi peserta didik.';

      if (profileRows.length > 0) {
        try {
          const tp = JSON.parse(profileRows[0].data);
          if (tp?.sectionConfig?.showTeachers === false) {
            sectionEnabled = false;
          }
          if (Array.isArray(tp?.hiddenStaffUids)) {
            hiddenStaffUids = tp.hiddenStaffUids.map((id: any) => String(id));
          }
          if (tp?.staffDirectoryTitle) title = String(tp.staffDirectoryTitle);
          if (tp?.staffDirectorySubtitle) subtitle = String(tp.staffDirectorySubtitle);
        } catch {
          // ignore malformed json
        }
      }

      const rawUsers: Array<Record<string, any>> = [];
      for (const row of userRows) {
        try {
          const parsed = JSON.parse(row.data);
          rawUsers.push({ ...parsed, uid: parsed?.uid || row.doc_id, id: row.doc_id });
        } catch {
          // ignore malformed row
        }
      }

      const staff = buildPublicStaffDirectory({
        rawUsers,
        tenantId,
        hiddenStaffUids,
        sectionEnabled,
      });

      res.setHeader('Cache-Control', 'public, max-age=60');
      res.json({
        success: true,
        enabled: sectionEnabled,
        title,
        subtitle,
        staff,
      });
    } catch (error) {
      console.error('[public/school-staff-directory] Error:', error);
      res.status(500).json({ success: false, error: 'Gagal memuat direktori pendidik.' });
    }
  });

  // Serve locally uploaded files (persisted in uploads/ on local disk or cPanel)
  // Strictly disables JavaScript execution on uploaded HTML/XHTML/SVG/XML (via resolved disk path, immune to %6c or index.html bypass)
  // while keeping RPP/LKPD CSS, KaTeX fonts, and inline SVG intact.
  app.use(
    '/uploads',
    (_req, res, next) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      next();
    },
    express.static(getUploadsRootDir(), {
      index: false,
      dotfiles: 'deny',
      setHeaders: (res, filePath) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (/\.(x?html?|svg|xml)$/i.test(filePath)) {
          res.setHeader(
            'Content-Security-Policy',
            "default-src 'self'; style-src 'self' 'unsafe-inline' https:; font-src 'self' data: https:; img-src 'self' data: blob: https:; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self';"
          );
        }
      },
    })
  );

  // Core Local/cPanel APIs (replacing Firebase Auth, Firestore, and Storage)
  app.use('/api/auth', createAuthRouter());
  app.use('/api/db', createFirestoreRouter());
  app.use('/api/storage', createStorageRouter());
  app.use('/api/ppdb', createPpdbRouter());
  app.use('/api/backup', createBackupRouter());
  app.use('/api/tenant-integrations', createTenantIntegrationsRouter());
  app.use('/api/curriculum-kb', createCurriculumKbRouter());
  app.use('/api/ai/teacher', createTeacherAiRouter());
  app.use('/api/lms/books', createLmsBookRouter());
  app.use('/api/lms', createLmsRouter());
  app.use('/api/discipline-points', createDisciplinePointsRouter());
  app.use('/api/parent-link', createParentLinkRouter());
  app.use('/api/principal/analytics', createPrincipalAnalyticsRouter());
  app.use('/api/notifications', createNotificationsRouter());
  app.use('/api/public', createLegalDocPublicRouter());
  app.use('/api/legal-vault', createSchoolLegalVaultRouter());
  app.use('/api/cbt', createCbtRouter());

  app.post('/api/analyze-calendar', async (req, res) => {
    try {
      const { imageBase64, mimeType, tenantId } = req.body || {};
      if (!imageBase64) {
        return res.status(400).json({ success: false, error: 'Gambar kalender wajib diunggah.' });
      }

      const prompt = `Anda adalah asisten admin sekolah ahli. 
Analisis gambar kalender akademik ini. Ekstrak daftar agenda/kegiatan penting seperti: hari libur, ujian, rapat, awal masuk, pembagian rapor, dll.
Format output HARUS berupa JSON array of objects. Setiap object memiliki 3 field: 
1. "date" (format YYYY-MM-DD atau range "YYYY-MM-DD to YYYY-MM-DD")
2. "description" (nama kegiatan)
3. "isHoliday" (boolean: true jika hari libur / libur KBM / cuti bersama / tanggal merah, false jika bukan libur)

PENTING: Hanya kembalikan array JSON murni, jangan ada teks pembuka/penutup, jangan gunakan block markdown \`\`\`json.`;

      const aiRes = await callTenantAI(req, {
        tenantId,
        feature: 'analyze_calendar',
        contents: [
          {
            role: 'user',
            parts: [
              { text: prompt },
              {
                inlineData: {
                  data: imageBase64,
                  mimeType: mimeType || 'image/jpeg',
                },
              },
            ],
          },
        ],
        config: {
          responseMimeType: 'application/json',
          temperature: 0.1,
        },
        fallbackErrorMessage: 'Terjadi kesalahan sistem saat menganalisis kalender.',
      });

      if (!aiRes.ok) {
        return res.status(aiRes.status || 500).json({
          success: false,
          code: aiRes.code,
          error: aiRes.error,
        });
      }

      let textResult = aiRes.response?.text || '[]';
      textResult = textResult.replace(/```json/gi, '').replace(/```/g, '').trim();
      let parsed: any = [];
      try {
        parsed = JSON.parse(textResult);
      } catch {
        console.error('Failed to parse Gemini output:', textResult);
        return res.status(500).json({ success: false, error: 'Gagal memproses hasil JSON dari AI kalender.' });
      }

      const rawEvents = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.events)
          ? parsed.events
          : [];

      const events = rawEvents
        .filter((item: any) => item && (item.date || item.description))
        .map((item: any) => ({
          date: String(item.date || '').trim(),
          description: String(item.description || '').trim(),
          isHoliday: Boolean(item.isHoliday),
        }));

      res.json({ success: true, events, model: aiRes.model });
    } catch (error) {
      console.error('Error analyzing calendar:', error);
      res.status(500).json({
        success: false,
        error: 'Terjadi kesalahan sistem saat menganalisis kalender.',
      });
    }
  });

  app.post('/api/generate-template', async (req, res) => {
    try {
      const { imageBase64, mimeType, textContent, tenantId, jenjang, schoolName } = req.body || {};

      const catalog = getPermendagri83Catalog(jenjang, schoolName);
      const catalogText = catalog
        .map((c) => `- ${c.code} (${c.title}): ${c.example}`)
        .join('\n');
      const infixText = DOC_TYPE_INFIX_OPTIONS.map((o) => `${o.code} (${o.label})`).join(', ');

      const prompt = `Anda adalah asisten Tata Usaha (TU) dan kearsipan sekolah Indonesia yang ahli Tata Naskah Dinas (Permendagri No. 83 Tahun 2022).
Analisis contoh surat berikut (bisa berupa tangkapan layar, foto surat, PDF, atau teks Word) dan ubah menjadi template surat siap pakai (reusable) untuk EduOS.

ATURAN WAJIB (PENTING AGAR HASIL CETAK PDF TIDAK DOBEL):
1. EKSTRAK HANYA ISI BADAN SURAT:
   - Mulai dari salam pembuka / "Dengan hormat," / "Yang bertanda tangan di bawah ini," hingga kalimat penutup dan salam penutup ("Wassalamu'alaikum..." / "Atas perhatiannya kami ucapkan terima kasih.").
   - DILARANG menyertakan Kop Surat sekolah, baris Nomor/Lampiran/Perihal di bagian atas, baris Tanggal di pojok kanan atas, blok "Kepada Yth. ... Di Tempat", maupun blok tanda tangan "Kepala Sekolah / NIP" di bagian bawah — karena semuanya sudah dicetak OTOMATIS oleh sistem EduOS!
2. Ganti semua data spesifik (nama siswa/guru, NISN/NIP, kelas, alamat, hari/tanggal kegiatan, pukul, tempat, nama lomba/acara, jumlah dana, alasan, dll.) dengan placeholder berformat {{nama_variabel}} (huruf kecil + underscore, mis. {{nama_siswa}}, {{kelas}}, {{hari_tanggal_kegiatan}}, {{waktu_kegiatan}}, {{tempat_kegiatan}}).
   - JANGAN membuat placeholder {{nomor_surat}}, {{tanggal_surat}}, {{tujuan}}, atau {{kepala_sekolah}} karena sudah otomatis dari form Surat Keluar.
3. Pertahankan bahasa formal baku bahasa Indonesia (EYD V) dan WAJIB normalkan setiap blok rincian kegiatan/jadwal/biodata (seperti Hari, tanggal / Pukul / Tempat / Acara / Nama / Kelas / NISN / NIP / Jabatan / Alamat) menjadi baris berurutan yang bersih dengan format:
   Label : {{nama_variabel}}
   - Tulis 1 rincian per baris, TANPA spasi tambahan/tab manual sebelum tanda titik dua (sistem cetak PDF EduOS otomatis meratakan seluruh tanda ":" secara vertikal rata dari atas ke bawah seperti Tata Naskah Dinas).
   - Jika pada surat contoh terdapat nilai yang dicetak tebal (misal nama Acara / inti kegiatan seperti "Bertemu dengan Wali Kelas dan Kepala Sekolah"), bungkus nilai/variabel tersebut dengan tanda **...** (contoh: Acara : **{{acara}}**).
4. Pilih 1 kode klasifikasi arsip Permendagri No. 83 Tahun 2022 yang PALING SESUAI dari daftar berikut:
${catalogText}
5. Pilih 1 sisipan jenis surat yang paling sesuai dari: ${infixText}.

Format output HARUS berupa JSON object murni (tanpa markdown codefence) dengan 5 field:
{
  "name": "Judul singkat template (misal: Surat Panggilan Orang Tua / Surat Keterangan PIP)",
  "description": "Deskripsi singkat kegunaan template",
  "classificationCode": "Kode Permendagri 83 yang paling tepat dari daftar di atas (misal: 400.3.8.8)",
  "docTypeInfix": "Salah satu kode sisipan: SK | SK-KBM | ST | SU | SKET | UND | SE | SP | MOU",
  "content": "Isi badan surat bersih dengan placeholder {{...}} (tanpa kop surat, tanpa nomor surat, tanpa tanda tangan KS)"
}`;

      const parts: any[] = [{ text: prompt }];

      if (imageBase64) {
        const cleanMime = String(mimeType || 'image/jpeg').trim();
        const allowedMimes = new Set([
          'image/jpeg',
          'image/jpg',
          'image/png',
          'image/webp',
          'application/pdf',
        ]);
        const safeMime = allowedMimes.has(cleanMime) ? cleanMime : 'image/jpeg';
        parts.push({
          inlineData: {
            data: imageBase64,
            mimeType: safeMime,
          },
        });
      } else if (textContent) {
        parts.push({ text: `\n\nIsi Dokumen Contoh:\n${String(textContent).slice(0, 15000)}` });
      } else {
        return res.status(400).json({ success: false, error: 'Tangkapan layar, foto, PDF, Word, atau teks surat wajib disertakan.' });
      }

      const aiRes = await callTenantAI(req, {
        tenantId,
        feature: 'generate_template',
        contents: [{ role: 'user', parts }],
        config: {
          responseMimeType: 'application/json',
          temperature: 0.1,
        },
        fallbackErrorMessage: 'Terjadi kesalahan sistem saat menganalisis dokumen.',
      });

      if (!aiRes.ok) {
        return res.status(aiRes.status || 500).json({
          success: false,
          code: aiRes.code,
          error: aiRes.error,
        });
      }

      let textResult = aiRes.response?.text || '{}';
      textResult = textResult.replace(/```json/gi, '').replace(/```/g, '').trim();

      try {
        const raw = JSON.parse(textResult);
        const validCodes = new Set(catalog.map((c) => c.code));
        const validInfixes = new Set(DOC_TYPE_INFIX_OPTIONS.map((o) => o.code));
        const rawCode = String(raw?.classificationCode || '').trim();
        const rawInfix = String(raw?.docTypeInfix || '').trim().toUpperCase();
        const templateData = {
          name: String(raw?.name || '').trim(),
          description: String(raw?.description || '').trim(),
          classificationCode: validCodes.has(rawCode) ? rawCode : catalog[0]?.code || '400.3.8',
          docTypeInfix: validInfixes.has(rawInfix) ? rawInfix : 'SU',
          content: String(raw?.content || '').trim(),
        };
        res.json({ success: true, data: templateData, model: aiRes.model });
      } catch {
        console.error('Failed to parse Gemini template output:', textResult);
        return res.status(500).json({ success: false, error: 'Gagal memproses hasil AI menjadi template surat.' });
      }
    } catch (error) {
      console.error('Error generating template:', error);
      res.status(500).json({
        success: false,
        error: 'Terjadi kesalahan sistem saat menganalisis dokumen.',
      });
    }
  });

  // AI Vision Extractor for Incoming Mail (Surat Masuk) + Smart Disposition Suggestion (BYOK)
  app.post('/api/ai/tu/extract-incoming-letter', async (req, res) => {
    try {
      const { imageBase64, mimeType, tenantId, jenjang, schoolName, staffRoster } = req.body || {};
      if (!imageBase64) {
        return res.status(400).json({
          success: false,
          error: 'Foto / scan / PDF surat masuk wajib disertakan.',
        });
      }

      const catalog = getPermendagri83Catalog(jenjang, schoolName);
      const catalogText = catalog.map((c) => `- ${c.code}: ${c.title} (${c.example})`).join('\n');

      const rosterList: Array<{ uid: string; name: string; roleLabel: string }> = Array.isArray(staffRoster)
        ? staffRoster
            .filter((s: any) => s && s.uid && s.name)
            .slice(0, 60)
            .map((s: any) => ({
              uid: String(s.uid),
              name: String(s.name),
              roleLabel: String(s.roleLabel || 'PTK'),
            }))
        : [];
      const rosterText =
        rosterList.length > 0
          ? rosterList.map((s) => `- uid="${s.uid}" | ${s.name} (${s.roleLabel})`).join('\n')
          : '(Daftar PTK belum tersedia — kosongkan recommendedUids)';

      const prompt = `Anda adalah asisten Tata Usaha & Sekretaris Kepala Sekolah di Indonesia yang ahli membaca surat dinas masuk (Permendagri No. 83 Tahun 2022).
Bacalah dokumen/foto surat masuk yang dilampirkan dengan sangat teliti lalu ekstrak seluruh informasinya dan buat rekomendasi disposisi untuk Kepala Sekolah.

Daftar Kode Klasifikasi Arsip Permendagri 83/2022 yang tersedia:
${catalogText}

Daftar PTK / Pejabat Sekolah yang bisa menerima disposisi:
${rosterText}

ATURAN KETAT:
1. Jangan mengarang nomor surat atau tanggal jika tidak terbaca jelas — kosongkan string ("") bila tidak terlihat.
2. Tanggal HARUS format ISO "YYYY-MM-DD" (atau "" jika tidak tercantum).
3. "summary" wajib ringkas maksimal 2 kalimat padat dalam Bahasa Indonesia agar Kepala Sekolah langsung memahami inti surat dalam 3 detik.
4. "urgency" pilih salah satu: "BIASA" | "PENTING" | "SEGERA" | "RAHASIA".
5. "recommendedUids" HANYA boleh berisi uid yang benar-benar ada di daftar PTK di atas (pilih 1-3 orang paling relevan dengan isi surat, misal surat kurikulum/ujian ke Waka Kurikulum, surat keuangan/BOS ke Bendahara, surat lomba mapel ke guru terkait / Waka, surat umum ke TU).
6. "recommendedActions" pilih 1-2 kode paling relevan dari: "TINDAK_LANJUTI" | "WAKILI_HADIRI" | "KOORDINASIKAN" | "BUAT_SURAT_TUGAS" | "BUAT_SURAT_BALASAN" | "ARSIPKAN".
7. "rationale" jelaskan dalam 1 kalimat singkat kenapa penerima & tindakan tersebut disarankan untuk Kepala Sekolah.

Format output HARUS JSON murni (tanpa markdown codefence):
{
  "sender": "Nama instansi/pengirim surat",
  "originalNumber": "Nomor surat asli dari pengirim",
  "letterDate": "YYYY-MM-DD atau kosong",
  "subject": "Perihal singkat dan jelas",
  "summary": "Ringkasan maksimal 2 kalimat inti surat untuk Kepala Sekolah",
  "urgency": "BIASA",
  "classificationCode": "Kode Permendagri 83 dari daftar",
  "deadlineDate": "YYYY-MM-DD tanggal kegiatan/batas waktu atau kosong",
  "eventLocation": "Lokasi kegiatan jika undangan/rapat atau kosong",
  "recommendedUids": ["uid_dari_daftar"],
  "recommendedActions": ["TINDAK_LANJUTI"],
  "rationale": "Alasan singkat rekomendasi disposisi untuk Kepala Sekolah"
}`;

      const cleanMime = String(mimeType || 'image/jpeg').trim();
      const allowedMimes = new Set([
        'image/jpeg',
        'image/jpg',
        'image/png',
        'image/webp',
        'application/pdf',
      ]);
      const safeMime = allowedMimes.has(cleanMime) ? cleanMime : 'image/jpeg';

      const aiRes = await callTenantAI(req, {
        tenantId,
        feature: 'extract_incoming_letter',
        contents: [
          {
            role: 'user',
            parts: [
              { text: prompt },
              {
                inlineData: {
                  data: String(imageBase64),
                  mimeType: safeMime,
                },
              },
            ],
          },
        ],
        config: {
          responseMimeType: 'application/json',
          temperature: 0.1,
        },
        fallbackErrorMessage: 'Gagal menganalisis surat masuk dengan AI.',
      });

      if (!aiRes.ok) {
        return res.status(aiRes.status || 500).json({
          success: false,
          code: aiRes.code,
          error: aiRes.error,
        });
      }

      let rawText = aiRes.response?.text || '{}';
      rawText = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();

      try {
        const parsed = JSON.parse(rawText);
        const validCodes = new Set(catalog.map((c) => c.code));
        const validUrgencies = new Set(['BIASA', 'PENTING', 'SEGERA', 'RAHASIA']);
        const validActions = new Set([
          'TINDAK_LANJUTI',
          'WAKILI_HADIRI',
          'KOORDINASIKAN',
          'BUAT_SURAT_TUGAS',
          'BUAT_SURAT_BALASAN',
          'ARSIPKAN',
        ]);
        const rosterMap = new Map(rosterList.map((r) => [r.uid, r]));

        const cleanIsoDate = (v: unknown) => {
          const s = String(v || '').trim();
          return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
        };

        const rawCode = String(parsed?.classificationCode || '').trim();
        const rawUrg = String(parsed?.urgency || 'BIASA').trim().toUpperCase();
        const recUids: string[] = Array.isArray(parsed?.recommendedUids)
          ? Array.from(
              new Set<string>(
                parsed.recommendedUids
                  .map((u: any) => String(u || '').trim())
                  .filter((u: string) => rosterMap.has(u))
              )
            ).slice(0, 4)
          : [];
        const recNames = recUids.map((uid) => rosterMap.get(uid)?.name || 'PTK');
        const recActions: string[] = Array.isArray(parsed?.recommendedActions)
          ? Array.from(
              new Set<string>(
                parsed.recommendedActions
                  .map((a: any) => String(a || '').trim().toUpperCase())
                  .filter((a: string) => validActions.has(a))
              )
            ).slice(0, 3)
          : ['TINDAK_LANJUTI'];

        return res.json({
          success: true,
          model: aiRes.model,
          data: {
            sender: String(parsed?.sender || '').trim(),
            originalNumber: String(parsed?.originalNumber || '').trim(),
            letterDate: cleanIsoDate(parsed?.letterDate),
            subject: String(parsed?.subject || '').trim(),
            summary: String(parsed?.summary || '').trim(),
            urgency: validUrgencies.has(rawUrg) ? rawUrg : 'BIASA',
            classificationCode: validCodes.has(rawCode) ? rawCode : catalog[0]?.code || '400.3.8',
            deadlineDate: cleanIsoDate(parsed?.deadlineDate),
            eventLocation: String(parsed?.eventLocation || '').trim(),
            aiSuggestion: {
              recommendedUids: recUids,
              recommendedNames: recNames,
              recommendedActions: recActions.length > 0 ? recActions : ['TINDAK_LANJUTI'],
              rationale: String(parsed?.rationale || '').trim(),
            },
          },
        });
      } catch {
        console.error('[extract-incoming-letter] Failed to parse Gemini output:', rawText);
        return res.status(500).json({
          success: false,
          error: 'Gagal memproses hasil AI untuk surat masuk.',
        });
      }
    } catch (error) {
      console.error('[extract-incoming-letter] Error:', error);
      return res.status(500).json({
        success: false,
        error: 'Terjadi kesalahan sistem saat membaca surat masuk.',
      });
    }
  });

  // In-memory daily quota map for Lapis-3 AI Tutor (0 MySQL writes, protects school BYOK quota)
  const tutorAiQuotaBuckets = new Map<string, TutorQuotaBucket>();

  // Lapis-3 Contextual App Tutor (BYOK, role-scoped compact prompt, daily per-user quota)
  app.post('/api/ai/tutor/ask', async (req, res) => {
    try {
      const session = getSessionUser(req);
      if (!session?.uid) {
        return res.status(401).json({
          success: false,
          error: 'Silakan login terlebih dahulu untuk menggunakan Asisten AI Panduan.',
        });
      }

      const { tenantId, activeRole, activeTab, question, history } = req.body || {};
      const cleanQuestion = String(question || '').trim().slice(0, 400);
      if (!cleanQuestion) {
        return res.status(400).json({
          success: false,
          error: 'Tuliskan pertanyaan Anda tentang cara penggunaan aplikasi EduOS.',
        });
      }

      const validTutorRoles = new Set([
        'admin',
        'tu',
        'curriculum',
        'teacher',
        'bendahara',
        'student',
        'super_admin',
        'exam_committee',
        'admission_staff',
        'parent',
      ]);
      const rawRole = String(activeRole || 'teacher').trim();
      const safeRole = validTutorRoles.has(rawRole) ? rawRole : 'teacher';
      const safeTab = String(activeTab || '').trim().slice(0, 60);
      const safeTenantId = String(tenantId || 'default').trim();
      const quotaKey = `${session.uid}:${safeTenantId}`;
      const quotaCheck = checkTutorDailyQuota(tutorAiQuotaBuckets, quotaKey, TUTOR_AI_DAILY_LIMIT);

      if (!quotaCheck.allowed) {
        return res.status(429).json({
          success: false,
          code: 'TUTOR_DAILY_LIMIT_REACHED',
          remainingToday: 0,
          dailyLimit: quotaCheck.dailyLimit,
          error: `Kuota hemat Tanya AI Anda (${quotaCheck.dailyLimit} pertanyaan/hari) sudah habis agar kuota AI sekolah tetap aman untuk RPP, CBT, dan Surat Masuk. Silakan gunakan tab "Panduan & Tur" (tanpa batas & 0 kuota) atau coba lagi besok pukul 00.00 WIB.`,
        });
      }

      const roleKnowledge = buildCompactRoleKnowledgeForAi(safeRole, safeTab);
      const recentTurns: string[] = Array.isArray(history)
        ? history
            .slice(-3)
            .map((h: any) => {
              const who = h?.sender === 'assistant' ? 'Asisten' : 'Pengguna';
              const txt = String(h?.text || '').trim().slice(0, 260);
              return txt ? `${who}: ${txt}` : '';
            })
            .filter(Boolean)
        : [];

      const historyBlock =
        recentTurns.length > 0
          ? `\nRiwayat singkat terakhir:\n${recentTurns.join('\n')}\n`
          : '';

      const prompt = `Kamu adalah Asisten Panduan Resmi EduOS (Portal Sekolah Digital) untuk pengguna berperan "${roleKnowledge.roleLabel}".
Halaman/tab yang sedang dibuka pengguna: "${safeTab || 'beranda'}".

ATURAN KETAT:
1. Jawab HANYA berdasarkan PETA MENU PERAN di bawah ini. JANGAN mengarang menu, tombol, atau fitur yang tidak tertulis.
2. Jawab dalam bahasa Indonesia yang ramah, ringkas, praktis (maksimal 5–6 kalimat atau poin langkah bernomor).
3. JANGAN menyebut menu milik peran lain yang tidak ada di daftar. Jika pengguna menanyakan fitur di luar perannya, jelaskan dengan sopan bahwa fitur tersebut berada di peran terkait.
4. Pilih "suggestedTabId" (HARUS persis salah satu dari: ${JSON.stringify(roleKnowledge.allowedTabIds)} atau string kosong "") dan "suggestedGuideId" (HARUS persis salah satu dari: ${JSON.stringify(roleKnowledge.allowedGuideIds)} atau string kosong "") yang paling relevan agar pengguna bisa 1-klik langsung ke menunya.

PETA MENU PERAN (${roleKnowledge.roleLabel}):
${roleKnowledge.contextText}
${historyBlock}
Pertanyaan pengguna: "${cleanQuestion}"

Keluarkan HANYA JSON valid dengan format persis:
{
  "answer": "Jawaban singkat, jelas, dan langsung ke langkah praktis",
  "suggestedTabId": "",
  "suggestedGuideId": ""
}`;

      const aiRes = await callTenantAI(req, {
        tenantId: tenantId || undefined,
        feature: 'app_tutor_assistant',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          temperature: 0.2,
        },
        fallbackErrorMessage: 'Asisten AI belum dapat dihubungi saat ini.',
      });

      if (!aiRes.ok) {
        return res.status(aiRes.status || 500).json({
          success: false,
          code: aiRes.code,
          remainingToday: quotaCheck.remaining,
          dailyLimit: quotaCheck.dailyLimit,
          error: aiRes.error,
        });
      }

      let rawText = aiRes.response?.text || '{}';
      rawText = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();

      let answer = '';
      let suggestedTabId = '';
      let suggestedGuideId = '';

      try {
        const parsed = JSON.parse(rawText);
        answer = String(parsed?.answer || '').trim();
        const rawTab = String(parsed?.suggestedTabId || '').trim();
        const rawGuide = String(parsed?.suggestedGuideId || '').trim();
        if (roleKnowledge.allowedTabIds.includes(rawTab)) {
          suggestedTabId = rawTab;
        }
        if (roleKnowledge.allowedGuideIds.includes(rawGuide)) {
          suggestedGuideId = rawGuide;
        }
      } catch {
        answer = rawText.slice(0, 1000);
      }

      if (!answer) {
        return res.status(500).json({
          success: false,
          remainingToday: quotaCheck.remaining,
          dailyLimit: quotaCheck.dailyLimit,
          error: 'AI tidak mengembalikan jawaban. Silakan coba ulangi pertanyaan atau cek tab Panduan & Tur.',
        });
      }

      const afterQuota = recordTutorDailyQuotaUse(
        tutorAiQuotaBuckets,
        quotaKey,
        TUTOR_AI_DAILY_LIMIT
      );

      return res.json({
        success: true,
        model: aiRes.model,
        answer,
        suggestedTabId: suggestedTabId || undefined,
        suggestedGuideId: suggestedGuideId || undefined,
        remainingToday: afterQuota.remaining,
        dailyLimit: afterQuota.dailyLimit,
      });
    } catch (error) {
      console.error('[ai/tutor/ask] Error:', error);
      return res.status(500).json({
        success: false,
        error: 'Terjadi kesalahan saat memproses pertanyaan Asisten AI.',
      });
    }
  });

  app.post('/api/send-wa', async (req, res) => {
    try {
      const { target, message, tenantId } = req.body || {};
      const waRes = await sendTenantWhatsApp(req, { tenantId, target, message });
      if (!waRes.ok) {
        return res.status(waRes.status || 500).json({
          success: false,
          code: waRes.code,
          error: waRes.error,
        });
      }
      res.json({ success: true, data: waRes.data });
    } catch (error) {
      console.error('Error sending WA:', error);
      res.status(500).json({ success: false, error: 'Gagal mengirim pesan WhatsApp.' });
    }
  });

  app.post('/api/ai/ask', async (req, res) => {
    try {
      const { role, query, context, tenantId } = req.body || {};
      if (!query || !String(query).trim()) {
        return res.status(400).json({ success: false, error: 'Pertanyaan/perintah AI wajib diisi.' });
      }

      let systemInstruction = 'Anda adalah asisten AI yang membantu.';
      switch (role) {
        case 'teacher':
          systemInstruction = 'Anda adalah AI Guru (AI Teacher). Tugas Anda adalah membantu guru dalam menyusun RPP, memberikan saran metode pengajaran, membuat soal evaluasi, dan memberikan wawasan pedagogik.';
          break;
        case 'student':
          systemInstruction = 'Anda adalah AI Tutor Siswa (AI Student). Tugas Anda adalah membantu siswa memahami materi pelajaran, menjawab pertanyaan akademis, dan memberikan latihan. Jangan berikan jawaban instan, tapi bimbing mereka untuk berpikir kritis.';
          break;
        case 'administration':
          systemInstruction = 'Anda adalah AI Administrasi Sekolah (AI Administration). Tugas Anda adalah membantu staf tata usaha dalam menyusun draft surat formal, mengelola jadwal, dan menjawab prosedur operasional sekolah dengan gaya bahasa profesional dan terstruktur.';
          break;
        case 'curriculum':
          systemInstruction = 'Anda adalah AI Kurikulum (AI Curriculum). Tugas Anda adalah membantu waka kurikulum dalam analisis silabus, pemetaan kompetensi dasar, penyesuaian kurikulum nasional, dan pengembangan program sekolah.';
          break;
        case 'finance':
          systemInstruction = 'Anda adalah AI Keuangan Sekolah (AI Finance). Tugas Anda adalah membantu bendahara sekolah mengkategorikan pengeluaran, menyusun draft laporan keuangan, dan memberikan saran optimasi anggaran.';
          break;
        case 'analytics':
          systemInstruction = 'Anda adalah AI Data Analyst Sekolah (AI Analytics). Tugas Anda adalah memberikan wawasan (insights) berdasarkan data akademik, tren kehadiran, dan keuangan untuk membantu kepala sekolah dan manajemen mengambil keputusan strategis.';
          break;
      }

      let finalPrompt = String(query);
      if (context) {
        finalPrompt = `[Konteks Sistem/Data]:\n${JSON.stringify(context, null, 2)}\n\n[Pertanyaan/Perintah]:\n${finalPrompt}`;
      }

      const aiRes = await callTenantAI(req, {
        tenantId,
        feature: `ai_ask_${String(role || 'general').replace(/[^a-z0-9_]/gi, '').slice(0, 30)}`,
        contents: [{ role: 'user', parts: [{ text: finalPrompt }] }],
        config: {
          systemInstruction,
          temperature: 0.4,
        },
        fallbackErrorMessage: 'Gagal memproses permintaan AI.',
      });

      if (!aiRes.ok) {
        return res.status(aiRes.status || 500).json({
          success: false,
          code: aiRes.code,
          error: aiRes.error,
        });
      }

      res.json({ success: true, data: aiRes.response?.text, model: aiRes.model });
    } catch (error) {
      console.error('Error in AI Engine:', error);
      res.status(500).json({
        success: false,
        error: 'Gagal memproses permintaan AI.',
      });
    }
  });

  // Ensure unknown /api/* routes always return JSON 404 instead of SPA index.html
  app.use('/api', (_req, res) => {
    res.status(404).json({
      success: false,
      error: 'Endpoint API tidak ditemukan. Jika baru saja memperbarui kode, silakan restart server Node.js.',
    });
  });

  // Vite middleware ONLY for unbundled local development; bundled dist/server.cjs ALWAYS serves static dist safely
  const isBundledServer = typeof __filename === 'string' && __filename.endsWith('.cjs');
  const useViteDevMiddleware = !isBundledServer && process.env.NODE_ENV !== 'production';

  if (useViteDevMiddleware) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const cwdDist = path.join(process.cwd(), 'dist');
    const distPath = fs.existsSync(path.join(cwdDist, 'index.html')) ? cwdDist : __dirname;
    // Never expose bundled server code or source maps from dist/
    app.use((req, res, next) => {
      if (/^\/server\.(c?js|mjs)(\.map)?$/i.test(req.path)) {
        return res.status(404).end();
      }
      next();
    });
    app.use(express.static(distPath, { dotfiles: 'deny' }));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const bindHost = process.env.HOST || (useViteDevMiddleware ? '127.0.0.1' : '0.0.0.0');
  if (typeof PORT === 'string' && isNaN(Number(PORT))) {
    app.listen(PORT, () => {
      console.log(`Server running on socket ${PORT}`);
    });
  } else {
    app.listen(Number(PORT), bindHost, () => {
      console.log(`Server running on http://${bindHost === '0.0.0.0' ? 'localhost' : bindHost}:${PORT}`);
    });
  }
}

startServer();
