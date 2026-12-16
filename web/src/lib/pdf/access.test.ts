import { cookies } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auth, type AppSession } from "@/auth";
import {
  getPdfOwnerContext,
  getPdfPrincipal,
  pdfJobAccessWhere,
  refreshPdfGuestAccess,
  type PdfOwnerContext,
} from "@/lib/pdf/access";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("getPdfPrincipal", () => {
  it("uses a stable IP HMAC for public admission regardless of the cookie", () => {
    const headers = new Headers({ "x-real-ip": "203.0.113.15" });
    const first = getPdfPrincipal(
      { ownerSessionHash: "a".repeat(64), session: null },
      headers,
    );
    const second = getPdfPrincipal(
      { ownerSessionHash: "b".repeat(64), session: null },
      headers,
    );

    expect(first).toEqual(second);
    expect(first.tier).toBe("public");
    expect(first.key).toMatch(/^ip:[a-f0-9]{64}$/);
    expect(first.key).not.toContain("203.0.113.15");
  });

  it("uses a hashed user principal after authentication", () => {
    const principal = getPdfPrincipal(
      { ownerSessionHash: null, session: session() },
      new Headers(),
    );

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
  const validity = {
    status: { not: "EXPIRED" },
    OR: [
      { expiresAt: { gt: now } },
      { status: { in: ["QUEUED", "RUNNING"] } },
    ],
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  afterEach(() => vi.useRealTimers());

  it.each([
    { session: null, ownerSessionHash: "a".repeat(64) },
    { session: session(), ownerSessionHash: null },
    { session: session(), ownerSessionHash: "b".repeat(64) },
    { session: session("ADMIN"), ownerSessionHash: null },
    { session: null, ownerSessionHash: null },
  ])("enforces expiration for every principal without blocking ongoing work: %o", (owner) => {
    expect(pdfJobAccessWhere(owner).AND).toContainEqual(validity);
  });

  it("isolates anonymous jobs by the hashed owner token", () => {
    const owner: PdfOwnerContext = { session: null, ownerSessionHash: "a".repeat(64) };
    expect(pdfJobAccessWhere(owner, { allowExpiredCleanup: true })).toEqual({
      AND: [{ OR: [{ ownerSessionHash: "a".repeat(64) }] }],
    });
    expect(pdfJobAccessWhere({ session: null, ownerSessionHash: null }, { allowExpiredCleanup: true })).toEqual({
      AND: [{ ownerSessionHash: "__missing_owner__" }],
    });
  });

  it("continues isolating live anonymous jobs", () => {
    const owner: PdfOwnerContext = {
      ownerSessionHash: "a".repeat(64),
      session: null,
    };

    expect(pdfJobAccessWhere(owner)).toEqual({
      AND: [{ OR: [{ ownerSessionHash: "a".repeat(64) }] }, validity],
    });
  });

  it("allows a signed-in user to retain guest jobs from the same browser", () => {
    const owner: PdfOwnerContext = {
      ownerSessionHash: "b".repeat(64),
      session: session(),
    };

    expect(pdfJobAccessWhere(owner)).toEqual({
      AND: [
        { OR: [
          { userId: "user-12345678" },
          { ownerSessionHash: "b".repeat(64) },
        ] },
        validity,
      ],
    });
  });

  it("does not match any owner without a session or cookie", () => {
    expect(
      pdfJobAccessWhere({ ownerSessionHash: null, session: null }),
    ).toEqual({ AND: [{ ownerSessionHash: "__missing_owner__" }, validity] });
  });

  it("preserves administrator ownership access but enforces document expiration", () => {
    expect(
      pdfJobAccessWhere({
        ownerSessionHash: null,
        session: session("ADMIN"),
      }),
    ).toEqual({ AND: [validity] });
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
    const get = vi.fn(() => browserOwner.expires > Date.now() ? { value: browserOwner.value } : undefined);
    vi.mocked(auth).mockResolvedValue(null as never);
    vi.mocked(cookies).mockResolvedValue({ get, set } as never);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubEnv("PDF_ANONYMOUS_SESSION_TTL_MINUTES", "120");
    try {
      const owner = await getPdfOwnerContext({ createAnonymous: true });
      expect(set).not.toHaveBeenCalled();

      await refreshPdfGuestAccess(owner, "DRAFT");
      expect(set).toHaveBeenLastCalledWith("perfectutilitares.pdf-owner", token,
        expect.objectContaining({ httpOnly: true, maxAge: 120 * 60 }));

      vi.setSystemTime(Date.now() + 119 * 60_000);
      await refreshPdfGuestAccess(owner, "QUEUED");
      expect(set).toHaveBeenLastCalledWith("perfectutilitares.pdf-owner", token,
        expect.objectContaining({ httpOnly: true, maxAge: (24 * 60 + 272) * 60 }));
      vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
      expect(await getPdfOwnerContext()).toEqual(owner);

      get.mockReturnValue({ value: "another-browser-token" });
      const other = await getPdfOwnerContext();
      expect(other.ownerSessionHash).not.toBe(owner.ownerSessionHash);
      expect(pdfJobAccessWhere(other).AND).not.toContainEqual({ OR: [{ ownerSessionHash: owner.ownerSessionHash }] });
      await refreshPdfGuestAccess(owner, "QUEUED");
      expect(set).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});
