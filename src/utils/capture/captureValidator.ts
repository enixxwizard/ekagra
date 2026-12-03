export type PdfFileErrorKind =
  | 'invalid_extension'
  | 'invalid_signature'
  | 'empty_file'
  | 'oversized_file'
  | 'encrypted_pdf'
  | 'corrupted_pdf'
  | 'unreadable_pdf';

export interface PdfPrecheckResult {
  ok: boolean;
  warnings: string[];
  errorKind?: PdfFileErrorKind;
  errorMessage?: string;
}

export const RECOMMENDED_MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB warning threshold
export const HARD_MAX_PDF_BYTES = 100 * 1024 * 1024; // 100 MB safety ceiling

export function validatePdfHeaderBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 5) return false;
  // Allow optional UTF-8 BOM or leading whitespace before %PDF-
  const limit = Math.min(bytes.length - 5, 1024);
  for (let i = 0; i <= limit; i++) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

export async function precheckPdfFile(file: File | null | undefined): Promise<PdfPrecheckResult> {
  if (!file) {
    return {
      ok: false,
      warnings: [],
      errorKind: 'invalid_extension',
      errorMessage: 'No file was provided. Please choose, drop, or paste a .pdf document.',
    };
  }

  const lowerName = file.name.toLowerCase();
  const isPdfType = file.type === 'application/pdf' || file.type === 'application/x-pdf';
  if (!lowerName.endsWith('.pdf') && !isPdfType) {
    return {
      ok: false,
      warnings: [],
      errorKind: 'invalid_extension',
      errorMessage: `"${file.name}" is not a PDF file. Only .pdf schedule or roadmap documents are supported.`,
    };
  }

  if (file.size === 0) {
    return {
      ok: false,
      warnings: [],
      errorKind: 'empty_file',
      errorMessage: `"${file.name}" is empty (0 bytes) and cannot be read.`,
    };
  }

  if (file.size > HARD_MAX_PDF_BYTES) {
    return {
      ok: false,
      warnings: [],
      errorKind: 'oversized_file',
      errorMessage: `"${file.name}" exceeds the 100 MB browser processing limit (${(
        file.size /
        (1024 * 1024)
      ).toFixed(1)} MB). Split or compress the PDF before importing.`,
    };
  }

  const warnings: string[] = [];
  if (file.size > RECOMMENDED_MAX_PDF_BYTES) {
    warnings.push(
      `Large PDF (${(file.size / (1024 * 1024)).toFixed(
        1
      )} MB) — extraction will run in streamed page batches.`
    );
  }

  const headSlice = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
  if (!validatePdfHeaderBytes(headSlice)) {
    return {
      ok: false,
      warnings,
      errorKind: 'invalid_signature',
      errorMessage: `"${file.name}" does not have a valid %PDF- file header. It may be renamed or corrupted.`,
    };
  }

  return { ok: true, warnings };
}

export function classifyPdfLoadError(err: unknown, fileName = 'document.pdf'): {
  kind: PdfFileErrorKind;
  message: string;
} {
  const name = err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const lower = `${name} ${msg}`.toLowerCase();

  if (
    lower.includes('passwordexception') ||
    lower.includes('password') ||
    lower.includes('encrypted') ||
    lower.includes('need a password')
  ) {
    return {
      kind: 'encrypted_pdf',
      message: `"${fileName}" is password-protected or encrypted. Remove the PDF password protection and upload again.`,
    };
  }

  if (
    lower.includes('invalidpdfexception') ||
    lower.includes('invalid pdf') ||
    lower.includes('formaterror') ||
    lower.includes('xref') ||
    lower.includes('root dictionary') ||
    lower.includes('corrupt') ||
    lower.includes('stream must have data')
  ) {
    return {
      kind: 'corrupted_pdf',
      message: `"${fileName}" appears corrupted or malformed and could not be decoded safely.`,
    };
  }

  return {
    kind: 'unreadable_pdf',
    message: msg.trim() || `Unable to read "${fileName}". Verify the file is a valid, unencrypted PDF.`,
  };
}
