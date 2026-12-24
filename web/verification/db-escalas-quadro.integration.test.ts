/**
 * Quadro e importações das Escalas contra o banco real: guardas de exclusão,
 * equipe importada, afastamentos, comparar-e-trocar da Base Global e filtros
 * JSON. As expectativas foram registradas com o Prisma 7.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { db, type Transaction } from "@/lib/db";
import { assertNoExternalPlanReferences, assertNoOperationalPlanData, assertPublishedPlanCanBeDeleted } from "@/lib/escalas/workspace/deletion-dependencies.server";
import { assertEscalaEmployeeRemovalAllowed } from "@/lib/escalas/workspace/employee-removal";
import { EscalaError } from "@/lib/escalas/errors";
import {
  loadLatestEscalaImportedTeam,
  persistEscalaImportedTeam,
  preserveLatestEscalaImportedTeamBeforeDelete,
} from "@/lib/escalas/imports/latest-imported-team";
import { assertNoPublishedAbsenceChanges } from "@/lib/escalas/roster/manual-absence";
import type { EscalaInput } from "@/lib/escalas/types";
import { withAbsencePropagation } from "@/lib/escalas/workforce/global-workforce-absence-propagation";
import { checkWorkforceWrite, workforceDraftInfo } from "@/lib/escalas/workforce/global-workforce-binding";
import { readKnownEmployeeSex } from "@/lib/escalas/workforce/global-workforce-known-sex";
import { ownReturnCorrection, returnTrail } from "@/lib/escalas/workforce/global-workforce-protected";
import { assertTransferredWorkDoesNotOverlap } from "@/lib/escalas/workforce/global-workforce-publication";
import { editEscalaWorkforce, importEscalaWorkforce, readEscalaWorkforceBranch } from "@/lib/escalas/workforce/global-workforce-service";
import { loadSnapshot, persistChange } from "@/lib/escalas/workforce/global-workforce-store";
import { prepareWithWorkforceClockRecovery } from "@/lib/escalas/workforce/workforce-clock-recovery.server";
import { openSql } from "./db-test-support";
import { advisoryLock, decemberInput, escalasTenant, expectToWaitForLock, insertWorkspace, seedTenant } from "./db-escalas-support";

const fixture = escalasTenant("escaquadro");
const uid = (name: string) => `${fixture.slug}-${name}`;
const { tenantId, adminId, admin } = fixture;
const executor = db;
const inTx = <T>(run: (tx: Transaction) => Promise<T>) => db.transaction(run);
let sql: Awaited<ReturnType<typeof openSql>>;

beforeAll(async () => {
  process.env.DEFAULT_TENANT_SLUG = fixture.slug;
  process.env.UNIMED_ACCESS_COOKIE_SECRET = "q".repeat(48);
  sql = await openSql();
  await seedTenant(sql, fixture);
});

afterAll(async () => {
  // As outras suítes leem tabelas globais e todas as revisões: nada deste arquivo pode sobrar.
  for (const table of ["EscalaRevision", "EscalaWorkspace", "EscalaWorkforce", "EscalaImportedTeam"])
    await sql.rows(`DELETE FROM "${table}" WHERE "tenantId" = $1`, [tenantId]);
  await sql.rows(`DELETE FROM "EscalaPayrollShiftReference" WHERE "code" BETWEEN 1470 AND 1472`);
  await sql.close();
});

/** Uma filial por cenário: os planejamentos não interferem entre si. */
function input(branchCode: string, patch: Partial<EscalaInput> = {}): EscalaInput {
  return { ...decemberInput(), branchCode, ...patch };
}
const work = (date: string, employeeId = "person") => ({ employeeId, date, kind: "WORK" as const, shiftId: "s" });
/** Outro período da filial, ainda aceito pela validação do planejamento. */
function week(branchCode: string, startDate: string, endDate: string, patch: Partial<EscalaInput> = {}) {
  const employees = decemberInput().employees.map(person => ({ ...person, history: [] }));
  return input(branchCode, { startDate, endDate, visibleMonth: undefined, employees, ...patch });
}
/** Planejamentos ilegíveis bloqueariam as conferências de toda a empresa nos cenários seguintes. */
async function unpublish(workspaceId: string) {
  await sql.rows(`UPDATE "EscalaWorkspace" SET "status" = 'DRAFT' WHERE "id" = $1`, [workspaceId]);
  await sql.rows(`UPDATE "EscalaRevision" SET "status" = 'DRAFT', "input" = '{}' WHERE "workspaceId" = $1`, [workspaceId]);
}

