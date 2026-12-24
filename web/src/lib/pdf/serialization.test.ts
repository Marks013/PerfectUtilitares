import { describe, expect, it } from "vitest";
import { serializePdfJob } from "@/lib/pdf/serialization";
import { numberedPageName, orderedPageArtifacts } from "./numbered-output";

describe("PDF job serialization", () => {
  it.each(["pdf", "jpg"] as const)("reserves the full page suffix on long %s filenames", ext => {
    const limit = ext === "pdf" ? 180 : 174;
    const original = `${"a".repeat(limit - 17)}📄arquivo extenso.pdf`;
    const name = numberedPageName(original, 1000, ext);
    expect(name.length).toBeLessThanOrEqual(limit);
    expect(name.endsWith(`-pagina-1000.${ext}`)).toBe(true);
    expect(decodeURIComponent(encodeURIComponent(name))).toBe(name);
  });

  it("preserves unrelated and legacy output order", () => {
    const files = [{ originalName: "z-pagina-003.pdf" }, { originalName: "a.pdf" }];
    expect(orderedPageArtifacts("SPLIT", files)).toBe(files);
    expect(orderedPageArtifacts("COMPRESS", files)).toBe(files);
  });

  it("orders numbered outputs without reordering input files or modifying the job", () => {
    const createdAt = new Date("2026-12-12T00:00:00Z");
    const artifacts = ["b.pdf", "a.pdf", "b-pagina-1000.jpg", "b-pagina-002.jpg", "b-pagina-001.jpg"].map((originalName, index) => ({
      originalName,
      kind: index < 2 ? "INPUT" : "OUTPUT",
      sizeBytes: 1n,
      createdAt,
    }));
    const job = { operation: "PDF_TO_JPG", artifacts, inputBytes: 1n, outputBytes: 1n } as Parameters<typeof serializePdfJob>[0];
    expect(serializePdfJob(job).artifacts?.map(file => file.originalName)).toEqual([
      "b.pdf",
      "a.pdf",
      "b-pagina-001.jpg",
      "b-pagina-002.jpg",
      "b-pagina-1000.jpg",
    ]);
    expect(artifacts[2].originalName).toBe("b-pagina-1000.jpg");
  });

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
      ...job,
      status: "FAILED",
      artifacts: [],
      errorCode: "ENOSPC",
      errorMessage: "ENOSPC while writing /private/person.pdf",
    });
    expect(unsafe).toMatchObject({
      errorCode: "PDF_PROCESSING_FAILED",
      errorMessage: expect.stringContaining("referência job-1"),
    });
    expect(JSON.stringify(unsafe)).not.toContain("/private");

    const known = serializePdfJob({
      ...job,
      status: "FAILED",
      artifacts: [],
      errorCode: "PDF_OFFICE_PAGE_LIMIT",
      errorMessage: "Parser error /private/person.pdf",
    });
    expect(known.errorMessage).toContain("até 100 páginas");
    expect(JSON.stringify(known)).not.toContain("/private");

    const partial = serializePdfJob({
      ...job,
      errorCode: "PDF_COMPRESSION_PARTIAL",
      errorMessage: "1 de 2 arquivo(s) falharam",
    });
    expect(partial.errorMessage).toContain("1 de 2 arquivo(s)");
  });
});
