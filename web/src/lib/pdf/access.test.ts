import { cookies } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auth, type AppSession } from "@/auth";
import { db } from "@/lib/db";
import { getPdfOwnerContext, getPdfPrincipal, pdfJobAccessWhere, refreshPdfGuestAccess, type PdfOwnerContext } from "@/lib/pdf/access";
import { and, dbFake, or } from "@/test/db-fake";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

async function filterFor(owner: PdfOwnerContext, options?: { allowExpiredCleanup?: true }) {
  await db.orm.public.PdfJob.where(pdfJobAccessWhere(owner, options)).first();
  return dbFake.models.PdfJob.first.mock.lastCall?.[0].where;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("getPdfPrincipal", () => {
  it("uses a stable IP HMAC for public admission regardless of the cookie", () => {
    const headers = new Headers({ "x-real-ip": "203.0.113.15" });
    const first = getPdfPrincipal({ ownerSessionHash: "a".repeat(64), session: null }, headers);
    const second = getPdfPrincipal({ ownerSessionHash: "b".repeat(64), session: null }, headers);

    expect(first).toEqual(second);
    expect(first.tier).toBe("public");
    expect(first.key).toMatch(/^ip:[a-f0-9]{64}$/);
    expect(first.key).not.toContain("203.0.113.15");
  });

  it("uses a hashed user principal after authentication", () => {
    const principal = getPdfPrincipal({ ownerSessionHash: null, session: session() }, new Headers());

    expect(principal.tier).toBe("authenticated");
    expect(principal.key).toMatch(/^user:[a-f0-9]{64}$/);
    expect(principal.key).not.toContain("user-12345678");
  });
});

function session(role: "ADMIN" | "OPERATOR" = "OPERATOR"): AppSession {
  return {
    expires: new Date(Date.now() + 60_000).toISOString(),
    user: {
      id: "user-12345678",
      status: "ACTIVE",
      role,
    },
  };
}

describe("pdfJobAccessWhere", () => {
  const now = new Date("2026-11-05T16:00:00.000Z");
  const validity = and({ status: { not: "EXPIRED" } }, or({ expiresAt: { gt: now } }, { status: { in: ["QUEUED", "RUNNING"] } }));
  const guest = { ownerSessionHash: "a".repeat(64) };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  afterEach(() => vi.useRealTimers());

  it.each([
    { session: null, ownerSessionHash: "a".repeat(64), ownership: or({ ownerSessionHash: "a".repeat(64) }) },
    { session: session(), ownerSessionHash: null, ownership: or({ userId: "user-12345678" }) },
    {
      session: session(),
      ownerSessionHash: "b".repeat(64),
      ownership: or({ userId: "user-12345678" }, { ownerSessionHash: "b".repeat(64) }),
    },
    { session: null, ownerSessionHash: null, ownership: { ownerSessionHash: "__missing_owner__" } },
  ])("isolates each principal and enforces expiration without blocking ongoing work: %o", async ({ ownership, ...owner }) => {
    expect(await filterFor(owner)).toEqual(and(ownership, validity));
  });

  it("keeps expired records reachable only for the owner's cleanup", async () => {
    const owner: PdfOwnerContext = { session: null, ...guest };
    expect(await filterFor(owner, { allowExpiredCleanup: true })).toEqual(or(guest));
    expect(await filterFor({ session: null, ownerSessionHash: null }, { allowExpiredCleanup: true })).toEqual({
      ownerSessionHash: "__missing_owner__",
    });
  });

  it("preserves administrator ownership access but enforces document expiration", async () => {
    const admin: PdfOwnerContext = { ownerSessionHash: null, session: session("ADMIN") };
    expect(await filterFor(admin)).toEqual(validity);
    expect(await filterFor(admin, { allowExpiredCleanup: true })).toEqual({});
  });
});

describe("getPdfOwnerContext", () => {
  it("creates a secure short-lived owner cookie for anonymous visitors", async () => {
    const set = vi.fn();
    vi.mocked(auth).mockResolvedValue(null as never);
    vi.mocked(cookies).mockResolvedValue({
      get: vi.fn(() => undefined),
      set,
    } as never);

    const owner = await getPdfOwnerContext({ createAnonymous: true });

    expect(owner.session).toBeNull();
    expect(owner.ownerSessionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(set).toHaveBeenCalledWith(
      "perfectutilitares.pdf-owner",
      expect.any(String),
      expect.objectContaining({
        httpOnly: true,
        maxAge: 120 * 60,
        path: "/",
        sameSite: "lax",
      }),
    );
    expect(set.mock.calls[0]?.[1]).not.toBe(owner.ownerSessionHash);
  });

  it("renews the exact owner at admission without exposing the job to a second browser", async () => {
    const token = "synthetic-original-owner-token";
    let browserOwner = { value: token, expires: Date.now() + 60_000 };
    const set = vi.fn((_name: string, value: string, options: { maxAge: number }) => {
      browserOwner = { value, expires: Date.now() + options.maxAge * 1_000 };
    });
    const get = vi.fn(() => (browserOwner.expires > Date.now() ? { value: browserOwner.value } : undefined));
    vi.mocked(auth).mockResolvedValue(null as never);
    vi.mocked(cookies).mockResolvedValue({ get, set } as never);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubEnv("PDF_ANONYMOUS_SESSION_TTL_MINUTES", "120");
    try {
      const owner = await getPdfOwnerContext({ createAnonymous: true });
      expect(set).not.toHaveBeenCalled();

      await refreshPdfGuestAccess(owner, "DRAFT");
      expect(set).toHaveBeenLastCalledWith("perfectutilitares.pdf-owner", token, expect.objectContaining({ httpOnly: true, maxAge: 120 * 60 }));

      vi.setSystemTime(Date.now() + 119 * 60_000);
      await refreshPdfGuestAccess(owner, "QUEUED");
      expect(set).toHaveBeenLastCalledWith("perfectutilitares.pdf-owner", token, expect.objectContaining({ httpOnly: true, maxAge: (24 * 60 + 272) * 60 }));
      vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
      expect(await getPdfOwnerContext()).toEqual(owner);

      get.mockReturnValue({ value: "another-browser-token" });
      const other = await getPdfOwnerContext();
      expect(other.ownerSessionHash).not.toBe(owner.ownerSessionHash);
      expect(JSON.stringify(await filterFor(other))).not.toContain(owner.ownerSessionHash);
      await refreshPdfGuestAccess(owner, "QUEUED");
      expect(set).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});
