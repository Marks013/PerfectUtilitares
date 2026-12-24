import { readSheet } from "read-excel-file/node";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { pdfJsServerDocumentOptions } from "@/lib/pdf/pdfjs-server";
import { exportedDurationMinutes } from "../export/export-test-utils";
import { renderPeriodSchedule, selectPeriodReportSources } from "./period-report";
import { escalaInputSchema } from "../schema";
import type { EscalaEmployee, EscalaWorkspace } from "../types";

function month(month: string, status: EscalaWorkspace["status"], revision: number): EscalaWorkspace {
  const input = newInput("07", "Filial sintética", month, 44);
  input.policy.calendarMode = "MANUAL";
  input.policy.holidayDates = [];
  input.policy.closedDates = [];
  input.employees = [];
  input.assignments = [];
  return {
    id: month,
    revision,
    status,
    input,
    canEdit: false,
    canPublish: false,
    updatedAt: `${month}-01`,
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
}

function employee(workspace: EscalaWorkspace, registration: string, name: string, sector: string, scheduleMode: EscalaEmployee["scheduleMode"]) {
  const { input } = workspace;
  const shiftId = input.shifts[0].id;
  const person: EscalaEmployee = {
    ...newEmployee(44, shiftId),
    id: workspace.id + registration,
    registration,
    name,
    sector,
    role: "Operador",
    activeFrom: "2026-01-01",
    scheduleMode,
    shiftIds: scheduleMode === "TIMED" ? [shiftId] : [],
  };
  input.employees.push(person);
  return person;
}

function fixture() {
  const november = month("2026-11", "PUBLISHED", 9);
  const december = month("2026-12", "DRAFT", 4);
  for (const workspace of [november, december]) {
    const { input } = workspace;
    const zel = employee(workspace, "0001", "Zélia Teste", "Açougue", "TIMED");
    const alvaro = employee(workspace, "0002", "Álvaro Teste", "Açougue", "UNTIMED");
    employee(workspace, "0003", "Caio Incompleto", "Açougue", "MISSING");
    employee(workspace, "0004", "Nara Transfere", workspace === november ? "Caixa" : "Açougue", "UNTIMED");
    const change = employee(workspace, "0005", "Bela Mudança", "Caixa", workspace === november ? "UNTIMED" : "TIMED");
    const date = workspace === november ? "2026-11-21" : "2026-12-20";
    input.assignments.push(
      { date, employeeId: zel.id, kind: "WORK", shiftId: input.shifts[0].id },
      { date, employeeId: alvaro.id, kind: workspace === november ? "OFF" : "ABSENCE" },
      { date, employeeId: change.id, kind: workspace === november ? "DUTY" : "WORK", ...(workspace === december ? { shiftId: input.shifts[0].id } : {}) },
    );
  }
  return { november, december };
}

function sequentialBindings() {
  const december = month("2026-12", "PUBLISHED", 5);
  const january = month("2027-01", "DRAFT", 8);
  const firstShift = december.input.shifts[0];
  const laterShift = {
    ...firstShift,
    id: "later-shift",
    segments: firstShift.segments.map(segment => ({
      ...segment,
      start: segment.start + 30,
      end: segment.end + 30,
    })),
  };
  december.input.shifts.push(laterShift);
  const first = employee(december, "0077", "Pessoa de Teste", "Caixa", "TIMED");
  first.activeFrom = "2026-12-21";
  first.activeUntil = "2026-12-24";
  const later = employee(december, "0077", "Pessoa de Teste", "Caixa", "TIMED");
  later.id = "later-binding";
  later.activeFrom = "2026-12-25";
  later.activeUntil = "2026-12-31";
  later.shiftIds = [laterShift.id];
  const other = employee(january, "0078", "Outra Pessoa", "Caixa", "TIMED");
  december.input.assignments.push(
    { date: "2026-12-21", employeeId: first.id, kind: "WORK", shiftId: firstShift.id },
    { date: "2026-12-24", employeeId: first.id, kind: "OFF" },
    { date: "2026-12-25", employeeId: later.id, kind: "ABSENCE" },
    { date: "2026-12-28", employeeId: later.id, kind: "WORK", shiftId: laterShift.id },
  );
  january.input.assignments.push({ date: "2027-01-01", employeeId: other.id, kind: "OFF" });
  return { december, january, later };
}

// Heavy real PDF/XLSX/solver work: the 5 s default fails on a loaded release server.
describe("relatório de 21 a 20", { timeout: 30_000 }, () => {
  it.each([
    ["2026-12", "2027-01", 31, "2026-12-31"],
    ["2028-02", "2028-03", 29, "2028-02-29"],
  ] as const)("recorta %s a %s, mesmo quando as fontes chegam invertidas", (first, second, count, boundary) => {
    const selection = selectPeriodReportSources(month(second, "DRAFT", 1), month(first, "PUBLISHED", 2));
    expect(selection.dates).toHaveLength(count);
    expect(new Set(selection.dates).size).toBe(count);
    expect(selection.dates[0]).toBe(`${first}-21`);
    expect(selection.dates.at(-1)).toBe(`${second}-20`);
    expect(selection.dates).toContain(boundary);
    expect(selection.dates).not.toContain(`${first}-20`);
    expect(selection.dates).not.toContain(`${second}-21`);
  });

  it("gera XLSX com matrícula textual, datas de ambas as fontes, estados e nomes em ordem alfabética", async () => {
    const { november, december } = fixture();
    const snapshot = structuredClone([november, december]);
    const selection = selectPeriodReportSources(november, december);
    const bytes = Buffer.from(await renderPeriodSchedule(selection, { format: "xlsx", mode: "both", sectors: [], encOnly: false }));
    const gridXml = strFromU8(unzipSync(bytes)["xl/worksheets/sheet1.xml"]);
    const dayColumns = [...gridXml.matchAll(/<col min="(\d+)" max="\1" width="([^"]+)" customWidth="1"\/>/g)].slice(5);
    expect(dayColumns.map(([, , width]) => Number(width))).toEqual(Array(selection.dates.length).fill(7.7109375));
    const [escala, horas] = await Promise.all([readSheet(bytes, "Escala"), readSheet(bytes, "Horarios")]);
    expect(escala[1][0]).toMatch(/21\/11\/2026 a 20\/12\/2026.*Publicado.*9.*Rascunho.*4/);
    expect(escala[3][5]).toMatch(/^21\/11/);
    expect(escala[3].at(-1)).toMatch(/^20\/12/);
    const rows = escala.slice(4);
    expect(rows.map(row => row[2])).toEqual(["Álvaro Teste", "Caio Incompleto", "Nara Transfere", "Zélia Teste", "Bela Mudança", "Nara Transfere"]);
    expect(rows[0][1]).toBe("0002");
    expect(rows[0][5]).toBe("F");
    expect(rows[0].at(-1)).toBe("AF");
    expect(rows[2][5]).toBe("—");
    expect(rows[5].at(-1)).toBe("—");
    expect(
      horas
        .slice(4)
        .filter(row => row[1] === "0001")
        .every(row => (exportedDurationMinutes(row[7]) ?? 0) > 0),
    ).toBe(true);
    expect([november, december]).toEqual(snapshot);
  });

  it("aproveita os dias e horários de dois vínculos sequenciais da mesma matrícula sem duplicar a linha", async () => {
    const { december, january } = sequentialBindings();
    const parsed = escalaInputSchema.safeParse(december.input);
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
    const snapshot = structuredClone([december, january]);
    const selection = selectPeriodReportSources(december, january);
    const options = { format: "xlsx", mode: "both", sectors: ["Caixa"], encOnly: false } as const;
    const bytes = Buffer.from(await renderPeriodSchedule(selection, options));
    const [grid, hours] = await Promise.all([readSheet(bytes, "Escala"), readSheet(bytes, "Horarios")]);
    const rows = grid.slice(4).filter(row => row[1] === "0077");
    expect(rows).toHaveLength(1);
    const [row] = rows;
    for (const [date, label] of [
      ["2026-12-21", "T"],
      ["2026-12-24", "F"],
      ["2026-12-25", "AF"],
      ["2026-12-28", "T"],
      ["2027-01-01", "—"],
    ]) {
      expect(row[5 + selection.dates.indexOf(date)]).toBe(label);
    }
    const clocks = hours.slice(4).filter(row => row[1] === "0077");
    expect(clocks.map(clock => clock[8])).toEqual(["21/12", "28/12"]);
    expect(clocks[0][5]).not.toBe(clocks[1][5]);
    const minutes = december.input.shifts[0].segments.reduce((total, segment) => (segment.kind === "BREAK" ? total : total + segment.end - segment.start), 0);
    expect(minutes).toBeGreaterThan(0);
    expect(clocks.map(clock => exportedDurationMinutes(clock[7]))).toEqual([minutes, minutes]);
    const pdf = Buffer.from(await renderPeriodSchedule(selection, { ...options, format: "pdf" }));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect([december, january]).toEqual(snapshot);
  });

  it("continua a recusar vínculos da mesma matrícula e setor que se sobrepõem na data-limite", async () => {
    const { december, january, later } = sequentialBindings();
    later.activeFrom = "2026-12-24";
    const selection = selectPeriodReportSources(december, january);
    await expect(renderPeriodSchedule(selection, { format: "xlsx", mode: "both", sectors: [], encOnly: false })).rejects.toMatchObject({
      status: 409,
      code: "ESCALA_PERIOD_DUPLICATE_REGISTRATION",
    });
  });

  it("mantém o cadastro da competência mais nova quando ela corrige a admissão retroativamente", async () => {
    const { november, december } = fixture();
    november.input.employees[0].activeFrom = "2026-07-01";
    december.input.employees[0].name = "Zélia Atualizada";
    const selection = selectPeriodReportSources(november, december);
    const grid = await readSheet(
      Buffer.from(
        await renderPeriodSchedule(selection, {
          format: "xlsx",
          mode: "rest",
          sectors: [],
          encOnly: false,
        }),
      ),
      "Escala",
    );
    const rows = grid.slice(4).filter(row => row[1] === "0001");
    expect(rows).toHaveLength(1);
    expect(rows[0][2]).toBe("Zélia Atualizada");
    expect(rows[0][5]).toBe("T");
    expect(rows[0].at(-1)).toBe("T");
  });

  it("não lista aplicação de horário anterior ao ciclo como trabalho realizado no período", async () => {
    const { december, january } = sequentialBindings();
    const historical = employee(december, "0079", "Pessoa Histórica", "Caixa", "TIMED");
    const onlyOutside = employee(december, "0080", "Pessoa sem Trabalho no Recorte", "Caixa", "TIMED");
    const current = employee(january, "0079", "Pessoa Histórica", "Caixa", "TIMED");
    const currentShift = {
      ...january.input.shifts[0],
      id: "current-shift",
      segments: january.input.shifts[0].segments.map(segment => ({
        ...segment,
        start: segment.start + 17,
        end: segment.end + 17,
      })),
    };
    january.input.shifts.push(currentShift);
    current.shiftIds = [currentShift.id];
    december.input.assignments.push(
      { date: "2026-12-20", employeeId: historical.id, kind: "WORK", shiftId: historical.shiftIds[0] },
      { date: "2026-12-21", employeeId: historical.id, kind: "OFF" },
      { date: "2026-12-20", employeeId: onlyOutside.id, kind: "WORK", shiftId: onlyOutside.shiftIds[0] },
      { date: "2026-12-21", employeeId: onlyOutside.id, kind: "OFF" },
    );
    january.input.assignments.push({ date: "2027-01-01", employeeId: current.id, kind: "WORK", shiftId: currentShift.id });
    const selection = selectPeriodReportSources(december, january);
    const bytes = Buffer.from(await renderPeriodSchedule(selection, { format: "xlsx", mode: "both", sectors: [], encOnly: false }));
    const [grid, hours] = await Promise.all([readSheet(bytes, "Escala"), readSheet(bytes, "Horarios")]);
    const row = grid.slice(4).find(row => row[1] === "0079");
    const clocks = hours.slice(4).filter(row => row[1] === "0079");
    expect(clocks.map(clock => clock[8])).toEqual(["01/01"]);
    expect(row?.[4]).toBe(clocks[0][5]);
    expect(row?.[5]).toBe("F");
    expect(row?.[5 + selection.dates.indexOf("2027-01-01")]).toBe("T");
    expect(
      grid
        .slice(4)
        .find(row => row[1] === "0080")
        ?.slice(4, 6),
    ).toEqual(["Sem trabalho com horário neste período", "F"]);
    expect(hours.slice(4).some(row => row[1] === "0080")).toBe(false);
  });

  it("preserva horários de referência sem tratá-los como trabalho na grade do período", async () => {
    const december = month("2026-12", "PUBLISHED", 2);
    const january = month("2027-01", "DRAFT", 3);
    for (const source of [december, january]) {
      source.input.generationMode = "HOURS_ONLY";
      employee(source, "0079", "Pessoa com Referência", "Caixa", "TIMED");
    }
    const selection = selectPeriodReportSources(december, january);
    const workbook = Buffer.from(await renderPeriodSchedule(selection, { format: "xlsx", mode: "hours", sectors: [], encOnly: false }));
    const hours = await readSheet(workbook, "Horarios");
    const rows = hours.slice(4).filter(row => row[1] === "0079");
    expect(rows.map(row => row[8])).toEqual(["Referência 21/12–31/12", "Referência 01/01–20/01"]);
    const minutes = [december, january].map(source =>
      source.input.shifts[0].segments.reduce((total, segment) => (segment.kind === "BREAK" ? total : total + segment.end - segment.start), 0),
    );
    expect(rows.map(row => exportedDurationMinutes(row[7]))).toEqual(minutes);
  });

  it("emite Somente ENC em um PDF paginado por setor, incluindo o legado reconhecido", async () => {
    const { november, december } = fixture();
    for (let i = 45; i >= 1; i--) employee(december, `P${String(i).padStart(2, "0")}`, `Pessoa Padaria ${String(i).padStart(2, "0")}`, "Padaria", "UNTIMED");
    const legacy = employee(december, "0009", "Eva Legado", "Caixa", "MISSING");
    legacy.sourceSchedule = {
      report: "FPRE136",
      code: "0000",
      description: "Não subordinado a horário",
      weekday: "00:00-00:00 / 00:00-00:00",
      saturday: "00:00-00:00 / 00:00-00:00",
    };
    const selection = selectPeriodReportSources(november, december);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const opts = { format: "pdf", mode: "rest", encOnly: true, sectors: [] } as const;
    const task = pdfjs.getDocument(pdfJsServerDocumentOptions(await renderPeriodSchedule(selection, opts)));
    try {
      const doc = await task.promise;
      const pages: string[] = [];
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await (await doc.getPage(n)).getTextContent();
        pages.push(page.items.flatMap(item => ("str" in item ? [item.str] : [])).join(" "));
      }
      const sectors = pages.map(page => page.match(/Setor:\s*(Açougue|Caixa|Padaria)/)?.[1]);
      expect(sectors.slice(0, 2)).toEqual(["Açougue", "Caixa"]);
      expect(sectors.slice(2).length).toBeGreaterThan(1);
      expect(sectors.slice(2).every(sector => sector === "Padaria")).toBe(true);
      expect(pages.every(page => page.includes("Somente ENC") && page.includes("revisão 9") && page.includes("revisão 4"))).toBe(true);
      const text = pages.join(" ");
      expect(text).toContain("Eva Legado");
      expect(text).not.toMatch(/Zélia Teste|Caio Incompleto/);
      expect(text.indexOf("Pessoa Padaria 01")).toBeLessThan(text.indexOf("Pessoa Padaria 45"));
    } finally {
      await task.destroy();
    }
  });

  it("recusa dias faltantes no recorte importado e uma seleção sem ENC", async () => {
    const { november, december } = fixture();
    const options = { format: "pdf", mode: "rest", sectors: [], encOnly: true } as const;
    december.input.scheduleWorkbookDates = ["2026-12-01", "2026-12-02"];
    const selection = selectPeriodReportSources(november, december);
    await expect(renderPeriodSchedule(selection, options)).rejects.toMatchObject({ code: "ESCALA_PERIOD_MISSING_DATES" });
    delete december.input.scheduleWorkbookDates;
    for (const source of [november, december]) for (const person of source.input.employees) person.scheduleMode = "MISSING";
    await expect(renderPeriodSchedule(selection, options)).rejects.toMatchObject({ code: "ESCALA_PERIOD_EMPTY" });
  });
});
