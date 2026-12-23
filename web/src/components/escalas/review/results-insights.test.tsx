import { renderAsAdministrator as renderToStaticMarkup } from "../access-test-support";
import { describe, expect, it, vi } from "vitest";
import type { EscalaSolveResult, EscalaValidation } from "@/lib/escalas/types";
import { Proposals, ValidationResults } from "./results";
import { newEmployee, newInput } from "../workspace/workspace-model";

vi.mock("../shared/lazy-details", () => import("../shared/lazy-details-test-support"));

function fixture() {
  const input = newInput("02", "Centro", "2026-11", 42);
  input.employees = [{ ...newEmployee(42, input.shifts[0].id), id: "person", sector: "Reposição", role: "Repositor", activeFrom: "2020-01-01" }];
  const validation: EscalaValidation = {
    valid: true,
    readyToPublish: false,
    minimumCoverageMargin: null,
    issues: [],
    summaries: [{ employeeId: "person", workedMinutes: 0, workDays: 2, offDays: 1, maxStreak: 1, sundaysWorked: 99 }],
  };
  return { input, validation };
}
type Optimization = NonNullable<EscalaSolveResult["optimization"]>;

function renderProposal(optimization?: Optimization, outcome?: EscalaSolveResult["outcome"]) {
  const { input, validation } = fixture();
  return renderToStaticMarkup(
    <Proposals
      input={input}
      generated={{
        result: { status: "FEASIBLE", message: "Proposta de teste.", optimization, outcome },
        proposalInput: input,
        validation,
      }}
      disabled={false}
      onGenerated={() => {}}
      onDismiss={() => {}}
    />,
  );
}

describe("buscas no resumo da proposta", () => {
  const skippedCoverage: Optimization["phases"][number] = {
    objective: "COVERAGE",
    status: "UNKNOWN",
    searchScope: "GLOBAL",
    wallTimeSeconds: 0,
    budgetSeconds: 0,
    incumbentValue: 1,
    searchSkippedReason: "PREPARATION_EXHAUSTED",
  };

  it("não apresenta a referência mantida como uma nova solução", () => {
    const html = renderProposal(undefined, { kind: "REFERENCE_RETAINED" });
    expect(html).toContain("Referência mantida");
    expect(html).not.toContain("Solução viável encontrada");
  });

  it("separa a fase pulada dos objetivos sem registro de tentativa", () => {
    const html = renderProposal({
      budgetSeconds: 12,
      phases: [skippedCoverage],
      unattemptedObjectives: ["COVERAGE", "REST_SPACING"],
    });
    expect(html).toContain("Etapas sem início (busca geral de cobertura, espaçamento das folgas).");
    expect(html).not.toContain("Buscas iniciadas e sem conclusão");
  });

  it("mostra a busca que iniciou e ficou sem conclusão", () => {
    const html = renderProposal({
      budgetSeconds: 12,
      phases: [
        {
          objective: "SUNDAY_COVERAGE",
          status: "UNKNOWN",
          searchScope: "GLOBAL",
          wallTimeSeconds: 0.4,
          budgetSeconds: 0.4,
          incumbentValue: 1,
        },
      ],
    });
    expect(html).toContain("Buscas iniciadas e sem conclusão (cobertura aos domingos).");
    expect(html).not.toContain("Etapas sem início");
  });

  it("mostra desempate e ajustes finais quando as buscas ficam inconclusivas", () => {
    const html = renderProposal({
      budgetSeconds: 12,
      phases: [
        { objective: "TIE_BREAK", status: "UNKNOWN", wallTimeSeconds: 0.2, budgetSeconds: 0.2, incumbentValue: 1 },
        { objective: "SECONDARY_POLISH", status: "UNKNOWN", wallTimeSeconds: 0.3, budgetSeconds: 0.3, incumbentValue: 1 },
      ],
    });
    expect(html).toContain("Buscas iniciadas e sem conclusão (desempate, ajustes finais).");
    expect(html).not.toContain("Etapas sem início");
  });

  it("identifica só a busca geral como pulada quando houve reparo local", () => {
    const html = renderProposal({
      budgetSeconds: 12,
      phases: [
        { objective: "COVERAGE", status: "FEASIBLE", searchScope: "SELECTED_PEOPLE", wallTimeSeconds: 0.4, budgetSeconds: 0.4, incumbentValue: 1 },
        skippedCoverage,
      ],
    });
    expect(html).toContain("Etapas sem início (busca geral de cobertura).");
    expect(html).not.toContain("Etapas sem início (cobertura).");
    expect(html).not.toContain("Buscas iniciadas e sem conclusão");
  });

  it("omite o resumo das buscas quando faltam metadados", () => {
    for (const optimization of [undefined, { budgetSeconds: 12, phases: [] }]) {
      const html = renderProposal(optimization);
      expect(html).toContain("Solução viável encontrada");
      expect(html).not.toContain("Melhor solução comprovada");
      expect(html).not.toContain("Etapas sem início");
      expect(html).not.toContain("Buscas iniciadas e sem conclusão");
    }
  });
});

