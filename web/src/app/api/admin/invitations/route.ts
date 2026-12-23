import { hashToken } from "@/lib/auth/token-hash";
import { NextResponse } from "next/server";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  enforcePersistentRateLimit,
  jsonError,
  methodNotAllowed,
  readJsonBody,
  requireAdmin,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { getAppUrl, invitationEmailFingerprint, sendInvitationEmail } from "@/lib/email/resend";
import { invitationCreateSchema, zodIssueDetails } from "@/lib/users/schema";
import { prisma } from "@/lib/prisma";
import { invitationHistoryWhere } from "@/lib/auth/invitation-retention";

export const runtime = "nodejs";

const SAFE_RETRY_MS = 23 * 60 * 60_000;
const invitationRetrySelect = {
  invitationOrigin: true,
  deliveryFingerprint: true,
  deliverySentAt: true,
  tokenHash: true,
} as const;

const invitationSelect = {
  id: true,
  tenantId: true,
  tenant: { select: { name: true, slug: true } },
  invitedBy: { select: { name: true, email: true } },
  email: true,
  name: true,
  role: true,
  expiresAt: true,
  acceptedAt: true,
  createdAt: true,
} as const;

export async function GET() {
  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  const invitations = await prisma.userInvitation.findMany({
    where: invitationHistoryWhere(),
    select: invitationSelect,
    orderBy: { createdAt: "desc" },
    take: 200,
  });

  return NextResponse.json(invitations);
}

export function PATCH() {
  return methodNotAllowed(["GET", "POST"]);
}

export function DELETE() {
  return methodNotAllowed(["GET", "POST"]);
}

