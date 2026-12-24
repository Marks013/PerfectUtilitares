import { describe, expect, it } from "vitest";
import { fixedRestChanges, summarizeFixedRest } from "./fixed-rest-summary";
import type { EscalaInput } from "../types";

const person = (id: string, role: string, sector: string, extra: Record<string, unknown> = {}) => ({
  id,
  registration: id.toUpperCase(),
  name: `Pessoa ${id}`,
  role,
  sector,
  offMode: "VARIABLE",
  fixedOffDays: [],
  ...extra,
});
const input = (employees: unknown[], assignments: unknown[] = []) => ({ employees, assignments }) as unknown as EscalaInput;

describe("resumo informativo de folgas fixas", () => {
  it("lista quem tem folga fixa ou folga em feriado, por cargo e setor", () => {
    const summary = summarizeFixedRest(
      input(
        [
          person("a", "Caixa", "Frente", { offMode: "FIXED", fixedOffDays: [6, 0] }),
          person("b", "Caixa", "Frente", { holidayRestStanding: true }),
          person("c", "Repositor", "Estoque"),
        ],
        [{ employeeId: "c", date: "2026-12-25", kind: "OFF", holidayRestApproved: true }],
      ),
    );
    expect(summary).toEqual({
      people: 3,
      holidayPeople: 2,
      byRole: [
        { name: "Caixa", people: 2, holiday: 1 },
        { name: "Repositor", people: 1, holiday: 1 },
      ],
      bySector: [
        { name: "Frente", people: 2, holiday: 1 },
        { name: "Estoque", people: 1, holiday: 1 },
      ],
    });
  });

  it("mostra só o que mudou entre duas versões, com folga em feriado destacada", () => {
    const before = input([person("a", "Caixa", "Frente", { offMode: "FIXED", fixedOffDays: [6] }), person("b", "Caixa", "Frente")]);
    const after = input([
      person("a", "Caixa", "Frente", { offMode: "FIXED", fixedOffDays: [5, 6] }),
      person("b", "Caixa", "Frente", { holidayRestStanding: true }),
      person("c", "Padeiro", "Padaria"),
    ]);
    const result = fixedRestChanges(before, after);
    expect(result).toMatchObject({
      people: 2,
      holidayPeople: 1,
      changes: [
        { registration: "A", previousDays: ["domingo"], days: ["sábado", "domingo"] },
        { registration: "B", previousHolidayStanding: false, holidayStanding: true },
      ],
    });
    expect(fixedRestChanges(after, after).people).toBe(0);
  });
});
