import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async importOriginal => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
}));

const session = {
  user: {
    id: "test-admin-id",
    tenantId: "test-tenant-id",
    email: "admin@example.test",
    name: "Administrador",
    role: "ADMIN" as const,
    status: "ACTIVE" as const,
  },
  expires: "2099-01-01T00:00:00.000Z",
};

vi.mock("@/lib/api/security", () => ({
  enforcePersistentRateLimit: async () => null,
  enforceRateLimit: () => null,
  enforceSharedRateLimit: async () => null,
  getOptionalSession: async () => session,
  jsonError: (status: number, code: string, message: string, details?: unknown) => Response.json({ error: { code, message, details } }, { status }),
  methodNotAllowed: (allowed: string[]) => Response.json({ error: { code: "METHOD_NOT_ALLOWED" } }, { status: 405, headers: { Allow: allowed.join(", ") } }),
  readJsonBody: async (request: Request) => {
    try {
      return { ok: true as const, data: await request.json() };
    } catch {
      return {
        ok: false as const,
        response: Response.json({ error: { code: "INVALID_JSON" } }, { status: 400 }),
      };
    }
  },
  requireAdmin: async () => ({ ok: true as const, session }),
  requireContentType: () => null,
  requireMaxContentLength: () => null,
  requireSameOrigin: () => null,
  requireSession: async () => ({ ok: true as const, session }),
}));

vi.mock("@/lib/api/resource-capacity", () => ({
  requireResourceCapacity: async () => null,
}));

vi.mock("@/lib/usage/record", () => ({
  recordUserUsage: vi.fn(),
}));

vi.mock("@/lib/codigos/repository", () => ({
  persistCodigoImport: vi.fn(async (_db, parsed: import("@/lib/codigos/importer").CodigoImportParseResult) => ({
    totalLido: parsed.totalLido,
    importados: parsed.importaveis.length,
    ignorados: parsed.ignorados,
    repetidos: 0,
    conflitantes: 0,
    erros: parsed.erros,
  })),
}));

vi.mock("@/lib/jornada/pdf", () => ({
  generateJornadaHistoryPdf: vi.fn(async () => Buffer.from("%PDF-test")),
}));

vi.mock("@/lib/jornada/validator", () => {
  const result = {
    valido: true,
    mensagem: "Jornada valida",
    horariosNormalizado: "08:00 17:00",
    codigo: "A1",
    regra: null,
  };
  return {
    validarJornadaComInterjornada: vi.fn(() => ({
      valido: true,
      jornada1: result,
      jornada2: result,
    })),
    validarJornadaManual: vi.fn(() => result),
  };
});

vi.mock("@/lib/jornada/batch-validation", () => ({
  DEFAULT_JORNADA_BATCH_CONFIG: {
    validarPeriodos: true,
    validarJornada: true,
    validarIntervalos: true,
    usarHorariosAgrupados: true,
    linhaInicio: 2,
    colunaHorariosAgrupados: 1,
  },
  validarJornadaBatchXlsx: vi.fn(async () => ({
    total: 1,
    validos: 1,
    invalidos: 0,
    rows: [],
  })),
}));

vi.mock("@/lib/jornada/batch-pdf", () => ({
  generateJornadaBatchReportPdf: vi.fn(async () => Buffer.from("%PDF-test")),
}));

