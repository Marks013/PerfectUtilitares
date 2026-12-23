import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

import { dbFake } from "@/test/db-fake";
import {
  createReajusteModuleSession,
  decodeReajusteSessionCookie,
  encodeReajusteSessionCookie,
  revokeReajusteModuleSessionCookie,
  verifyReajusteModuleSessionCookie,
} from "./access-session";

const sessions = dbFake.models.ReajusteSalarialSession;

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  process.env.REAJUSTE_ACCESS_COOKIE_SECRET = "r".repeat(48);
  process.env.REAJUSTE_ACCESS_SESSION_TTL_MINUTES = "60";
  process.env.DEFAULT_TENANT_SLUG = "principal";
  dbFake.models.Tenant.first.mockResolvedValue({ id: "tenant-1" });
  sessions.create.mockResolvedValue({ id: "session-1" });
});

describe("salary adjustment module session", () => {
  it("uses a module-bound signature that rejects an Unimed cookie", () => {
    const token = "a".repeat(43);
    const value = encodeReajusteSessionCookie(token);
    const unimedSignature = createHmac("sha256", process.env.REAJUSTE_ACCESS_COOKIE_SECRET ?? "")
      .update(token)
      .digest("base64url");

    expect(decodeReajusteSessionCookie(value)).toBe(token);
    expect(decodeReajusteSessionCookie(`${token}.${unimedSignature}`)).toBeNull();
  });

  it("stores the session only in the dedicated Reajuste table", async () => {
    const created = await createReajusteModuleSession();

    expect(created.role).toBe("STANDARD");
    expect(dbFake.models.Tenant.first).toHaveBeenCalledWith({ where: { slug: "principal" }, select: { id: true } });
    expect(sessions.all).toHaveBeenCalledWith(expect.objectContaining({ skip: 19, take: 1_000 }));
    expect(sessions.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: "tenant-1",
        operatorName: "Dp Planalto",
        tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
      select: { id: true },
    });
    expect(dbFake.calls.filter(call => call.inTransaction).map(call => `${call.model}.${call.terminal}`)).toEqual([
      "ReajusteSalarialSession.deleteAndCount",
      "ReajusteSalarialSession.deleteAndCount",
      "ReajusteSalarialSession.create",
      "AuditLog.create",
    ]);
  });

  it("accepts only an active dedicated database session", async () => {
    sessions.first.mockResolvedValue({
      id: "session-1",
      tenantId: "tenant-1",
      operatorName: "Dp Planalto",
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(verifyReajusteModuleSessionCookie(encodeReajusteSessionCookie("b".repeat(43)))).resolves.toMatchObject({
      role: "STANDARD",
      tenantId: "tenant-1",
    });
  });

  it("revokes only the matching dedicated session", async () => {
    await revokeReajusteModuleSessionCookie(encodeReajusteSessionCookie("c".repeat(43)));
    expect(sessions.updateAndCount).toHaveBeenCalledWith({
      where: {
        tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        revokedAt: null,
      },
      data: { revokedAt: expect.any(Date) },
    });
  });
});
