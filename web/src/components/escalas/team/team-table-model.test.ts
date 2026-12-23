import { describe, expect, it } from "vitest";
import { baseRows, matchesTeamFilter, teamRows } from "./team-table-model";
import { newEmployee, newInput } from "../workspace/workspace-model";

function team() {
  const input = newInput("07", "Filial 07", "2026-12", 42);
  input.shifts = [
    {
      id: "day",
      name: "Diurno",
      segments: [
        { kind: "WORK", start: 420, end: 660 },
        { kind: "BREAK", start: 660, end: 780 },
        { kind: "WORK", start: 780, end: 1044 },
      ],
    },
  ];
  const person = (registration: string, name: string, extra: object = {}) => ({
    ...newEmployee(42, "day"),
    id: registration,
    registration,
    name,
    sector: "Caixa",
    role: "Operador",
    ...extra,
  });
  input.employees = [
    person("1", "Ana"),
    person("2", "Bia"),
    person("3", "Caio", { planningEnabled: false, planningExclusionReason: "Sem jornada definida." }),
    person("4", "Davi"),
  ];
  input.assignments = [
    { employeeId: "2", date: "2026-12-03", kind: "ABSENCE", absenceReason: "VACATION" },
    { employeeId: "2", date: "2026-12-04", kind: "ABSENCE", absenceReason: "VACATION" },
  ];
  return input;
}
const row = (rows: ReturnType<typeof teamRows>, registration: string) => rows.find(item => item.registration === registration);

describe("team list rows", () => {
  it("shows work hours, the period absence and why someone is left out, using the draft alone", () => {
    const rows = teamRows(team());
    expect(row(rows, "1")).toMatchObject({ clocks: ["07:00–11:00", "13:00–17:24"], status: { label: "Ativo" }, away: false });
    expect(row(rows, "2")).toMatchObject({ status: { label: "Férias", detail: "03/12 a 04/12" }, away: true });
    expect(row(rows, "3")).toMatchObject({ status: { label: "Fora desta escala", detail: "Sem jornada definida." }, out: true });
    expect(rows.filter(item => matchesTeamFilter(item, "all"))).toHaveLength(4);
    expect(rows.filter(item => matchesTeamFilter(item, "dismissed"))).toHaveLength(0);
  });

  it("takes absences and dismissals from the Base Global and keeps dismissed people out of the everyday list", () => {
    const person = (registration: string, name: string, dismissedFrom: string | null) => ({
      employee: { registration, name, sector: "Padaria", role: "Atendente" },
      dismissedFrom,
    });
    const rows = teamRows(team(), {
      people: [person("4", "Davi", "2026-12-15"), person("9", "Zeca", "2026-09-01"), person("1", "Ana", null)],
      absences: [
        { registration: "1", startDate: "2026-12-10", endDate: null, source: "MANUAL" },
        { registration: "2", startDate: "2026-10-01", endDate: "2026-10-05", source: "MANUAL" },
      ],
    });
    expect(row(rows, "1")?.status).toEqual({ label: "Afastado", tone: "warn", detail: "desde 10/12, sem retorno" });
    expect(row(rows, "2")?.status.label).toBe("Ativo");
    expect(row(rows, "4")).toMatchObject({ dismissed: true, status: { label: "Demitido", detail: "sem vínculo desde 15/12" } });
    expect(row(rows, "9")?.employee).toBeUndefined();
    expect(rows.filter(item => matchesTeamFilter(item, "all"))).toHaveLength(4);
    expect(rows.filter(item => matchesTeamFilter(item, "dismissed")).map(item => item.registration)).toEqual(["4", "9"]);
  });

  it("shows who is only in the Base Global, without counting dismissed people as current", () => {
    const rows = teamRows(team(), {
      absences: [],
      people: [
        { employee: { registration: "8", name: "Eva", sector: "Loja", role: "Apoio" }, listed: true },
        { employee: { registration: "7", name: "Gil", sector: "Loja", role: "Apoio" }, listed: false },
      ],
    });
    expect(row(rows, "8")?.status.label).toBe("Não está nesta escala");
    expect(row(rows, "8")?.employee).toBeUndefined();
    expect(row(rows, "7")?.status.detail).toBe("fora da lista atual da empresa");
    expect(rows.filter(item => matchesTeamFilter(item, "all"))).toHaveLength(6);
  });

  it("builds the list of a branch without any draft, with today's absence and default clock", () => {
    const employee = (registration: string, name: string, extra: object = {}) => ({ registration, name, sector: "Caixa", role: "Operador", ...extra });
    const rows = baseRows(
      {
        people: [
          { employee: employee("1", "Ana", { shiftIds: ["day"] }) },
          { employee: employee("2", "Bia", { scheduleMode: "UNTIMED" }) },
          { employee: employee("3", "Caio") },
          { employee: employee("4", "Davi"), dismissedFrom: "2026-11-01" },
          { employee: employee("5", "Edu"), listed: false },
        ],
        absences: [
          { registration: "2", startDate: "2026-12-01", endDate: "2026-12-30", source: "MANUAL", reason: "VACATION" },
          { registration: "3", startDate: "2026-12-20", endDate: null, source: "MANUAL" },
          { registration: "1", startDate: "2027-01-05", endDate: "2027-01-06", source: "MANUAL" },
        ],
      },
      team().shifts,
      "2026-12-22",
    );
    expect(row(rows, "1")).toMatchObject({ clocks: ["07:00–11:00", "13:00–17:24"], status: { label: "Ativo" } });
    expect(row(rows, "2")).toMatchObject({ clocks: ["Sem horário fixo"], status: { label: "Férias", detail: "até 30/12" }, away: true });
    expect(row(rows, "3")).toMatchObject({ clocks: ["Sem horário definido"], status: { detail: "desde 20/12, sem retorno" } });
    expect(row(rows, "4")).toMatchObject({ clocks: [], dismissed: true });
    expect(row(rows, "5")?.status.label).toBe("Fora da lista atual");
    expect(rows.filter(item => matchesTeamFilter(item, "all")).map(item => item.name)).toEqual(["Ana", "Bia", "Caio", "Edu"]);
  });
});
