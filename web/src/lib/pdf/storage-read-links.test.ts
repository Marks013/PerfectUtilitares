import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openPdfStorageDownload, readPdfStorageFile } from "./storage";

// The processor container writes into this volume while opening hostile files,
// so nothing that reads it may follow a link it planted.
describe("stored PDF files are never read through a link", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-links-"));
    vi.stubEnv("PDF_STORAGE_DIR", path.join(directory, "storage"));
    await mkdir(path.join(directory, "storage", "job-1", "output"), { recursive: true });
    await mkdir(path.join(directory, "outside"));
    await writeFile(path.join(directory, "outside", "secret.pdf"), "segredo");
    await writeFile(path.join(directory, "storage", "job-1", "output", "file.pdf"), "arquivo");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { force: true, recursive: true });
  });

  it("reads a regular file", async () => {
    await expect(readPdfStorageFile("job-1/output/file.pdf")).resolves.toEqual(Buffer.from("arquivo"));
    const download = await openPdfStorageDownload("job-1/output/file.pdf");
    expect(download.stats.size).toBe(7);
    await download.handle.close();
  });

  it("refuses a linked file", async () => {
    await symlink(
      path.join(directory, "outside", "secret.pdf"),
      path.join(directory, "storage", "job-1", "output", "link.pdf"),
    );
    await expect(readPdfStorageFile("job-1/output/link.pdf")).rejects.toThrow();
    await expect(openPdfStorageDownload("job-1/output/link.pdf")).rejects.toThrow();
  });

  it("refuses a linked folder", async () => {
    await mkdir(path.join(directory, "storage", "job-2"));
    await symlink(path.join(directory, "outside"), path.join(directory, "storage", "job-2", "output"));
    await expect(readPdfStorageFile("job-2/output/secret.pdf")).rejects.toThrow();
    await expect(openPdfStorageDownload("job-2/output/secret.pdf")).rejects.toThrow();
  });
});
