import { describe, expect, it, vi } from "vitest";
import * as security from "@/lib/api/security";
import { expectMethodNotAllowed, expectOriginRequired, type TestRouteHandler } from "@/test/api-route-contract";
import { GET, POST } from "./route";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  auth: vi.fn<() => Promise<unknown>>(async () => null),
  findRules: vi.fn(),
  findCodes: vi.fn<() => Promise<{ horariosNormalizado: string; codigo: string }[]>>(async () => []),
  findExceptions: vi.fn(),
  saveValidation: vi.fn(async () => ({ id: "validation-1" })),
}));

vi.mock("@/auth", () => ({
  auth: mocks.auth,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
    jornadaRule: { findMany: mocks.findRules },
    codigoJornada: { findMany: mocks.findCodes },
    jornadaException: { findMany: mocks.findExceptions },
    jornadaValidation: { create: mocks.saveValidation },
    userUsageDaily: { upsert: vi.fn(async () => undefined) },
  },
}));

const routePath = "/api/jornada/validar";

describe("/api/jornada/validar route", () => {
  it("validates both days anonymously without opening a transaction", async () => {
    const quota = vi.spyOn(security, "enforceSharedRateLimit").mockResolvedValueOnce(null);
    mocks.auth.mockResolvedValueOnce(null);
    mocks.findRules.mockResolvedValueOnce([]);
    mocks.transaction.mockClear();
    mocks.saveValidation.mockClear();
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
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.saveValidation).not.toHaveBeenCalled();
  });
  it("returns the exact catalog code using only the normalized input", async () => {
    mocks.auth.mockResolvedValueOnce({ user: { id: "operator-1", role: "OPERATOR", status: "ACTIVE" } });
    mocks.findRules.mockResolvedValueOnce([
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
    mocks.findExceptions.mockResolvedValueOnce([]);
    mocks.findCodes.mockResolvedValueOnce([{ horariosNormalizado: "00:00 04:00", codigo: "7" }]);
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
    expect(mocks.findCodes).toHaveBeenLastCalledWith({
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
    mocks.findRules.mockResolvedValueOnce([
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
    mocks.findExceptions.mockResolvedValueOnce([]);
    mocks.saveValidation.mockClear();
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
    expect(mocks.saveValidation).toHaveBeenCalledExactlyOnceWith({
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
    mocks.findRules.mockResolvedValueOnce([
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
    mocks.findExceptions.mockResolvedValueOnce([{ id: excecaoId, horariosNormalizado: horarios, active: true }]);
    mocks.saveValidation.mockClear();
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
    expect(mocks.saveValidation).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ userId, horariosOriginal: horarios, valido }),
    });
  });

  it("rejects POST requests without a trusted origin", async () => {
    await expectOriginRequired(POST as unknown as TestRouteHandler, "POST", routePath);
  });

  it.each([{ method: "GET", handler: GET, allow: "POST" }])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(handler as unknown as TestRouteHandler, method, routePath, allow);
  });
});
