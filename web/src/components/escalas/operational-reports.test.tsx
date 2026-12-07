import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { OperationalReports } from "./operational-reports";
import { newEmployee, newInput } from "./workspace-model";

function fixture(): EscalaWorkspace {
  const input = newInput("07", "Filial sintética", "2026-12", 42);
  input.employees = [{ ...newEmployee(42, input.shifts[0].id), id: "person", registration: "01",
    name: "Pessoa de teste", sector: "Loja", role: "Repositor", activeFrom: "2024-01-01" }];
  input.assignments = [{ employeeId: "person", date: "2026-12-14", kind: "WORK", shiftId: input.shifts[0].id }];
  input.scheduleWorkbookDates = Array.from({ length: 19 }, (_, offset) => `2026-12-${13 + offset}`);
  return { id: "fixture", revision: 7, status: "DRAFT", canEdit: true, canPublish: false,
    input, updatedAt: "2026-12-01T00:00:00.000Z", validation: {
      valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null,
    } };
}

describe("seletor do PDF operacional", () => {
  it("abre no mapa conciso e restringe o dia ao recorte importado", () => {
    const workspace = fixture();
    const html = renderToStaticMarkup(<OperationalReports workspace={workspace} disabled={false} />);
    expect(html).toMatch(/<h3[^>]*>Mapa de cobertura e turnos<\/h3>/);
    expect(html).toContain("Dia do mapa de cobertura");
    expect(html).toContain('value="2026-12-13" selected=""');
    expect(html).toContain('value="2026-12-31"');
    expect(html).not.toContain('value="2026-12-12"');
    expect(html).toMatch(/<details(?![^>]*\sopen)[^>]*><summary[^>]*>Outros relatórios e seções<\/summary>/);
    expect(html).toContain("<legend>Setores do mapa</legend>");
    expect(html).toContain("Cada setor começa em uma nova página do mesmo PDF.");
    expect(html).toMatch(/<input[^>]*type="radio"[^>]*checked=""[^>]*\/> Todos os setores<\/label>/);
    expect(html).toMatch(/<input(?:(?!checked)[^>])*type="radio"(?:(?!checked)[^>])*\/> Escolher setores<\/label>/);
    expect(html).toContain("Gerar PDF do mapa");
    expect(html.indexOf("Setores do mapa")).toBeLessThan(html.indexOf("Outros relatórios e seções"));
    expect(html).toContain("Mínimo cadastrado e referência estimada aparecem separados");
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""[^>]*\/><span>Incluir linha do tempo por colaborador<\/span>/);
    expect(html.indexOf("Incluir linha do tempo por colaborador")).toBeLessThan(html.indexOf("Outros relatórios e seções"));
    expect(html).not.toContain("Mapa diário por horário");
  });

  it("prefere o primeiro dia não fechado sem remover o feriado da seleção", () => {
    const workspace = fixture();
    workspace.input.policy.closedDates = ["2026-12-13"];
    const html = renderToStaticMarkup(<OperationalReports workspace={workspace} disabled={false} />);
    expect(html).toContain('value="2026-12-14" selected=""');
    expect(html).toContain('value="2026-12-13"');
  });

  it("mantém apenas referências de horários quando a grade não existe", () => {
    const workspace = fixture();
    workspace.input.assignments = [{ employeeId: "person", date: "2026-12-14", kind: "ABSENCE" }];
    const html = renderToStaticMarkup(<OperationalReports workspace={workspace} disabled={false} />);
    expect(html).toMatch(/<h3[^>]*>Horários sem escala diária<\/h3>/);
    expect(html).toContain("Sem grade calculada");
    expect(html).not.toContain("Dia do mapa de cobertura");
    expect(html).not.toContain("Mapa de cobertura e turnos");
    expect(html).not.toContain("Incluir linha do tempo por colaborador");
    expect(html).not.toContain("Setores do mapa");
    expect(html).toContain("Filtrar setores (opcional)");
  });

  it("não oferece download de um rascunho que precisa sincronizar a equipe", () => {
    const workspace = fixture();
    workspace.workforce = { needsSync: true };
    const html = renderToStaticMarkup(<OperationalReports workspace={workspace} disabled={false} />);
    expect(html).toMatch(/<fieldset[^>]*disabled=""/);
    expect(html).toContain('href="#escala-workforce-sync"');
  });
});
