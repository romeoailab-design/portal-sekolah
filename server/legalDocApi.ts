import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { RowDataPacket } from 'mysql2/promise';
import { getDbPool } from './db';

function buildCanonicalPayload(docData: any): string {
  return [
    String(docData.tenantId || 'default').trim(),
    String(docData.id || '').trim(),
    String(docData.docNumber || '').trim(),
    String(docData.kind || '').trim(),
    String(docData.title || '').trim(),
    String(docData.issuedDate || '').trim(),
    String(docData.recipientUid || '').trim(),
    String(docData.recipientName || '').trim(),
    String(docData.signerUid || '').trim(),
    String(docData.signerName || '').trim(),
    String(docData.totalJp ?? ''),
    String(docData.homeroomClass || '').trim(),
    String(docData.contentText || '').trim().slice(0, 500),
  ].join('|');
}

export function createLegalDocPublicRouter(): Router {
  const router = Router();

  /**
   * GET /api/public/verify-legal-doc/:docId?hash=...
   * Public read-only verification endpoint for QR Codes printed on official SK / Surat Tugas.
   * Never exposes private emails, NIPs, or internal file paths.
   */
  router.get('/verify-legal-doc/:docId', async (req: Request, res: Response) => {
    try {
      const docId = String(req.params.docId || '').trim();
      const queryHash = String(req.query.hash || '').trim().toLowerCase();
      if (!docId || docId.length > 120) {
        return res.status(400).json({ success: false, error: 'ID dokumen tidak valid.' });
      }

      const pool = getDbPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT doc_id, tenant_id, data FROM app_documents WHERE collection_path = 'teacher_legal_docs' AND doc_id = ? LIMIT 1`,
        [docId]
      );

      if (rows.length === 0) {
        return res.status(404).json({
          success: false,
          valid: false,
          code: 'NOT_FOUND',
          error: 'Dokumen legal dengan nomor/ID tersebut tidak terdaftar di sistem sekolah.',
        });
      }

      const docData = JSON.parse(rows[0].data);
      const tenantId = String(docData.tenantId || rows[0].tenant_id || 'default');

      // Lookup school name for official verification certificate
      let schoolName = 'Portal Sekolah';
      try {
        const [spRows] = await pool.query<RowDataPacket[]>(
          `SELECT data FROM app_documents WHERE collection_path IN ('school_profiles', 'tenants') AND doc_id = ? LIMIT 1`,
          [tenantId]
        );
        if (spRows.length > 0) {
          const sp = JSON.parse(spRows[0].data);
          schoolName = sp.schoolName || sp.name || schoolName;
        }
      } catch {
        // ignore
      }

      const storedHash = String(docData.signatureHash || '').trim().toLowerCase();
      let computedHash = '';
      const isAppGenerated = docData.origin === 'APP_GENERATED' && Boolean(docData.signerUid);
      if (isAppGenerated) {
        computedHash = crypto
          .createHash('sha256')
          .update(buildCanonicalPayload({ ...docData, id: docId, tenantId }))
          .digest('hex')
          .toLowerCase();
      }

      const safeEqualHex = (a: string, b: string): boolean => {
        if (!a || !b || a.length !== b.length) return false;
        return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
      };

      // Require >= 24 hex chars when ?hash= is provided (matches printed 24-char QR codes while blocking short prefix brute-force)
      let queryMatchesStored = false;
      if (!queryHash) {
        queryMatchesStored = storedHash.length >= 24;
      } else if (/^[a-f0-9]{24,64}$/.test(queryHash) && storedHash.length >= queryHash.length) {
        queryMatchesStored = safeEqualHex(storedHash.slice(0, queryHash.length), queryHash);
      }

      const integrityMatches = isAppGenerated
        ? safeEqualHex(computedHash, storedHash)
        : storedHash.length >= 32;
      const hashMatched = Boolean(storedHash && queryMatchesStored && integrityMatches);

      const isActiveStatus = docData.status === 'SIGNED' || docData.status === 'VERIFIED';
      const valid = isActiveStatus && hashMatched;

      return res.json({
        success: true,
        valid,
        hashMatched,
        document: {
          id: docId,
          schoolName,
          docNumber: docData.docNumber || '-',
          title: docData.title || '-',
          kind: docData.kind || 'LAINNYA',
          status: docData.status || 'DRAFT',
          issuedDate: docData.issuedDate || '',
          academicYear: docData.academicYear || '',
          semester: docData.semester || '',
          recipientName: docData.recipientName || '-',
          issuerLabel: docData.issuerLabel || 'Kepala Sekolah',
          signerName: docData.signerName || '',
          signerTitle: docData.signerTitle || 'Kepala Sekolah',
          signedAt: docData.signedAt || null,
          signatureHashPrefix: storedHash ? storedHash.slice(0, 24) : '',
          revokedAt: docData.revokedAt || null,
          revokeReason: docData.revokeReason || '',
          totalJp: docData.totalJp ?? null,
          homeroomClass: docData.homeroomClass || '',
        },
      });
    } catch (err) {
      console.error('[GET /api/public/verify-legal-doc] Error:', err);
      return res.status(500).json({ success: false, error: 'Gagal memverifikasi dokumen legal.' });
    }
  });

  return router;
}
