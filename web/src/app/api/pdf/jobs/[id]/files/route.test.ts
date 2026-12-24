import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  acquireJobLock: vi.fn(),
  getOwner: vi.fn(),
  refreshAccess: vi.fn(),
  removeStorageKey: vi.fn(),
  writeUpload: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

vi.mock("@/lib/api/security", () => ({
  enforceSharedRateLimit: vi.fn().mockResolvedValue(null),
  jsonError: (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status }),
  methodNotAllowed: vi.fn(),
  requireContentType: vi.fn().mockReturnValue(null),
  requireMaxContentLength: vi.fn().mockReturnValue(null),
  requireSameOrigin: vi.fn().mockReturnValue(null),
}));

vi.mock("@/lib/api/resource-capacity", () => ({
  requireResourceCapacity: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/pdf/access", () => ({
  getPdfOwnerContext: mocks.getOwner,
  pdfJobAccessWhere: vi.fn().mockReturnValue(() => ({ ownerSessionHash: "owner-hash" })),
  refreshPdfGuestAccess: mocks.refreshAccess,
}));

vi.mock("@/lib/pdf/capacity", () => ({
  acquirePdfJobLock: mocks.acquireJobLock,
}));

vi.mock("@/lib/pdf/serialization", () => ({
  serializePdfJob: (job: unknown) => job,
}));

vi.mock("@/lib/pdf/storage", async () => {
  const { PdfStorageError, sanitizePdfFileName } = await import("@/lib/pdf/storage-core");
  return {
    PdfStorageError,
    removePdfStorageKey: mocks.removeStorageKey,
    sanitizePdfFileName,
    writePdfUpload: mocks.writeUpload,
  };
});

vi.mock("@/lib/db", () => import("@/test/db-fake"));

vi.mock("@/lib/system/resource-capacity", () => ({
  getRequestContentLength: vi.fn().mockReturnValue(10),
}));

import { POST } from "@/app/api/pdf/jobs/[id]/files/route";
import { dbFake } from "@/test/db-fake";

const { PdfJob: jobs } = dbFake.models;

const context = { params: Promise.resolve({ id: "job-12345678" }) };
const request = (fileName = encodeURIComponent("input.pdf")) =>
  new Request("https://example.com/api/pdf/jobs/job-12345678/files", {
    body: new Uint8Array([1]),
    headers: {
      "Content-Type": "application/pdf",
      Origin: "https://example.com",
      "X-File-Name": fileName,
    },
    method: "POST",
  });

