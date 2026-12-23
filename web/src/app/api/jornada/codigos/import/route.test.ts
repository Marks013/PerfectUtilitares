import { describe, expect, it, vi } from "vitest";
import {
  expectMethodNotAllowed,
  expectUnauthenticated,
  type TestRouteHandler,
} from "@/test/api-route-contract";
import { oversizedMultipartRequest } from "@/test/oversized-multipart";
import { GET, POST } from "./route";

const mocks = vi.hoisted(() => ({
  auth: vi.fn<() => Promise<unknown>>().mockResolvedValue(null),
  persist: vi.fn(),
  transaction: vi.fn(),
}));
vi.mock("@/auth", () => ({
  auth: mocks.auth,
}));
vi.mock("@/lib/api/security", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: vi.fn(async () => null),
  requireSameOrigin: vi.fn(() => null),
}));
vi.mock("@/lib/api/resource-capacity", () => ({
  requireResourceCapacity: vi.fn(async () => null),
}));
vi.mock("@/lib/codigos/repository", () => ({
  persistCodigoImport: mocks.persist,
}));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: mocks.transaction } }));

const admin = { user: { id: "admin-test", status: "ACTIVE", role: "ADMIN" } };

const routePath = "/api/jornada/codigos/import";
const fileLimit = 8 * 1024 * 1024;

function jsonFileAtSize(bytes: number) {
  const row = JSON.stringify([["1038", "06:00 10:00 12:00 15:20"]]);
  const form = new FormData();
  form.set("file", new File([row.padEnd(bytes)], "turnos.json"));
  return new Request(`http://localhost${routePath}`, { method: "POST", body: form });
}

describe("/api/jornada/codigos/import route", () => {
  it("saves one unique clock and reports each conflicting line before replacing a code", async () => {
    const { persistCodigoImport } = await vi.importActual<typeof import("@/lib/codigos/repository")>("@/lib/codigos/repository");
    const upsert = vi.fn().mockResolvedValue({});
    const audit = vi.fn().mockResolvedValue({});
    mocks.auth.mockResolvedValueOnce(admin);
    mocks.persist.mockImplementationOnce(persistCodigoImport);
    mocks.transaction.mockImplementationOnce((callback) => callback({ codigoJornada: { upsert }, auditLog: { create: audit } }));
    const form = new FormData();
    form.append("file", new File([
      "Horario;Descricao\n1038;06:00 10:00 12:00 15:20\n1039;06:00 10:00 12:00 15:20\n1040;08:00 12:00\n1040;08:00 12:00",
    ], "turnos.csv"));
    const response = await POST(new Request(`http://localhost${routePath}`, { method: "POST", body: form }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      totalLido: 5, importados: 1, repetidos: 1, conflitantes: 2, ignorados: 1,
      erros: [
        { linha: 2, mensagem: expect.stringContaining("linha 3") },
        { linha: 3, mensagem: expect.stringContaining("linha 2") },
      ],
    });
    expect(upsert).toHaveBeenCalledOnce();
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ codigo: "1040" }) }));
    expect(audit).toHaveBeenCalledExactlyOnceWith({ data: {
      userId: admin.user.id,
      action: "IMPORT",
      entity: "CodigoJornada",
      metadata: { importados: 1, repetidos: 1, conflitantes: 2, erros: 2, codigos: ["1040"] },
    } });
  });

  it("imports a valid CSV through multipart and persists parsed rows", async () => {
    mocks.auth.mockResolvedValueOnce(admin);
    mocks.persist.mockResolvedValueOnce({
      totalLido: 1,
      importados: 1,
      ignorados: 0,
      erros: [],
    });
    const form = new FormData();
    form.append(
      "file",
      new File(["Horario;Descricao\n1038;06:00 10:00 12:00 15:20\n"], "turnos.csv"),
    );
    const response = await POST(
      new Request(`http://localhost${routePath}`, { method: "POST", body: form }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ importados: 1 });
    expect(mocks.persist).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        importaveis: [expect.objectContaining({ codigo: "1038", origem: "CSV" })],
      }),
      admin.user.id,
    );
  });

  it("imports a file of exactly 8 MiB plus the multipart envelope", async () => {
    mocks.auth.mockResolvedValueOnce(admin);
    mocks.persist.mockResolvedValueOnce({ totalLido: 1, importados: 1, ignorados: 0, erros: [] });
    const response = await POST(jsonFileAtSize(fileLimit));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ importados: 1 });
    expect(mocks.persist).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        importaveis: [expect.objectContaining({ codigo: "1038", origem: "JSON" })],
      }),
      admin.user.id,
    );
  });

  it("rejects an individual file above 8 MiB within the multipart body limit", async () => {
    mocks.auth.mockResolvedValueOnce(admin);
    mocks.persist.mockClear();
    const response = await POST(jsonFileAtSize(fileLimit + 1));
    expect(response.status).toBe(413);
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it("returns 413 for a multipart body above the cap without a declared size", async () => {
    mocks.auth.mockResolvedValueOnce(admin);
    mocks.persist.mockClear();
    const response = await POST(oversizedMultipartRequest(routePath, 9));
    expect(response.status).toBe(413);
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it.each([
    { method: "POST", handler: POST },
  ])("rejects unauthenticated $method requests", async ({ method, handler }) => {
    await expectUnauthenticated(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
    );
  });

  it.each([
    { method: "GET", handler: GET, allow: "POST" },
  ])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
      allow,
    );
  });
});
