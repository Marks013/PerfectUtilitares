import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { UsersManagerProps } from "@/components/users-manager-model";
import UsuariosPage from "./page";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  users: vi.fn(),
  tenants: vi.fn(),
  invitations: vi.fn(),
  manager: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`REDIRECT ${path}`);
  },
}));
vi.mock("@/app/providers", () => ({ Providers: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/user-usage-panel", () => ({ UserUsagePanel: () => null }));
vi.mock("@/components/users-manager", () => ({
  UsersManager: ({ usage: _usage, ...props }: UsersManagerProps & { usage: ReactNode }) => {
    mocks.manager(props);
    return <section aria-label="Gerenciar usuários">{props.initialUsers.length}</section>;
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findMany: mocks.users },
    tenant: { findMany: mocks.tenants },
    userInvitation: { findMany: mocks.invitations },
  },
}));

const admin = { id: "admin", role: "ADMIN", status: "ACTIVE" };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: admin });
  mocks.tenants.mockResolvedValue([]);
  mocks.invitations.mockResolvedValue([]);
});

it("loads a bounded filtered page, serializes records and preserves admin controls", async () => {
  const date = new Date("2026-12-12T12:00:00.000Z");
  mocks.users.mockResolvedValue(
    Array.from({ length: 51 }, (_, i) => ({
      id: `user-${i + 100}`,
      name: "Nome",
      createdAt: date,
      updatedAt: date,
    })),
  );
  const page = await UsuariosPage({ searchParams: Promise.resolve({ q: " Nome ", after: "user-099" }) });
  expect(renderToStaticMarkup(page)).toContain("Gerenciar usuários");
  expect(mocks.users).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: { gt: "user-099" }, OR: expect.any(Array) },
      take: 51,
    }),
  );
  expect(mocks.manager).toHaveBeenCalledWith(
    expect.objectContaining({
      currentUserId: "admin",
      initialUsers: expect.arrayContaining([expect.objectContaining({ id: "user-100", createdAt: date.toISOString() })]),
      userPage: { q: "Nome", previousCursor: "user-100", nextCursor: "user-149", invalidPage: false },
    }),
  );
  expect(mocks.manager.mock.calls[0][0].initialUsers).toHaveLength(50);

  mocks.auth.mockResolvedValueOnce({ user: { ...admin, role: "OPERATOR" } });
  await expect(UsuariosPage({ searchParams: Promise.resolve({ q: "Nome", after: "user-099" }) })).rejects.toThrow("REDIRECT /dashboard");
  expect(mocks.users).toHaveBeenCalledTimes(1);
});
