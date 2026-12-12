import { createHmac, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import type { Prisma } from "@/generated/prisma/client";
import { auth, type AppSession } from "@/auth";
import { getRateLimitKey } from "@/lib/api/rate-limit";
import { PDF_RESULT_RETENTION_MINUTES } from "./constants";
import { getPdfGuestQueueAccessSeconds } from "./office-queue-budget";

const PDF_OWNER_COOKIE = "perfectutilitares.pdf-owner";
const DEFAULT_OWNER_TTL_MINUTES = 120;

export type PdfOwnerContext = {
  session: AppSession | null;
  ownerSessionHash: string | null;
};

export type PdfPrincipal = {
  key: string;
  tier: "authenticated" | "public";
};

function getOwnerTtlMinutes() {
  const parsed = Number(process.env.PDF_ANONYMOUS_SESSION_TTL_MINUTES);
  if (!Number.isInteger(parsed) || parsed < 30 || parsed > 24 * 60) {
    return DEFAULT_OWNER_TTL_MINUTES;
  }
  return parsed;
}

function hashOwnerToken(token: string) {
  const secret =
    process.env.AUTH_SECRET ??
    "dev-only-change-this-secret-before-production-deploy";
  return createHmac("sha256", secret).update(token).digest("hex");
}

function writeOwnerCookie(store: Awaited<ReturnType<typeof cookies>>, token: string, maxAge: number) {
  store.set(PDF_OWNER_COOKIE, token, {
    httpOnly: true,
    maxAge,
    path: "/",
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
  });
}

export async function getPdfOwnerContext(options?: {
  createAnonymous?: boolean;
}): Promise<PdfOwnerContext> {
  const [sessionValue, cookieStore] = await Promise.all([auth(), cookies()]);
  const session =
    sessionValue?.user.status !== "ACTIVE"
      ? null
      : (sessionValue as AppSession | null);
  let token = cookieStore.get(PDF_OWNER_COOKIE)?.value ?? null;

  if (!session && !token && options?.createAnonymous) {
    token = randomBytes(32).toString("base64url");
    writeOwnerCookie(cookieStore, token, getOwnerTtlMinutes() * 60);
  }

  return {
    session,
    ownerSessionHash: token ? hashOwnerToken(token) : null,
  };
}

export async function refreshPdfGuestAccess(owner: PdfOwnerContext, state: "DRAFT" | "QUEUED") {
  if (owner.session || !owner.ownerSessionHash) return;
  const store = await cookies();
  const token = store.get(PDF_OWNER_COOKIE)?.value;
  if (!token || hashOwnerToken(token) !== owner.ownerSessionHash) return;
  const configured = getOwnerTtlMinutes() * 60;
  const minimum = state === "QUEUED" ? getPdfGuestQueueAccessSeconds(PDF_RESULT_RETENTION_MINUTES) : 0;
  writeOwnerCookie(store, token, Math.max(configured, minimum));
}

export function pdfJobAccessWhere(
  owner: PdfOwnerContext,
  options: { allowExpiredCleanup?: true } = {},
): Prisma.PdfJobWhereInput {
  // Expiration is enforced on access, independently of periodic file cleanup.
  // In-flight work remains observable until the worker/retention policy ends it.
  const validity: Prisma.PdfJobWhereInput = {
    status: { not: "EXPIRED" },
    OR: [
      { expiresAt: { gt: new Date() } },
      { status: { in: ["QUEUED", "RUNNING"] } },
    ],
  };

  if (owner.session?.user.role === "ADMIN") {
    return options.allowExpiredCleanup ? {} : { AND: [validity] };
  }

  const ownership: Prisma.PdfJobWhereInput[] = [];
  if (owner.session) {
    ownership.push({ userId: owner.session.user.id });
  }
  if (owner.ownerSessionHash) {
    ownership.push({ ownerSessionHash: owner.ownerSessionHash });
  }

  return {
    AND: [
      ownership.length > 0 ? { OR: ownership } : { ownerSessionHash: "__missing_owner__" },
      // Cleanup must remain retryable after a failed removal marks EXPIRED.
      ...(options.allowExpiredCleanup ? [] : [validity]),
    ],
  };
}

export function getPdfPrincipal(
  owner: PdfOwnerContext,
  headers: Headers,
): PdfPrincipal {
  if (owner.session) {
    return {
      key: `user:${hashOwnerToken(owner.session.user.id)}`,
      tier: "authenticated",
    };
  }

  return {
    key: getRateLimitKey("ip", headers),
    tier: "public",
  };
}
