import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace-model";
import { exportPeriodOperationalPdf } from "./period-operational-report";
import { selectPeriodReportSources } from "./period-report";
import type { EscalaEmployee, EscalaWorkspace } from "./types";

function person(id: string, name: string, sector: string, scheduleMode: EscalaEmployee["scheduleMode"] = "UNTIMED") {
  return { ...newEmployee(42, "work"), id, name, sector, scheduleMode, registration: `00${id}`, role: "Atendente", activeFrom: "2026-10-01" };
}

function workspace(month: string, status: EscalaWorkspace["status"], employees: EscalaEmployee[]): EscalaWorkspace {
  const input = newInput("06", "Loja sintética", month, 42);
  input.visibleMonth = month;
  input.shifts = [{ id: "work", name: "Manhã", segments: [{ kind: "WORK", start: 480, end: 720 }] }];
  input.employees = employees;
  const date = `${month}-${month.endsWith("11") ? "21" : "01"}`;
  input.assignments = employees.map(employee => ({ employeeId: employee.id, date,
    ...(employee.scheduleMode === "TIMED" ? { kind: "WORK" as const, shiftId: "work" } : { kind: "OFF" as const }) }));
  return { id: month, input, status, revision: status === "PUBLISHED" ? 4 : 7, updatedAt: `${month}-01`, canEdit: true, canPublish: true,
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null } };
}

async function pdfPageText(bytes: Uint8Array) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loading = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true });
  const document = await loading.promise;
  try {
    return await Promise.all(Array.from({ length: document.numPages }, async (_, index) => {
      const page = await document.getPage(index + 1), content = await page.getTextContent();
      return content.items.flatMap(item => "str" in item ? [item.str] : []).join(" ").replace(/\s+/g, " ");
    }));
  } finally { await loading.destroy(); }
}

describe("operational PDF for the 21–20 reporting cycle", () => {
  it("combines saved dates in one PDF with one alphabetized sector per page and selection by effective ENC", async () => {
    const legacy = { ...person("1", "ÁlvaroLegado", "Caixa", "MISSING"), sourceSchedule: {
      report: "FPRE136" as const, code: "0000", description: "Não subordinado a horário", weekday: "00:00-00:00 / 00:00-00:00", saturday: "00:00-00:00",
    } };
    const first = workspace("2026-11", "PUBLISHED", [person("3", "ZildaCaixa", "Caixa"), legacy, person("4", "RuiMercado", "Mercearia"), person("5", "AusenteNoFiltro", "Caixa", "TIMED")]);
    const second = workspace("2026-12", "DRAFT", [person("9", "ÁlvaroLegado", "Caixa", "TIMED"), person("5", "AusenteNoFiltro", "Caixa", "MISSING"), person("4", "RuiMercado", "Mercearia")]);
    second.input.employees[0].registration = legacy.registration;
    first.input.assignments.push({ date: "2026-11-20", employeeId: "1", kind: "OFF" });
    second.input.assignments.push({ date: "2026-12-21", employeeId: "4", kind: "OFF" });
    const before = structuredClone([first, second]);
    const pages = await pdfPageText(await exportPeriodOperationalPdf(selectPeriodReportSources(first, second), {
      sections: ["summary", "calendar", "journeys", "variants"], sectors: ["Mercearia", "Caixa"], encOnly: true,
    }));
    expect(pages.length).toBeGreaterThan(2);
    expect(pages[0]).toContain("Setor: Caixa");
    expect(pages.at(-1)).toContain("Setor: Mercearia");
    expect(pages.every(page => page.includes("Somente ENC") && page.includes("21/11/2026 a 20/12/2026")
      && page.includes("Publicado, revisão 4") && page.includes("Rascunho, revisão 7")
      && Number(page.includes("Setor: Caixa")) + Number(page.includes("Setor: Mercearia")) === 1)).toBe(true);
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
    const pages = await pdfPageText(await exportPeriodOperationalPdf(selectPeriodReportSources(first, second), {
      sections: ["presence"], sectors: ["Caixa"], encOnly: false, date: "2026-12-01",
    }));
    const text = pages.join(" ");
    expect(text).toContain("SomenteDezembro");
    expect(text).toContain("08:00-12:00");
    expect(text).not.toContain("SomenteNovembro");
  });

  it("attributes equal turn codes to the month whose saved clock and days they describe", async () => {
    const first = workspace("2026-11", "DRAFT", [person("1", "JornadaAnterior", "Caixa", "TIMED")]);
    const second = workspace("2026-12", "DRAFT", [person("2", "JornadaAtual", "Caixa", "TIMED")]);
    second.input.employees[0].registration = first.input.employees[0].registration;
    second.input.shifts[0].segments = [{ kind: "WORK", start: 540, end: 780 }];
    const pages = await pdfPageText(await exportPeriodOperationalPdf(selectPeriodReportSources(first, second), {
      sections: ["journeys", "variants"], sectors: [], encOnly: false,
    }));
    const text = pages.join(" ");
    expect(text).toContain("JornadaAtual");
    expect(text).not.toContain("JornadaAnterior");
    expect(text).toMatch(/T01 \(11\/2026\).*08:00-12:00.*21\/11/);
    expect(text).toMatch(/T01 \(12\/2026\).*09:00-13:00.*01\/12/);
  });

  it("rejects empty ENC selections and skips unavailable fields according to source and section", async () => {
    const first = workspace("2026-11", "DRAFT", [person("1", "HorárioNovembro", "Caixa", "TIMED")]);
    const second = workspace("2026-12", "PUBLISHED", [person("1", "HorárioDezembro", "Caixa", "TIMED")]);
    second.input.scheduleWorkbookDates = ["2026-12-01"];
    const selection = selectPeriodReportSources(first, second);
    await expect(exportPeriodOperationalPdf(selection, { sections: ["journeys"], sectors: ["Caixa"], encOnly: true })).rejects.toMatchObject({ code: "ESCALA_PERIOD_REPORT_EMPTY" });
    await expect(exportPeriodOperationalPdf(selection, { sections: ["coverage-map"], sectors: [], encOnly: true, date: "2026-12-01" })).rejects.toMatchObject({ code: "ESCALA_PERIOD_ENC_SECTION" });
    await expect(exportPeriodOperationalPdf(selection, { sections: ["calendar"], sectors: [], encOnly: false })).rejects.toMatchObject({ status: 409 });
    await expect(exportPeriodOperationalPdf(selection, { sections: ["presence"], sectors: [], encOnly: false, date: "2026-12-01" })).resolves.toBeInstanceOf(Uint8Array);
  });
});
