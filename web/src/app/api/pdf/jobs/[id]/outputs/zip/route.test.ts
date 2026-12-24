import { unzipSync } from "fflate";
import { type FileHandle, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, type TestRouteHandler } from "@/test/api-route-contract";
import { dbFake } from "@/test/db-fake";
import { DELETE, GET, POST } from "./route";

const { first: findFirst } = dbFake.models.PdfJob;

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => null),
}));

const opened: FileHandle[] = [];
vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@/lib/api/security", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/security")>()),
  enforceSharedRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/pdf/access", () => ({
  getPdfOwnerContext: vi.fn(async () => ({ session: true })),
  pdfJobAccessWhere: vi.fn(() => () => ({ tenantId: "test-tenant" })),
}));
vi.mock("@/lib/pdf/storage", () => ({
  openPdfStorageDownload: async (key: string) => {
    const handle = await open(key, "r");
    opened.push(handle);
    return { handle, stats: await handle.stat() };
  },
}));

const routePath = "/api/pdf/jobs/test-id/outputs/zip";

describe("/api/pdf/jobs/test-id/outputs/zip route", () => {
  it("streams split pages in numeric order even if the database returns a batch out of order", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pdf-zip-order-"));
    try {
      const artifacts = await Promise.all(
        [1000, 999, 1].map(async number => {
          const originalName = `original-pagina-${String(number).padStart(3, "0")}.pdf`;
          const storageKey = join(directory, originalName);
          const pdf = await PDFDocument.create();
          pdf.addPage([number + 100, 400]);
          await writeFile(storageKey, await pdf.save());
          return { originalName, storageKey };
        }),
      );
      findFirst.mockResolvedValueOnce({ id: "test-id", operation: "SPLIT", status: "SUCCEEDED", artifacts });
      const response = await GET(new Request(`http://localhost${routePath}`), {
        params: Promise.resolve({ id: "test-id" }),
      });
      expect(response.status).toBe(200);
      expect(findFirst).toHaveBeenCalledWith({
        where: { id: "test-id", tenantId: "test-tenant" },
        select: {
          id: true,
          operation: true,
          status: true,
          artifacts: { where: { kind: "OUTPUT" }, orderBy: { createdAt: "asc" }, select: { originalName: true, storageKey: true } },
        },
      });
      const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
      expect(Object.keys(entries)).toEqual(["original-pagina-001.pdf", "original-pagina-999.pdf", "original-pagina-1000.pdf"]);
      const pages = await Promise.all(Object.values(entries).map(bytes => PDFDocument.load(bytes)));
      expect(pages.map(pdf => pdf.getPage(0).getWidth())).toEqual([101, 1099, 1100]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("streams a ZIP with unique filenames and the original PDF bytes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pdf-zip-route-"));
    try {
      const pdf = await PDFDocument.create();
      pdf.addPage();
      const bytes = Buffer.from(await pdf.save());
      const artifacts = await Promise.all(
        ["first.pdf", "second.pdf"].map(async name => {
          const storageKey = join(directory, name);
          await writeFile(storageKey, bytes);
          return { originalName: "resultado.pdf", storageKey };
        }),
      );
      findFirst.mockResolvedValueOnce({
        id: "test-id",
        status: "SUCCEEDED",
        artifacts,
      });

      const response = await GET(new Request(`http://localhost${routePath}`), {
        params: Promise.resolve({ id: "test-id" }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("X-Output-Count")).toBe("2");
      await rename(artifacts[1].storageKey, join(directory, "removed.pdf"));
      const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
      expect(Object.keys(entries).sort()).toEqual(["resultado-2.pdf", "resultado.pdf"]);
      for (const entry of Object.values(entries)) {
        expect(Buffer.from(entry)).toEqual(bytes);
      }
      findFirst.mockResolvedValueOnce({ id: "test-id", status: "SUCCEEDED", artifacts });
      expect(
        (
          await GET(new Request(`http://localhost${routePath}`), {
            params: Promise.resolve({ id: "test-id" }),
          })
        ).status,
      ).toBe(410);
      expect(opened.at(-1)?.fd).toBe(-1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("closes the remaining descriptors when the body is canceled", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pdf-zip-cancel-"));
    try {
      const key = join(directory, "download.pdf");
      await writeFile(key, "conteúdo");
      findFirst.mockResolvedValueOnce({
        id: "test-id",
        status: "SUCCEEDED",
        artifacts: [
          { originalName: "primeiro.pdf", storageKey: key },
          { originalName: "segundo.pdf", storageKey: key },
        ],
      });
      const response = await GET(new Request(`http://localhost${routePath}`), {
        params: Promise.resolve({ id: "test-id" }),
      });
      expect(response.status).toBe(200);
      const handles = opened.slice(-2);
      expect(handles).toHaveLength(2);
      await response.body?.cancel();
      await vi.waitFor(() => expect(handles.every(({ fd }) => fd === -1)).toBe(true));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { method: "POST", handler: POST, allow: "GET" },
    { method: "DELETE", handler: DELETE, allow: "GET" },
  ])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(handler as unknown as TestRouteHandler, method, routePath, allow);
  });
});
