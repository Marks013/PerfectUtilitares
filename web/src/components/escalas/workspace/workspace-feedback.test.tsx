import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { EscalaGenerationConflict } from "@/lib/escalas/types";
import { ProcessingBar, WorkspaceFeedback } from "./workspace-feedback";
import { EscalaRequestError, toEscalaProblem, workforceSyncProblem } from "./workspace-feedback-model";

describe("honest accessible processing feedback", () => {
  it("exposes an indeterminate progress bar without a fabricated percentage", () => {
    const html = renderToStaticMarkup(<ProcessingBar label="Gerando proposta" />);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-label="Gerando proposta"');
    expect(html).not.toContain("aria-valuenow");
    expect(html).not.toContain("%");
  });
  it("does not announce success while an operation is still processing", () => {
    const html = renderToStaticMarkup(<WorkspaceFeedback busy="Salvando revisão…" notice="Concluído" error="" onAction={vi.fn()} />);
    expect(html).toContain("Salvando revisão…");
    expect(html).not.toContain("Concluído");
  });
  it("renders explanation and an explicit recovery action without duplicate alerts", () => {
    const html = renderToStaticMarkup(
      <WorkspaceFeedback
        busy=""
        error="Atualizado em outra aba"
        notice=""
        problem={{
          message: "Atualizado em outra aba",
          explanation: "Reabra após confirmar suas alterações.",
          tone: "error",
          action: "reload",
          actionLabel: "Conferir revisão atual",
        }}
        onAction={vi.fn()}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("Conferir revisão atual");
    expect(html).toContain("Reabra após confirmar");
    expect(html.match(/Atualizado em outra aba/g)).toHaveLength(1);
  });
  it("shows two unique blockers upfront and keeps distinct resolution targets in the disclosure", () => {
    const first: EscalaGenerationConflict = { code: "MISSING", message: "Confira o horário cadastrado.", target: "team", employeeId: "one" };
    const html = renderToStaticMarkup(
      <WorkspaceFeedback
        busy=""
        notice=""
        error=""
        onAction={vi.fn()}
        canManageRules
        problem={{
          message: "Revise a proposta.",
          explanation: "Confira os impedimentos.",
          tone: "warning",
          conflicts: [
            first,
            { ...first },
            { code: "BLOCK", message: "Confira o dia bloqueado.", target: "roster" },
            { ...first, employeeId: "two" },
            { code: "RULE", message: "Revise a regra vigente.", target: "rules" },
          ],
        }}
      />,
    );
    const [visible, details] = html.split("<details>");
    expect(visible).toContain("Confira o dia bloqueado.");
    expect(visible.match(/Confira o horário cadastrado/g)).toHaveLength(1);
    expect(visible).not.toContain("Revise a regra vigente.");
    expect(details).toContain("Ver mais 2 impedimentos");
    expect(details).toContain("Confira o horário cadastrado.");
    expect(details).toContain("Conferir regra indicada");
  });
  it("explains who can review a rule when the operator cannot open it", () => {
    const html = renderToStaticMarkup(
      <WorkspaceFeedback
        busy=""
        notice=""
        error=""
        onAction={vi.fn()}
        problem={{
          message: "Há uma configuração a conferir.",
          explanation: "Confira antes de gerar.",
          tone: "warning",
          conflicts: [{ code: "RULE", message: "A carga exige revisão.", target: "rules" }],
        }}
      />,
    );
    expect(html).toContain("A carga exige revisão.");
    expect(html).toContain("A administração da filial pode conferir esta configuração.");
    expect(html).not.toContain("Conferir regra indicada");
  });
  it("keeps the current draft open when authentication must be renewed", () => {
    const html = renderToStaticMarkup(
      <WorkspaceFeedback
        busy=""
        error="Sessão encerrada"
        notice=""
        problem={{
          message: "Sessão encerrada",
          explanation: "Digite a senha novamente. O rascunho será preservado.",
          tone: "error",
          action: "login",
          actionLabel: "Liberar acesso novamente",
        }}
        onAction={vi.fn()}
      />,
    );
    expect(html).toContain("Liberar acesso novamente");
    expect(html).toContain("<button");
    expect(html).not.toContain("/login?callbackUrl");
    expect(html).not.toContain('target="_blank"');
  });
  it("renders only safe troubleshooting context for administrators", () => {
    const props = {
      busy: "",
      notice: "",
      error: "",
      problem: {
        message: "Atualizado em outra aba",
        explanation: "Confira a última revisão.",
        tone: "error" as const,
        diagnostic: { operation: "Salvar rascunho", code: "ESCALA_STALE_REVISION", status: 409 },
      },
      context: { branch: "06", revision: 23 },
    };
    const publicMarkup = renderToStaticMarkup(<WorkspaceFeedback {...props} />);
    expect(publicMarkup).toContain("Confira a última revisão.");
    expect(publicMarkup).not.toMatch(/ESCALA_STALE_REVISION|HTTP 409|Detalhes para administração/);
    const adminMarkup = renderToStaticMarkup(<WorkspaceFeedback {...props} administrator />);
    expect(adminMarkup).toContain("Salvar rascunho");
    expect(adminMarkup).toContain("ESCALA_STALE_REVISION");
    expect(adminMarkup).toContain("Filial 06 · revisão 23");
  });
  it("shows the conflicting day, rule and next action only to the administrator", () => {
    const problem = workforceSyncProblem(
      new EscalaRequestError("ESCALA_WORKFORCE_DRAFT_CONFLICT", 409, "Mensagem pública", undefined, {
        reason: "NEW_RULE_VIOLATION",
        registration: "0007",
        date: "2027-01-15",
        rule: "STORE_CLOSING_EXCEEDED",
        condition: "O novo horário termina depois do fechamento.",
      }),
      "preview",
    );
    const props = { busy: "", notice: "", error: "", problem, context: { branch: "01", revision: 7 } };
    const publicMarkup = renderToStaticMarkup(<WorkspaceFeedback {...props} />);
    expect(publicMarkup).toContain("A revisão salva está disponível");
    expect(publicMarkup).not.toMatch(/0007|STORE_CLOSING_EXCEEDED|15\/01\/2027|termina depois/);
    const adminMarkup = renderToStaticMarkup(<WorkspaceFeedback {...props} administrator />);
    for (const text of [
      "Filial 01 · revisão 7",
      "Conferência antes de aplicar",
      "0007",
      "15/01/2027",
      "STORE_CLOSING_EXCEEDED",
      "O novo horário termina depois do fechamento.",
      "Como resolver",
    ]) {
      expect(adminMarkup).toContain(text);
    }
  });
  it("shows the employee and saved versus required clock duration only to administrators", () => {
    const problem = toEscalaProblem(
      new EscalaRequestError("ESCALA_REST_ONLY_CLOCK_REQUIRED", 422, "Horário incompatível", undefined, undefined, {
        employeeId: "e1",
        registration: "00978",
        requiredMinutes: [504],
        availableMinutes: [480],
        fixedWeekend: true,
      }),
      "Gerar só folgas",
    );
    const props = { busy: "", notice: "", error: "", problem, onAction: vi.fn() };
    const operator = renderToStaticMarkup(<WorkspaceFeedback {...props} />);
    expect(operator).toContain("A sugestão de folgas mantém os horários existentes");
    expect(operator).not.toMatch(/00978|08:24|08:00|Conferir horário do colaborador/);
    const administrator = renderToStaticMarkup(<WorkspaceFeedback {...props} administrator />);
    expect(administrator).toContain("Conferir horário do colaborador");
    expect(administrator).toContain("00978");
    expect(administrator).toContain("08:24");
    expect(administrator).toContain("08:00");
  });
});
