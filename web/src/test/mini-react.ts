/**
 * Renderizador mínimo para testar comportamento sem DOM: executa os componentes, guarda o estado por posição e key como o React
 * e descarta o estado do que sai da tela. Use com `vi.mock("react", ...)` espalhando `reactHooks` sobre o módulo original.
 */
type Element = { $$typeof: symbol; type: unknown; key: string | null; props: Record<string, unknown> };
type Slot = { value?: unknown; deps?: readonly unknown[]; cleanup?: unknown; set?: (next: unknown) => void };
type Context = { $$typeof: symbol; _currentValue: unknown };
export type Host = { type: unknown; props: Record<string, unknown>; children: Array<Host | string> };

const instances = new Map<string, Slot[]>();
const visited = new Set<string>();
const contexts = new Map<Context, unknown[]>();
const effects: Array<() => void> = [];
let current: { path: string; slots: Slot[]; cursor: number };
let changed = false;

function slot() {
  const index = current.cursor++;
  current.slots[index] ??= {};
  return current.slots[index];
}

const moved = (before: readonly unknown[] | undefined, after: readonly unknown[] | undefined) =>
  !before || !after || after.length !== before.length || after.some((value, index) => !Object.is(value, before[index]));

function useState<T>(initial?: T | (() => T)) {
  const cell = slot();
  if (!cell.set) {
    cell.value = typeof initial === "function" ? (initial as () => T)() : initial;
    cell.set = next => {
      const value = typeof next === "function" ? (next as (previous: unknown) => unknown)(cell.value) : next;
      if (!Object.is(value, cell.value)) changed = true;
      cell.value = value;
    };
  }
  return [cell.value as T, cell.set] as const;
}

function useEffect(effect: () => unknown, deps?: readonly unknown[]) {
  const cell = slot();
  if (!moved(cell.deps, deps)) return;
  cell.deps = deps;
  effects.push(() => {
    if (typeof cell.cleanup === "function") cell.cleanup();
    cell.cleanup = effect();
  });
}

function useMemo<T>(read: () => T, deps: readonly unknown[]) {
  const cell = slot();
  if (moved(cell.deps, deps)) {
    cell.deps = deps;
    cell.value = read();
  }
  return cell.value as T;
}

export const reactHooks = {
  useState,
  useEffect,
  useLayoutEffect: useEffect,
  useMemo,
  useCallback: <T>(callback: T, deps: readonly unknown[]) => useMemo(() => callback, deps),
  useRef: <T>(initial: T) => useState(() => ({ current: initial }))[0],
  useId: () => useState(() => `id-${current.path}-${current.cursor}`)[0],
  useEffectEvent: <T>(callback: T) => callback,
  useContext: (context: Context) => contexts.get(context)?.at(-1) ?? context._currentValue,
};

const isElement = (node: unknown): node is Element => typeof node === "object" && node !== null && "$$typeof" in node && "props" in node;

function walk(node: unknown, path: string): Array<Host | string> {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap((child, index) => walk(child, `${path}.${isElement(child) && child.key !== null ? `$${child.key}` : index}`));
  if (!isElement(node)) return [];
  const { type, props, key } = node;
  const here = key === null ? path : `${path}$${key}`;
  if (typeof type === "function") {
    const id = `${here}/${type.name}`;
    const slots = instances.get(id) ?? [];
    instances.set(id, slots);
    visited.add(id);
    current = { path: id, slots, cursor: 0 };
    return walk((type as (input: unknown) => unknown)(props), id);
  }
  const context = type as Context;
  if (typeof type === "object" && context?.$$typeof === Symbol.for("react.context")) {
    const stack = contexts.get(context) ?? [];
    contexts.set(context, stack);
    stack.push(props.value);
    const result = walk(props.children, `${here}/context`);
    stack.pop();
    return result;
  }
  if (type === Symbol.for("react.fragment")) return walk(props.children, `${here}/fragment`);
  return [{ type, props, children: walk(props.children, `${here}/${typeof type === "string" ? type : "host"}`) }];
}

function unmountMissing() {
  for (const [id, slots] of instances) {
    if (visited.has(id)) continue;
    for (const cell of slots) if (typeof cell.cleanup === "function") cell.cleanup();
    instances.delete(id);
  }
}

export const textOf = (node: Host | string): string => (typeof node === "string" ? node : node.children.map(textOf).join(""));

function search(nodes: Array<Host | string>, match: (node: Host) => boolean): Host[] {
  return nodes.flatMap(node => (typeof node === "string" ? [] : [...(match(node) ? [node] : []), ...search(node.children, match)]));
}

export function mount(element: unknown) {
  instances.clear();
  contexts.clear();
  let root = element;
  function render() {
    let tree: Array<Host | string> = [];
    for (let pass = 0; pass < 20; pass++) {
      changed = false;
      visited.clear();
      tree = walk(root, "root");
      unmountMissing();
      for (const run of effects.splice(0)) run();
      if (!changed) return tree;
    }
    throw new Error("A tela não parou de atualizar.");
  }
  render();
  const all = (match: (node: Host) => boolean) => search(render(), match);
  function get(match: (node: Host) => boolean, name: string) {
    const [found] = all(match);
    if (!found) throw new Error(`Não encontrado: ${name}`);
    return found;
  }
  return {
    all,
    get,
    render,
    text: () => render().map(textOf).join(""),
    button: (label: string) => get(node => node.type === "button" && textOf(node).includes(label), label),
    click(label: string) {
      const found = this.button(label);
      (found.props.onClick as (event: unknown) => void)({ preventDefault() {} });
      render();
    },
    change(found: Host, value: string | boolean) {
      (found.props.onChange as (event: unknown) => void)({ target: { value, checked: value } });
      render();
    },
    update(next: unknown) {
      root = next;
      render();
    },
  };
}
