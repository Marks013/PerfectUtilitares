import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import type { EscalaAssignment } from "@/lib/escalas/types";
import { EscalaAccessProvider } from "./access-context";
import { branchAbsenceChange, RosterBulkAbsence, RosterCellAbsence } from "./roster-cell-absence";
import { changeWorkforce, readWorkforce, type WorkforceSnapshot } from "./workforce-panel-client";
import { newEmployee, newInput } from "./workspace-model";

const input = newInput("06", "Loja sintética", "2026-12", 42);
const person = { ...newEmployee(42, input.shifts[0].id), activeFrom: "2026-12-01", registration: "0001" };
const day = "2026-12-03";
const absence: EscalaAssignment = { employeeId: person.id, date: day, kind: "ABSENCE", absenceSource: "MANUAL" };
const operator: EscalaClientAccess = { channel: "USERNAME", administrator: false, allBranches: false, roleLabel: "Operador",
  branches: [{ code: "06", label: "Filial 06", capabilities: ["workspace.read", "workspace.save", "employee.manage"] }] };

const hooks = vi.hoisted(() => ({
  cursor: 0, slots: [] as unknown[], effects: [] as (() => void)[], submit: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("./workforce-panel-client", () => ({ readWorkforce: vi.fn(), changeWorkforce: vi.fn() }));
vi.mock("react", async importOriginal => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual,
    useState<T>(initial: T) {
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = initial;
      return [hooks.slots[index], (next: T | ((previous: T) => T)) => {
        hooks.slots[index] = typeof next === "function" ? (next as (previous: T) => T)(hooks.slots[index] as T) : next;
      }];
    },
    useRef<T>(initial: T) {
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = { current: initial };
      return hooks.slots[index];
    },
    useEffect(effect: () => void) { hooks.effects.push(effect); },
  };
});
function captureForm(type: unknown, props: unknown) {
  if (type === "form" && props && typeof props === "object" && "aria-label" in props && props["aria-label"] === "Confirmar afastamento em lote"
    && "onSubmit" in props && typeof props.onSubmit === "function") {
    const submit = props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>;
    hooks.submit = () => submit({ preventDefault: vi.fn() });
  }
}
vi.mock("react/jsx-runtime", async importOriginal => {
  const actual = await importOriginal<typeof import("react/jsx-runtime")>();
  const capture = (factory: typeof actual.jsx) => (...args: Parameters<typeof actual.jsx>) => {
    captureForm(args[0], args[1]); return factory(...args);
  };
  return { ...actual, jsx: capture(actual.jsx), jsxs: capture(actual.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async importOriginal => {
  const actual = await importOriginal<typeof import("react/jsx-dev-runtime")>();
  return { ...actual, jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) => {
    captureForm(args[0], args[1]); return actual.jsxDEV(...args);
  } };
});

beforeEach(() => { hooks.cursor = 0; hooks.slots = []; hooks.effects = []; hooks.submit = undefined; vi.resetAllMocks(); });

describe("afastamentos na célula da escala", () => {
  it("oferece edição a quem gerencia a equipe da própria filial, sem chamar API ao renderizar", () => {
    const save = vi.fn();
    const changed = vi.fn();
    const render = (access: EscalaClientAccess, managed: boolean, assignment?: EscalaAssignment) => renderToStaticMarkup(
      <EscalaAccessProvider value={access}><RosterCellAbsence input={input} person={person} date={day} assignment={assignment}
        administrator={access.administrator} managed={managed} onLocalChange={save} onGlobalChange={changed} /></EscalaAccessProvider>,
    );
    expect(render(operator, true)).toContain("Lançar afastamento");
    expect(render(operator, true, absence)).toContain("Conferir ou corrigir afastamento");
    expect(render(operator, false, absence)).toContain("Conferir ou corrigir afastamento");
    expect(render({ ...operator, branches: [{ ...operator.branches[0], code: "07" }] }, true, absence)).toBe("");
    expect(render({ ...operator, branches: [{ ...operator.branches[0], capabilities: ["workspace.read", "employee.manage"] }] }, true)).toBe("");
    expect(save).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("não oferece alteração em feriado, bloqueio explícito ou dia legado protegido", () => {
    for (const assignment of [
      { ...absence, locked: true },
      { ...absence, kind: "HOLIDAY" as const },
      { employeeId: person.id, date: day, kind: "OFF" as const },
    ]) {
      const html = renderToStaticMarkup(<EscalaAccessProvider value={operator}>
        <RosterCellAbsence input={input} person={person} date={day} assignment={assignment}
          administrator={false} managed onGlobalChange={vi.fn()} />
      </EscalaAccessProvider>);
      expect(html).toBe("");
    }
  });

  it("usa o dia seguinte como retorno e a data de início anterior como chave de edição", () => {
    const initial = { startDate: "2026-12-03", endDate: null };
    expect(branchAbsenceChange(person.registration, { ...initial, endDate: "2026-12-31" }, initial)).toEqual({
      action: "SET_RETURN_DATE", registration: "0001", startDate: "2026-12-03", returnDate: "2027-01-01",
    });
    expect(branchAbsenceChange(person.registration, { startDate: "2026-12-02", endDate: null }, initial)).toEqual({
      action: "SET_ABSENCE", registration: "0001", startDate: "2026-12-02", endDate: null, previousStartDate: "2026-12-03",
    });
    expect(branchAbsenceChange(person.registration, { startDate: "2027-01-02", endDate: "2027-01-31", reason: "VACATION" })).toEqual({
      action: "SET_ABSENCE", registration: "0001", startDate: "2027-01-02", endDate: "2027-01-31", reason: "VACATION",
    });
  });
});

describe("afastamento em lote", () => {
  const person = { ...newEmployee(42, input.shifts[0].id), name: "Pessoa sintética", activeFrom: "2026-12-01", registration: "0001" };
  const dates = ["2026-12-14", "2026-12-15", "2026-12-16"];
  const render = (overrides: Partial<Parameters<typeof RosterBulkAbsence>[0]> = {}, access = operator) => {
    hooks.cursor = 0; hooks.submit = undefined;
    return renderToStaticMarkup(<EscalaAccessProvider value={access}><RosterBulkAbsence
      input={{ ...input, employees: [person] }} person={person} managed={false} dates={dates}
      onDone={vi.fn()} onLocalChange={vi.fn()} {...overrides} /></EscalaAccessProvider>);
  };
  async function load(snapshot: WorkforceSnapshot) {
    vi.mocked(readWorkforce).mockResolvedValue(snapshot);
    for (const effect of hooks.effects.splice(0)) effect();
    await Promise.resolve();
  }
  const snapshot: WorkforceSnapshot = {
    revision: 7, people: [{ branchCode: "06", employee: { ...person, sex: undefined } }], absences: [], catalogs: [],
  };

  it("nega outra filial, datas puladas e qualquer folga, afastamento ou bloqueio já salvo", () => {
    expect(render({}, { ...operator, branches: [{ ...operator.branches[0], code: "07" }] })).toBe("");
    expect(render({ dates: [dates[0], dates[2]] })).toContain("dias consecutivos");
    for (const [kind, locked] of [["OFF", true], ["ABSENCE", false], ["HOLIDAY", false], ["WORK", true], ["WORK", undefined]] as const) {
      expect(render({ input: { ...input, employees: [person], assignments: [{ employeeId: person.id, date: dates[1], kind, locked }] } }))
        .not.toContain("Confirmar afastamento</button>");
    }
  });

  it("usa um único ADD_ABSENCE local e não conclui até o salvamento confirmar", async () => {
    let saved = (_value: boolean) => {};
    const onLocalChange = vi.fn(() => new Promise<boolean>(resolve => { saved = resolve; }));
    const onDone = vi.fn();
    const onBusyChange = vi.fn();
    expect(render({ onLocalChange, onDone, onBusyChange })).toContain("somente neste rascunho");
    const submit = hooks.submit;
    if (!submit) throw new Error("Confirmação indisponível");
    const first = submit();
    await submit();
    expect(onLocalChange).toHaveBeenCalledExactlyOnceWith({ action: "ADD_ABSENCE", employeeId: person.id, startDate: dates[0], endDate: dates[2] });
    expect(onDone).not.toHaveBeenCalled();
    expect(onBusyChange.mock.calls).toEqual([[true]]);
    saved(true);
    await first;
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
  });

  it("não escreve se a Base Global tiver afastamento no meio da seleção", async () => {
    const props = { managed: true, onGlobalChange: vi.fn() };
    expect(render(props)).toContain("Consultando");
    await load({ ...snapshot, absences: [
      { registration: person.registration, startDate: dates[1], endDate: null, source: "FPHI105" },
    ] });
    expect(render(props)).toContain("coincide com o período selecionado");
    expect(hooks.submit).toBeUndefined();
    expect(changeWorkforce).not.toHaveBeenCalled();
  });

  it("envia somente o intervalo global conferido com a revisão vigente; em erro mantém seleção", async () => {
    const props = { managed: true, onGlobalChange: vi.fn(), onDone: vi.fn(), onBusyChange: vi.fn() };
    render(props);
    await load(snapshot);
    expect(render(props)).toContain("Motivo do afastamento");
    const withoutReason = hooks.submit;
    if (!withoutReason) throw new Error("Confirmação indisponível");
    await withoutReason();
    expect(changeWorkforce).not.toHaveBeenCalled();
    expect(render(props)).toContain("Escolha o motivo do afastamento.");
    // O motivo é o primeiro estado do formulário de confirmação.
    hooks.slots[hooks.slots.length - 5] = "VACATION";
    render(props);
    const submit = hooks.submit;
    if (!submit) throw new Error("Confirmação indisponível");
    vi.mocked(changeWorkforce).mockRejectedValueOnce(new Error("A base foi alterada."));
    await submit();
    expect(changeWorkforce).toHaveBeenCalledExactlyOnceWith("06", 7,
      { action: "SET_ABSENCE", registration: person.registration, startDate: dates[0], endDate: dates[2], reason: "VACATION" }, expect.any(AbortSignal));
    expect(props.onGlobalChange).not.toHaveBeenCalled();
    expect(props.onDone).not.toHaveBeenCalled();
    expect(props.onBusyChange.mock.calls).toEqual([[true], [false]]);
    expect(render(props)).toContain("A base foi alterada.");
    vi.mocked(changeWorkforce).mockResolvedValueOnce({ revision: 8, changed: true });
    await submit();
    expect(props.onGlobalChange).toHaveBeenCalledTimes(1);
    expect(props.onDone).toHaveBeenCalledTimes(1);
  });
});
