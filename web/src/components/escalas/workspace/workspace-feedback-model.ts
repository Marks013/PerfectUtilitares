import type { EscalaGenerationConflict, EscalaSolveResult, EscalaWorkspace } from "@/lib/escalas/types";
import { escalaDuration } from "@/lib/escalas/dates";
import { retryAfterInstruction } from "@/lib/api/retry-after";
import type { WorkforceConflictContext } from "@/lib/escalas/workforce/workforce-conflict";
import type { RestOnlyClockContext } from "@/lib/escalas/rest/rest-only-clock-error";
import { WEEKLY_CONTINUITY_CONFLICT } from "@/lib/escalas/generation/weekly-continuity-feedback";
import type { SaveState } from "../plan/save-state";
import { shouldShowReviewIssue } from "../review/validation-guidance";
import type { GeneratedProposal } from "./generated-proposal";

export type EscalaRecoveryAction = "team" | "coverage" | "rules" | "reload" | "generate" | "login" | "roster" | "select-plan";
export type EscalaProblem = {
  message: string;
  explanation: string;
  tone: "error" | "warning";
  action?: EscalaRecoveryAction;
  actionLabel?: string;
  conflicts?: EscalaGenerationConflict[];
  outcome?: "not-generated";
  diagnostic?: {
    operation: string;
    code?: string;
    status?: number;
    stage?: string;
    workforce?: WorkforceConflictContext;
    restOnlyClock?: RestOnlyClockContext;
  };
};

/** The month stays saved; only this person's clock keeps the automatic folga suggestion from running. */
export function pendingAutomaticClock(problem: EscalaProblem): EscalaProblem | undefined {
  if (problem.diagnostic?.code !== "ESCALA_REST_ONLY_CLOCK_REQUIRED") return undefined;
  const clock = problem.diagnostic.restOnlyClock;
  const required = clock?.requiredMinutes.map(escalaDuration).join(" ou ");
  const available = clock?.availableMinutes.length ? clock.availableMinutes.map(escalaDuration).join(", ") : "nenhum";
  const others = clock?.others?.length
    ? ` Também sem horário compatível: ${clock.others
        .slice(0, 12)
        .map(
          item =>
            `${item.registration} (exige ${item.requiredMinutes.map(escalaDuration).join(" ou ")}, cadastrado ${item.availableMinutes.map(escalaDuration).join(", ") || "nenhum"})`,
        )
        .join("; ")}${clock.others.length > 12 ? ` e mais ${clock.others.length - 12}` : ""}.`
    : "";
  const who = clock ? ` da matrícula ${clock.registration}` : "";
  return {
    ...problem,
    tone: "warning",
    message: "O planejamento foi criado, mas as folgas ainda não foram sugeridas.",
    explanation:
      `Falta um horário compatível${who}${required ? `: a jornada diária exige ${required} e os horários cadastrados somam ${available}` : ""}.${others} ` +
      `O mês já está salvo com os dados do anterior. Confira o horário ${clock?.others?.length ? "dessas pessoas" : "dessa pessoa"} em Equipe e gere as folgas depois.`,
  };
}

export const WORKFORCE_UPDATE_REQUIRES_ACCESS = "Peça a alguém com permissão para atualizar a equipe deste rascunho.";
export const DRAFT_SAVE_REQUIRES_ACCESS =
  "Seu acesso não permite salvar estas alterações. Descarte as alterações locais para voltar à última revisão salva ou peça acesso de edição.";

