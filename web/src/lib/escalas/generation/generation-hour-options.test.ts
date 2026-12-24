import { describe, expect, it, beforeEach, vi } from "vitest";
import { newEmployee, newInput } from "../../../components/escalas/workspace/workspace-model";
import { dateRange } from "../dates";
import { matchesRestOnlyReferences, prepareGeneration } from "./generation";
import { paidMinutes } from "./generation-references";
import { prepareRoster } from "./preparation";
import { escalaInputSchema } from "../schema";
import { branchWorkforceClockId } from "../workforce/global-workforce-shift-rules";
import { adaptCompatibleSchedules } from "../roster/schedule-adaptation";
import { manualCatalogShift, withManualShiftOverride } from "../shift-catalog/manual-override";
import type { EscalaInput } from "../types";

const standardSegments: EscalaInput["shifts"][number]["segments"] = [
  { start: 456, end: 690, kind: "WORK" },
  { start: 690, end: 810, kind: "BREAK" },
  { start: 810, end: 1080, kind: "WORK" },
];

function fixture(): EscalaInput {
  const input = newInput("02", "Teste", "2026-11", 42);
  input.shifts = [
    {
      id: "source",
      name: "Importado",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 780, kind: "BREAK" },
        { start: 780, end: 1020, kind: "WORK" },
      ],
    },
  ];
  input.employees = [
    {
      ...newEmployee(42, "source"),
      id: "person",
      name: "Pessoa",
      registration: "1",
      sector: "Loja",
      role: "Operador",
      weeklyHoursMode: "BRANCH",
      scheduleMode: "TIMED",
      sourceSchedule: {
        report: "FPRE136",
        code: "1",
        description: "Referência",
        weekday: "08:00-12:00 / 13:00-17:00",
        saturday: "08:00-12:00 / 00:00-00:00",
      },
    },
  ];
  return input;
}

