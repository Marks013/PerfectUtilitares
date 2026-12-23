import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "../workspace/workspace-model";
import { CoverageTimeline } from "./coverage-timeline";

afterEach(() => vi.restoreAllMocks());

it("keeps exact time and count labels outside the scaled SVG on narrow screens", () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const input = newInput("01", "Filial", "2026-11", 42);
  input.employees = [{ ...newEmployee(42, "clock"), id: "person", registration: "1", name: "Pessoa", role: "Repositor", sector: "Loja" }];
  input.shifts = [
    {
      id: "clock",
      name: "Exato",
      segments: [
        { start: 576, end: 840, kind: "WORK" },
        { start: 840, end: 960, kind: "BREAK" },
        { start: 960, end: 1200, kind: "WORK" },
      ],
    },
  ];
  input.assignments = [{ employeeId: "person", date: "2026-11-01", kind: "WORK", shiftId: "clock" }];
  const html = renderToStaticMarkup(<CoverageTimeline input={input} />);
  expect(html).toContain('preserveAspectRatio="none"');
  expect(html).toContain("Pessoas: 0–1");
  expect(html).toContain("09:36");
  expect(html).toContain("20:00");
  const svg = html.slice(html.indexOf("<svg"), html.indexOf("</svg>") + 6);
  expect(svg).not.toContain("<text");
  expect(html).toContain("Faixa de horário e colaboradores");
  expect(html).toContain("Entradas ou retornos");
  expect(html).toMatch(/<title id="escala-coverage-chart-title">Presença por horário em Loja,/);
  expect(html).toContain("pessoa(s), mínimo");
  expect(html).toMatch(/<span role="status" aria-atomic="true"><span class="sr-only">Loja · [^<]+<\/span>09:36–14:00: 1 trabalhando<\/span><\/h3>/);
  expect(html).toContain("<strong>1 — Pessoa</strong>");
  expect(errors).not.toHaveBeenCalled();
});

it("only offers dates present in the imported workbook", () => {
  const input = newInput("02", "Filial", "2026-12", 42);
  input.scheduleWorkbookDates = ["2026-12-13", "2026-12-15"];
  const html = renderToStaticMarkup(<CoverageTimeline input={input} />);
  expect(html.match(/<option value="2026-12-\d{2}"/g)).toEqual(['<option value="2026-12-13"', '<option value="2026-12-15"']);
});
