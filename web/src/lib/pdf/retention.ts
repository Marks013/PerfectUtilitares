import * as Sentry from "@sentry/node";
import { and, db, or } from "@/lib/db";
import { removePdfJobFiles, removePdfStorageKey } from "@/lib/pdf/storage";

const PDF_STALE_RUNNING_JOB_HOURS = 6;
const FILE_DELETION_RETRY_MS = 5 * 60 * 1000;

export async function cleanupDeletedPdfFiles(now = new Date()) {
  const pending = await db.orm.public.PdfFileDeletion.where(deletion => deletion.availableAt.lte(now))
    .select("jobId")
    .orderBy([deletion => deletion.availableAt.asc(), deletion => deletion.jobId.asc()])
    .limit(100)
    .all();
  for (const { jobId } of pending) {
    try {
      await removePdfJobFiles(jobId);
      await db.orm.public.PdfFileDeletion.where({ jobId }).deleteAndCount();
    } catch {
      Sentry.captureMessage("PDF file deletion will retry", { level: "error", tags: { pdfJobId: jobId } });
      await db.orm.public.PdfFileDeletion.where({ jobId })
        .where(deletion => deletion.availableAt.lte(now))
        .updateAndCount({ availableAt: new Date(now.getTime() + FILE_DELETION_RETRY_MS) });
    }
  }
}

export async function cleanupCompletedPdfJobInputs(jobId: string) {
  const job = await db.orm.public.PdfJob.where({ id: jobId, status: "SUCCEEDED" })
    .select("id")
    .include("artifacts", artifacts => artifacts.where(artifact => artifact.kind.in(["INPUT", "PREVIEW"])).select("id", "kind", "storageKey", "sizeBytes"))
    .first();
  if (!job) return { removed: 0 };

  const removals = await Promise.allSettled(job.artifacts.map(artifact => removePdfStorageKey(artifact.storageKey)));
  const removedArtifactIds: string[] = [];
  let remainingInputBytes = BigInt(0);

  removals.forEach((result, index) => {
    const artifact = job.artifacts[index];
    if (!artifact) return;

    if (result.status === "rejected") {
      if (artifact.kind === "INPUT") {
        remainingInputBytes += artifact.sizeBytes;
      }
      Sentry.captureException(result.reason, {
        tags: {
          pdfArtifactId: artifact.id,
          pdfInputCleanup: true,
          pdfJobId: jobId,
        },
      });
      return;
    }

    removedArtifactIds.push(artifact.id);
  });

  await db.transaction(async tx => {
    await tx.orm.public.PdfArtifact.where({ jobId })
      .where(artifact => artifact.id.in(removedArtifactIds))
      .where(artifact => artifact.kind.in(["INPUT", "PREVIEW"]))
      .deleteAndCount();
    await tx.orm.public.PdfJob.where({ id: jobId, status: "SUCCEEDED" }).updateAndCount({ inputBytes: remainingInputBytes });
  });

  return { removed: removedArtifactIds.length };
}

export async function cleanupExpiredPdfJobs(now = new Date()) {
  const staleRunningBefore = new Date(now.getTime() - PDF_STALE_RUNNING_JOB_HOURS * 60 * 60 * 1_000);
  const expiredJobs = await db.orm.public.PdfJob.where(job =>
    or(
      and(job.expiresAt.lte(now), job.status.notIn(["QUEUED", "RUNNING"])),
      and(job.startedAt.lte(staleRunningBefore), job.status.eq("RUNNING"), job.updatedAt.lte(staleRunningBefore)),
    ),
  )
    .select("id", "status")
    .orderBy(job => job.expiresAt.asc())
    .limit(100)
    .all();
  let cleaned = 0;

  for (const job of expiredJobs) {
    if (job.status === "RUNNING") {
      const claimed = await db.orm.public.PdfJob.where({ id: job.id, status: "RUNNING" })
        .where(row => row.startedAt.lte(staleRunningBefore))
        .where(row => row.updatedAt.lte(staleRunningBefore))
        .updateAndCount({
          completedAt: now,
          errorCode: "PDF_JOB_STALE",
          errorMessage: "O processamento foi interrompido e os arquivos expiraram.",
          expiresAt: now,
          status: "EXPIRED",
        });
      if (!claimed) continue;
    } else if (job.status !== "EXPIRED") {
      const claimed = await db.orm.public.PdfJob.where({ id: job.id })
        .where(row => row.expiresAt.lte(now))
        .where(row => row.status.notIn(["QUEUED", "RUNNING", "EXPIRED"]))
        .updateAndCount({ completedAt: now, status: "EXPIRED" });
      if (!claimed) continue;
    }

    try {
      await removePdfJobFiles(job.id);
      cleaned += await db.orm.public.PdfJob.where({ id: job.id, status: "EXPIRED" }).deleteAndCount();
    } catch (error) {
      Sentry.captureException(error, {
        tags: {
          pdfJobId: job.id,
          pdfRetentionCleanup: true,
        },
      });
      // A failed removal must not keep a full page of expired jobs at the
      // front of the maintenance queue on every pass.
      await db.orm.public.PdfJob.where({ id: job.id, status: "EXPIRED" })
        .where(row => row.expiresAt.lte(now))
        .updateAndCount({ expiresAt: new Date(now.getTime() + FILE_DELETION_RETRY_MS) })
        .catch(retryError => {
          Sentry.captureException(retryError, { tags: { pdfRetentionReschedule: true } });
        });
    }
  }

  return { cleaned, scanned: expiredJobs.length };
}