describe("stable endpoint selection in clock generation", () => {
  it.each(["REST_ONLY", "DAYS_AND_HOURS", "HOURS_ONLY"] as const)(
    "keeps a documented 40h weekday roster and its dated manual 8h clock in %s",
    generationMode => {
      const input = fixture();
      input.branchCode = "01";
      input.branchName = "MATRIZ";
      input.generationMode = generationMode;
      input.shifts.push({ id: "integral", name: "42h da filial", segments: standardSegments });
      const dated = {
        shiftId: "manual",
        catalogCode: 1500,
        markings: ["09:00", "13:00", "14:00", "18:00"] as [string, string, string, string],
        effectiveFrom: "2026-11-10",
        effectiveUntil: "2026-11-10",
      };
      input.shifts.push(manualCatalogShift(dated));
      const person = input.employees[0];
      person.shiftIds.push("integral");
      if (!person.sourceSchedule) throw new Error("Expected a FPRE136 source");
      person.sourceSchedule.saturday = "00:00-00:00 / 00:00-00:00";
      input.employees = [withManualShiftOverride(person, dated)];
      input.assignments = [
        { employeeId: person.id, date: "2026-11-09", kind: "WORK", shiftId: "source", locked: false },
        { employeeId: person.id, date: "2026-11-10", kind: "WORK", shiftId: "manual", locked: false },
        { employeeId: person.id, date: "2026-11-14", kind: "OFF", locked: false },
      ];
      const prepared = prepareGeneration(escalaInputSchema.parse(input)).input;
      expect(prepared.employees[0]).toMatchObject({
        weeklyHours: 40,
        weeklyHoursMode: "BRANCH",
        fixedImportedShiftId: "source",
        shiftIds: ["source"],
        manualShiftOverrides: [dated],
        manualShiftByDate: { [dated.effectiveFrom]: "manual" },
      });
      expect(prepared.assignments).toEqual(input.assignments);
      expect(matchesRestOnlyReferences(prepared, prepared.assignments)).toBe(true);
      expect(
        matchesRestOnlyReferences(
          prepared,
          prepared.assignments.map(day => (day.date === dated.effectiveFrom ? { ...day, shiftId: "source" } : day)),
        ),
      ).toBe(false);
      expect(adaptCompatibleSchedules(input, "BOTH").input.employees[0]).toEqual(input.employees[0]);
      expect(prepareRoster(input, 42).assignments).toEqual(input.assignments);
    },
  );
  it.each([
    ["01", "Matriz"],
    ["10", "Atacado"],
  ])("pede o 8h24 a quem ainda tem 8h na %s %s, sem trocar o horário sozinho", (code, name) => {
    const input = fixture();
    Object.assign(input, { branchCode: code, branchName: name, generationMode: "REST_ONLY" });
    const original = structuredClone(input);
    expect(() => prepareGeneration(input)).toThrow(
      expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED", context: expect.objectContaining({ employeeId: "person", requiredMinutes: [504] }) }),
    );
    expect(input).toEqual(original);
  });

  it.each([
    ["35H", 350],
    ["24H", 240],
  ] as const)("pede o horário da jornada %s escolhida no cadastro", (journey, minutes) => {
    const input = fixture();
    input.generationMode = "REST_ONLY";
    input.employees[0].journey = journey;
    expect(() => prepareGeneration(escalaInputSchema.parse(input))).toThrow(
      expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED", context: expect.objectContaining({ requiredMinutes: [minutes] }) }),
    );
  });

  it("pede o 8h só a partir da semana de 16/12/2027, mantendo o 8h24 nas semanas anteriores", () => {
    const input = newInput("02", "Teste", "2027-12", 42);
    input.generationMode = "REST_ONLY";
    input.shifts = [{ id: "dia", name: "8h24", segments: standardSegments }];
    input.employees = [{ ...fixture().employees[0], sourceSchedule: undefined, shiftIds: ["dia"], fixedImportedShiftId: "dia" }];
    expect(() => prepareGeneration(escalaInputSchema.parse(input))).toThrow(
      expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED", context: expect.objectContaining({ requiredMinutes: [480], from: "2027-12-12" }) }),
    );
  });

  it("sugere os horários de 8h e 8h24 no mês da passagem para 40h", () => {
    const input = fixture();
    const transition = newInput("02", "Teste", "2027-12", 42);
    transition.generationMode = "DAYS_AND_HOURS";
    transition.shifts = input.shifts;
    transition.employees = input.employees;
    const prepared = prepareGeneration(escalaInputSchema.parse(transition)).input;
    const durations = prepared.employees[0].shiftIds.flatMap(id => prepared.shifts.filter(shift => shift.id === id).map(paidMinutes));
    expect(new Set(durations)).toEqual(new Set([480, 504]));
  });

  it.each([
    ["01", "Matriz"],
    ["10", "Atacado"],
  ])("gera folgas na %s %s com o horário de 8h24 escolhido à mão, fora do padrão da filial", (code, name) => {
    const input = fixture();
    Object.assign(input, { branchCode: code, branchName: name, generationMode: "REST_ONLY" });
    // A folha ainda está em 8h; a escolha datada é 09:36-13:30 / 15:30-20:00 e não cobre o mês inteiro.
    const choice = {
      shiftId: "escolhido",
      catalogCode: 1519,
      markings: ["09:36", "13:30", "15:30", "20:00"] as [string, string, string, string],
      effectiveFrom: "2026-11-02",
      effectiveUntil: "2026-11-06",
    };
    input.shifts.push(manualCatalogShift(choice));
    input.employees = [withManualShiftOverride(input.employees[0], choice)];
    const prepared = prepareGeneration(escalaInputSchema.parse(input)).input;
    expect(prepared.employees[0].shiftIds).toEqual(["escolhido"]);
    expect(prepared.employees[0].manualShiftOverrides).toEqual([choice]);
    expect(prepared.shifts.some(shift => shift.segments[0].start === standardSegments[0].start)).toBe(false);
    expect(matchesRestOnlyReferences(prepared, [{ employeeId: "person", date: "2026-11-09", kind: "WORK", shiftId: "escolhido" }])).toBe(true);
  });

  // Mês novo sem aprovação administrativa: a compensação fica sem confirmação, e isso é aviso, não bloqueio.
  it.each([
    ["01", "Matriz"],
    ["10", "Atacado"],
    ["07", "Hiper"],
  ])("gera folgas na %s %s com o 8h24 oficial da Base sem compensação confirmada", (code, name) => {
    const input = newInput(code, name, "2027-01", 42);
    input.generationMode = "REST_ONLY";
    input.employees = [
      {
        ...fixture().employees[0],
        shiftIds: [],
        sourceSchedule: { report: "FPRE136", code: "996", description: "Folga", weekday: "07:36-11:30 / 13:30-18:00", saturday: "00:00-00:00 / 00:00-00:00" },
      },
    ];
    expect(input.policy.compensationAuthorized).toBe(false);

    const prepared = prepareGeneration(input, { officialFpre136EmployeeIds: ["person"] }).input;

    expect(prepared.shifts.find(shift => shift.id === prepared.employees[0].fixedImportedShiftId)?.segments).toEqual(standardSegments);
    expect(prepared.policy.compensationAuthorized).toBe(false);
  });

  it("selects the nearest endpoint geometry without changing imported reference text or meal duration", () => {
    const input = fixture(),
      original = structuredClone(input),
      result = prepareGeneration(input).input;
    const shifts = result.employees[0].shiftIds.map(id => result.shifts.find(shift => shift.id === id));
    expect(shifts).toHaveLength(1);
    expect(shifts[0]?.segments[0].start).toBe(480);
    expect(shifts[0]?.segments.at(-1)?.end).toBe(1044);
    expect(shifts.every(shift => shift?.segments.reduce((sum, segment) => sum + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0) === 504)).toBe(
      true,
    );
    expect(shifts.every(shift => shift?.segments.filter(segment => segment.kind === "BREAK").every(segment => segment.end - segment.start === 60))).toBe(true);
    expect(result.employees[0].sourceSchedule).toEqual(input.employees[0].sourceSchedule);
    expect(input).toEqual(original);
  });
  it("keeps every existing assignment kind in HOURS_ONLY while selecting one compatible adjusted clock", () => {
    const input = fixture();
    input.generationMode = "HOURS_ONLY";
    input.assignments = [
      { employeeId: "person", date: "2026-11-02", kind: "WORK", shiftId: "source" },
      { employeeId: "person", date: "2026-11-03", kind: "OFF" },
      { employeeId: "person", date: "2026-11-04", kind: "ABSENCE", locked: true },
    ];
    const original = structuredClone(input),
      result = prepareGeneration(input).input;
    expect(result.assignments).toEqual(input.assignments);
    expect(result.employees[0].shiftIds).toHaveLength(1);
    expect(result.shifts.find(shift => shift.id === "source")).toEqual(input.shifts[0]);
    expect(input).toEqual(original);
  });
  it("still pins an already compatible imported 42h reference instead of shifting it", () => {
    const input = fixture();
    input.generationMode = "HOURS_ONLY";
    input.shifts[0].segments[2].end = 1044;
    const source = input.employees[0].sourceSchedule;
    if (!source) throw new Error("Missing fixture source");
    source.weekday = "08:00-12:00 / 13:00-17:24";
    const result = prepareGeneration(input).input;
    expect(result.employees[0].fixedImportedShiftId).toBeTruthy();
    expect(result.shifts.find(shift => shift.id === result.employees[0].fixedImportedShiftId)?.segments).toEqual(input.shifts[0].segments);
  });
  it.each([
    ["01", "Matriz", "DAYS_AND_HOURS"],
    ["10", "Atacado", "HOURS_ONLY"],
  ] as const)("usa as quatro batidas de 42h em %s %s no modo %s", (code, name, mode) => {
    const input = fixture();
    input.branchCode = code;
    input.branchName = name;
    input.generationMode = mode;
    input.shifts.push({ id: "padrao-registrado", name: "Horário cadastrado", segments: standardSegments });
    input.employees.push({ ...input.employees[0], id: "sem-controle", registration: "2", scheduleMode: "UNTIMED", shiftIds: [] });
    input.employees.push({ ...input.employees[0], id: "individual", registration: "3", weeklyHoursMode: "INDIVIDUAL", weeklyHours: 40 });
    const snapshot = structuredClone(input);
    const result = prepareGeneration(input).input;
    const shift = result.shifts.find(shift => shift.id === result.employees[0].fixedImportedShiftId);
    expect(shift).toMatchObject({ id: "padrao-registrado", segments: standardSegments });
    expect(result.employees[0].fixedOffDays).toEqual(input.employees[0].fixedOffDays);
    expect(result.employees[0].sourceSchedule).toEqual(input.employees[0].sourceSchedule);
    expect(result.employees[1]).toMatchObject({ scheduleMode: "UNTIMED", shiftIds: [] });
    expect(result.employees[2]).toMatchObject({ weeklyHoursMode: "INDIVIDUAL", weeklyHours: 40, shiftIds: ["source"] });
    expect(input).toEqual(snapshot);
  });
  it("bloqueia sugestão inviável em vez de refazer intervalo e saída no perfil de entrada única", () => {
    const input = fixture();
    input.branchCode = "10";
    input.branchName = "Atacado";
    input.generationMode = "DAYS_AND_HOURS";
    input.storeClosingMinutes = 1079;
    const original = structuredClone(input);
    expect(() => prepareGeneration(input)).toThrow(expect.objectContaining({ code: "ESCALA_FIRST_ENTRY_CONFLICT" }));
    expect(input).toEqual(original);
  });

  it.each(["REST_ONLY", "DAYS_AND_HOURS"] as const)("usa o horário escolhido na Matriz em %s", generationMode => {
    const input = fixture();
    Object.assign(input, { branchCode: "01", branchName: "Matriz", generationMode });
    const marks = ["08:00", "12:00", "13:00", "17:24"] as const;
    const id = branchWorkforceClockId("01", marks);
    const selected = { ...input.shifts[0], id, segments: input.shifts[0].segments.map((segment, i) => (i === 2 ? { ...segment, end: 1044 } : segment)) };
    input.shifts.push(selected);
    Object.assign(input.employees[0], { shiftIds: [id], originalShiftIds: [id], fixedImportedShiftId: id });

    const prepared = prepareGeneration(input).input;

    expect(prepared.employees[0]).toMatchObject({ fixedOffDays: input.employees[0].fixedOffDays, fixedImportedShiftId: id });
    expect(prepared.shifts.find(shift => shift.id === id)?.segments).toEqual(selected.segments);
  });

  it("mantém horário salvo sem apagar a alternativa da transição de 44h para 42h", () => {
    const original = fixture();
    const input = { ...newInput("01", "Matriz", "2026-12", 44), shifts: original.shifts, employees: original.employees };
    input.employees[0].weeklyHours = 44;
    const [source] = input.shifts;
    const saved = { ...source, id: "salvo-42", segments: standardSegments };
    input.shifts.push(saved);
    input.employees[0].shiftIds.push(saved.id);
    input.employees[0].fixedImportedShiftId = saved.id;
    const result = prepareRoster(input, 44);
    const allowed = result.shifts.filter(shift => result.employees[0].shiftIds.includes(shift.id));
    expect(allowed).toContainEqual(saved);
    expect(allowed.map(paidMinutes).sort()).toEqual([504, 528]);
    for (const shift of allowed) expect(shift.segments.slice(1)).toEqual(standardSegments.slice(1));
    expect(allowed.find(shift => paidMinutes(shift) === 528)?.segments[0].start).toBe(432);
  });

  it("mantém o dia de 9h do regime misto mesmo com referência normal de 8h já salva", () => {
    const input = fixture();
    input.branchCode = "10";
    input.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    input.mixed42Sectors = ["Loja"];
    input.policy.mealIntervalAgreement = { maximumMinutes: 180, validFrom: "", validUntil: "", reviewed: false, reviewedBy: "", source: "" };
    const person = input.employees[0];
    if (!person.sourceSchedule) throw new Error("Missing fixture source");
    person.sourceSchedule.weekday = "07:00-11:30 / 14:30-19:00";
    input.shifts[0].segments = [
      { kind: "WORK", start: 480, end: 690 },
      { kind: "BREAK", start: 690, end: 870 },
      { kind: "WORK", start: 870, end: 1140 },
    ];
    person.fixedImportedShiftId = input.shifts[0].id;
    const result = prepareRoster(input, 42);
    const allowed = result.shifts.filter(shift => result.employees[0].shiftIds.includes(shift.id));
    expect(allowed).toContainEqual(input.shifts[0]);
    expect(allowed.map(paidMinutes).sort()).toEqual([480, 540]);
    expect(() => prepareGeneration({ ...input, generationMode: "REST_ONLY" })).toThrow(
      expect.objectContaining({
        code: "ESCALA_REST_ONLY_CLOCK_REQUIRED",
        context: expect.objectContaining({
          requiredMinutes: [480, 540],
          availableMinutes: [480],
        }),
      }),
    );
  });

  it("exclui do domínio automático o horário antigo incompatível, preservando-o na data bloqueada", () => {
    const original = fixture();
    const input = { ...newInput("01", "Matriz", "2026-12", 44), shifts: original.shifts, employees: original.employees };
    const person = input.employees[0];
    person.weeklyHours = 44;
    const other = {
      ...input.shifts[0],
      id: "outra-saida",
      segments: [
        { kind: "WORK" as const, start: 480, end: 720 },
        { kind: "BREAK" as const, start: 720, end: 810 },
        { kind: "WORK" as const, start: 810, end: 1074 },
      ],
    };
    input.shifts.push(other);
    person.shiftIds.push(other.id);
    const locked = { employeeId: person.id, date: "2026-12-17", kind: "WORK" as const, shiftId: other.id, locked: true };
    input.assignments = [locked];
    const result = prepareGeneration(input).input;
    expect(result.employees[0].shiftIds).not.toContain(other.id);
    expect(result.assignments).toContainEqual(locked);
    expect(result.shifts).toContainEqual(other);
    const allowed = result.shifts.filter(shift => result.employees[0].shiftIds.includes(shift.id));
    expect(allowed.map(paidMinutes).sort()).toEqual([504, 528]);
    expect(allowed.map(shift => shift.segments.slice(1))).toEqual([standardSegments.slice(1), standardSegments.slice(1)]);
  });

  it("só permite gerar folgas mantendo o padrão da filial já cadastrado", () => {
    const input = fixture();
    input.branchCode = "10";
    input.branchName = "Atacado";
    input.generationMode = "REST_ONLY";
    input.shifts[0].segments[2].end = 1044; // 08:24 de trabalho, mas saída e refeição não são as da filial.
    expect(() => prepareGeneration(input)).toThrow(expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED" }));
    input.shifts.push({ id: "padrao", name: "Padrão", segments: standardSegments });
    input.employees[0].shiftIds.push("padrao");
    const result = prepareGeneration(input).input;
    expect(result.employees[0]).toMatchObject({ shiftIds: ["padrao"], fixedImportedShiftId: "padrao" });
    expect(result.shifts.find(shift => shift.id === "padrao")?.segments).toEqual(standardSegments);
  });

  it("preserva o turno histórico de dezembro sem exigir sua jornada no recorte só de folgas", () => {
    const input = newInput("01", "Matriz", "2026-12", 44);
    input.generationMode = "REST_ONLY";
    input.scheduleWorkbookDates = dateRange("2026-12-13", "2026-12-31");
    input.scheduleWorkbookLegacyPrefixOmitted = true;
    const standard = { id: "padrao", name: "Padrão cadastrado", segments: standardSegments };
    const historical = {
      id: "historico",
      name: "Horário histórico",
      segments: standardSegments.map((segment, index) => (index === 0 ? { ...segment, start: 432 } : segment)),
    };
    input.shifts = [standard, historical];
    input.employees = [
      {
        ...newEmployee(44, standard.id),
        id: "pessoa",
        name: "Pessoa",
        registration: "1",
        sector: "Loja",
        activeFrom: input.startDate,
        weeklyHoursMode: "BRANCH",
        scheduleMode: "TIMED",
      },
    ];
    const recorded = { employeeId: "pessoa", date: "2026-12-10", kind: "WORK", shiftId: historical.id, locked: false } as const;
    input.assignments = [recorded];

    const prepared = prepareGeneration(escalaInputSchema.parse(input)).input;
    expect(prepared.assignments).toEqual([recorded]);
    expect(prepared.shifts).toEqual([standard, historical]);
    expect(prepared.employees[0]).toMatchObject({ shiftIds: [standard.id], fixedImportedShiftId: standard.id });
    const current = { ...recorded, date: "2026-12-14", shiftId: standard.id };
    expect(matchesRestOnlyReferences(prepared, [recorded, current])).toBe(true);
    expect(matchesRestOnlyReferences(prepared, [recorded, { ...current, shiftId: historical.id }])).toBe(false);

    const short = { ...standard, segments: standardSegments.map((segment, index) => (index === 0 ? { ...segment, start: 480 } : segment)) };
    expect(() => prepareGeneration(escalaInputSchema.parse({ ...input, shifts: [short, historical] }))).toThrow(
      expect.objectContaining({
        code: "ESCALA_REST_ONLY_CLOCK_REQUIRED",
        context: {
          employeeId: "pessoa",
          registration: "1",
          name: "Pessoa",
          requiredMinutes: [504],
          availableMinutes: [480],
          fixedWeekend: true,
        },
      }),
    );
  });

  it("aceita só folgas quando a escolha manual datada já tem a duração exigida, mesmo com fins de semana e feriado sem escolha", () => {
    const source = fixture();
    const input = { ...newInput("02", "Teste", "2027-01", 42), shifts: source.shifts, employees: source.employees };
    input.generationMode = "REST_ONLY";
    const weekdays = dateRange(input.startDate, input.endDate).filter(
      date => ![0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay()) && date !== "2027-01-01",
    );
    const choice = {
      shiftId: "manual-504",
      catalogCode: 1500,
      markings: ["07:36", "12:00", "13:00", "17:00"] as [string, string, string, string],
      effectiveFrom: weekdays[0],
      effectiveUntil: weekdays.at(-1) as string,
    };
    // Without the dated choice the base 08:00 clock really is short of the 42h daily duration.
    expect(() => prepareGeneration(escalaInputSchema.parse(input))).toThrow(expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED" }));
    input.shifts.push(manualCatalogShift(choice));
    input.employees = [withManualShiftOverride(input.employees[0], choice)];
    const prepared = prepareGeneration(escalaInputSchema.parse(input)).input;
    expect(prepared.employees[0].shiftIds).toContain("manual-504");
    expect(prepared.employees[0].manualShiftOverrides).toEqual([choice]);
  });

  it("informa de uma vez todas as pessoas sem horário compatível, não só a primeira", () => {
    const input = fixture();
    const first = input.employees[0];
    input.employees = ["a", "b", "c"].map((id, index) => ({ ...structuredClone(first), id: `pessoa-${id}`, registration: `${3000 + index}` }));
    input.generationMode = "REST_ONLY";
    let error: unknown;
    try {
      prepareGeneration(input);
    } catch (cause) {
      error = cause;
    }
    const context = (error as { code?: string; context?: { registration: string; others?: { registration: string }[] } }).context;
    expect((error as { code?: string }).code).toBe("ESCALA_REST_ONLY_CLOCK_REQUIRED");
    expect(context?.registration).toBe("3000");
    expect(context?.others?.map(item => item.registration)).toEqual(["3001", "3002"]);
  });

  it.each(["turno manual", "afastamento"] as const)("dispensa horário base quando %s cobre o recorte de dezembro", coverage => {
    const source = fixture();
    const input = { ...newInput("01", "Matriz", "2026-12", 42), employees: source.employees, shifts: source.shifts };
    input.generationMode = "REST_ONLY";
    input.scheduleWorkbookDates = dateRange("2026-12-13", "2026-12-31");
    input.scheduleWorkbookLegacyPrefixOmitted = true;
    const [person] = input.employees;
    if (!person.sourceSchedule) throw new Error("Fixture sem horário de origem");
    person.activeFrom = "2026-11-01";
    person.sourceSchedule.saturday = "00:00-00:00 / 00:00-00:00";
    input.shifts[0].segments = standardSegments;
    const historical = { employeeId: person.id, date: "2026-12-10", kind: "WORK", shiftId: input.shifts[0].id, locked: true } as const;
    input.assignments = [historical];
    const manual = {
      shiftId: "turno-manual",
      catalogCode: 1500,
      markings: ["08:00", "12:00", "13:00", "17:00"],
      effectiveFrom: "2026-12-13",
      effectiveUntil: "2026-12-31",
    } as const;
    if (coverage === "turno manual") input.employees = [withManualShiftOverride(person, manual)];
    else
      input.assignments.push(
        ...input.scheduleWorkbookDates.map(date => ({ employeeId: person.id, date, kind: "ABSENCE", absenceSource: "MANUAL", locked: true }) as const),
      );

    const prepared = prepareGeneration(escalaInputSchema.parse(input)).input;
    expect(prepared.assignments).toEqual(input.assignments);
    expect(prepared.shifts).toContainEqual(input.shifts[0]);
    if (coverage === "turno manual") {
      expect(prepared.employees[0].manualShiftByDate).toEqual(Object.fromEntries(input.scheduleWorkbookDates.map(date => [date, manual.shiftId])));
      expect(matchesRestOnlyReferences(prepared, [historical, { ...historical, date: "2026-12-14", shiftId: manual.shiftId, locked: false }])).toBe(true);
      input.employees = [withManualShiftOverride(person, { ...manual, effectiveFrom: "2026-12-15" })];
    } else {
      input.assignments = input.assignments.filter(day => day.date !== "2026-12-14");
    }
    expect(() => prepareGeneration(escalaInputSchema.parse(input))).toThrow(expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED" }));
  });

  it("mantém a seleção manual fora do domínio do padrão e só na data autorizada", () => {
    const input = fixture(),
      [person] = input.employees;
    input.branchCode = "01";
    input.branchName = "Matriz";
    input.generationMode = "HOURS_ONLY";
    const day = "2026-11-03";
    const selection = {
      shiftId: "escolha-datada",
      catalogCode: 1500,
      effectiveFrom: day,
      effectiveUntil: day,
      markings: ["08:00", "12:00", "13:00", "17:24"] as const,
    };
    person.manualShiftOverrides = [selection];
    person.manualShiftBaseIds = ["source"];
    input.assignments = [{ employeeId: person.id, date: day, kind: "WORK", shiftId: selection.shiftId, locked: false }];
    const result = prepareGeneration(input).input;
    const [prepared] = result.employees;
    expect(prepared.manualShiftOverrides).toEqual([selection]);
    expect(prepared.manualShiftByDate).toEqual({ [day]: selection.shiftId });
    expect(prepared.shiftIds).not.toContain(selection.shiftId);
    expect(result.assignments).toEqual(input.assignments);
    expect(result.shifts.find(shift => shift.id === prepared.fixedImportedShiftId)?.segments).toEqual(standardSegments);
  });
});

// These cases exercise the clock-suggestion engine at 42h, which production keeps off by default.
beforeEach(() => {
  vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1");
});
