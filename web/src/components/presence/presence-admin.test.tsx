import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PresenceAdmin } from "./presence-admin";

const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  const dependencies: (readonly unknown[] | undefined)[] = [];
  const cleanups: (() => void)[] = [];
  const effects: (() => void)[] = [];
  let cursor = 0;

  function changed(index: number, next: readonly unknown[]) {
    const previous = dependencies[index];
    dependencies[index] = next;
    return !previous || previous.length !== next.length || next.some((value, i) => !Object.is(value, previous[i]));
  }

  return {
    begin() { cursor = 0; },
    flush() { for (const effect of effects.splice(0)) effect(); },
    reset() {
      for (const cleanup of cleanups.splice(0)) cleanup?.();
      slots.length = 0;
      dependencies.length = 0;
      cursor = 0;
    },
    useState<T>(initial: T) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index] as T, (value: T) => { slots[index] = value; }] as const;
    },
    useRef<T>(initial: T) {
      const index = cursor++;
      slots[index] ??= { current: initial };
      return slots[index] as { current: T };
    },
    useMemo<T>(create: () => T, deps: readonly unknown[]) {
      const index = cursor++;
      if (changed(index, deps)) slots[index] = create();
      return slots[index] as T;
    },
    useCallback<T>(callback: T, deps: readonly unknown[]) {
      const index = cursor++;
      if (changed(index, deps)) slots[index] = callback;
      return slots[index] as T;
    },
    useEffect(effect: () => undefined | (() => void), deps: readonly unknown[]) {
      const index = cursor++;
      if (!changed(index, deps)) return;
      effects.push(() => {
        cleanups[index]?.();
        const cleanup = effect();
        cleanups[index] = cleanup ?? (() => undefined);
      });
    },
  };
});

vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), ...hooks }));

const endpoint = "/api/admin/presencas";
const firstPage = `${endpoint}?limit=51`;
const read = vi.fn<typeof fetch>();
const summary = (id: string) => ({
  id, title: `Evento ${id}`, eventSlug: id, startsAt: "2026-12-15T10:00:00Z",
  confirmationDeadline: "2026-12-10T10:00:00Z", status: "DRAFT",
  _count: { guests: 0, gifts: 0 },
});
const detail = (id: string, title: string, status = "DRAFT") => Response.json({
  ...summary(id), title, status, guests: [], gifts: [], giftCategories: [],
});

type ElementProps = {
  children?: ReactNode;
  disabled?: boolean;
  role?: string;
  message?: string;
  onClick?: () => void;
  onRefresh?: () => Promise<void>;
};

function nodes(node: ReactNode): ReactElement<ElementProps>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<ElementProps>(node)) return [];
  return [node, ...nodes(node.props.children)];
}

function render() {
  hooks.begin();
  const result = nodes(PresenceAdmin());
  hooks.flush();
  return result;
}

function control(label: string) {
  const button = render().find((node) => node.type === "button" &&
    [node.props.children].flat().some((child) => child === label ||
      (isValidElement<ElementProps>(child) && child.props.children === label)));
  if (!button) throw new Error(`Botão indisponível: ${label}`);
  return button.props;
}

function click(label: string) {
  const button = control(label);
  if (button.disabled || !button.onClick) throw new Error(`Botão indisponível: ${label}`);
  button.onClick();
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => { resolve = done; });
  return { pending, resolve };
}

let visibility: DocumentVisibilityState;
let tracked: { signal: AbortSignal; url: string; response: ReturnType<typeof deferredResponse> }[];
let visibilityEvents: EventTarget;

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  tracked = [];
  visibilityEvents = new EventTarget();
  vi.stubGlobal("window", { setInterval, clearInterval });
  vi.stubGlobal("document", {
    get visibilityState() { return visibility; },
    addEventListener: visibilityEvents.addEventListener.bind(visibilityEvents),
    removeEventListener: visibilityEvents.removeEventListener.bind(visibilityEvents),
  });
  read.mockReset().mockImplementation((url, init) => {
    if (url === firstPage) return Promise.resolve(Response.json([summary("A"), summary("B")]));
    const signal = init?.signal;
    if (!signal) throw new Error("Leitura de detalhe sem AbortSignal");
    const response = deferredResponse();
    tracked.push({ url: String(url), signal, response });
    return response.pending;
  });
  vi.stubGlobal("fetch", read);
});

