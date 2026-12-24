import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createDraft: vi.fn(),
  enqueue: vi.fn(),
  publish: vi.fn(),
  generate: vi.fn(),
  loadPdf: vi.fn(),
  readFile: vi.fn(),
  removeJobFiles: vi.fn(),
  reserve: vi.fn(),
  writeOfficeUpload: vi.fn(),
}));

vi.mock("pdf-lib", () => ({
  PDFDocument: { load: mocks.loadPdf },
}));

vi.mock("@/lib/pdf/capacity", () => ({
  createPdfDraftWithCapacity: mocks.createDraft,
  reservePdfJobForQueue: mocks.reserve,
}));

vi.mock("@/lib/pdf/constants", () => ({
  getPdfJobExpiry: vi.fn(() => new Date("2026-08-03T20:00:00Z")),
}));

vi.mock("@/lib/pdf/queue", () => ({
  createPdfQueuePublisher: mocks.enqueue,
  PdfQueueUnavailableError: class PdfQueueUnavailableError extends Error {},
}));

vi.mock("@/lib/pdf/storage", () => ({
  removePdfJobFiles: mocks.removeJobFiles,
  readPdfStorageFile: mocks.readFile,
  writeOfficeUpload: mocks.writeOfficeUpload,
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));

vi.mock("@/lib/unimed/documents", () => ({
  generateUnimedDocument: mocks.generate,
}));

import { getUnimedDocumentPdf, queueUnimedDocumentPdf, type UnimedDocumentPdfError } from "@/lib/unimed/document-pdf";
import { PdfQueueUnavailableError } from "@/lib/pdf/queue";
import { dbFake } from "@/test/db-fake";

const { PdfArtifact, PdfJob } = dbFake.models;

const tenantId = "tenant-test-123";
const moduleSessionId = "module-session-test-123";
const jobId = "pdf-job-test-123";
const documentPrincipal = `unimed-document:${tenantId}:${moduleSessionId}`;

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  mocks.generate.mockResolvedValue({
    bytes: new TextEncoder().encode("PK synthetic docx"),
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    fileName: "unimed-rn561.docx",
    kind: "RN561",
  });
  mocks.createDraft.mockResolvedValue({ id: jobId });
  mocks.writeOfficeUpload.mockResolvedValue({
    artifactId: "input-artifact-123",
    sha256: "docx-digest",
    sizeBytes: 17n,
    storageKey: `${jobId}/input/input-artifact-123.docx`,
  });
  PdfJob.updateFirst.mockResolvedValue({ id: jobId });
  mocks.reserve.mockImplementation(async (_request, publish) => {
    await publish();
    return true;
  });
  mocks.enqueue.mockResolvedValue(mocks.publish);
  mocks.publish.mockResolvedValue(undefined);
  PdfJob.updateAndCount.mockResolvedValue(1);
  mocks.removeJobFiles.mockResolvedValue(undefined);
  PdfJob.deleteAndCount.mockResolvedValue(1);
  mocks.loadPdf.mockResolvedValue({ getPageCount: () => 1 });
});