describe("operational review insights", () => {
  it("mostra só Erros e Avisos, sem desfalques nem informações desta revisão", () => {
    const { input, validation } = fixture();
    input.demands = [{ id: "confirmed", sector: "Reposição", date: "2026-11-02", start: 480, end: 540, minimum: 2 }];
    validation.issues = [{ code: "SHORT_REFERENCE_PRESERVED", severity: "WARNING", message: "Referência curta preservada." }];
    const html = renderToStaticMarkup(<ValidationResults input={input} validation={validation} />);
    expect(html).toContain("Erros (0)");
    expect(html).toContain("Avisos (0)");
    expect(html).not.toMatch(/Desfalques|Informações|Horário reduzido mantido/);
  });

  it("oculta regras permitidas e mantém pendências e erros na conferência e na proposta", () => {
    const { input, validation } = fixture();
    validation.issues = [
      { code: "INDIVIDUAL_SUNDAY_EXCEPTION", severity: "WARNING", message: "Domingos pela exceção individual permitida." },
      { code: "MATRIZ_CONTINUOUS_PHONE_SHIFT", severity: "WARNING", message: "Turno contínuo permitido." },
      { code: "DECEMBER_TRANSITION_EXTRA_HOURS", severity: "WARNING", message: "Excedente da transição permitido." },
      { code: "DECEMBER_TRANSITION_EXTRA_HOURS", severity: "PENDING", message: "Excedente da transição pendente." },
      { code: "DECEMBER_TRANSITION_EXTRA_HOURS", severity: "ERROR", message: "Excedente da transição bloqueado." },
      { code: "MIXED_42_SIMULATION", severity: "PENDING", message: "Acordo da jornada mista pendente." },
      { code: "SHORT_REFERENCE_PRESERVED", severity: "WARNING", message: "Referência curta preservada." },
    ];
    const reviews = renderToStaticMarkup(<ValidationResults input={input} validation={validation} section="reviews" />);
    expect(reviews).toContain("Avisos (2)");
    expect(reviews).toContain("Excedente da transição pendente.");
    expect(reviews).toContain("Acordo da jornada mista pendente.");

    const errors = renderToStaticMarkup(<ValidationResults input={input} validation={validation} section="errors" />);
    expect(errors).toContain("Erros (1)");
    expect(errors).toContain("Excedente da transição bloqueado.");

    const proposal = renderToStaticMarkup(
      <Proposals
        input={input}
        generated={{
          result: { status: "FEASIBLE", message: "Proposta de teste." },
          proposalInput: input,
          validation,
        }}
        disabled={false}
        onGenerated={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(proposal).toContain("Aplicar proposta à grade");
    expect(proposal).not.toMatch(/assunto|desfalque/i);
    expect(validation.issues).toHaveLength(7);
  });
});
