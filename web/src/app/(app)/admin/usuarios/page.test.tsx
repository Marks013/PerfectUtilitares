import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { UsersManagerProps } from "@/components/admin/users/users-manager-model";
import { dbFake } from "@/test/db-fake";
import UsuariosPage from "./page";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  manager: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`REDIRECT ${path}`);
  },
}));
vi.mock("@/app/providers", () => ({ Providers: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/admin/users/user-usage-panel", () => ({ UserUsagePanel: () => null }));
vi.mock("@/components/admin/users/users-manager", () => ({
  UsersManager: ({ usage: _usage, ...props }: UsersManagerProps & { usage: ReactNode }) => {
    mocks.manager(props);
    return <section aria-label="Gerenciar usuários">{props.initialUsers.length}</section>;
  },
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

const users = dbFake.models.User.all;
const admin = { id: "admin", role: "ADMIN", status: "ACTIVE" };

beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  mocks.auth.mockResolvedValue({ user: admin });
});

it("loads a bounded filtered page, serializes records and preserves admin controls", async () => {
  const date = new Date("2026-12-12T12:00:00.000Z");
  dbFake.models.UserInvitation.all.mockResolvedValue([
    { id: "invitation", tenant: { name: "Empresa", slug: "empresa" }, createdAt: date, expiresAt: date, acceptedAt: null },
  ]);
  users.mockResolvedValue(
    Array.from({ length: 51 }, (_, i) => ({
      id: `user-${i + 100}`,
      name: "Nome",
      createdAt: date,
      updatedAt: date,
    })),
  );
  const page = await UsuariosPage({ searchParams: Promise.resolve({ q: " Nome ", after: "user-099" }) });
  expect(renderToStaticMarkup(page)).toContain("Gerenciar usuários");
  expect(dbFake.models.UserInvitation.all).toHaveBeenCalledWith(
    expect.objectContaining({ where: { purpose: "INVITATION", expiresAt: { gte: expect.any(Date) } }, take: 50 }),
  );
  expect(dbFake.models.Tenant.all).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { name: "asc" }, take: 200 }));
  expect(users).toHaveBeenCalledWith(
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
      initialInvitations: [expect.objectContaining({ id: "invitation", tenant: { name: "Empresa", slug: "empresa" }, acceptedAt: null })],
    }),
  );
  expect(mocks.manager.mock.calls[0][0].initialUsers).toHaveLength(50);

  mocks.auth.mockResolvedValueOnce({ user: { ...admin, role: "OPERATOR" } });
  await expect(UsuariosPage({ searchParams: Promise.resolve({ q: "Nome", after: "user-099" }) })).rejects.toThrow("REDIRECT /dashboard");
  expect(users).toHaveBeenCalledTimes(1);
});
