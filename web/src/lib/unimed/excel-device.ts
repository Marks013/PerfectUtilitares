import { randomBytes } from "node:crypto";
import { jsonError } from "@/lib/api/security";
import { hashToken } from "@/lib/auth/token-hash";
import { and, db, or } from "@/lib/db";
import type { UnimedExcelSnapshotScope } from "@/lib/unimed/types";

const TOKEN_PREFIX = "pu_unimed_";
const LAST_USED_WRITE_INTERVAL_MS = 15 * 60_000;

function hashDeviceToken(token: string, scope: UnimedExcelSnapshotScope) {
  // Older servers only hash the raw token and always return a full snapshot.
  return hashToken(scope === "CALCULATION" ? `unimed-excel:calculation:v1\0${token}` : token);
}

export function createUnimedExcelToken(scope: UnimedExcelSnapshotScope) {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return {
    token,
    tokenHash: hashDeviceToken(token, scope),
    tokenPrefix: `${token.slice(0, TOKEN_PREFIX.length + 8)}...`,
  };
}

export async function authenticateUnimedExcelDevice(request: Request) {
  const authorization = request.headers.get("authorization")?.trim() ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  const token = match?.[1]?.trim();

  if (!token?.startsWith(TOKEN_PREFIX) || token.length > 256) {
    return {
      ok: false as const,
      response: jsonError(401, "UNIMED_EXCEL_UNAUTHORIZED", "A planilha não está autorizada. Gere uma nova autorização nas configurações da Unimed."),
    };
  }

  const now = new Date();
  const fullHash = hashDeviceToken(token, "FULL");
  const calculationHash = hashDeviceToken(token, "CALCULATION");
  const device = await db.orm.public.UnimedExcelDevice.where(row =>
    and(
      or(and(row.snapshotScope.eq("FULL"), row.tokenHash.eq(fullHash)), and(row.snapshotScope.eq("CALCULATION"), row.tokenHash.eq(calculationHash))),
      row.revokedAt.isNull(),
      row.expiresAt.gt(now),
    ),
  )
    .select("id", "tenantId", "label", "snapshotScope", "lastUsedAt")
    .first();

  if (!device) {
    return {
      ok: false as const,
      response: jsonError(401, "UNIMED_EXCEL_UNAUTHORIZED", "A autorização desta planilha expirou ou foi revogada. Gere uma nova nas configurações da Unimed."),
    };
  }

  if (!device.lastUsedAt || now.getTime() - device.lastUsedAt.getTime() >= LAST_USED_WRITE_INTERVAL_MS) {
    await db.orm.public.UnimedExcelDevice.where({ id: device.id, revokedAt: null }).updateAndCount({ lastUsedAt: now });
  }

  return {
    ok: true as const,
    deviceId: device.id,
    tenantId: device.tenantId,
    label: device.label,
    snapshotScope: device.snapshotScope,
  };
}
