import { NextResponse } from "next/server";
import type { Prisma } from "@/generated/prisma/client";
import { compare, hash } from "bcryptjs";
import { z } from "zod";
import {
  enforcePersistentRateLimit,
  jsonError,
  methodNotAllowed,
  readJsonBody,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
  requireSession,
} from "@/lib/api/security";
import { BCRYPT_PASSWORD_MAX_LENGTH, fitsBcryptPassword } from "@/lib/auth/password";
import { prisma } from "@/lib/prisma";
import { deleteAccountWithAdminInvariant } from "@/lib/users/account-mutations";

export const runtime = "nodejs";

const accountPatchSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "O nome deve ter pelo menos 2 caracteres.")
      .max(80, "O nome deve ter no máximo 80 caracteres.")
      .optional(),
    currentPassword: z.string().min(1).optional(),
    newPassword: z
      .string()
      .min(8, "A nova senha deve ter pelo menos 8 caracteres.")
      .max(BCRYPT_PASSWORD_MAX_LENGTH, "A nova senha deve ter no máximo 72 caracteres.")
      .refine(fitsBcryptPassword, "A nova senha deve ter no máximo 72 bytes em UTF-8; acentos e emojis ocupam mais de um byte.")
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.newPassword && !value.currentPassword) {
      ctx.addIssue({
        code: "custom",
        path: ["currentPassword"],
        message: "Informe a senha atual para confirmar a troca.",
      });
    }

    if (value.currentPassword && !value.newPassword) {
      ctx.addIssue({
        code: "custom",
        path: ["newPassword"],
        message: "Informe a nova senha.",
      });
    }
  });

export function GET() {
  return methodNotAllowed(["PATCH", "DELETE"]);
}

export async function PATCH(request: Request) {
  const guard = await requireSession();
  if (!guard.ok) {
    return guard.response;
  }

  const originError = requireSameOrigin(request);
  if (originError) {
    return originError;
  }

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "account-update",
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

  const parsed = accountPatchSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(
      400,
      "VALIDATION_ERROR",
      "Revise os dados da conta.",
      parsed.error.issues,
    );
  }

  if (!parsed.data.name && !parsed.data.newPassword) {
    return jsonError(
      400,
      "EMPTY_UPDATE",
      "Informe um novo nome ou uma nova senha antes de salvar.",
    );
  }

  const userId = guard.session.user.id;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true, passwordHash: true, updatedAt: true },
  });

  if (!user) {
    return jsonError(
      404,
      "USER_NOT_FOUND",
      "Usuário não encontrado. Entre novamente e tente outra vez.",
    );
  }

  const data: { name?: string; passwordHash?: string } = {};
  const metadata: Record<string, boolean> = {};

  if (parsed.data.name && parsed.data.name !== user.name) {
    data.name = parsed.data.name;
    metadata.nameChanged = true;
  }

  if (parsed.data.newPassword) {
    const validPassword = await compare(
      parsed.data.currentPassword ?? "",
      user.passwordHash,
    );

    if (!validPassword) {
      return jsonError(
        403,
        "INVALID_PASSWORD",
        "A senha atual não confere. Digite a senha usada para entrar no sistema.",
      );
    }

    data.passwordHash = await hash(parsed.data.newPassword, 12);
    metadata.passwordChanged = true;
  }

  if (Object.keys(data).length === 0) {
    return NextResponse.json({ ok: true, name: user.name });
  }

  const updated = await prisma.$transaction(async (tx) => {
    const { count } = await tx.user.updateMany({
      where: { id: userId, status: "ACTIVE", updatedAt: user.updatedAt, passwordHash: user.passwordHash },
      data,
    });
    if (count !== 1) return false;

    await tx.auditLog.create({
      data: { userId, action: "SELF_UPDATE", entity: "User", entityId: userId, metadata: metadata satisfies Prisma.InputJsonObject },
    });
    return true;
  });

  if (!updated) {
    return jsonError(409, "ACCOUNT_CHANGED", "A conta foi alterada durante esta operação. Recarregue a página e tente novamente.");
  }
  return NextResponse.json({ ok: true, name: data.name ?? user.name });
}

export async function DELETE(request: Request) {
  const guard = await requireSession();
  if (!guard.ok) {
    return guard.response;
  }

  const originError = requireSameOrigin(request);
  if (originError) {
    return originError;
  }

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "account-delete",
    limit: 5,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  const userId = guard.session.user.id;
  const result = await deleteAccountWithAdminInvariant({
    targetUserId: userId,
    actorUserId: userId,
    action: "SELF_DELETE",
  });

  if (!result.ok) {
    if (result.reason === "ESCALA_POLICY_APPROVER") {
      return jsonError(
        409,
        "ESCALA_POLICY_APPROVER",
        "Sua conta aprovou políticas de Escalas, que precisam manter o registro de quem aprovou, e não pode ser excluída. Peça a um administrador que bloqueie a conta.",
      );
    }
    return result.reason === "USER_NOT_FOUND"
      ? jsonError(404, "USER_NOT_FOUND", "Usuário não encontrado")
      : jsonError(
          400,
          "LAST_ADMIN_DELETE_BLOCKED",
          "A conta é a última administração ativa da empresa ou da plataforma. Cadastre outro administrador antes de excluí-la.",
        );
  }

  return NextResponse.json({ ok: true });
}
