import { describe, expect, it } from "vitest";
import type { GeneratedProposal } from "./generated-proposal";
import {
  EscalaRequestError,
  generationSuccessNotice,
  pendingAutomaticClock,
  reportSaveBlockReason,
  responseCode,
  solverProblem,
  toEscalaProblem,
  workforceSyncProblem,
} from "./workspace-feedback-model";
import { newInput } from "./workspace-model";

it("explains the actionable conflict with a saved imported clock", () => {
  const detail = "Confira o horário de Pessoa sintética. A saída passa do fechamento de 20:00.";
  expect(toEscalaProblem(new EscalaRequestError("ESCALA_IMPORTED_CLOCK_CONFLICT", 422, detail))).toMatchObject({ explanation: detail });
});

describe("plain language planning recovery", () => {
  it("mostra avisos de geração quando ainda há revisão necessária", () => {
    const proposal: GeneratedProposal = {
      result: { status: "FEASIBLE", assignments: [], message: "Proposta de teste.", wallTimeSeconds: 0 },
      proposalInput: newInput("11", "Castelo", "2026-12", 42),
      validation: {
        valid: true,
        readyToPublish: false,
        summaries: [],
        minimumCoverageMargin: null,
        issues: [{ code: "DECEMBER_TRANSITION_EXTRA_HOURS", severity: "WARNING", message: "Excedente permitido." }],
      },
    };
    expect(generationSuccessNotice(proposal, true)).toBe("Proposta concluída. Confira e aplique à escala.");
    proposal.validation.issues.push({ code: "CCT_SUNDAY_CERTIFICATE", severity: "PENDING", message: "Falta certidão para domingos." });
    expect(generationSuccessNotice(proposal, true)).toBe("Proposta concluída com avisos. Confira e aplique à escala.");
  });

  it("distinguishes reports waiting on save from reports that need a next action", () => {
    const ready = { saveState: "saved" as const, dirty: false, busy: false, recovery: false, canSaveDraft: true };
    expect(reportSaveBlockReason(ready)).toBeUndefined();
    expect(reportSaveBlockReason({ ...ready, busy: true })).toContain("Aguarde a operação");
    expect(reportSaveBlockReason({ ...ready, saveState: "saving" })).toContain("Aguarde a operação");
    expect(reportSaveBlockReason({ ...ready, saveState: "pending" })).toContain("Aguarde a confirmação");
    expect(reportSaveBlockReason({ ...ready, recovery: true })).toContain("Escolha");
    expect(reportSaveBlockReason({ ...ready, saveState: "conflict" })).toContain("resolva o conflito");
    expect(reportSaveBlockReason({ ...ready, saveState: "invalid" })).toContain("Corrija os campos indicados");
    expect(reportSaveBlockReason({ ...ready, saveState: "error" })).toContain("Tentar salvar");
    expect(reportSaveBlockReason({ ...ready, saveState: "error", canSaveDraft: false })).not.toContain("Tentar salvar");
    expect(reportSaveBlockReason({ ...ready, dirty: true, canSaveDraft: false })).toContain("Seu acesso não permite");
  });

  it("shows the server's remaining time when generation is rate-limited", () => {
    const problem = toEscalaProblem(new EscalaRequestError("RATE_LIMITED", 429, "raw", 61));
    expect(problem.explanation).toContain("Tente novamente em 1 minuto e 1 segundo.");
  });

  it("distinguishes a blocked absence range from a concurrent revision change", () => {
    expect(toEscalaProblem(new EscalaRequestError("ESCALA_ABSENCE_CONFLICT", 409, "raw"))).toMatchObject({
      message: "O período inclui dias protegidos.",
      explanation: expect.stringContaining("Nenhum dia foi alterado"),
    });
    expect(toEscalaProblem(new EscalaRequestError("ESCALA_STALE_REVISION", 409, "raw")).action).toBe("reload");
    expect(toEscalaProblem(new EscalaRequestError("ESCALA_ABSENCE_IMPORT_PROTECTED", 403, "raw")).message).toContain("lançamentos manuais");
  });
  it("explains the mode needed after a reduced clock changes in the imported team", () => {
    const problem = toEscalaProblem(new EscalaRequestError("ESCALA_REDUCED_CLOCK_REFRESH_REQUIRED", 422, "private"));
    expect(problem).toMatchObject({
      message: "O horário reduzido da equipe foi atualizado.",
      explanation: expect.stringContaining("“O que gerar?”, escolha a opção que inclui folgas e horários"),
      diagnostic: { code: "ESCALA_REDUCED_CLOCK_REFRESH_REQUIRED", status: 422 },
    });
    expect(problem.action).toBeUndefined();
    expect(JSON.stringify(problem)).not.toContain("private");
  });
  it.each([
    ["ESCALA_REST_ONLY_CLOCK_REQUIRED", "Falta um horário compatível para gerar só folgas."],
    ["ESCALA_REST_ONLY_CONFIRMED_CLOCK_CONFLICT", "Um horário confirmado da equipe precisa de ajuste."],
  ])("guides the team review for %s without exposing the response payload", (code, message) => {
    const operation = "Sugerindo folgas para toda a filial";
    const problem = toEscalaProblem(new EscalaRequestError(code, 422, "private employee payload"), operation);
    expect(problem).toMatchObject({ message, action: "team", actionLabel: "Conferir horários da equipe", diagnostic: { operation, code, status: 422 } });
    expect(problem.explanation).toContain("administração da filial");
    expect(problem.explanation).toContain("A escala salva foi preservada.");
    expect(JSON.stringify(problem)).not.toContain("private employee payload");
  });
  it("explains missing and revoked administrative approval without sending the operator to edit protected rules", () => {
    for (const code of ["ESCALA_CONFIG_APPROVAL_REQUIRED", "ESCALA_CONFIG_REVOKED"]) {
      const problem = toEscalaProblem(new EscalaRequestError(code, 409, "private"));
      expect(problem.explanation).toContain("administrador");
      expect(problem.action).not.toBe("reload");
      expect(problem.action).not.toBe("rules");
      expect(problem.message).not.toContain("outra aba");
    }
  });

  it("distinguishes a duplicate registration from configuration approval", () => {
    const problem = toEscalaProblem(new EscalaRequestError("ESCALA_DUPLICATE_REGISTRATION", 422, "private"));
    expect(problem).toMatchObject({ message: "Esta matrícula já está cadastrada.", action: "team" });
    expect(problem.explanation).not.toContain("aprova");
  });
  it("offers the period selector when an existing planning cannot be identified automatically", () => {
    const problem = toEscalaProblem(new EscalaRequestError("ESCALA_ALREADY_EXISTS", 409, "private"));
    expect(problem).toMatchObject({ message: "Já existe um planejamento para esta filial e período.", action: "select-plan" });
    expect(problem.explanation).toContain("ano e o mês");
  });
  it("reports team synchronization separately from opening and respects the next attempt time", () => {
    const problem = workforceSyncProblem(new EscalaRequestError("RATE_LIMITED", 429, "private", 61));
    expect(problem).toMatchObject({
      tone: "warning",
      message: "Planejamento aberto. A equipe ainda precisa ser atualizada.",
      diagnostic: { operation: "Atualizar somente o necessário", code: "RATE_LIMITED", status: 429 },
    });
    expect(problem.explanation).toContain("Tente novamente em 1 minuto e 1 segundo.");
    expect(JSON.stringify(problem)).not.toContain("private");
    const conflict = workforceSyncProblem(new EscalaRequestError("ESCALA_WORKFORCE_DRAFT_CONFLICT", 409, "private"));
    expect(conflict).toMatchObject({
      tone: "warning",
      action: "team",
      diagnostic: { operation: "Atualizar somente o necessário", code: "ESCALA_WORKFORCE_DRAFT_CONFLICT", status: 409 },
    });
    expect(conflict.explanation).toContain("A revisão salva está disponível.");
    expect(JSON.stringify(conflict)).not.toContain("private");
  });
  it("orienta a conferir o horário da pessoa quando existe conflito com a seleção manual", () => {
    const workforce = { reason: "MANUAL_SHIFT_CONFLICT" as const, registration: "0007", date: "2026-12-13" };
    expect(workforceSyncProblem(new EscalaRequestError("ESCALA_WORKFORCE_DRAFT_CONFLICT", 409, "private", undefined, workforce), "preview")).toMatchObject({
      action: "team",
      actionLabel: "Conferir horário do colaborador",
      explanation: expect.stringContaining("O horário manual continua salvo."),
      diagnostic: { stage: "Conferência antes de aplicar", workforce },
    });
  });
  it.each(["ESCALA_CONFIG_REVOKED", "ESCALA_CONFIG_APPROVAL_REQUIRED"])("keeps the approval guidance for %s after opening", code => {
    const problem = workforceSyncProblem(new EscalaRequestError(code, 409, "private"));
    expect(problem).toMatchObject({
      tone: "warning",
      message: expect.stringContaining("Planejamento aberto."),
      explanation: expect.stringContaining("Peça ao administrador"),
      diagnostic: { operation: "Atualizar somente o necessário", code, status: 409 },
    });
    expect(problem.action).toBeUndefined();
    expect(problem.explanation).not.toContain("tentar de novo");
    expect(JSON.stringify(problem)).not.toContain("private");
  });
  it.each([
    ["ESCALA_WORKFORCE_SHIFT_APPROVAL_REQUIRED", "O novo horário precisa de aprovação.", "Peça ao administrador"],
    ["ESCALA_WORKFORCE_DRAFT_STATE_INVALID", "O histórico da equipe precisa de conferência.", "Informe o período ao suporte"],
  ])("explains the next step for %s without prompting a retry", (code, message, guidance) => {
    expect(workforceSyncProblem(new EscalaRequestError(code, 409, "private"))).toMatchObject({
      tone: "warning",
      message: `Planejamento aberto. ${message}`,
      explanation: expect.stringContaining(guidance),
      diagnostic: { operation: "Atualizar somente o necessário", code, status: 409 },
    });
  });
  it("points to the current revision when synchronization finds a concurrent change or a publication", () => {
    for (const code of ["ESCALA_STALE_REVISION", "ESCALA_REOPEN_REQUIRED"]) {
      const problem = workforceSyncProblem(new EscalaRequestError(code, 409, "private"));
      expect(problem).toMatchObject({ tone: "warning", action: "reload", actionLabel: "Conferir revisão atual" });
      expect(problem.message).toContain("Planejamento aberto.");
      expect(problem.explanation).not.toContain("tentar de novo");
    }
  });
  it("preserves session recovery and explains a denied edit without prompting a retry", () => {
    expect(workforceSyncProblem(new EscalaRequestError("AUTH_REQUIRED", 401, "private"))).toMatchObject({
      action: "login",
      actionLabel: "Liberar acesso novamente",
    });
    const forbidden = workforceSyncProblem(new EscalaRequestError(undefined, 403, "private"));
    expect(forbidden).toMatchObject({ tone: "warning", explanation: expect.stringContaining("peça acesso de edição") });
    expect(forbidden.explanation).not.toContain("tentar de novo");
  });
  it("does not call a published continuity dependency a concurrent editing conflict", () => {
    const problem = toEscalaProblem(new EscalaRequestError("ESCALA_DELETE_DEPENDENCY", 409, "raw"));
    expect(problem.message).toContain("continuidade");
    expect(problem.action).not.toBe("reload");
  });
  it("mantém o planejamento e o caminho informados pelo servidor numa exclusão bloqueada", () => {
    const message =
      "Este planejamento é a origem do calendário de outro planejamento: o planejamento rascunho da filial 08 de 01/12/2026 a 31/12/2026. Exclua primeiro esse planejamento derivado.";
    const problem = toEscalaProblem(new EscalaRequestError("ESCALA_DELETE_DEPENDENCY", 409, message));
    expect(problem.explanation).toContain("filial 08 de 01/12/2026 a 31/12/2026");
    expect(problem.explanation).toContain("Nenhum registro foi removido.");
    expect(toEscalaProblem(new EscalaRequestError("ESCALA_DELETE_SOLVE_ACTIVE", 409, "")).explanation).toContain("cancele a geração");
  });
  it("mostra a mensagem do servidor quando a continuidade com o mês publicado vizinho falha", () => {
    const message = "Este planejamento não encaixa com novembro de 2026 já publicado. Matrícula 123 em 02/11/2026: sequência de trabalho acima do limite.";
    for (const code of ["ESCALA_PUBLISHED_CONTINUITY", "ESCALA_PUBLISHED_OVERLAP", "ESCALA_CONTINUITY_SHIFT_LIMIT"]) {
      const problem = toEscalaProblem(
        new EscalaRequestError(code, code === "ESCALA_CONTINUITY_SHIFT_LIMIT" ? 422 : 409, message),
        "Publicando revisão conferida…",
      );
      expect(problem.message).toContain("continuidade");
      expect(problem.explanation).toContain("Matrícula 123 em 02/11/2026");
      expect(problem.explanation).toContain("Nada foi publicado");
      expect(problem.action).not.toBe("reload");
      expect(problem.diagnostic).toMatchObject({ code });
    }
    expect(toEscalaProblem(new EscalaRequestError("ESCALA_PUBLISHED_CONTINUITY", 409, "")).explanation).toContain("mês vizinho");
  });
  it("does not blame the team when the processor returned an independently invalid result", () => {
    const problem = toEscalaProblem(new EscalaRequestError("SOLVER_INVALID_RESPONSE", 503, "raw"));
    expect(problem.action).toBe("generate");
    expect(problem.explanation).toContain("não foi aplicada");
  });
  it("explains a processor size limit without blaming the connection or suggesting data removal", () => {
    const problem = toEscalaProblem(new EscalaRequestError("SOLVER_INPUT_TOO_LARGE", 413, "raw"));
    expect(problem.message).toContain("grande demais");
    expect(problem.explanation).toContain("suporte");
    expect(problem.explanation).toContain("não apague");
    expect(problem.action).toBeUndefined();
  });
  it("keeps API error codes separate from personal or technical response payloads", () => {
    expect(responseCode({ code: "ESCALA_STALE_REVISION", error: "private payload" })).toBe("ESCALA_STALE_REVISION");
    expect(responseCode({ error: { code: "AUTH_REQUIRED" } })).toBe("AUTH_REQUIRED");
    expect(responseCode(null)).toBeUndefined();
    expect(responseCode({ code: 12 })).toBeUndefined();
  });
  it("offers a safe current-revision check instead of overwriting concurrent changes", () => {
    const problem = toEscalaProblem(new EscalaRequestError("ESCALA_STALE_REVISION", 409, "raw"));
    expect(problem.action).toBe("reload");
    expect(problem.explanation).toContain("confirmação");
    expect(problem.message).not.toContain("raw");
  });
  it("does not promise impossibility when the bounded solver returned UNKNOWN", () => {
    const problem = solverProblem("UNKNOWN");
    expect(problem).toMatchObject({ tone: "warning", action: "generate" });
    expect(problem?.explanation).toContain("não significa");
    expect(solverProblem("FEASIBLE")).toBeNull();
    expect(solverProblem("OPTIMAL")).toBeNull();
  });
  it("distingue reparo local esgotado de inviabilidade sob cobertura protegida", () => {
    expect(solverProblem("UNKNOWN", "", [], undefined, { kind: "SEARCH_UNFINISHED", reason: "LOCAL_REPAIR_EXHAUSTED" })).toMatchObject({
      action: "roster",
      explanation: expect.stringContaining("busca geral não foi iniciada"),
    });
    expect(solverProblem("INFEASIBLE", "", [], "MODEL_PROOF", { kind: "PROVEN_INFEASIBLE", scope: "PROTECTED_MODEL" })?.explanation).toContain(
      "proteção de cobertura usada neste cálculo",
    );
  });
  it.each([
    ["PRECHECK", "checagem de entrada ou cobertura"],
    ["MODEL_PROOF", "modelo não tem solução"],
  ] as const)("shows %s only from verified evidence", (evidence, label) => {
    const conflicts = [{ code: "SOLVER_COVERAGE", message: "Synthetic", target: "coverage" as const }];
    const problem = solverProblem("INFEASIBLE", "private worker text", conflicts, evidence);
    expect(problem).toMatchObject({ action: "coverage", conflicts });
    expect(problem?.explanation).toContain(label);
    expect(solverProblem("INFEASIBLE", "private worker text", conflicts)?.explanation).not.toContain(label);
  });
  it.each([
    ["SOLVER_RESPONSE_INCOMPLETE", "incompleta"],
    ["SOLVER_PROTECTED_RECORD_CHANGED", "registro protegido"],
    ["SOLVER_RULES_INVALID", "regras obrigatórias"],
  ])("classifies %s without raw worker text", (code, label) => {
    const problem = toEscalaProblem(new EscalaRequestError(code, 503, "private worker text"));
    expect(problem.message).toContain(label);
    expect(JSON.stringify(problem)).not.toContain("private worker text");
  });
  it("links a genuine coverage conflict to the coverage controls without reducing minima", () => {
    expect(solverProblem("INFEASIBLE", "Cobertura sem horário disponível em 2026-11-02.")).toMatchObject({ tone: "warning", action: "coverage" });
    expect(toEscalaProblem(new EscalaRequestError("ESCALA_SETUP_REQUIRED", 422, "raw"))).toMatchObject({ action: "team" });
  });
  it("explains a rejected coverage comparison without exposing the calculation payload", () => {
    const problem = toEscalaProblem(new EscalaRequestError("ESCALA_FROZEN_COVERAGE_REGRESSION", 422, "private worker text"));
    expect(problem).toMatchObject({ action: "coverage", actionLabel: "Conferir cobertura", tone: "error" });
    expect(problem.message).toContain("cobertura protegida");
    expect(problem.explanation).toContain("grade salva ficou intacta");
    expect(JSON.stringify(problem)).not.toContain("private worker text");
  });
  it("keeps an expired module session recoverable without discarding the draft and hides unknown server detail", () => {
    expect(toEscalaProblem(new EscalaRequestError("AUTH_REQUIRED", 401, "raw"))).toMatchObject({ action: "login" });
    const problem = toEscalaProblem(new EscalaRequestError("OTHER", 500, "credential-secret/private-person"));
    expect(JSON.stringify(problem)).not.toContain("credential-secret");
    expect(JSON.stringify(problem)).not.toContain("private-person");
    expect(problem.explanation).toContain("preservad");
  });
  it("requires reconciliation for an uncertain save without claiming success", () => {
    const problem = toEscalaProblem(new EscalaRequestError("ESCALA_SAVE_UNCERTAIN", 0, "raw"));
    expect(problem.message).toContain("não pôde ser confirmada");
    expect(problem.explanation).toContain("consultaremos a revisão salva");
    expect(problem.explanation).not.toContain("raw");
  });
  it("provides network and rate-limit recovery without inventing a countdown", () => {
    expect(toEscalaProblem(new TypeError("Failed to fetch")).message).toContain("conexão");
    const limited = toEscalaProblem(new EscalaRequestError("RATE_LIMITED", 429, "raw"));
    expect(limited.message).toContain("tentativas");
    expect(limited.explanation).not.toMatch(/\d+ segundos/);
  });
});

