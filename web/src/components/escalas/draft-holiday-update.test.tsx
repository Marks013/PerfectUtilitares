import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { DraftHolidayUpdate } from "./draft-holiday-update";
import { newInput } from "./workspace-model";

const hooks = vi.hoisted(() => ({
  simulated: false, cursor: 0, slots: [] as unknown[], cleanup: undefined as (() => void) | undefined,
}));
vi.mock("react", async original => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState<T>(initial: T) {
      // biome-ignore lint/correctness/useHookAtTopLevel: SSR uses real hooks; isolated handlers use stable slots.
      if (!hooks.simulated) return react.useState(initial);
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = initial;
      return [hooks.slots[index] as T, (value: T) => { hooks.slots[index] = value; }] as const;
    },
    useRef<T>(initial: T) {
      // biome-ignore lint/correctness/useHookAtTopLevel: SSR uses real hooks; isolated handlers use stable slots.
      if (!hooks.simulated) return react.useRef(initial);
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = { current: initial };
      return hooks.slots[index] as { current: T };
    },
    useEffect(effect: import("react").EffectCallback, deps: import("react").DependencyList) {
      // biome-ignore lint/correctness/useHookAtTopLevel: SSR uses real hooks; isolated handlers capture the unmount callback.
      if (!hooks.simulated) react.useEffect(effect, deps);
      else if (deps.length === 0) hooks.cleanup ??= effect() || undefined;
    },
  };
});

const workspace: EscalaWorkspace = {
  id: "plan", revision: 5, status: "DRAFT", canEdit: true, canPublish: true, updatedAt: "2026-12-08T13:00:00Z",
  input: newInput("02", "Icaraíma", "2027-01", 42),
  validation: { valid: true, readyToPublish: false, minimumCoverageMargin: 0, summaries: [], issues: [] },
};
const impact = {
  municipality: "ICARAIMA", dates: [{ date: "2027-01-20", before: "NONE", after: "CLOSED" }], changedAssignments: 2,
  conflicts: [] as { date: string; reason: string }[],
  calendar: [{ date: "2027-01-20", name: "Feriado municipal", state: "CLOSED" }], impactToken: "a".repeat(64),
};
const fetcher = vi.fn<typeof fetch>();
const onApplied = vi.fn<(before: EscalaWorkspace, saved: EscalaWorkspace) => boolean>();
type Props = Parameters<typeof DraftHolidayUpdate>[0];
type Button = { children?: ReactNode; disabled?: boolean; onClick?: () => void };

function previewBody(properties: Partial<Props> = {}) {
  hooks.cursor = 0;
  const element = DraftHolidayUpdate({ workspace, onApplied, ...properties });
  if (!element) throw Error("Painel ausente.");
  return Reflect.apply(element.type, undefined, [element.props]) as ReactNode;
}

function nodes(value: ReactNode): ReactElement<Button>[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!isValidElement<Button>(value)) return [];
  return [value, ...nodes(value.props.children)];
}

function button(label: string, properties?: Partial<Props>) {
  return nodes(previewBody(properties)).find(node => node.type === "button" && node.props.children === label)?.props;
}

async function openPreview(response = impact) {
  fetcher.mockResolvedValueOnce(Response.json(response));
  button("Conferir feriados")?.onClick?.();
  await vi.waitFor(() => expect(button("Conferir feriados")?.disabled).toBe(false));
}

