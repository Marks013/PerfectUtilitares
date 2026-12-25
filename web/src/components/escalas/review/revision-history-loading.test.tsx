import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { resetQueryClient } from "../shared/query-test-support";
import { RevisionHistory } from "./revision-history";

const ui = vi.hoisted(() => ({
  slots: [] as unknown[],
  deps: [] as (readonly unknown[] | undefined)[],
  cursor: 0,
  changed: false,
  effects: [] as (() => void)[],
  toggle: undefined as ((event: { currentTarget: { open: boolean } }) => void) | undefined,
  update: undefined as (() => void) | undefined,
}));
vi.mock("react", async importOriginal => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState<T>(initial: T) {
      const slot = ui.cursor++;
      if (!(slot in ui.slots)) ui.slots[slot] = initial;
      return [
        ui.slots[slot] as T,
        (next: T | ((previous: T) => T)) => {
          ui.slots[slot] = typeof next === "function" ? (next as (previous: T) => T)(ui.slots[slot] as T) : next;
          ui.changed = true;
        },
      ];
    },
    useEffect(effect: () => unknown, deps?: readonly unknown[]) {
      const slot = ui.cursor++;
      const previous = ui.deps[slot];
      if (deps && previous?.length === deps.length && deps.every((value, index) => Object.is(value, previous[index]))) return;
      ui.deps[slot] = deps;
      ui.effects.push(effect);
    },
  };
});
vi.mock("react/jsx-dev-runtime", async importOriginal => {
  const actual = await importOriginal<typeof import("react/jsx-dev-runtime")>();
  return {
    ...actual,
    jsxDEV(...args: Parameters<typeof actual.jsxDEV>) {
      const props = args[1] as { children?: unknown; onClick?: () => void; onToggle?: typeof ui.toggle };
      if (args[0] === "details") ui.toggle = props.onToggle;
      if (props.children === "Atualizar histórico") ui.update = props.onClick;
      return actual.jsxDEV(...args);
    },
  };
});
vi.mock("@tanstack/react-query", () => import("../shared/query-test-support"));

type Reply = { status: number; body: unknown };
let replies: ((reply: Reply) => void)[];
let revision: number;
let html: string;

function render() {
  ui.cursor = 0;
  ui.changed = false;
  ui.update = undefined;
  html = renderToStaticMarkup(<RevisionHistory workspace={{ id: "w", revision, status: "DRAFT" }} onRestore={() => undefined} />);
  for (const effect of ui.effects.splice(0)) effect();
}
async function settle() {
  for (let index = 0; index < 50; index++) {
    if (ui.changed) render();
    await Promise.resolve();
  }
  if (ui.changed) render();
}
async function open() {
  ui.toggle?.({ currentTarget: { open: true } });
  await settle();
}
const list = (action: string): Reply => ({
  status: 200,
  body: { revisions: [{ revision: 2, status: "DRAFT", createdAt: "2026-12-01T10:00:00Z", autosave: false, author: null, action, current: false }] },
});

beforeEach(() => {
  resetQueryClient();
  ui.slots = [];
  ui.deps = [];
  ui.effects = [];
  replies = [];
  revision = 4;
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal(
    "fetch",
    vi.fn(
      () =>
        new Promise(resolve => {
          replies.push(reply => resolve({ ok: reply.status < 300, status: reply.status, headers: new Headers(), json: async () => reply.body }));
        }),
    ),
  );
  render();
});
afterEach(() => vi.unstubAllGlobals());

describe("leitura do histórico de revisões", () => {
  it("lê só ao abrir e não relê a mesma revisão", async () => {
    expect(replies).toHaveLength(0);
    await open();
    expect(html).toContain("Carregando histórico…");
    replies[0](list("Ajuste da grade"));
    await settle();
    expect(html).toContain("Ajuste da grade");
    await open();
    expect(replies).toHaveLength(1);
  });

  it("numa revisão nova esconde a lista anterior e só relê a pedido", async () => {
    await open();
    replies[0](list("Ajuste da grade"));
    await settle();
    revision = 5;
    render();
    await settle();
    expect(html).not.toContain("Ajuste da grade");
    expect(replies).toHaveLength(1);
    ui.update?.();
    await settle();
    replies[1](list("Importação"));
    await settle();
    expect(html).toContain("Importação");
    expect(ui.update).toBeUndefined();
  });

  it("não mostra a resposta atrasada de outra revisão", async () => {
    await open();
    revision = 5;
    render();
    replies[0](list("Ajuste antigo"));
    await settle();
    expect(html).not.toContain("Ajuste antigo");
  });

  it("mostra a falha e tenta de novo quando o bloco é reaberto", async () => {
    await open();
    replies[0]({ status: 500, body: { error: { message: "Falha do histórico" } } });
    await settle();
    expect(html).toContain('role="alert"');
    expect(replies).toHaveLength(1);
    await open();
    expect(replies).toHaveLength(2);
    expect(html).not.toContain('role="alert"');
    replies[1](list("Ajuste da grade"));
    await settle();
    expect(html).toContain("Ajuste da grade");
  });
});
