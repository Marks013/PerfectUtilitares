import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { scheduleWorkbookDiagnosticsSchema } from "@/lib/escalas/schedule-workbook-contracts";
import { WorkbookCoverageNotice, WorkbookError, WorkbookMarkingNotice, WorkbookPreviewPeriod, WorkbookPublicationNotice } from "./schedule-workbook-import";

describe("período na prévia da importação de escala", () => {
  const dateRanges = [{ from: "2026-12-13", to: "2026-12-31" }];

  it("avisa sobre a limpeza e mostra os totais antes de aplicar o recorte de dezembro", () => {
    const html = renderToStaticMarkup(<WorkbookPreviewPeriod dateRanges={dateRanges} legacyPrefix={{ cleared: 3, protected: 4, untouched: 2 }} />);
    expect(html).toContain("13/12/2026 a 31/12/2026");
    expect(html).toContain("A grade e os arquivos da filial mostrarão este recorte.");
    expect(html).toContain("somente das pessoas importadas. Quem não está na planilha mantém suas marcações.");
    expect(html).toContain("Marcações a retirar <strong>3</strong>. Registros protegidos a manter <strong>4</strong>.");
    expect(html).toContain("Marcações de pessoas fora da planilha a manter <strong>2</strong>.");
    expect(html).not.toContain("Os demais dias ficam no histórico.");
  });

  it("mostra a orientação usual quando a planilha não pede limpeza", () => {
    const html = renderToStaticMarkup(<WorkbookPreviewPeriod dateRanges={dateRanges} />);
    expect(html).toContain("Os demais dias ficam no histórico.");
    expect(html).not.toContain("Transição de dezembro");
  });
});

