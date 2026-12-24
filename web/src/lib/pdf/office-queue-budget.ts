import { MAX_PDF_JOB_FILES } from "./constants";

export const PDF_QUEUE_DEFAULT_EXPIRY_SECONDS = 20 * 60;
export const PDF_QUEUE_DELIVERY_RETENTION_SECONDS = 24 * 60 * 60;
export const PDF_QUEUE_RETRY_LIMIT = 2;
export const PDF_QUEUE_RETRY_DELAY_MAX_SECONDS = 60;
const MAX_OFFICE_BATCH_SECONDS = 40 * 60;
export const OFFICE_BATCH_SETTLEMENT_SECONDS = 60;
const PDF_RECOVERY_GRACE_SECONDS = 30 * 60;
export const PDF_OFFICE_FILE_TIMEOUT_SECONDS = 195;
export const PDF_OFFICE_QUEUE_PRIORITY = 1;
export const PDF_DEFAULT_QUEUE_PRIORITY = 0;
export const PDF_OFFICE_OPERATIONS = ["WORD_TO_PDF", "EXCEL_TO_PDF"] as const;

export function isPdfOfficeOperation(operation: string) {
  return PDF_OFFICE_OPERATIONS.some(value => value === operation);
}

export function getPdfOfficeBatchBudget(fileCount: number) {
  if (!Number.isInteger(fileCount) || fileCount < 1 || fileCount > MAX_PDF_JOB_FILES) {
    throw new RangeError("Invalid Office batch size");
  }
  // Preserve the per-file allowance for small batches, but never place a long
  // batch on the Office slot indefinitely. Slow large batches can be split.
  const estimatedUpperBound = fileCount * (PDF_OFFICE_FILE_TIMEOUT_SECONDS + 15) + 120;
  return Math.min(MAX_OFFICE_BATCH_SECONDS, Math.max(PDF_QUEUE_DEFAULT_EXPIRY_SECONDS, estimatedUpperBound));
}

export function readPdfOfficeDeliveryBudget(delivery: { priority?: number; expireInSeconds?: number }) {
  const { priority, expireInSeconds } = delivery;
  if (
    priority !== PDF_OFFICE_QUEUE_PRIORITY ||
    typeof expireInSeconds !== "number" ||
    !Number.isInteger(expireInSeconds) ||
    expireInSeconds < PDF_QUEUE_DEFAULT_EXPIRY_SECONDS ||
    expireInSeconds > MAX_OFFICE_BATCH_SECONDS
  )
    return undefined;
  return expireInSeconds;
}

export function getPdfActiveExpiry(startedAt: Date, budget = PDF_QUEUE_DEFAULT_EXPIRY_SECONDS) {
  // Recovery is separate from download retention and starts after the budget.
  return new Date(startedAt.getTime() + (budget + PDF_RECOVERY_GRACE_SECONDS) * 1_000);
}

export function getPdfQueuedExpiry(queuedAt: Date) {
  return new Date(queuedAt.getTime() + PDF_QUEUE_DELIVERY_RETENTION_SECONDS * 1_000);
}

export function getPdfGuestQueueAccessSeconds(resultRetentionMinutes: number) {
  // Initial delivery plus queue retries, settlement, and one recovery. This
  // extends the owner credential, never the lifetime of a finished document.
  return (
    PDF_QUEUE_DELIVERY_RETENTION_SECONDS +
    (PDF_QUEUE_RETRY_LIMIT + 3) * MAX_OFFICE_BATCH_SECONDS +
    2 * PDF_RECOVERY_GRACE_SECONDS +
    PDF_QUEUE_RETRY_LIMIT * PDF_QUEUE_RETRY_DELAY_MAX_SECONDS +
    resultRetentionMinutes * 60
  );
}