describe("POST /api/pdf/jobs/:id/files", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
    mocks.getOwner.mockResolvedValue({ session: null });
    mocks.removeStorageKey.mockResolvedValue(undefined);
    jobs.first.mockResolvedValue({
      artifacts: 0,
      id: "job-12345678",
      inputBytes: 5n,
      operation: "COMPRESS",
      status: "DRAFT",
    });
    mocks.writeUpload.mockResolvedValue({
      artifactId: "artifact-1",
      sha256: "digest",
      sizeBytes: 10n,
      storageKey: "job-12345678/input/artifact-1.pdf",
    });
    jobs.updateFirst.mockResolvedValue({ id: "job-12345678", artifacts: [] });
  });

  it("serializes upload and commits bytes while the job remains DRAFT", async () => {
    const response = await POST(request(), context);

    expect(response.status).toBe(201);
    expect(mocks.acquireJobLock).toHaveBeenCalledWith(expect.any(Object), "job-12345678");
    expect(jobs.updateFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "job-12345678" },
        data: {
          expiresAt: expect.any(Date),
          inputBytes: 15n,
          artifacts: {
            create: [
              {
                id: "artifact-1",
                kind: "INPUT",
                mimeType: "application/pdf",
                originalName: "input.pdf",
                sha256: "digest",
                sizeBytes: 10n,
                storageKey: "job-12345678/input/artifact-1.pdf",
              },
            ],
          },
        },
      }),
    );
    expect(dbFake.calls.map(call => [call.terminal, call.inTransaction])).toEqual([
      ["first", false],
      ["first", true],
      ["updateFirst", true],
    ]);
    expect(mocks.refreshAccess).toHaveBeenCalledWith({ session: null }, "DRAFT");
    expect(mocks.removeStorageKey).not.toHaveBeenCalled();
  });

  it("answers an unexpected failure with a JSON error instead of a bodyless 500", async () => {
    jobs.first.mockRejectedValueOnce(new Error("database offline"));

    const response = await POST(request(), context);

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: { code: "PDF_UPLOAD_FAILED" },
    });
  });

  it("accepts a long filename and persists the shortened PDF name", async () => {
    const response = await POST(request(encodeURIComponent(`${"Débitos ".repeat(30)}.pdf`)), context);

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ artifactId: "artifact-1" });
    expect(jobs.updateFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          artifacts: {
            create: [
              expect.objectContaining({
                originalName: `${"Débitos ".repeat(30).slice(0, 176)}.pdf`,
              }),
            ],
          },
        }),
      }),
    );
  });

  it("stores the fifth PDF for an Office export and rejects a sixth before upload", async () => {
    const draft = {
      artifacts: 4,
      id: "job-12345678",
      inputBytes: 5n,
      operation: "PDF_TO_WORD",
      status: "DRAFT",
    };
    jobs.first
      .mockResolvedValueOnce(draft)
      .mockResolvedValueOnce(draft)
      .mockResolvedValueOnce({ ...draft, artifacts: 5 });

    const fifth = await POST(request(), context);
    const sixth = await POST(request(), context);

    expect(fifth.status).toBe(201);
    expect(await fifth.json()).toMatchObject({ artifactId: "artifact-1" });
    expect(sixth.status).toBe(409);
    expect(await sixth.json()).toMatchObject({ error: { code: "PDF_FILE_LIMIT" } });
    expect(mocks.writeUpload).toHaveBeenCalledOnce();
    expect(jobs.updateFirst).toHaveBeenCalledOnce();
  });

  it("discards a staged PDF when another upload fills the Office batch", async () => {
    const draft = {
      artifacts: 4,
      id: "job-12345678",
      inputBytes: 5n,
      operation: "PDF_TO_EXCEL",
      status: "DRAFT",
    };
    jobs.first.mockResolvedValueOnce(draft).mockResolvedValueOnce({ ...draft, artifacts: 5 });

    const response = await POST(request(), context);

    expect(response.status).toBe(409);
    expect(mocks.removeStorageKey).toHaveBeenCalledExactlyOnceWith("job-12345678/input/artifact-1.pdf");
    expect(jobs.updateFirst).not.toHaveBeenCalled();
  });

  it.each([
    ["", "O nome do arquivo enviado está vazio. Renomeie o PDF e tente novamente."],
    ["%ZZ.pdf", "O nome do arquivo enviado é inválido."],
  ])("returns a useful validation error for filename %s", async (fileName, message) => {
    const response = await POST(request(fileName), context);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "INVALID_FILE_NAME", message },
    });
    expect(mocks.writeUpload).not.toHaveBeenCalled();
    expect(jobs.updateFirst).not.toHaveBeenCalled();
  });

  it("removes the staged upload when queueing wins the commit lock", async () => {
    jobs.first
      .mockResolvedValueOnce({
        artifacts: 0,
        id: "job-12345678",
        inputBytes: 5n,
        operation: "COMPRESS",
        status: "DRAFT",
      })
      .mockResolvedValueOnce({
        artifacts: 0,
        id: "job-12345678",
        inputBytes: 5n,
        operation: "COMPRESS",
        status: "QUEUED",
      });

    const response = await POST(request(), context);

    expect(response.status).toBe(409);
    expect(mocks.writeUpload).toHaveBeenCalledOnce();
    expect(mocks.removeStorageKey).toHaveBeenCalledWith("job-12345678/input/artifact-1.pdf");
    expect(jobs.updateFirst).not.toHaveBeenCalled();
  });
});
