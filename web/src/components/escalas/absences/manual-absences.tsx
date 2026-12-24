"use client";

import { useId, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useForm, useWatch } from "react-hook-form";
import { operationalDates } from "@/lib/escalas/dates";
import { escalaAbsenceReasonLabels, type EscalaWorkspace } from "@/lib/escalas/types";
import { absencePeriods } from "./absence-import";
import { AbsenceDateFields } from "./absence-date-fields";
import { buttonClass, controlClass, Field, panelClass, primaryClass } from "../controls";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import type { AbsenceCommand } from "../workspace/workspace-team-actions";
import { displayDate } from "../workspace/workspace-model";

type Range = Omit<AbsenceCommand, "action">;
const emptyRange = { employeeId: "", startDate: "", endDate: "" };

export function ManualAbsences({
  workspace,
  administrator,
  disabled,
  changeAbsence,
  legacyOnly = false,
}: {
  workspace: EscalaWorkspace;
  administrator: boolean;
  disabled: boolean;
  changeAbsence: (command: AbsenceCommand) => Promise<boolean>;
  legacyOnly?: boolean;
}) {
  const { register, handleSubmit, setValue, control } = useForm({ defaultValues: emptyRange });
  const { employeeId, startDate, endDate } = useWatch({ control, defaultValue: emptyRange }) as typeof emptyRange;
  const setStart = (value: string) => setValue("startDate", value);
  const setEnd = (value: string) => setValue("endDate", value);
  const [confirmation, confirmRemoval] = useState<Range | null>(null);
  const [editing, setEditing] = useState<Range | null>(null);
  const removal = useMutation({ gcTime: 0, mutationFn: changeAbsence, onSettled: () => dialog.current?.close() });
  const removing = removal.isPending;
  const [submitted, setSubmitted] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const confirmationTitle = useId();
  const confirmationDescription = useId();
  const { input } = workspace;
  const days = operationalDates(input);
  const min = days[0],
    max = days.at(-1);
  const people = [...input.employees].sort((a, b) => a.name.localeCompare(b.name, "pt-BR") || a.registration.localeCompare(b.registration));
  const person = people.find(entry => entry.id === employeeId);
  const first = person && min && person.activeFrom > min ? person.activeFrom : min;
  const last = person?.activeUntil && max && person.activeUntil < max ? person.activeUntil : max;
  const canAdd = Boolean(first && last && first <= last);
  const validDates = Boolean(first && last && startDate && endDate && startDate >= first && startDate <= endDate && endDate <= last);
  const groups = new Map<string, { range: Range; source: string; removable: boolean }[]>();
  const visible = new Set(days);
  const legacy = new Set(workspace.workforce?.legacyAbsenceDays?.map(pair => JSON.stringify(pair)));
  const absences = input.assignments.filter(
    item => item.kind === "ABSENCE" && visible.has(item.date) && (!legacyOnly || legacy.has(JSON.stringify([item.employeeId, item.date]))),
  );
  for (const { source, assignments, removable } of [
    { source: "Manual", assignments: absences.filter(item => item.absenceSource === "MANUAL" && !item.locked), removable: true },
    { source: "Importado ou legado", assignments: absences.filter(item => item.absenceSource !== "MANUAL" && !item.locked), removable: administrator },
    { source: "Manual · bloqueado", assignments: absences.filter(item => item.absenceSource === "MANUAL" && item.locked), removable: false },
    { source: "Importado ou legado · bloqueado", assignments: absences.filter(item => item.absenceSource !== "MANUAL" && item.locked), removable: false },
  ]) {
    for (const reason of new Set(assignments.map(day => day.absenceReason))) {
      for (const range of absencePeriods(assignments.filter(day => day.absenceReason === reason))) {
        const entries = groups.get(range.employeeId) ?? [];
        entries.push({ range, source: reason ? `${source} · ${escalaAbsenceReasonLabels[reason]}` : source, removable });
        groups.set(range.employeeId, entries);
      }
    }
  }

  function clearRange() {
    setEditing(null);
    setStart("");
    setEnd("");
    setSubmitted(false);
  }

  const add = handleSubmit(async () => {
    if (legacyOnly || disabled || confirmation) return;
    setSubmitted(true);
    if (
      person &&
      validDates &&
      (await changeAbsence(
        editing
          ? { action: "UPDATE_ABSENCE", employeeId, startDate, endDate, previousStartDate: editing.startDate, previousEndDate: editing.endDate }
          : { action: "ADD_ABSENCE", employeeId, startDate, endDate },
      ))
    ) {
      clearRange();
    }
  });

  function remove() {
    if (!confirmation || disabled || removing) return;
    removal.mutate({ action: "REMOVE_ABSENCE", ...confirmation });
  }

  return (
    <details className={panelClass}>
      <summary className={disclosureStyles.disclosureTrigger}>
        {legacyOnly ? "Corrigir afastamentos antigos do rascunho" : "Afastamentos do planejamento"}
      </summary>
      <div className={layoutStyles.stackSmall}>
        {legacyOnly ? (
          <p className={textStyles.muted}>
            Confira apenas os dias antigos que não são mais cobertos pela base global. A exclusão é deste rascunho e não altera afastamentos da base nem
            publicações.
          </p>
        ) : (
          <p className={textStyles.muted}>
            Lance por colaborador e informe o primeiro e o último dia. Períodos com dias bloqueados, feriados fechados ou ajustes manuais não são salvos. A
            próxima geração considera os afastamentos salvos, sem publicar a escala.
          </p>
        )}
        <p className={textStyles.muted}>
          {legacyOnly
            ? administrator
              ? "Lance ou encerre novos afastamentos na base global."
              : "Você pode excluir registros manuais antigos. Peça ao administrador a conferência de dias de origem importada."
            : administrator
              ? "Use Editar para corrigir as datas de um afastamento. A importação confirmada substitui os afastamentos dentro do período informado."
              : "Você pode editar ou excluir os lançamentos manuais desta filial. Os lançamentos da base de pessoal são ajustados na seção de cadastros e afastamentos."}
        </p>
        {disabled && (
          <p role="status" className={textStyles.muted}>
            Conclua a operação ou resolva as alterações pendentes para editar afastamentos.
          </p>
        )}
        {!legacyOnly && (
          <form noValidate className={layoutStyles.stackSmall} onSubmit={add}>
            <div className={layoutStyles.formGrid}>
              <Field label="Colaborador" error={submitted && !person ? "Selecione um colaborador." : undefined}>
                {id => (
                  <select id={id} required className={controlClass} disabled={disabled || Boolean(confirmation || editing)} {...register("employeeId")}>
                    <option value="">Selecione</option>
                    {people.map(entry => (
                      <option key={entry.id} value={entry.id}>
                        {entry.name} · {entry.registration}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <AbsenceDateFields
                start={startDate}
                end={endDate}
                onStart={setStart}
                onEnd={setEnd}
                disabled={disabled || !canAdd || Boolean(confirmation)}
                startMin={first}
                startMax={last}
                endMin={startDate || first}
                endMax={last}
                startError={
                  submitted && (!startDate || Boolean((first && startDate < first) || (last && startDate > last)))
                    ? "Escolha uma data no período ativo deste planejamento."
                    : undefined
                }
                endError={
                  submitted && (!endDate || endDate < startDate || Boolean(last && endDate > last))
                    ? "Informe uma data igual ou posterior ao início, dentro do período."
                    : undefined
                }
              />
            </div>
            {person && !canAdd && <p className={textStyles.muted}>Este colaborador não tem dias ativos no período selecionado.</p>}
            <div className={layoutStyles.actions}>
              <button type="submit" className={primaryClass} disabled={disabled || !canAdd || !people.length || Boolean(confirmation)}>
                {editing ? "Salvar alteração do afastamento" : "Salvar afastamento"}
              </button>
              {editing && (
                <button type="button" className={buttonClass} onClick={clearRange}>
                  Cancelar edição
                </button>
              )}
            </div>
          </form>
        )}
        <div>
          <h3 className={textStyles.sectionTitle}>Afastamentos registrados</h3>
          {!groups.size && <p className={textStyles.muted}>Nenhum afastamento registrado no período.</p>}
          {groups.size > 0 && (
            <ul className={layoutStyles.stackSmall}>
              {people
                .filter(entry => groups.has(entry.id))
                .map(entry => (
                  <li key={entry.id}>
                    <strong>
                      {entry.name} · {entry.registration}
                    </strong>
                    <ul className={layoutStyles.stackSmall}>
                      {groups
                        .get(entry.id)
                        ?.sort((a, b) => a.range.startDate.localeCompare(b.range.startDate))
                        .map(({ range, source, removable }) => {
                          const label = `${displayDate(range.startDate)} a ${displayDate(range.endDate)}`;
                          return (
                            <li key={`${range.startDate}:${source}`} className={layoutStyles.actions}>
                              <span>
                                {label} · {source}
                              </span>
                              {removable && !legacyOnly && (
                                <button
                                  type="button"
                                  className={buttonClass}
                                  disabled={disabled}
                                  onClick={() => {
                                    setEditing(range);
                                    setValue("employeeId", range.employeeId);
                                    setStart(range.startDate);
                                    setEnd(range.endDate);
                                    setSubmitted(false);
                                  }}
                                  aria-label={`Editar afastamento de ${entry.name}, ${label}`}
                                >
                                  Editar
                                </button>
                              )}
                              {removable && (
                                <button
                                  type="button"
                                  className={buttonClass}
                                  disabled={disabled || Boolean(editing)}
                                  onClick={() => {
                                    confirmRemoval(range);
                                    dialog.current?.showModal();
                                  }}
                                  aria-label={`Excluir afastamento de ${entry.name}, ${label}`}
                                >
                                  Excluir
                                </button>
                              )}
                            </li>
                          );
                        })}
                    </ul>
                  </li>
                ))}
            </ul>
          )}
        </div>
        <dialog
          ref={dialog}
          onClose={() => confirmRemoval(null)}
          onCancel={event => {
            if (removing) event.preventDefault();
          }}
          aria-labelledby={confirmationTitle}
          aria-describedby={confirmationDescription}
          className="m-auto w-[calc(100%_-_2rem)] max-w-lg app-radius-lg border border-app-border bg-app-surface p-6 text-app-fg backdrop:bg-black/50"
        >
          <h3 id={confirmationTitle} className="text-lg font-bold">
            Excluir afastamento?
          </h3>
          <p id={confirmationDescription} className="my-4 text-sm">
            {confirmation && (
              <>
                <strong>{people.find(entry => entry.id === confirmation.employeeId)?.name}</strong>
                <br />
                {displayDate(confirmation.startDate)} a {displayDate(confirmation.endDate)}.<br />
                Para preencher os dias liberados, gere uma proposta em Só folgas ou Folgas e horários.
              </>
            )}
          </p>
          <div className={layoutStyles.actions}>
            <button type="button" className={buttonClass} disabled={removing} onClick={() => dialog.current?.close()}>
              Manter afastamento
            </button>
            <button
              type="button"
              className={`${buttonClass} border-app-coral text-app-danger-text`}
              disabled={disabled || removing || !confirmation}
              onClick={remove}
            >
              Confirmar exclusão
            </button>
          </div>
        </dialog>
      </div>
    </details>
  );
}