export function reportSaveBlockReason({
  saveState,
  busy,
  dirty,
  recovery,
  canSaveDraft,
}: {
  saveState: SaveState;
  busy: boolean;
  dirty: boolean;
  recovery: boolean;
  canSaveDraft: boolean;
}): string | undefined {
  if (busy || saveState === "saving") return "Aguarde a operação atual terminar.";
  if (recovery) return "Escolha se quer restaurar o rascunho deste navegador ou manter a revisão salva antes de gerar o PDF.";
  if (saveState === "conflict") return "Confira a revisão atual e resolva o conflito antes de gerar o PDF.";
  if (dirty && !canSaveDraft) return DRAFT_SAVE_REQUIRES_ACCESS;
  if (saveState === "invalid") return "Corrija os campos indicados e salve o rascunho antes de gerar o PDF.";
  if (saveState === "error")
    return canSaveDraft
      ? "O rascunho não foi salvo. Use “Tentar salvar” em Montar escala antes de gerar o PDF."
      : "O rascunho não foi salvo. Peça a alguém com permissão para salvá-lo antes de gerar o PDF.";
  if (saveState === "pending") return "Aguarde a confirmação do salvamento.";
  if (dirty) return "Salve as alterações do rascunho antes de gerar o PDF.";
}

export function generationBlockReason(
  workspace: EscalaWorkspace | null,
  options: {
    sessionLocked: boolean;
    revoked: boolean;
    allowed: boolean;
    busy: boolean;
    pending: boolean;
    unsavableEdit: boolean;
  },
): string | null {
  if (!workspace) return null;
  if (workspace.status !== "DRAFT") return "Reabra a escala como rascunho para gerar uma proposta.";
  if (options.sessionLocked) return "Entre novamente para gerar uma proposta.";
  if (options.revoked) return "A configuração deste rascunho foi revogada. Solicite à administração uma configuração vigente.";
  if (!options.allowed) return "Seu acesso não permite gerar propostas nesta filial.";
  if (options.busy) return "Aguarde a operação atual terminar.";
  if (options.pending) return "Resolva as alterações pendentes antes de gerar.";
  if (workspace.workforce?.needsSync) return "Use “Atualizar somente o necessário” neste rascunho antes de gerar uma proposta.";
  return options.unsavableEdit ? "Há alterações locais que seu acesso não permite salvar. Confira a última revisão salva antes de gerar." : null;
}

/** Keep structured API context without exposing response bodies or stack traces in the workspace. */
export class EscalaRequestError extends Error {
  constructor(
    public readonly code: string | undefined,
    public readonly status: number,
    message: string,
    public readonly retryAfterSeconds?: number,
    public readonly workforceConflict?: WorkforceConflictContext,
    public readonly restOnlyClock?: RestOnlyClockContext,
  ) {
    super(message);
    this.name = "EscalaRequestError";
  }
}
export function responseCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const data = body as { code?: unknown; error?: { code?: unknown } | string };
  const code = data.code ?? (typeof data.error === "object" ? data.error?.code : undefined);
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,119}$/.test(code) ? code : undefined;
}

export function invalidatesCandidate(cause: unknown): boolean {
  return (
    cause instanceof EscalaRequestError &&
    ([401, 403, 404, 409].includes(cause.status) ||
      cause.code === "ESCALA_COMPARISON_REFERENCE_INVALID" ||
      cause.code?.startsWith("ESCALA_CONFIG_") === true ||
      cause.code?.startsWith("ESCALA_PROPOSAL_") === true ||
      cause.code === "ESCALA_ACCESS_REQUIRED")
  );
}

