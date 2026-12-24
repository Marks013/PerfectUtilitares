import { z } from "zod";
import { db } from "@/lib/db";
import { isUniqueViolation, requireRecord } from "@/lib/db-errors";
import { fromDbList } from "@/lib/db-values";
import { lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "./access";
import { canonicalBranchCode } from "../branch/branch-code";
import { parseEscalaOperatorAdminCommand } from "./operator-admin-input";
import { EscalaError } from "../errors";

const modeCommand = z.strictObject({
  action: z.literal("SET_ACCESS_MODE"),
  mode: z.enum(["ADMIN_ONLY", "SCOPED"]),
  expectedVersion: z.number().int().min(0).max(2_147_483_646),
});
const conflict = () => new EscalaError(409, "ESCALA_STALE_REVISION", "O cadastro mudou. Atualize antes de salvar.");
const operatorOrder = new Intl.Collator("pt-BR", { numeric: true, sensitivity: "base" });

function firstActiveBranch(grants: readonly { active: boolean; branchCode: string }[]) {
  return grants.reduce<string | undefined>((first, grant) => {
    if (!grant.active) return first;
    const branch = canonicalBranchCode(grant.branchCode);
    return branch && (first === undefined || operatorOrder.compare(branch, first) < 0) ? branch : first;
  }, undefined);
}

export async function listEscalaOperators(actor: EscalaActor) {
  await requireEscalaCapability(actor, "access.manage");
  const [policy, operators] = await Promise.all([
    db.orm.public.EscalaModuleAccessPolicy.first({ tenantId: actor.tenantId }),
    db.orm.public.EscalaOperator.where({ tenantId: actor.tenantId })
      .select("id", "usernameNormalized", "displayName", "active", "permissionVersion")
      .include("branchGrants", grants => grants.select("branchCode", "active", "capabilities"))
      .all(),
  ]);
  const sorted = operators
    .map(operator => ({ operator, branch: firstActiveBranch(operator.branchGrants) }))
    .sort(
      (a, b) =>
        Number(a.branch === undefined) - Number(b.branch === undefined) ||
        operatorOrder.compare(a.branch ?? "", b.branch ?? "") ||
        operatorOrder.compare(a.operator.displayName, b.operator.displayName) ||
        operatorOrder.compare(a.operator.usernameNormalized, b.operator.usernameNormalized) ||
        a.operator.id.localeCompare(b.operator.id),
    );
  return {
    policy: { mode: policy?.mode ?? "ADMIN_ONLY", version: policy?.version ?? 0 },
    operators: sorted.map(({ operator: { usernameNormalized, ...operator } }) => ({
      ...operator,
      branchGrants: operator.branchGrants.map(grant => ({ ...grant, capabilities: fromDbList(grant.capabilities) })),
      username: usernameNormalized,
    })),
  };
}

export async function administerEscalaOperators(actor: EscalaActor, value: unknown) {
  const mode = modeCommand.safeParse(value);
  const parsed = parseEscalaOperatorAdminCommand(value);
  if (!mode.success && !parsed.ok) throw new EscalaError(400, "INVALID_OPERATOR_COMMAND", "Comando de administração inválido.");
  await db
    .transaction(
      async tx => {
        const orm = tx.orm.public;
        await lockEscalaAccess(tx, actor.tenantId);
        await requireEscalaCapability(actor, "access.manage", undefined, tx);
        const now = new Date();
        if (mode.success) {
          const policy = await orm.EscalaModuleAccessPolicy.first({ tenantId: actor.tenantId });
          if ((policy?.version ?? 0) !== mode.data.expectedVersion) throw conflict();
          if (policy)
            requireRecord(
              await orm.EscalaModuleAccessPolicy.where({ tenantId: actor.tenantId }).updateFirst((row, { fns }) => ({
                mode: mode.data.mode,
                version: fns.raw`${row.version} + 1`.returns("pg/int4@1"),
              })),
            );
          else await orm.EscalaModuleAccessPolicy.create({ tenantId: actor.tenantId, mode: mode.data.mode, version: 1 });
          await orm.EscalaModuleSession.where({ tenantId: actor.tenantId, revokedAt: null }).updateAndCount({ revokedAt: now });
        } else if (parsed.ok) {
          const command = parsed.command;
          if ("branchGrants" in command)
            for (const grant of command.branchGrants) {
              const [workspace, approved] = await Promise.all([
                orm.EscalaWorkspace.where({ tenantId: actor.tenantId, branchCode: grant.branchCode }).aggregate(a => ({ n: a.count() })),
                orm.EscalaBranchPolicyVersion.where({ tenantId: actor.tenantId, branchCode: grant.branchCode, revokedAt: null }).aggregate(a => ({
                  n: a.count(),
                })),
              ]);
              if (!workspace.n && !approved.n)
                throw new EscalaError(422, "ESCALA_BRANCH_FORBIDDEN", "A filial não possui referência administrativa cadastrada.");
            }
          if (command.action === "CREATE_OPERATOR") {
            const operator = await orm.EscalaOperator.select("id").create({
              tenantId: actor.tenantId,
              usernameNormalized: command.usernameNormalized,
              displayName: command.displayName,
              active: command.active,
            });
            // Both foreign keys share tenantId. Persist grants explicitly in this same transaction.
            if (command.branchGrants.length)
              await orm.EscalaOperatorBranchGrant.createAndCount(
                command.branchGrants.map(grant => ({ ...grant, tenantId: actor.tenantId, operatorId: operator.id })),
              );
          } else {
            const operator = await orm.EscalaOperator.first({ tenantId: actor.tenantId, id: command.operatorId });
            if (!operator) throw new EscalaError(404, "ESCALA_OPERATOR_NOT_FOUND", "Cadastro não encontrado.");
            if (operator.permissionVersion !== command.expectedPermissionVersion || operator.permissionVersion >= 2_147_483_647) throw conflict();
            const updated = await orm.EscalaOperator.where({
              tenantId: actor.tenantId,
              id: operator.id,
              permissionVersion: command.expectedPermissionVersion,
            }).updateAndCount((row, { fns }) => ({
              permissionVersion: fns.raw`${row.permissionVersion} + 1`.returns("pg/int4@1"),
              ...(command.action === "UPDATE_OPERATOR"
                ? { usernameNormalized: command.usernameNormalized, displayName: command.displayName, active: command.active }
                : {}),
            }));
            if (updated !== 1) throw conflict();
            if (command.action === "REPLACE_BRANCH_GRANTS") {
              await orm.EscalaOperatorBranchGrant.where({ tenantId: actor.tenantId, operatorId: operator.id }).deleteAndCount();
              if (command.branchGrants.length)
                await orm.EscalaOperatorBranchGrant.createAndCount(
                  command.branchGrants.map(grant => ({ ...grant, tenantId: actor.tenantId, operatorId: operator.id })),
                );
            }
            await orm.EscalaModuleSession.where({ tenantId: actor.tenantId, operatorId: operator.id, revokedAt: null }).updateAndCount({ revokedAt: now });
          }
        }
        await orm.AuditLog.create({
          userId: actor.userId,
          action: "UPDATE",
          entity: "EscalaModuleAccessPolicy",
          entityId: actor.tenantId,
          metadata: { tenantId: actor.tenantId, command: mode.success ? mode.data.action : parsed.ok ? parsed.command.action : "INVALID" },
        });
      },
      { isolationLevel: "ReadCommitted", timeout: 15_000 },
    )
    .catch((error: unknown) => {
      if (isUniqueViolation(error)) throw new EscalaError(409, "ESCALA_OPERATOR_EXISTS", "Já existe um cadastro com esse nome nesta empresa.");
      throw error;
    });
  return listEscalaOperators(actor);
}
