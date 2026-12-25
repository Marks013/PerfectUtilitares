import { renderWithQueries as renderToStaticMarkup } from "../access-test-support";
import { describe, expect, it } from "vitest";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { OperationalReports } from "./operational-reports";
import { newEmployee, newInput } from "../workspace/workspace-model";

function fixture(): EscalaWorkspace {
  const input = newInput("07", "Filial sintética", "2026-12", 42);
  input.employees = [
    {
      ...newEmployee(42, input.shifts[0].id),
      id: "person",
      registration: "01",
      name: "Pessoa de teste",
      sector: "Loja",
      role: "Repositor",
      activeFrom: "2024-01-01",
    },
  ];
  input.assignments = [{ employeeId: "person", date: "2026-12-14", kind: "WORK", shiftId: input.shifts[0].id }];
  input.scheduleWorkbookDates = Array.from({ length: 19 }, (_, offset) => `2026-12-${13 + offset}`);
  return {
    id: "fixture",
    revision: 7,
    status: "DRAFT",
    canEdit: true,
    canPublish: false,
    input,
    updatedAt: "2026-12-01T00:00:00.000Z",
    validation: {
      valid: true,
      readyToPublish: false,
      issues: [],
      summaries: [],
      minimumCoverageMargin: null,
    },
  };
}

describe("seletor do PDF operacional", () => {
  it("abre no mapa conciso e restringe o dia ao recorte importado", () => {
    const workspace = fixture();
    const html = renderToStaticMarkup(<OperationalReports workspace={workspace} />);
    expect(html).toMatch(/<h5[^>]*>Mapa de cobertura e turnos<\/h5>/);
    expect(html).toContain("Dia do mapa de cobertura");
    expect(html).toContain('value="2026-12-13" selected=""');
    expect(html).toContain('value="2026-12-31"');
    expect(html).not.toContain('value="2026-12-12"');
    expect(html).toMatch(/<details(?![^>]*\sopen)[^>]*><summary[^>]*>Escolher seções do PDF<\/summary>/);
    expect(html).toContain("<legend>Setores do mapa</legend>");
    expect(html).toContain("Cada setor começa em uma nova página do mesmo PDF.");
    expect(html).toMatch(/<input[^>]*type="radio"[^>]*checked=""[^>]*\/> Todos os setores<\/label>/);
    expect(html).toMatch(/<input(?:(?!checked)[^>])*type="radio"(?:(?!checked)[^>])*\/> Escolher setores<\/label>/);
    expect(html).toContain("Gerar PDF do mapa");
    expect(html.indexOf("Setores do mapa")).toBeLessThan(html.indexOf("Escolher seções do PDF"));
    expect(html).toContain("Mínimo cadastrado e referência estimada aparecem separados");
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""[^>]*\/><span>Incluir linha do tempo por colaborador<\/span>/);
    expect(html.indexOf("Incluir linha do tempo por colaborador")).toBeLessThan(html.indexOf("Escolher seções do PDF"));
    expect(html).not.toContain("Mapa diário por horário");
  });

  it("prefere o primeiro dia não fechado sem remover o feriado da seleção", () => {
    const workspace = fixture();
    workspace.input.policy.closedDates = ["2026-12-13"];
    const html = renderToStaticMarkup(<OperationalReports workspace={workspace} />);
    expect(html).toContain('value="2026-12-14" selected=""');
    expect(html).toContain('value="2026-12-13"');
  });

  it("mostra o intervalo salvo e vincula o estado das seções ao botão do PDF", () => {
    const workspace = fixture();
    const html = renderToStaticMarkup(<OperationalReports workspace={workspace} />);
    expect(html).toContain("Dias disponíveis no relatório: 13/12/2026 a 31/12/2026.");
    expect(html).not.toContain("Dias disponíveis no relatório: 01/12/2026");
    const description = html.match(/<p id="([^"]+)" role="status"[^>]*>2 seções selecionadas\.<\/p>/)?.[1];
    expect(description).toBeTruthy();
    expect(html).toContain(`aria-describedby="${description}">Gerar PDF do mapa</button>`);
  });

  it("mantém apenas referências de horários quando a grade não existe", () => {
    const workspace = fixture();
    workspace.input.assignments = [{ employeeId: "person", date: "2026-12-14", kind: "ABSENCE" }];
    const html = renderToStaticMarkup(<OperationalReports workspace={workspace} />);
    expect(html).toMatch(/<h5[^>]*>Horários sem escala diária<\/h5>/);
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
    const readOnly = renderToStaticMarkup(<OperationalReports workspace={workspace} />);
    const canUpdate = renderToStaticMarkup(<OperationalReports workspace={workspace} canUpdateTeam />);
    expect(readOnly).toMatch(/<fieldset[^>]*disabled=""/);
    expect(canUpdate).toMatch(/<fieldset[^>]*disabled=""/);
    expect(readOnly).toContain("Peça a alguém com permissão para atualizar a equipe deste rascunho.");
    expect(readOnly).not.toContain('href="#escala-workforce-sync"');
    expect(canUpdate).toContain('href="#escala-workforce-sync"');
  });

  it("mostra como liberar o PDF antes dos campos que ficaram desativados", () => {
    const workspace = fixture();
    const reason = "Corrija os campos indicados e salve o rascunho antes de gerar o PDF.";
    const blocked = renderToStaticMarkup(<OperationalReports workspace={workspace} blockedReason={reason} />);
    expect(blocked).toContain(reason);
    expect(blocked).toMatch(/<fieldset[^>]*disabled=""/);
    expect(blocked.indexOf(reason)).toBeLessThan(blocked.indexOf("<fieldset"));
    const saved = renderToStaticMarkup(<OperationalReports workspace={workspace} />);
    expect(saved).not.toContain(reason);
    expect(saved).not.toMatch(/<fieldset[^>]*disabled=""/);
  });

  it("não repete o aviso de atualização da equipe que a área já mostra", () => {
    const workspace = fixture();
    workspace.workforce = { needsSync: true } as EscalaWorkspace["workforce"];
    const inArea = renderToStaticMarkup(<OperationalReports workspace={workspace} canUpdateTeam workforceUpdateInWorkspace />);
    expect(inArea).not.toContain("liberados após a atualização da equipe");
    expect(inArea).not.toContain("#escala-workforce-sync");
    expect(inArea).toContain("<fieldset disabled");
    const standalone = renderToStaticMarkup(<OperationalReports workspace={workspace} canUpdateTeam />);
    expect(standalone).toContain('href="#escala-workforce-sync"');
  });
});