export function toEscalaProblem(cause: unknown, operation = "Ação no planejamento"): EscalaProblem {
  const code = cause instanceof EscalaRequestError ? cause.code : undefined;
  const status = cause instanceof EscalaRequestError ? cause.status : 0;
  const diagnostic = { operation, code, status: status > 0 ? status : undefined };
  const problem = (message: string, explanation: string, action?: EscalaRecoveryAction, actionLabel?: string): EscalaProblem => ({
    message,
    explanation,
    tone: "error",
    diagnostic,
    ...(action ? { action, actionLabel } : {}),
  });
  if (status === 401 || code === "AUTH_REQUIRED" || code === "UNAUTHORIZED")
    return problem(
      "Sua sessão terminou.",
      "Entre novamente nesta página. O rascunho permanece preservado e a revisão salva será conferida antes de retomar.",
      "login",
      "Liberar acesso novamente",
    );
  if (code === "ESCALA_CONFIG_APPROVAL_REQUIRED" || code === "ESCALA_CONFIG_REVOKED")
    return problem(
      code === "ESCALA_CONFIG_REVOKED" ? "A configuração desta filial foi revogada." : "Este período precisa de uma configuração aprovada.",
      "Seus dados foram preservados. Peça ao administrador para aprovar a configuração e vincular este planejamento à versão válida. Depois confira o período antes de continuar.",
    );
  if (code === "ESCALA_DUPLICATE_REGISTRATION")
    return problem(
      "Esta matrícula já está cadastrada.",
      "Confira a matrícula informada ou localize a pessoa na equipe para revisar o cadastro.",
      "team",
      "Conferir equipe",
    );
  if (code === "ESCALA_ALREADY_EXISTS")
    return problem(
      "Já existe um planejamento para esta filial e período.",
      "Selecione a filial, o ano e o mês para abrir a revisão salva.",
      "select-plan",
      "Selecionar planejamento existente",
    );
  if (code === "ESCALA_EMPLOYEE_REMOVAL_PROTECTED")
    return problem(
      "A remoção afetaria um dia protegido.",
      "Confira os dias bloqueados, os afastamentos e as escalas publicadas deste colaborador. A equipe foi preservada.",
      "team",
      "Conferir equipe",
    );
  if (code === "ESCALA_IMPORTED_TEAM_INVALID" || code === "ESCALA_IMPORTED_TEAM_SEED_CONFLICT")
    return problem(
      "A equipe da última importação precisa de conferência.",
      "Peça ao administrador para revisar a importação e a configuração aprovada deste período. Nenhum planejamento foi criado.",
    );
  if (code === "ESCALA_PROPOSAL_INVALID")
    return problem(
      "Esta proposta não pode mais ser aplicada.",
      "A revisão, a configuração ou o acesso mudou, ou a proposta expirou. Sua grade salva foi preservada. Gere uma nova proposta para conferir.",
      "generate",
      "Gerar nova proposta",
    );
  if (code === "ESCALA_SAVE_UNCERTAIN")
    return problem(
      "A gravação ainda não pôde ser confirmada.",
      "O rascunho foi preservado. Reconecte e use Tentar salvar; primeiro consultaremos a revisão salva, sem repetir uma gravação às cegas.",
    );
  if (code === "ESCALA_ABSENCE_IMPORT_PROTECTED")
    return problem("O operador só pode excluir lançamentos manuais.", "Peça ao administrador para conferir os afastamentos importados ou legados.");
  if (status === 403)
    return problem("Esta ação não está disponível para sua conta.", "Os dados foram preservados. Confira sua sessão ou peça acesso de edição a esta filial.");
  if (code?.startsWith("ESCALA_DELETE_") || code === "ESCALA_TRAINING_PROTECTED") {
    // The server names the planning that holds the deletion and the way out; keep it instead of a generic text.
    const detail = cause instanceof EscalaRequestError && cause.message.trim() ? cause.message.trim() : "";
    const titles: Record<string, string> = {
      ESCALA_DELETE_DEPENDENCY: "A continuidade ou o histórico impede esta exclusão.",
      ESCALA_DELETE_HOLIDAY_HOURS: "Há horas de feriado registradas neste planejamento.",
      ESCALA_DELETE_SOLVE_ACTIVE: "Há um cálculo em andamento neste planejamento.",
      ESCALA_TRAINING_PROTECTED: "Este planejamento participa de uma realocação.",
    };
    const fallback: Record<string, string> = {
      ESCALA_DELETE_DEPENDENCY: "Confira o calendário, os dias compartilhados, as realocações e as aprovações vinculadas a este planejamento.",
      ESCALA_DELETE_HOLIDAY_HOURS: "Confira os lançamentos de feriado antes de excluir.",
      ESCALA_DELETE_SOLVE_ACTIVE: "Aguarde o fim do cálculo ou cancele a geração antes de excluir.",
      ESCALA_TRAINING_PROTECTED: "Desfaça a realocação em Base de pessoal antes de excluir.",
    };
    if (code in titles) return problem(titles[code], `${detail || fallback[code]} Nenhum registro foi removido.`);
  }
  if (code === "ESCALA_PUBLISHED_CONTINUITY" || code === "ESCALA_PUBLISHED_OVERLAP" || code === "ESCALA_CONTINUITY_SHIFT_LIMIT") {
    // The server names the neighbor month, the registrations, the days and the fix; a generic text would hide all of it.
    const detail = cause instanceof EscalaRequestError && cause.message.trim() ? cause.message.trim() : "";
    return problem(
      "A continuidade com a escala publicada vizinha precisa de ajuste.",
      `${detail || "Confira os dias do rascunho que encostam no mês vizinho já publicado."} Nada foi publicado e o rascunho foi preservado.`,
    );
  }
  if (code === "ESCALA_STALE_REVISION" || (status === 409 && !code))
    return problem(
      "Este planejamento foi atualizado em outra aba.",
      "Confira a revisão mais recente. Suas alterações locais só serão descartadas após sua confirmação.",
      "reload",
      "Conferir revisão atual",
    );
  if (code === "ESCALA_ABSENCE_PERIOD" || code === "ESCALA_ABSENCE_EMPLOYEE")
    return problem(
      "Confira o colaborador e as datas do afastamento.",
      "Informe um período válido dentro das datas visíveis do rascunho. Para incluir um afastamento, o colaborador precisa estar ativo nesse período.",
    );
  if (code === "ESCALA_ABSENCE_CONFLICT")
    return problem("O período inclui dias protegidos.", "Confira os dias fixados e os feriados fechados da escala. Nenhum dia foi alterado.");
  if (code === "ESCALA_ABSENCE_DRAFT_REQUIRED")
    return problem("Esta escala já foi publicada.", "Selecione um rascunho para lançar ou excluir afastamentos. A escala publicada foi preservada.");
  if (code === "ESCALA_REDUCED_CLOCK_REFRESH_REQUIRED")
    return problem(
      "O horário reduzido da equipe foi atualizado.",
      "A grade salva foi preservada. Em “O que gerar?”, escolha a opção que inclui folgas e horários. Se a opção estiver bloqueada, peça ajuda à administração da filial.",
    );
  if (code === "ESCALA_CLOCK_SUGGESTION_DISABLED")
    return problem(
      "Na jornada de 42 horas a sugestão de horários está desativada.",
      "Em “O que gerar?”, escolha “Só folgas”. A geração sugere as folgas e mantém os horários cadastrados. Se a opção estiver bloqueada, peça ajuda à administração da filial.",
    );
  if (code === "ESCALA_IMPORTED_CLOCKS_ACTIVE")
    return problem(
      "Os horários da Base Global já correspondem à jornada.",
      "Escolha a geração de folgas para usar os horários da Base Global e os horários padrão definidos na equipe. Se a opção estiver bloqueada, peça ajuda à administração da filial.",
    );
  if (code === "ESCALA_REST_ONLY_CLOCK_REQUIRED") {
    const clock = cause instanceof EscalaRequestError ? cause.restOnlyClock : undefined;
    return {
      ...problem(
        "Falta um horário compatível para gerar só folgas.",
        "A sugestão de folgas mantém os horários existentes. Confira a jornada e o horário da equipe ou peça ajuda à administração da filial. A escala salva foi preservada.",
        "team",
        "Conferir horários da equipe",
      ),
      diagnostic: { ...diagnostic, restOnlyClock: clock },
    };
  }
  if (code === "ESCALA_REST_ONLY_CONFIRMED_CLOCK_CONFLICT")
    return problem(
      "Um horário confirmado da equipe precisa de ajuste.",
      "Confira o horário em Equipe e revise a duração do trabalho, os intervalos e o fechamento da filial. Se precisar de acesso para corrigir, peça ajuda à administração da filial. A escala salva foi preservada.",
      "team",
      "Conferir horários da equipe",
    );
  if (code === "ESCALA_IMPORTED_CLOCK_CONFLICT")
    return problem(
      "O horário da equipe precisa de conferência.",
      cause instanceof EscalaRequestError && cause.message
        ? cause.message
        : "Confira o FPRE136, o horário padrão da equipe e as regras da filial antes de gerar.",
    );
  if (
    code === "ESCALA_SETUP_REQUIRED" ||
    code === "ESCALA_INVALID_INPUT" ||
    code === "ESCALA_IMPORT_CONTENT" ||
    code === "ESCALA_IMPORT_FILE" ||
    code === "ESCALA_IMPORT_TYPE"
  )
    return problem(
      "Há dados da equipe que precisam de conferência.",
      "Confira o arquivo, os colaboradores incluídos e os horários informados. Os registros atuais não foram apagados.",
      "team",
      "Conferir equipe",
    );
  if (code === "ESCALA_DAILY_LIMIT" || code === "ESCALA_SHIFT_CONFLICT" || code === "ESCALA_REFERENCE_REVIEW_REQUIRED" || code === "ESCALA_SHIFT_OPTIONS_LIMIT")
    return problem(
      "Um horário ou bloqueio precisa de conferência.",
      cause instanceof EscalaRequestError && cause.code === "ESCALA_REFERENCE_REVIEW_REQUIRED"
        ? cause.message
        : "Confira os horários e dias bloqueados da equipe. A proposta anterior foi preservada; não é necessário refazer a importação.",
      "team",
      "Conferir horários e bloqueios",
    );
  if (code === "ESCALA_MIXED_42_SHIFT_REQUIRED" && cause instanceof EscalaRequestError)
    return problem("Não foi possível montar o horário de 9h.", cause.message, "team", "Conferir horários");
  if (
    code === "ESCALA_DAILY_EXTENSION_REQUIRED" ||
    code === "ESCALA_CERTIFICATE_REQUIRED" ||
    code === "ESCALA_HOLIDAY_POLICY_REQUIRED" ||
    code?.startsWith("ESCALA_CCT_")
  )
    return problem(
      "Existe uma regra especial pendente de conferência.",
      "Confira a condição indicada antes da aplicação real. Não marque uma autorização que não existe; os dados da proposta foram preservados.",
      "rules",
      "Conferir condição especial",
    );
  if (code === "SOLVER_RESPONSE_INCOMPLETE")
    return problem(
      "O cálculo retornou uma proposta incompleta.",
      "A proposta não cobre todos os dias exigidos e não foi aplicada. Gere novamente; a escala salva foi preservada.",
      "generate",
      "Gerar novamente",
    );
  if (code === "SOLVER_PROTECTED_RECORD_CHANGED")
    return problem(
      "A proposta alterava um registro protegido.",
      "A proposta foi recusada. Ausências, horários e bloqueios salvos foram preservados. Se repetir, informe ao suporte.",
    );
  if (code === "SOLVER_RULES_INVALID")
    return problem(
      "A proposta não atende às regras obrigatórias.",
      "A proposta foi recusada e a escala salva foi mantida. Confira a regra indicada ou informe ao suporte.",
      "rules",
      "Conferir regras",
    );
  if (code === "ESCALA_FROZEN_COVERAGE_REGRESSION")
    return problem(
      "Não foi possível confirmar que a proposta mantém a cobertura protegida.",
      "A grade salva ficou intacta. Confira a cobertura por setor e horário antes de tentar outra proposta. Nenhum mínimo, bloqueio ou afastamento foi alterado.",
      "coverage",
      "Conferir cobertura",
    );
  if (code === "ESCALA_CIVIL_MONTH_REQUIRED")
    return problem(
      "Esta escala inclui dias de outro mês.",
      "Use Criar rascunho só deste mês, ou peça ao administrador para converter o rascunho. A escala original foi preservada.",
    );
  if (code === "ESCALA_OPERATION_CHANGED")
    return problem(
      "O estado deste cálculo mudou.",
      "Confira a revisão atual antes de iniciar uma nova proposta. A escala salva foi preservada.",
      "reload",
      "Conferir revisão atual",
    );
  if (code === "SOLVER_TIMED_OUT")
    return problem("O prazo deste cálculo terminou.", "A escala salva foi preservada. Gere novamente quando estiver pronto.", "generate", "Gerar novamente");
  if (code === "SOLVER_INVALID_RESPONSE")
    return problem(
      "O cálculo não passou pela conferência de segurança.",
      "A resposta recebida não foi aplicada. Tente gerar novamente; se o problema continuar, informe ao suporte. Sua proposta anterior foi preservada.",
      "generate",
      "Gerar novamente",
    );
  if (code === "SOLVER_INPUT_TOO_LARGE")
    return problem(
      "Este planejamento ficou grande demais para o cálculo.",
      "Sua escala salva e o rascunho foram preservados. Informe o problema ao suporte para revisar o tamanho do envio; não apague colaboradores, ausências ou históricos para tentar novamente.",
    );
  if (code === "SOLVER_BUSY")
    return problem(
      "Já existe uma análise em andamento.",
      "Aguarde a análise terminar antes de gerar novamente. Sua equipe e suas alterações foram preservadas.",
      "generate",
      "Gerar novamente",
    );
  if (status === 429 && cause instanceof EscalaRequestError)
    return problem(
      "Foram feitas muitas tentativas em pouco tempo.",
      `${retryAfterInstruction(cause.retryAfterSeconds)} Não é necessário recarregar a página ou importar a equipe outra vez.`,
    );
  if (code === "SOLVER_UNAVAILABLE")
    return problem(
      "O serviço de cálculo não respondeu.",
      "Tente gerar novamente em alguns instantes. Sua equipe e a proposta anterior foram preservadas.",
      "generate",
      "Gerar novamente",
    );
  if (code === "ESCALA_UNSAVED_CHANGES")
    return problem(
      "Salve ou descarte a proposta atual antes de criar outra escala.",
      "Suas alterações ainda não fazem parte de uma revisão salva. Use Salvar revisão para mantê-las.",
    );
  if (cause instanceof TypeError)
    return problem(
      "A conexão com o servidor falhou.",
      "Confira sua conexão e tente a mesma ação novamente. Mantenha esta página aberta para preservar as alterações locais.",
    );
  if (code === "INVALID_RESPONSE")
    return problem(
      "O servidor não concluiu a resposta corretamente.",
      "Tente a mesma ação novamente. Seus dados continuam nesta página; não refaça a importação.",
    );
  return problem(
    "Não foi possível concluir esta ação.",
    "Sua equipe e suas alterações locais foram preservadas. Tente a mesma ação novamente; se continuar, informe o problema ao suporte.",
  );
}

