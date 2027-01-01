/**
 * Client-Side Disk-Saving Image Compressor & File Reader for Incoming Mail Scans.
 *
 * Shrinks 4-6 MB smartphone photos down to ~150-250 KB crisp A4-readable JPEGs
 * BEFORE uploading to cPanel disk, and enforces a 3 MB cap on PDF uploads
 * (guiding TU to External Google Drive link mode for thick 50-page attachments).
 */

export const MAX_INCOMING_PDF_BYTES = 3 * 1024 * 1024; // 3 MB

export interface PreparedIncomingFile {
  uploadFile: File;
  base64ForAi: string;
  mimeType: string;
  originalSizeKb: number;
  preparedSizeKb: number;
  wasCompressed: boolean;
}

function readBlobAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const commaIdx = dataUrl.indexOf(',');
      resolve(commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl);
    };
    reader.onerror = () => reject(new Error('Gagal membaca berkas.'));
    reader.readAsDataURL(blob);
  });
}

function compressImageInBrowser(file: File, maxWidth = 1400, quality = 0.78): Promise<File> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      try {
        URL.revokeObjectURL(objectUrl);
        const scale = img.width > maxWidth ? maxWidth / img.width : 1;
        const targetW = Math.max(1, Math.round(img.width * scale));
        const targetH = Math.max(1, Math.round(img.height * scale));

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(file);
          return;
        }
        // White background so transparent PNGs convert cleanly to JPEG
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);

        canvas.toBlob(
          (blob) => {
            if (!blob) {
              resolve(file);
              return;
            }
            // Only keep compressed blob if it is actually smaller than original
            if (blob.size >= file.size && file.type === 'image/jpeg') {
              resolve(file);
              return;
            }
            const baseName = file.name.replace(/\.[^.]+$/, '') || 'surat_masuk';
            const compressedFile = new File([blob], `${baseName}.jpg`, {
              type: 'image/jpeg',
              lastModified: Date.now(),
            });
            resolve(compressedFile);
          },
          'image/jpeg',
          quality
        );
      } catch (err) {
        reject(err);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Gagal memproses gambar surat masuk.'));
    };

    img.src = objectUrl;
  });
}

export async function prepareIncomingLetterFile(
  rawFile: File,
  options?: { allowOversizedPdfForAiOnly?: boolean }
): Promise<PreparedIncomingFile> {
  const originalSizeKb = Math.max(1, Math.round(rawFile.size / 1024));
  const isImage = rawFile.type.startsWith('image/');
  const isPdf =
    rawFile.type === 'application/pdf' || rawFile.name.toLowerCase().endsWith('.pdf');

  if (!isImage && !isPdf) {
    throw new Error('Format berkas tidak didukung. Gunakan foto/gambar (JPG, PNG, WebP) atau PDF.');
  }

  if (isPdf) {
    if (!options?.allowOversizedPdfForAiOnly && rawFile.size > MAX_INCOMING_PDF_BYTES) {
      throw new Error(
        `Ukuran PDF terlalu besar (${(rawFile.size / (1024 * 1024)).toFixed(1)} MB, maks 3 MB). Untuk lampiran tebal, gunakan mode "Tautan Google Drive (0 KB)" agar disk server tetap hemat.`
      );
    }
    const base64ForAi = await readBlobAsBase64(rawFile);
    return {
      uploadFile: rawFile,
      base64ForAi,
      mimeType: 'application/pdf',
      originalSizeKb,
      preparedSizeKb: originalSizeKb,
      wasCompressed: false,
    };
  }

  // Image -> client-side resize + JPEG compression
  const compressed = await compressImageInBrowser(rawFile, 1400, 0.78);
  const preparedSizeKb = Math.max(1, Math.round(compressed.size / 1024));
  const base64ForAi = await readBlobAsBase64(compressed);

  return {
    uploadFile: compressed,
    base64ForAi,
    mimeType: compressed.type || 'image/jpeg',
    originalSizeKb,
    preparedSizeKb,
    wasCompressed: compressed.size < rawFile.size,
  };
}
