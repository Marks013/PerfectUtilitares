import { mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, type TestRouteHandler } from "@/test/api-route-contract";
import { dbFake } from "@/test/db-fake";
import { DELETE, GET, POST } from "./route";

const { first: findFirst } = dbFake.models.PdfArtifact;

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
    return { handle, stats: await handle.stat() };
  },
}));

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => null),
}));

const routePath = "/api/pdf/jobs/test-id/outputs/test-artifactId";

describe("/api/pdf/jobs/test-id/outputs/test-artifactId route", () => {
  it("streams an open file after its path disappears and returns 410 before opening a missing file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pdf-download-route-"));
    const key = join(directory, "artifact.pdf");
    try {
      const bytes = Buffer.from("arquivo disponível pela referência já aberta");
      await writeFile(key, bytes);
      findFirst.mockResolvedValue({
        originalName: "artifact.pdf",
        mimeType: "application/pdf",
        storageKey: key,
      });
      const request = new Request(`http://localhost${routePath}`);
      const context = { params: Promise.resolve({ id: "test-id", artifactId: "test-artifactId" }) };
      const response = await GET(request, context);
      expect(response.status).toBe(200);
      // O artefato só é alcançado através de um trabalho que o dono pode ver.
      expect(findFirst).toHaveBeenCalledWith({
        where: { id: "test-artifactId", kind: "OUTPUT", job: { some: { id: "test-id", tenantId: "test-tenant" } } },
      });
      expect(response.headers.get("Content-Length")).toBe(String(bytes.length));
      await rename(key, join(directory, "disappeared.pdf"));
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
      expect((await GET(request, context)).status).toBe(410);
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
