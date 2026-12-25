"use client";

import type { RefObject } from "react";
import { operationalDates } from "@/lib/escalas/dates";
import { fpre136ClockPolicy } from "@/lib/escalas/imports/fpre136-clock-policy";
import { isHoursReferenceOnly } from "@/lib/escalas/hours/hours-reference";
import { isDecember2026Cutover, planningWeekStartsOn } from "@/lib/escalas/calendar/planning-calendar";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import type { WeeklyHours } from "@/lib/escalas/types";
import { buttonClass, controlClass, Field, panelClass } from "../controls";
import generateStyles from "./generate-area.module.css";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { GenerationModeOption } from "../rules/generation-mode-option";
import { ContinuousWorkOption, HoursProposal } from "../roster/hours-proposal";
import { Mixed42Option } from "../rules/mixed-42-option";
import { StoreClosingOption } from "../holidays/store-closing-option";
import type { ReviewTarget } from "../review/review-target";
import { AreaContent } from "../shared/view-activity";
import { changeBranchWeeklyHours, clock, weeklyHoursOptions } from "../workspace/workspace-model";
import type { Area, AreaPermissions, AreaPlan, AreaTeamSummary } from "./types";
import { Button } from "@/components/ui/button";

export function GenerateArea({
  model,
  input,
  workspace,
  area,
  setArea,
  permissions: { can, canDefineShifts, canSaveDraft, manageSettings, approvalRevoked, canImportCompany },
  team: { hasRoster, included, emptyTeamHelp },
  generation: { allowed, officialFpre136EmployeeIds, title, action, onSelectImportedRest },
  discard,
  resolve,
}: AreaPlan & {
  setArea: (area: Area) => void;
  permissions: Pick<AreaPermissions, "can" | "canDefineShifts" | "canSaveDraft" | "manageSettings" | "approvalRevoked" | "canImportCompany">;
  team: AreaTeamSummary;
  generation: {
    allowed: boolean;
    officialFpre136EmployeeIds: readonly string[] | undefined;
    title: RefObject<HTMLHeadingElement | null>;
    action: RefObject<HTMLButtonElement | null>;
    onSelectImportedRest: () => void;
  };
  discard: {
    target: { id: string; revision: number } | null;
    setTarget: (target: { id: string; revision: number } | null) => void;
    button: RefObject<HTMLButtonElement | null>;
    confirm: () => void;
  };
  resolve: (target: ReviewTarget) => void;
}) {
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
      className={`${panelClass} ${generateStyles.generationPanel}`}
      aria-labelledby="escala-generate-title"
    >
      <AreaContent active={area === "generate"}>
        <div>
          <h2 id="escala-generate-title" ref={title} tabIndex={-1} className={textStyles.sectionTitle}>
            Monte uma proposta para conferir
          </h2>
        </div>
        <p className={textStyles.muted}>
          Semana de{" "}
          {planningWeekStartsOn(input) === "SUNDAY" ? "domingo a sábado. O domingo inicia uma nova semana." : "segunda a domingo (planejamento anterior)."}
          {isDecember2026Cutover(input) &&
            activeDates.some(day => day <= "2026-12-05") &&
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
        <div className={generateStyles.contextBar}>
          {canConfigureGeneration && (
            <fieldset disabled={!model.canEdit} className={generateStyles.journeyField}>
              <Field label="Jornada semanal">
                {id => (
                  <select
                    id={id}
                    value={input.defaultWeeklyHours}
                    className={controlClass}
                    onChange={event => model.update(changeBranchWeeklyHours(input, Number(event.target.value) as WeeklyHours))}
                  >
                    {weeklyHoursOptions(input.defaultWeeklyHours).map(hours => (
                      <option key={hours} value={hours}>
                        {hours} horas
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </fieldset>
          )}
          <p className={textStyles.muted}>
            {input.defaultWeeklyHours === 42 && input.mixed42Sectors?.length ? (
              <>
                Distribuição de 42h: três dias de 8h e dois de 9h nas semanas completas elegíveis.
                <br />
                Setores: {input.mixed42Sectors.join(", ")}. Nos dias de 9h, intervalo não trabalhado de 3h. Sem grade, são apenas referências para conferir.
              </>
            ) : (
              <>
                <strong className="text-app-fg">{clock(input.defaultWeeklyHours * 12)}</strong> de trabalho por dia no modelo uniforme, em 5 dias.
                <br />O intervalo fica à parte.
              </>
            )}{" "}
            Afastamentos, bloqueios e exceções individuais são preservados.
          </p>
          <div className={layoutStyles.mainActions}>
            {model.dirty && canSaveDraft && (
              <Button type="button" disabled={!model.canEdit || model.saveState === "saving"} onClick={model.save}>
                {["error", "conflict", "invalid"].includes(model.saveState) ? "Tentar salvar" : "Salvar agora"}
              </Button>
            )}
            {!importedHoursOnly && (
              <Button id="escala-generate-action" ref={action} type="button" variant="primary" disabled={!allowed || included === 0} onClick={model.generate}>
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
              </Button>
            )}
          </div>
        </div>
        {model.dirty && !canSaveDraft && (
          <div className={layoutStyles.stackSmall}>
            <p role="status" className={textStyles.muted}>
              A prévia está bloqueada porque há alterações locais e seu acesso não permite salvá-las. Você pode descartar essas alterações e conferir a última
              revisão salva.
            </p>
            <div className={layoutStyles.actions}>
              <Button
                ref={discard.button}
                type="button"
                disabled={Boolean(model.busy) || model.saveState === "saving"}
                aria-expanded={discard.target?.id === workspace.id && discard.target.revision === workspace.revision}
                aria-controls="escala-confirm-discard"
                onClick={() => discard.setTarget({ id: workspace.id, revision: workspace.revision })}
              >
                Descartar alterações locais
              </Button>
            </div>
            {discard.target?.id === workspace.id && discard.target.revision === workspace.revision && (
              <fieldset id="escala-confirm-discard" className={`${layoutStyles.stackSmall} min-w-0 border-0 p-0`}>
                <legend className="sr-only">Confirmar descarte das alterações locais</legend>
                <p>
                  Descartar as alterações locais deste planejamento e carregar a última revisão salva? O descarte não salva o rascunho nem altera a revisão no
                  servidor.
                </p>
                <div className={layoutStyles.actions}>
                  <Button
                    type="button"
                    onClick={() => {
                      discard.setTarget(null);
                      discard.button.current?.focus();
                    }}
                  >
                    Manter alterações locais
                  </Button>
                  <Button type="button" disabled={Boolean(model.busy) || model.saveState === "saving"} onClick={discard.confirm}>
                    Confirmar descarte e carregar revisão salva
                  </Button>
                </div>
              </fieldset>
            )}
          </div>
        )}
        {!included && (
          <div className={layoutStyles.nextStep}>
            <p>{emptyTeamHelp}</p>
            {canImportCompany ? (
              <a className={buttonClass} href="/admin/escalas">
                Abrir Base Global
              </a>
            ) : (
              <Button type="button" onClick={() => setArea("team")}>
                Conferir equipe
              </Button>
            )}
          </div>
        )}
        {canConfigureGeneration && (
          <details className={disclosureStyles.disclosure}>
            <summary className={disclosureStyles.disclosureTrigger}>Fechamento da loja e dias de 8h/9h</summary>
            <div className={layoutStyles.stackSmall}>
              <StoreClosingOption input={input} disabled={!model.canEdit} onChange={model.update} />
              <Mixed42Option input={input} disabled={!model.canEdit} onChange={model.update} />
              {manageSettings && (
                <>
                  <ContinuousWorkOption input={input} disabled={!model.canEdit} onChange={model.update} />
                  <Button type="button" onClick={() => resolve("intervals")}>
                    Simular jornada de mais de 4h até 6h sem pausa de 15 min
                  </Button>
                </>
              )}
            </div>
          </details>
        )}
        {canDefineShifts && input.employees.length > 0 && generationMode !== "REST_ONLY" && !importedClocksActive && (
          <HoursProposal input={input} officialFpre136EmployeeIds={officialFpre136EmployeeIds} disabled={!model.canEdit} onChange={model.update} />
        )}
        {!approvalRevoked && model.generationBlockedReason && (
          <p role="status" className={textStyles.muted}>
            {model.generationBlockedReason}
          </p>
        )}
        {approvalRevoked && (
          <p role="status" className={textStyles.muted}>
            A configuração deste rascunho foi revogada. Solicite ao administrador que vincule uma versão vigente para editar ou gerar.
          </p>
        )}
        {!readOnlyDraft && !approvalRevoked && !workspace.canEdit && !model.dirty && (
          <p className={textStyles.muted}>
            {can("schedule.generate")
              ? "Você pode gerar uma proposta para conferir. Aplicar ou salvar alterações exige permissão de edição nesta filial."
              : "Acesso de consulta nesta filial."}
          </p>
        )}
      </AreaContent>
    </section>
  );
}
