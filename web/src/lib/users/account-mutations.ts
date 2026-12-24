import { db, type DatabaseExecutor, type ModelFields, type Transaction } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";

/** Campos públicos de um usuário na administração, com a empresa. */
export function adminUsers(executor: DatabaseExecutor = db) {
  return executor.orm.public.User.select("id", "tenantId", "email", "name", "role", "status", "createdAt", "updatedAt").include("tenant", tenant =>
    tenant.select("id", "name", "slug"),
  );
}

type AdminUser = Pick<ModelFields["User"], "id" | "tenantId" | "email" | "name" | "role" | "status" | "createdAt" | "updatedAt"> & {
  tenant: Pick<ModelFields["Tenant"], "id" | "name" | "slug"> | null;
};

type AdminUserUpdateData = {
  email?: string;
  tenantId?: string;
  name?: string;
  role?: "ADMIN" | "OPERATOR";
  status?: "ACTIVE" | "BLOCKED" | "BANNED";
};

type UpdateAdminUserInput = {
  targetUserId: string;
  actorUserId: string;
  data: AdminUserUpdateData;
};

type AccountRefusal = "USER_NOT_FOUND" | "LAST_ACTIVE_ADMIN" | "ESCALA_POLICY_APPROVER";

export type UpdateAdminUserResult =
  | {
      ok: true;
      user: AdminUser;
    }
  | { ok: false; reason: AccountRefusal };

type DeleteAccountInput = {
  targetUserId: string;
  actorUserId: string;
  action: "DELETE" | "SELF_DELETE";
};

type DeletedUser = {
  id: string;
  email: string;
  tenantId: string | null;
  role: "ADMIN" | "OPERATOR";
  status: "ACTIVE" | "BLOCKED" | "BANNED";
};

export type DeleteAccountResult = { ok: true; user: DeletedUser } | { ok: false; reason: AccountRefusal };

/** An approved policy keeps its approver by (company, user): the database refuses to delete or move that user. */
async function approvedEscalaPolicy(tx: Transaction, userId: string) {
  const { total } = await tx.orm.public.EscalaBranchPolicyVersion.where({ approvedById: userId }).aggregate(policy => ({ total: policy.count() }));
  return total > 0;
}

async function activeAdminCount(tx: Transaction) {
  const { total } = await tx.orm.public.User.where({ role: "ADMIN", status: "ACTIVE" }).aggregate(user => ({ total: user.count() }));
  return total;
}

async function lockActiveAdminInvariant(tx: Transaction) {
  await tx.query(
    tx.raw.sql`SELECT pg_advisory_xact_lock(hashtext('perfectutilitares:active-admin-mutation'))::text AS "lock"`.returnsRow({ lock: "pg/text@1" }).build(),
  );
}

export async function updateUserWithAdminInvariant({ targetUserId, actorUserId, data }: UpdateAdminUserInput): Promise<UpdateAdminUserResult> {
  return db.transaction(
    async tx => {
      await lockActiveAdminInvariant(tx);

      const currentUser = await tx.orm.public.User.select("id", "tenantId", "role", "status").first({ id: targetUserId });
      if (!currentUser) {
        return { ok: false, reason: "USER_NOT_FOUND" } as const;
      }

      if (data.tenantId !== undefined && data.tenantId !== currentUser.tenantId && (await approvedEscalaPolicy(tx, targetUserId))) {
        return { ok: false, reason: "ESCALA_POLICY_APPROVER" } as const;
      }

      const removesActiveAdmin =
        currentUser.role === "ADMIN" && currentUser.status === "ACTIVE" && (data.role === "OPERATOR" || data.status === "BLOCKED" || data.status === "BANNED");

      if (removesActiveAdmin && (await activeAdminCount(tx)) <= 1) {
        return { ok: false, reason: "LAST_ACTIVE_ADMIN" } as const;
      }

      const user = requireRecord(await adminUsers(tx).where({ id: targetUserId }).updateFirst(data));

      await tx.orm.public.AuditLog.create({
        userId: actorUserId,
        action: "UPDATE",
        entity: "User",
        entityId: user.id,
        metadata: {
          email: user.email,
          tenantId: user.tenantId,
          role: user.role,
          status: user.status,
        },
      });

      return { ok: true, user } as const;
    },
    { isolationLevel: "ReadCommitted" },
  );
}

export async function deleteAccountWithAdminInvariant({ targetUserId, actorUserId, action }: DeleteAccountInput): Promise<DeleteAccountResult> {
  return db.transaction(
    async tx => {
      await lockActiveAdminInvariant(tx);

      const user = await tx.orm.public.User.select("id", "email", "tenantId", "role", "status").first({ id: targetUserId });
      if (!user) {
        return { ok: false, reason: "USER_NOT_FOUND" } as const;
      }

      if (user.role === "ADMIN" && user.status === "ACTIVE" && (await activeAdminCount(tx)) <= 1) {
        return { ok: false, reason: "LAST_ACTIVE_ADMIN" } as const;
      }

      if (await approvedEscalaPolicy(tx, targetUserId)) {
        return { ok: false, reason: "ESCALA_POLICY_APPROVER" } as const;
      }

      await tx.orm.public.AuditLog.create({
        userId: actorUserId,
        action,
        entity: "User",
        entityId: user.id,
        metadata: {
          email: user.email,
          tenantId: user.tenantId,
          role: user.role,
          status: user.status,
        },
      });
      requireRecord(await tx.orm.public.User.where({ id: targetUserId }).select("id").deleteFirst());

      return {
        ok: true,
        user,
      } as const;
    },
    { isolationLevel: "ReadCommitted" },
  );
}
