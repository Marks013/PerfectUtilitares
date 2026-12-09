import { readSheet } from "read-excel-file/node";
import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace-model";
import { pdfJsServerDocumentOptions } from "@/lib/pdf/pdfjs-server";
import { exportedDurationMinutes } from "./export-test-utils";
import { renderPeriodSchedule, selectPeriodReportSources } from "./period-report";
import type { EscalaEmployee, EscalaWorkspace } from "./types";

function month(month: string, status: EscalaWorkspace["status"], revision: number): EscalaWorkspace {
  const input = newInput("07", "Filial sintética", month, 44);
  input.policy.calendarMode = "MANUAL";
  input.policy.holidayDates = [];
  input.policy.closedDates = [];
  input.employees = [];
  input.assignments = [];
  return { id: month, revision, status, input, canEdit: false, canPublish: false, updatedAt: month + "-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null } };
}

function employee(workspace: EscalaWorkspace, registration: string, name: string, sector: string, scheduleMode: EscalaEmployee["scheduleMode"]) {
  const { input } = workspace;
  const shiftId = input.shifts[0].id;
  const person: EscalaEmployee = {
    ...newEmployee(44, shiftId), id: workspace.id + registration, registration, name, sector, role: "Operador",
    activeFrom: "2026-01-01", scheduleMode, shiftIds: scheduleMode === "TIMED" ? [shiftId] : [],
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
    input.assignments.push({ date, employeeId: zel.id, kind: "WORK", shiftId: input.shifts[0].id },
      { date, employeeId: alvaro.id, kind: workspace === november ? "OFF" : "ABSENCE" },
      { date, employeeId: change.id, kind: workspace === november ? "DUTY" : "WORK", ...(workspace === december ? { shiftId: input.shifts[0].id } : {}) });
  }
  return { november, december };
}

describe("relatório de 21 a 20", () => {
  it.each([
    ["2026-12", "2027-01", 31, "2026-12-31"],
    ["2028-02", "2028-03", 29, "2028-02-29"],
  ] as const)("recorta %s a %s, mesmo quando as fontes chegam invertidas", (first, second, count, boundary) => {
    const selection = selectPeriodReportSources(month(second, "DRAFT", 1), month(first, "PUBLISHED", 2));
    expect(selection.dates).toHaveLength(count);
    expect(new Set(selection.dates).size).toBe(count);
    expect(selection.dates[0]).toBe(first + "-21");
    expect(selection.dates.at(-1)).toBe(second + "-20");
    expect(selection.dates).toContain(boundary);
    expect(selection.dates).not.toContain(first + "-20");
    expect(selection.dates).not.toContain(second + "-21");
  });

  it("gera XLSX com matrícula textual, datas de ambas as fontes, estados e nomes em ordem alfabética", async () => {
    const { november, december } = fixture();
    const snapshot = structuredClone([november, december]);
    const selection = selectPeriodReportSources(november, december);
    const bytes = Buffer.from(await renderPeriodSchedule(selection, { format: "xlsx", mode: "both", sectors: [], encOnly: false }));
    const [escala, horas] = await Promise.all([readSheet(bytes, "Escala"), readSheet(bytes, "Horarios")]);
    expect(escala[1][0]).toMatch(/21\/11\/2026 a 20\/12\/2026.*Publicado.*9.*Rascunho.*4/);
    expect(escala[3][5]).toMatch(/^21\/11/);
    expect(escala[3].at(-1)).toMatch(/^20\/12/);
    const rows = escala.slice(4);
    expect(rows.map(row => row[2])).toEqual([
      "Álvaro Teste", "Caio Incompleto", "Nara Transfere", "Zélia Teste", "Bela Mudança", "Nara Transfere",
    ]);
    expect(rows[0][1]).toBe("0002");
    expect(rows[0][5]).toBe("F");
    expect(rows[0].at(-1)).toBe("AF");
    expect(rows[2][5]).toBe("—");
    expect(rows[5].at(-1)).toBe("—");
    expect(horas.slice(4).filter(row => row[1] === "0001").every(row => (exportedDurationMinutes(row[7]) ?? 0) > 0)).toBe(true);
    expect([november, december]).toEqual(snapshot);
  });

  it("emite Somente ENC em um PDF paginado por setor, incluindo o legado reconhecido", async () => {
    const { november, december } = fixture();
    for (let i = 45; i >= 1; i--) employee(december, "P" + String(i).padStart(2, "0"),
      `Pessoa Padaria ${String(i).padStart(2, "0")}`, "Padaria", "UNTIMED");
    const legacy = employee(december, "0009", "Eva Legado", "Caixa", "MISSING");
    legacy.sourceSchedule = { report: "FPRE136", code: "0000", description: "Não subordinado a horário",
      weekday: "00:00-00:00 / 00:00-00:00", saturday: "00:00-00:00 / 00:00-00:00" };
    const selection = selectPeriodReportSources(november, december);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const opts = { format: "pdf", mode: "rest", encOnly: true, sectors: [] } as const;
    const task = pdfjs.getDocument(pdfJsServerDocumentOptions(await renderPeriodSchedule(selection, opts)));
    try {
      const doc = await task.promise;
      const pages: string[] = [];
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await (await doc.getPage(n)).getTextContent();
        pages.push(page.items.flatMap(item => "str" in item ? [item.str] : []).join(" "));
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
    } finally { await task.destroy(); }
  }, 20_000);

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
