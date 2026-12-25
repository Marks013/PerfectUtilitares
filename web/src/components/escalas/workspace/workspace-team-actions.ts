import type { EscalaClockOrigin, EscalaMonthlyInheritance, EscalaEmployeeEnrollment, EscalaOperationalCommand } from "@/lib/escalas/access/access-contracts";
import type { EscalaPeriodMode } from "@/lib/escalas/calendar/planning-calendar";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import type { ClosedHolidayRestCommand } from "@/lib/escalas/holidays/holiday-rest-approval";
import { operationalCommand } from "./operational-client";
import { requestWorkspaceJson } from "./workspace-client";

function notInheritedSuffix({ notInherited }: EscalaMonthlyInheritance) {
  if (!notInherited?.length) return "";
  const shown = notInherited
    .slice(0, 6)
    .map(person => `${person.name} (${person.registration})`)
    .join(", ");
  const more = notInherited.length > 6 ? ` e mais ${notInherited.length - 6}` : "";
  return ` ${notInherited.length === 1 ? "1 pessoa ficou" : `${notInherited.length} pessoas ficaram`} sem o horário do mês anterior e precisa(m) de escolha manual: ${shown}${more}.`;
}

function inheritedDraftNotice(inheritance: EscalaMonthlyInheritance) {
  return `${inheritedDraftReason(inheritance)}${notInheritedSuffix(inheritance)}`;
}

function inheritedDraftReason({ reviewReason, retryAfterSeconds }: EscalaMonthlyInheritance) {
  switch (reviewReason) {
    case "UNPUBLISHED":
      return "Rascunho criado. O mês anterior não foi publicado. Confira as referências antes de gerar a proposta.";
    case "ACCESS":
      return "Rascunho criado. Peça ao administrador acesso para gerar, aplicar e salvar a proposta nesta filial.";
    case "HOURS_ONLY":
      return "Rascunho criado no modo de horários. Confira as folgas da grade antes de calcular os horários.";
    case "RATE_LIMIT":
      return `Rascunho salvo. Aguarde${retryAfterSeconds ? ` ${retryAfterSeconds} s` : " um pouco"} e gere a proposta neste mesmo planejamento.`;
    case "CONFLICT":
      return "Rascunho salvo. Confira os impedimentos da equipe e a continuidade das semanas antes de gerar a proposta.";
    case "INCOMPLETE":
      return "Rascunho salvo. O cálculo não encontrou uma grade pronta. Confira a equipe e as marcações antes de tentar novamente.";
    case "INTERRUPTED":
    case "TECHNICAL":
      return "O cálculo foi interrompido. Reabra o planejamento salvo e tente gerar a proposta novamente.";
    default:
      return "As referências disponíveis do mês anterior foram incluídas. Confira o rascunho e gere a grade para completar o planejamento.";
  }
}

type Revision = Pick<EscalaWorkspace, "id" | "revision">;
type TeamCommand =
  | ({ action: "ADD_EMPLOYEE" } & Required<EscalaEmployeeEnrollment>)
  | Pick<Extract<EscalaOperationalCommand, { action: "REMOVE_EMPLOYEE" }>, "action" | "employeeId">;
export type AbsenceCommand = import("@/lib/escalas/access/access-contracts").EscalaAbsenceCommand;
export type CreateMonthOptions = { periodMode?: EscalaPeriodMode; branchName?: string; approvedPolicyVersionId?: string; clockOrigin?: EscalaClockOrigin };
export type CreateMonth = (branchCode: string, month: string, options?: CreateMonthOptions) => void;

