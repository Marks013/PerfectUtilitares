import { createHmac, randomBytes } from "node:crypto";
import type { ModelAccessor } from "@prisma/orm-postgres/orm-client";
import { cookies } from "next/headers";
import type { Contract } from "@/generated/contract/contract.d.ts";
import { auth, type AppSession } from "@/auth";
import { getRateLimitKey } from "@/lib/api/rate-limit";
import { all, and, or } from "@/lib/db";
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
  const secret = process.env.AUTH_SECRET ?? "dev-only-change-this-secret-before-production-deploy";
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

export async function getPdfOwnerContext(options?: { createAnonymous?: boolean }): Promise<PdfOwnerContext> {
  const [sessionValue, cookieStore] = await Promise.all([auth(), cookies()]);
  const session = sessionValue?.user.status !== "ACTIVE" ? null : (sessionValue as AppSession | null);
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

type PdfJobRow = ModelAccessor<Contract, "PdfJob", "public">;

/** Filtro para `.where()` em `PdfJob`, ou dentro de `artifact.job.some()`. */
export function pdfJobAccessWhere(owner: PdfOwnerContext, options: { allowExpiredCleanup?: true } = {}) {
  const now = new Date();

  return (job: PdfJobRow) => {
    // Expiration is enforced on access, independently of periodic file cleanup.
    // In-flight work remains observable until the worker/retention policy ends it.
    const validity = and(job.status.neq("EXPIRED"), or(job.expiresAt.gt(now), job.status.in(["QUEUED", "RUNNING"])));

    if (owner.session?.user.role === "ADMIN") {
      return options.allowExpiredCleanup ? all() : validity;
    }

    const ownership = [];
    if (owner.session) {
      ownership.push(job.userId.eq(owner.session.user.id));
    }
    if (owner.ownerSessionHash) {
      ownership.push(job.ownerSessionHash.eq(owner.ownerSessionHash));
    }

    return and(
      ownership.length > 0 ? or(...ownership) : job.ownerSessionHash.eq("__missing_owner__"),
      // Cleanup must remain retryable after a failed removal marks EXPIRED.
      ...(options.allowExpiredCleanup ? [] : [validity]),
    );
  };
}

export function getPdfPrincipal(owner: PdfOwnerContext, headers: Headers): PdfPrincipal {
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