export function workforceSyncProblem(cause: unknown, phase?: "preview" | "apply"): EscalaProblem {
  const problem = toEscalaProblem(cause, "Atualizar somente o necessário");
  const request = cause instanceof EscalaRequestError ? cause : undefined;
  if (problem.diagnostic && phase) {
    problem.diagnostic.stage = phase === "preview" ? "Conferência antes de aplicar" : "Conferência da revisão ao aplicar";
  }
  if (problem.action === "login") return problem;
  if (request?.code === "ESCALA_WORKFORCE_PREVIEW_STALE") {
    return {
      ...problem,
      tone: "warning",
      message: "As informações mudaram após a prévia.",
      explanation: "Confira a revisão atual e abra uma nova prévia. Esta tentativa não alterou a escala salva.",
      action: "reload",
      actionLabel: "Conferir revisão atual",
    };
  }
  if (
    request?.code === "ESCALA_CONFIG_REVOKED" ||
    request?.code === "ESCALA_CONFIG_APPROVAL_REQUIRED" ||
    problem.action === "reload" ||
    request?.status === 403
  ) {
    return { ...problem, tone: "warning", message: `Planejamento aberto. ${problem.message}` };
  }
  if (request?.code === "ESCALA_REOPEN_REQUIRED") {
    return {
      ...problem,
      tone: "warning",
      message: "Planejamento aberto. A revisão atual está publicada.",
      explanation: "Confira a revisão atual. Uma pessoa autorizada precisa reabrir a publicação para atualizar a equipe.",
      action: "reload",
      actionLabel: "Conferir revisão atual",
    };
  }
  if (request?.code === "ESCALA_WORKFORCE_SHIFT_APPROVAL_REQUIRED") {
    return {
      ...problem,
      tone: "warning",
      message: "Planejamento aberto. O novo horário precisa de aprovação.",
      explanation: "A revisão salva está disponível. Peça ao administrador para conferir o horário padrão da equipe e a configuração aprovada deste período.",
    };
  }
  if (request?.code === "ESCALA_WORKFORCE_DRAFT_STATE_INVALID") {
    return {
      ...problem,
      tone: "warning",
      message: "Planejamento aberto. O histórico da equipe precisa de conferência.",
      explanation:
        "A revisão salva está disponível. Informe o período ao suporte para que a origem dos afastamentos e vínculos seja conferida antes de atualizar a equipe.",
    };
  }
  if (request?.code === "ESCALA_WORKFORCE_DRAFT_CONFLICT") {
    const manualClock = request.workforceConflict?.reason === "MANUAL_SHIFT_CONFLICT";
    return {
      tone: "warning",
      message: manualClock ? "Um horário manual precisa de conferência." : "Planejamento aberto. A equipe precisa de conferência.",
      explanation: manualClock
        ? "O horário manual continua salvo. Confira as marcações deste período e o horário padrão na Base Global. Depois de corrigir o cadastro, abra uma nova prévia."
        : "A revisão salva está disponível. O cadastro atual tem uma diferença que afeta registros da escala. Confira a equipe com o administrador da filial antes de gerar uma nova proposta.",
      action: "team",
      actionLabel: manualClock ? "Conferir horário do colaborador" : "Conferir equipe da filial",
      diagnostic: problem.diagnostic && { ...problem.diagnostic, ...(request.workforceConflict ? { workforce: request.workforceConflict } : {}) },
    };
  }
  const retry = request?.status === 429 ? `${retryAfterInstruction(request.retryAfterSeconds)} ` : "";
  return {
    tone: "warning",
    message: "Planejamento aberto. A equipe ainda precisa ser atualizada.",
    explanation: `A revisão salva está disponível para consulta. ${retry}Use “Atualizar somente o necessário” para tentar de novo. Se o aviso continuar, peça ao administrador para conferir a base da filial.`,
    diagnostic: problem.diagnostic,
  };
}

