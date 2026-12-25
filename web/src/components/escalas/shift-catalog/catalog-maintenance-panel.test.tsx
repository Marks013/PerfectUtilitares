import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import type { CatalogMaintenanceOperation, CatalogMaintenancePreview } from "@/lib/escalas/shift-catalog/catalog-maintenance-contracts";
import { EscalaAccessProvider } from "../access-context";
import { renderWithQueries } from "../access-test-support";
import { CatalogMaintenancePanel } from "./catalog-maintenance-panel";
import { CatalogManagement } from "./catalog-management";
import { CatalogScope } from "./use-catalog-task";
import { Button } from "@/components/ui/button";
import { Check } from "@/components/ui/field";

const isButton = (type: unknown) => type === "button" || type === Button;

// Exercise the real handlers and HTTP transport without introducing a browser dependency into Vitest.
const state = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[], simulated: true, sealed: false }));
vi.mock("react", async original => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState<T>(initial: T) {
      // biome-ignore lint/correctness/useHookAtTopLevel: SSR exercises the actual React hook; handler tests use isolated in-memory slots.
      if (!state.simulated) return actual.useState(initial);
      const slot = state.cursor++;
      if (!(slot in state.slots)) state.slots[slot] = initial;
      return [
        state.slots[slot] as T,
        (value: T) => {
          state.slots[slot] = value;
        },
      ] as const;
    },
  };
});

const administrator: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
const operator: EscalaClientAccess = {
  channel: "USERNAME",
  roleLabel: "Operador",
  administrator: false,
  allBranches: false,
  branches: [{ code: "07", label: "Filial 07", capabilities: ["shift.manage"] }],
};
const fetcher = vi.fn<typeof fetch>();
const onChange = vi.fn(),
  onError = vi.fn();
const task: Parameters<typeof CatalogMaintenancePanel>[0]["task"] = {
  busy: "",
  error: "",
  errorRef: { current: null },
  setError: vi.fn(),
  reportError: vi.fn(),
  invalidate: vi.fn(),
  cancel: vi.fn(),
  async run(label, send, accept, options) {
    try {
      accept(await send(new AbortController().signal));
      return true;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : label;
      onError(options?.onError?.(message) ?? message);
      return false;
    }
  },
};
type Props = { children?: ReactNode; type?: string; disabled?: boolean; onClick?: () => void; onChange?: (event: { target: { checked: boolean } }) => void };
const panel = () => {
  state.cursor = 0;
  return CatalogMaintenancePanel({
    sealed: state.sealed,
    task,
    onSeal: () => {
      state.sealed = true;
    },
    onChange,
  });
};
function nodes(tree: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!isValidElement<Props>(tree)) return [];
  const children = tree.type === Check ? Check(tree.props as unknown as Parameters<typeof Check>[0]) : tree.props.children;
  return [tree, ...nodes(children)];
}
function button(label: string) {
  return nodes(panel()).find(node => isButton(node.type) && node.props.children === label)?.props;
}
function confirm() {
  nodes(panel())
    .find(node => node.type === "input" && node.props.type === "checkbox")
    ?.props.onChange?.({ target: { checked: true } });
}
function command(index: number) {
  return JSON.parse(String(fetcher.mock.calls[index]?.[1]?.body));
}
function payload(operation: CatalogMaintenanceOperation, blockedReason: string | null = null): CatalogMaintenancePreview {
  return {
    previewId: "f".repeat(64),
    operation,
    changes: [{ code: 1513, nextCode: operation === "DELETE_UNUSED" ? null : 1510, markings: ["08:00", "12:00", "14:00", "18:24"] }],
    protectedCount: 2,
    blockedReason,
  };
}
const open = () => Response.json({ sealedAt: null });

