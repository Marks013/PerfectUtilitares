import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

import {
  createUnimedModuleSession,
  decodeUnimedSessionCookie,
  encodeUnimedSessionCookie,
  revokeUnimedModuleSessionCookie,
  verifyUnimedModuleSessionCookie,
} from "@/lib/unimed/module-session";
import { dbFake } from "@/test/db-fake";

const { AuditLog, Tenant, UnimedModuleSession } = dbFake.models;

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  process.env.UNIMED_ACCESS_COOKIE_SECRET = "x".repeat(48);
  process.env.UNIMED_ACCESS_SESSION_TTL_MINUTES = "60";
  process.env.DEFAULT_TENANT_SLUG = "principal";
  Tenant.first.mockResolvedValue({ id: "tenant-1" });
  UnimedModuleSession.create.mockResolvedValue({ id: "session-1" });
});

describe("Unimed module session", () => {
  it("signs the opaque cookie and rejects tampering", () => {
    const token = "a".repeat(43);
    const value = encodeUnimedSessionCookie(token);
    expect(decodeUnimedSessionCookie(value)).toBe(token);
    expect(decodeUnimedSessionCookie(`${value}x`)).toBeNull();
    expect(value).not.toContain("STANDARD");
    expect(value).not.toContain("ADMIN");
  });

  it("stores only a token hash and performs bounded cleanup", async () => {
    UnimedModuleSession.all.mockResolvedValue([{ id: "excess-1" }]);
    const created = await createUnimedModuleSession("ADMIN", "Operador Teste");

    expect(created.role).toBe("ADMIN");
    expect(UnimedModuleSession.all).toHaveBeenCalledWith(expect.objectContaining({ skip: 19, take: 1_000 }));
    expect(UnimedModuleSession.deleteAndCount).toHaveBeenCalledWith({ where: { id: { in: ["excess-1"] } } });
    expect(UnimedModuleSession.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: "tenant-1",
        level: "ADMIN",
        operatorName: "Operador Teste",
        tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
      select: { id: true },
    });
    expect(dbFake.transaction).toHaveBeenCalledWith(expect.any(Function));
    expect(AuditLog.create).toHaveBeenCalledOnce();
  });

  it("accepts only an active non-revoked database session", async () => {
    UnimedModuleSession.first.mockResolvedValue({
      id: "session-1",
      tenantId: "tenant-1",
      level: "OPERATOR",
      operatorName: "Operador Teste",
      expiresAt: new Date(Date.now() + 60_000),
    });
    const value = encodeUnimedSessionCookie("b".repeat(43));
    await expect(verifyUnimedModuleSessionCookie(value)).resolves.toMatchObject({
      role: "STANDARD",
      tenantId: "tenant-1",
    });
    expect(UnimedModuleSession.first).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ revokedAt: null }),
      }),
    );
  });

  it("revokes the server-side session using its token hash", async () => {
    const value = encodeUnimedSessionCookie("c".repeat(43));
    await revokeUnimedModuleSessionCookie(value);
    expect(UnimedModuleSession.updateAndCount).toHaveBeenCalledWith({
      where: {
        tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        revokedAt: null,
      },
      data: { revokedAt: expect.any(Date) },
    });
  });
});
