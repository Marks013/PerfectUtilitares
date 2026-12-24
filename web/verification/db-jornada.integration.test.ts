/**
 * Jornada e códigos contra o banco real. As expectativas são literais: foram
 * registradas com o Prisma 7 e devem continuar iguais com o Prisma 8.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { disposableDatabaseUrl, jsonRequest, openSql } from "./db-test-support";

const state = vi.hoisted(() => ({
  actor: { id: "j-admin", role: "ADMIN", status: "ACTIVE", tenantId: "j-tenant" },
  afterCallbacks: [] as (() => Promise<void>)[],
  pdfEntries: [] as unknown[],
}));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { ...state.actor } })) }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
// O disco livre da máquina de teste não faz parte do que se confere aqui.
vi.mock("@/lib/api/resource-capacity", () => ({ requireResourceCapacity: vi.fn(async () => null) }));
vi.mock("next/server", async importOriginal => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (callback: () => Promise<void>) => state.afterCallbacks.push(callback),
}));
vi.mock("@/lib/jornada/pdf", () => ({
  generateJornadaHistoryPdf: vi.fn(async (entries: unknown[]) => {
    state.pdfEntries = entries;
    return Buffer.from("%PDF-test");
  }),
}));

import CodigosPage from "@/app/(app)/jornada/codigos/page";
import HistoricoPage from "@/app/(app)/jornada/historico/page";
import RegrasPage from "@/app/(app)/jornada/regras/page";
import * as codigoRoute from "@/app/api/jornada/codigos/[id]/route";
import { POST as importCodes } from "@/app/api/jornada/codigos/import/route";
import * as codigosRoute from "@/app/api/jornada/codigos/route";
import * as exceptionRoute from "@/app/api/jornada/excecoes/[id]/route";
import * as exceptionsRoute from "@/app/api/jornada/excecoes/route";
import { POST as exportHistory } from "@/app/api/jornada/historico/exportar/route";
import * as historyRoute from "@/app/api/jornada/historico/route";
import * as ruleRoute from "@/app/api/jornada/regras/[id]/route";
import * as rulesRoute from "@/app/api/jornada/regras/route";
import { POST as validate } from "@/app/api/jornada/validar/route";
import { cuidV1 } from "@/lib/cuid-v1";

const TENANT = "j-tenant";
const ADMIN = { id: "j-admin", role: "ADMIN", status: "ACTIVE", tenantId: TENANT };
const OPERATOR = { id: "j-operator", role: "OPERATOR", status: "ACTIVE", tenantId: TENANT };
let sql: Awaited<ReturnType<typeof openSql>>;

const ORIGIN = "http://localhost:3002";
function request(path: string, method: string, body?: unknown) {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { Origin: ORIGIN, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const limits = () => sql.rows(`DELETE FROM "ApiRateLimitBucket"`);

/** Procura, na árvore devolvida por uma página, o elemento que recebe a propriedade. */
function findProps(node: unknown, key: string): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findProps(child, key);
      if (found) return found;
    }
    return undefined;
  }
  const props = (node as { props?: Record<string, unknown> } | null)?.props;
  if (!props) return undefined;
  return key in props ? props : findProps(props.children, key);
}

async function cleanUp() {
  await sql.rows(`DELETE FROM "AuditLog" WHERE "userId" IN ('j-admin', 'j-operator')`);
  await sql.rows(`DELETE FROM "JornadaValidation"`);
  await sql.rows(`DELETE FROM "JornadaException"`);
  await sql.rows(`DELETE FROM "JornadaRule"`);
  await sql.rows(`DELETE FROM "CodigoJornada"`);
  await sql.rows(`DELETE FROM "UserUsageDaily" WHERE "userId" IN ('j-admin', 'j-operator')`);
  await sql.rows(`DELETE FROM "User" WHERE "id" IN ('j-admin', 'j-operator')`);
  await sql.rows(`DELETE FROM "Tenant" WHERE "id" = $1`, [TENANT]);
  await limits();
}