afterEach(() => {
  hooks.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  return render();
}

async function start() {
  render();
  await settle();
}

function heading(title: string) {
  return render().some((node) => node.type === "h2" && node.props.children === title);
}

function hasNotice() {
  return render().some((node) => node.props.role === "status" && node.props.children === "Eventos atualizados.");
}

describe("PresenceAdmin event detail polling", () => {
  it("keeps the first invitation editor open when a refresh discovers another event", async () => {
    read.mockResolvedValueOnce(Response.json([]));
    await start();
    expect(heading("Novo evento")).toBe(true);
    click("Atualizar");
    await settle();
    expect(tracked).toHaveLength(1);
    tracked[0].response.resolve(detail("A", "Evento externo"));
    await settle();
    expect(heading("Novo evento")).toBe(true);
    expect(heading("Evento externo")).toBe(false);
  });

  it("applies a six-second read despite the polling deadline and stops after unmount", async () => {
    await start();
    expect(control("Atualizando...").disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(tracked.map(({ url }) => url)).toEqual([`${endpoint}/A`]);
    await vi.advanceTimersByTimeAsync(1_000);
    tracked[0].response.resolve(detail("A", "Detalhe A"));
    await settle();
    expect(heading("Detalhe A")).toBe(true);
    expect(control("Atualizar").disabled).toBe(false);

    visibility = "hidden";
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tracked).toHaveLength(1);
    visibility = "visible";
    visibilityEvents.dispatchEvent(new Event("visibilitychange"));
    expect(tracked).toHaveLength(2);
    hooks.reset();
    expect(tracked[1].signal.aborted).toBe(true);
    visibilityEvents.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tracked).toHaveLength(2);
  });

  it("discards both cancelled responses when switching from A to B and back to A", async () => {
    await start();
    click("Evento B");
    click("Evento A");
    render();
    expect(tracked.map(({ url }) => url)).toEqual([`${endpoint}/A`, `${endpoint}/B`, `${endpoint}/A`]);
    expect(tracked.map(({ signal }) => signal.aborted)).toEqual([true, true, false]);
    tracked[0].response.resolve(detail("A", "A antigo"));
    tracked[1].response.resolve(detail("B", "B antigo"));
    await settle();
    expect(control("Atualizando...").disabled).toBe(true);
    expect(heading("A antigo")).toBe(false);
    expect(heading("B antigo")).toBe(false);
    tracked[2].response.resolve(detail("A", "A atual"));
    await settle();
    expect(heading("A atual")).toBe(true);
  });

  it("shares a pending poll with manual refresh and only announces an applied result", async () => {
    await start();
    tracked[0].response.resolve(detail("A", "Detalhe A"));
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    click("Atualizar");
    expect(tracked).toHaveLength(2);
    expect(hasNotice()).toBe(false);
    tracked[1].response.resolve(detail("A", "A atualizado"));
    await settle();
    expect(heading("A atualizado")).toBe(true);
    expect(hasNotice()).toBe(true);

    click("Atualizar");
    click("Evento B");
    render();
    tracked[2].response.resolve(detail("A", "A cancelado"));
    await settle();
    expect(hasNotice()).toBe(false);
    expect(heading("A cancelado")).toBe(false);
    tracked[3].response.resolve(detail("B", "Detalhe B"));
    await settle();
    expect(heading("Detalhe B")).toBe(true);
    expect(control("Atualizar").disabled).toBe(false);
  });

  it("reports read failures, retries on the next poll and refreshes from a fresh read after a mutation", async () => {
    await start();
    tracked[0].response.resolve(Response.json({ error: "Leitura indisponível" }, { status: 503 }));
    expect((await settle()).some((node) => node.props.message === "Leitura indisponível")).toBe(true);
    expect(control("Atualizar").disabled).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    tracked[1].response.resolve(detail("A", "A recuperado"));
    expect((await settle()).some((node) => node.props.message === "Leitura indisponível")).toBe(false);
    expect(heading("A recuperado")).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);
    click("Presentes");
    const onRefresh = render().find((node) => node.props.onRefresh)?.props.onRefresh;
    if (!onRefresh) throw new Error("Atualização depois da mutação indisponível");
    const refreshed = onRefresh();
    expect(tracked[2].signal.aborted).toBe(true);
    expect(tracked[3].signal.aborted).toBe(false);
    tracked[3].response.resolve(detail("A", "A após salvar"));
    await refreshed;
    tracked[2].response.resolve(detail("A", "A antes de salvar"));
    await settle();
    expect(heading("A após salvar")).toBe(true);
    expect(heading("A antes de salvar")).toBe(false);

    click("Atualizar");
    tracked[4].response.resolve(Response.json({ error: "Falha ao atualizar" }, { status: 503 }));
    expect((await settle()).some((node) => node.props.message === "Falha ao atualizar")).toBe(true);
    expect(hasNotice()).toBe(false);
    expect(control("Atualizar").disabled).toBe(false);
  });

  it("pages the event list and loads older events on request", async () => {
    const many = (count: number) => Response.json(Array.from({ length: count }, (_, index) => summary(`E${index}`)));
    read.mockResolvedValueOnce(many(51));
    await start();
    expect(() => control("Evento E49")).not.toThrow();
    expect(() => control("Evento E50")).toThrow();

    read.mockResolvedValueOnce(many(51));
    click("Carregar eventos anteriores");
    await settle();
    expect(read).toHaveBeenLastCalledWith(`${endpoint}?limit=101`, expect.anything());
    expect(() => control("Evento E50")).not.toThrow();
    expect(() => control("Carregar eventos anteriores")).toThrow();
  });
});
