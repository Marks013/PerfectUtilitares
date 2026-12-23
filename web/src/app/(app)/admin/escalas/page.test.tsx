import { isValidElement, type ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import EscalasAdminPage from "./[[...secao]]/page";

const state = vi.hoisted(() => ({ account: vi.fn(), context: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  notFound: () => {
    throw new Error("not-found");
  },
}));
vi.mock("@/lib/escalas/access/account-precedence.server", () => ({ requireEscalaAccountSession: state.account }));
vi.mock("@/lib/escalas/access/account-access-view.server", () => ({ getEscalaAccountClientAccess: state.context }));

const administrator = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
const open = (...secao: string[]) => EscalasAdminPage({ params: Promise.resolve({ secao: secao.length ? secao : undefined }) });

describe("/admin/escalas", () => {
  beforeEach(() => {
    state.account.mockReset().mockResolvedValue({ ok: true, session: { user: { id: "admin" } } });
    state.context.mockReset().mockResolvedValue(administrator);
  });

  it("entrega ao administrador a seção pedida, com o acesso da conta", async () => {
    for (const [path, section] of [
      [[], "equipe"],
      [["turnos"], "turnos"],
      [["operadores"], "operadores"],
    ] as const) {
      const page = (await open(...path)) as ReactElement<{ initialContext: unknown; children: ReactElement<{ children: ReactElement<{ section: string }> }> }>;
      expect(isValidElement(page)).toBe(true);
      expect(page.props.initialContext).toBe(administrator);
      expect(page.props.children.props.children.props.section).toBe(section);
    }
  });

  it("manda para o Escalas quem não é administrador da empresa e recusa endereço desconhecido", async () => {
    state.context.mockResolvedValueOnce({ ...administrator, administrator: false, allBranches: false });
    await expect(open()).rejects.toThrow("redirect:/escala");
    state.account.mockResolvedValueOnce({ ok: false, response: new Response(null, { status: 401 }) });
    await expect(open("feriados")).rejects.toThrow("redirect:/escala");
    await expect(open("qualquer")).rejects.toThrow("not-found");
  });
});
