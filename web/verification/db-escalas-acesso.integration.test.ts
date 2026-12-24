/**
 * Acesso às Escalas e configuração aprovada contra o banco real: escopo por
 * empresa, revogação de sessões, bloqueios, unicidade e comparar-e-trocar.
 * As expectativas foram registradas com o Prisma 7.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import type { AppSession } from "@/auth";
import { db } from "@/lib/db";
import { allowedBranches, branchPermission, type EscalaActor, requireEscalaCapability } from "@/lib/escalas/access/access";
import { getEscalaAccountClientAccess } from "@/lib/escalas/access/account-access-view.server";
import { revokeEscalaModuleSessionCookie } from "@/lib/escalas/access/module-session";
import { administerEscalaOperators, listEscalaOperators } from "@/lib/escalas/access/operator-admin-service";
import { createEscalaScopedModuleSession, EscalaLoginRejectionLimitError } from "@/lib/escalas/access/operator-session-issuer";
import { verifyEscalaScopedSessionCookie } from "@/lib/escalas/access/operator-session-store";
import { administerEscalaApproval, inputFromEscalaApproval, listEscalaApprovals, loadEscalaApproval } from "@/lib/escalas/policy/approved-policy-service";
import { openSql } from "./db-test-support";
import { advisoryLock, decemberInput, escalasTenant, expectToWaitForLock, insertWorkspace, seedTenant } from "./db-escalas-support";

const fixture = escalasTenant("escacesso");
const uid = (name: string) => `${fixture.slug}-${name}`;
const { tenantId, foreignTenantId, adminId, operatorId, admin, account, outsider } = fixture;
const accessLock = advisoryLock(`escala-access:${tenantId}`);
let sql: Awaited<ReturnType<typeof openSql>>;

beforeAll(async () => {
  process.env.DEFAULT_TENANT_SLUG = fixture.slug;
  process.env.UNIMED_ACCESS_COOKIE_SECRET = "e".repeat(48);
  sql = await openSql();
  await sql.rows(`DELETE FROM "ApiRateLimitBucket" WHERE "key" LIKE 'escacesso%'`);
  await seedTenant(sql, fixture);
});

afterAll(async () => {
  await sql.rows(`DELETE FROM "ApiRateLimitBucket" WHERE "key" LIKE 'escacesso%'`);
  await sql.close();
  await db.close();
});

const liveSessions = async (operator: string) =>
  (await sql.rows<{ n: number }>(`SELECT count(*)::int AS n FROM "EscalaModuleSession" WHERE "operatorId" = $1 AND "revokedAt" IS NULL`, [operator]))[0]!.n;

describe("autorização de conta", () => {
  it("fica restrita à empresa e à filial concedida", async () => {
    await sql.rows(
      `INSERT INTO "EscalaBranchAccess" ("id", "tenantId", "userId", "branchCode", "role", "updatedAt") VALUES ($3, $1, $2, '07', 'PLANNER', now())`,
      [tenantId, operatorId, uid("grant")],
    );
    await expect(requireEscalaCapability(admin, "settings.manage")).resolves.toMatchObject({ tenantId, mode: "ADMIN_ONLY" });
    expect(admin.accountSecurityVersion).toBe(0);
    expect(await allowedBranches(admin)).toBeNull();
    expect(await allowedBranches(account)).toEqual([]);

    await sql.rows(`INSERT INTO "EscalaModuleAccessPolicy" ("tenantId", "mode", "updatedAt") VALUES ($1, 'SCOPED', now())`, [tenantId]);
    expect(await allowedBranches(account)).toEqual(["07"]);
    expect(await branchPermission(account, "7")).toEqual({ canEdit: true, canPublish: true });
    await expect(branchPermission(account, "08")).rejects.toMatchObject({ code: "ESCALA_BRANCH_FORBIDDEN" });
    await expect(requireEscalaCapability({ ...admin, tenantId: foreignTenantId }, "access.manage")).rejects.toMatchObject({ status: 403 });

    const session = { user: { id: operatorId, tenantId, role: "OPERATOR", status: "ACTIVE" }, expires: "2030-01-01T00:00:00Z" } as AppSession;
    expect((await getEscalaAccountClientAccess(session))?.branches.map(branch => branch.code)).toEqual(["07"]);
    await sql.rows(`DELETE FROM "EscalaModuleAccessPolicy" WHERE "tenantId" = $1`, [tenantId]);
    expect((await getEscalaAccountClientAccess(session))?.branches).toEqual([]);
  });

  it("recusa a conta que mudou de versão de segurança ou foi bloqueada", async () => {
    const actor: EscalaActor = { ...admin, accountSecurityVersion: 7 };
    await expect(requireEscalaCapability(actor, "settings.manage")).rejects.toMatchObject({ status: 403, code: "ESCALA_ACCESS_REQUIRED" });
    await sql.rows(`UPDATE "User" SET "status" = 'BLOCKED' WHERE "id" = $1`, [operatorId]);
    await expect(allowedBranches(account)).rejects.toMatchObject({ status: 403 });
    await sql.rows(`UPDATE "User" SET "status" = 'ACTIVE' WHERE "id" = $1`, [operatorId]);
  });
});

describe("cadastro de operadores", () => {
  const create = (username: string, branchGrants: unknown[] = [{ branchCode: "002", active: true, capabilities: ["workspace.read", "workspace.save"] }]) =>
    administerEscalaOperators(admin, { action: "CREATE_OPERATOR", username, displayName: `Pessoa ${username}`, active: true, branchGrants });
  const find = async (username: string) => (await listEscalaOperators(admin)).operators.find(operator => operator.username === username)!;

  it("troca o modo com comparar-e-trocar e soma a versão", async () => {
    await expect(administerEscalaOperators(admin, { action: "SET_ACCESS_MODE", mode: "SCOPED", expectedVersion: 3 })).rejects.toMatchObject({
      status: 409,
      code: "ESCALA_STALE_REVISION",
    });
    expect((await administerEscalaOperators(admin, { action: "SET_ACCESS_MODE", mode: "SCOPED", expectedVersion: 0 })).policy).toEqual({
      mode: "SCOPED",
      version: 1,
    });
    expect((await administerEscalaOperators(admin, { action: "SET_ACCESS_MODE", mode: "SCOPED", expectedVersion: 1 })).policy).toEqual({
      mode: "SCOPED",
      version: 2,
    });
    await expect(administerEscalaOperators(account, { action: "SET_ACCESS_MODE", mode: "ADMIN_ONLY", expectedVersion: 2 })).rejects.toMatchObject({
      status: 403,
    });
  });

  it("exige filial conhecida na própria empresa e responde 409 ao nome repetido", async () => {
    await expect(create("maria")).rejects.toMatchObject({ status: 422, code: "ESCALA_BRANCH_FORBIDDEN" });
    expect(await sql.rows(`SELECT 1 FROM "EscalaOperator" WHERE "tenantId" = $1`, [tenantId])).toEqual([]);
    await insertWorkspace(sql, fixture, uid("ws"), decemberInput());

    await create("maria");
    const maria = await find("maria");
    expect(maria).toEqual({
      id: expect.stringMatching(/^c/),
      username: "maria",
      displayName: "Pessoa maria",
      active: true,
      permissionVersion: 1,
      branchGrants: [{ branchCode: "02", active: true, capabilities: ["workspace.read", "workspace.save"] }],
    });
    await expect(create("MARIA")).rejects.toMatchObject({ status: 409, code: "ESCALA_OPERATOR_EXISTS" });

    // Lista vazia continua sendo lista (não NULL) e volta vazia.
    await create("sem-acesso", [{ branchCode: "02", active: false, capabilities: [] }]);
    expect((await find("sem-acesso")).branchGrants).toEqual([{ branchCode: "02", active: false, capabilities: [] }]);
    expect(await sql.rows(`SELECT "capabilities" FROM "EscalaOperatorBranchGrant" WHERE "tenantId" = $1 AND NOT "active"`, [tenantId])).toEqual([
      { capabilities: [] },
    ]);
  });

  it("só aceita uma de duas alterações concorrentes e revoga as sessões", async () => {
    const maria = await find("maria");
    const session = await createEscalaScopedModuleSession("maria");
    expect(session).not.toBeNull();
    const rename = (displayName: string) =>
      administerEscalaOperators(admin, {
        action: "UPDATE_OPERATOR",
        operatorId: maria.id,
        expectedPermissionVersion: 1,
        username: "maria",
        displayName,
        active: true,
      });
    const results = await Promise.allSettled([rename("Primeira"), rename("Segunda")]);
    expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { status: 409, code: "ESCALA_STALE_REVISION" } });
    expect((await find("maria")).permissionVersion).toBe(2);
    expect(await liveSessions(maria.id)).toBe(0);
    expect(await verifyEscalaScopedSessionCookie(session!.value)).toBeNull();

    await expect(
      administerEscalaOperators(admin, { action: "REVOKE_SESSIONS", operatorId: "outro-cadastro", expectedPermissionVersion: 1 }),
    ).rejects.toMatchObject({ status: 404 });
    await administerEscalaOperators(admin, {
      action: "REPLACE_BRANCH_GRANTS",
      operatorId: maria.id,
      expectedPermissionVersion: 2,
      branchGrants: [{ branchCode: "02", active: true, capabilities: ["workspace.read"] }],
    });
    expect((await find("maria")).branchGrants).toEqual([{ branchCode: "02", active: true, capabilities: ["workspace.read"] }]);
    expect((await sql.rows(`SELECT 1 FROM "AuditLog" WHERE "entity" = 'EscalaModuleAccessPolicy' AND "entityId" = $1`, [tenantId])).length).toBe(6);
  });

  it("serializa a alteração pelo bloqueio de acesso da empresa", async () => {
    const maria = await find("maria");
    await expectToWaitForLock(accessLock, () =>
      administerEscalaOperators(admin, { action: "REVOKE_SESSIONS", operatorId: maria.id, expectedPermissionVersion: maria.permissionVersion }),
    );
  });
});

describe("sessão nominal", () => {
  const idOf = async (username: string) => (await listEscalaOperators(admin)).operators.find(operator => operator.username === username)!.id;
  const actorFor = (moduleSessionId: string): EscalaActor => ({ userId: null, tenantId, admin: false, moduleSessionId });

  it("emite, relê e autoriza com instantes em UTC, e revoga pelo cookie", async () => {
    const before = Date.now();
    const session = await expectToWaitForLock(accessLock, () => createEscalaScopedModuleSession(" MARIA "));
    expect(session!.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 480 * 60_000);
    const resolved = await verifyEscalaScopedSessionCookie(session!.value);
    expect(resolved).toMatchObject({ kind: "resolved", sessionId: session!.id, expiresAtMs: session!.expiresAt.getTime() });
    expect(resolved!.principal.branchGrants).toEqual([
      { tenantId, operatorId: await idOf("maria"), branchCode: "02", active: true, capabilities: ["workspace.read"] },
    ]);
    expect(await allowedBranches(actorFor(session!.id))).toEqual(["02"]);
    await expect(allowedBranches({ ...actorFor(session!.id), tenantId: foreignTenantId })).rejects.toMatchObject({ status: 401 });

    process.env.DEFAULT_TENANT_SLUG = `${fixture.slug}-outra`;
    expect(await verifyEscalaScopedSessionCookie(session!.value)).toBeNull();
    process.env.DEFAULT_TENANT_SLUG = fixture.slug;

    await expectToWaitForLock(accessLock, () => revokeEscalaModuleSessionCookie(session!.value));
    expect(await verifyEscalaScopedSessionCookie(session!.value)).toBeNull();
    await expect(allowedBranches(actorFor(session!.id))).rejects.toMatchObject({ status: 401 });
    const [row] = await sql.rows<{ recent: boolean }>(
      `SELECT abs(extract(epoch FROM ("revokedAt" - (now() AT TIME ZONE 'UTC')))) < 60 AS recent FROM "EscalaModuleSession" WHERE "id" = $1`,
      [session!.id],
    );
    expect(row).toEqual({ recent: true });
  });

  it("guarda no máximo 20 sessões ativas por operador", async () => {
    const maria = await idOf("maria");
    const first = await createEscalaScopedModuleSession("maria");
    for (let index = 0; index < 19; index += 1) await createEscalaScopedModuleSession("maria");
    expect(await liveSessions(maria)).toBe(20);
    expect(await verifyEscalaScopedSessionCookie(first!.value)).not.toBeNull();
    await createEscalaScopedModuleSession("maria");
    expect(await liveSessions(maria)).toBe(20);
    expect(await verifyEscalaScopedSessionCookie(first!.value)).toBeNull();
  });

  it("conta as recusas sob o mesmo bloqueio e para na quinta", async () => {
    const key = uid("recusas");
    for (let index = 0; index < 5; index += 1) expect(await createEscalaScopedModuleSession("ninguem", key)).toBeNull();
    const [bucket] = await sql.rows<{ count: number; reset: string; window: boolean }>(
      `SELECT "count", "resetAt"::text AS reset,
              abs(extract(epoch FROM ("resetAt" - (now() AT TIME ZONE 'UTC'))) - 300) < 30 AS window
       FROM "ApiRateLimitBucket" WHERE "key" = $1`,
      [key],
    );
    expect(bucket).toMatchObject({ count: 5, window: true });
    const failure = await createEscalaScopedModuleSession("maria", key).catch(error => error);
    expect(failure).toBeInstanceOf(EscalaLoginRejectionLimitError);
    expect(`${failure.resetAt.toISOString().replace("T", " ").replace("Z", "")}`.startsWith(bucket!.reset)).toBe(true);
  });

  it("recusa operador sem permissão de leitura e sessão antiga sem operador", async () => {
    const session = await createEscalaScopedModuleSession("maria");
    expect(await createEscalaScopedModuleSession("sem-acesso")).toBeNull();
    await sql.rows(`UPDATE "EscalaModuleSession" SET "operatorId" = NULL, "permissionVersion" = NULL, "accessPolicyVersion" = NULL WHERE "id" = $1`, [session!.id]);
    expect(await verifyEscalaScopedSessionCookie(session!.value)).toBeNull();
    await expect(allowedBranches(actorFor(session!.id))).rejects.toMatchObject({ status: 401 });
  });

  it("derruba as sessões quando o modo muda", async () => {
    const session = await createEscalaScopedModuleSession("maria");
    const version = (await listEscalaOperators(admin)).policy.version;
    await administerEscalaOperators(admin, { action: "SET_ACCESS_MODE", mode: "SCOPED", expectedVersion: version });
    expect(await liveSessions(await idOf("maria"))).toBe(0);
    expect(await verifyEscalaScopedSessionCookie(session!.value)).toBeNull();
  });
});

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

describe("configuração aprovada", () => {
  const approve = (origin: { workspaceId: string; revision: number } | null = null, input = decemberInput(), actor = admin) =>
    administerEscalaApproval(actor, {
      action: "APPROVE",
      input,
      origin,
      selectedSeedAssignments: [],
      regimeModelSelections: [{ id: "model", label: "Aprovado 40h", employeeId: "person" }],
    }) as Promise<{ policy: { id: string; version: number; approvedAt: string } }>;
  const scope = () => {
    const { branchCode, startDate, endDate, visibleMonth, periodMode } = decemberInput();
    return { branchCode, startDate, endDate, visibleMonth, periodMode };
  };

  it("numera as versões, relê com o mesmo instante e restringe à empresa", async () => {
    const [first, second] = await Promise.all([approve(), approve()]);
    expect([first.policy.version, second.policy.version].sort()).toEqual([1, 2]);
    const loaded = await loadEscalaApproval(admin, first.policy.id);
    expect(loaded.row).toMatchObject({ id: first.policy.id, tenantId, branchCode: "02", visibleMonth: "2026-12", revokedAt: null, originRevision: null });
    expect(loaded.row.approvedAt.toISOString()).toBe(first.policy.approvedAt);
    expect(loaded.snapshot.provenance.approvedById).toBe(adminId);
    await expect(loadEscalaApproval(admin, first.policy.id, undefined, scope())).resolves.toBeDefined();
    await expect(loadEscalaApproval(admin, first.policy.id, undefined, { ...scope(), branchCode: "03" })).rejects.toMatchObject({
      status: 403,
      code: "ESCALA_PROTECTED_INPUT",
    });
    await expect(loadEscalaApproval(outsider, first.policy.id)).rejects.toMatchObject({ code: "ESCALA_CONFIG_APPROVAL_REQUIRED" });
    expect((await inputFromEscalaApproval(admin, first.policy.id)).branchCode).toBe("02");

    const listed = await listEscalaApprovals(admin, "02", "2026-11-30", "2027-01-03");
    expect(listed.policies.map(policy => policy.version)).toEqual([2, 1]);
    expect(listed.policies[0]!.regimeModels).toEqual([{ id: "model", label: "Aprovado 40h" }]);
    await expect(approve(null, decemberInput(), account)).rejects.toMatchObject({ status: 403 });
  });

  it("revoga uma vez e recusa a leitura depois", async () => {
    const { policy } = await approve();
    await expect(administerEscalaApproval(outsider, { action: "REVOKE", id: policy.id })).rejects.toMatchObject({ status: 404 });
    expect(await administerEscalaApproval(admin, { action: "REVOKE", id: policy.id })).toEqual({ revoked: true });
    const revokedAt = () => sql.rows(`SELECT "revokedAt"::text AS at FROM "EscalaBranchPolicyVersion" WHERE "id" = $1`, [policy.id]);
    const first = await revokedAt();
    await administerEscalaApproval(admin, { action: "REVOKE", id: policy.id });
    expect(await revokedAt()).toEqual(first);
    await expect(loadEscalaApproval(admin, policy.id)).rejects.toMatchObject({ code: "ESCALA_CONFIG_REVOKED" });
    expect((await sql.rows(`SELECT 1 FROM "AuditLog" WHERE "entity" = 'EscalaBranchPolicyVersion' AND "entityId" = $1`, [policy.id])).length).toBe(3);
  });

  it("converte a versão ocupada por fora em 409", async () => {
    const { policy } = await approve();
    const holder = await openSql();
    try {
      await holder.rows("BEGIN");
      await holder.rows(
        `INSERT INTO "EscalaBranchPolicyVersion" ("id", "tenantId", "branchCode", "startDate", "endDate", "visibleMonth", "version",
           "snapshotSchemaVersion", "snapshot", "snapshotHash", "approvedById", "approvedAt")
         SELECT $2, "tenantId", "branchCode", "startDate", "endDate", "visibleMonth", "version" + 1,
           "snapshotSchemaVersion", "snapshot", "snapshotHash", "approvedById", "approvedAt" FROM "EscalaBranchPolicyVersion" WHERE "id" = $1`,
        [policy.id, uid("ocupada")],
      );
      const pending = approve().catch(error => error);
      await new Promise(resolve => setTimeout(resolve, 500));
      await holder.rows("COMMIT");
      expect(await pending).toMatchObject({ status: 409, code: "ESCALA_STALE_REVISION" });
    } finally {
      await holder.close();
    }
  });

  it("confere a origem contra a revisão gravada e espera o bloqueio de acesso", async () => {
    const origin = { workspaceId: uid("ws"), revision: 1 };
    await expect(approve({ ...origin, revision: 2 })).rejects.toMatchObject({ status: 409, code: "ESCALA_STALE_REVISION" });
    await expect(approve(origin, { ...decemberInput(), branchName: "Outro" })).rejects.toMatchObject({ status: 409 });
    const approved = await expectToWaitForLock(accessLock, () => approve(origin));
    expect((await loadEscalaApproval(admin, approved.policy.id)).row).toMatchObject({ originWorkspaceId: uid("ws"), originRevision: 1 });
  });

  it("segue a cadeia de uma configuração herdada até o mês anterior", async () => {
    const parent = (await approve()).policy;
    const loaded = await loadEscalaApproval(admin, parent.id);
    // A revisão do mês anterior aponta para a aprovação original.
    await sql.rows(`UPDATE "EscalaRevision" SET "approvedPolicyVersionId" = $1 WHERE "id" = $2`, [parent.id, uid("ws-1")]);
    const next = { startDate: "2026-12-28", endDate: "2027-01-31", visibleMonth: "2027-01" };
    const snapshot = {
      ...loaded.snapshot,
      configuration: { ...loaded.snapshot.configuration, ...next, carriedApproval: true },
      provenance: { ...loaded.snapshot.provenance, origin: { workspaceId: uid("ws"), revision: 1 } },
    };
    await sql.rows(
      `INSERT INTO "EscalaBranchPolicyVersion" ("id", "tenantId", "branchCode", "startDate", "endDate", "visibleMonth", "version",
         "snapshotSchemaVersion", "snapshot", "snapshotHash", "approvedById", "approvedAt", "originWorkspaceId", "originRevision")
       VALUES ($9, $1, '02', $2, $3, $4, 1, 1, $5, $6, $7, $8, $10, 1)`,
      [
        tenantId,
        next.startDate,
        next.endDate,
        next.visibleMonth,
        JSON.stringify(snapshot),
        createHash("sha256").update(canonical(snapshot), "utf8").digest("hex"),
        adminId,
        parent.approvedAt.replace("Z", ""),
        uid("herdada"),
        uid("ws"),
      ],
    );
    expect((await loadEscalaApproval(admin, uid("herdada"))).row).toMatchObject({ id: uid("herdada"), originRevision: 1 });
    await administerEscalaApproval(admin, { action: "REVOKE", id: parent.id });
    await expect(loadEscalaApproval(admin, uid("herdada"))).rejects.toMatchObject({ code: "ESCALA_CONFIG_REVOKED" });
  });
});
