import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { dateRange } from "../dates";
import { materializeManualShiftOverrides } from "../shift-catalog/manual-override";
import { assertTrainingDraftUnchanged } from "./training-draft-guard";
import { buildTrainingDraftPlan, type TrainingDraft } from "./training-draft-plan";
import { trainingWeeklyIssues } from "./training-weekly-continuity";
import { trainingJourneyIssues } from "./training-journey-guard";

const command = { branchCode: "06", destinationBranchCode: "11", registration: "0007", startDate: "2026-12-31", endDate: "2027-01-02" };
function boundaryFixture(oneRest = false) {
  const off = new Set(oneRest ? ["2027-01-01"] : ["2026-12-29", "2027-01-02"]);
  return ["2026-12", "2027-01"].flatMap(month =>
    ["06", "11"].map(branchCode => {
      const input = newInput(branchCode, branchCode === "06" ? "Origem" : "Destino", month, 42);
      input.policy.calendarMode = "MANUAL";
      if (branchCode === "06") {
        const shiftId = input.shifts[0].id;
        input.employees = [
          {
            ...newEmployee(42, shiftId),
            id: `e-${month}`,
            activeFrom: "2026-12-27",
            activeUntil: "2027-01-02",
            registration: command.registration,
            name: "Pessoa em treinamento",
            role: "Atendente",
            sector: "Loja",
          },
        ];
        input.assignments = dateRange("2026-12-27", "2027-01-02")
          .filter(day => day.startsWith(month))
          .map(date => {
            const employeeId = input.employees[0].id;
            return off.has(date) ? { employeeId, date, kind: "OFF", locked: false } : { employeeId, date, kind: "WORK", locked: false, shiftId };
          });
      }
      return { id: `${branchCode}-${month}`, revision: 2, approvedPolicyVersionId: null, input, status: "DRAFT" } satisfies TrainingDraft;
    }),
  );
}

