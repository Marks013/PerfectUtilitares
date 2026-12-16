import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  overrides: new Map<string, unknown>(),
  queryRaw: vi.fn(async (_query: TemplateStringsArray, ..._values: unknown[]) => []),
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
  jsonError: (
    status: number,
    code: string,
    message: string,
    details?: unknown,
  ) => Response.json({ error: { code, message, details } }, { status }),
  methodNotAllowed: (allowed: string[]) =>
    Response.json(
      { error: { code: "METHOD_NOT_ALLOWED" } },
      { status: 405, headers: { Allow: allowed.join(", ") } },
    ),
  readJsonBody: async (request: Request) => {
    try {
      return { ok: true as const, data: await request.json() };
    } catch {
      return {
        ok: false as const,
        response: Response.json(
          { error: { code: "INVALID_JSON" } },
          { status: 400 },
        ),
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
vi.mock("@/lib/auth/password-recovery", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/auth/password-recovery")>(),
  enqueuePasswordRecovery: vi.fn(async () => {
    mocks.calls.push("passwordRecovery.enqueue");
  }),
}));

vi.mock("@/lib/prisma", () => {
  const now = new Date("2026-08-08T12:00:00.000Z");
  const base = {
    id: "test-resource-id",
    tenantId: "test-tenant-id",
    userId: "test-admin-id",
    email: "user@example.test",
    name: "Recurso de teste",
    passwordHash: "$2b$12$test",
    role: "ADMIN",
    status: "ACTIVE",
    slug: "test-tenant",
    active: true,
    acceptedAt: null,
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    createdAt: now,
    updatedAt: now,
    codigo: "A1",
    horariosOriginal: "08:00 17:00",
    horariosNormalizado: "08:00 17:00",
    sabadoNormalizado: null,
    valido: true,
    mensagem: "Valido",
    tipoDia: "util",
    detalhes: null,
    user: { name: "Administrador", email: "admin@example.test" },
  };

  let prisma: Record<string, unknown>;
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_target, method) => async (...args: unknown[]) => {
          const key = `${name}.${String(method)}`;
          mocks.calls.push(key);
          if (mocks.overrides.has(key)) {
            const value = mocks.overrides.get(key);
            return typeof value === "function"
              ? (value as (...input: unknown[]) => unknown)(...args)
              : value;
          }
          if (method === "findMany" || method === "groupBy") return [];
          if (method === "count") return 0;
          if (method === "aggregate") {
            return { _count: 0, _sum: { inputBytes: 0n, outputBytes: 0n } };
          }
          return { ...base };
        },
      },
    );

  prisma = new Proxy(
    {},
    {
      get: (_target, property) => {
        if (property === "$queryRaw") {
          return (...args: Parameters<typeof mocks.queryRaw>) => {
            mocks.calls.push("$queryRaw");
            return mocks.queryRaw(...args);
          };
        }
        if (property === "$transaction") {
          return async (work: unknown) => {
            if (typeof work === "function") {
              mocks.calls.push("BEGIN");
              try {
                const result = await (work as (client: unknown) => unknown)(prisma);
                mocks.calls.push("COMMIT");
                return result;
              } catch (error) {
                mocks.calls.push("ROLLBACK");
                throw error;
              }
            }
            return Promise.all(work as Promise<unknown>[]);
          };
        }
        return model(String(property));
      },
    },
  );

  return { prisma };
});

import { PATCH as patchAccount } from "@/app/api/account/route";
import { GET as getInvitations } from "@/app/api/admin/invitations/route";
import { GET as getTenants } from "@/app/api/admin/tenants/route";
import { GET as getUsage } from "@/app/api/admin/usage/route";
import { GET as getAdminUser } from "@/app/api/admin/users/[id]/route";
import { GET as getAdminUsers } from "@/app/api/admin/users/route";
import { POST as acceptInvitation } from "@/app/api/invitations/accept/route";
import {
  DELETE as deleteCodigo,
  GET as getCodigo,
  PATCH as patchCodigo,
} from "@/app/api/jornada/codigos/[id]/route";
import { POST as importCodigos } from "@/app/api/jornada/codigos/import/route";
import {
  GET as getCodigos,
  POST as createCodigo,
} from "@/app/api/jornada/codigos/route";
import {
  DELETE as deleteExcecao,
  PATCH as patchExcecao,
} from "@/app/api/jornada/excecoes/[id]/route";
import {
  GET as getExcecoes,
  POST as createExcecao,
} from "@/app/api/jornada/excecoes/route";
import { POST as exportHistorico } from "@/app/api/jornada/historico/exportar/route";
import { DELETE as deleteHistorico, GET as getHistorico } from "@/app/api/jornada/historico/route";
import {
  DELETE as deleteRegra,
  GET as getRegra,
  PATCH as patchRegra,
} from "@/app/api/jornada/regras/[id]/route";
import {
  GET as getRegras,
  POST as createRegra,
} from "@/app/api/jornada/regras/route";
import { POST as validarJornada } from "@/app/api/jornada/validar/route";
import { POST as validarLote } from "@/app/api/jornada/validar-lote/route";
import { POST as requestPasswordReset } from "@/app/api/password-reset/request/route";