beforeAll(async () => {
  disposableDatabaseUrl();
  sql = await openSql();
  await cleanUp();
  await sql.rows(`INSERT INTO "Tenant" ("id", "name", "slug", "updatedAt") VALUES ($1, 'Jornada', 'jornada-db', now())`, [TENANT]);
  await sql.rows(
    `INSERT INTO "User" ("id", "tenantId", "email", "name", "passwordHash", "role", "updatedAt")
     VALUES ('j-admin', $1, 'admin@jornada.invalid', 'Admin', 'x', 'ADMIN', now()),
            ('j-operator', $1, 'operador@jornada.invalid', 'Operador', 'x', 'OPERATOR', now())`,
    [TENANT],
  );
});

afterAll(async () => {
  await cleanUp();
  await sql.close();
});

describe("importação de códigos", () => {
  const importRequest = (rows: unknown) => importCodes(jsonRequest("/api/jornada/codigos/import", rows));
  const stored = () =>
    sql.rows(`SELECT "codigo", "horariosOriginal", "horariosNormalizado", "origem"::text AS origem, "linha" FROM "CodigoJornada" ORDER BY "codigo"`);
  const clock = (index: number) => {
    const time = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
    return `${time(480 + index)} ${time(720 + index)}`;
  };

  it("insere os horários novos e atualiza o existente sem trocar o registro", async () => {
    state.actor = ADMIN;
    await sql.rows(
      `INSERT INTO "CodigoJornada" ("id", "codigo", "horariosOriginal", "horariosNormalizado", "origem", "createdAt", "updatedAt")
       VALUES ('j-existing-code', '0999', 'antigo', '06:00 10:00 12:00 15:20', 'MANUAL', '2020-01-01 10:00:00', '2020-01-01 10:00:00')`,
    );
    const response = await importRequest([
      ["1038", "06:00 10:00 12:00 15:20"],
      ["1040", "08:00 12:00"],
    ]);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchInlineSnapshot(`
      {
        "conflitantes": 0,
        "erros": [],
        "ignorados": 0,
        "importados": 2,
        "repetidos": 0,
        "totalLido": 2,
      }
    `);
    expect(await stored()).toMatchInlineSnapshot(`
      [
        {
          "codigo": "1038",
          "horariosNormalizado": "06:00 10:00 12:00 15:20",
          "horariosOriginal": "06:00 10:00 12:00 15:20",
          "linha": 1,
          "origem": "JSON",
        },
        {
          "codigo": "1040",
          "horariosNormalizado": "08:00 12:00",
          "horariosOriginal": "08:00 12:00",
          "linha": 2,
          "origem": "JSON",
        },
      ]
    `);
    const rows = await sql.rows<{ id: string; created: string; touched: boolean }>(
      `SELECT "id", "createdAt"::text AS created, "updatedAt" > '2021-01-01' AS touched FROM "CodigoJornada" ORDER BY "codigo"`,
    );
    expect(rows[0]).toEqual({ id: "j-existing-code", created: "2020-01-01 10:00:00", touched: true });
    expect(cuidV1().safeParse(rows[1]!.id).success).toBe(true);
    expect(await sql.rows(`SELECT "userId", "action", "entity", "entityId", "metadata" FROM "AuditLog" WHERE "action" = 'IMPORT'`)).toMatchInlineSnapshot(`
      [
        {
          "action": "IMPORT",
          "entity": "CodigoJornada",
          "entityId": null,
          "metadata": {
            "codigos": [
              "1038",
              "1040",
            ],
            "conflitantes": 0,
            "erros": 0,
            "importados": 2,
            "repetidos": 0,
          },
          "userId": "j-admin",
        },
      ]
    `);
  });

  it("grava mais de um lote e, se a auditoria falhar, não grava nada", async () => {
    state.actor = { ...ADMIN, id: "j-ghost" };
    const rows = Array.from({ length: 120 }, (_, index) => [String(2000 + index), clock(index)]);
    const failed = await importRequest(rows);
    expect(failed.status).toBe(500);
    expect(await sql.rows(`SELECT count(*)::int AS total FROM "CodigoJornada"`)).toEqual([{ total: 2 }]);

    state.actor = ADMIN;
    const response = await importRequest(rows);
    expect(await response.json()).toMatchObject({ totalLido: 120, importados: 120, erros: [] });
    // O primeiro horário do lote já existia: é atualizado, não duplicado.
    expect(await sql.rows(`SELECT count(*)::int AS total FROM "CodigoJornada"`)).toEqual([{ total: 121 }]);
    expect(await sql.rows(`SELECT "codigo" FROM "CodigoJornada" WHERE "horariosNormalizado" = $1`, [clock(0)])).toEqual([{ codigo: "2000" }]);
    await sql.rows(`DELETE FROM "CodigoJornada"`);
  });

  it("aceita importações concorrentes dos mesmos horários novos", async () => {
    state.actor = ADMIN;
    await limits();
    const rows = Array.from({ length: 60 }, (_, index) => [String(3000 + index), clock(index)]);
    const responses = await Promise.all([importRequest(rows), importRequest([...rows].reverse()), importRequest(rows)]);
    expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
    expect(await sql.rows(`SELECT count(*)::int AS total FROM "CodigoJornada"`)).toEqual([{ total: 60 }]);
    await sql.rows(`DELETE FROM "CodigoJornada"`);
  });
});