export function generationSuccessNotice(result: GeneratedProposal, canApply: boolean) {
  const preview = "Confira a proposta. Para aplicar ou salvar alterações, peça ajuda a uma pessoa autorizada nesta filial.";
  const comparison =
    result.result.outcome?.kind === "REFERENCE_RETAINED" || result.comparison?.selection === "REFERENCE_RETAINED"
      ? "A proposta anterior foi mantida para preservar a cobertura."
      : result.comparison?.admission === "EXPIRED"
        ? "A comparação anterior expirou. Uma nova proposta foi calculada."
        : result.comparison && ["SCENARIO_CHANGED", "INCOMPATIBLE"].includes(result.comparison.admission)
          ? "A comparação anterior não pôde ser usada neste cenário."
          : "";
  const warning = result.validation.issues.some(shouldShowReviewIssue) ? "Proposta concluída com avisos." : "";
  return comparison
    ? [warning, comparison, canApply ? "Confira antes de aplicar." : preview].filter(Boolean).join(" ")
    : `${warning || "Proposta concluída."} ${canApply ? "Confira e aplique à escala." : preview}`;
}

export function solverProblem(
  status: string,
  message = "",
  conflicts: EscalaGenerationConflict[] = [],
  evidence?: EscalaSolveResult["rejectionEvidence"],
  outcome?: EscalaSolveResult["outcome"],
): EscalaProblem | null {
  const problem = interpretSolverProblem(status, message, conflicts, evidence, outcome);
  if (!problem) return null;
  return {
    ...problem,
    diagnostic: {
      operation: "Calcular proposta da filial",
      code: status,
      stage: evidence === "PRECHECK" ? "Conferência de entrada" : evidence === "MODEL_PROOF" ? "Busca no modelo de escalas" : "Retorno da análise",
    },
  };
}

