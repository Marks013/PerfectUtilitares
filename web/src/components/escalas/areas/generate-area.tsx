"use client";

import type { RefObject } from "react";
import { operationalDates } from "@/lib/escalas/dates";
import { fpre136ClockPolicy } from "@/lib/escalas/imports/fpre136-clock-policy";
import { isHoursReferenceOnly } from "@/lib/escalas/hours-reference";
import { isDecember2026Cutover, planningWeekStartsOn } from "@/lib/escalas/planning-calendar";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import type { EscalaInput, EscalaWorkspace, WeeklyHours } from "@/lib/escalas/types";
import { buttonClass, controlClass, Field, panelClass, primaryClass } from "../controls";
import styles from "../escalas.module.css";
import { GenerationModeOption } from "../rules/generation-mode-option";
import { ContinuousWorkOption, HoursProposal } from "../roster/hours-proposal";
import { Mixed42Option } from "../rules/mixed-42-option";
import { StoreClosingOption } from "../holidays/store-closing-option";
import type { ReviewTarget } from "../review/validation-guidance";
import { AreaContent } from "../shared/view-activity";
import { changeBranchWeeklyHours, clock, weeklyHoursOptions } from "../workspace/workspace-model";
import type { Area, Can, EscalasModel } from "./types";

export function GenerateArea(props: {
  model: EscalasModel;
  input: EscalaInput;
  workspace: EscalaWorkspace;
  area: Area;
  setArea: (area: Area) => void;
  can: Can;
  canDefineShifts: boolean;
  canSaveDraft: boolean;
  manageSettings: boolean;
  approvalRevoked: boolean;
  canImportCompany: boolean;
  generate: boolean;
  included: number;
  hasRoster: boolean;
  emptyTeamHelp: string;
  officialFpre136EmployeeIds: readonly string[] | undefined;
  generateTitle: RefObject<HTMLHeadingElement | null>;
  generateAction: RefObject<HTMLButtonElement | null>;
  onSelectImportedRest: () => void;
  resolve: (target: ReviewTarget) => void;
  discardTarget: { id: string; revision: number } | null;
  setDiscardTarget: (target: { id: string; revision: number } | null) => void;
  discardButton: RefObject<HTMLButtonElement | null>;
  confirmDiscard: () => void;
}) {
  const {
    model,
    input,
    workspace,
    area,
    setArea,
    can,
    canDefineShifts,
    canSaveDraft,
    manageSettings,
    approvalRevoked,
    canImportCompany,
    generate,
    included,
    hasRoster,
    emptyTeamHelp,
    officialFpre136EmployeeIds,
    generateTitle,
    generateAction,
    onSelectImportedRest,
    resolve,
    discardTarget,
    setDiscardTarget,
    discardButton,
    confirmDiscard,
  } = props;
  const { readOnlyDraft } = model;
  const activeDates = operationalDates(input);
  const importedClocksActive = fpre136ClockPolicy(input, officialFpre136EmployeeIds).preserveAll;
  const generationMode = input.generationMode ?? "DAYS_AND_HOURS";
  const hoursOnly = generationMode === "HOURS_ONLY";
  const importedHoursOnly = importedClocksActive && input.generationMode === "HOURS_ONLY";
  const canConfigureGeneration = manageSettings || (can("schedule.generate") && can("workspace.save"));
  const referencesOnly = isHoursReferenceOnly(input);
  const fixedWeekend = usesFixedWeekendProfile(input);
  const fixedWeekendAction =
    importedClocksActive || generationMode === "REST_ONLY"
      ? "Montar grade com folgas fixas"
      : hoursOnly
        ? "Ajustar só a entrada"
        : "Montar grade e ajustar a entrada";
  return (
    <section
      hidden={area !== "generate"}
      inert={area !== "generate"}
      id="escala-area-generate"
      className={`${panelClass} ${styles.generationPanel}`}
      aria-labelledby="escala-generate-title"
    >
      <AreaContent active={area === "generate"}>
        <div>
          <h2 id="escala-generate-title" ref={generateTitle} tabIndex={-1} className={styles.sectionTitle}>
            Monte uma proposta para conferir
          </h2>
        </div>
        <p className={styles.muted}>
          Semana de{" "}
          {planningWeekStartsOn(input) === "SUNDAY"
            ? "domingo a sábado. O domingo inicia uma nova semana."
            : "segunda a domingo (planejamento anterior)."}
          {isDecember2026Cutover(input) &&
            activeDates.some((day) => day <= "2026-12-05") &&
            " Programe duas folgas entre 1º e 5 de dezembro. A semana seguinte começa no dia 6."}
        </p>
        <GenerationModeOption
          input={input}
          officialFpre136EmployeeIds={officialFpre136EmployeeIds}
          readOnly={!canConfigureGeneration}
          disabled={!model.canEdit}
          onChange={model.update}
          onSelectImportedRest={onSelectImportedRest}
        />
        <div className={styles.contextBar}>
          {canConfigureGeneration && (
            <fieldset disabled={!model.canEdit} className={styles.journeyField}>
              <Field label="Jornada semanal">
                {(id) => (
                  <select
                    id={id}
                    value={input.defaultWeeklyHours}
                    className={controlClass}
                    onChange={(event) =>
                      model.update(changeBranchWeeklyHours(input, Number(event.target.value) as WeeklyHours))
                    }
                  >
                    {weeklyHoursOptions(input.defaultWeeklyHours).map((hours) => (
                      <option key={hours} value={hours}>
                        {hours} horas
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </fieldset>
          )}
          <p className={styles.muted}>
            {input.defaultWeeklyHours === 42 && input.mixed42Sectors?.length ? (
              <>
                Distribuição de 42h: três dias de 8h e dois de 9h nas semanas completas elegíveis.
                <br />
                Setores: {input.mixed42Sectors.join(", ")}. Nos dias de 9h, intervalo não trabalhado de 3h. Sem grade,
                são apenas referências para conferir.
              </>
            ) : (
              <>
                <strong className="text-app-fg">{clock(input.defaultWeeklyHours * 12)}</strong> de trabalho por dia no
                modelo uniforme, em 5 dias.
                <br />O intervalo fica à parte.
              </>
            )}{" "}
            Afastamentos, bloqueios e exceções individuais são preservados.
          </p>
          <div className={styles.mainActions}>
            {model.dirty && canSaveDraft && (
              <button
                type="button"
                className={buttonClass}
                disabled={!model.canEdit || model.saveState === "saving"}
                onClick={model.save}
              >
                {["error", "conflict", "invalid"].includes(model.saveState) ? "Tentar salvar" : "Salvar agora"}
              </button>
            )}
            {!importedHoursOnly && (
              <button
                id="escala-generate-action"
                ref={generateAction}
                type="button"
                className={primaryClass}
                disabled={!generate || included === 0}
                onClick={model.generate}
              >
                {model.busy
                  ? "Processando…"
                  : fixedWeekend
                    ? fixedWeekendAction
                    : importedClocksActive
                      ? "Gerar folgas"
                      : hoursOnly
                        ? referencesOnly
                          ? "Preparar horários da equipe"
                          : "Gerar proposta de horários"
                        : hasRoster
                          ? "Gerar nova proposta"
                          : generationMode === "REST_ONLY"
                            ? "Gerar folgas"
                            : "Gerar escala e horários"}
              </button>
            )}
          </div>
        </div>
        {model.dirty && !canSaveDraft && (
          <div className={styles.stackSmall}>
            <p role="status" className={styles.muted}>
              A prévia está bloqueada porque há alterações locais e seu acesso não permite salvá-las. Você pode
              descartar essas alterações e conferir a última revisão salva.
            </p>
            <div className={styles.actions}>
              <button
                ref={discardButton}
                type="button"
                className={buttonClass}
                disabled={Boolean(model.busy) || model.saveState === "saving"}
                aria-expanded={discardTarget?.id === workspace.id && discardTarget.revision === workspace.revision}
                aria-controls="escala-confirm-discard"
                onClick={() => setDiscardTarget({ id: workspace.id, revision: workspace.revision })}
              >
                Descartar alterações locais
              </button>
            </div>
            {discardTarget?.id === workspace.id && discardTarget.revision === workspace.revision && (
              <fieldset id="escala-confirm-discard" className={`${styles.stackSmall} min-w-0 border-0 p-0`}>
                <legend className="sr-only">Confirmar descarte das alterações locais</legend>
                <p>
                  Descartar as alterações locais deste planejamento e carregar a última revisão salva? O descarte não
                  salva o rascunho nem altera a revisão no servidor.
                </p>
                <div className={styles.actions}>
                  <button
                    type="button"
                    className={buttonClass}
                    onClick={() => {
                      setDiscardTarget(null);
                      discardButton.current?.focus();
                    }}
                  >
                    Manter alterações locais
                  </button>
                  <button
                    type="button"
                    className={buttonClass}
                    disabled={Boolean(model.busy) || model.saveState === "saving"}
                    onClick={confirmDiscard}
                  >
                    Confirmar descarte e carregar revisão salva
                  </button>
                </div>
              </fieldset>
            )}
          </div>
        )}
        {!included && (
          <div className={styles.nextStep}>
            <p>{emptyTeamHelp}</p>
            {canImportCompany ? (
              <a className={buttonClass} href="/admin/escalas">
                Abrir Base Global
              </a>
            ) : (
              <button type="button" className={buttonClass} onClick={() => setArea("team")}>
                Conferir equipe
              </button>
            )}
          </div>
        )}
        {canConfigureGeneration && (
          <details className={styles.disclosure}>
            <summary className={styles.disclosureTrigger}>Fechamento da loja e dias de 8h/9h</summary>
            <div className={styles.stackSmall}>
              <StoreClosingOption input={input} disabled={!model.canEdit} onChange={model.update} />
              <Mixed42Option input={input} disabled={!model.canEdit} onChange={model.update} />
              {manageSettings && (
                <>
                  <ContinuousWorkOption input={input} disabled={!model.canEdit} onChange={model.update} />
                  <button type="button" className={buttonClass} onClick={() => resolve("intervals")}>
                    Simular jornada de mais de 4h até 6h sem pausa de 15 min
                  </button>
                </>
              )}
            </div>
          </details>
        )}
        {canDefineShifts && input.employees.length > 0 && generationMode !== "REST_ONLY" && !importedClocksActive && (
          <HoursProposal
            input={input}
            officialFpre136EmployeeIds={officialFpre136EmployeeIds}
            disabled={!model.canEdit}
            onChange={model.update}
          />
        )}
        {!approvalRevoked && model.generationBlockedReason && (
          <p role="status" className={styles.muted}>
            {model.generationBlockedReason}
          </p>
        )}
        {approvalRevoked && (
          <p role="status" className={styles.muted}>
            A configuração deste rascunho foi revogada. Solicite ao administrador que vincule uma versão vigente para
            editar ou gerar.
          </p>
        )}
        {!readOnlyDraft && !approvalRevoked && !workspace.canEdit && !model.dirty && (
          <p className={styles.muted}>
            {can("schedule.generate")
              ? "Você pode gerar uma proposta para conferir. Aplicar ou salvar alterações exige permissão de edição nesta filial."
              : "Acesso de consulta nesta filial."}
          </p>
        )}
      </AreaContent>
    </section>
  );
}