describe("cadastro de códigos", () => {
  const seed = async () => {
    await sql.rows(`DELETE FROM "CodigoJornada"`);
    await sql.rows(
      `INSERT INTO "CodigoJornada" ("id", "codigo", "horariosOriginal", "horariosNormalizado", "origem", "linha", "createdAt", "updatedAt")
       VALUES ('j-code-three', '3', '13:00 19:00', '13:00 19:00', 'MANUAL', NULL, '2026-01-01', '2026-01-03'),
              ('j-code-under', 'J_01', '07:00 11:00', '07:00 11:00', 'CSV', 4, '2026-01-01', '2026-01-02'),
              ('j-code-wild', 'JX01', '07:01 11:01', '07:01 11:01', 'CSV', 5, '2026-01-01', '2026-01-02'),
              ('j-code-lower', 'abc', '09:00 13:00', '09:00 13:00', 'XLSX', 6, '2026-01-01', '2026-01-01')`,
    );
  };
  const search = async (query: string) => (await codigosRoute.GET(request(`/api/jornada/codigos${query}`, "GET"))).json();

  it("pagina e busca sem tratar _ e % como curinga", async () => {
    state.actor = ADMIN;
    await seed();
    expect(await search("?q=J_01")).toMatchInlineSnapshot(`
      {
        "codigos": [
          {
            "codigo": "J_01",
            "horariosNormalizado": "07:00 11:00",
            "horariosOriginal": "07:00 11:00",
            "id": "j-code-under",
            "origem": "CSV",
          },
        ],
        "page": 1,
        "pageCount": 1,
        "total": 1,
      }
    `);
    expect(await search("?q=ABC&page=9")).toMatchInlineSnapshot(`
      {
        "codigos": [
          {
            "codigo": "abc",
            "horariosNormalizado": "09:00 13:00",
            "horariosOriginal": "09:00 13:00",
            "id": "j-code-lower",
            "origem": "XLSX",
          },
        ],
        "page": 1,
        "pageCount": 1,
        "total": 1,
      }
    `);
    expect(await search("?q=0003")).toMatchInlineSnapshot(`
      {
        "codigos": [
          {
            "codigo": "0003",
            "horariosNormalizado": "13:00 19:00",
            "horariosOriginal": "13:00 19:00",
            "id": "j-code-three",
            "origem": "MANUAL",
          },
        ],
        "page": 1,
        "pageCount": 1,
        "total": 1,
      }
    `);
    expect(await search("?q=07%3A0")).toMatchInlineSnapshot(`
      {
        "codigos": [
          {
            "codigo": "JX01",
            "horariosNormalizado": "07:01 11:01",
            "horariosOriginal": "07:01 11:01",
            "id": "j-code-wild",
            "origem": "CSV",
          },
          {
            "codigo": "J_01",
            "horariosNormalizado": "07:00 11:00",
            "horariosOriginal": "07:00 11:00",
            "id": "j-code-under",
            "origem": "CSV",
          },
        ],
        "page": 1,
        "pageCount": 1,
        "total": 2,
      }
    `);
    expect(await search("?q=%25")).toMatchInlineSnapshot(`
      {
        "codigos": [],
        "page": 1,
        "pageCount": 1,
        "total": 0,
      }
    `);
    expect(await search("?page=2")).toMatchObject({ page: 1, pageCount: 1, total: 4 });
    expect(((await search("")) as { id: string }[]).map(row => row.id)[0]).toBe("j-code-three");
    const page = findProps(await CodigosPage(), "initialPage")!.initialPage as { codigos: { id: string }[] };
    expect(page.codigos.map(row => row.id)).toEqual(["j-code-three", "j-code-wild", "j-code-under", "j-code-lower"]);
  });

  it("lê, altera e exclui com auditoria, 404 e 409", async () => {
    state.actor = ADMIN;
    await seed();
    await limits();
    const found = await codigoRoute.GET(request("/api/jornada/codigos/j-code-three", "GET"), context("j-code-three"));
    expect(await found.json()).toMatchObject({ id: "j-code-three", codigo: "0003", linha: null, createdAt: "2026-01-01T00:00:00.000Z" });

    const body = { codigo: "0555", horariosOriginal: "07:02 11:02" };
    const changed = await codigoRoute.PATCH(request("/api/jornada/codigos/j-code-under", "PATCH", body), context("j-code-under"));
    expect(changed.status).toBe(200);
    const changedBody = await changed.json();
    expect(changedBody).toMatchObject({ id: "j-code-under", ...body, horariosNormalizado: "07:02 11:02", origem: "MANUAL", linha: null });
    expect(changedBody.updatedAt > "2026-01-02T00:00:00.000Z").toBe(true);

    const duplicate = { codigo: "0556", horariosOriginal: "13:00 19:00" };
    const conflict = await codigoRoute.PATCH(request("/api/jornada/codigos/j-code-under", "PATCH", duplicate), context("j-code-under"));
    expect([conflict.status, (await conflict.json()).error.code]).toEqual([409, "CODIGO_HORARIO_EXISTS"]);

    const missing = await codigoRoute.PATCH(request("/api/jornada/codigos/j-missing-1", "PATCH", body), context("j-missing-1"));
    expect([missing.status, (await missing.json()).error.code]).toEqual([404, "CODIGO_NOT_FOUND"]);

    const removed = await codigoRoute.DELETE(request("/api/jornada/codigos/j-code-wild", "DELETE"), context("j-code-wild"));
    expect(await removed.json()).toEqual({ id: "j-code-wild" });
    const again = await codigoRoute.DELETE(request("/api/jornada/codigos/j-code-wild", "DELETE"), context("j-code-wild"));
    expect(again.status).toBe(404);
    expect(
      await sql.rows(`SELECT "action", "entityId", "metadata" FROM "AuditLog" WHERE "entity" = 'CodigoJornada' AND "entityId" LIKE 'j-code-%' ORDER BY "action"`),
    ).toMatchInlineSnapshot(`
      [
        {
          "action": "DELETE",
          "entityId": "j-code-wild",
          "metadata": {
            "codigo": "JX01",
            "horariosNormalizado": "07:01 11:01",
          },
        },
        {
          "action": "UPDATE",
          "entityId": "j-code-under",
          "metadata": {
            "codigo": "0555",
            "horariosNormalizado": "07:02 11:02",
            "horariosOriginal": "07:02 11:02",
          },
        },
      ]
    `);
  });
});

