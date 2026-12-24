import { hashToken } from "@/lib/auth/token-hash";
import { NextResponse } from "next/server";
import { hash } from "bcryptjs";
import {
  enforcePersistentRateLimit,
  jsonError,
  methodNotAllowed,
  readJsonBody,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { invitationAcceptSchema, zodIssueDetails } from "@/lib/users/schema";
import { db } from "@/lib/db";
import { isUniqueViolation, requireRecord } from "@/lib/db-errors";
import { getSecurityStamp } from "@/lib/auth/security-stamp";

export const runtime = "nodejs";

export function GET() {
  return methodNotAllowed(["POST"]);
}

export async function POST(request: Request) {
  const originError = requireSameOrigin(request);
  if (originError) {
    return originError;
  }

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "invitation-accept",
    limit: 20,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  const contentTypeError = requireContentType(request, ["application/json"]);
  if (contentTypeError) {
    return contentTypeError;
  }

  const contentLengthError = requireMaxContentLength(request, 8 * 1024);
  if (contentLengthError) {
    return contentLengthError;
  }

  const json = await readJsonBody(request);
  if (!json.ok) {
    return json.response;
  }

  const parsed = invitationAcceptSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(400, "VALIDATION_ERROR", "Revise a senha do convite.", zodIssueDetails(parsed.error));
  }

  const invitation = await db.orm.public.UserInvitation.select(
    "id",
    "tenantId",
    "email",
    "name",
    "role",
    "purpose",
    "resetUserId",
    "resetStamp",
    "acceptedAt",
    "expiresAt",
  ).first({ tokenHash: hashToken(parsed.data.token) });

  if (!invitation || invitation.acceptedAt) {
    return jsonError(404, "INVITATION_NOT_FOUND", "Convite inválido ou já utilizado. Solicite um novo convite ao administrador.");
  }

  if (invitation.expiresAt <= new Date()) {
    return jsonError(410, "INVITATION_EXPIRED", "Convite expirado. Solicite um novo convite ao administrador.");
  }

  try {
    const passwordHash = await hash(parsed.data.password, 12);
    const user = await db.transaction(async tx => {
      // Always lock the account before token rows, including concurrent sibling links.
      await tx.query(tx.raw.sql`SELECT "id" FROM "User" WHERE "email" = ${invitation.email} FOR UPDATE`.returnsRow({ id: "pg/text@1" }).build());
      const existingUser = await tx.orm.public.User.select("id", "tenantId", "email", "passwordHash", "role", "status", "securityVersion").first({
        email: invitation.email,
      });
      const isRecovery = invitation.purpose === "PASSWORD_RESET";
      if (
        isRecovery &&
        (existingUser?.status !== "ACTIVE" || existingUser.id !== invitation.resetUserId || getSecurityStamp(existingUser) !== invitation.resetStamp)
      ) {
        throw new Error("RECOVERY_INVALIDATED");
      }
      if (!isRecovery && (invitation.purpose !== "INVITATION" || existingUser)) {
        throw new Error("INVITATION_ACCOUNT_EXISTS");
      }

      const claimed = await tx.orm.public.UserInvitation.where({ id: invitation.id, acceptedAt: null })
        .where(token => token.expiresAt.gt(new Date()))
        .updateAndCount({ acceptedAt: new Date() });
      if (claimed !== 1) throw new Error("TOKEN_ALREADY_USED");

      const accounts = tx.orm.public.User.select("id", "email", "name", "role", "tenantId");
      const createdUser =
        isRecovery && existingUser
          ? requireRecord(await accounts.where({ id: existingUser.id }).updateFirst({ passwordHash }))
          : await accounts.create({
              tenantId: invitation.tenantId,
              email: invitation.email,
              name: invitation.name,
              passwordHash,
              role: invitation.role,
              status: "ACTIVE",
            });

      await tx.orm.public.UserInvitation.where({ email: invitation.email, acceptedAt: null }).updateAndCount({ acceptedAt: new Date() });

      await tx.orm.public.AuditLog.create({
        userId: createdUser.id,
        action: isRecovery ? "RESET_PASSWORD" : "ACCEPT_INVITATION",
        entity: "UserInvitation",
        entityId: invitation.id,
        metadata: {
          email: invitation.email,
          tenantId: invitation.tenantId,
          role: invitation.role,
        },
      });

      return createdUser;
    });

    return NextResponse.json(user, { status: 201 });
  } catch (error) {
    if (error instanceof Error && ["RECOVERY_INVALIDATED", "TOKEN_ALREADY_USED", "INVITATION_ACCOUNT_EXISTS"].includes(error.message)) {
      return jsonError(410, "TOKEN_INVALIDATED", "Link inválido, utilizado ou invalidado por uma alteração na conta. Solicite um novo link.");
    }
    if (isUniqueViolation(error)) {
      return jsonError(409, "USER_EMAIL_EXISTS", "Este e-mail já está cadastrado. Use a recuperação de senha ou solicite apoio do administrador.");
    }

    throw error;
  }
}
