import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import type { EscalaWorkforceSnapshot } from "../workforce/global-workforce-domain";
import { escalaEmployeeSchema } from "../schema";
import { parseTrainingPreviewCommand, reviewTrainingPlacement } from "./training-preview";

const command = { branchCode: "06", destinationBranchCode: "11", registration: "0009", startDate: "2027-01-06", endDate: "2027-01-08" };
function fixture() {
  const source = newInput("06", "Origem", "2027-01", 42);
  const destination = newInput("11", "Destino", "2027-01", 42);
  const shift = source.shifts[0];
  const person = {
    ...newEmployee(42, shift.id),
    id: "p",
    activeFrom: "2020-01-01",
    sector: "Atendimento",
    registration: command.registration,
    name: "Pessoa sintética",
  };
  source.employees = [person];
  source.assignments = [
    { employeeId: person.id, date: command.startDate, kind: "WORK", shiftId: shift.id, locked: false },
    { employeeId: person.id, date: "2027-01-07", kind: "OFF", locked: false },
  ];
  const snapshot: EscalaWorkforceSnapshot = {
    version: 1,
    people: [{ branchCode: "06", employee: escalaEmployeeSchema.parse(person), dismissedFrom: null }],
    catalogs: [source, destination].map(input => ({ branchCode: input.branchCode, shifts: input.shifts })),
    absences: [],
  };
  return { source, destination, snapshot, person };
}

describe("prévia de treinamento entre filiais", () => {
  it("conta só a vigência solicitada, inclui o retorno e preserva a pessoa e as duas grades", () => {
    const { source, destination, snapshot } = fixture();
    const workspaces = [
      { input: source, status: "DRAFT" },
      { input: destination, status: "DRAFT" },
    ] as const;
    const before = structuredClone({ workspaces, snapshot });
    expect(reviewTrainingPlacement(command, snapshot, workspaces)).toEqual({
      branchCode: "06",
      destinationBranchCode: "11",
      startDate: command.startDate,
      endDate: command.endDate,
      returnDate: "2027-01-09",
      sourceDrafts: 1,
      destinationDrafts: 1,
      editableAssignments: 2,
      conflicts: [],
    });
    expect({ workspaces, snapshot }).toEqual(before);
  });

  it("sinaliza perda de cobertura confirmada e não transforma referência estimada em mínimo", () => {
    const { source, destination, snapshot, person } = fixture();
    const [band] = source.shifts[0].segments;
    source.demands = [{ id: "m1", date: command.startDate, sector: person.sector, start: band.start, end: band.end, minimum: 1 }];
    const workspaces = [
      { input: source, status: "DRAFT" },
      { input: destination, status: "DRAFT" },
    ] as const;
    expect(reviewTrainingPlacement(command, snapshot, workspaces).conflicts).toContainEqual(expect.objectContaining({ code: "TRAINING_COVERAGE" }));
    source.demands[0].estimated = true;
    expect(reviewTrainingPlacement(command, snapshot, workspaces).conflicts).toEqual([]);
  });

  it("distingue trabalho publicado, dia protegido, ausência e dupla marcação", () => {
    const { source, destination, snapshot, person } = fixture();
    snapshot.absences = [{ registration: person.registration, startDate: "2027-01-07", endDate: null, source: "FPHI105" }];
    source.assignments[0].locked = true;
    destination.employees = [person];
    destination.assignments = [{ ...source.assignments[0] }];
    const published = structuredClone(source);
    const result = reviewTrainingPlacement(command, snapshot, [
      { input: source, status: "DRAFT" },
      { input: destination, status: "DRAFT" },
      { input: published, status: "PUBLISHED" },
    ]);
    expect(result.editableAssignments).toBe(1);
    expect(result.conflicts.map(issue => issue.code)).toEqual(
      expect.arrayContaining(["TRAINING_ABSENCE", "TRAINING_PROTECTED_DAY", "TRAINING_PUBLISHED_WORK", "TRAINING_DUPLICATE_WORK"]),
    );
  });

  it("trata turno noturno da véspera, rascunhos sobrepostos e a falta de grade no destino", () => {
    const { source, snapshot, person } = fixture();
    source.shifts = [{ id: "night", name: "Noturno", segments: [{ start: 1320, end: 1560, kind: "WORK" }] }];
    source.assignments = [{ employeeId: person.id, date: "2027-01-05", kind: "WORK", shiftId: "night", locked: false }];
    const result = reviewTrainingPlacement(command, snapshot, [
      { input: source, status: "DRAFT" },
      { input: source, status: "DRAFT" },
    ]);
    expect(result.editableAssignments).toBe(0);
    expect(result.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "TRAINING_PROTECTED_DAY", date: "2027-01-06" }),
        expect.objectContaining({ code: "TRAINING_OVERLAPPING_SOURCE_DRAFTS", date: "2027-01-06" }),
        expect.objectContaining({ code: "TRAINING_MISSING_DESTINATION_DRAFT" }),
      ]),
    );
  });

  it("não aceita destino igual, matrícula aproximada ou intervalo invertido", () => {
    const { snapshot } = fixture();
    expect(() => parseTrainingPreviewCommand({ ...command, destinationBranchCode: "006" })).toThrow(/diferente/);
    expect(() => parseTrainingPreviewCommand({ ...command, endDate: "2027-01-05" })).toThrow(/último dia/);
    expect(() => reviewTrainingPlacement({ ...command, registration: "9" }, snapshot, [])).toThrow(/matrícula/);
  });
});