describe("sugestão automática de folgas de um mês novo", () => {
  it("vira um aviso da pessoa sem horário compatível, sem tratar o mês criado como erro", () => {
    const clock = { employeeId: "p1", registration: "5545", requiredMinutes: [504], availableMinutes: [440], fixedWeekend: false };
    const blocking = toEscalaProblem(
      new EscalaRequestError("ESCALA_REST_ONLY_CLOCK_REQUIRED", 422, "x", undefined, undefined, clock),
      "Abrindo o planejamento da filial…",
    );
    expect(blocking.tone).toBe("error");
    const pending = pendingAutomaticClock(blocking);
    expect(pending).toMatchObject({ tone: "warning", message: "O planejamento foi criado, mas as folgas ainda não foram sugeridas." });
    expect(pending?.explanation).toContain("matrícula 5545");
    expect(pending?.explanation).toContain("08:24");
    expect(pending?.explanation).toContain("07:20");
    expect(pendingAutomaticClock(toEscalaProblem(new EscalaRequestError("SOLVER_TIMED_OUT", 504, "x")))).toBeUndefined();
  });
  it("lista no aviso todas as pessoas com a mesma falta de horário", () => {
    const clock = {
      employeeId: "p1",
      registration: "2714",
      requiredMinutes: [504],
      availableMinutes: [480],
      fixedWeekend: false,
      others: [
        { registration: "1033", requiredMinutes: [504], availableMinutes: [480] },
        { registration: "0647", requiredMinutes: [504], availableMinutes: [] },
      ],
    };
    const pending = pendingAutomaticClock(
      toEscalaProblem(new EscalaRequestError("ESCALA_REST_ONLY_CLOCK_REQUIRED", 422, "x", undefined, undefined, clock), "Abrindo o planejamento da filial…"),
    );
    expect(pending?.explanation).toContain("2714");
    expect(pending?.explanation).toContain("1033 (exige 08:24, cadastrado 08:00)");
    expect(pending?.explanation).toContain("0647 (exige 08:24, cadastrado nenhum)");
    expect(pending?.explanation).toContain("dessas pessoas");
  });
});
