export const MAX_PDF_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_PDF_IMAGE_BYTES = 25 * 1024 * 1024;
export const MAX_PDF_JOB_BYTES = 500 * 1024 * 1024;
export const MAX_PDF_JOB_FILES = 20;
export const MAX_PDF_MANIFEST_PAGES = 1_000;
export const MAX_PDF_OFFICE_EXPORT_FILES = 5;
export const PDF_OFFICE_BATCH_LIMIT_MESSAGE = `Converta até ${MAX_PDF_OFFICE_EXPORT_FILES} PDFs por vez.`;
export const MAX_PDF_IMAGE_PIXELS = 100_000_000;
export const MAX_PDF_IMAGE_BATCH_PIXELS = 320_000_000;
export const JPG_TO_PDF_PRINT_DPI = 180;
export type JpgToPdfImageMode = "PRESERVE" | "PRINT";

export function isPdfOfficeExport(operation: string) {
  return operation === "PDF_TO_WORD" || operation === "PDF_TO_EXCEL";
}

export function getPdfInputFileLimit(operation: string) {
  return isPdfOfficeExport(operation) ? MAX_PDF_OFFICE_EXPORT_FILES : MAX_PDF_JOB_FILES;
}

const PDF_DRAFT_RETENTION_MINUTES = 30;
export const PDF_RESULT_RETENTION_MINUTES = 10;

export function getPdfJobExpiry(now = new Date()) {
  return new Date(now.getTime() + PDF_DRAFT_RETENTION_MINUTES * 60 * 1_000);
}

export function getPdfResultExpiry(now = new Date()) {
  return new Date(now.getTime() + PDF_RESULT_RETENTION_MINUTES * 60 * 1_000);
}
