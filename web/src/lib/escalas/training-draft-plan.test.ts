import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace-model";
import { dateRange } from "./dates";
import { assertTrainingDraftUnchanged } from "./training-draft-guard";
import { buildTrainingDraftPlan, type TrainingDraft } from "./training-draft-plan";
import { trainingWeeklyIssues } from "./training-weekly-continuity";
import { trainingJourneyIssues } from "./training-journey-guard";

const command = { branchCode: "06", destinationBranchCode: "11", registration: "0007", startDate: "2026-12-31", endDate: "2027-01-02" };
function boundaryFixture(oneRest = false) {
  const off = new Set(oneRest ? ["2027-01-01"] : ["2026-12-29", "2027-01-02"]);
  return ["2026-12", "2027-01"].flatMap(month => ["06", "11"].map(branchCode => {
    const input = newInput(branchCode, branchCode === "06" ? "Origem" : "Destino", month, 42);
    input.policy.calendarMode = "MANUAL";
    if (branchCode === "06") {
      const shiftId = input.shifts[0].id;
      input.employees = [{ ...newEmployee(42, shiftId), id: `e-${month}`, activeFrom: "2026-12-27", activeUntil: "2027-01-02",
        registration: command.registration, name: "Pessoa em treinamento", role: "Atendente", sector: "Loja" }];
      input.assignments = dateRange("2026-12-27", "2027-01-02").filter(day => day.startsWith(month)).map(date => {
        const employeeId = input.employees[0].id;
        return off.has(date) ? { employeeId, date, kind: "OFF", locked: false }
          : { employeeId, date, kind: "WORK", locked: false, shiftId };
      });
    }
    return { id: `${branchCode}-${month}`, revision: 2, approvedPolicyVersionId: null, input, status: "DRAFT" } satisfies TrainingDraft;
  }));
}

describe("planejamento de realocação e virada do mês", () => {
  it("prepara as quatro revisões, com relógios e folgas originais e destino apenas de consulta", () => {
    const drafts = boundaryFixture(), before = structuredClone(drafts);
    const plan = buildTrainingDraftPlan("training-1", command, drafts);
    expect(plan).toHaveLength(4);
    expect(drafts).toEqual(before);
    const outbound = plan.filter(row => row.input.branchCode === "06").flatMap(row => row.input.trainingTransfers ?? []);
    const inbound = plan.filter(row => row.input.branchCode === "11");
    expect(outbound.flatMap(row => row.days.map(day => [day.date, day.kind, day.paidMinutes]))).toEqual([
      ["2026-12-31", "WORK", 504], ["2027-01-01", "WORK", 504], ["2027-01-02", "OFF", undefined],
    ]);
    expect(inbound.every(row => !row.input.employees.length && !row.input.assignments.length
      && row.input.trainingTransfers?.[0].direction === "INBOUND")).toBe(true);
    expect(plan.find(row => row.id === "06-2026-12")?.input.assignments.find(day => day.date === "2026-12-31")).toMatchObject({ locked: true });
  });

  it("recusa seis dias de 8h24 distribuídos entre competências e não inventa descanso", () => {
    expect(() => buildTrainingDraftPlan("training-1", { ...command, startDate: "2026-12-30" }, boundaryFixture(true)))
      .toThrow(/limite da semana|dias de trabalho|A semana soma/);
  });

  it("não admite que um turno atravesse a fronteira entre rascunhos", () => {
    const drafts = boundaryFixture(), origin = drafts[0].input;
    origin.shifts.push({ id: "virada", name: "Virada", segments: [{ start: 1320, end: 1560, kind: "WORK" }] });
    const day = origin.assignments.find(day => day.date === "2026-12-31");
    if (day) day.shiftId = "virada";
    expect(() => buildTrainingDraftPlan("training-1", command, drafts)).toThrow(/fronteira entre rascunhos/);
  });

  it("recusa edição ordinária de treinamento, geometria ou trabalho paralelo no destino", () => {
    const plan = buildTrainingDraftPlan("training-1", command, boundaryFixture());
    const origin = plan[0].input, destination = plan[1].input;
    const changed = structuredClone(origin);
    changed.shifts[0].segments[0].start++;
    expect(() => assertTrainingDraftUnchanged(origin, changed)).toThrow(/realocação/);
    expect(() => assertTrainingDraftUnchanged(origin, { ...origin, trainingTransfers: undefined })).toThrow(/realocação/);
    const employee = { ...origin.employees[0], shiftIds: [destination.shifts[0].id] };
    expect(() => assertTrainingDraftUnchanged(destination, { ...destination, employees: [employee],
      assignments: [{ employeeId: employee.id, date: "2026-12-31", kind: "WORK", shiftId: destination.shifts[0].id }] })).toThrow(/realocação/);
  });

  it("revê a semana inteira depois de editar um dia que não é de treinamento", () => {
    const plan = buildTrainingDraftPlan("training-1", { ...command, endDate: "2027-01-01" }, boundaryFixture());
    const draft = plan.find(row => row.id === "06-2027-01");
    if (!draft) throw new Error("Rascunho sintético de janeiro ausente");
    const december = plan[0].input, january = structuredClone(draft.input);
    const saturday = january.assignments.find(day => day.date === "2027-01-02");
    if (saturday) { saturday.kind = "WORK"; saturday.shiftId = january.shifts[0].id; }
    expect(trainingWeeklyIssues(january, [december])).toContainEqual(expect.objectContaining({
      code: "TRAINING_WEEKLY_CONTINUITY", actualMinutes: 3024, referenceMinutes: 2520,
    }));
  });

  it("protege a véspera quando a troca de filial está na próxima competência", () => {
    const drafts = boundaryFixture();
    const plan = buildTrainingDraftPlan("training-1", { ...command, startDate: "2027-01-01" }, drafts);
    const draft = plan.find(row => row.id === "06-2027-01");
    if (!draft) throw new Error("Rascunho sintético de janeiro ausente");
    const december = structuredClone(drafts[0].input), january = draft.input;
    december.shifts.push({ id: "virada", name: "Virada", segments: [{ start: 1320, end: 1560, kind: "WORK" }] });
    const last = december.assignments.find(day => day.date === "2026-12-31");
    if (last) last.shiftId = "virada";
    expect(trainingJourneyIssues(december, [january])).toContainEqual(expect.objectContaining({ code: "TRAINING_BRANCH_OVERNIGHT", date: "2027-01-01" }));
  });
});