beforeEach(() => {
  state.simulated = true;
  state.slots = [];
  state.sealed = false;
  fetcher.mockReset();
  onChange.mockClear();
  onError.mockClear();
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => vi.unstubAllGlobals());

describe("preparação administrativa de códigos", () => {
  it("mostra o painel apenas para administradores e não oferece alteração antes de ler a situação", () => {
    expect(button("Encontrar horários sem uso")).toBeUndefined();
    expect(button("Consultar situação dos códigos")).toBeDefined();
    state.simulated = false;
    const html = (access: EscalaClientAccess) =>
      renderWithQueries(
        <EscalaAccessProvider value={access}>
          <CatalogScope allowed={access.channel === "ACCOUNT" && access.administrator}>
            <CatalogManagement />
          </CatalogScope>
        </EscalaAccessProvider>,
      );
    expect(html(administrator)).toContain("Preparar códigos e horários");
    expect(html(operator)).not.toContain("Preparar códigos e horários");
  });

  it("limita a amostra, anuncia o total e só envia a exclusão depois de confirmar", async () => {
    const base = payload("DELETE_UNUSED");
    const result = { ...base, changes: Array.from({ length: 14 }, (_, i) => ({ ...base.changes[0], code: 1513 + i })) };
    fetcher
      .mockResolvedValueOnce(open())
      .mockResolvedValueOnce(open())
      .mockResolvedValueOnce(Response.json(result))
      .mockResolvedValueOnce(open())
      .mockResolvedValueOnce(Response.json({ changedCount: 14 }));
    button("Consultar situação dos códigos")?.onClick?.();
    await vi.waitFor(() => expect(button("Encontrar horários sem uso")).toBeDefined());
    button("Encontrar horários sem uso")?.onClick?.();
    await vi.waitFor(() => expect(button("Confirmar exclusão")?.disabled).toBe(true));
    expect(command(2)).toEqual({ action: "PREVIEW_CATALOG_MAINTENANCE", operation: "DELETE_UNUSED" });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(onChange).not.toHaveBeenCalled();
    const html = renderToStaticMarkup(panel());
    expect(html).toContain("08:00 · 12:00 · 14:00 · 18:24");
    expect(html).toContain("Código atual: 1513");
    expect(html).toContain("Mostrando 12 de 14 alterações");
    expect(html).not.toContain("Código atual: 1525");
    expect(html).toContain("horários protegidos");
    confirm();
    expect(button("Confirmar exclusão")?.disabled).toBe(false);
    button("Confirmar exclusão")?.onClick?.();
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    expect(command(4)).toEqual({ action: "APPLY_CATALOG_MAINTENANCE", operation: "DELETE_UNUSED", previewId: result.previewId, confirm: true });
    expect(button("Confirmar exclusão")).toBeUndefined();
  });

  it("não aplica a prévia se os códigos forem fixados entre a conferência e a confirmação", async () => {
    fetcher
      .mockResolvedValueOnce(open())
      .mockResolvedValueOnce(open())
      .mockResolvedValueOnce(Response.json(payload("BY_TIME")))
      .mockResolvedValueOnce(Response.json({ sealedAt: "2026-12-01T19:00:00.000Z" }));
    button("Consultar situação dos códigos")?.onClick?.();
    await vi.waitFor(() => expect(button("Ordenar pelo horário de entrada")).toBeDefined());
    button("Ordenar pelo horário de entrada")?.onClick?.();
    await vi.waitFor(() => expect(button("Confirmar alteração de códigos")?.disabled).toBe(true));
    expect(renderToStaticMarkup(panel())).toContain("Novo código: 1510");
    confirm();
    button("Confirmar alteração de códigos")?.onClick?.();
    await vi.waitFor(() => expect(renderToStaticMarkup(panel())).toContain("Códigos definitivos"));
    expect(button("Confirmar alteração de códigos")).toBeUndefined();
    expect(button("Encontrar horários sem uso")).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher.mock.calls[3]?.[1]?.body).toBeUndefined();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("descarta a prévia em conflito e exige nova leitura antes de tentar outra operação", async () => {
    fetcher
      .mockResolvedValueOnce(open())
      .mockResolvedValueOnce(open())
      .mockResolvedValueOnce(Response.json(payload("KEEP_ORDER")))
      .mockResolvedValueOnce(open())
      .mockResolvedValueOnce(Response.json({ error: { message: "O catálogo mudou." } }, { status: 409 }));
    button("Consultar situação dos códigos")?.onClick?.();
    await vi.waitFor(() => expect(button("Preencher lacunas mantendo a ordem")).toBeDefined());
    button("Preencher lacunas mantendo a ordem")?.onClick?.();
    await vi.waitFor(() => expect(button("Confirmar alteração de códigos")?.disabled).toBe(true));
    confirm();
    button("Confirmar alteração de códigos")?.onClick?.();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining("gere uma nova prévia")));
    await vi.waitFor(() => expect(button("Consultar situação dos códigos")).toBeDefined());
    expect(button("Confirmar alteração de códigos")).toBeUndefined();
    expect(onChange).not.toHaveBeenCalled();
  });
});
