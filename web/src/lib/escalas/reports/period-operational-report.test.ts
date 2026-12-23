import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { exportPeriodOperationalPdf } from "./period-operational-report";
import { selectPeriodReportSources } from "./period-report";
import type { EscalaEmployee, EscalaWorkspace } from "../types";

function person(id: string, name: string, sector: string, scheduleMode: EscalaEmployee["scheduleMode"] = "UNTIMED") {
  return { ...newEmployee(42, "work"), id, name, sector, scheduleMode, registration: `00${id}`, role: "Atendente", activeFrom: "2026-10-01" };
}

function workspace(month: string, status: EscalaWorkspace["status"], employees: EscalaEmployee[]): EscalaWorkspace {
  const input = newInput("06", "Loja sintética", month, 42);
  input.visibleMonth = month;
  input.shifts = [{ id: "work", name: "Manhã", segments: [{ kind: "WORK", start: 480, end: 720 }] }];
  input.employees = employees;
  const date = `${month}-${month.endsWith("11") ? "21" : "01"}`;
  input.assignments = employees.map(employee => ({
    employeeId: employee.id,
    date,
    ...(employee.scheduleMode === "TIMED" ? { kind: "WORK" as const, shiftId: "work" } : { kind: "OFF" as const }),
  }));
  return {
    id: month,
    input,
    status,
    revision: status === "PUBLISHED" ? 4 : 7,
    updatedAt: `${month}-01`,
    canEdit: true,
    canPublish: true,
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
}

async function pdfPageText(bytes: Uint8Array) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loading = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true });
  const document = await loading.promise;
  try {
    return await Promise.all(
      Array.from({ length: document.numPages }, async (_, index) => {
        const page = await document.getPage(index + 1),
          content = await page.getTextContent();
        return content.items
          .flatMap(item => ("str" in item ? [item.str] : []))
          .join(" ")
          .replace(/\s+/g, " ");
      }),
    );
  } finally {
    await loading.destroy();
  }
}

function sequentialWorkspaces() {
  const previous = { ...person("1", "Vínculo anterior", "Caixa", "TIMED"), activeFrom: "2026-11-21", activeUntil: "2026-11-24" };
  const renewed = {
    ...person("2", "Vínculo renovado", "Caixa", "TIMED"),
    registration: previous.registration,
    activeFrom: "2026-11-25",
    activeUntil: "2026-11-30",
  };
  const current = { ...person("3", "Vínculo atual", "Caixa", "TIMED"), registration: previous.registration, activeFrom: "2026-12-01" };
  const first = workspace("2026-11", "DRAFT", [previous, renewed]);
  first.input.assignments = [
    { date: "2026-11-21", employeeId: previous.id, kind: "WORK", shiftId: "work" },
    { date: "2026-11-24", employeeId: previous.id, kind: "ABSENCE" },
    { date: "2026-11-25", employeeId: renewed.id, kind: "OFF" },
    { date: "2026-11-28", employeeId: renewed.id, kind: "WORK", shiftId: "work" },
  ];
  const second = workspace("2026-12", "PUBLISHED", [current]);
  return { first, second };
}