vi.mock("@/lib/email/resend", () => ({
  getAppUrl: () => "http://localhost:3000",
  sendInvitationEmail: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
}));
vi.mock("@/lib/auth/password-recovery", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/auth/password-recovery")>()),
  enqueuePasswordRecovery: vi.fn(async () => {
    mocks.calls.push("passwordRecovery.enqueue");
  }),
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@/lib/processing/worker-runner", () => import("@/test/inline-processing"));

import { dbFake } from "@/test/db-fake";
import { PATCH as patchAccount } from "@/app/api/account/route";
import { GET as getInvitations } from "@/app/api/admin/invitations/route";
import { GET as getTenants } from "@/app/api/admin/tenants/route";
import { GET as getUsage } from "@/app/api/admin/usage/route";
import { GET as getAdminUser } from "@/app/api/admin/users/[id]/route";
import { GET as getAdminUsers } from "@/app/api/admin/users/route";
import { POST as acceptInvitation } from "@/app/api/invitations/accept/route";
import { DELETE as deleteCodigo, GET as getCodigo, PATCH as patchCodigo } from "@/app/api/jornada/codigos/[id]/route";
import { POST as importCodigos } from "@/app/api/jornada/codigos/import/route";
import { GET as getCodigos, POST as createCodigo } from "@/app/api/jornada/codigos/route";
import { DELETE as deleteExcecao, PATCH as patchExcecao } from "@/app/api/jornada/excecoes/[id]/route";
import { GET as getExcecoes, POST as createExcecao } from "@/app/api/jornada/excecoes/route";
import { POST as exportHistorico } from "@/app/api/jornada/historico/exportar/route";
import { DELETE as deleteHistorico, GET as getHistorico } from "@/app/api/jornada/historico/route";
import { DELETE as deleteRegra, GET as getRegra, PATCH as patchRegra } from "@/app/api/jornada/regras/[id]/route";
import { GET as getRegras, POST as createRegra } from "@/app/api/jornada/regras/route";
import { POST as validarJornada } from "@/app/api/jornada/validar/route";
import { POST as validarLote } from "@/app/api/jornada/validar-lote/route";
import { POST as requestPasswordReset } from "@/app/api/password-reset/request/route";

const origin = "http://localhost:3000";
const dbCalls = () => dbFake.calls.map(call => `${call.inTransaction ? "tx " : ""}${call.model}.${call.terminal}`);

function jsonRequest(path: string, data: unknown) {
  return new Request(`${origin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      "x-forwarded-for": `route-functional-${path}`,
    },
    body: JSON.stringify(data),
  });
}

function getRequest(path: string) {
  return new Request(`${origin}${path}`, {
    headers: { origin, "x-forwarded-for": `route-functional-${path}` },
  });
}

function mutationRequest(path: string, method: "PATCH" | "DELETE", data?: unknown) {
  return new Request(`${origin}${path}`, {
    method,
    headers: {
      origin,
      ...(data === undefined ? {} : { "content-type": "application/json" }),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
}

type FunctionalRouteCase = {
  route: string;
  expectedStatus: 200 | 201;
  run: () => Promise<Response> | Response;
  persistence?: string;
};

const validationId = "cjld2cjxh0000qzrmn831i7rn";

const record = {
  id: "test-resource-id",
  tenantId: "test-tenant-id",
  userId: "test-admin-id",
  email: "user@example.test",
  name: "Recurso de teste",
  role: "ADMIN",
  status: "ACTIVE",
  active: true,
  codigo: "A1",
  horariosOriginal: "08:00 17:00",
  horariosNormalizado: "08:00 17:00",
  sabadoNormalizado: null,
  valido: true,
  mensagem: "Valido",
  tipoDia: "util",
  detalhes: null,
  createdAt: new Date("2026-08-08T12:00:00.000Z"),
  updatedAt: new Date("2026-08-08T12:00:00.000Z"),
  user: { name: "Administrador", email: "admin@example.test" },
};

/** Cada caso parte de um registro existente nos modelos da Jornada. */
function seedJornada() {
  for (const model of [dbFake.models.CodigoJornada, dbFake.models.JornadaException, dbFake.models.JornadaRule, dbFake.models.JornadaValidation]) {
    for (const terminal of [model.first, model.create, model.updateFirst, model.deleteFirst, model.upsert]) terminal.mockResolvedValue(record);
  }
}

const cases: FunctionalRouteCase[] = [
  {
    route: "src/app/api/account/route.ts",
    expectedStatus: 200,
    run: async () => {
      dbFake.models.User.first.mockResolvedValueOnce({ id: "test-admin-id", name: "Nome anterior", passwordHash: "hash", updatedAt: new Date() });
      dbFake.models.User.updateAndCount.mockResolvedValueOnce(1);
      const response = await patchAccount(
        new Request(`${origin}/api/account`, {
          method: "PATCH",
          headers: { "content-type": "application/json", origin },
          body: JSON.stringify({ name: "Nome atualizado" }),
        }),
      );
      expect(dbCalls()).toEqual(["User.first", "tx User.updateAndCount", "tx AuditLog.create"]);
      return response;
    },
  },
  {
    route: "src/app/api/admin/invitations/route.ts",
    expectedStatus: 200,
    run: () => getInvitations(),
  },
  {
    route: "src/app/api/admin/tenants/route.ts",
    expectedStatus: 200,
    run: () => getTenants(),
  },
  {
    route: "src/app/api/admin/usage/route.ts",
    expectedStatus: 200,
    run: () => getUsage(getRequest("/api/admin/usage?period=day")),
  },
  {
    route: "src/app/api/admin/users/[id]/route.ts",
    expectedStatus: 200,
    run: () => {
      dbFake.models.User.first.mockResolvedValueOnce({ id: "test-resource-id" });
      return getAdminUser(getRequest("/api/admin/users/test-resource-id"), {
        params: Promise.resolve({ id: "test-resource-id" }),
      });
    },
  },
  {
    route: "src/app/api/admin/users/route.ts",
    expectedStatus: 200,
    run: () => getAdminUsers(getRequest("/api/admin/users")),
  },
  {
    route: "src/app/api/invitations/accept/route.ts",
    expectedStatus: 201,
    run: async () => {
      dbFake.models.UserInvitation.first.mockResolvedValueOnce({
        id: "invite-id",
        tenantId: "test-tenant-id",
        email: "invited@example.test",
        name: "Usuario Convidado",
        role: "OPERATOR",
        purpose: "INVITATION",
        acceptedAt: null,
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      });
      dbFake.models.UserInvitation.updateAndCount.mockResolvedValueOnce(1);
      const response = await acceptInvitation(
        jsonRequest("/api/invitations/accept", {
          token: "a".repeat(48),
          password: "StrongPassword!123",
        }),
      );
      expect(dbFake.query).toHaveBeenCalledWith({ sql: 'SELECT "id" FROM "User" WHERE "email" = ? FOR UPDATE', values: ["invited@example.test"] });
      expect(dbCalls()).toEqual([
        "UserInvitation.first",
        "tx User.first",
        "tx UserInvitation.updateAndCount",
        "tx User.create",
        "tx UserInvitation.updateAndCount",
        "tx AuditLog.create",
      ]);
      return response;
    },
  },
  {
    route: "src/app/api/jornada/codigos/[id]/route.ts",
    expectedStatus: 200,
    run: () =>
      getCodigo(getRequest("/api/jornada/codigos/test-resource-id"), {
        params: Promise.resolve({ id: "test-resource-id" }),
      }),
  },
  {
    route: "src/app/api/jornada/codigos/route.ts#create",
    expectedStatus: 201,
    persistence: "CodigoJornada.create",
    run: () =>
      createCodigo(
        jsonRequest("/api/jornada/codigos", {
          codigo: "3",
          horariosOriginal: "08:00 17:00",
        }),
      ),
  },
  {
    route: "src/app/api/jornada/codigos/[id]/route.ts#update",
    expectedStatus: 200,
    persistence: "CodigoJornada.updateFirst",
    run: () =>
      patchCodigo(
        mutationRequest("/api/jornada/codigos/test-resource-id", "PATCH", {
          codigo: "0993",
          horariosOriginal: "08:00 17:00",
        }),
        { params: Promise.resolve({ id: "test-resource-id" }) },
      ),
  },
  {
    route: "src/app/api/jornada/codigos/[id]/route.ts#delete",
    expectedStatus: 200,
    persistence: "CodigoJornada.deleteFirst",
    run: () => deleteCodigo(mutationRequest("/api/jornada/codigos/test-resource-id", "DELETE"), { params: Promise.resolve({ id: "test-resource-id" }) }),
  },
  {
    route: "src/app/api/jornada/codigos/import/route.ts",
    expectedStatus: 200,
    run: () =>
      importCodigos(
        jsonRequest("/api/jornada/codigos/import", [
          {
            codigo: "0001",
            nome: "Horario teste",
            horarios: "08:00 17:00",
          },
        ]),
      ),
  },
  {
    route: "src/app/api/jornada/codigos/route.ts",
    expectedStatus: 200,
    run: () => getCodigos(getRequest("/api/jornada/codigos")),
  },
  {
    route: "src/app/api/jornada/excecoes/[id]/route.ts",
    expectedStatus: 200,
    persistence: "JornadaException.updateFirst",
    run: () =>
      patchExcecao(
        jsonRequest("/api/jornada/excecoes/test-resource-id", {
          active: false,
        }),
        { params: Promise.resolve({ id: "test-resource-id" }) },
      ),
  },
  {
    route: "src/app/api/jornada/excecoes/route.ts#create",
    expectedStatus: 201,
    persistence: "JornadaException.create",
    run: () => {
      dbFake.models.JornadaException.first.mockResolvedValue(null);
      dbFake.models.User.first.mockResolvedValue(record);
      return createExcecao(
        jsonRequest("/api/jornada/excecoes", {
          userId: "test-user-id",
          nome: "Operador teste",
          horarios: "08:00 17:00",
          active: true,
        }),
      );
    },
  },
  {
    route: "src/app/api/jornada/excecoes/[id]/route.ts#delete",
    expectedStatus: 200,
    persistence: "JornadaException.updateFirst",
    run: () => deleteExcecao(mutationRequest("/api/jornada/excecoes/test-resource-id", "DELETE"), { params: Promise.resolve({ id: "test-resource-id" }) }),
  },
  {
    route: "src/app/api/jornada/excecoes/route.ts",
    expectedStatus: 200,
    run: () => getExcecoes(getRequest("/api/jornada/excecoes")),
  },
  {
    route: "src/app/api/jornada/historico/exportar/route.ts",
    expectedStatus: 200,
    run: () => {
      dbFake.models.JornadaValidation.all.mockResolvedValue([
        {
          id: validationId,
          userId: "test-admin-id",
          valido: true,
          horariosOriginal: "08:00 17:00",
          horariosNormalizado: "08:00 17:00",
          mensagem: "Valido",
          tipoDia: "util",
          codigo: "A1",
          detalhes: null,
          createdAt: new Date("2026-08-08T12:00:00.000Z"),
          user: { name: "Administrador", email: "admin@example.test" },
        },
      ]);
      return exportHistorico(
        jsonRequest("/api/jornada/historico/exportar", {
          entries: [
            {
              ids: [validationId],
              nome: "Administrador",
              matricula: "1",
              dataAlteracao: "2026-08-08",
            },
          ],
        }),
      );
    },
  },
  {
    route: "src/app/api/jornada/historico/route.ts",
    expectedStatus: 200,
    run: () => getHistorico(getRequest("/api/jornada/historico")),
  },
  {
    route: "src/app/api/jornada/regras/[id]/route.ts",
    expectedStatus: 200,
    run: () =>
      getRegra(getRequest("/api/jornada/regras/test-resource-id"), {
        params: Promise.resolve({ id: "test-resource-id" }),
      }),
  },
  {
    route: "src/app/api/jornada/regras/route.ts#create",
    expectedStatus: 201,
    persistence: "JornadaRule.create",
    run: () =>
      createRegra(
        jsonRequest("/api/jornada/regras", {
          nome: "Regra funcional",
          duracaoMinutos: 480,
          horasSemanais: 44,
          horasMensais: 220,
          intervaloMin: 30,
          intervaloMax: 120,
          limitePeriodoMinutos: 300,
          diasValidos: ["util"],
          active: true,
        }),
      ),
  },
  {
    route: "src/app/api/jornada/regras/[id]/route.ts#update",
    expectedStatus: 200,
    persistence: "JornadaRule.updateFirst",
    run: () =>
      patchRegra(
        mutationRequest("/api/jornada/regras/test-resource-id", "PATCH", {
          nome: "Regra atualizada",
        }),
        { params: Promise.resolve({ id: "test-resource-id" }) },
      ),
  },
  {
    route: "src/app/api/jornada/regras/[id]/route.ts#delete",
    expectedStatus: 200,
    persistence: "JornadaRule.updateFirst",
    run: () => deleteRegra(mutationRequest("/api/jornada/regras/test-resource-id", "DELETE"), { params: Promise.resolve({ id: "test-resource-id" }) }),
  },
  {
    route: "src/app/api/jornada/regras/route.ts",
    expectedStatus: 200,
    run: () => getRegras(),
  },
  {
    route: "src/app/api/jornada/validar/route.ts",
    expectedStatus: 200,
    persistence: "JornadaValidation.create",
    run: () =>
      validarJornada(
        jsonRequest("/api/jornada/validar", {
          modo: "simples",
          horarios: "08:00 17:00",
        }),
      ),
  },
  {
    route: "src/app/api/jornada/validar-lote/route.ts",
    expectedStatus: 200,
    run: () => {
      const form = new FormData();
      form.set(
        "file",
        new File([readFileSync(new URL("../../lib/codigos/__fixtures__/banco-horario.xlsx", import.meta.url))], "jornadas.xlsx", {
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        }),
      );
      return validarLote(
        new Request(`${origin}/api/jornada/validar-lote`, {
          method: "POST",
          headers: { origin },
          body: form,
        }),
      );
    },
  },
  {
    route: "src/app/api/password-reset/request/route.ts",
    expectedStatus: 200,
    persistence: "passwordRecovery.enqueue",
    run: () => {
      vi.stubEnv("RESEND_API_KEY", "test-placeholder");
      vi.stubEnv("RESEND_FROM_EMAIL", "sender@example.test");
      vi.stubEnv("APP_URL", "https://recovery.example.test");
      return requestPasswordReset(
        jsonRequest("/api/password-reset/request", {
          email: "missing@example.test",
        }),
      );
    },
  },
];

describe("functional success paths for account, admin and Jornada routes", () => {
  beforeEach(() => {
    mocks.calls.length = 0;
    dbFake.reset();
    seedJornada();
    delete process.env.JORNADA_EXCEL_API_KEY;
    delete process.env.RESEND_API_KEY;
    delete process.env.RESEND_FROM_EMAIL;
  });
  afterEach(() => vi.unstubAllEnvs());

  it("imports a multipart CSV and returns its real parser counts", async () => {
    const form = new FormData();
    form.set("file", new File(["Código;Horários\n3;13:00 19:00\n"], "codigos.csv", { type: "text/csv" }));
    const response = await importCodigos(
      new Request("http://localhost:3000/api/jornada/codigos/import", {
        method: "POST",
        body: form,
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ totalLido: 2, importados: 1, ignorados: 1, repetidos: 0, conflitantes: 0, erros: [] });
  });

  it("rejects an invalid batch workbook before querying rules", async () => {
    const form = new FormData();
    form.set("file", new File(["not a workbook"], "jornadas.xlsx"));
    const response = await validarLote(
      new Request(`${origin}/api/jornada/validar-lote`, {
        method: "POST",
        headers: { origin },
        body: form,
      }),
    );

    expect(response.status).toBe(400);
    expect(dbFake.models.JornadaRule.all).not.toHaveBeenCalled();
  });

  it("preserves the JSON reader's error response", async () => {
    const response = await importCodigos(
      new Request("http://localhost:3000/api/jornada/codigos/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "INVALID_JSON" } });
  });

  it("persists both days together and reuses the pair after a lost response", async () => {
    const insert = dbFake.models.JornadaValidation.createAndCount;
    insert.mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    const send = () =>
      validarJornada(
        jsonRequest("/api/jornada/validar", {
          modo: "interjornada",
          horarios: "08:00 12:00",
          horarios2: "09:00 13:00",
          requestId: "7b1f58cb-7d04-43bf-a2fa-245821a9c095",
        }),
      );
    const first = await (await send()).json();
    const second = await (await send()).json();
    expect(first.ids).toHaveLength(2);
    for (const id of first.ids) expect(id).toMatch(/^c[0-9a-f]{24}$/);
    expect(first.ids[0]).not.toEqual(first.ids[1]);
    expect(first.ids).toEqual(second.ids);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({ id: first.ids[0], userId: "test-admin-id", horariosOriginal: "08:00 12:00" }),
          expect.objectContaining({ id: first.ids[1], userId: "test-admin-id", horariosOriginal: "09:00 13:00" }),
        ],
      }),
    );
  });
  it("does not recreate a deliberately deleted half of an existing pair", async () => {
    dbFake.models.JornadaValidation.createAndCount.mockResolvedValue(1);
    const response = await validarJornada(
      jsonRequest("/api/jornada/validar", {
        modo: "sabado-combinado",
        horarios: "08:00 12:00",
        horarios2: "09:00 13:00",
      }),
    );
    expect(response.status).toBe(409);
    expect(dbCalls().at(-1)).toBe("tx JornadaValidation.createAndCount");
    await expect(dbFake.transaction.mock.results.at(-1)?.value).rejects.toThrow();
  });
  for (const scope of ["selected", "mine", "all"]) {
    const remove = () => deleteHistorico(mutationRequest(`/api/jornada/historico?scope=${scope}`, "DELETE", { ids: ["validation-1"] }));
    it(`deletes and audits history together: ${scope}`, async () => {
      dbFake.models.JornadaValidation.deleteAndCount.mockResolvedValue(1);
      const response = await remove();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, deletedCount: 1 });
      expect(dbCalls()).toEqual(["tx JornadaValidation.deleteAndCount", "tx AuditLog.create"]);
      await expect(dbFake.transaction.mock.results.at(-1)?.value).resolves.toBeDefined();
    });
    it(`rolls back history on audit failure: ${scope}`, async () => {
      dbFake.models.AuditLog.create.mockRejectedValue(new Error("audit unavailable"));
      await expect(remove()).rejects.toThrow("audit unavailable");
      expect(dbCalls()).toEqual(["tx JornadaValidation.deleteAndCount", "tx AuditLog.create"]);
      await expect(dbFake.transaction.mock.results.at(-1)?.value).rejects.toThrow("audit unavailable");
    });
  }
  for (const routeCase of cases) {
    if (/^(CodigoJornada|JornadaRule|JornadaException)\.(create|updateFirst|deleteFirst)$/.test(routeCase.persistence ?? "")) {
      it(`aborts the change when audit fails: ${routeCase.route}`, async () => {
        dbFake.models.AuditLog.create.mockRejectedValue(new Error("audit unavailable"));
        await Promise.resolve(routeCase.run()).then(
          response => expect(response.ok).toBe(false),
          error => expect(error.message).toBe("audit unavailable"),
        );
        expect(dbCalls().slice(-2)).toEqual([`tx ${routeCase.persistence}`, "tx AuditLog.create"]);
        await expect(dbFake.transaction.mock.results.at(-1)?.value).rejects.toThrow("audit unavailable");
      });
    }
    it(`route-success: ${routeCase.route}`, async () => {
      const response = await routeCase.run();

      expect(response.status).toBe(routeCase.expectedStatus);
      if (routeCase.persistence) {
        const persistence = routeCase.persistence;
        expect([...mocks.calls, ...dbCalls()].some(call => call.replace(/^tx /, "") === persistence)).toBe(true);
      }
    });
  }
});
