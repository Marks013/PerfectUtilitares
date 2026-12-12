import { unzipSync } from "fflate";
import { type FileHandle, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";
import {
  expectMethodNotAllowed,
  type TestRouteHandler,
} from "@/test/api-route-contract";
import { DELETE, GET, POST } from "./route";

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => null),
}));

const { findFirst } = vi.hoisted(() => ({ findFirst: vi.fn() }));
const opened: FileHandle[] = [];
vi.mock("@/lib/prisma", () => ({
  prisma: { pdfJob: { findFirst } },
}));
vi.mock("@/lib/api/security", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/security")>()),
  enforceSharedRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/pdf/access", () => ({
  getPdfOwnerContext: vi.fn(async () => ({ session: true })),
  pdfJobAccessWhere: vi.fn(() => ({ tenantId: "test-tenant" })),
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
  it("streams a ZIP with unique filenames and the original PDF bytes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pdf-zip-route-"));
    try {
      const pdf = await PDFDocument.create();
      pdf.addPage();
      const bytes = Buffer.from(await pdf.save());
      const artifacts = await Promise.all(
        ["first.pdf", "second.pdf"].map(async (name) => {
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
      expect(Object.keys(entries).sort()).toEqual([
        "resultado-2.pdf",
        "resultado.pdf",
      ]);
      for (const entry of Object.values(entries)) {
        expect(Buffer.from(entry)).toEqual(bytes);
      }
      findFirst.mockResolvedValueOnce({ id: "test-id", status: "SUCCEEDED", artifacts });
      expect((await GET(new Request(`http://localhost${routePath}`), {
        params: Promise.resolve({ id: "test-id" }),
      })).status).toBe(410);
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
    await expectMethodNotAllowed(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
      allow,
    );
  });
});
