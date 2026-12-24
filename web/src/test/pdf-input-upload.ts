import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { dbFake } from "@/test/db-fake";

/** Storage and database doubles shared by the PDF input route tests. */
export function createPdfInputDatabase(operation: string) {
  // `artifacts` é a contagem devolvida pelo include da busca do rascunho.
  const job = {
    artifacts: 0,
    id: "job-12345678",
    inputBytes: 0n,
    operation,
    status: "DRAFT",
  };
  dbFake.reset();
  const jobs = dbFake.models.PdfJob;
  jobs.first.mockImplementation(async () => ({ ...job }));
  jobs.updateFirst.mockImplementation(async () => ({ ...job, artifacts: [] }));
  return { job, jobs };
}

export async function usePdfStorage(run: (storedFiles: () => Promise<string[]>) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "pdf-input-"));
  vi.stubEnv("PDF_STORAGE_DIR", root);
  try {
    await run(async () => {
      const names = await readdir(root, { recursive: true, withFileTypes: true });
      return names.filter(entry => entry.isFile()).map(entry => entry.name);
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { force: true, recursive: true });
  }
}

export function pdfInputRequest(route: string, contentType: string, name: string, body: Uint8Array) {
  return new Request(`https://example.com/api/pdf/jobs/job-12345678/${route}`, {
    body: new Uint8Array(body),
    headers: {
      "Content-Length": String(body.byteLength),
      "Content-Type": contentType,
      Origin: "https://example.com",
      "X-File-Name": encodeURIComponent(name),
    },
    method: "POST",
  });
}
