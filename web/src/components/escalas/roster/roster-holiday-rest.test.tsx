import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EscalaAccessProvider } from "../access-context";
import { renderWithQueries } from "../access-test-support";
import { Roster } from "./roster";
import { newEmployee, newInput } from "../workspace/workspace-model";

const state = vi.hoisted(() => ({
  nullStates: 0,
  selected: { employeeId: "p1", date: "2026-12-25" },
  command: undefined as (() => void) | undefined,
}));
vi.mock("react", async importOriginal => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, useState: (initial: unknown) => actual.useState(initial === null && state.nullStates++ === 0 ? state.selected : initial) };
});
vi.mock("react/jsx-dev-runtime", async importOriginal => {
  const actual = await importOriginal<typeof import("react/jsx-dev-runtime")>();
  return {
    ...actual,
    jsxDEV(...args: Parameters<typeof actual.jsxDEV>) {
      if (args[0] === "button") {
        const props = args[1] as { children?: unknown; onClick?: () => void };
        if (props.children === "Aceitar folga neste feriado" || props.children === "Retirar exceção de folga") state.command = props.onClick;
      }
      return actual.jsxDEV(...args);
    },
  };
});

const admin: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
const operator: EscalaClientAccess = {
  channel: "USERNAME",
  roleLabel: "Operador",
  administrator: false,
  allBranches: false,
  branches: [{ code: "18", label: "Filial 18", capabilities: ["workspace.read", "workspace.save", "schedule.apply"] }],
};

const changeClosedHolidayRest = vi.fn();
function render(access = admin, { approved = false, published = false, pending = false, fixedWeekend = false } = {}) {
  const input = newInput("18", "Filial sintética", "2026-12", 42);
  input.policy.holidayDates = ["2026-12-25"];
  input.policy.paidHolidayDates = ["2026-12-25"];
  input.policy.closedDates = ["2026-12-25"];
  if (fixedWeekend) input.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
  input.employees = [
    { ...newEmployee(42), id: "p1", registration: "1", name: "Pessoa sintética", activeFrom: "2026-12-01", role: "Reposição", sector: "Loja" },
  ];
  input.assignments = [{ employeeId: "p1", date: "2026-12-25", kind: "HOLIDAY", ...(approved ? { holidayRestApproved: true } : {}) }];
  state.nullStates = 0;
  state.command = undefined;
  return renderWithQueries(
    <EscalaAccessProvider value={access}>
      <Roster
        input={input}
        workspaceId="grade-18"
        revision={2}
        validation={null}
        disabled={false}
        published={published}
        canUnlock={false}
        onChange={vi.fn()}
        mode="rest"
        holidayHoursEditDisabled={pending}
        changeClosedHolidayRest={changeClosedHolidayRest}
      />
    </EscalaAccessProvider>,
  );
}

beforeEach(() => changeClosedHolidayRest.mockClear());

describe("exceção de folga no feriado pela grade", () => {
  it("confirma e retira apenas a marcação selecionada sem publicar", () => {
    const eligible = render();
    expect(eligible).toContain("Feriado fechado · Pessoa sintética · 25/12/2026");
    expect(eligible).toContain("Aceitar folga neste feriado");
    expect(changeClosedHolidayRest).not.toHaveBeenCalled();
    state.command?.();
    expect(changeClosedHolidayRest).toHaveBeenCalledExactlyOnceWith({ employeeId: "p1", date: "2026-12-25", approved: true });

    const approved = render(admin, { approved: true });
    expect(approved).toContain("Folga aceita neste feriado para esta pessoa.");
    expect(approved).toContain("Pessoa sintética, 25/12/2026: Folga aceita pelo administrador em feriado fechado.");
    expect(approved).toMatch(/<button[^>]*background-color:#FDBA74[^>]*data-kind="HOLIDAY"[^>]*data-code="F"/);
    expect(approved).toContain("Retirar exceção de folga");
    state.command?.();
    expect(changeClosedHolidayRest).toHaveBeenLastCalledWith({ employeeId: "p1", date: "2026-12-25", approved: false });
  });

  it("não expõe a exceção para operador ou publicação", () => {
    for (const html of [render(operator), render(admin, { published: true })]) {
      expect(html).not.toContain("Aceitar folga neste feriado");
      expect(html).not.toContain("Retirar exceção de folga");
    }
  });

  it("desativa a ação enquanto outra alteração está pendente", () => {
    const html = render(admin, { pending: true });
    expect(html).toContain("conclua as alterações pendentes");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Aceitar folga neste feriado<\/button>/);
  });

  it("no fim de semana fixo explica por que o feriado de dia útil não vira folga", () => {
    const html = render(admin, { fixedWeekend: true });
    expect(html).toContain("No fim de semana fixo a pessoa já folga sábado e domingo.");
    expect(html).not.toContain("Aceitar folga neste feriado");

    const saved = render(admin, { fixedWeekend: true, approved: true });
    expect(saved).toContain("Retirar exceção de folga");
    expect(saved).not.toContain("Folga aceita neste feriado para esta pessoa.");
  });
});