export function workspaceTeamActions({
  workspaceId,
  canCreate,
  canChangeTeam,
  absenceTarget,
  shiftTarget,
  rebaseTarget,
  holidayRestTarget,
  post,
  run,
  flushDraft,
  acceptWorkspace,
  acceptOpenedWorkspace,
  setNotice,
}: {
  workspaceId?: string;
  canCreate: boolean;
  canChangeTeam: boolean;
  absenceTarget?: () => Revision | null;
  shiftTarget?: () => EscalaWorkspace | null;
  rebaseTarget?: () => Revision | null;
  holidayRestTarget?: () => EscalaWorkspace | null;
  post?: (command: Record<string, unknown>, signal: AbortSignal) => Promise<EscalaWorkspace>;
  run: (label: string, operation: (signal: AbortSignal, isCurrent: () => boolean) => Promise<void>) => Promise<void>;
  flushDraft: () => Promise<Revision | null>;
  acceptWorkspace: (value: EscalaWorkspace) => void;
  acceptOpenedWorkspace: (value: EscalaWorkspace, signal: AbortSignal, isCurrent: () => boolean, applySuggestion?: boolean) => Promise<boolean>;
  setNotice: (message: string) => void;
}) {
  function createApproved(approvedPolicyVersionId: string) {
    if (!canCreate) return;
    void run("Criando planejamento com a configuração aprovada…", async (signal, isCurrent) => {
      const saved = await operationalCommand({ action: "CREATE_APPROVED", approvedPolicyVersionId }, signal);
      if (!isCurrent()) return;
      acceptWorkspace(saved);
      setNotice(
        saved.teamSeed === "LATEST_IMPORT"
          ? "Planejamento criado com a equipe da última importação da filial. Confira os colaboradores antes de gerar."
          : "Planejamento criado com a equipe da configuração aprovada. Confira os colaboradores antes de gerar.",
      );
    });
  }

  function createMonth(branchCode: string, month: string, options?: CreateMonthOptions) {
    if (!canCreate) return;
    void run("Abrindo o planejamento da filial…", async (signal, isCurrent) => {
      const saved = await operationalCommand({ action: "CREATE_MONTH", branchCode, month, ...options }, signal);
      if (!isCurrent()) return;
      const openedExisting = "openedExisting" in saved && saved.openedExisting === true;
      if ((await acceptOpenedWorkspace(saved, signal, isCurrent, !openedExisting)) || !isCurrent()) return;
      if (openedExisting) {
        setNotice("Planejamento existente aberto na última revisão salva.");
      } else if (!saved.canEdit) {
        setNotice("Planejamento aberto para consulta. Ainda não há configuração válida para gerar ou publicar.");
      } else if (saved.monthlyInheritance?.status === "READY") {
        setNotice("Grade criada com as referências do mês anterior. Confira os horários e as folgas no rascunho.");
      } else if (saved.monthlyInheritance) {
        setNotice(inheritedDraftNotice(saved.monthlyInheritance));
      } else {
        setNotice("Planejamento criado. Confira a equipe antes de gerar a escala.");
      }
    });
  }

  async function changeTeam(command: TeamCommand) {
    if (!workspaceId || !canChangeTeam) return false;
    const adding = command.action === "ADD_EMPLOYEE";
    let confirmed = false;
    await run(adding ? "Cadastrando colaborador pelo modelo aprovado…" : "Removendo colaborador do planejamento…", async (signal, isCurrent) => {
      const saved = await flushDraft();
      if (!saved || saved.id !== workspaceId || !isCurrent()) return;
      const result = await operationalCommand({ ...command, id: saved.id, expectedRevision: saved.revision }, signal);
      if (!isCurrent()) return;
      acceptWorkspace(result);
      confirmed = true;
      setNotice(
        adding
          ? "Colaborador cadastrado e salvo. As marcações já existentes foram preservadas. Confira os dias que ainda precisam de definição na grade."
          : "Colaborador removido desta revisão. Confira a equipe e gere outra proposta para atualizar a escala.",
      );
    });
    return confirmed;
  }

  async function changeAbsence(command: AbsenceCommand) {
    const target = absenceTarget?.();
    if (!target) return false;
    const adding = command.action !== "REMOVE_ABSENCE";
    let confirmed = false;
    await run(adding ? "Salvando afastamento…" : "Excluindo afastamento…", async (signal, isCurrent) => {
      const result = await operationalCommand({ ...command, id: target.id, expectedRevision: target.revision }, signal);
      const current = absenceTarget?.();
      if (!isCurrent() || current?.id !== target.id || current.revision !== target.revision) return;
      acceptWorkspace(result);
      confirmed = true;
      setNotice(
        adding
          ? "Afastamento salvo. A próxima geração vai considerar o período registrado."
          : "Afastamento excluído. Gere Só folgas ou Folgas e horários para preencher os dias liberados.",
      );
    });
    return confirmed;
  }

  function acceptSavedEdit(before: EscalaWorkspace, saved: EscalaWorkspace, notice: string, current = shiftTarget?.()) {
    if (
      !current ||
      current.id !== before.id ||
      current.revision !== before.revision ||
      saved.id !== current.id ||
      saved.revision !== current.revision + 1 ||
      saved.status !== "DRAFT" ||
      !saved.input ||
      saved.input.branchCode !== current.input.branchCode ||
      saved.input.startDate !== current.input.startDate ||
      saved.input.endDate !== current.input.endDate
    )
      return false;
    acceptWorkspace(saved);
    setNotice(notice);
    return true;
  }

  function rebaseApproved(approvedPolicyVersionId: string) {
    const target = rebaseTarget?.();
    if (!target) return;
    void run("Vinculando configuração aprovada…", async (signal, isCurrent) => {
      const result = await operationalCommand({ action: "ADMIN_REBASE", id: target.id, expectedRevision: target.revision, approvedPolicyVersionId }, signal);
      if (isCurrent()) {
        acceptWorkspace(result);
        setNotice("Configuração vinculada em uma nova revisão. Confira os dados e gere outra proposta.");
      }
    });
  }

  /** Administrator only: an earlier revision becomes the new draft revision; the replaced one stays in the history. */
  function restoreRevision(revision: number) {
    const target = rebaseTarget?.();
    if (!target) return;
    void run(`Restaurando a revisão ${revision}…`, async (signal, isCurrent) => {
      const result = await requestWorkspaceJson<EscalaWorkspace>("/api/escalas/revisoes", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "RESTORE", id: target.id, expectedRevision: target.revision, revision }),
      });
      if (!isCurrent()) return;
      acceptWorkspace(result);
      setNotice(
        `Revisão ${revision} restaurada como revisão ${result.revision}. A revisão anterior continua no histórico; confira a grade e gere ou publique de novo.`,
      );
    });
  }

  function changeClosedHolidayRest(command: ClosedHolidayRestCommand) {
    const target = holidayRestTarget?.();
    if (!target || !post) return;
    void run(command.approved ? "Aceitando folga neste feriado…" : "Retirando exceção de folga…", async (signal, isCurrent) => {
      const saved = await post({ ...command, action: "SET_CLOSED_HOLIDAY_REST", id: target.id, expectedRevision: target.revision }, signal);
      if (!isCurrent()) return;
      const current = holidayRestTarget?.();
      if (
        current &&
        !acceptSavedEdit(
          target,
          saved,
          command.approved ? "Folga aceita neste feriado. O planejamento continua em rascunho." : "Exceção retirada. O planejamento continua em rascunho.",
          current,
        )
      ) {
        throw new Error("O servidor não confirmou a nova revisão. Atualize a grade antes de tentar novamente.");
      }
    });
  }

  /** The server confirms each closed holiday in its own revision, so the acknowledged revision may be several ahead. */
  function changeStandingHolidayRest(command: { employeeId: string; enabled: boolean }) {
    const target = holidayRestTarget?.();
    if (!target || !post) return;
    void run(command.enabled ? "Liberando a folga nos feriados…" : "Retirando a liberação de folga…", async (signal, isCurrent) => {
      const result = (await post({ ...command, action: "SET_STANDING_HOLIDAY_REST", id: target.id, expectedRevision: target.revision }, signal)) as unknown as {
        workspace?: EscalaWorkspace;
        skippedDates?: string[];
      };
      if (!isCurrent()) return;
      const saved = result.workspace,
        current = holidayRestTarget?.();
      if (
        !current ||
        !saved ||
        saved.id !== current.id ||
        saved.revision <= current.revision ||
        saved.status !== "DRAFT" ||
        !saved.input ||
        saved.input.branchCode !== current.input.branchCode ||
        saved.input.startDate !== current.input.startDate
      ) {
        throw new Error("O servidor não confirmou a nova revisão. Atualize a grade antes de tentar novamente.");
      }
      acceptWorkspace(saved);
      const skipped = result.skippedDates?.length
        ? ` Datas que não puderam ser confirmadas: ${result.skippedDates.map(date => date.split("-").reverse().join("/")).join(", ")}.`
        : "";
      setNotice(
        `${(command.enabled ? "Folga liberada nos feriados fechados desta pessoa." : "Liberação retirada.") + skipped} O planejamento continua em rascunho.`,
      );
    });
  }

  /** One save for the flags and one for the confirmations, whatever the number of people. */
  function changeStandingHolidayRestAll(enabled: boolean, employeeIds?: string[]) {
    const target = holidayRestTarget?.();
    if (!target || !post) return;
    const group = employeeIds ? "das pessoas selecionadas" : "da equipe";
    void run(enabled ? `Liberando a folga nos feriados ${group}…` : `Retirando a liberação de folga ${group}…`, async (signal, isCurrent) => {
      const result = (await post(
        { enabled, ...(employeeIds ? { employeeIds } : {}), action: "SET_STANDING_HOLIDAY_REST_ALL", id: target.id, expectedRevision: target.revision },
        signal,
      )) as unknown as { workspace?: EscalaWorkspace; people?: number; confirmedDays?: number; skippedDays?: number };
      if (!isCurrent()) return;
      const saved = result.workspace,
        current = holidayRestTarget?.();
      if (
        !current ||
        !saved ||
        saved.id !== current.id ||
        saved.status !== "DRAFT" ||
        !saved.input ||
        saved.input.branchCode !== current.input.branchCode ||
        saved.input.startDate !== current.input.startDate
      ) {
        throw new Error("O servidor não confirmou a nova revisão. Atualize a grade antes de tentar novamente.");
      }
      acceptWorkspace(saved);
      const days = result.confirmedDays ?? 0,
        skipped = result.skippedDays ?? 0;
      const skippedText = skipped ? ` ${skipped} ${skipped === 1 ? "dia ficou" : "dias ficaram"} de fora por afastamento ou trabalho lançado no feriado.` : "";
      setNotice(
        `${
          enabled
            ? `Folga liberada nos feriados fechados: ${days} ${days === 1 ? "dia confirmado" : "dias confirmados"}.`
            : `Liberação retirada ${employeeIds ? "das pessoas selecionadas" : "de toda a equipe"}: ${days}` + ` ${days === 1 ? "dia" : "dias"}.`
        }` + `${skippedText} O planejamento continua em rascunho.`,
      );
    });
  }

  return {
    changeStandingHolidayRest,
    changeStandingHolidayRestAll,
    createApproved,
    createMonth,
    changeAbsence,
    rebaseApproved,
    restoreRevision,
    changeClosedHolidayRest,
    acceptShiftSwap: (before: EscalaWorkspace, saved: EscalaWorkspace) =>
      acceptSavedEdit(before, saved, "Horário salvo nesta revisão. A grade mostra o horário de cada dia conforme a vigência."),
    acceptWorkbookImport: (before: EscalaWorkspace, saved: EscalaWorkspace) =>
      acceptSavedEdit(before, saved, `Planilha aplicada e salva na revisão ${saved.revision}. Confira a grade atualizada.`),
    acceptHolidayUpdate: (before: EscalaWorkspace, saved: EscalaWorkspace) =>
      acceptSavedEdit(before, saved, `Feriados atualizados na revisão ${saved.revision}. As outras datas foram preservadas.`),
    addEmployee: (enrollment: Required<EscalaEmployeeEnrollment>) => changeTeam({ action: "ADD_EMPLOYEE", ...enrollment }),
    removeEmployee: (employeeId: string) => changeTeam({ action: "REMOVE_EMPLOYEE", employeeId }),
  };
}