describe("Unimed document PDF orchestration", () => {
  it("queues the in-memory DOCX as a tenant-scoped authenticated PDF job", async () => {
    const result = await queueUnimedDocumentPdf({
      beneficiaryId: "beneficiary-test-123",
      dependentIds: ["dependent-test-123"],
      manualDependents: [{ fullName: "Dependente Manual", cpf: "11144477735" }],
      documentKind: "RN561",
      moduleSessionId,
      reasonCode: 2,
      tenantId,
    });

    expect(result).toEqual({ id: jobId, progress: 0, status: "QUEUED" });
    expect(mocks.generate).toHaveBeenCalledWith(tenantId, "beneficiary-test-123", "RN561", {
      dependentIds: ["dependent-test-123"],
      manualDependents: [{ fullName: "Dependente Manual", cpf: "11144477735" }],
      reasonCode: 2,
    });
    expect(mocks.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        isAuthenticated: true,
        operation: "WORD_TO_PDF",
        ownerSessionHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        principalKey: documentPrincipal,
        tenantId,
        userId: null,
      }),
    );
    expect(mocks.writeOfficeUpload).toHaveBeenCalledWith(
      expect.any(ReadableStream),
      jobId,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(mocks.reserve).toHaveBeenCalledWith(
      {
        isAuthenticated: true,
        jobId,
        principalKey: documentPrincipal,
      },
      mocks.publish,
    );
    expect(mocks.enqueue).toHaveBeenCalledWith(jobId, {
      key: documentPrincipal,
      tier: "authenticated",
    });
    expect(mocks.publish).toHaveBeenCalledOnce();
    // Artefato de entrada e tamanho do trabalho são gravados juntos, antes da fila.
    expect(dbFake.calls.filter(call => call.inTransaction).map(({ model, terminal }) => `${model}.${terminal}`)).toEqual([
      "PdfArtifact.create",
      "PdfJob.updateFirst",
    ]);
    expect(PdfArtifact.create).toHaveBeenCalledWith({ data: expect.objectContaining({ id: "input-artifact-123", jobId, kind: "INPUT", sizeBytes: 17n }) });
    expect(PdfJob.updateFirst).toHaveBeenCalledWith({ where: { id: jobId }, data: { inputBytes: 17n } });
  });

  it("fails safely and removes staged data when the queue is unavailable", async () => {
    mocks.publish.mockRejectedValueOnce(new PdfQueueUnavailableError());

    await expect(
      queueUnimedDocumentPdf({
        beneficiaryId: "beneficiary-test-123",
        dependentIds: ["dependent-test-123"],
        manualDependents: [],
        documentKind: "RN561",
        moduleSessionId,
        reasonCode: 2,
        tenantId,
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<UnimedDocumentPdfError>>({
        code: "UNIMED_DOCUMENT_PDF_QUEUE_UNAVAILABLE",
        status: 503,
      }),
    );
    expect(PdfJob.updateAndCount).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "FAILED" }),
      }),
    );
    expect(mocks.removeJobFiles).toHaveBeenCalledWith(jobId);
    expect(PdfJob.deleteAndCount).toHaveBeenCalledWith({
      where: {
        id: jobId,
        principalKey: documentPrincipal,
        tenantId,
      },
    });
  });

  it("returns only tenant-scoped pending jobs", async () => {
    PdfJob.first.mockResolvedValue({
      artifacts: [],
      expiresAt: new Date("2099-08-03T20:00:00Z"),
      id: jobId,
      progress: 42,
      status: "RUNNING",
    });

    const result = await getUnimedDocumentPdf(tenantId, moduleSessionId, jobId);

    expect(result).toEqual({
      state: "PENDING",
      job: { id: jobId, progress: 42, status: "RUNNING" },
    });
    expect(PdfJob.first).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: jobId,
          principalKey: documentPrincipal,
          tenantId,
        }),
      }),
    );
  });

  it("removes queued documents that expire without a worker", async () => {
    PdfJob.first.mockResolvedValue({
      artifacts: [],
      expiresAt: new Date("2020-01-01T00:00:00Z"),
      id: jobId,
      progress: 0,
      status: "QUEUED",
    });

    await expect(getUnimedDocumentPdf(tenantId, moduleSessionId, jobId)).resolves.toEqual({
      state: "GONE",
    });
    expect(mocks.removeJobFiles).toHaveBeenCalledWith(jobId);
    expect(PdfJob.deleteAndCount).toHaveBeenCalledOnce();
  });

  it.each(["DRAFT", "QUEUED", "SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED"])("does not read or expose an expired %s document", async status => {
    PdfJob.first.mockResolvedValue({
      artifacts: [{ mimeType: "application/pdf", originalName: "document.pdf", sha256: "digest", sizeBytes: 10n, storageKey: `${jobId}/output/file.pdf` }],
      expiresAt: new Date("2020-01-01T00:00:00Z"),
      id: jobId,
      progress: 100,
      status,
    });
    await expect(getUnimedDocumentPdf(tenantId, moduleSessionId, jobId)).resolves.toEqual({ state: "GONE" });
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.removeJobFiles).toHaveBeenCalledWith(jobId);
  });

  it("validates, returns and immediately removes a successful PDF", async () => {
    const bytes = new TextEncoder().encode("%PDF-valid-output");
    const sha256 = await crypto.subtle.digest("SHA-256", bytes);
    const digest = Array.from(new Uint8Array(sha256))
      .map(value => value.toString(16).padStart(2, "0"))
      .join("");
    PdfJob.first.mockResolvedValue({
      artifacts: [
        {
          mimeType: "application/pdf",
          originalName: "unimed-rn561.pdf",
          sha256: digest,
          sizeBytes: BigInt(bytes.length),
          storageKey: `${jobId}/output/output-artifact-123.pdf`,
        },
      ],
      expiresAt: new Date("2099-08-03T20:00:00Z"),
      id: jobId,
      progress: 100,
      status: "SUCCEEDED",
    });
    mocks.readFile.mockResolvedValue(Buffer.from(bytes));

    const result = await getUnimedDocumentPdf(tenantId, moduleSessionId, jobId);

    expect(result).toEqual({
      state: "READY",
      bytes,
      cleanupDeferred: false,
      contentType: "application/pdf",
      fileName: "unimed-rn561.pdf",
    });
    expect(mocks.loadPdf).toHaveBeenCalledWith(bytes, {
      updateMetadata: false,
    });
    expect(mocks.removeJobFiles).toHaveBeenCalledWith(jobId);
    expect(PdfJob.deleteAndCount).toHaveBeenCalledOnce();
  });

  it("never returns a corrupt output or the original DOCX as fallback", async () => {
    PdfJob.first.mockResolvedValue({
      artifacts: [
        {
          mimeType: "application/pdf",
          originalName: "unimed-rn561.pdf",
          sha256: "wrong-digest",
          sizeBytes: 12n,
          storageKey: `${jobId}/output/output-artifact-123.pdf`,
        },
      ],
      expiresAt: new Date("2099-08-03T20:00:00Z"),
      id: jobId,
      progress: 100,
      status: "SUCCEEDED",
    });
    mocks.readFile.mockResolvedValue(Buffer.from("PK fake docx"));

    await expect(getUnimedDocumentPdf(tenantId, moduleSessionId, jobId)).resolves.toEqual({
      state: "FAILED",
    });
    expect(mocks.removeJobFiles).toHaveBeenCalledWith(jobId);
    expect(mocks.loadPdf).not.toHaveBeenCalled();
  });
});
