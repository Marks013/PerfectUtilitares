import { beforeEach, describe, expect, it, vi } from "vitest";
import * as security from "@/lib/api/security";
import { expectMethodNotAllowed, expectOriginRequired, type TestRouteHandler } from "@/test/api-route-contract";
import { dbFake } from "@/test/db-fake";
import { GET, POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn<() => Promise<unknown>>(async () => null) }));

vi.mock("@/auth", () => ({
  auth: mocks.auth,
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));

const findRules = dbFake.models.JornadaRule.all;
const findCodes = dbFake.models.CodigoJornada.all;
const findExceptions = dbFake.models.JornadaException.all;
const saveValidation = dbFake.models.JornadaValidation.create;
const savePair = dbFake.models.JornadaValidation.createAndCount;

beforeEach(() => {
  dbFake.reset();
  // Contador compartilhado do limite de tentativas.
  dbFake.query.mockImplementation(async () => [{ count: 1, resetAt: new Date(Date.now() + 60_000) }]);
  saveValidation.mockResolvedValue({ id: "validation-1" });
});

const routePath = "/api/jornada/validar";

describe("/api/jornada/validar route", () => {
  it("validates both days anonymously without opening a transaction", async () => {
    const quota = vi.spyOn(security, "enforceSharedRateLimit").mockResolvedValueOnce(null);
    mocks.auth.mockResolvedValueOnce(null);
    findRules.mockResolvedValueOnce([]);
    saveValidation.mockClear();
    const origin = "https://app.example.test";
    const response = await POST(
      new Request(`${origin}${routePath}`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ modo: "interjornada", horarios: "08:00 12:00", horarios2: "09:00 13:00" }),
      }),
    );
    quota.mockRestore();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ids: [], savedToHistory: false });
    expect(dbFake.transaction).not.toHaveBeenCalled();
    expect(saveValidation).not.toHaveBeenCalled();
  });
  it("returns the exact catalog code using only the normalized input", async () => {
    mocks.auth.mockResolvedValueOnce({ user: { id: "operator-1", role: "OPERATOR", status: "ACTIVE" } });
    findRules.mockResolvedValueOnce([
      {
        nome: "4h",
        duracaoMinutos: 240,
        horasSemanais: 24,
        horasMensais: 120,
        intervaloMin: 0,
        intervaloMax: 0,
        limitePeriodoMinutos: 240,
        diasValidos: ["util"],
        active: true,
      },
    ]);
    findExceptions.mockResolvedValueOnce([]);
    findCodes.mockResolvedValueOnce([{ horariosNormalizado: "00:00 04:00", codigo: "7" }]);
    const origin = "https://app.example.test";
    const response = await POST(
      new Request(`${origin}${routePath}`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ horarios: "00:00   04:00" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ valido: true, codigo: "0007" });
    expect(findCodes).toHaveBeenLastCalledWith({
      where: { horariosNormalizado: { in: ["00:00 04:00"] } },
      select: { horariosNormalizado: true, codigo: true },
    });
  });

  it.each([
    { body: { tipoDia: "domingo" }, expectedDay: "domingo" },
    { body: {}, expectedDay: "util" },
  ])("validates and saves a simple shift as $expectedDay", async ({ body, expectedDay }) => {
    const userId = "operator-1";
    const horarios = "08:00 12:00";
    mocks.auth.mockResolvedValueOnce({
      user: { id: userId, role: "OPERATOR", status: "ACTIVE" },
    });
    findRules.mockResolvedValueOnce([
      {
        nome: "Jornada de 04:00",
        duracaoMinutos: 240,
        horasSemanais: 24,
        horasMensais: 120,
        intervaloMin: 0,
        intervaloMax: 0,
        limitePeriodoMinutos: 240,
        diasValidos: [expectedDay],
        active: true,
      },
    ]);
    findExceptions.mockResolvedValueOnce([]);
    saveValidation.mockClear();
    const origin = "https://app.example.test";
    const response = await POST(
      new Request(`${origin}${routePath}`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ horarios, ...body }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: "validation-1",
      valido: true,
      tipoDia: expectedDay,
      duracaoCalculada: "04:00",
      savedToHistory: true,
    });
    expect(saveValidation).toHaveBeenCalledExactlyOnceWith({
      select: { id: true },
      data: expect.objectContaining({
        userId,
        horariosOriginal: horarios,
        valido: true,
        tipoDia: expectedDay,
      }),
    });
  });

  it.each([
    { horarios: "08:00 12:24 13:24 17:24", periodoExcedido: null },
    { horarios: "08:00 12:24 12:54 16:54", periodoExcedido: null, intervaloInsuficiente: true },
    { horarios: "08:00 12:25 13:25 17:24", periodoExcedido: "Primeiro" },
    { horarios: "08:00 11:59 12:59 17:24", periodoExcedido: "Segundo" },
    { horarios: "08:00 13:00 14:00 17:24", periodoExcedido: "Primeiro" },
    { horarios: "08:00 11:24 12:24 17:24", periodoExcedido: "Segundo" },
  ])("aplica limites e intervalo mínimo da jornada 5x2 mesmo com exceção em $horarios", async ({ horarios, periodoExcedido, intervaloInsuficiente }) => {
    const userId = "operator-1";
    const excecaoId = "exception-1";
    mocks.auth.mockResolvedValueOnce({
      user: { id: userId, role: "OPERATOR", status: "ACTIVE" },
    });
    findRules.mockResolvedValueOnce([
      {
        nome: "Jornada 5x2 de 08:24",
        duracaoMinutos: 504,
        horasSemanais: 42,
        horasMensais: 210,
        intervaloMin: 60,
        intervaloMax: 120,
        limitePeriodoMinutos: 264,
        diasValidos: ["util"],
        active: true,
      },
    ]);
    findExceptions.mockResolvedValueOnce([{ id: excecaoId, horariosNormalizado: horarios, active: true }]);
    saveValidation.mockClear();
    const origin = "https://app.example.test";
    const response = await POST(
      new Request(`${origin}${routePath}`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ horarios }),
      }),
    );

    expect(response.status).toBe(200);
    const result = await response.json();
    const valido = periodoExcedido === null && !intervaloInsuficiente;
    expect(result).toMatchObject({ valido, savedToHistory: true });
    if (periodoExcedido) {
      expect(result.mensagem).toContain(`${periodoExcedido} período`);
      expect(result.mensagem).toContain("limite de 04:24");
      expect(result).not.toHaveProperty("excecaoId");
    } else if (intervaloInsuficiente) {
      expect(result.mensagem).toContain("Mínimo exigido: 1h");
      expect(result).not.toHaveProperty("excecaoId");
    } else {
      expect(result).toMatchObject({ excecaoId, duracaoCalculada: "08:24" });
    }
    expect(saveValidation).toHaveBeenCalledExactlyOnceWith({
      select: { id: true },
      data: expect.objectContaining({ userId, horariosOriginal: horarios, valido }),
    });
  });

  it.each([
    { saved: 2, status: 200 },
    { saved: 0, status: 200 },
    { saved: 1, status: 409 },
  ])("saves both days together: $saved new rows answer $status", async ({ saved, status }) => {
    mocks.auth.mockResolvedValueOnce({ user: { id: "operator-1", role: "OPERATOR", status: "ACTIVE" } });
    savePair.mockResolvedValueOnce(saved);
    const origin = "https://app.example.test";
    const response = await POST(
      new Request(`${origin}${routePath}`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ modo: "interjornada", horarios: "08:00 12:00", horarios2: "09:00 13:00" }),
      }),
    );

    expect(response.status).toBe(status);
    expect(savePair).toHaveBeenCalledExactlyOnceWith({ data: [expect.any(Object), expect.any(Object)], skipDuplicates: true });
    expect(dbFake.calls.find(call => call.terminal === "createAndCount")?.inTransaction).toBe(true);
  });

  it("rejects POST requests without a trusted origin", async () => {
    await expectOriginRequired(POST as unknown as TestRouteHandler, "POST", routePath);
  });

  it.each([{ method: "GET", handler: GET, allow: "POST" }])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(handler as unknown as TestRouteHandler, method, routePath, allow);
  });
});
