import { describe, expect, it } from "vitest";
import { serializePdfJob } from "@/lib/pdf/serialization";

describe("PDF job serialization", () => {
  it("returns only fields intended for the client", () => {
    const createdAt = new Date("2026-07-29T10:00:00.000Z");
    const expiresAt = new Date("2026-07-29T10:30:00.000Z");
    const job = {
      id: "job-1",
      tenantId: "tenant-secret",
      userId: "user-secret",
      ownerSessionHash: "session-secret",
      principalKey: `user:${"a".repeat(64)}`,
      operation: "COMPRESS",
      status: "SUCCEEDED",
      recoveryAttempt: 1,
      progress: 100,
      options: { quality: "SOURCE" },
      errorCode: null,
      errorMessage: null,
      inputBytes: BigInt(1_000),
      outputBytes: BigInt(800),
      startedAt: createdAt,
      completedAt: createdAt,
      expiresAt,
      createdAt,
      updatedAt: createdAt,
      artifacts: [
        {
          id: "artifact-1",
          jobId: "job-1",
          kind: "OUTPUT",
          storageKey: "job-1/private/output.pdf",
          metadata: null,
          originalName: "resultado.pdf",
          mimeType: "application/pdf",
          sizeBytes: BigInt(800),
          sha256: "internal-hash",
          pageCount: 2,
          createdAt,
        },
      ],
    } as Parameters<typeof serializePdfJob>[0];

    const serialized = serializePdfJob(job);

    expect(serialized).toEqual({
      id: "job-1",
      operation: "COMPRESS",
      status: "SUCCEEDED",
      progress: 100,
      options: { quality: "SOURCE" },
      errorCode: null,
      errorMessage: null,
      inputBytes: "1000",
      outputBytes: "800",
      startedAt: createdAt,
      completedAt: createdAt,
      expiresAt,
      createdAt,
      updatedAt: createdAt,
      artifacts: [
        {
          id: "artifact-1",
          kind: "OUTPUT",
          originalName: "resultado.pdf",
          mimeType: "application/pdf",
          sizeBytes: "800",
          pageCount: 2,
          metadata: null,
          createdAt,
        },
      ],
    });
    expect(serialized).not.toHaveProperty("tenantId");
    expect(serialized).not.toHaveProperty("userId");
    expect(serialized).not.toHaveProperty("ownerSessionHash");
    expect(serialized).not.toHaveProperty("recoveryAttempt");
    expect(serialized.artifacts?.[0]).not.toHaveProperty("jobId");
    expect(serialized.artifacts?.[0]).not.toHaveProperty("storageKey");
    expect(serialized.artifacts?.[0]).not.toHaveProperty("sha256");

    const unsafe = serializePdfJob({
      ...job, status: "FAILED", artifacts: [], errorCode: "ENOSPC",
      errorMessage: "ENOSPC while writing /private/person.pdf",
    });
    expect(unsafe).toMatchObject({
      errorCode: "PDF_PROCESSING_FAILED",
      errorMessage: expect.stringContaining("referência job-1"),
    });
    expect(JSON.stringify(unsafe)).not.toContain("/private");

    const known = serializePdfJob({
      ...job, status: "FAILED", artifacts: [], errorCode: "PDF_OFFICE_PAGE_LIMIT",
      errorMessage: "Parser error /private/person.pdf",
    });
    expect(known.errorMessage).toContain("até 100 páginas");
    expect(JSON.stringify(known)).not.toContain("/private");

    const partial = serializePdfJob({
      ...job, errorCode: "PDF_COMPRESSION_PARTIAL", errorMessage: "1 de 2 arquivo(s) falharam",
    });
    expect(partial.errorMessage).toContain("1 de 2 arquivo(s)");
  });
});