// Heavy real PDF/XLSX/solver work: the 5 s default fails on a loaded release server.
describe("operational PDF for the 21–20 reporting cycle", { timeout: 30_000 }, () => {
  it("uses the binding active on each day instead of overwriting a valid assignment with FV", async () => {
    const { first, second } = sequentialWorkspaces();
    const pages = await pdfPageText(
      await exportPeriodOperationalPdf(selectPeriodReportSources(first, second), {
        sections: ["summary", "calendar"],
        sectors: ["Caixa"],
        encOnly: false,
      }),
    );
    const summary = pages.find(page => page.includes("Resumo do período"));
    expect(summary).toContain("trabalho com horário 3;");
    expect(summary).toContain("folgas 1; afastamentos 1;");
    const calendar = pages.find(page => page.includes("Calendário do período") && page.includes("Vínculo atual")) ?? "";
    const row = calendar.split("Vínculo atual")[1]?.split("Trabalhando, incluindo plantões")[0] ?? "";
    expect(row).toMatch(/T01.*AF.*FM.*T01/);
    expect(row).not.toMatch(/\bFV\b/);
  });

  it("includes only the effective binding in the daily presence PDF", async () => {
    const { first, second } = sequentialWorkspaces();
    const pages = await pdfPageText(
      await exportPeriodOperationalPdf(selectPeriodReportSources(first, second), {
        sections: ["presence"],
        sectors: ["Caixa"],
        encOnly: false,
        date: "2026-11-28",
      }),
    );
    const text = pages.join(" ");
    expect(text).toContain("Vínculo renovado");
    expect(text).toContain("08:00-12:00");
    expect(text).not.toMatch(/Vínculo anterior|Vínculo atual/);
  });

  it("still rejects two overlapping bindings in the same sector and source revision", async () => {
    const { first, second } = sequentialWorkspaces();
    first.input.employees[1].activeFrom = "2026-11-24";
    await expect(
      exportPeriodOperationalPdf(selectPeriodReportSources(first, second), {
        sections: ["calendar"],
        sectors: ["Caixa"],
        encOnly: false,
      }),
    ).rejects.toMatchObject({ status: 409, code: "ESCALA_PERIOD_DUPLICATE_REGISTRATION" });
  });

  it("combines saved dates in one PDF with one alphabetized sector per page and selection by effective ENC", async () => {
    const legacy = {
      ...person("1", "ÁlvaroLegado", "Caixa", "MISSING"),
      sourceSchedule: {
        report: "FPRE136" as const,
        code: "0000",
        description: "Não subordinado a horário",
        weekday: "00:00-00:00 / 00:00-00:00",
        saturday: "00:00-00:00",
      },
    };
    const first = workspace("2026-11", "PUBLISHED", [
      person("3", "ZildaCaixa", "Caixa"),
      legacy,
      person("4", "RuiMercado", "Mercearia"),
      person("5", "AusenteNoFiltro", "Caixa", "TIMED"),
    ]);
    const second = workspace("2026-12", "DRAFT", [
      person("9", "ÁlvaroLegado", "Caixa", "TIMED"),
      person("5", "AusenteNoFiltro", "Caixa", "MISSING"),
      person("4", "RuiMercado", "Mercearia"),
    ]);
    second.input.employees[0].registration = legacy.registration;
    first.input.assignments.push({ date: "2026-11-20", employeeId: "1", kind: "OFF" });
    second.input.assignments.push({ date: "2026-12-21", employeeId: "4", kind: "OFF" });
    const before = structuredClone([first, second]);
    const pages = await pdfPageText(
      await exportPeriodOperationalPdf(selectPeriodReportSources(first, second), {
        sections: ["summary", "calendar", "journeys", "variants"],
        sectors: ["Mercearia", "Caixa"],
        encOnly: true,
      }),
    );
    expect(pages.length).toBeGreaterThan(2);
    expect(pages[0]).toContain("Setor: Caixa");
    expect(pages.at(-1)).toContain("Setor: Mercearia");
    expect(
      pages.every(
        page =>
          page.includes("Somente ENC") &&
          page.includes("21/11/2026 a 20/12/2026") &&
          page.includes("Publicado, revisão 4") &&
          page.includes("Rascunho, revisão 7") &&
          Number(page.includes("Setor: Caixa")) + Number(page.includes("Setor: Mercearia")) === 1,
      ),
    ).toBe(true);
    const caixaCalendar = pages.find(page => page.includes("Calendário do período") && page.includes("Setor: Caixa")) ?? "";
    expect(caixaCalendar).toContain("ÁlvaroLegado");
    expect(caixaCalendar.indexOf("ÁlvaroLegado")).toBeLessThan(caixaCalendar.indexOf("ZildaCaixa"));
    const caixaSummary = pages.find(page => page.includes("Resumo do período") && page.includes("Setor: Caixa"));
    expect(caixaSummary).toContain("folgas 2;");
    expect(pages.join(" ")).toContain("ENC — Sem horário fixo");
    expect(pages.join(" ")).not.toMatch(/AusenteNoFiltro|20\/11\s|21\/12\s/);
    expect([first, second]).toEqual(before);
  });

  it("reads a daily report only from the planning that owns the selected date", async () => {
    const first = workspace("2026-11", "DRAFT", [person("1", "SomenteNovembro", "Caixa", "TIMED")]);
    const second = workspace("2026-12", "PUBLISHED", [person("1", "SomenteDezembro", "Caixa", "TIMED")]);
    const pages = await pdfPageText(
      await exportPeriodOperationalPdf(selectPeriodReportSources(first, second), {
        sections: ["presence"],
        sectors: ["Caixa"],
        encOnly: false,
        date: "2026-12-01",
      }),
    );
    const text = pages.join(" ");
    expect(text).toContain("SomenteDezembro");
    expect(text).toContain("08:00-12:00");
    expect(text).not.toContain("SomenteNovembro");
  });

  it.each(["presence", "coverage-map", "coverage"] as const)("limits the daily %s to an active binding or demand on the selected date", async section => {
    const first = workspace("2026-11", "DRAFT", [person("1", "Pessoal do caixa", "Caixa", "TIMED")]);
    const second = workspace("2026-12", "PUBLISHED", [
      person("2", "Pessoal da mercearia", "Mercearia", "TIMED"),
      { ...person("3", "Pessoal da padaria", "Padaria", "TIMED"), activeFrom: "2026-12-02" },
    ]);
    second.input.demands = [
      { id: "daily-demand", date: "2026-12-01", sector: "Açougue", start: 480, end: 720, minimum: 1, estimated: false },
      { id: "next-day-demand", date: "2026-12-02", sector: "Estoque", start: 480, end: 720, minimum: 1, estimated: false },
    ];
    const selection = selectPeriodReportSources(first, second);
    const options = { sections: [section], sectors: [], encOnly: false, date: "2026-12-01" };
    const pages = (await pdfPageText(await exportPeriodOperationalPdf(selection, options))).join(" ");
    expect(pages).toContain("Setor: Mercearia");
    expect(pages).toContain("Setor: Açougue");
    expect(pages).not.toMatch(/Setor: (Caixa|Padaria|Estoque)/);
    await expect(exportPeriodOperationalPdf(selection, { ...options, sectors: ["Caixa"] })).rejects.toMatchObject({
      status: 400,
      code: "ESCALA_PERIOD_REPORT_SECTOR",
    });
  });

  it("keeps cycle sections for sectors without daily data and emits their daily section only where applicable", async () => {
    const first = workspace("2026-11", "DRAFT", [person("1", "Pessoal do caixa", "Caixa", "TIMED")]);
    const second = workspace("2026-12", "PUBLISHED", [person("2", "Pessoal da mercearia", "Mercearia", "TIMED")]);
    const selection = selectPeriodReportSources(first, second);
    const options = { sections: ["calendar", "presence"], sectors: ["Caixa", "Mercearia"], encOnly: false, date: "2026-12-01" } as const;
    const pages = await pdfPageText(await exportPeriodOperationalPdf(selection, options));
    expect(pages.some(page => page.includes("Calendário do período") && page.includes("Setor: Caixa"))).toBe(true);
    expect(pages.some(page => page.includes("Calendário do período") && page.includes("Setor: Mercearia"))).toBe(true);
    const daily = pages.filter(page => page.includes("Mapa diário por horário")).join(" ");
    expect(daily).toContain("Setor: Mercearia");
    expect(daily).toContain("Pessoal da mercearia");
    expect(daily).not.toContain("Setor: Caixa");
    const onlyCycleSector = (await pdfPageText(await exportPeriodOperationalPdf(selection, { ...options, sectors: ["Caixa"] }))).join(" ");
    expect(onlyCycleSector).toContain("Setor: Caixa");
    expect(onlyCycleSector).toContain("Calendário do período");
    expect(onlyCycleSector).not.toContain("Mapa diário por horário");
  });

  it("attributes equal turn codes to the month whose saved clock and days they describe", async () => {
    const first = workspace("2026-11", "DRAFT", [person("1", "JornadaAnterior", "Caixa", "TIMED")]);
    const second = workspace("2026-12", "DRAFT", [person("2", "JornadaAtual", "Caixa", "TIMED")]);
    second.input.employees[0].registration = first.input.employees[0].registration;
    second.input.shifts[0].segments = [{ kind: "WORK", start: 540, end: 780 }];
    const pages = await pdfPageText(
      await exportPeriodOperationalPdf(selectPeriodReportSources(first, second), {
        sections: ["journeys", "variants"],
        sectors: [],
        encOnly: false,
      }),
    );
    const text = pages.join(" ");
    expect(text).toContain("JornadaAtual");
    expect(text).not.toContain("JornadaAnterior");
    expect(text).toMatch(/T01 \(11\/2026\).*08:00-12:00.*21\/11/);
    expect(text).toMatch(/T01 \(12\/2026\).*09:00-13:00.*01\/12/);
  });

  it("distinguishes clocks applied in the cycle from references and never displays out-of-cycle work dates", async () => {
    const first = workspace("2026-12", "PUBLISHED", [
      person("1", "Pessoa com turno no ciclo", "Caixa", "TIMED"),
      person("2", "Pessoa sem turno no ciclo", "Caixa", "TIMED"),
      person("3", "Pessoa com turno de referência", "Caixa", "TIMED"),
    ]);
    first.input.shifts.push({ id: "reference", name: "Referência", segments: [{ kind: "WORK", start: 600, end: 840 }] });
    first.input.employees[2].shiftIds = ["reference"];
    first.input.assignments = [
      ...first.input.employees.slice(0, 2).map(employee => ({ employeeId: employee.id, date: "2026-12-20", kind: "WORK" as const, shiftId: "work" })),
      ...first.input.employees.map(employee => ({ employeeId: employee.id, date: "2026-12-21", kind: "OFF" as const })),
    ];
    const second = workspace("2027-01", "DRAFT", [person("1", "Pessoa com turno no ciclo", "Caixa", "TIMED")]);
    second.input.shifts[0].segments = [{ kind: "WORK", start: 540, end: 780 }];
    second.input.employees[0].manualShiftOverrides = [
      { catalogCode: null, shiftId: "work", markings: ["09:00", "13:00", "", ""], effectiveFrom: "2027-01-01", effectiveUntil: "2027-01-31" },
    ];
    second.input.assignments.push({ employeeId: second.input.employees[0].id, date: "2027-01-21", kind: "WORK", shiftId: "work" });
    const before = structuredClone([first, second]);
    const pages = await pdfPageText(
      await exportPeriodOperationalPdf(selectPeriodReportSources(first, second), {
        sections: ["calendar", "journeys", "variants"],
        sectors: ["Caixa"],
        encOnly: false,
      }),
    );
    const journeys = pages.find(page => page.includes("Horários previstos para cada colaborador")) ?? "";
    const variants = pages.find(page => page.includes("Cada linha reúne colaboradores do mesmo setor")) ?? "";
    for (const content of [journeys, variants]) {
      expect(content).toMatch(/09:00-13:00.*Aplicado: 01\/01\/2027.*escolha manual/);
      expect(content).toMatch(/08:00-12:00.*Referência base: 21\/12\/2026 a 31\/12\/2026.*Referência sem datas/);
      expect(content).toMatch(/10:00-14:00.*Referência sem datas/);
      expect(content).not.toMatch(/20\/12|21\/01/);
    }
    const calendar = pages.find(page => page.includes("Calendário do período")) ?? "";
    expect(calendar).toContain("Pessoa sem turno no ciclo");
    expect(calendar).toMatch(/Pessoa sem turno no ciclo.*\bFM\b/);
    expect([first, second]).toEqual(before);
  });

  it("rejects empty ENC selections and skips unavailable fields according to source and section", async () => {
    const first = workspace("2026-11", "DRAFT", [person("1", "HorárioNovembro", "Caixa", "TIMED")]);
    const second = workspace("2026-12", "PUBLISHED", [person("1", "HorárioDezembro", "Caixa", "TIMED")]);
    second.input.scheduleWorkbookDates = ["2026-12-01"];
    const selection = selectPeriodReportSources(first, second);
    await expect(exportPeriodOperationalPdf(selection, { sections: ["journeys"], sectors: ["Caixa"], encOnly: true })).rejects.toMatchObject({
      code: "ESCALA_PERIOD_REPORT_EMPTY",
    });
    await expect(exportPeriodOperationalPdf(selection, { sections: ["coverage-map"], sectors: [], encOnly: true, date: "2026-12-01" })).rejects.toMatchObject({
      code: "ESCALA_PERIOD_ENC_SECTION",
    });
    await expect(exportPeriodOperationalPdf(selection, { sections: ["calendar"], sectors: [], encOnly: false })).rejects.toMatchObject({ status: 409 });
    await expect(exportPeriodOperationalPdf(selection, { sections: ["presence"], sectors: [], encOnly: false, date: "2026-12-01" })).resolves.toBeInstanceOf(
      Uint8Array,
    );
  });
});