export async function POST(request: Request) {
  const guard = await requireAdmin();
  if (!guard.ok) {
    return guard.response;
  }

  const originError = requireSameOrigin(request);
  if (originError) {
    return originError;
  }

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "admin-invitations-create",
    limit: 30,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  const contentTypeError = requireContentType(request, ["application/json"]);
  if (contentTypeError) {
    return contentTypeError;
  }

  const contentLengthError = requireMaxContentLength(request, 16 * 1024);
  if (contentLengthError) {
    return contentLengthError;
  }

  const json = await readJsonBody(request);
  if (!json.ok) {
    return json.response;
  }

  const parsed = invitationCreateSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(400, "VALIDATION_ERROR", "Revise os dados do convite.", zodIssueDetails(parsed.error));
  }

  const tenant = await prisma.tenant.findUnique({
    where: { id: parsed.data.tenantId },
  });

  if (!tenant) {
    return jsonError(404, "TENANT_NOT_FOUND", "Empresa não encontrada. Selecione uma empresa cadastrada.");
  }

  const actor = guard.session.user.id;
  const secret = process.env.AUTH_SECRET;
  if (!secret && process.env.RESEND_API_KEY && process.env.RESEND_FROM_EMAIL) {
    return jsonError(503, "INVITATION_CONFIGURATION_REQUIRED", "O envio de convites não está configurado. Nenhum convite foi criado.");
  }
  const origin = getAppUrl(request);
  const tokenFor = (id: string) =>
    secret ? createHmac("sha256", secret).update(`account-invitation:v1:${id}`).digest("base64url") : randomBytes(32).toString("base64url");
  const payloadFor = (inviteUrl: string) => ({
    to: parsed.data.email,
    name: parsed.data.name,
    tenantName: tenant.name,
    inviteUrl,
  });
  const prepared = await prisma.$transaction(async tx => {
    // Serialize submissions for the same account without keeping a DB lock during delivery.
    const accountLock = `account-invitation:${hashToken(parsed.data.email)}`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${accountLock}, 0))::text AS "lock"`;
    const existingUser = await tx.user.findUnique({ where: { email: parsed.data.email }, select: { id: true } });
    if (existingUser) return null;
    const now = new Date();
    const previous = secret
      ? await tx.userInvitation.findFirst({
          where: {
            ...parsed.data,
            invitedById: actor,
            purpose: "INVITATION",
            acceptedAt: null,
            expiresAt: { gt: now },
            invitationOrigin: { not: null },
          },
          orderBy: { createdAt: "desc" },
          select: { ...invitationSelect, ...invitationRetrySelect },
        })
      : null;
    if (previous) {
      const token = tokenFor(previous.id);
      return {
        invitation: previous,
        inviteUrl: hashToken(token) === previous.tokenHash ? `${previous.invitationOrigin}/convite/${token}` : null,
        created: false,
      };
    }
    const id = randomUUID();
    const token = tokenFor(id);
    const inviteUrl = `${origin}/convite/${token}`;
    const invitation = await tx.userInvitation.create({
      data: {
        ...parsed.data,
        id,
        invitedById: actor,
        tokenHash: hashToken(token),
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60_000),
        invitationOrigin: secret ? origin : null,
        deliveryFingerprint: invitationEmailFingerprint(payloadFor(inviteUrl)),
      },
      select: { ...invitationSelect, ...invitationRetrySelect },
    });
    await tx.auditLog.create({
      data: {
        userId: actor,
        action: "INVITE",
        entity: "UserInvitation",
        entityId: invitation.id,
        metadata: { tenantId: invitation.tenantId, role: invitation.role },
      },
    });
    return { invitation, inviteUrl, created: true };
  });
  if (!prepared) {
    return jsonError(409, "USER_EMAIL_EXISTS", "Este e-mail já está cadastrado. Use a recuperação de senha; altere permissões pela administração de usuários.");
  }
  const { invitation, inviteUrl, created } = prepared;
  const now = new Date();
  const { deliveryFingerprint } = invitation;
  const payload = inviteUrl ? payloadFor(inviteUrl) : null;
  let deliveryStatus = invitation.deliverySentAt ? "SENT" : deliveryFingerprint ? "PENDING" : "MANUAL";
  if (!inviteUrl) deliveryStatus = "MANUAL_REVIEW";
  if (
    deliveryStatus === "PENDING" &&
    (!payload || invitationEmailFingerprint(payload) !== deliveryFingerprint || now.getTime() - invitation.createdAt.getTime() >= SAFE_RETRY_MS)
  ) {
    deliveryStatus = "MANUAL_REVIEW";
  }
  if (deliveryStatus === "PENDING" && payload && deliveryFingerprint) {
    try {
      const active = await prisma.userInvitation.findFirst({
        where: {
          id: invitation.id,
          purpose: "INVITATION",
          acceptedAt: null,
          expiresAt: { gt: now },
        },
        select: { deliverySentAt: true },
      });
      if (!active) {
        return jsonError(409, "INVITATION_NO_LONGER_ACTIVE", "Este convite foi aceito ou expirou antes do envio. Confira a lista de convites.");
      }
      if (!active.deliverySentAt) {
        await sendInvitationEmail(payload, { idempotencyKey: `account-invitation/${invitation.id}`, fingerprint: deliveryFingerprint });
        await prisma.userInvitation.updateMany({
          where: { id: invitation.id, deliverySentAt: null },
          data: { deliverySentAt: new Date() },
        });
      }
      deliveryStatus = "SENT";
    } catch (error) {
      if (error instanceof Error && error.message === "RESEND_DELIVERY_REJECTED") deliveryStatus = "REJECTED";
      console.warn(JSON.stringify({ event: "account_invitation_delivery_unconfirmed", status: deliveryStatus }));
    }
  }

  return NextResponse.json(
    {
      id: invitation.id,
      tenantId: invitation.tenantId,
      tenant: invitation.tenant,
      email: invitation.email,
      name: invitation.name,
      role: invitation.role,
      expiresAt: invitation.expiresAt,
      acceptedAt: invitation.acceptedAt,
      createdAt: invitation.createdAt,
      ...(inviteUrl ? { inviteUrl } : {}),
      deliveryStatus,
    },
    { status: created ? 201 : 200, headers: { "Cache-Control": "private, no-store" } },
  );
}
