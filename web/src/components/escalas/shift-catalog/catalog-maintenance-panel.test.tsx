import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access-view";
import type { CatalogMaintenanceOperation, CatalogMaintenancePreview } from "@/lib/escalas/shift-catalog/catalog-maintenance-contracts";
import { EscalaAccessProvider } from "../access-context";
import { CatalogMaintenancePanel } from "./catalog-maintenance-panel";
import { TurnoExport } from "./turno-export";

// Exercise the real handlers and transport without introducing a browser dependency into Vitest.
const state = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[], simulated: true }));
vi.mock("react", async original => {
  const actual = await original<typeof import("react")>();
  return { ...actual, useState<T>(initial: T) {
    // biome-ignore lint/correctness/useHookAtTopLevel: renderToStaticMarkup exercises the actual React hook; handler tests use isolated in-memory slots.
    if (!state.simulated) return actual.useState(initial);
    const slot = state.cursor++;
    if (!(slot in state.slots)) state.slots[slot] = initial;
    return [state.slots[slot] as T, (value: T) => { state.slots[slot] = value; }] as const;
  } };
});

const administrator: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
const operator: EscalaClientAccess = { channel: "USERNAME", roleLabel: "Operador", administrator: false, allBranches: false,
  branches: [{ code: "07", label: "Filial 07", capabilities: ["shift.manage"] }] };
const fetcher = vi.fn<typeof fetch>();
const onChange = vi.fn(), onError = vi.fn();
const task: Parameters<typeof CatalogMaintenancePanel>[0]["task"] = {
  busy: "", error: "", errorRef: { current: null }, setError: vi.fn(), reportError: vi.fn(), invalidate: vi.fn(), cancel: vi.fn(),
  async run(label, send, accept, options) {
    try { accept(await send(new AbortController().signal)); return true; }
    catch (cause) { const message = cause instanceof Error ? cause.message : label; onError(options?.onError?.(message) ?? message); return false; }
  },
};
type Props = { children?: ReactNode; type?: string; disabled?: boolean; onClick?: () => void; onChange?: (event: { target: { checked: boolean } }) => void };
const panel = () => { state.cursor = 0; return CatalogMaintenancePanel({ disabled: false, task, onChange }); };
function nodes(tree: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!isValidElement<Props>(tree)) return [];
  return [tree, ...nodes(tree.props.children)];
}
function button(label: string) {
  return nodes(panel()).find(node => node.type === "button" && node.props.children === label)?.props;
}
function confirm() {
  nodes(panel()).find(node => node.type === "input" && node.props.type === "checkbox")?.props.onChange?.({ target: { checked: true } });
}
function command(index: number) {
  return JSON.parse(String(fetcher.mock.calls[index]?.[1]?.body));
}
function payload(operation: CatalogMaintenanceOperation, blockedReason: string | null = null): CatalogMaintenancePreview {
  return { previewId: "f".repeat(64), operation, changes: [{ code: 1513, nextCode: operation === "DELETE_UNUSED" ? null : 1510,
    markings: ["08:00", "12:00", "14:00", "18:24"] }], protectedCount: 2, blockedReason };
}

beforeEach(() => { state.simulated = true; state.slots = []; fetcher.mockReset(); onChange.mockClear(); onError.mockClear(); vi.stubGlobal("fetch", fetcher); });
afterEach(() => vi.unstubAllGlobals());

describe("manutenção administrativa de códigos e horários", () => {
  it("mostra a seção separada somente a administradores no ponto de entrada real", () => {
    state.simulated = false;
    const html = (access: EscalaClientAccess) => renderToStaticMarkup(<EscalaAccessProvider value={access}><TurnoExport plans={[]} disabled={false} /></EscalaAccessProvider>);
    expect(html(administrator)).toContain("Organizar códigos e horários");
    expect(html(operator)).not.toContain("Organizar códigos e horários");
  });

  it("lista candidatos e só grava a exclusão depois da confirmação", async () => {
    const result = payload("DELETE_UNUSED");
    fetcher.mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json({ changedCount: 1 }));
    button("Encontrar horários sem uso")?.onClick?.();
    await vi.waitFor(() => expect(button("Confirmar exclusão")?.disabled).toBe(true));
    expect(command(0)).toEqual({ action: "PREVIEW_CATALOG_MAINTENANCE", operation: "DELETE_UNUSED" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    const html = renderToStaticMarkup(panel());
    expect(html).toContain("08:00 · 12:00 · 14:00 · 18:24");
    expect(html).toContain("Código atual: 1513");
    expect(html).toContain("Isso não confirma se os horários são usados em outro sistema");
    confirm();
    expect(button("Confirmar exclusão")?.disabled).toBe(false);
    button("Confirmar exclusão")?.onClick?.();
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    expect(command(1)).toEqual({ action: "APPLY_CATALOG_MAINTENANCE", operation: "DELETE_UNUSED", previewId: result.previewId, confirm: true });
    expect(button("Confirmar exclusão")).toBeUndefined();
  });

  it("descarta a prévia num conflito e não reaplica antes de nova consulta", async () => {
    fetcher.mockResolvedValueOnce(Response.json(payload("KEEP_ORDER")))
      .mockResolvedValueOnce(Response.json({ error: { message: "O catálogo mudou." } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...payload("BY_TIME", "Há uma exportação de horários vigente."), changes: [], previewId: "" }));
    button("Preencher lacunas mantendo a ordem")?.onClick?.();
    await vi.waitFor(() => expect(button("Confirmar alteração de códigos")?.disabled).toBe(true));
    const html = renderToStaticMarkup(panel());
    expect(html).toContain("Código atual: 1513");
    expect(html).toContain("Novo código: 1510");
    expect(html).toContain("Compare os arquivos TXT já enviados");
    confirm();
    button("Confirmar alteração de códigos")?.onClick?.();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining("Gere uma nova prévia")));
    expect(button("Confirmar alteração de códigos")).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled();
    button("Ordenar pelo horário de entrada")?.onClick?.();
    await vi.waitFor(() => expect(renderToStaticMarkup(panel())).toContain("Há uma exportação de horários vigente."));
    expect(command(2)).toEqual({ action: "PREVIEW_CATALOG_MAINTENANCE", operation: "BY_TIME" });
    expect(button("Confirmar alteração de códigos")).toBeUndefined();
  });
});