const origin = "http://localhost:3000";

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

function mutationRequest(
  path: string,
  method: "PATCH" | "DELETE",
  data?: unknown,
) {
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

const cases: FunctionalRouteCase[] = [
  {
    route: "src/app/api/account/route.ts",
    expectedStatus: 200,
    persistence: "user.updateMany",
    run: async () => {
      mocks.overrides.set("user.updateMany", { count: 1 });
      const response = await patchAccount(
        new Request(`${origin}/api/account`, {
          method: "PATCH",
          headers: { "content-type": "application/json", origin },
          body: JSON.stringify({ name: "Nome atualizado" }),
        }),
      );
      expect(mocks.calls).toContain("auditLog.create");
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
    run: () =>
      getAdminUser(getRequest("/api/admin/users/test-resource-id"), {
        params: Promise.resolve({ id: "test-resource-id" }),
      }),
  },
  {
    route: "src/app/api/admin/users/route.ts",
    expectedStatus: 200,
    run: () => getAdminUsers(),
  },
  {
    route: "src/app/api/invitations/accept/route.ts",
    expectedStatus: 201,
    persistence: "user.create",
    run: async () => {
      mocks.overrides.set("userInvitation.findUnique", {
        id: "invite-id",
        tenantId: "test-tenant-id",
        email: "invited@example.test",
        name: "Usuario Convidado",
        role: "OPERATOR",
        purpose: "INVITATION",
        acceptedAt: null,
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      });
      mocks.overrides.set("user.findUnique", null);
      mocks.overrides.set("userInvitation.updateMany", { count: 1 });
      const response = await acceptInvitation(
        jsonRequest("/api/invitations/accept", {
          token: "a".repeat(48),
          password: "StrongPassword!123",
        }),
      );
      expect(mocks.queryRaw).toHaveBeenCalledWith(
        expect.arrayContaining([
          'SELECT "id" FROM "User" WHERE "email" = ',
          " FOR UPDATE",
        ]),
        "invited@example.test",
      );
      expect(mocks.calls).toEqual([
        "userInvitation.findUnique",
        "BEGIN",
        "$queryRaw",
        "user.findUnique",
        "userInvitation.updateMany",
        "user.create",
        "userInvitation.updateMany",
        "auditLog.create",
        "COMMIT",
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
    persistence: "codigoJornada.create",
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
    persistence: "codigoJornada.update",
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
    persistence: "codigoJornada.delete",
    run: () =>
      deleteCodigo(
        mutationRequest("/api/jornada/codigos/test-resource-id", "DELETE"),
        { params: Promise.resolve({ id: "test-resource-id" }) },
      ),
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
    persistence: "jornadaException.update",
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
    persistence: "jornadaException.create",
    run: () => {
      mocks.overrides.set("jornadaException.findFirst", null);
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
    persistence: "jornadaException.update",
    run: () =>
      deleteExcecao(
        mutationRequest("/api/jornada/excecoes/test-resource-id", "DELETE"),
        { params: Promise.resolve({ id: "test-resource-id" }) },
      ),
  },
  {
    route: "src/app/api/jornada/excecoes/route.ts",
    expectedStatus: 200,
    run: () =>
      getExcecoes(getRequest("/api/jornada/excecoes")),
  },
  {
    route: "src/app/api/jornada/historico/exportar/route.ts",
    expectedStatus: 200,
    run: () => {
      mocks.overrides.set("jornadaValidation.findMany", [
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
    persistence: "jornadaRule.create",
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
    persistence: "jornadaRule.update",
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
    persistence: "jornadaRule.update",
    run: () =>
      deleteRegra(
        mutationRequest("/api/jornada/regras/test-resource-id", "DELETE"),
        { params: Promise.resolve({ id: "test-resource-id" }) },
      ),
  },
  {
    route: "src/app/api/jornada/regras/route.ts",
    expectedStatus: 200,
    run: () => getRegras(),
  },
  {
    route: "src/app/api/jornada/validar/route.ts",
    expectedStatus: 200,
    persistence: "jornadaValidation.create",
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
      mocks.overrides.set("user.findUnique", null);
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
    mocks.overrides.clear();
    mocks.queryRaw.mockClear();
    delete process.env.JORNADA_EXCEL_API_KEY;
    delete process.env.RESEND_API_KEY;
    delete process.env.RESEND_FROM_EMAIL;
  });
  afterEach(() => vi.unstubAllEnvs());

  it("imports a multipart CSV and returns its real parser counts", async () => {
    const form = new FormData();
    form.set("file", new File(["Código;Horários\n3;13:00 19:00\n"], "codigos.csv", { type: "text/csv" }));
    const response = await importCodigos(new Request("http://localhost:3000/api/jornada/codigos/import", {
      method: "POST",
      body: form,
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ totalLido: 2, importados: 1, ignorados: 1, repetidos: 0, conflitantes: 0, erros: [] });
  });

  it("rejects an invalid batch workbook before querying rules", async () => {
    const form = new FormData();
    form.set("file", new File(["not a workbook"], "jornadas.xlsx"));
    const response = await validarLote(new Request(`${origin}/api/jornada/validar-lote`, {
      method: "POST",
      headers: { origin },
      body: form,
    }));

    expect(response.status).toBe(400);
    expect(mocks.calls).not.toContain("jornadaRule.findMany");
  });

  it("preserves the JSON reader's error response", async () => {
    const response = await importCodigos(new Request("http://localhost:3000/api/jornada/codigos/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "INVALID_JSON" } });
  });

  it("persists both days together and reuses the pair after a lost response", async () => {
    const insert = vi.fn().mockResolvedValueOnce({ count: 2 }).mockResolvedValueOnce({ count: 0 });
    mocks.overrides.set("jornadaValidation.createMany", insert);
    const send = () => validarJornada(jsonRequest("/api/jornada/validar", {
      modo: "interjornada", horarios: "08:00 12:00", horarios2: "09:00 13:00",
      requestId: "7b1f58cb-7d04-43bf-a2fa-245821a9c095",
    }));
    const first = await (await send()).json();
    const second = await (await send()).json();
    expect(first.ids).toHaveLength(2);
    for (const id of first.ids) expect(id).toMatch(/^c[0-9a-f]{24}$/);
    expect(first.ids[0]).not.toEqual(first.ids[1]);
    expect(first.ids).toEqual(second.ids);
    expect(insert).toHaveBeenCalledWith({ data: [
      expect.objectContaining({ id: first.ids[0], userId: "test-admin-id", horariosOriginal: "08:00 12:00" }),
      expect.objectContaining({ id: first.ids[1], userId: "test-admin-id", horariosOriginal: "09:00 13:00" }),
    ], skipDuplicates: true });
  });
  it("does not recreate a deliberately deleted half of an existing pair", async () => {
    mocks.overrides.set("jornadaValidation.createMany", { count: 1 });
    const response = await validarJornada(jsonRequest("/api/jornada/validar", {
      modo: "sabado-combinado", horarios: "08:00 12:00", horarios2: "09:00 13:00",
    }));
    expect(response.status).toBe(409);
    expect(mocks.calls.slice(-3)).toEqual(["BEGIN", "jornadaValidation.createMany", "ROLLBACK"]);
  });
  for (const scope of ["selected", "mine", "all"]) {
    const remove = () => deleteHistorico(mutationRequest(
      "/api/jornada/historico?scope=" + scope, "DELETE", { ids: ["validation-1"] },
    ));
    it("deletes and audits history together: " + scope, async () => {
      mocks.overrides.set("jornadaValidation.deleteMany", { count: 1 });
      const response = await remove();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, deletedCount: 1 });
      expect(mocks.calls).toEqual(["BEGIN", "jornadaValidation.deleteMany", "auditLog.create", "COMMIT"]);
    });
    it("rolls back history on audit failure: " + scope, async () => {
      mocks.overrides.set("auditLog.create", () => { throw new Error("audit unavailable"); });
      await expect(remove()).rejects.toThrow("audit unavailable");
      expect(mocks.calls).toEqual(["BEGIN", "jornadaValidation.deleteMany", "auditLog.create", "ROLLBACK"]);
    });
  }
  for (const routeCase of cases) {
    if (/^(codigoJornada|jornadaRule|jornadaException)\.(create|update|delete)$/.test(routeCase.persistence ?? "")) {
      it("aborts the change when audit fails: " + routeCase.route, async () => {
        mocks.overrides.set("auditLog.create", () => { throw new Error("audit unavailable"); });
        await Promise.resolve(routeCase.run()).then(response => expect(response.ok).toBe(false),
          error => expect(error.message).toBe("audit unavailable"));
        expect(mocks.calls.slice(-4)).toEqual(["BEGIN", routeCase.persistence, "auditLog.create", "ROLLBACK"]);
      });
    }
    it(`route-success: ${routeCase.route}`, async () => {
      const response = await routeCase.run();

      expect(response.status).toBe(routeCase.expectedStatus);
      if (routeCase.persistence) {
        const persistence = routeCase.persistence;
        expect(
          mocks.calls.some((call) => call.startsWith(persistence)),
        ).toBe(true);
      }
    });
  }
});
