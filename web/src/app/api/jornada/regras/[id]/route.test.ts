import { describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, expectUnauthenticated, type TestRouteHandler } from "@/test/api-route-contract";
import { dbFake } from "@/test/db-fake";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(async (): Promise<unknown> => null) }));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/api/rate-limit", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/rate-limit")>()),
  checkSharedRateLimit: vi.fn().mockResolvedValue({ limited: false }),
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

const update = dbFake.models.JornadaRule.updateFirst;
const audit = dbFake.models.AuditLog.create;
/** A escrita só permanece quando o callback da transação não lança. */
const outcome = () => dbFake.transaction.mock.settledResults[0]?.type;

const routePath = "/api/jornada/regras/test-id";

const stored = {
  id: "rule-id-123",
  nome: "Jornada salva",
  duracaoMinutos: 480,
  horasSemanais: 44,
  horasMensais: 220,
  intervaloMin: 60,
  intervaloMax: 120,
  limitePeriodoMinutos: 240,
  diasValidos: ["util"],
  active: false,
};

async function patch(body: Record<string, unknown>) {
  vi.clearAllMocks();
  dbFake.reset();
  mocks.auth.mockResolvedValueOnce({ user: { id: "admin-1", role: "ADMIN", status: "ACTIVE" } });
  update.mockImplementationOnce(async ({ data }: { data: Record<string, unknown> }) => ({ ...stored, ...data }));
  const origin = "http://localhost:3000";
  return PATCH(
    new Request(`${origin}/api/jornada/regras/${stored.id}`, {
      method: "PATCH",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: stored.id }) },
  );
}

describe("/api/jornada/regras/test-id route", () => {
  it.each([
    { method: "GET", handler: GET },
    { method: "PATCH", handler: PATCH },
    { method: "DELETE", handler: DELETE },
  ])("rejects unauthenticated $method requests", async ({ method, handler }) => {
    await expectUnauthenticated(handler as unknown as TestRouteHandler, method, routePath);
  });

  it.each([{ method: "POST", handler: POST, allow: "GET, PATCH, DELETE" }])(
    "returns 405 for unsupported $method requests",
    async ({ method, handler, allow }) => {
      await expectMethodNotAllowed(handler as unknown as TestRouteHandler, method, routePath, allow);
    },
  );

  it("renames a deactivated rule without reactivating it", async () => {
    const response = await patch({ nome: "Novo nome" });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ nome: "Novo nome", active: false });
    expect(update).toHaveBeenCalledExactlyOnceWith({ where: { id: stored.id }, data: { nome: "Novo nome" } });
    expect(audit).toHaveBeenCalledOnce();
    expect(outcome()).toBe("fulfilled");
  });

  it("refuses an empty update", async () => {
    const response = await patch({});

    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("EMPTY_UPDATE");
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    { body: { intervaloMax: 30 }, path: "intervaloMax" },
    { body: { intervaloMin: 180 }, path: "intervaloMax" },
    { body: { horasSemanais: 40 }, path: "horasMensais" },
    { body: { horasMensais: 200 }, path: "horasMensais" },
  ])("rolls back a change that conflicts with the saved fields: %j", async ({ body, path }) => {
    const response = await patch(body);

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatchObject({ code: "VALIDATION_ERROR", details: [{ path }] });
    expect(audit).not.toHaveBeenCalled();
    expect(outcome()).toBe("rejected");
  });

  it("accepts a consistent change of both weekly and monthly hours", async () => {
    const response = await patch({ horasSemanais: 40, horasMensais: 200 });

    expect(response.status).toBe(200);
    expect(outcome()).toBe("fulfilled");
  });

  it("returns a rule whose day list is null as empty, and 404 when the rule is gone", async () => {
    const context = { params: Promise.resolve({ id: stored.id }) };
    const read = () => {
      mocks.auth.mockResolvedValueOnce({ user: { id: "admin-1", role: "ADMIN", status: "ACTIVE" } });
      return GET(new Request(`http://localhost:3000/api/jornada/regras/${stored.id}`), context);
    };
    dbFake.reset();
    dbFake.models.JornadaRule.first.mockResolvedValueOnce({ ...stored, diasValidos: null });
    const found = await read();
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual({ ...stored, diasValidos: [] });
    expect((await read()).status).toBe(404);
  });
});