describe("exceções", () => {
  it("cria com o usuário, recusa duplicata, desativa e lista por escopo", async () => {
    state.actor = ADMIN;
    await limits();
    const body = { userId: "j-operator", nome: "Turno especial", horarios: "08:00 12:00", sabadoHorarios: "" };
    const created = await exceptionsRoute.POST(request("/api/jornada/excecoes", "POST", body));
    expect(created.status).toBe(201);
    const exception = await created.json();
    const shape = {
      userId: "j-operator",
      user: { name: "Operador", email: "operador@jornada.invalid" },
      nome: "Turno especial",
      horariosOriginal: "08:00 12:00",
      horariosNormalizado: "08:00 12:00",
      sabadoOriginal: null,
      sabadoNormalizado: null,
      active: true,
    };
    expect(exception).toEqual({ ...shape, id: expect.any(String), createdAt: expect.any(String), updatedAt: expect.any(String) });
    expect((await exceptionsRoute.POST(request("/api/jornada/excecoes", "POST", body))).status).toBe(409);
    const unknown = await exceptionsRoute.POST(request("/api/jornada/excecoes", "POST", { ...body, userId: "j-nobody-1" }));
    expect(unknown.status).toBe(404);
    const withSaturday = await exceptionsRoute.POST(request("/api/jornada/excecoes", "POST", { ...body, sabadoHorarios: "08:00 11:00" }));
    expect(withSaturday.status).toBe(201);

    const off = await exceptionRoute.DELETE(request(`/api/jornada/excecoes/${exception.id}`, "DELETE"), context(exception.id));
    expect(await off.json()).toMatchObject({ ...shape, id: exception.id, active: false });
    const all = await (await exceptionsRoute.GET(request("/api/jornada/excecoes", "GET"))).json();
    expect(all.map((row: { active: boolean }) => row.active)).toEqual([true, false]);

    state.actor = OPERATOR;
    const mine = await (await exceptionsRoute.GET(request("/api/jornada/excecoes?scope=mine", "GET"))).json();
    expect(mine).toEqual([{ id: expect.any(String), horariosNormalizado: "08:00 12:00", sabadoNormalizado: "08:00 11:00", active: true }]);

    state.actor = ADMIN;
    const on = await exceptionRoute.PATCH(request(`/api/jornada/excecoes/${exception.id}`, "PATCH", { active: true }), context(exception.id));
    expect(await on.json()).toMatchObject({ active: true, user: shape.user });
    const missing = await exceptionRoute.PATCH(request("/api/jornada/excecoes/j-missing-1", "PATCH", { active: true }), context("j-missing-1"));
    expect(missing.status).toBe(404);
    expect((await exceptionRoute.DELETE(request("/api/jornada/excecoes/j-missing-1", "DELETE"), context("j-missing-1"))).status).toBe(404);
    expect(await sql.rows(`SELECT "action", count(*)::int AS total FROM "AuditLog" WHERE "entity" = 'JornadaException' GROUP BY "action" ORDER BY 1`)).toEqual([
      { action: "CREATE", total: 2 },
      { action: "DEACTIVATE", total: 1 },
      { action: "UPDATE", total: 1 },
    ]);
  });
});