beforeEach(() => {
  hooks.simulated = false;
  hooks.slots = [];
  hooks.cleanup = undefined;
  onApplied.mockReset().mockReturnValue(true);
  fetcher.mockReset();
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => vi.unstubAllGlobals());

describe("atualização pontual de feriados no rascunho", () => {
  it("offers explicit preview only for drafts and does not fetch on render", () => {
    expect(renderToStaticMarkup(<DraftHolidayUpdate workspace={workspace} onApplied={onApplied} />)).toContain("Conferir feriados");
    expect(renderToStaticMarkup(<DraftHolidayUpdate workspace={{ ...workspace, status: "PUBLISHED" }} onApplied={onApplied} />)).toBe("");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reviews the saved revision and applies only with the token from this preview", async () => {
    hooks.simulated = true;
    await openPreview();
    expect(renderToStaticMarkup(previewBody())).toContain("20/01/2027");
    expect(renderToStaticMarkup(previewBody())).toContain("<strong>20/01/2027 · Feriado municipal</strong>");
    expect(fetcher).toHaveBeenCalledWith("/api/escalas/feriados/rascunho", expect.objectContaining({
      method: "POST", body: JSON.stringify({ action: "PREVIEW", workspaceId: "plan", expectedRevision: 5 }),
    }));
    expect(button("Atualizar só os feriados", { applyDisabledReason: "Conclua a edição local." })).toBeUndefined();
    expect(button("Atualizar só os feriados", { workspace: { ...workspace, canEdit: false } })).toBeUndefined();
    expect(renderToStaticMarkup(previewBody({ applyDisabledReason: "Conclua a edição local." }))).toContain("Conclua a edição local.");
    fetcher.mockResolvedValueOnce(Response.json({ workspace: { ...workspace, revision: 6 } }));
    button("Atualizar só os feriados")?.onClick?.();
    await vi.waitFor(() => expect(onApplied).toHaveBeenCalledExactlyOnceWith(workspace, { ...workspace, revision: 6 }));
    expect(fetcher).toHaveBeenLastCalledWith("/api/escalas/feriados/rascunho", expect.objectContaining({
      method: "POST", body: JSON.stringify({ action: "APPLY", workspaceId: "plan", expectedRevision: 5, impactToken: impact.impactToken }),
    }));
    expect(button("Atualizar só os feriados")).toBeUndefined();
  });

  it("shows an actionable error and never offers to apply a malformed preview", async () => {
    hooks.simulated = true;
    await openPreview({ ...impact, impactToken: "incomplete" });
    expect(renderToStaticMarkup(previewBody())).toContain('tabindex="-1" role="alert">A prévia dos feriados veio incompleta. Confira novamente.');
    expect(button("Atualizar só os feriados")).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("shows a protected conflict or a matching calendar without offering apply", async () => {
    hooks.simulated = true;
    await openPreview({ ...impact, conflicts: [{ date: "2027-01-20", reason: "Existe trabalho bloqueado." }] });
    expect(renderToStaticMarkup(previewBody())).toContain("Existe trabalho bloqueado.");
    expect(button("Atualizar só os feriados")).toBeUndefined();
    await openPreview({ ...impact, dates: [], conflicts: [], changedAssignments: 0 });
    expect(renderToStaticMarkup(previewBody())).toContain("O rascunho já segue o calendário deste período.");
    expect(button("Atualizar só os feriados")).toBeUndefined();
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("clears a stale token and never retries a write", async () => {
    hooks.simulated = true;
    await openPreview();
    fetcher.mockResolvedValueOnce(Response.json({
      error: { code: "ESCALA_MUNICIPAL_CALENDAR_CHANGED", message: "Calendário mudou. Confira novamente." },
    }, { status: 409 }));
    button("Atualizar só os feriados")?.onClick?.();
    await vi.waitFor(() => expect(renderToStaticMarkup(previewBody())).toContain("Calendário mudou. Confira novamente."));
    expect(button("Atualizar só os feriados")).toBeUndefined();
    expect(onApplied).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not silently replace a workspace when local edits prevent adopting the new revision", async () => {
    hooks.simulated = true;
    onApplied.mockReturnValueOnce(false);
    await openPreview();
    fetcher.mockResolvedValueOnce(Response.json({ workspace: { ...workspace, revision: 6, canEdit: false } }));
    button("Atualizar só os feriados")?.onClick?.();
    await vi.waitFor(() => expect(renderToStaticMarkup(previewBody())).toContain("Reabra o rascunho após resolver as edições locais"));
    expect(onApplied).toHaveBeenCalledExactlyOnceWith(workspace, { ...workspace, revision: 6, canEdit: false });
    expect(button("Atualizar só os feriados")).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("aborts an old preview when the draft context is removed", async () => {
    hooks.simulated = true;
    let release!: (response: Response) => void;
    fetcher.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    button("Conferir feriados")?.onClick?.();
    expect(button("Conferindo feriados…")?.disabled).toBe(true);
    hooks.cleanup?.();
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    release(Response.json(impact));
    await fetcher.mock.results[0]?.value;
    expect(button("Atualizar só os feriados")).toBeUndefined();
    expect(onApplied).not.toHaveBeenCalled();
  });
});
