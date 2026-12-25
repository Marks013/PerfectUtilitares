import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { holidayWorkKey } from "@/lib/escalas/holidays/holiday-work-hours";
import { resetQueryClient } from "../shared/query-test-support";
import { newEmployee, newInput } from "../workspace/workspace-model";
import { useRosterHolidayWork, type RosterHolidayWork } from "./use-roster-holiday-work";

const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  deps: [] as (readonly unknown[] | undefined)[],
  cursor: 0,
  changed: false,
  effects: [] as (() => void)[],
  cleanup: [] as ((() => void) | undefined)[],
}));
vi.mock("react", async importOriginal => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState<T>(initial: T) {
      const slot = hooks.cursor++;
      if (!(slot in hooks.slots)) hooks.slots[slot] = initial;
      return [
        hooks.slots[slot] as T,
        (next: T | ((previous: T) => T)) => {
          hooks.slots[slot] = typeof next === "function" ? (next as (previous: T) => T)(hooks.slots[slot] as T) : next;
          hooks.changed = true;
        },
      ];
    },
    useEffect(effect: () => unknown, deps?: readonly unknown[]) {
      const slot = hooks.cursor++;
      const previous = hooks.deps[slot];
      if (deps && previous?.length === deps.length && deps.every((value, index) => Object.is(value, previous[index]))) return;
      hooks.deps[slot] = deps;
      hooks.effects.push(() => {
        hooks.cleanup[slot]?.();
        const cleanup = effect();
        hooks.cleanup[slot] = typeof cleanup === "function" ? (cleanup as () => void) : undefined;
      });
    },
  };
});
vi.mock("@tanstack/react-query", () => import("../shared/query-test-support"));

const input = newInput("18", "Filial sintética", "2026-12", 42);
input.policy.holidayDates = ["2026-12-25"];
input.policy.paidHolidayDates = ["2026-12-25"];
input.policy.closedDates = ["2026-12-25"];
input.employees = [{ ...newEmployee(42), id: "p1", registration: "1", name: "Pessoa sintética", activeFrom: "2026-12-01", role: "Reposição", sector: "Loja" }];
input.assignments = [{ employeeId: "p1", date: "2026-12-25", kind: "HOLIDAY" }];

type Deferred = { url: string; resolve: (reply: { status: number; body: unknown }) => void };
let requests: Deferred[];
let current: RosterHolidayWork;
let props: { active: boolean; revision: number };

function Harness() {
  current = useRosterHolidayWork({
    input,
    access: null,
    active: props.active,
    restOmissions: undefined,
    selected: null,
    hoursOnly: false,
    canCompleteHolidays: true,
    published: false,
    workspaceId: "grade-18",
    revision: props.revision,
    legacyAbsenceDays: undefined,
    changeClosedHolidayRest: undefined,
  });
  return null;
}
function render() {
  hooks.cursor = 0;
  hooks.changed = false;
  renderToStaticMarkup(<Harness />);
  for (const effect of hooks.effects.splice(0)) effect();
}
async function settle() {
  for (let index = 0; index < 50; index++) {
    if (hooks.changed) render();
    await Promise.resolve();
  }
  if (hooks.changed) render();
}
async function show(next: Partial<typeof props>) {
  props = { ...props, ...next };
  render();
  await settle();
}
const entries = (workedMinutes: number) => ({
  status: 200,
  body: { entries: [{ employeeId: "p1", date: "2026-12-25", workedMinutes, category: "EMPLOYEE" }], days: [{ date: "2026-12-25", entryAllowed: true }] },
});
const shown = () => current.holidayEntry("p1", "2026-12-25")?.workedMinutes;

beforeEach(() => {
  resetQueryClient();
  hooks.slots = [];
  hooks.deps = [];
  hooks.cleanup = [];
  hooks.effects = [];
  requests = [];
  props = { active: true, revision: 2 };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (url: string) =>
        new Promise(resolve => {
          requests.push({
            url,
            resolve: reply => resolve({ ok: reply.status < 300, status: reply.status, headers: new Headers(), json: async () => reply.body }),
          });
        }),
    ),
  );
});
afterEach(() => {
  for (const cleanup of hooks.cleanup) cleanup?.();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("lançamentos de feriado na grade", () => {
  it("só consulta com a grade visível", async () => {
    await show({ active: false });
    expect(requests).toHaveLength(0);
    await show({ active: true });
    expect(requests.map(request => request.url)).toEqual(["/api/escalas/holiday-work-hours?id=grade-18&revision=2"]);
    requests[0].resolve(entries(440));
    await settle();
    expect(shown()).toBe(440);
    expect(current.holidayCellAction("EMPLOYEE", "2026-12-25", current.holidayEntry("p1", "2026-12-25"))).toContain("Conferir trabalho");
  });

  it("não mostra na revisão nova a resposta atrasada da anterior", async () => {
    await show({});
    await show({ revision: 3 });
    requests[1].resolve(entries(300));
    await settle();
    requests[0].resolve(entries(440));
    await settle();
    expect(shown()).toBe(300);
  });

  it("mantém o que o editor acabou de gravar quando a leitura chega depois", async () => {
    await show({});
    current.recordHolidayEntry(holidayWorkKey("p1", "2026-12-25"), { workedMinutes: 480, category: "EMPLOYEE" });
    await settle();
    expect(shown()).toBe(480);
    requests[0].resolve(entries(440));
    await settle();
    expect(shown()).toBe(480);
    current.recordHolidayEntry(holidayWorkKey("p1", "2026-12-25"), null);
    await settle();
    expect(shown()).toBeUndefined();
  });

  it("voltar à grade em seguida não relê os lançamentos", async () => {
    await show({});
    requests[0].resolve(entries(440));
    await settle();
    await show({ active: false });
    await show({ active: true });
    expect(requests).toHaveLength(1);
    expect(shown()).toBe(440);
  });

  it("uma falha de leitura não apaga o que já está na grade", async () => {
    await show({});
    requests[0].resolve(entries(440));
    await settle();
    await show({ active: false });
    vi.setSystemTime(new Date("2026-12-01T10:01:00Z"));
    await show({ active: true });
    expect(requests).toHaveLength(2);
    requests[1].resolve({ status: 500, body: {} });
    await settle();
    expect(shown()).toBe(440);
  });
});
