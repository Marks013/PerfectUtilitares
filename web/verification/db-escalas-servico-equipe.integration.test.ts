/**
 * Equipe, aprovação, atualização de calendário e afastamentos da planilha das
 * Escalas contra o banco real. As expectativas foram registradas com o Prisma 7
 * e devem continuar iguais.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { db, type Transaction } from "@/lib/db";
import type { EscalaActor } from "@/lib/escalas/access/access";
import { administerEscalaApproval } from "@/lib/escalas/policy/approved-policy-service";
import {
  addEscalaEmployee,
  changeEscalaAbsence,
  createEscalaApproved,
  getEscala,
  rebaseEscalaApproval,
  removeEscalaEmployee,
  upgradeEscalaCalendar,
  validateEscalaOperational,
} from "@/lib/escalas/workspace/service";
import type { EscalaInput } from "@/lib/escalas/types";
import {
  persistWorkbookWorkforceAbsences,
  prepareWorkbookWorkforceAbsences,
  verifyWorkbookWorkforceAbsences,
  type WorkbookAbsenceEvent,
} from "@/lib/escalas/workbook/workbook-workforce-absences";
import { escalaWorkforceSnapshotSchema } from "@/lib/escalas/workforce/global-workforce-domain";
import { openSql } from "./db-test-support";
import { advisoryLock, decemberInput, escalasTenant, expectToWaitForLock, insertWorkspace, seedTenant } from "./db-escalas-support";

const fixture = escalasTenant("escequipe");
const { tenantId } = fixture;
const actor: EscalaActor = { ...fixture.admin, accountSessionId: "sessao" };
const inTx = <Result>(run: (tx: Transaction) => Promise<Result>) => db.transaction(run);
let sql: Awaited<ReturnType<typeof openSql>>;

beforeAll(async () => {
  process.env.UNIMED_ACCESS_COOKIE_SECRET = "e".repeat(48);
  sql = await openSql();
  await seedTenant(sql, fixture);
});

afterAll(async () => {
  // As outras suítes leem todos os planejamentos, equipes e a base global: nada sintético deste arquivo pode sobrar.
  for (const table of ["EscalaImportedTeam", "EscalaWorkforce"]) await sql.rows(`DELETE FROM "${table}" WHERE "tenantId" = $1`, [tenantId]);
  // Planejamento que serve de origem a uma configuração aprovada é histórico imutável e fica inteiro.
  const free = `NOT EXISTS (SELECT 1 FROM "EscalaBranchPolicyVersion" p WHERE p."tenantId" = w."tenantId" AND p."originWorkspaceId" = w."id")`;
  await sql.rows(`DELETE FROM "EscalaRevision" r USING "EscalaWorkspace" w WHERE r."workspaceId" = w."id" AND w."tenantId" = $1 AND ${free}`, [tenantId]);
  await sql.rows(`DELETE FROM "EscalaWorkspace" w WHERE w."tenantId" = $1 AND ${free}`, [tenantId]);
  await sql.close();
  await db.close();
});

const revisionRow = async (workspaceId: string, revision: number) =>
  (
    await sql.rows<{ status: string; approval: string | null; input: EscalaInput }>(
      `SELECT "status", "approvedPolicyVersionId" AS approval, "input" FROM "EscalaRevision" WHERE "workspaceId" = $1 AND "revision" = $2`,
      [workspaceId, revision],
    )
  )[0];
const lastAudit = async (entity: string, entityId: string) =>
  (
    await sql.rows<{ action: string; metadata: Record<string, unknown> }>(
      `SELECT "action", "metadata" FROM "AuditLog" WHERE "entity" = $1 AND "entityId" = $2 ORDER BY "createdAt" DESC LIMIT 1`,
      [entity, entityId],
    )
  )[0];

describe("equipe, afastamentos e aprovação do planejamento", () => {
  it("cria pela aprovação, altera a equipe e os afastamentos e vincula outra aprovação", async () => {
    const input = { ...decemberInput(), branchCode: "30" };
    const { policy } = (await administerEscalaApproval(actor, {
      action: "APPROVE",
      input,
      origin: null,
      selectedSeedAssignments: [],
      regimeModelSelections: [{ id: "model", label: "Aprovado 40h", employeeId: "person" }],
    })) as { policy: { id: string } };
    const created = await createEscalaApproved(actor, policy.id);
    const id = created.id;
    expect(created).toMatchObject({ revision: 1, approvedPolicyVersionId: policy.id, teamSeed: "APPROVED_CONFIGURATION" });
    expect((await revisionRow(id, 1))?.approval).toBe(policy.id);

    const added = await addEscalaEmployee(actor, id, 1, { regimeModelId: "model", name: "Nova pessoa", registration: " 0002 ", sex: "F" });
    expect(added).toMatchObject({ revision: 2, approvedPolicyVersionId: policy.id });
    const person = added.input.employees.find(employee => employee.registration === "0002");
    expect(person).toMatchObject({ name: "Nova pessoa" });
    expect((await lastAudit("EscalaWorkspace", id))?.metadata).toMatchObject({ employeeId: person?.id, regimeModelId: "model", employeeCount: 2 });
    await expect(addEscalaEmployee(actor, id, 2, { regimeModelId: "model", name: "Outra", registration: "0002" })).rejects.toMatchObject({
      code: "ESCALA_DUPLICATE_REGISTRATION",
    });

    const absent = await changeEscalaAbsence(actor, id, 2, {
      action: "ADD_ABSENCE",
      employeeId: person?.id ?? "",
      startDate: "2026-12-07",
      endDate: "2026-12-08",
    });
    expect(absent.revision).toBe(3);
    expect((await lastAudit("EscalaWorkspace", id))?.metadata).toMatchObject({ manualAbsence: { action: "ADD_ABSENCE", changedDays: 2 } });

    const validation = await validateEscalaOperational(actor, id, 3, absent.input);
    expect(validation).toHaveProperty("readyToPublish");

    await changeEscalaAbsence(actor, id, 3, { action: "REMOVE_ABSENCE", employeeId: person?.id ?? "", startDate: "2026-12-07", endDate: "2026-12-08" });
    const removed = await removeEscalaEmployee(actor, id, 4, person?.id ?? "");
    expect(removed.revision).toBe(5);
    expect((await revisionRow(id, 5))?.input.employees.map(employee => employee.id)).toEqual(["person"]);
    expect((await lastAudit("EscalaWorkspace", id))?.metadata).toMatchObject({ removedEmployeeId: person?.id });

    const rebased = await rebaseEscalaApproval(actor, id, 5, policy.id);
    expect(rebased).toMatchObject({ revision: 6, approvedPolicyVersionId: policy.id });
    expect((await getEscala(actor, id)).input.needsRegeneration).toBe(true);
  });

  it("cria a proposta de atualização da semana sem alterar a origem", async () => {
    const id = `${fixture.slug}-legado`;
    await insertWorkspace(sql, fixture, id, { ...decemberInput(), branchCode: "31" });
    const upgraded = await upgradeEscalaCalendar(actor, id, 1);
    expect(upgraded).toMatchObject({ revision: 1, status: "DRAFT" });
    expect(upgraded.id).not.toBe(id);
    expect(upgraded.input.planningCalendarSource).toEqual({ workspaceId: id, revision: 1 });
    expect((await getEscala(actor, id)).revision).toBe(1);
    await expect(upgradeEscalaCalendar(actor, id, 2)).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
  });
});

describe("afastamentos da planilha ligados à Base Global", () => {
  const first = "2026-12-24";
  const last = "2026-12-26";
  const dates = [first, "2026-12-25", last];
  const event: WorkbookAbsenceEvent = { employeeId: "local", startDate: first, endDate: null, reason: "VACATION" };
  const id = `${fixture.slug}-planilha`;
  const neighborId = `${fixture.slug}-vizinha`;
  let input: EscalaInput;
  const workspace = () => ({ id, revision: 1, status: "DRAFT" as const, input });
  const workforceRow = async () =>
    (await sql.rows<{ revision: number; snapshot: { absences: unknown[] } }>(`SELECT "revision", "snapshot" FROM "EscalaWorkforce" WHERE "tenantId" = $1`, [tenantId]))[0];

  beforeAll(async () => {
    input = newInput("02", "Filial de teste", "2026-12", 42);
    const shift = input.shifts[0];
    const employee = {
      ...newEmployee(42, shift.id),
      id: "local",
      registration: "0007",
      name: "Pessoa sintética",
      role: "Operador",
      sector: "Loja",
      activeFrom: "2026-01-01",
    };
    input.policy.calendarMode = "MANUAL";
    input.employees = [employee];
    input.assignments = [{ employeeId: employee.id, date: first, kind: "WORK", shiftId: shift.id, locked: false }];
    await insertWorkspace(sql, fixture, id, input);
    await sql.rows(`UPDATE "EscalaWorkspace" SET "workforceState" = $1 WHERE "id" = $2`, [
      JSON.stringify({ baseRevision: 6, managedAbsenceKeys: [], managedEmploymentEnds: [] }),
      id,
    ]);
    const snapshot = escalaWorkforceSnapshotSchema.parse({
      version: 1,
      people: [{ branchCode: "02", employee: { ...employee, id: "official" }, dismissedFrom: null }],
      catalogs: [{ branchCode: "02", shifts: [shift] }],
      absences: [],
    });
    await sql.rows(`INSERT INTO "EscalaWorkforce" ("tenantId", "revision", "snapshot", "updatedAt") VALUES ($1, 6, $2, now())`, [tenantId, JSON.stringify(snapshot)]);
  });

  it("recusa quando a publicação vizinha trabalha no período e ignora a vizinha reaberta", async () => {
    const neighbor = { ...input, startDate: "2026-12-20", endDate: "2026-12-27" };
    await insertWorkspace(sql, fixture, neighborId, neighbor);
    await sql.rows(`UPDATE "EscalaWorkspace" SET "status" = 'PUBLISHED' WHERE "id" = $1`, [neighborId]);
    await sql.rows(`UPDATE "EscalaRevision" SET "status" = 'PUBLISHED' WHERE "workspaceId" = $1`, [neighborId]);
    await expect(prepareWorkbookWorkforceAbsences(actor, workspace(), [event], dates)).rejects.toMatchObject({ code: "ESCALA_ABSENCE_CONFLICT" });
    await sql.rows(`UPDATE "EscalaWorkspace" SET "status" = 'DRAFT' WHERE "id" = $1`, [neighborId]);
    await expect(prepareWorkbookWorkforceAbsences(actor, workspace(), [event], dates)).resolves.toBeDefined();
  });

  it("confere sob o bloqueio de publicação e grava a base com comparar-e-trocar", async () => {
    const prepared = await prepareWorkbookWorkforceAbsences(actor, workspace(), [event], dates);
    const candidate = { ...prepared.input, scheduleWorkbookDates: dates };
    const intent = prepared.intent;
    if (!intent) throw new Error("A prévia precisa da intenção da Base Global.");
    const lock = advisoryLock(`escalas-publication:${JSON.stringify([tenantId, "02"])}`);
    const checked = await expectToWaitForLock(lock, () => inTx(tx => verifyWorkbookWorkforceAbsences(tx, actor, workspace(), candidate, intent)));
    await inTx(tx => persistWorkbookWorkforceAbsences(tx, actor, "02", checked));
    expect(await workforceRow()).toMatchObject({
      revision: 7,
      snapshot: { absences: [{ registration: "0007", startDate: first, endDate: null, reason: "VACATION", source: "MANUAL" }] },
    });
    expect(await lastAudit("EscalaWorkforce", tenantId)).toEqual({
      action: "IMPORT_WORKBOOK_ABSENCES",
      metadata: { branchCode: "02", revision: 7, previousRevision: 6, count: 1 },
    });
    await expect(inTx(tx => persistWorkbookWorkforceAbsences(tx, actor, "02", checked))).rejects.toMatchObject({ code: "ESCALA_WORKBOOK_STALE" });
    expect((await workforceRow())?.revision).toBe(7);
  });
});