describe("diagnósticos da importação de escala", () => {
  it("mostra um erro de linha uma única vez e mantém o alerta acessível", () => {
    const message = "Matrícula repetida. Mantenha uma linha por pessoa.";
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({ issues: [{ line: 7, message }] });
    const html = renderToStaticMarkup(<WorkbookError message={`Linha 7: ${message}`} diagnostics={diagnostics} />);
    expect(html).toContain(`role="alert" tabindex="-1">Linha 7: ${message}`);
    expect(html.match(/Matrícula repetida/g)).toHaveLength(1);
    expect(html).not.toContain("Linhas para conferir");
  });

  it("agrupa lista longa sem perder o número e a orientação de cada linha", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: Array.from({ length: 5 }, (_, index) => ({ line: index + 7, message: "Preencha o horário proposto." })),
    });
    const html = renderToStaticMarkup(<WorkbookError message="5 linhas precisam de ajuste antes de importar." diagnostics={diagnostics} />);
    expect(html).toMatch(/<details[^>]*><summary[^>]*>Ver correções em 5 linhas/);
    expect(html).toContain("Linha 7");
    expect(html).toContain("Linha 11");
    expect(html.match(/Preencha o horário proposto/g)).toHaveLength(5);
  });

  it("mostra linha sem marcação como aviso de conferência", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({ issues: [
      { line: 5, source: "FILE", message: "Aline (matrícula 0001) está sem marcações. As marcações do rascunho serão mantidas." },
    ] });
    const html = renderToStaticMarkup(<WorkbookMarkingNotice diagnostics={diagnostics} />);
    expect(html).toContain('role="status"');
    expect(html).toContain("Você pode aplicar a planilha ao rascunho.");
    expect(html).toContain("Linha 5");
    expect(html).toContain("Aline (matrícula 0001)");
    expect(html).not.toContain('role="alert"');
  });

  it("apresenta falta de estimativa como aviso de cobertura, fora das pendências de aprovação", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [],
      general: [{ source: "DRAFT", title: "Falta estimativa de cobertura",
        message: "Setor Caixa: 1 dia sem estimativa.", dates: ["2026-12-28"], action: "Consulte a presença prevista na grade." }],
    });
    const html = renderToStaticMarkup(<WorkbookCoverageNotice diagnostics={diagnostics} />);
    expect(html).toContain("Cobertura para conferência.");
    expect(html).toContain("Você pode aplicar a planilha.");
    expect(html).toContain("As estimativas são calculadas automaticamente");
    expect(html).toContain("mínimos confirmados");
    expect(html).toContain("Setor Caixa");
    expect(html).toContain("Como conferir.");
    expect(html).not.toContain("Como corrigir.");
    expect(html).not.toContain("Pendências antes da aprovação");
  });

  it("mostra pendências com data e setor separadas de erros que bloqueiam a importação", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [{ line: 5, message: "Confira a linha.", checks: [{ source: "DRAFT", title: "Dia sem marcação",
        message: "Dia ainda sem trabalho, folga ou afastamento.", dates: ["2026-12-28"] }] }],
      general: [{ source: "RULE", title: "Mínimo confirmado não atendido",
        message: "Setor Caixa: 1 presente, mínimo 2.", dates: ["2026-12-28"] }],
    });
    const html = renderToStaticMarkup(<WorkbookPublicationNotice diagnostics={diagnostics} />);
    expect(html).toContain("Pendências antes da aprovação interna.");
    expect(html).toContain("Você pode aplicar a planilha ao rascunho.");
    expect(html).toContain("Linha 5");
    expect(html).toContain("28/12/2026");
    expect(html).toContain("Setor Caixa");
    expect(html).not.toContain('role="alert"');
  });

  it("conserva o alerta do servidor e mostra todos os motivos junto à linha com origem, datas e ação", () => {
    const message = "Confira uma linha e a cobertura da filial.";
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({
      general: [{ source: "RULE", title: "Cobertura", message: "Falta um caixa na abertura.", action: "Confira a equipe da manhã." }],
      issues: [
        { line: 26, message: "Distribuição de folgas", checks: [
          { source: "FILE", title: "Folgas na semana", message: "Foram marcadas três folgas." },
          { source: "HISTORY", title: "Domingos seguidos", message: "O domingo anterior já estava trabalhado.", dates: ["2026-12-06", "2026-12-13"] },
          { source: "DRAFT", title: "Dia protegido", message: "O rascunho já tem um afastamento." },
          { source: "RULE", title: "Carga semanal", message: "A semana ficou com 33h36.", action: "Confira as folgas da semana." },
          { source: "RULE", title: "Fechamento", message: "O turno termina às 20:30." },
        ] },
        { line: 26, message: "Confira o intervalo desta jornada." },
      ],
    });
    const html = renderToStaticMarkup(<WorkbookError message={message} diagnostics={diagnostics} />);

    expect(html).toMatch(/role="alert" tabindex="-1">Confira uma linha e a cobertura da filial/);
    expect(html.match(/Linha 26/g)).toHaveLength(1);
    expect(html).toContain("Histórico do rascunho · 06/12/2026, 13/12/2026");
    expect(html).toContain("Regra da escala");
    expect(html).toContain("Planilha");
    expect(html).toContain("Rascunho");
    expect(html).toContain("Confira as folgas da semana.");
    expect(html).toContain("Confira a equipe da manhã.");
    expect(html).toContain("O turno termina às 20:30.");
    expect(html).toContain("Confira o intervalo desta jornada.");
  });

  it("exibe alertas gerais sem linha e mantém os detalhes do limite por período dos erros legados", () => {
    const general = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [],
      general: [{ source: "DRAFT", title: "Afastamento existente", message: "Confira os registros do rascunho." }],
    });
    const html = renderToStaticMarkup(<WorkbookError message="Confira o rascunho." diagnostics={general} />);
    expect(html).toContain("Confira os registros do rascunho.");
    expect(html).not.toContain("Linhas para conferir");

    const legacy = scheduleWorkbookDiagnosticsSchema.parse({
      issues: [{ line: 18, message: "Corrija o Horário proposto.", clock: ["08:00", "13:15", "14:15", "17:00"], workMinutes: 480,
        periods: [{ period: "BEFORE", start: "08:00", end: "13:15", minutes: 315, maxMinutes: 300 }] }],
    });
    const legacyHtml = renderToStaticMarkup(<WorkbookError message="Há um trecho acima do limite." diagnostics={legacy} />);
    for (const value of ["Linha 18", "Antes do intervalo", "08:00–13:15", "05:15", "05:00", "terminar até <strong>13:00</strong>"]) {
      expect(legacyHtml).toContain(value);
    }
  });

  it("mostra erros de etapas diferentes juntos e na ordem das linhas da planilha", () => {
    const diagnostics = scheduleWorkbookDiagnosticsSchema.parse({ issues: [
      { line: 19, message: "O horário não cabe na jornada.", source: "RULE" },
      { line: 8, message: "Use T ou F nesta célula.", source: "FILE", checks: [{
        source: "FILE", title: "Marcação desconhecida", message: "Use T ou F nesta célula.", dates: ["2026-12-15"],
      }] },
      { line: 19, message: "Confira a folga fixa desta semana.", source: "DRAFT" },
    ] });
    const html = renderToStaticMarkup(<WorkbookError message="Confira as linhas abaixo." diagnostics={diagnostics} />);

    expect(html).toMatch(/Linha 8[\s\S]*15\/12\/2026[\s\S]*Linha 19[\s\S]*O horário não cabe[\s\S]*Confira a folga fixa/);
    expect(html.match(/Linha 19/g)).toHaveLength(1);
  });
});