describe("regras", () => {
  const rule = {
    nome: "Regra 4h",
    duracaoMinutos: 240,
    horasSemanais: 24,
    horasMensais: 120,
    intervaloMin: 0,
    intervaloMax: 0,
    limitePeriodoMinutos: 240,
    diasValidos: ["util", "sabado"],
    active: true,
  };

  it("cria, recusa nome repetido, desfaz a alteração incoerente e lê lista nula como vazia", async () => {
    state.actor = ADMIN;
    await limits();
    const created = await rulesRoute.POST(request("/api/jornada/regras", "POST", rule));
    expect(created.status).toBe(201);
    const first = await created.json();
    expect(first).toEqual({ ...rule, id: expect.any(String), createdAt: expect.any(String), updatedAt: expect.any(String) });
    const repeated = await rulesRoute.POST(request("/api/jornada/regras", "POST", rule));
    expect([repeated.status, (await repeated.json()).error.code]).toEqual([409, "RULE_NAME_EXISTS"]);

    await sql.rows(
      `INSERT INTO "JornadaRule" ("id", "nome", "duracaoMinutos", "horasSemanais", "horasMensais", "intervaloMin", "intervaloMax", "diasValidos", "active", "updatedAt")
       VALUES ('j-rule-null', 'Sem dias', 100, 10, 50, 0, 0, NULL, false, now())`,
    );
    const list = await (await rulesRoute.GET()).json();
    expect(list.map((item: { nome: string; diasValidos: string[] }) => [item.nome, item.diasValidos])).toEqual([
      ["Regra 4h", ["util", "sabado"]],
      ["Sem dias", []],
    ]);
    const one = await ruleRoute.GET(request("/api/jornada/regras/j-rule-null", "GET"), context("j-rule-null"));
    expect(await one.json()).toMatchObject({ diasValidos: [], limitePeriodoMinutos: 240 });
    const pageTree = await RegrasPage();
    expect((findProps(pageTree, "initialRules")!.initialRules as { diasValidos: string[] }[]).map(item => item.diasValidos)).toEqual([["util", "sabado"], []]);
    // A tela lista todos os usuários do banco, e a CI já tem os da semente.
    expect((findProps(pageTree, "users")!.users as { id: string }[]).filter(user => user.id.startsWith("j-"))).toEqual([
      { id: "j-admin", name: "Admin", email: "admin@jornada.invalid" },
      { id: "j-operator", name: "Operador", email: "operador@jornada.invalid" },
    ]);
    expect((findProps(pageTree, "initialExceptions")!.initialExceptions as unknown[])[0]).toMatchObject({ user: { name: "Operador" } });

    const patch = (id: string, body: unknown) => ruleRoute.PATCH(request(`/api/jornada/regras/${id}`, "PATCH", body), context(id));
    const inconsistent = await patch(first.id, { horasSemanais: 30 });
    expect([inconsistent.status, (await inconsistent.json()).error.code]).toEqual([400, "VALIDATION_ERROR"]);
    expect(await sql.rows(`SELECT "horasSemanais" AS h FROM "JornadaRule" WHERE "id" = $1`, [first.id])).toEqual([{ h: 24 }]);
    const renamed = await patch("j-rule-null", { nome: "Ainda sem dias" });
    expect(await renamed.json()).toMatchObject({ nome: "Ainda sem dias", diasValidos: [], active: false });
    expect((await patch("j-rule-null", { nome: "Regra 4h" })).status).toBe(409);
    expect((await patch("j-missing-1", { nome: "Outra" })).status).toBe(404);
    const removed = await ruleRoute.DELETE(request(`/api/jornada/regras/${first.id}`, "DELETE"), context(first.id));
    expect(await removed.json()).toMatchObject({ active: false, diasValidos: ["util", "sabado"] });
    expect((await ruleRoute.DELETE(request("/api/jornada/regras/j-missing-1", "DELETE"), context("j-missing-1"))).status).toBe(404);
    expect((await ruleRoute.GET(request("/api/jornada/regras/j-missing-1", "GET"), context("j-missing-1"))).status).toBe(404);
    await sql.rows(`UPDATE "JornadaRule" SET "active" = true`);
  });
});