describe("planejamento de realocação e virada do mês", () => {
  it("prepara as quatro revisões, com relógios e folgas originais e destino apenas de consulta", () => {
    const drafts = boundaryFixture(),
      before = structuredClone(drafts);
    const plan = buildTrainingDraftPlan("training-1", command, drafts);
    expect(plan).toHaveLength(4);
    expect(drafts).toEqual(before);
    const outbound = plan.filter(row => row.input.branchCode === "06").flatMap(row => row.input.trainingTransfers ?? []);
    const inbound = plan.filter(row => row.input.branchCode === "11");
    expect(outbound.flatMap(row => row.days.map(day => [day.date, day.kind, day.paidMinutes]))).toEqual([
      ["2026-12-31", "WORK", 504],
      ["2027-01-01", "WORK", 504],
      ["2027-01-02", "OFF", undefined],
    ]);
    expect(inbound.every(row => !row.input.employees.length && !row.input.assignments.length && row.input.trainingTransfers?.[0].direction === "INBOUND")).toBe(
      true,
    );
    expect(plan.find(row => row.id === "06-2026-12")?.input.assignments.find(day => day.date === "2026-12-31")).toMatchObject({ locked: true });
  });

  it("aceita a volta à origem quando o feriado fechado do rascunho vizinho ainda está com a célula vazia", () => {
    const closeNewYear = (drafts: TrainingDraft[], closed: boolean) => {
      const january = drafts.find(row => row.id === "06-2027-01");
      if (!january) throw new Error("Rascunho sintético de janeiro ausente");
      january.input.assignments = january.input.assignments.filter(day => day.date !== "2027-01-01");
      if (closed) Object.assign(january.input.policy, { holidayDates: ["2027-01-01"], closedDates: ["2027-01-01"], paidHolidayDates: ["2027-01-01"] });
      return drafts;
    };
    const decemberOnly = { ...command, startDate: "2026-12-28", endDate: "2026-12-31" };
    const drafts = closeNewYear(boundaryFixture(), true),
      before = structuredClone(drafts);
    const plan = buildTrainingDraftPlan("training-1", decemberOnly, drafts);
    expect(drafts).toEqual(before);
    expect(plan.map(row => row.id)).toEqual(["06-2026-12", "11-2026-12"]);
    expect(plan[0].input.assignments.filter(day => day.kind === "HOLIDAY")).toEqual([]);
    expect(plan[0].input.trainingTransfers?.[0]).toMatchObject({ startDate: "2026-12-28", endDate: "2026-12-31" });
    // An ordinary working day left empty is still a real gap.
    expect(() => buildTrainingDraftPlan("training-1", decemberOnly, closeNewYear(boundaryFixture(), false))).toThrow(/Complete a semana na virada/);
  });

  it("recusa seis dias de 8h24 distribuídos entre competências e não inventa descanso", () => {
    expect(() => buildTrainingDraftPlan("training-1", { ...command, startDate: "2026-12-30" }, boundaryFixture(true))).toThrow(
      /limite da semana|dias de trabalho|A semana soma/,
    );
  });

  it("não admite que um turno atravesse a fronteira entre rascunhos", () => {
    const drafts = boundaryFixture(),
      origin = drafts[0].input;
    origin.shifts.push({ id: "virada", name: "Virada", segments: [{ start: 1320, end: 1560, kind: "WORK" }] });
    const day = origin.assignments.find(day => day.date === "2026-12-31");
    if (day) day.shiftId = "virada";
    expect(() => buildTrainingDraftPlan("training-1", command, drafts)).toThrow(/fronteira entre rascunhos/);
  });

  it("recusa edição ordinária de treinamento, geometria ou trabalho paralelo no destino", () => {
    const plan = buildTrainingDraftPlan("training-1", command, boundaryFixture());
    const origin = plan[0].input,
      destination = plan[1].input;
    const changed = structuredClone(origin);
    changed.shifts[0].segments[0].start++;
    expect(() => assertTrainingDraftUnchanged(origin, changed)).toThrow(/realocação/);
    expect(() => assertTrainingDraftUnchanged(origin, { ...origin, trainingTransfers: undefined })).toThrow(/realocação/);
    const employee = { ...origin.employees[0], shiftIds: [destination.shifts[0].id] };
    expect(() =>
      assertTrainingDraftUnchanged(destination, {
        ...destination,
        employees: [employee],
        assignments: [{ employeeId: employee.id, date: "2026-12-31", kind: "WORK", shiftId: destination.shifts[0].id }],
      }),
    ).toThrow(/realocação/);
  });

  it("protege a seleção e as batidas manuais nos dias de treinamento, sem bloquear ajustes fora deles", () => {
    const drafts = boundaryFixture();
    const december = drafts[0].input;
    december.employees[0].scheduleMode = "TIMED";
    december.employees[0].manualShiftOverrides = [
      {
        shiftId: "manual-dez",
        catalogCode: 1500,
        markings: ["09:00", "13:00", "15:00", "19:24"],
        effectiveFrom: "2026-12-30",
        effectiveUntil: "2026-12-31",
      },
    ];
    drafts[0].input = materializeManualShiftOverrides(december);
    for (const day of drafts[0].input.assignments) {
      if (day.kind === "WORK" && day.date >= "2026-12-30") day.shiftId = "manual-dez";
    }
    const { input } = buildTrainingDraftPlan("training-1", command, drafts)[0];
    expect(input.trainingTransfers?.[0].days[0]).toMatchObject({ paidMinutes: 504, clockLabel: "09:00–13:00 / 15:00–19:24" });
    const removed = structuredClone(input);
    delete removed.employees[0].manualShiftOverrides;
    delete removed.employees[0].manualShiftByDate;
    expect(() => assertTrainingDraftUnchanged(input, removed)).toThrow(/realocação/);
    const recoded = structuredClone(input);
    const recodedSelection = recoded.employees[0].manualShiftOverrides?.[0];
    if (!recodedSelection) throw new Error("Seleção manual de teste ausente");
    recodedSelection.catalogCode = 1501;
    expect(() => assertTrainingDraftUnchanged(input, recoded)).toThrow(/realocação/);
    const mismatched = structuredClone(input);
    const map = mismatched.employees[0].manualShiftByDate;
    if (!map) throw new Error("Projeção manual de teste ausente");
    map["2026-12-31"] = "turno-inicial";
    expect(() => assertTrainingDraftUnchanged(input, mismatched)).toThrow(/realocação/);
    const unrelated = structuredClone(input);
    const selection = unrelated.employees[0].manualShiftOverrides?.[0];
    if (!selection) throw new Error("Seleção manual de teste ausente");
    selection.effectiveFrom = "2026-12-31";
    delete unrelated.employees[0].manualShiftByDate?.["2026-12-30"];
    expect(() => assertTrainingDraftUnchanged(input, unrelated)).not.toThrow();
  });

  it("recusa madrugada de uma marcação histórica que entra no primeiro dia de treinamento", () => {
    const drafts = boundaryFixture();
    const source = drafts[2].input;
    source.storeClosingMinutes = drafts[3].input.storeClosingMinutes = 1320;
    source.shifts.push(
      { id: "anterior", name: "Noturno histórico", segments: [{ start: 1320, end: 1445, kind: "WORK" }] },
      {
        id: "posterior",
        name: "Treinamento",
        segments: [
          { start: 690, end: 930, kind: "WORK" },
          { start: 930, end: 990, kind: "BREAK" },
          { start: 990, end: 1254, kind: "WORK" },
        ],
      },
    );
    source.employees[0].history = [{ employeeId: source.employees[0].id, date: "2026-12-31", kind: "WORK", shiftId: "anterior" }];
    source.employees[0].shiftIds.push("posterior");
    for (const day of source.assignments) if (day.date === "2027-01-01") day.shiftId = "posterior";
    drafts[0].input.assignments = drafts[0].input.assignments.filter(day => day.date !== "2026-12-31");
    expect(() => buildTrainingDraftPlan("training-1", { ...command, startDate: "2027-01-01" }, drafts)).toThrow(/troca de filial do treinamento/);
  });

  it("revê a semana inteira depois de editar um dia que não é de treinamento", () => {
    const plan = buildTrainingDraftPlan("training-1", { ...command, endDate: "2027-01-01" }, boundaryFixture());
    const draft = plan.find(row => row.id === "06-2027-01");
    if (!draft) throw new Error("Rascunho sintético de janeiro ausente");
    const december = plan[0].input,
      january = structuredClone(draft.input);
    const saturday = january.assignments.find(day => day.date === "2027-01-02");
    if (saturday) {
      saturday.kind = "WORK";
      saturday.shiftId = january.shifts[0].id;
    }
    expect(trainingWeeklyIssues(january, [december])).toContainEqual(
      expect.objectContaining({
        code: "TRAINING_WEEKLY_CONTINUITY",
        actualMinutes: 3024,
        referenceMinutes: 2520,
      }),
    );
  });

  it("protege a véspera quando a troca de filial está na próxima competência", () => {
    const drafts = boundaryFixture();
    const plan = buildTrainingDraftPlan("training-1", { ...command, startDate: "2027-01-01" }, drafts);
    const draft = plan.find(row => row.id === "06-2027-01");
    if (!draft) throw new Error("Rascunho sintético de janeiro ausente");
    const december = structuredClone(drafts[0].input),
      january = draft.input;
    december.shifts.push({ id: "virada", name: "Virada", segments: [{ start: 1320, end: 1560, kind: "WORK" }] });
    const last = december.assignments.find(day => day.date === "2026-12-31");
    if (last) last.shiftId = "virada";
    expect(trainingJourneyIssues(december, [january])).toContainEqual(expect.objectContaining({ code: "TRAINING_BRANCH_OVERNIGHT", date: "2027-01-01" }));
  });
});