async function addRevision(workspaceId: string, revision: number, status: string, data: unknown) {
  await sql.rows(
    `INSERT INTO "EscalaRevision" ("id", "tenantId", "workspaceId", "revision", "status", "input", "createdById")
     VALUES ($1 || '-' || $3::int, $2, $1, $3::int, $4, $5, $6)`,
    [workspaceId, tenantId, revision, status, JSON.stringify(data), adminId],
  );
}

async function workspace(name: string, data: EscalaInput, status = "DRAFT", workforceState: unknown = null) {
  const id = uid(name);
  await insertWorkspace(sql, fixture, id, data);
  await sql.rows(`UPDATE "EscalaWorkspace" SET "status" = $2, "workforceState" = $3 WHERE "id" = $1`, [
    id,
    status,
    workforceState === null ? null : JSON.stringify(workforceState),
  ]);
  if (status !== "DRAFT") await sql.rows(`UPDATE "EscalaRevision" SET "status" = $2 WHERE "workspaceId" = $1`, [id, status]);
  return id;
}

async function audit(id: string, entity: string, action: string, entityId: string, metadata: unknown, createdAt = "2026-12-01 10:00:00") {
  await sql.rows(`INSERT INTO "AuditLog" ("id", "userId", "entity", "action", "entityId", "metadata", "createdAt") VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
    uid(id),
    adminId,
    entity,
    action,
    entityId,
    JSON.stringify(metadata),
    createdAt,
  ]);
}

const planOf = (id: string, data: EscalaInput) => ({ id, tenantId, branchCode: data.branchCode, startDate: data.startDate, endDate: data.endDate });

describe("guardas de exclusão", () => {
  it("encontra a origem de calendário e a realocação publicada pelos caminhos JSON", async () => {
    const data = input("11");
    const source = await workspace("ref-source", data);
    const holder = await workspace("ref-holder", input("12"));
    const check = () => inTx(tx => assertNoExternalPlanReferences(tx, planOf(source, data)));
    await expect(check()).resolves.toBeUndefined();

    const revision = `UPDATE "EscalaRevision" SET "input" = $2, "status" = $3 WHERE "workspaceId" = $1`;
    await sql.rows(revision, [holder, JSON.stringify({ planningCalendarSource: { workspaceId: source } }), "DRAFT"]);
    await expect(check()).rejects.toMatchObject({ code: "ESCALA_DELETE_DEPENDENCY", message: expect.stringContaining("origem do calendário") });
    const transfer = JSON.stringify({ trainingTransfers: [{ peerWorkspaceId: source, direction: "INBOUND" }] });
    await sql.rows(revision, [holder, transfer, "DRAFT"]);
    await expect(check()).resolves.toBeUndefined();
    await sql.rows(revision, [holder, transfer, "PUBLISHED"]);
    await expect(check()).rejects.toMatchObject({ message: expect.stringContaining("filial 12 (Synthetic) de 30/11/2026 a 03/01/2027") });
    await unpublish(holder);
  });

  it("considera horas de feriado e cálculo ainda ativo, sem deslocar o vencimento pelo fuso", async () => {
    const data = input("13");
    const id = await workspace("operational", data);
    const check = () => inTx(tx => assertNoOperationalPlanData(tx, planOf(id, data)));
    const solve = `INSERT INTO "EscalaSolveOperation" ("id", "tenantId", "workspaceId", "expectedRevision", "ownerKey", "state", "expiresAt", "updatedAt")
      VALUES (gen_random_uuid(), $1, $2, 1, $4, 'RUNNING', (now() AT TIME ZONE 'UTC') + $3::interval, now())`;
    await sql.rows(solve, [tenantId, id, "-1 hour", uid("expired")]);
    await expect(check()).resolves.toBeUndefined();
    await sql.rows(solve, [tenantId, id, "1 hour", uid("active")]);
    await expect(check()).rejects.toMatchObject({ code: "ESCALA_DELETE_SOLVE_ACTIVE" });

    const hours = `INSERT INTO "EscalaHolidayWorkHours" ("tenantId", "workspaceId", "revision", "employeeId", "date", "version", "category", "removed", "punches")
      VALUES ($1, $2, $3, 'person', '2026-12-25', 1, 'EMPLOYEE', $4, '{}')`;
    await sql.rows(hours, [tenantId, id, 1, false]);
    await expect(check()).rejects.toMatchObject({ code: "ESCALA_DELETE_HOLIDAY_HOURS", message: expect.stringContaining("25/12/2026") });
    await addRevision(id, 2, "PUBLISHED", data);
    await addRevision(id, 3, "DRAFT", data);
    await sql.rows(hours, [tenantId, id, 3, true]);
    await expect(check()).rejects.toMatchObject({ code: "ESCALA_DELETE_DEPENDENCY" });
  });

  it("percorre em páginas as publicações vizinhas que compartilham dias", async () => {
    const data = input("14", { assignments: [work("2026-12-10")] });
    const id = await workspace("published", data, "PUBLISHED");
    const check = () => inTx(tx => assertPublishedPlanCanBeDeleted(tx, planOf(id, data)));
    await expect(check()).resolves.toBeUndefined();
    const neighbor = week("14", "2027-01-04", "2027-01-10", { employees: [] });
    const other = await workspace("neighbor", neighbor, "PUBLISHED");
    // Mais de uma página (quatro por vez); só a última revisão compartilha um dia.
    for (let revision = 2; revision <= 8; revision += 1) await addRevision(other, revision, "PUBLISHED", neighbor);
    await expect(check()).resolves.toBeUndefined();
    const employees = [{ ...decemberInput().employees[0]!, planningHistory: [work("2026-12-10")] }];
    await addRevision(other, 9, "PUBLISHED", { ...neighbor, employees });
    await expect(check()).rejects.toMatchObject({ code: "ESCALA_DELETE_DEPENDENCY", message: expect.stringContaining("compartilha dias") });

    await addRevision(id, 2, "PUBLISHED", { trainingTransfers: [{ direction: "OUTBOUND", peerBranchCode: "99" }] });
    await expect(check()).rejects.toMatchObject({ message: expect.stringContaining("realocação com um planejamento da filial 99") });
    await unpublish(id);
    await unpublish(other);
  });

  it("protege a retirada de quem já tem dias publicados", async () => {
    const data = input("15");
    const id = await workspace("removal", data);
    const check = (revision: number) => inTx(tx => assertEscalaEmployeeRemovalAllowed(tx, tenantId, id, revision, data, "person"));
    await expect(check(2)).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
    await expect(check(1)).resolves.toBeUndefined();
    const peer = week("15", "2026-11-23", "2026-12-06", { assignments: [work("2026-12-01")] });
    await workspace("removal-peer", peer, "PUBLISHED");
    await expect(check(1)).rejects.toMatchObject({ message: expect.stringContaining("dias compartilhados") });
    await addRevision(id, 2, "PUBLISHED", { ...data, assignments: [work("2026-12-02")] });
    await expect(check(1)).rejects.toMatchObject({ message: expect.stringContaining("versão publicada") });
  });
});

describe("afastamento manual", () => {
  it("toma o bloqueio da publicação e só considera outros planejamentos publicados", async () => {
    const data = input("16", { assignments: [work("2026-12-10")] });
    const id = await workspace("absence", data);
    const peer = week("16", "2026-12-07", "2026-12-13", { assignments: [work("2026-12-10")] });
    const peerId = await workspace("absence-peer", peer);
    const edit = { input: data, changedDates: new Set(["2026-12-10"]), registration: "0001" };
    const check = () => inTx(tx => assertNoPublishedAbsenceChanges(tx, tenantId, id, data, edit));
    const lock = advisoryLock(`escalas-publication:${JSON.stringify([tenantId, "16"])}`);
    await expect(expectToWaitForLock(lock, check)).resolves.toBeUndefined();
    await sql.rows(`UPDATE "EscalaWorkspace" SET "status" = 'PUBLISHED' WHERE "id" = $1`, [peerId]);
    await sql.rows(`UPDATE "EscalaRevision" SET "status" = 'PUBLISHED' WHERE "workspaceId" = $1`, [peerId]);
    await expect(check()).rejects.toMatchObject({ code: "ESCALA_ABSENCE_CONFLICT" });
  });
});

describe("última equipe importada", () => {
  const source = (revision: number, data: EscalaInput, workspaceId: string) => ({
    tenantId,
    workspaceId,
    revision,
    startDate: data.startDate,
    endDate: data.endDate,
    input: data,
  });

  it("insere e depois substitui pela chave empresa e filial", async () => {
    const data = input("17");
    await inTx(tx => persistEscalaImportedTeam(tx, source(1, data, "first")));
    await inTx(tx => persistEscalaImportedTeam(tx, source(2, data, "second")));
    expect(await sql.rows(`SELECT "sourceWorkspaceId", "sourceRevision" FROM "EscalaImportedTeam" WHERE "tenantId" = $1`, [tenantId])).toEqual([
      { sourceWorkspaceId: "second", sourceRevision: 2 },
    ]);
    const loaded = await inTx(tx => loadLatestEscalaImportedTeam(tx, tenantId, data));
    expect(loaded).toMatchObject({ workspaceId: "second", revision: 2 });
    expect(loaded?.input.employees.map(person => person.registration)).toEqual(["0001"]);
  });

  it("recupera a importação antiga pela auditoria mais recente antes da exclusão", async () => {
    const data = input("18");
    const id = await workspace("legacy", data);
    const metadata = (revision: number) => ({
      tenantId,
      revision,
      adminImport: { purpose: "EMPLOYEES", startDate: data.startDate, endDate: data.endDate },
    });
    await audit("audit-old", "EscalaWorkspace", "UPDATE", id, metadata(9), "2026-12-01 10:00:00");
    await audit("audit-new", "EscalaWorkspace", "UPDATE", id, metadata(1), "2026-12-02 10:00:00");
    await audit("audit-other", "EscalaWorkspace", "UPDATE", id, { ...metadata(9), adminImport: { purpose: "ABSENCES" } }, "2026-12-03 10:00:00");
    await expect(inTx(tx => loadLatestEscalaImportedTeam(tx, tenantId, data))).resolves.toMatchObject({ workspaceId: id, revision: 1 });
    await inTx(tx => preserveLatestEscalaImportedTeamBeforeDelete(tx, tenantId, "18", id));
    const [stored] = await sql.rows<{ sourceRevision: number; startDate: string }>(
      `SELECT "sourceRevision", "startDate" FROM "EscalaImportedTeam" WHERE "tenantId" = $1 AND "branchCode" = '18'`,
      [tenantId],
    );
    expect(stored).toEqual({ sourceRevision: 1, startDate: data.startDate });
  });
});

const header = [["0001", "-", "Empresa", "Pág.:", "1"], ["Quadro de Horários"], ["", "Nome", "Cargo", "Horário"]];
const registrationOf = (index: number) => String(index).padStart(5, "0");
function report(groups: { branch: string; from: number; count: number }[]) {
  const rows: string[][] = [...header];
  for (const { branch, from, count } of groups) {
    rows.push([`${branch}.01 , FILIAL ${branch}, LOJA`], ["Horário:", "0026", "-", "Diurno"]);
    for (let index = from; index < from + count; index += 1) {
      // Uma jornada distinta a cada 100 pessoas, para consultar o catálogo em lotes.
      const start = `0${6 + (Math.floor(index / 100) % 3)}:00`;
      rows.push(
        [registrationOf(index), "-", `Pessoa ${registrationOf(index)}`, "Operador", start, "-", "11:00", "13:00", "-", "16:20"],
        ["Sábado:", start, "-", "11:00", "13:00", "-", "16:20", "07:00", "0026"],
      );
    }
  }
  return Buffer.from(rows.map(row => row.map(value => `"${value}"`).join(",")).join("\r\n"));
}

describe("Base Global", () => {
  const groups = [
    { branch: "02", from: 1, count: 1200 },
    { branch: "03", from: 2001, count: 30 },
  ];
  const employeeDetails = groups.flatMap(({ branch, from, count }) =>
    Array.from({ length: count }, (_, offset) => ({
      branchCode: branch,
      registration: registrationOf(from + offset),
      sex: "F" as const,
      activeFrom: "2020-01-01",
    })),
  );
  const command = { purpose: "EMPLOYEES" as const, employeeDetails, sourceCompanyCode: "1" };

  async function seedPayroll() {
    for (const [index, hour] of ["06", "07", "08"].entries())
      await sql.rows(
        `INSERT INTO "EscalaPayrollShiftReference" ("code", "markings", "source") VALUES ($1, $2, 'ADMIN_CONFIRMED') ON CONFLICT DO NOTHING`,
        [1470 + index, `${hour}:00 11:00 13:00 16:20`],
      );
  }

  it("importa em lote, recusa revisão antiga e registra a auditoria", async () => {
    await seedPayroll();
    const file = report(groups);
    const preview = await importEscalaWorkforce(admin, { ...command, action: "IMPORT_PREVIEW" }, file);
    expect(preview).toMatchObject({ preview: { canApply: true, rowCount: 1230, revision: 0, branchCodes: ["02", "03"] } });
    if (!("preview" in preview)) throw new Error("Prévia ausente.");
    const apply = { ...command, action: "IMPORT_APPLY" as const, impactHash: preview.preview.impactHash };
    await expect(importEscalaWorkforce(admin, { ...apply, expectedRevision: 4 }, file)).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_STALE" });
    expect(await importEscalaWorkforce(admin, { ...apply, expectedRevision: 0 }, file)).toEqual({ revision: 1, changed: true });
    const [stored] = await sql.rows<{ revision: number; people: number; recent: boolean }>(
      `SELECT "revision", jsonb_array_length("snapshot" -> 'people') AS people,
         abs(extract(epoch FROM (now() AT TIME ZONE 'UTC') - "updatedAt")) < 60 AS recent FROM "EscalaWorkforce" WHERE "tenantId" = $1`,
      [tenantId],
    );
    expect(stored).toEqual({ revision: 1, people: 1230, recent: true });
    expect(await sql.rows(`SELECT "action", "userId", "metadata" FROM "AuditLog" WHERE "entity" = 'EscalaWorkforce' AND "entityId" = $1`, [tenantId])).toEqual([
      { action: "IMPORT_FPRE136", userId: adminId, metadata: { rowCount: 1230, previousRevision: 0, revision: 1 } },
    ]);
    const branch = await readEscalaWorkforceBranch(admin, "3");
    expect(branch).toMatchObject({ revision: 1, sourceCompanyCode: "1" });
    expect(branch.people).toHaveLength(30);
  });

  it("troca com comparar-e-trocar na revisão da base", async () => {
    const edit = { action: "UPDATE_PERSON", branchCode: "02", registration: registrationOf(1), name: "Renomeada" };
    await expect(editEscalaWorkforce(admin, { ...edit, expectedRevision: 9 })).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_STALE" });
    expect(await editEscalaWorkforce(admin, { ...edit, expectedRevision: 1 })).toMatchObject({ revision: 2, changed: true });
    const current = await inTx(tx => loadSnapshot(tx, tenantId));
    const changed = () => ({ ...current.snapshot });
    for (const revision of [1, 0])
      await expect(inTx(tx => persistChange(tx, admin, { ...current, revision }, changed(), "UPDATE_PERSON", { rowCount: 1 }))).rejects.toMatchObject({
        code: "ESCALA_WORKFORCE_STALE",
      });
    expect(await sql.rows(`SELECT "revision" FROM "EscalaWorkforce" WHERE "tenantId" = $1`, [tenantId])).toEqual([{ revision: 2 }]);
  });

  it("avança só os rascunhos em dia das outras filiais ao trocar um horário", async () => {
    const state = (baseRevision: number) => ({ baseRevision, managedAbsenceKeys: [], managedEmploymentEnds: [] });
    const own = await workspace("sync-own", input("02"), "DRAFT", state(2));
    const other = await workspace("sync-other", input("03"), "DRAFT", state(2));
    const late = await workspace("sync-late", week("03", "2027-01-04", "2027-01-10"), "DRAFT", state(1));
    const published = await workspace("sync-published", week("03", "2027-01-11", "2027-01-17"), "PUBLISHED", state(2));
    const current = await inTx(tx => loadSnapshot(tx, tenantId));
    const next = { ...current.snapshot };
    expect(await inTx(tx => persistChange(tx, admin, current, next, "SET_PERSON_SHIFT", { branchCode: "02" }))).toEqual({ revision: 3, changed: true });
    const rows = await sql.rows<{ id: string; base: number }>(
      `SELECT "id", ("workforceState" ->> 'baseRevision')::int AS base FROM "EscalaWorkspace" WHERE "id" = ANY($1)`,
      [[own, other, late, published]],
    );
    expect(Object.fromEntries(rows.map(row => [row.id, row.base]))).toEqual({ [own]: 2, [other]: 3, [late]: 1, [published]: 2 });
  });

  it("confere o vínculo do rascunho e marca como vista a base sem dias afetados", async () => {
    const data = week("03", "2027-02-01", "2027-02-07", { employees: [] });
    const state = { baseRevision: 3, managedAbsenceKeys: [], managedEmploymentEnds: [] };
    const id = await workspace("binding", data, "DRAFT", state);
    const target = { id, revision: 1, status: "DRAFT" as const, input: data };
    await expect(inTx(tx => checkWorkforceWrite(tx, tenantId, target))).resolves.toMatchObject({ revision: 3 });
    await expect(inTx(tx => checkWorkforceWrite(tx, tenantId, { ...target, revision: 2 }))).rejects.toMatchObject({
      code: "ESCALA_WORKFORCE_SYNC_REQUIRED",
    });
    await expect(inTx(tx => workforceDraftInfo(tx, tenantId, data, state))).resolves.toMatchObject({ needsSync: false });
    await expect(inTx(tx => workforceDraftInfo(tx, tenantId, data, null))).resolves.toEqual({ needsSync: true });

    const absence = { registration: registrationOf(2001), startDate: "2028-01-10", endDate: "2028-01-12", source: "MANUAL" };
    const result = await withAbsencePropagation(admin, { action: "SET_ABSENCE" }, async () => {
      await sql.rows(
        `UPDATE "EscalaWorkforce" SET "revision" = 4, "snapshot" = jsonb_set("snapshot", '{absences}', $2::jsonb) WHERE "tenantId" = $1`,
        [tenantId, JSON.stringify([absence])],
      );
      return { changed: true, revision: 4 };
    });
    expect(result.drafts).toEqual({ updated: 0, blocked: [], failed: [] });
    const [row] = await sql.rows<{ workforceState: unknown; revision: number }>(`SELECT "workforceState", "revision" FROM "EscalaWorkspace" WHERE "id" = $1`, [
      id,
    ]);
    expect(row).toEqual({ workforceState: { ...state, baseRevision: 4 }, revision: 1 });
  });

  it("aproveita o sexo já salvo nos planejamentos, somente da revisão atual", async () => {
    const id = await workspace("known-sex", input("19", { employees: [{ ...decemberInput().employees[0]!, sex: "M" }] }));
    await addRevision(id, 2, "DRAFT", input("19", { employees: [{ ...decemberInput().employees[0]!, sex: "F" }] }));
    expect((await inTx(tx => readKnownEmployeeSex(tx, tenantId))).get(JSON.stringify(["19", "0001"]))).toBe("M");
    await sql.rows(`UPDATE "EscalaWorkspace" SET "revision" = 2 WHERE "id" = $1`, [id]);
    expect((await inTx(tx => readKnownEmployeeSex(tx, tenantId))).get(JSON.stringify(["19", "0001"]))).toBe("F");
  });

  it("reconhece na auditoria o retorno informado em tela", async () => {
    const absence = { registration: "0001", startDate: "2026-12-01", endDate: "2026-12-05", source: "FPHI105" as const };
    const snapshot = { version: 1 as const, people: [], catalogs: [], absences: [absence] };
    const correction = { action: "SET_RETURN_DATE", startDate: "2026-12-01" };
    const own = () => inTx(tx => ownReturnCorrection(tx, tenantId, snapshot, "0001", correction));
    expect(await own()).toBe(false);
    await audit("audit-return", "EscalaWorkforce", "SET_RETURN_DATE", tenantId, returnTrail(snapshot, "0001", correction, false));
    expect(await own()).toBe(true);
  });
});

describe("publicação com pessoa transferida", () => {
  it("recusa trabalho já publicado em outra filial no mesmo dia", async () => {
    const data = input("20", { assignments: [work("2026-12-15")] });
    const link = {
      id: "link",
      direction: "OUTBOUND" as const,
      peerWorkspaceId: uid("overlap"),
      peerBranchCode: "21",
      employeeId: "person",
      registration: "0001",
      employeeName: "Synthetic",
      startDate: "2026-12-16",
      endDate: "2026-12-16",
      days: [{ date: "2026-12-16", kind: "WORK" as const, clockLabel: "08:00", paidMinutes: 240 }],
    };
    const check = (value: EscalaInput) => inTx(tx => assertTransferredWorkDoesNotOverlap(tx, tenantId, value));
    await workspace("overlap", input("21", { assignments: [work("2026-12-16")] }), "PUBLISHED");
    // Sem treinamento nem cadastro anterior na filial, pares comuns não são lidos.
    await expect(check(data)).resolves.toBeUndefined();
    await expect(check({ ...data, trainingTransfers: [link] })).rejects.toMatchObject({ code: "ESCALA_TRANSFER_PUBLISHED_OVERLAP" });
    const inbound = { ...link, direction: "INBOUND" as const, peerWorkspaceId: uid("origin"), peerBranchCode: "20" };
    await workspace("training-peer", input("22", { trainingTransfers: [inbound] }));
    await expect(check({ ...data, assignments: [work("2026-12-16")] })).rejects.toMatchObject({ code: "ESCALA_TRAINING_OVERLAP" });
  });
});

describe("recuperação de horário perdido na sincronização", () => {
  it("lê somente as sincronizações auditadas da própria empresa", async () => {
    const shift = (id: string, [firstOut, secondIn, secondOut]: [number, number, number]) => ({
      id,
      name: id,
      segments: [
        { start: 480, end: firstOut, kind: "WORK" as const },
        { start: firstOut, end: secondIn, kind: "BREAK" as const },
        { start: secondIn, end: secondOut, kind: "WORK" as const },
      ],
    });
    const official = shift("official", [700, 820, 1040]);
    const prepared = shift("prepared", [744, 864, 1104]);
    const weekday = "08:00-11:40 / 13:40-17:20";
    const current = newInput("23", "Filial", "2027-01", 42);
    current.generationMode = "REST_ONLY";
    current.shifts = [official];
    current.employees = [
      {
        ...newEmployee(42, official.id),
        id: "p1",
        registration: "007",
        name: "Pessoa",
        sector: "Caixa",
        activeFrom: "2025-01-01",
        scheduleMode: "TIMED",
        weeklyHoursMode: "BRANCH",
        sourceSchedule: { report: "FPRE136", code: "0044", description: "44h", weekday, saturday: weekday },
      },
    ];
    const before = { ...current, shifts: [official, prepared], employees: [{ ...current.employees[0]!, shiftIds: [prepared.id] }] };
    const id = await workspace("recovery", current);
    await addRevision(id, 2, "DRAFT", current);
    await sql.rows(`UPDATE "EscalaRevision" SET "input" = $2 WHERE "workspaceId" = $1 AND "revision" = 1`, [id, JSON.stringify(before)]);
    await audit("audit-sync", "EscalaWorkspace", "SYNC_WORKFORCE", id, { tenantId, revision: 2, previousRevision: 1 });
    const failure = new EscalaError(409, "ESCALA_REST_ONLY_CLOCK_REQUIRED", "x");
    const prepare = (value: EscalaInput) => {
      if (value.employees[0]!.shiftIds[0] !== prepared.id) throw failure;
      return value.employees[0]!.shiftIds;
    };
    const scope = { tenantId, workspaceId: id, revision: 2 };
    await expect(prepareWithWorkforceClockRecovery(executor, scope, current, ["p1"], prepare)).resolves.toEqual(["prepared"]);
    await expect(prepareWithWorkforceClockRecovery(executor, { ...scope, tenantId: "outra" }, current, ["p1"], prepare)).rejects.toBe(failure);
  });
});