describe("validação e histórico", () => {
  const post = (body: unknown) => validate(request("/api/jornada/validar", "POST", body));
  const pair = { requestId: "5f0c1b7e-6f53-4c3e-9a55-0d3a1c2b4e6f", modo: "interjornada", horarios: "08:00 12:00", horarios2: "09:00 13:00" };
  const count = async () => (await sql.rows<{ total: number }>(`SELECT count(*)::int AS total FROM "JornadaValidation"`))[0]!.total;

  it("grava a validação simples e o par uma única vez", async () => {
    state.actor = OPERATOR;
    await limits();
    await sql.rows(`DELETE FROM "CodigoJornada"`);
    await sql.rows(
      `INSERT INTO "CodigoJornada" ("id", "codigo", "horariosOriginal", "horariosNormalizado", "updatedAt")
       VALUES ('j-code-valid', '7', '08:00 12:00', '08:00 12:00', now())`,
    );
    const single = await (await post({ horarios: "08:00 12:00" })).json();
    expect(single).toMatchObject({ valido: true, codigo: "0007", savedToHistory: true });
    expect(cuidV1().safeParse(single.id).success).toBe(true);

    const first = await (await post(pair)).json();
    expect(first.ids).toHaveLength(2);
    const replay = await (await post(pair)).json();
    expect(replay.ids).toEqual(first.ids);
    expect(await count()).toBe(3);
    await sql.rows(`DELETE FROM "JornadaValidation" WHERE "id" = $1`, [first.ids[1]]);
    const partial = await post(pair);
    expect([partial.status, (await partial.json()).error.code]).toEqual([409, "HISTORY_CHANGED"]);
    expect(await count()).toBe(2);
    expect(
      await sql.rows(
        `SELECT "userId", "horariosOriginal", "horariosNormalizado", "valido", "duracaoCalculada", "tipoDia", "codigo", "horasSemanais", "horasMensais", "intervalo"
         FROM "JornadaValidation" WHERE "id" = $1`,
        [single.id],
      ),
    ).toMatchInlineSnapshot(`
      [
        {
          "codigo": "0007",
          "duracaoCalculada": "04:00",
          "horariosNormalizado": "08:00 12:00",
          "horariosOriginal": "08:00 12:00",
          "horasMensais": null,
          "horasSemanais": null,
          "intervalo": null,
          "tipoDia": "util",
          "userId": "j-operator",
          "valido": true,
        },
      ]
    `);
  });

  const seedHistory = async () => {
    await sql.rows(`DELETE FROM "JornadaValidation"`);
    await sql.rows(
      `INSERT INTO "JornadaValidation" ("id", "userId", "horariosOriginal", "horariosNormalizado", "valido", "mensagem", "tipoDia", "codigo", "createdAt")
       SELECT id, "userId", h, h, valido, mensagem, 'util', codigo, (now() AT TIME ZONE 'UTC') - age::interval
       FROM (VALUES
         ('chistoryadmin00000000001', 'j-admin', '08:00 12:00', true, 'Jornada Válida', 'AB7', '1 day'),
         ('chistoryoperator00000002', 'j-operator', '09:00 13:00', true, 'ok', NULL, '2 days'),
         ('chistoryoperator00000003', 'j-operator', '10:00 14:00', false, 'Intervalo curto', NULL, '3 days'),
         ('chistoryanonymous0000004', NULL, '11:00 15:00', true, 'ok', NULL, '4 days'),
         ('chistoryexpired000000005', 'j-operator', '12:00 16:00', true, 'ok', NULL, '31 days')
       ) AS seed(id, "userId", h, valido, mensagem, codigo, age)`,
    );
  };
  const history = async (query: string) => (await historyRoute.GET(request(`/api/jornada/historico${query}`, "GET"))).json();
  const ids = (rows: { id: string }[]) => rows.map(row => Number(row.id.slice(-2)));

  it("lista por escopo em ordem decrescente, filtra na tela e limpa os vencidos", async () => {
    state.actor = OPERATOR;
    await limits();
    await seedHistory();
    const mine = await history("");
    expect(ids(mine)).toEqual([2, 3]);
    expect(mine[0]).toMatchObject({ userId: "j-operator", user: { name: "Operador", email: "operador@jornada.invalid" }, codigo: null, horasSemanais: null });
    expect(Object.keys(mine[0]).sort()).toMatchInlineSnapshot(`
      [
        "codigo",
        "createdAt",
        "duracaoCalculada",
        "horariosNormalizado",
        "horariosOriginal",
        "horasMensais",
        "horasSemanais",
        "id",
        "intervalo",
        "mensagem",
        "tipoDia",
        "user",
        "userId",
        "valido",
      ]
    `);
    expect(state.afterCallbacks).toHaveLength(1);
    await state.afterCallbacks[0]!();
    expect(await sql.rows(`SELECT count(*)::int AS total FROM "JornadaValidation"`)).toEqual([{ total: 4 }]);

    state.actor = ADMIN;
    const everything = await history("?scope=all");
    expect(ids(everything)).toEqual([1, 2, 3, 4]);
    expect(everything[3].user).toBeNull();

    const screen = async (params: Record<string, string>) => {
      const tree = await HistoricoPage({ searchParams: Promise.resolve(params) });
      const items = findProps(tree, "items")!.items as { id: string }[];
      const total = renderText(tree).match(/Exibindo (\d+) de (\d+)/)!.slice(1).map(Number);
      return [ids(items), total];
    };
    expect(await screen({})).toEqual([[1, 2, 3, 4], [4, 4]]);
    expect(await screen({ status: "invalidas" })).toEqual([[3], [1, 1]]);
    expect(await screen({ status: "validas", q: "válida" })).toEqual([[1], [1, 1]]);
    expect(await screen({ q: "ab7" })).toEqual([[1], [1, 1]]);
    expect(await screen({ q: "10:00" })).toEqual([[3], [1, 1]]);
    expect(await screen({ status: "invalidas", q: "ok" })).toEqual([[], [0, 0]]);
  });

  it("exporta só o que é visível e audita na ordem decrescente", async () => {
    await limits();
    await seedHistory();
    const exportIds = (selected: string[]) =>
      exportHistory(request("/api/jornada/historico/exportar", "POST", { entries: [{ ids: selected, nome: "Pessoa", dataAlteracao: "2026-12-01" }] }));
    state.actor = OPERATOR;
    expect((await exportIds(["chistoryadmin00000000001"])).status).toBe(404);
    expect((await exportIds(["chistoryoperator00000002", "chistoryoperator00000003"])).status).toBe(400);
    expect((await exportIds(["chistoryexpired000000005"])).status).toBe(404);
    state.actor = ADMIN;
    expect((await exportIds(["chistoryoperator00000002", "chistoryadmin00000000001"])).status).toBe(200);
    expect(state.pdfEntries).toEqual([
      expect.objectContaining({
        records: [
          expect.objectContaining({ id: "chistoryoperator00000002", user: { name: "Operador", email: "operador@jornada.invalid" } }),
          expect.objectContaining({ id: "chistoryadmin00000000001", codigo: "AB7", createdAt: expect.any(Date) }),
        ],
      }),
    ]);
    expect(await sql.rows(`SELECT "metadata" FROM "AuditLog" WHERE "action" = 'JORNADA_HISTORY_PDF_EXPORTED'`)).toEqual([
      { metadata: { count: 2, pessoas: 1, ids: ["chistoryadmin00000000001", "chistoryoperator00000002"] } },
    ]);
  });

  it("exclui selecionados, próprios e todos com a contagem, e desfaz se a auditoria falhar", async () => {
    await limits();
    await seedHistory();
    const remove = async (query: string, body?: unknown) => (await historyRoute.DELETE(request(`/api/jornada/historico${query}`, "DELETE", body))).json();
    state.actor = OPERATOR;
    const selected = { ids: ["chistoryoperator00000002", "chistoryadmin00000000001", "chistorymissing000000009"] };
    expect(await remove("?scope=selected", selected)).toEqual({ ok: true, deletedCount: 1 });
    expect(await remove("")).toEqual({ ok: true, deletedCount: 2 });
    expect(await remove("")).toEqual({ ok: true, deletedCount: 0 });
    state.actor = { ...ADMIN, id: "j-ghost" };
    await expect(remove("?scope=all")).rejects.toThrow();
    expect(await sql.rows(`SELECT count(*)::int AS total FROM "JornadaValidation"`)).toEqual([{ total: 2 }]);
    state.actor = ADMIN;
    expect(await remove("?scope=all")).toEqual({ ok: true, deletedCount: 2 });
    expect(
      await sql.rows(`SELECT "userId", "action", "entityId", "metadata" FROM "AuditLog" WHERE "action" LIKE 'DELETE\\_%' ORDER BY "createdAt", "action"`),
    ).toMatchInlineSnapshot(`
      [
        {
          "action": "DELETE_SELECTED",
          "entityId": "j-operator",
          "metadata": {
            "deletedCount": 1,
            "requestedCount": 3,
          },
          "userId": "j-operator",
        },
        {
          "action": "DELETE_OWN",
          "entityId": "j-operator",
          "metadata": {
            "deletedCount": 2,
          },
          "userId": "j-operator",
        },
        {
          "action": "DELETE_OWN",
          "entityId": "j-operator",
          "metadata": {
            "deletedCount": 0,
          },
          "userId": "j-operator",
        },
        {
          "action": "DELETE_ALL",
          "entityId": null,
          "metadata": {
            "deletedCount": 2,
          },
          "userId": "j-admin",
        },
      ]
    `);
  });
});

function renderText(node: unknown): string {
  if (Array.isArray(node)) return node.map(renderText).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  return renderText((node as { props?: { children?: unknown } } | null)?.props?.children ?? []);
}
