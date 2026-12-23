import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { EscalaAssignment } from "@/lib/escalas/types";
import { newEmployee, newInput } from "../workspace/workspace-model";
import { PersonCard } from "./person-card";
import { personCardSections } from "./person-card-model";

vi.mock("../shared/lazy-details", () => import("../shared/lazy-details-test-support"));

function fixture() {
  const input = newInput("07", "Loja sintética", "2026-12", 42);
  const shiftId = input.shifts[0].id;
  const person = {
    ...newEmployee(42, shiftId),
    id: "p1",
    registration: "0042",
    name: "Pessoa sintética",
    sector: "Caixa",
    role: "Operador",
    sex: "F" as const,
    activeFrom: "2025-03-01",
    offMode: "MIXED" as const,
    fixedOffDays: [6],
    holidayRestStanding: true,
    allowTwoConsecutiveSundays: true,
    manualShiftOverrides: [
      {
        catalogCode: 1520,
        shiftId: "m",
        markings: ["08:00", "12:00", "13:00", "17:24"] as [string, string, string, string],
        effectiveFrom: "2026-12-14",
        effectiveUntil: "2026-12-20",
      },
    ],
  };
  const absence = (date: string, extra: Partial<EscalaAssignment> = {}): EscalaAssignment => ({
    employeeId: "p1",
    date,
    kind: "ABSENCE",
    absenceReason: "MEDICAL_CERTIFICATE",
    ...extra,
  });
  input.employees = [person];
  input.assignments = [
    absence("2026-12-02"),
    absence("2026-12-03"),
    absence("2026-12-10", { absenceSource: "MANUAL", absenceReason: "VACATION" }),
    { employeeId: "p2", date: "2026-12-04", kind: "ABSENCE" },
  ];
  return { input, person };
}

describe("ficha única da pessoa", () => {
  it("reúne dados, horários, folgas, autorizações e afastamentos em uma só lista", () => {
    const { input, person } = fixture();
    const sections = personCardSections(input, person);
    expect(sections.map(section => section.title)).toEqual(["Dados", "Horários", "Folgas", "Autorizações do administrador", "Afastamentos"]);
    const text = sections.map(section => section.lines.join("\n")).join("\n");
    expect(text).toContain("Matrícula 0042 · Caixa · Operador");
    // Só o horário atual, com o dia em que passou a valer.
    expect(text).toContain("08:00 / 12:00 / 13:00 / 17:24 · última alteração dia 14/12");
    expect(text).not.toContain("Horário manual");
    expect(text).toContain("Uma folga fixa: Dom");
    expect(text).toContain("Folga permanente em feriado fechado: liberada");
    expect(text).toContain("Dois domingos seguidos: liberado (o terceiro continua bloqueado)");
    expect(sections[4].lines).toEqual(["02/12/2026 a 03/12/2026: Atestado", "10/12/2026: Férias (lançado à mão)"]);
  });

  it("mostra a ausência de autorizações e afastamentos sem inventar dados", () => {
    const { input, person } = fixture();
    const plain = { ...person, holidayRestStanding: undefined, allowTwoConsecutiveSundays: undefined, manualShiftOverrides: undefined, sex: undefined };
    const sections = personCardSections({ ...input, assignments: [] }, plain);
    expect(sections[3].lines).toEqual(["Folga permanente em feriado fechado: não liberada", "Dois domingos seguidos: não liberado"]);
    expect(sections[4].lines).toEqual(["Nenhum afastamento no planejamento"]);
    expect(sections[0].lines[1]).toContain("Sexo cadastral: não informado");
  });

  it("aparece como seção recolhida na lista da equipe", () => {
    const { input, person } = fixture();
    const html = renderToStaticMarkup(<PersonCard input={input} person={person} />);
    expect(html).toContain("Ficha da pessoa");
    expect(html).toContain("Autorizações do administrador");
  });
});
