import type { PgBoss } from "pg-boss";
import type { Transaction } from "@/lib/db";
import { getWorkQueue, stopWorkQueue } from "@/lib/jobs/queue";
import { createHash } from "node:crypto";
import type { PdfPrincipal } from "@/lib/pdf/access";
import {
  getPdfOfficeBatchBudget,
  isPdfOfficeOperation,
  PDF_OFFICE_QUEUE_PRIORITY,
  PDF_QUEUE_DEFAULT_EXPIRY_SECONDS,
  PDF_QUEUE_DELIVERY_RETENTION_SECONDS,
  PDF_QUEUE_RETRY_DELAY_MAX_SECONDS,
  PDF_QUEUE_RETRY_LIMIT,
} from "@/lib/pdf/office-queue-budget";
import { fromTransaction } from "@/lib/pdf/queue-transaction";

export const PDF_PROCESSING_QUEUE = "perfect-pdf-processing";
export const PDF_RECOVERY_ATTEMPT = 1;

const globalForPdfQueue = globalThis as unknown as {
  pdfQueuePromise?: Promise<PgBoss>;
};

async function startPdfQueue() {
  const boss = await getWorkQueue();
  if (!(await boss.getQueue(PDF_PROCESSING_QUEUE))) {
    await boss.createQueue(PDF_PROCESSING_QUEUE, {
      deleteAfterSeconds: 24 * 60 * 60,
      expireInSeconds: PDF_QUEUE_DEFAULT_EXPIRY_SECONDS,
      heartbeatSeconds: 60,
      notify: true,
      retentionSeconds: PDF_QUEUE_DELIVERY_RETENTION_SECONDS,
      retryBackoff: true,
      retryDelay: 5,
      retryDelayMax: PDF_QUEUE_RETRY_DELAY_MAX_SECONDS,
      retryLimit: PDF_QUEUE_RETRY_LIMIT,
    });
  }

  return boss;
}

export function getPdfQueue() {
  if (!globalForPdfQueue.pdfQueuePromise) {
    globalForPdfQueue.pdfQueuePromise = startPdfQueue().catch(error => {
      globalForPdfQueue.pdfQueuePromise = undefined;
      throw error;
    });
  }

  return globalForPdfQueue.pdfQueuePromise;
}

export function getPdfQueueJobId(jobId: string, recoveryAttempt = 0) {
  const key = recoveryAttempt === 0 ? `pdf-job:${jobId}` : `pdf-job:${jobId}:recovery:${recoveryAttempt}`;
  const hash = createHash("sha256").update(key).digest("hex");
  return [hash.slice(0, 8), hash.slice(8, 12), `5${hash.slice(13, 16)}`, `8${hash.slice(17, 20)}`, hash.slice(20, 32)].join("-");
}

export class PdfQueueUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("PDF_QUEUE_UNAVAILABLE", { cause });
  }
}

export async function createPdfQueuePublisher(jobId: string, principal: PdfPrincipal) {
  const boss = await getPdfQueue().catch((error: unknown) => {
    throw new PdfQueueUnavailableError(error);
  });
  const deliveryId = getPdfQueueJobId(jobId);
  return async (tx: Transaction, operation: string) => {
    try {
      // Count in the winning admission transaction, after upload/queue locking.
      let officeBudget: number | undefined;
      if (isPdfOfficeOperation(operation)) {
        const { n } = await tx.orm.public.PdfArtifact.where({ jobId, kind: "INPUT" }).aggregate(rows => ({ n: rows.count() }));
        officeBudget = getPdfOfficeBatchBudget(n);
      }
      const published = await boss.send(
        PDF_PROCESSING_QUEUE,
        { jobId },
        {
          db: fromTransaction(tx),
          group: { id: principal.key, tier: principal.tier },
          ...(officeBudget === undefined ? {} : { expireInSeconds: officeBudget, priority: PDF_OFFICE_QUEUE_PRIORITY }),
          id: deliveryId,
          retentionSeconds: PDF_QUEUE_DELIVERY_RETENTION_SECONDS,
          retryBackoff: true,
          retryLimit: PDF_QUEUE_RETRY_LIMIT,
          retryDelayMax: PDF_QUEUE_RETRY_DELAY_MAX_SECONDS,
          singletonKey: jobId,
          singletonSeconds: 24 * 60 * 60,
        },
      );
      if (published !== deliveryId) throw new Error("PDF_DELIVERY_NOT_CREATED");
    } catch (error) {
      throw new PdfQueueUnavailableError(error);
    }
  };
}

export async function stopPdfQueue() {
  globalForPdfQueue.pdfQueuePromise = undefined;
  await stopWorkQueue();
}
