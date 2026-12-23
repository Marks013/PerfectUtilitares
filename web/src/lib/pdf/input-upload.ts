import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api/security";
import { db, type DatabaseExecutor, type ModelFields } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { pdfJobAccessWhere, refreshPdfGuestAccess, type PdfOwnerContext } from "@/lib/pdf/access";
import { acquirePdfJobLock } from "@/lib/pdf/capacity";
import { getPdfJobExpiry, MAX_PDF_JOB_BYTES } from "@/lib/pdf/constants";
import { serializePdfJob } from "@/lib/pdf/serialization";
import { PdfStorageError, removePdfStorageKey } from "@/lib/pdf/storage";

type StoredInput = {
  artifactId: string;
  sha256: string;
  sizeBytes: bigint;
  storageKey: string;
};

type JobWithCount = ModelFields["PdfJob"] & { _count: { artifacts: number } };

type PdfInputUpload = {
  jobId: string;
  mimeType: string;
  owner: PdfOwnerContext;
  jobTooLargeMessage: string;
  unexpectedFailureMessage: string;
  /** Returns the refusal, or null when the job can take one more file. */
  refuse: (job: JobWithCount) => NextResponse | null;
  readOriginalName: () => string;
  /** Receives the request body. Runs outside any database transaction. */
  write: (jobId: string) => Promise<StoredInput>;
  /** Extra content check of the stored file; throws PdfStorageError. */
  verify?: (storageKey: string) => Promise<void>;
};

const jobNotFound = () => jsonError(404, "PDF_JOB_NOT_FOUND", "Trabalho PDF não encontrado.");

function storageErrorStatus(code: PdfStorageError["code"]) {
  if (code === "FILE_TOO_LARGE") return 413;
  return code === "UPLOAD_FAILED" ? 503 : 400;
}

async function findDraft(executor: DatabaseExecutor, jobId: string, owner: PdfOwnerContext): Promise<JobWithCount | null> {
  const found = await executor.orm.public.PdfJob.where({ id: jobId })
    .where(pdfJobAccessWhere(owner))
    .include("artifacts", artifacts => artifacts.count())
    .first();
  if (!found) return null;
  const { artifacts, ...job } = found;
  return { ...job, _count: { artifacts } };
}

/**
 * Stores one input file of a draft. The body is received before the short
 * transaction, so a slow upload never holds a database connection, and the
 * stored file is removed whenever the job does not end up owning it.
 */
export async function receivePdfInput(input: PdfInputUpload) {
  const { jobId, owner } = input;
  let storedKey: string | null = null;

  try {
    const initialJob = await findDraft(db, jobId, owner);
    if (!initialJob) return jobNotFound();
    const initialRefusal = input.refuse(initialJob);
    if (initialRefusal) return initialRefusal;

    const originalName = input.readOriginalName();
    const upload = await input.write(initialJob.id);
    storedKey = upload.storageKey;
    await input.verify?.(upload.storageKey);

    const response = await db.transaction(
      async tx => {
        await acquirePdfJobLock(tx, jobId);
        const job = await findDraft(tx, jobId, owner);
        if (!job) return jobNotFound();
        const refusal = input.refuse(job);
        if (refusal) return refusal;

        const inputBytes = job.inputBytes + upload.sizeBytes;
        if (inputBytes > BigInt(MAX_PDF_JOB_BYTES)) {
          return jsonError(413, "PDF_JOB_TOO_LARGE", input.jobTooLargeMessage);
        }

        const updatedJob = requireRecord(
          await tx.orm.public.PdfJob.where({ id: job.id })
            .include("artifacts", artifacts => artifacts.orderBy(artifact => artifact.createdAt.asc()))
            .updateFirst({
              // The draft lasts while the person keeps working on it.
              expiresAt: getPdfJobExpiry(),
              inputBytes,
              artifacts: artifacts =>
                artifacts.create([
                  {
                    id: upload.artifactId,
                    kind: "INPUT",
                    mimeType: input.mimeType,
                    originalName,
                    sha256: upload.sha256,
                    sizeBytes: upload.sizeBytes,
                    storageKey: upload.storageKey,
                  },
                ]),
            }),
        );
        return NextResponse.json({ artifactId: upload.artifactId, job: serializePdfJob(updatedJob) }, { status: 201 });
      },
      { timeout: 15_000 },
    );

    if (response.ok) {
      storedKey = null;
      await refreshPdfGuestAccess(owner, "DRAFT");
    }
    return response;
  } catch (error) {
    if (error instanceof PdfStorageError) {
      return jsonError(storageErrorStatus(error.code), error.code, error.message);
    }
    // Unhandled failures used to reach the browser as a bodyless 500, which
    // the upload screen could only report with a generic message.
    Sentry.captureException(error, { tags: { pdfUpload: true } });
    return jsonError(500, "PDF_UPLOAD_FAILED", input.unexpectedFailureMessage);
  } finally {
    if (storedKey) {
      await removePdfStorageKey(storedKey).catch(() => undefined);
    }
  }
}
