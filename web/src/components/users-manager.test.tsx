import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { UsersManager } from "./users-manager";
import type { UsersManagerState } from "./use-users-manager";

const state = vi.hoisted(() => ({ editingUser: null as unknown }));
vi.mock("./use-users-manager", () => ({
  useUsersManager: () =>
    ({
      users: [],
      invitations: [],
      currentUserId: "admin",
      editingUser: state.editingUser,
      setEditingUser: vi.fn(),
      editUser: vi.fn(),
      submitEdit: vi.fn(),
      editForm: { register: (name: string) => ({ name }), formState: { errors: {} } },
      tenantOptions: [],
      saveMutation: { isPending: false, isError: false, isSuccess: false },
      deleteMutation: { isPending: false, isError: false },
    }) as unknown as UsersManagerState,
}));
vi.mock("./users-manager-tenants", () => ({ ManagedTenantsForm: () => <p>Formulário de empresas</p> }));

const page = { q: "", nextCursor: null, previousCursor: null, invalidPage: false };
const render = () =>
  renderToStaticMarkup(
    <UsersManager currentUserId="admin" userPage={page} initialUsers={[]} initialTenants={[]} initialInvitations={[]} usage={<p>Uso carregado</p>} />,
  );

it("separa os assuntos em abas, abre em Contas e só carrega o uso quando pedido", () => {
  const html = render();
  for (const label of ["Contas", "Convites", "Empresas", "Uso"])
    expect(html).toMatch(new RegExp(`<button[^>]*aria-pressed="(true|false)"[^>]*>${label}</button>`));
  expect(html).toMatch(/aria-pressed="true"[^>]*>Contas<\/button>/);
  expect(html).toContain("Contas cadastradas");
  expect(html).toMatch(/<div hidden=""><section[^>]*>(?:(?!<\/section>).)*Convites recentes/);
  expect(html).toContain("Convidar usuário");
  expect(html).not.toContain("Uso carregado");
  expect(html).not.toContain("<dialog");
});

it("abre a edição no painel lateral em vez de espremer ao lado da lista", () => {
  state.editingUser = { id: "u1", email: "pessoa@example.test" };
  const html = render();
  expect(html).toContain("<dialog");
  expect(html).toContain("Editar usuário");
  expect(html).toContain("Salvar alterações");
  state.editingUser = null;
});
