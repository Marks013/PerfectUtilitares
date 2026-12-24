/**
 * Feriados, treinamento e rascunhos mensais das Escalas contra o banco real. As
 * expectativas foram registradas com o Prisma 7 e devem continuar iguais.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { db } from "@/lib/db";
import type { EscalaActor } from "@/lib/escalas/access/access";
import { administerEscalaApproval } from "@/lib/escalas/policy/approved-policy-service";
import { replaceGroupedAutosave } from "@/lib/escalas/revisions/draft-revision-grouping";
import { draftRevisionRetention } from "@/lib/escalas/revisions/draft-revision-retention";
import { authorizeMonthlyConfiguration, findMonthlyApproval, precedingSchedules } from "@/lib/escalas/monthly/monthly-creation.server";
import { planningContext, preservePublishedContinuity } from "@/lib/escalas/workspace/planning-context.server";
import { planningPeriodForMonth } from "@/lib/escalas/calendar/planning-calendar";
import { removeReplacedDraftApprovals } from "@/lib/escalas/revisions/remove-replaced-draft-approvals";
import { readFixedRestChangesSincePrevious } from "@/lib/escalas/rest/fixed-rest-previous.server";
import { listEscalas } from "@/lib/escalas/workspace/workspace-list.server";
import { assertHolidayRestTransaction } from "@/lib/escalas/holidays/holiday-rest-save-guard";
import { getHolidayWorkHours, readHolidayWorkReportHours, saveHolidayWorkHours } from "@/lib/escalas/holidays/holiday-work-hours.server";
import { previewMunicipalHolidaySettings } from "@/lib/escalas/holidays/municipal-holiday-admin-preview.server";
import { applyMunicipalHolidayDraft, previewMunicipalHolidayDraft } from "@/lib/escalas/holidays/municipal-holiday-draft.server";
import { emptyMunicipalHolidaySettings } from "@/lib/escalas/holidays/municipal-holiday-settings";
import { readHolidayWorkDenials, readMunicipalHolidayAdminSettings, saveMunicipalHolidaySettings } from "@/lib/escalas/holidays/municipal-holiday-settings.server";
import { escalaInputSchema } from "@/lib/escalas/schema";
import { getEscala } from "@/lib/escalas/workspace/service";
import { assertNoTrainingAbsenceOverlap } from "@/lib/escalas/training/training-absence-guard.server";
import { assertCanDeleteTrainingDraft } from "@/lib/escalas/training/training-draft-guard";
import { previewEscalaTraining } from "@/lib/escalas/training/training-preview.server";
import type { EscalaInput } from "@/lib/escalas/types";
import { openSql } from "./db-test-support";
import { decemberInput, escalasTenant, expectToWaitForLock, insertWorkspace, seedTenant } from "./db-escalas-support";

const fixture = escalasTenant("escferiado");
const { tenantId, admin } = fixture;
const uid = (name: string) => `${fixture.slug}-${name}`;
const actor: EscalaActor = { ...admin, accountSessionId: "sessao" };
type Tx = Parameters<typeof assertCanDeleteTrainingDraft>[0];
const inTx = <Result>(run: (tx: Tx) => Promise<Result>) => db.transaction(run);
const client = db;
let sql: Awaited<ReturnType<typeof openSql>>;

beforeAll(async () => {
  process.env.UNIMED_ACCESS_COOKIE_SECRET = "f".repeat(48);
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

function plan(branchCode: string, month: string): EscalaInput {
  const input = newInput(branchCode, `Filial ${branchCode}`, month, 42);
  input.employees = [
    {
      ...newEmployee(42, input.shifts[0].id),
      id: "p",
      registration: "0009",
      name: "Pessoa sintética",
      sector: "Loja",
      role: "Atendente",
      activeFrom: "2020-01-01",
    },
  ];
  input.assignments = [];
  return escalaInputSchema.parse(input);
}

const audits = (entity: string, entityId: string) =>
  sql.rows<{ action: string; metadata: Record<string, unknown> }>(
    `SELECT "action", "metadata" FROM "AuditLog" WHERE "entity" = $1 AND "entityId" = $2 ORDER BY "createdAt"`,
    [entity, entityId],
  );

describe("calendário municipal", () => {
  const closed = { holidayDates: ["2027-03-10", "2027-03-09"], closedDates: ["2027-03-10"] };
  const settings = () => ({ ...emptyMunicipalHolidaySettings(), UMUARAMA: closed });

  it("grava com comparar-e-trocar, negações por data e auditoria", async () => {
    const created = await saveMunicipalHolidaySettings(admin, 0, settings(), [{ municipality: "UMUARAMA", date: "2027-03-10", allowed: false }]);
    expect(created).toMatchObject({ revision: 1, holidayWorkDenials: { UMUARAMA: ["2027-03-10"], ICARAIMA: [] } });
    await expect(saveMunicipalHolidaySettings(admin, 0, settings())).rejects.toMatchObject({ code: "ESCALA_HOLIDAY_SETTINGS_STALE" });
    expect([...(await readHolidayWorkDenials(tenantId, "UMUARAMA"))]).toEqual(["2027-03-10"]);

    // Só a permissão muda: a revisão do calendário fica.
    const allowed = await saveMunicipalHolidaySettings(admin, 1, settings(), [{ municipality: "UMUARAMA", date: "2027-03-10", allowed: true }]);
    expect(allowed).toMatchObject({ revision: 1, holidayWorkDenials: { UMUARAMA: [] } });
    const changed = await saveMunicipalHolidaySettings(admin, 1, { ...settings(), ICARAIMA: { holidayDates: ["2027-03-11"], closedDates: [] } });
    expect(changed.revision).toBe(2);
    expect(await readMunicipalHolidayAdminSettings(tenantId)).toEqual({
      revision: 2,
      settings: { UMUARAMA: { holidayDates: ["2027-03-09", "2027-03-10"], closedDates: ["2027-03-10"] }, ICARAIMA: { holidayDates: ["2027-03-11"], closedDates: [] } },
      holidayWorkDenials: { UMUARAMA: [], ICARAIMA: [] },
    });
    const log = await audits("EscalaMunicipalHolidaySettings", tenantId);
    expect(log.map(entry => entry.metadata.revision)).toEqual([1, 1, 2]);
    expect(log[0]?.metadata).toMatchObject({ previousRevision: 0, holidayWorkChanges: [{ municipality: "UMUARAMA", date: "2027-03-10", allowed: false }] });
  });

  it("não sobrescreve a linha que já existe na criação", async () => {
    const other = escalasTenant("escferiado2");
    await seedTenant(sql, other);
    // Outra gravação cria a linha depois da leitura: o `ON CONFLICT DO NOTHING` não pode contar como sucesso.
    const insert = `INSERT INTO "EscalaMunicipalHolidaySettings" ("tenantId", "revision", "snapshot", "updatedAt")
      VALUES ('${other.tenantId}', 1, '${JSON.stringify(emptyMunicipalHolidaySettings())}', now())`;
    await expect(expectToWaitForLock(insert, () => saveMunicipalHolidaySettings(other.admin, 0, settings()))).rejects.toMatchObject({
      code: "ESCALA_HOLIDAY_SETTINGS_STALE",
    });
  });

  it("pré-visualiza os rascunhos e as publicações afetados", async () => {
    await insertWorkspace(sql, fixture, uid("preview-draft"), plan("07", "2027-04"));
    await insertWorkspace(sql, fixture, uid("preview-published"), plan("08", "2027-04"));
    await sql.rows(`UPDATE "EscalaWorkspace" SET "status" = 'PUBLISHED' WHERE "id" = $1`, [uid("preview-published")]);
    const current = (await readMunicipalHolidayAdminSettings(tenantId)).settings;
    const preview = await previewMunicipalHolidaySettings(tenantId, 2, {
      ...current,
      UMUARAMA: { holidayDates: [...current.UMUARAMA.holidayDates, "2027-04-14"], closedDates: current.UMUARAMA.closedDates },
    });
    expect(preview.drafts).toEqual([expect.objectContaining({ branchCode: "07", dates: ["2027-04-14"] })]);
    expect(preview.publications).toEqual([expect.objectContaining({ branchCode: "08", dates: ["2027-04-14"] })]);
  });

  it("aplica no rascunho uma única vez, com a revisão e o horário devolvidos", async () => {
    const id = uid("apply");
    await insertWorkspace(sql, fixture, id, plan("09", "2027-03"));
    const preview = await previewMunicipalHolidayDraft(actor, id, 1);
    expect(preview).toMatchObject({ impactToken: expect.stringMatching(/^[a-f0-9]{64}$/), municipality: "UMUARAMA" });
    const applied = await applyMunicipalHolidayDraft(actor, id, 1, preview.impactToken as string);
    expect(applied.revision).toBe(2);
    const [row] = await sql.rows<{ revision: number; updatedAt: string }>(
      `SELECT "revision", to_char("updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt" FROM "EscalaWorkspace" WHERE "id" = $1`,
      [id],
    );
    expect(row).toEqual({ revision: 2, updatedAt: applied.updatedAt });
    const [version] = await sql.rows<{ input: EscalaInput; status: string; accessChannel: string; createdById: string }>(
      `SELECT "input", "status", "accessChannel", "createdById" FROM "EscalaRevision" WHERE "workspaceId" = $1 AND "revision" = 2`,
      [id],
    );
    expect(version).toMatchObject({ status: "DRAFT", accessChannel: "ACCOUNT", createdById: admin.userId });
    expect(version?.input.policy.closedDates).toContain("2027-03-10");
    expect((await audits("EscalaWorkspace", id))[0]?.metadata).toMatchObject({ previousRevision: 1, revision: 2 });
    await expect(applyMunicipalHolidayDraft(actor, id, 1, preview.impactToken as string)).rejects.toMatchObject({ code: "ESCALA_HOLIDAY_PREVIEW_STALE" });
  });
});

describe("horas trabalhadas em feriado", () => {
  const day = "2027-03-10";
  const id = uid("hours");

  it("registra, altera, remove e relata só a última versão de cada pessoa e dia", async () => {
    const input = plan("10", "2027-03");
    input.policy.holidayDates = [day];
    input.policy.closedDates = [day];
    await insertWorkspace(sql, fixture, id, input);
    const command = { id, revision: 1, employeeId: "p", date: day, expectedVersion: null, value: { mode: "MARKED" as const } };
    const recorded = await saveHolidayWorkHours(actor, command);
    expect(recorded.entries).toEqual([{ date: day, employeeId: "p", category: "EMPLOYEE", workedMinutes: null, punches: null, version: 1 }]);
    await expect(saveHolidayWorkHours(actor, command)).rejects.toMatchObject({ code: "ESCALA_HOLIDAY_WORK_STALE" });
    const updated = await saveHolidayWorkHours(actor, { ...command, expectedVersion: 1 });
    expect(updated.entries).toMatchObject([{ version: 2 }]);

    // A revisão seguinte do planejamento herda o lançamento anterior.
    await sql.rows(
      `INSERT INTO "EscalaRevision" ("id", "tenantId", "workspaceId", "revision", "status", "input", "createdById")
       SELECT "workspaceId" || '-2', "tenantId", "workspaceId", 2, "status", "input", "createdById" FROM "EscalaRevision" WHERE "id" = $1 || '-1'`,
      [id],
    );
    await sql.rows(`UPDATE "EscalaWorkspace" SET "revision" = 2 WHERE "id" = $1`, [id]);
    expect((await getHolidayWorkHours(actor, id, 2)).entries).toMatchObject([{ version: 2 }]);
    const removed = await saveHolidayWorkHours(actor, { ...command, revision: 2, expectedVersion: 2, value: null });
    expect(removed.entries).toEqual([]);
    expect((await getHolidayWorkHours(actor, id, 2)).entries).toEqual([]);
    expect(await readHolidayWorkReportHours(tenantId, [{ workspace: await getEscala(actor, id), dates: [day] }])).toEqual([]);
    const rows = await sql.rows(`SELECT "revision", "version", "removed", "punches" FROM "EscalaHolidayWorkHours" WHERE "workspaceId" = $1 ORDER BY "revision"`, [id]);
    expect(rows).toEqual([
      { revision: 1, version: 2, removed: false, punches: [] },
      { revision: 2, version: 3, removed: true, punches: [] },
    ]);
    expect((await audits("EscalaHolidayWorkHours", id)).map(entry => entry.metadata.operation)).toEqual(["RECORD", "RECORD", "REMOVE"]);
  });

  it("não confirma folga em dia com trabalho lançado, e libera quando o lançamento foi removido", async () => {
    const workspace = await getEscala(actor, id);
    const context = { workspaceId: id, current: workspace.input, expectedRevision: 1, approvalId: null };
    const command = { employeeId: "p", date: day, approved: true };
    await expect(inTx(tx => assertHolidayRestTransaction(actor, tx, context, [command]))).rejects.toMatchObject({ code: "ESCALA_HOLIDAY_REST_HAS_WORK" });
    await expect(inTx(tx => assertHolidayRestTransaction(actor, tx, context, [command, { ...command, employeeId: "q" }]))).rejects.toMatchObject({
      code: "ESCALA_HOLIDAY_REST_HAS_WORK",
    });
    await expect(inTx(tx => assertHolidayRestTransaction(actor, tx, { ...context, expectedRevision: 2 }, [command]))).resolves.toBeUndefined();
  });
});

describe("treinamento entre filiais", () => {
  const command = { branchCode: "06", destinationBranchCode: "11", registration: "0009", startDate: "2027-01-06", endDate: "2027-01-08" };

  it("confere, confirma, localiza e desfaz a realocação com comparar-e-trocar", async () => {
    const source = plan("06", "2027-01");
    source.assignments = [
      { employeeId: "p", date: command.startDate, kind: "WORK", shiftId: source.shifts[0].id, locked: false },
      { employeeId: "p", date: "2027-01-07", kind: "OFF", locked: false },
      { employeeId: "p", date: command.endDate, kind: "WORK", shiftId: source.shifts[0].id, locked: false },
    ];
    const destination = plan("11", "2027-01");
    destination.employees = [];
    await insertWorkspace(sql, fixture, uid("origin"), source);
    await insertWorkspace(sql, fixture, uid("destination"), destination);
    const snapshot = {
      version: 1,
      people: [{ branchCode: "06", employee: source.employees[0], dismissedFrom: null }],
      catalogs: [source, destination].map(input => ({ branchCode: input.branchCode, shifts: input.shifts })),
      absences: [],
    };
    await sql.rows(`INSERT INTO "EscalaWorkforce" ("tenantId", "revision", "snapshot", "updatedAt") VALUES ($1, 3, $2, now())`, [tenantId, JSON.stringify(snapshot)]);

    const review = await previewEscalaTraining(actor, command);
    expect(review).toMatchObject({ conflicts: [], sourceDrafts: 1, destinationDrafts: 1, confirmationToken: expect.any(String) });
    const token = (review as unknown as { confirmationToken: string }).confirmationToken;
    const confirmed = (await previewEscalaTraining(actor, { ...command, action: "CONFIRM", confirmationToken: token })) as { transferId: string };
    expect(confirmed).toMatchObject({ updatedDrafts: 2 });
    await expect(previewEscalaTraining(actor, { ...command, action: "CONFIRM", confirmationToken: token })).rejects.toMatchObject({
      code: "ESCALA_TRAINING_STALE",
    });
    expect((await audits("EscalaWorkspace", confirmed.transferId))[0]).toMatchObject({ action: "CONFIRM_TRAINING" });
    await expect(inTx(tx => assertCanDeleteTrainingDraft(tx, tenantId, uid("origin"), 2))).rejects.toMatchObject({ code: "ESCALA_TRAINING_PROTECTED" });
    await expect(inTx(tx => assertCanDeleteTrainingDraft(tx, tenantId, uid("origin"), 1))).resolves.toBeUndefined();

    const overlap = { registration: "0009", startDate: "2027-01-07", endDate: null };
    await expect(inTx(tx => assertNoTrainingAbsenceOverlap(tx, tenantId, [overlap]))).rejects.toMatchObject({ code: "ESCALA_TRAINING_ABSENCE_OVERLAP" });
    await expect(inTx(tx => assertNoTrainingAbsenceOverlap(tx, tenantId, [{ ...overlap, startDate: "2027-02-01" }]))).resolves.toBeUndefined();

    const found = await previewEscalaTraining(actor, { ...command, action: "LOOKUP", transferId: confirmed.transferId });
    expect(found).toMatchObject({ cancelTransferId: confirmed.transferId, cancellationToken: expect.any(String), sourceDrafts: 1 });
    const cancel = { ...command, action: "CANCEL", transferId: confirmed.transferId, confirmationToken: (found as unknown as { cancellationToken: string }).cancellationToken };
    await expect(previewEscalaTraining(actor, cancel)).resolves.toMatchObject({ updatedDrafts: 2 });
    const rows = await sql.rows(`SELECT "id", "revision" FROM "EscalaWorkspace" WHERE "id" IN ($1, $2) ORDER BY "id"`, [uid("destination"), uid("origin")]);
    expect(rows).toEqual([
      { id: uid("destination"), revision: 3 },
      { id: uid("origin"), revision: 3 },
    ]);
    // A base é uma por empresa: sai daqui para não alcançar os demais cenários.
    await sql.rows(`DELETE FROM "EscalaWorkforce" WHERE "tenantId" = $1`, [tenantId]);
  });
});

async function addRevision(workspaceId: string, revision: number, input: EscalaInput, extra: { status?: string; autosave?: boolean; policy?: string } = {}) {
  await sql.rows(
    `INSERT INTO "EscalaRevision" ("id", "tenantId", "workspaceId", "revision", "status", "input", "createdById", "autosave", "approvedPolicyVersionId", "createdAt")
     VALUES ($1 || '-' || $3::int, $2, $1, $3::int, $4, $5, $6, $7, $8, now() AT TIME ZONE 'UTC')`,
    [workspaceId, tenantId, revision, extra.status ?? "DRAFT", JSON.stringify(input), admin.userId, extra.autosave ?? false, extra.policy ?? null],
  );
  await sql.rows(`UPDATE "EscalaWorkspace" SET "revision" = GREATEST("revision", $2), "status" = $3 WHERE "id" = $1`, [workspaceId, revision, extra.status ?? "DRAFT"]);
}

const revisionsOf = async (workspaceId: string) =>
  (await sql.rows<{ revision: number }>(`SELECT "revision" FROM "EscalaRevision" WHERE "workspaceId" = $1 ORDER BY "revision"`, [workspaceId])).map(row => row.revision);

const approve = (input: EscalaInput, origin: { workspaceId: string; revision: number } | null = null) =>
  administerEscalaApproval(admin, {
    action: "APPROVE",
    input,
    origin,
    selectedSeedAssignments: [],
    regimeModelSelections: [{ id: "model", label: "Aprovado 40h", employeeId: "person" }],
  }) as Promise<{ policy: { id: string } }>;

describe("agrupamento e retenção dos salvamentos automáticos", () => {
  it("só substitui o autosave que nada referencia", async () => {
    const id = uid("grouping");
    const input = plan("14", "2027-06");
    await insertWorkspace(sql, fixture, id, input);
    for (const revision of [2, 3, 4, 5]) await addRevision(id, revision, input, { autosave: true });
    const replace = (previousRevision: number) =>
      inTx(tx => replaceGroupedAutosave(tx, { actor: admin, workspaceId: id, previousRevision, approvalId: null, now: new Date() }));

    await sql.rows(
      `INSERT INTO "EscalaHolidayWorkHours" ("tenantId", "workspaceId", "revision", "employeeId", "date", "version", "category", "punches", "removed") VALUES ($1, $2, 2, 'p', '2027-06-24', 1, 'ENC', '{}', true)`,
      [tenantId, id],
    );
    await sql.rows(
      `INSERT INTO "EscalaImportedTeam" ("tenantId", "branchCode", "sourceWorkspaceId", "sourceRevision", "startDate", "endDate", "snapshot") VALUES ($1, '14', $2, 3, '2027-06-01', '2027-06-30', '{}')`,
      [tenantId, id],
    );
    const origin = plan("15", "2027-07");
    origin.planningCalendarSource = { workspaceId: id, revision: 4, branchCode: "14", startDate: input.startDate, endDate: input.endDate } as never;
    await insertWorkspace(sql, fixture, uid("grouping-origin"), origin);

    expect(await replace(1)).toBe(false); // criação não é autosave
    expect(await replace(2)).toBe(false); // horas de feriado
    expect(await replace(3)).toBe(false); // equipe importada
    expect(await replace(4)).toBe(false); // origem de calendário
    expect(await replace(5)).toBe(true);
    expect(await revisionsOf(id)).toEqual([1, 2, 3, 4]);

    for (const revision of [5, 6, 7]) await addRevision(id, revision, input, { autosave: true });
    const later = new Date(Date.now() + 3 * 86_400_000);
    const simulated = await draftRevisionRetention(client, { olderThanDays: 1, now: later, tenantId });
    expect(simulated.candidates.map(item => item.revision)).toEqual([5, 6]);
    expect(await draftRevisionRetention(client, { olderThanDays: 1, now: later, tenantId, execute: true })).toMatchObject({ removed: 2 });
    expect(await revisionsOf(id)).toEqual([1, 2, 3, 4, 7]);
  });
});

describe("rascunho de dezembro substituído", () => {
  const legacyId = uid("legacy");
  const keptId = uid("kept");

  async function revokedPolicy(workspaceId: string, input: EscalaInput) {
    const { policy } = await approve(input, { workspaceId, revision: 1 });
    await administerEscalaApproval(admin, { action: "REVOKE", id: policy.id });
    await sql.rows(`UPDATE "EscalaRevision" SET "approvedPolicyVersionId" = $1 WHERE "workspaceId" = $2`, [policy.id, workspaceId]);
  }

  it("some da lista sem perder o histórico, e a exclusão rompe só as aprovações revogadas", async () => {
    const legacy = (branchCode: string) => ({ ...decemberInput(), branchCode });
    await insertWorkspace(sql, fixture, legacyId, legacy("20"));
    await insertWorkspace(sql, fixture, keptId, legacy("21"));
    await revokedPolicy(legacyId, legacy("20"));
    await revokedPolicy(keptId, legacy("21"));
    await addRevision(keptId, 2, legacy("21"), { status: "PUBLISHED" });
    await sql.rows(`UPDATE "EscalaWorkspace" SET "status" = 'DRAFT' WHERE "id" = $1`, [keptId]);
    await insertWorkspace(sql, fixture, uid("december-20"), plan("20", "2026-12"));
    await insertWorkspace(sql, fixture, uid("december-21"), plan("21", "2026-12"));
    const payroll = { ...plan("22", "2027-03"), ...planningPeriodForMonth("2027-03", "PAYROLL_21_20"), planningWeekStartsOn: "SUNDAY" as const };
    await insertWorkspace(sql, fixture, uid("payroll"), payroll);

    const listed = await listEscalas(admin);
    const find = (id: string) => listed.find(row => row.id === id);
    expect(find(legacyId)).toBeUndefined();
    expect(find(keptId)).toBeDefined();
    expect(find(uid("payroll"))?.input).toEqual({
      branchCode: "22",
      branchName: "Filial 22",
      startDate: "2027-02-21",
      endDate: "2027-03-20",
      periodMode: "PAYROLL_21_20",
      planningWeekStartsOn: "SUNDAY",
    });
    expect(find(uid("december-20"))?.input).toMatchObject({ visibleMonth: "2026-12", planningWeekStartsOn: "SUNDAY" });
    expect(listed.map(row => row.input.branchCode)).toEqual([...listed.map(row => row.input.branchCode)].sort());

    const draft = { id: legacyId, status: "DRAFT", branchCode: "20", startDate: "2026-11-30", endDate: "2027-01-03" };
    const remove = () => inTx(tx => removeReplacedDraftApprovals(tx, tenantId, draft));
    await sql.rows(
      `INSERT INTO "EscalaSolveOperation" ("id", "tenantId", "workspaceId", "expectedRevision", "ownerKey", "expiresAt", "updatedAt")
       VALUES (gen_random_uuid(), $1, $2, 1, 'k', (now() AT TIME ZONE 'UTC') + interval '1 hour', now())`,
      [tenantId, legacyId],
    );
    await expect(remove()).rejects.toMatchObject({ code: "ESCALA_DELETE_DEPENDENCY" });
    await sql.rows(`DELETE FROM "EscalaSolveOperation" WHERE "workspaceId" = $1`, [legacyId]);
    await remove();
    expect(await sql.rows(`SELECT 1 FROM "EscalaBranchPolicyVersion" WHERE "originWorkspaceId" = $1`, [legacyId])).toEqual([]);
    expect(await sql.rows(`SELECT "approvedPolicyVersionId" FROM "EscalaRevision" WHERE "workspaceId" = $1`, [legacyId])).toEqual([{ approvedPolicyVersionId: null }]);
  });
});

describe("continuidade com o mês publicado", () => {
  it("usa a publicação vizinha, recusa a divergência e compara o descanso fixo", async () => {
    const april = plan("30", "2027-04");
    april.assignments = [{ employeeId: "p", date: "2027-04-30", kind: "WORK", shiftId: april.shifts[0].id, locked: false }];
    await insertWorkspace(sql, fixture, uid("april"), april);
    await addRevision(uid("april"), 2, april, { status: "PUBLISHED" });
    const may = plan("30", "2027-05");
    await insertWorkspace(sql, fixture, uid("may"), may);

    const context = await planningContext(admin, uid("may"), may);
    expect(context.employees[0]?.planningHistory).toContainEqual(expect.objectContaining({ date: "2027-04-30", kind: "WORK" }));
    await expect(inTx(tx => preservePublishedContinuity(tx, admin, uid("may"), may))).resolves.toMatchObject({ branchCode: "30" });
    expect(await readFixedRestChangesSincePrevious(admin, uid("may"), 1)).toMatchObject({ previous: { startDate: "2027-04-01", endDate: "2027-04-30" } });

    const preceding = await precedingSchedules(client, admin, may);
    expect(preceding).toMatchObject({ configuration: { revision: 2 }, clockSource: { revision: 2 }, clockSourcePublished: true, patternSource: { status: "PUBLISHED" } });

    const overlapping = { ...plan("30", "2027-05"), startDate: "2027-04-26", endDate: "2027-05-30" };
    overlapping.assignments = [{ employeeId: "p", date: "2027-04-30", kind: "OFF", locked: false }];
    await expect(inTx(tx => preservePublishedContinuity(tx, admin, uid("overlap"), overlapping))).rejects.toMatchObject({ code: "ESCALA_PUBLISHED_OVERLAP" });
  });

  it("confere o treinamento de saída gravado no período vizinho", async () => {
    const june = plan("31", "2027-06");
    await insertWorkspace(sql, fixture, uid("training-peer"), june);
    const july = plan("31", "2027-07");
    await expect(planningContext(admin, uid("july"), july)).resolves.toMatchObject({ branchCode: "31" });
    await sql.rows(`UPDATE "EscalaRevision" SET "input" = jsonb_set("input", '{trainingTransfers}', '[{"direction":"OUTBOUND"}]') WHERE "workspaceId" = $1`, [
      uid("training-peer"),
    ]);
    await expect(planningContext(admin, uid("july"), july)).rejects.toMatchObject({ code: "ESCALA_TRAINING_CONTINUITY" });
  });

  it("escolhe a aprovação do período e registra a herdada no mês seguinte", async () => {
    const source = decemberInput();
    const { policy } = await approve(source);
    expect(await findMonthlyApproval(client, admin, source)).toEqual({ id: policy.id, revokedAt: null });
    expect(await findMonthlyApproval(client, admin, { ...source, periodMode: "PAYROLL_21_20" })).toBeNull();
    const { visibleMonth: _visible, ...undated } = source;
    expect(await findMonthlyApproval(client, admin, undated)).toBeNull();

    const { visibleMonth: _month, ...month } = plan("02", "2027-02");
    const target = { ...month, startDate: "2027-01-25", endDate: "2027-03-07", planningWeekStartsOn: undefined, employees: source.employees, shifts: source.shifts };
    const prior = { input: source, approvedPolicyVersionId: policy.id, workspaceId: uid("december-02"), revision: 1 };
    await insertWorkspace(sql, fixture, prior.workspaceId, source);
    const derived = await inTx(tx => authorizeMonthlyConfiguration(tx, admin, target, prior));
    expect(derived).toMatchObject({ id: expect.any(String), input: { startDate: "2027-01-25" } });
    expect(await inTx(tx => authorizeMonthlyConfiguration(tx, admin, target, prior))).toBeUndefined();
  });
});
