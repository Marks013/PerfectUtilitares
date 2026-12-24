/**
 * Serviço das Escalas (salvar, publicar, reabrir, restaurar, excluir, cálculo,
 * perfil da filial e retenção) contra o banco real. As expectativas foram
 * registradas com o Prisma 7 e devem continuar iguais.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { db } from "@/lib/db";
import { requireEscalaCapability, type EscalaActor } from "@/lib/escalas/access/access";
import { readBranchProfile, saveBranchProfile } from "@/lib/escalas/branch/branch-profile.server";
import { cleanupExpiredEscalaOperations } from "@/lib/escalas/revisions/operational-retention";
import { stableEscalaJson } from "@/lib/escalas/policy/operational-input-policy";
import { reopenEscalaPublication } from "@/lib/escalas/workspace/reopen-publication";
import { listEscalaRevisions, restoreEscalaRevision } from "@/lib/escalas/revisions/revision-restore.server";
import { createEscala, createEscalaMonth, deleteEscala, generateEscala, getEscala, recheckEscalaGeneration, saveEscala } from "@/lib/escalas/workspace/service";
import { cancelGenerationOperation, generationOperationStatus, runGenerationOperation, startGenerationOperation } from "@/lib/escalas/solver/solve-operations";
import type { EscalaInput } from "@/lib/escalas/types";
import { openSql } from "./db-test-support";
import { advisoryLock, escalasTenant, expectToWaitForLock, seedTenant } from "./db-escalas-support";
import { servicePeriod } from "./db-escalas-servico-support";

const fixture = escalasTenant("escservico");
const { tenantId, adminId } = fixture;
const actor: EscalaActor = { ...fixture.admin, accountSessionId: "sessao" };
const owner = createHash("sha256").update(`${tenantId}-owner`).digest("hex");
const secrets = mkdtempSync(join(tmpdir(), "escalas-db-"));
let sql: Awaited<ReturnType<typeof openSql>>;

beforeAll(async () => {
  process.env.UNIMED_ACCESS_COOKIE_SECRET = "s".repeat(48);
  writeFileSync(join(secrets, "solver"), "k".repeat(48), { mode: 0o600 });
  process.env.ESCALAS_SOLVER_SECRET_FILE = join(secrets, "solver");
  sql = await openSql();
  await seedTenant(sql, fixture);
  await sql.rows(`INSERT INTO "EscalaModuleAccessPolicy" ("tenantId", "mode", "version", "updatedAt") VALUES ($1, 'SCOPED', 7, now())`, [tenantId]);
});

afterAll(async () => {
  await sql.close();
  await db.close();
  rmSync(secrets, { recursive: true, force: true });
});

const revisions = (workspaceId: string) =>
  sql.rows<{ revision: number; status: string; autosave: boolean; input: EscalaInput; hidden: boolean; channel: string; author: string }>(
    `SELECT "revision", "status", "autosave", "input", "restHiddenEmployeeIds" IS NOT NULL AS hidden, "accessChannel" AS channel, "createdById" AS author
     FROM "EscalaRevision" WHERE "workspaceId" = $1 ORDER BY "revision"`,
    [workspaceId],
  );
const workspaceRow = async (workspaceId: string) =>
  (
    await sql.rows<{ revision: number; status: string; branchName: string; state: boolean; updated: string }>(
      `SELECT "revision", "status", "branchName", "workforceState" IS NOT NULL AS state, "updatedAt"::text AS updated FROM "EscalaWorkspace" WHERE "id" = $1`,
      [workspaceId],
    )
  )[0];
const isoOf = (stored: string) => new Date(`${stored.replace(" ", "T")}Z`).toISOString();
const audits = (entityId: string) =>
  sql.rows<{ action: string; metadata: Record<string, unknown> }>(
    `SELECT "action", "metadata" FROM "AuditLog" WHERE "entity" = 'EscalaWorkspace' AND "entityId" = $1 ORDER BY "createdAt"`,
    [entityId],
  );
const renamed = (input: EscalaInput, name: string): EscalaInput => ({ ...input, employees: input.employees.map(person => ({ ...person, name })) });

describe("criação, salvamento, publicação, reabertura, restauração e exclusão", () => {
  let id = "";
  const input = () => servicePeriod("02", "2027-03-01");

  it("cria o rascunho com a primeira revisão e recusa o mesmo período", async () => {
    const created = await createEscala(actor, input());
    id = created.id;
    expect(created).toMatchObject({ revision: 1, status: "DRAFT", approvedPolicyVersionId: null });
    expect(await workspaceRow(id)).toMatchObject({ revision: 1, status: "DRAFT", branchName: "Filial 02", state: false });
    expect(await revisions(id)).toMatchObject([{ revision: 1, status: "DRAFT", autosave: false, hidden: false, channel: "ACCOUNT", author: adminId }]);
    expect(await audits(id)).toEqual([{ action: "CREATE", metadata: { tenantId, revision: 1, employeeCount: 1 } }]);
    await expect(createEscala(actor, input())).rejects.toMatchObject({ code: "ESCALA_ALREADY_EXISTS", status: 409 });
    expect(await sql.rows(`SELECT 1 FROM "EscalaWorkspace" WHERE "tenantId" = $1`, [tenantId])).toHaveLength(1);
  });

  it("abre o planejamento mensal existente em vez de criar outro", async () => {
    const first = await createEscalaMonth(actor, "07", "2027-05");
    expect(first.openedExisting).toBeUndefined();
    const again = await createEscalaMonth(actor, "07", "2027-05");
    expect(again).toMatchObject({ id: first.id, openedExisting: true, revision: 1 });
  });

  it("salva com comparar-e-trocar, agrupa os salvamentos automáticos e ignora o que não mudou", async () => {
    const current = await getEscala(actor, id);
    const second = await saveEscala(actor, id, 1, renamed(current.input, "Bia"));
    expect(second).toMatchObject({ revision: 2, status: "DRAFT" });
    const before = await workspaceRow(id);
    expect(second.updatedAt).toBe(isoOf(before.updated));
    expect(await saveEscala(actor, id, 2, second.input)).toMatchObject({ revision: 2 });
    expect(await workspaceRow(id)).toEqual(before);
    await expect(saveEscala(actor, id, 1, renamed(current.input, "Cida"))).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION", status: 409 });
    await saveEscala(actor, id, 2, renamed(current.input, "Dora"));
    expect((await revisions(id)).map(row => [row.revision, row.autosave])).toEqual([
      [1, false],
      [3, true],
    ]);
    expect((await audits(id)).at(-1)).toMatchObject({ action: "UPDATE", metadata: { revision: 3, previousRevision: 2, groupedAutosave: true } });
  });

  it("só um de dois salvamentos concorrentes da mesma revisão vence", async () => {
    const current = await getEscala(actor, id);
    const results = await Promise.allSettled([
      saveEscala(actor, id, 3, renamed(current.input, "Eva")),
      saveEscala(actor, id, 3, renamed(current.input, "Fabi")),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "ESCALA_STALE_REVISION" } });
    expect((await workspaceRow(id)).revision).toBe(4);
  });

  it("publica uma vez, sem nova revisão ao repetir", async () => {
    const current = await getEscala(actor, id);
    const published = await saveEscala(actor, id, 4, current.input, true);
    expect(published).toMatchObject({ revision: 5, status: "PUBLISHED" });
    expect(await saveEscala(actor, id, 5, published.input, true)).toMatchObject({ revision: 5, status: "PUBLISHED" });
    expect(await workspaceRow(id)).toMatchObject({ revision: 5, status: "PUBLISHED" });
    expect((await revisions(id)).at(-1)).toMatchObject({ revision: 5, status: "PUBLISHED", autosave: false, hidden: false });
    expect((await audits(id)).at(-1)).toMatchObject({ action: "PUBLISH", metadata: { revision: 5, previousRevision: 4 } });
    await expect(saveEscala(actor, id, 5, published.input)).rejects.toMatchObject({ code: "ESCALA_REOPEN_REQUIRED" });
  });

  it("reabre a publicação como rascunho e recusa revisão antiga", async () => {
    await expect(reopenEscalaPublication(actor, id, 4)).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
    const before = await workspaceRow(id);
    const reopened = await reopenEscalaPublication(actor, id, 5);
    expect(reopened).toMatchObject({ revision: 6, status: "DRAFT" });
    const after = await workspaceRow(id);
    expect(after).toMatchObject({ revision: 6, status: "DRAFT" });
    expect(after.updated).not.toBe(before.updated);
    expect(reopened.updatedAt).toBe(isoOf(after.updated));
    const rows = await revisions(id);
    expect(rows.at(-1)?.input).toEqual(rows.at(-2)?.input);
    expect((await audits(id)).at(-1)).toEqual({
      action: "REOPEN_PUBLICATION",
      metadata: { tenantId, revision: 6, previousRevision: 5, approvedPolicyVersionId: null },
    });
    await expect(reopenEscalaPublication(actor, id, 6)).rejects.toMatchObject({ code: "ESCALA_NOT_PUBLISHED" });
  });

  it("lista as revisões pela auditoria da empresa e restaura uma anterior", async () => {
    const listed = await listEscalaRevisions(actor, id);
    expect(listed).toMatchObject({ revision: 6, status: "DRAFT" });
    expect(listed.revisions.map(entry => [entry.revision, entry.status, entry.action, entry.author, entry.current])).toEqual([
      [6, "DRAFT", "Reabertura", "Admin", true],
      [5, "PUBLISHED", "Publicação", "Admin", false],
      [4, "DRAFT", "Salvamento automático", "Admin", false],
      [1, "DRAFT", "Criação", "Admin", false],
    ]);
    const restored = await restoreEscalaRevision(actor, id, 6, 1);
    expect(restored).toMatchObject({ revision: 7, status: "DRAFT", restoredFrom: 1 });
    // Os dados do vínculo (nome) são os atuais, não os da revisão antiga.
    expect(restored.input.employees[0].name).toBe((await revisions(id)).at(-2)?.input.employees[0].name);
    expect((await audits(id)).at(-1)).toEqual({
      action: "RESTORE_REVISION",
      metadata: { tenantId, revision: 7, previousRevision: 6, sourceRevision: 1, approvedPolicyVersionId: null, approvalInvalidated: false },
    });
    expect((await listEscalaRevisions(actor, id)).revisions[0]).toMatchObject({ revision: 7, action: "Restauração", restoredFrom: 1 });
    await expect(restoreEscalaRevision(actor, id, 7, 3)).rejects.toMatchObject({ code: "ESCALA_REVISION_NOT_FOUND" });
  });

  it("exclui sob o bloqueio de publicação da filial, com as revisões e a auditoria", async () => {
    await expect(deleteEscala(actor, id, 6)).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
    const lock = advisoryLock(`escalas-publication:${JSON.stringify([tenantId, "02"])}`);
    expect(await expectToWaitForLock(lock, () => deleteEscala(actor, id, 7))).toEqual({ deletedId: id });
    expect(await workspaceRow(id)).toBeUndefined();
    expect(await revisions(id)).toEqual([]);
    expect((await audits(id)).at(-1)).toEqual({
      action: "DELETE",
      metadata: { tenantId, revision: 7, branchCode: "02", startDate: "2027-03-01", endDate: "2027-03-07", lastPublishedRevision: 5 },
    });
    await expect(getEscala(actor, id)).rejects.toMatchObject({ code: "ESCALA_NOT_FOUND" });
  });
});

describe("cálculo com prova de acesso", () => {
  let id = "";
  const operationRow = async (operationId: string) =>
    (
      await sql.rows<{ state: string; started: boolean; finished: boolean; expectedRevision: number }>(
        `SELECT "state"::text, "startedAt" IS NOT NULL AS started, "finishedAt" IS NOT NULL AS finished, "expectedRevision"
         FROM "EscalaSolveOperation" WHERE "id" = $1::uuid`,
        [operationId],
      )
    )[0];

  beforeAll(async () => {
    const created = await createEscala(actor, { ...servicePeriod("03", "2027-03-01"), generationMode: "HOURS_ONLY", defaultWeeklyHours: 44, assignments: [], demands: [] });
    id = created.id;
  });

  it("vincula a proposta à versão do acesso", async () => {
    const context = await requireEscalaCapability(actor, "schedule.generate", "03");
    const scope = await recheckEscalaGeneration(actor, id, 1);
    expect(scope).toMatchObject({ tenantId, workspaceId: id, revision: 1, approvalId: null, session: "sessao" });
    expect(scope.accessVersion).toBe(
      createHash("sha256")
        .update(stableEscalaJson({ context, policyVersion: 7, accountSecurityVersion: actor.accountSecurityVersion }))
        .digest("hex"),
    );
  });

  it("mantém um cálculo ativo por dono, cancela, expira e limpa os antigos", async () => {
    await expect(startGenerationOperation(actor, owner, id, 2)).rejects.toMatchObject({ code: "ESCALA_REVISION_CONFLICT" });
    const first = await startGenerationOperation(actor, owner, id, 1);
    expect(first).toMatchObject({ state: "CREATED" });
    await expect(startGenerationOperation(actor, owner, id, 1)).rejects.toMatchObject({ code: "SOLVER_BUSY" });
    expect(await cancelGenerationOperation(actor, owner, first.operationId)).toMatchObject({ state: "CANCELLED" });
    expect(await operationRow(first.operationId)).toEqual({ state: "CANCELLED", started: false, finished: true, expectedRevision: 1 });

    const second = await startGenerationOperation(actor, owner, id, 1);
    await sql.rows(`UPDATE "EscalaSolveOperation" SET "expiresAt" = (now() AT TIME ZONE 'UTC') - interval '1 second' WHERE "id" = $1::uuid`, [second.operationId]);
    expect(await generationOperationStatus(actor, owner, second.operationId)).toMatchObject({ state: "TIMED_OUT" });
    expect(await operationRow(second.operationId)).toMatchObject({ state: "TIMED_OUT", finished: true });
    await expect(generationOperationStatus(actor, "0".repeat(64), second.operationId)).rejects.toMatchObject({ code: "ESCALA_OPERATION_NOT_FOUND" });

    await sql.rows(`UPDATE "EscalaSolveOperation" SET "expiresAt" = (now() AT TIME ZONE 'UTC') - interval '2 days' WHERE "id" = $1::uuid`, [first.operationId]);
    const third = await startGenerationOperation(actor, owner, id, 1);
    expect(await operationRow(first.operationId)).toBeUndefined();
    await cancelGenerationOperation(actor, owner, third.operationId);
  });

  it("executa o cálculo de horários e aplica a proposta assinada", async () => {
    const operation = await startGenerationOperation(actor, owner, id, 1);
    const proposal = await runGenerationOperation(actor, owner, operation.operationId, id, 1, new AbortController().signal);
    expect(await operationRow(operation.operationId)).toMatchObject({ state: "COMPLETED", started: true, finished: true });
    await expect(runGenerationOperation(actor, owner, operation.operationId, id, 1, new AbortController().signal)).rejects.toMatchObject({
      code: "ESCALA_OPERATION_CHANGED",
    });
    const applied = await saveEscala(actor, id, 1, proposal.proposalInput, false, { proposalProof: proposal.proposalProof });
    expect(applied).toMatchObject({ revision: 2, status: "DRAFT" });
    expect((await revisions(id)).map(row => [row.revision, row.autosave])).toEqual([
      [1, false],
      [2, false],
    ]);
    await expect(generateEscala(actor, id, 1)).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
  });
});

describe("perfil da filial e retenção operacional", () => {
  it("grava o perfil pela chave composta e audita cada alteração", async () => {
    await saveBranchProfile(actor, "2", { municipality: "ICARAIMA", closesOnSunday: true });
    const stored = () =>
      sql.rows<{ updated: string }>(`SELECT "updatedAt"::text AS updated FROM "EscalaBranchProfile" WHERE "tenantId" = $1`, [tenantId]);
    const firstWrite = await stored();
    await new Promise(resolve => setTimeout(resolve, 10));
    await saveBranchProfile(actor, "02", { municipality: "UMUARAMA", closesOnSunday: false });
    expect(await stored()).not.toEqual(firstWrite);
    expect(await readBranchProfile(tenantId, "02")).toEqual({ municipality: "UMUARAMA", closesOnSunday: false });
    expect(await sql.rows(`SELECT "branchCode" FROM "EscalaBranchProfile" WHERE "tenantId" = $1`, [tenantId])).toEqual([{ branchCode: "02" }]);
    expect(
      await sql.rows(`SELECT "entityId", "metadata" FROM "AuditLog" WHERE "entity" = 'EscalaBranchProfile' AND "userId" = $1 ORDER BY "createdAt"`, [adminId]),
    ).toEqual([
      { entityId: `${tenantId}:02`, metadata: { municipality: "ICARAIMA", closesOnSunday: true } },
      { entityId: `${tenantId}:02`, metadata: { municipality: "UMUARAMA", closesOnSunday: false } },
    ]);
  });

  it("remove só cálculos finais e sessões já vencidos há muito tempo", async () => {
    const id = (await createEscalaMonth(actor, "09", "2027-05")).id;
    const operation = async (state: string, age: string) =>
      (
        await sql.rows<{ id: string }>(
          `INSERT INTO "EscalaSolveOperation" ("id", "tenantId", "workspaceId", "expectedRevision", "ownerKey", "state", "expiresAt", "updatedAt")
           VALUES (gen_random_uuid(), $1, $2, 1, $3, $4::"EscalaSolveState", (now() AT TIME ZONE 'UTC') - $5::interval, now()) RETURNING "id"`,
          [tenantId, id, owner, state, age],
        )
      )[0]?.id;
    const session = async (name: string, age: string) => {
      await sql.rows(
        `INSERT INTO "EscalaModuleSession" ("id", "tenantId", "tokenHash", "expiresAt") VALUES ($1, $2, $1, (now() AT TIME ZONE 'UTC') - $3::interval)`,
        [`${fixture.slug}-${name}`, tenantId, age],
      );
      return `${fixture.slug}-${name}`;
    };
    const oldSolve = await operation("COMPLETED", "3650 days");
    const recentSolve = await operation("FAILED", "1 hour");
    const running = await operation("RUNNING", "3650 days");
    const oldSession = await session("old", "3650 days");
    const recentSession = await session("recent", "29 days");
    const counted = await cleanupExpiredEscalaOperations({ dryRun: true });
    expect(counted.solves).toBeGreaterThanOrEqual(1);
    expect(counted.sessions).toBeGreaterThanOrEqual(1);
    const removed = await cleanupExpiredEscalaOperations();
    expect(removed.solves).toBeGreaterThanOrEqual(1);
    expect(removed.sessions).toBeGreaterThanOrEqual(1);
    const kept = await sql.rows(`SELECT "id" FROM "EscalaSolveOperation" WHERE "id" = ANY($1::uuid[])`, [[oldSolve, recentSolve, running]]);
    expect(kept.map(row => (row as { id: string }).id).sort()).toEqual([recentSolve, running].sort());
    expect(await sql.rows(`SELECT "id" FROM "EscalaModuleSession" WHERE "id" = ANY($1::text[])`, [[oldSession, recentSession]])).toEqual([{ id: recentSession }]);
  });
});