function interpretSolverProblem(
  status: string,
  message: string,
  conflicts: EscalaGenerationConflict[],
  evidence?: EscalaSolveResult["rejectionEvidence"],
  outcome?: EscalaSolveResult["outcome"],
): EscalaProblem | null {
  if (status === "OPTIMAL" || status === "FEASIBLE") return null;
  if (outcome?.kind === "SEARCH_UNFINISHED" && outcome.reason === "LOCAL_REPAIR_EXHAUSTED")
    return {
      outcome: "not-generated",
      tone: "warning",
      message: "O reparo local não encontrou uma proposta válida.",
      explanation: "A busca geral não foi iniciada. Confira as folgas e os bloqueios sem alterar a grade salva.",
      action: "roster",
      actionLabel: "Conferir dias na escala",
    };
  if (status === "UNKNOWN")
    return {
      outcome: "not-generated",
      tone: "warning",
      message: "O cálculo terminou sem uma proposta no tempo disponível.",
      explanation: "Isso não significa que a escala seja impossível. Tente gerar novamente; se repetir, confira os horários e bloqueios da equipe.",
      action: "generate",
      actionLabel: "Gerar novamente",
    };
  if (status === "INFEASIBLE") {
    const stage =
      evidence === "PRECHECK"
        ? "A checagem de entrada ou cobertura impediu o início da busca."
        : outcome?.kind === "PROVEN_INFEASIBLE" && outcome.scope === "PROTECTED_MODEL"
          ? "A busca demonstrou que não há alternativa com a proteção de cobertura usada neste cálculo."
          : evidence === "MODEL_PROOF"
            ? "A busca demonstrou que o modelo não tem solução com as condições atuais."
            : undefined;
    if (conflicts.length) {
      const continuity = conflicts.some(conflict => conflict.code === WEEKLY_CONTINUITY_CONFLICT);
      return {
        outcome: "not-generated",
        tone: "warning",
        message: continuity ? "Confira as semanas que cruzam a virada do mês." : "Há condições específicas que impedem esta proposta.",
        explanation: [
          stage,
          continuity
            ? "A conferência da grade encontrou as divergências abaixo. Abra cada caso para ver a pessoa e a data. A escala do outro mês não foi alterada."
            : "Confira os motivos abaixo. Nenhuma ausência, dia bloqueado ou exigência de cobertura foi alterada automaticamente.",
        ]
          .filter(Boolean)
          .join(" "),
        conflicts,
        action: conflicts[0].target,
        actionLabel: recoveryActionLabel(conflicts[0].target),
      };
    }
    const coverage = message.startsWith("Cobertura sem horário disponível");
    return {
      outcome: "not-generated",
      tone: "warning",
      message: "As condições atuais não permitem montar uma proposta.",
      explanation: [
        stage,
        coverage
          ? "Confira os horários disponíveis para a cobertura exigida."
          : "Abra a conferência dos dados; nenhum bloqueio, ausência ou mínimo foi alterado.",
      ]
        .filter(Boolean)
        .join(" "),
      action: coverage ? "coverage" : "team",
      actionLabel: coverage ? "Conferir cobertura" : "Conferir equipe e restrições",
    };
  }
  return {
    tone: "error",
    message: "O cálculo encontrou um dado que não conseguiu processar.",
    explanation: "Confira os horários informados e tente gerar novamente. Se continuar, informe o problema ao suporte; a proposta anterior foi preservada.",
    action: "team",
    actionLabel: "Conferir horários",
  };
}

export function recoveryActionLabel(action: EscalaRecoveryAction): string {
  return action === "coverage"
    ? "Conferir cobertura"
    : action === "roster"
      ? "Conferir dias na escala"
      : action === "rules"
        ? "Conferir regra indicada"
        : "Conferir equipe e restrições";
}
