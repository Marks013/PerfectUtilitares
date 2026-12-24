"use client";

import { type ReactNode, useState } from "react";
import { isAdministrativeEscalaSector, isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import type { EscalaInput, WeeklyHours } from "@/lib/escalas/types";
import { buttonClass, controlClass, Field, primaryClass } from "../controls";
import formStyles from "../styles/form.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { batchFixedRest, batchPlanning, type BatchRestChoice, type BatchResult, batchSummary, batchWeeklyHours } from "./team-batch";
import { TeamTable } from "./team-table";
import type { TeamRow } from "./team-table-model";
import table from "./team-table.module.css";
import { weeklyHoursOptions } from "../workspace/workspace-model";

const DAYS = ["Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado", "Domingo"];
const restChoice = (value: string): BatchRestChoice => (value === "keep" || value === "rotation" ? value : Number(value));

/** Tabela da equipe com seleção de várias pessoas. As ações em lote valem só para quem está marcado e listado. */
export function TeamList({
  rows,
  actions,
  input,
  canEdit,
  administrative,
  onChange,
  holiday,
}: {
  rows: TeamRow[];
  actions: (row: TeamRow) => ReactNode;
  input: EscalaInput;
  canEdit: boolean;
  administrative: boolean;
  onChange: (input: EscalaInput) => void;
  holiday?: { disabled: boolean; apply: (enabled: boolean, employeeIds?: string[]) => void };
}) {
  const [marked, setMarked] = useState<ReadonlySet<string>>(() => new Set());
  const [panel, setPanel] = useState<"rest" | "hours" | null>(null);
  const [choices, setChoices] = useState<[BatchRestChoice, BatchRestChoice]>(["keep", "keep"]);
  const [hours, setHours] = useState<WeeklyHours>(input.defaultWeeklyHours);
  const [notice, setNotice] = useState("");
  const canRest = canEdit && input.generationMode !== "HOURS_ONLY" && !usesFixedWeekendProfile(input);
  const canAdmin = canEdit && administrative;
  const selectable = rows.flatMap(row => (row.employee && !row.dismissed && !isAdministrativeEscalaSector(row.sector) ? [row.employee] : []));
  const selected = selectable.filter(person => marked.has(person.id));
  const ids = new Set(selected.map(person => person.id));
  const enabled = canRest || canAdmin || Boolean(holiday);

  function clear() {
    setMarked(new Set());
    setPanel(null);
  }
  function mark(employeeIds: string[], on: boolean) {
    setNotice("");
    setMarked(current => {
      const next = new Set(current);
      for (const id of employeeIds)
        if (on) next.add(id);
        else next.delete(id);
      return next;
    });
  }
  function apply(label: string, result: BatchResult) {
    if (result.changed) onChange(result.input);
    setNotice(batchSummary(label, result));
    clear();
  }
  function applyHoliday(release: boolean) {
    const team = input.employees.filter(isEscalaPlanningParticipant);
    const chosen = team.filter(person => ids.has(person.id));
    holiday?.apply(release, chosen.length === team.length ? undefined : chosen.map(person => person.id));
    clear();
  }
  const toggle = (value: "rest" | "hours", label: string) => (
    <button type="button" className={buttonClass} aria-expanded={panel === value} onClick={() => setPanel(current => (current === value ? null : value))}>
      {label}
    </button>
  );

  return (
    <>
      {enabled && selectable.length > 0 && (
        <div className={table.batch}>
          <label className={formStyles.check}>
            <input
              type="checkbox"
              className={formStyles.checkInput}
              checked={selected.length === selectable.length}
              onChange={event =>
                mark(
                  selectable.map(person => person.id),
                  event.target.checked,
                )
              }
            />
            <span>Selecionar os {selectable.length} listados</span>
          </label>
          {selected.length > 0 && (
            <section className={layoutStyles.stackSmall} aria-label="Ações para as pessoas selecionadas">
              <p>
                <strong>
                  {selected.length} {selected.length === 1 ? "pessoa selecionada" : "pessoas selecionadas"}
                </strong>
              </p>
              <div className={table.actions}>
                {canRest && toggle("rest", "Folgas fixas")}
                {canAdmin && toggle("hours", "Carga semanal")}
                {holiday && selected.some(isEscalaPlanningParticipant) && (
                  <>
                    <button type="button" className={buttonClass} disabled={holiday.disabled} onClick={() => applyHoliday(true)}>
                      Liberar folga em feriado
                    </button>
                    <button type="button" className={buttonClass} disabled={holiday.disabled} onClick={() => applyHoliday(false)}>
                      Retirar liberação de feriado
                    </button>
                  </>
                )}
                {canAdmin && selected.some(person => person.planningEnabled !== false) && (
                  <button type="button" className={buttonClass} onClick={() => apply("Fora desta escala", batchPlanning(input, ids, false))}>
                    Tirar desta escala
                  </button>
                )}
                {canAdmin && selected.some(person => person.planningEnabled === false) && (
                  <button type="button" className={buttonClass} onClick={() => apply("Incluídas nesta escala", batchPlanning(input, ids, true))}>
                    Incluir nesta escala
                  </button>
                )}
                <button type="button" className={buttonClass} onClick={clear}>
                  Limpar seleção
                </button>
              </div>
              {panel === "rest" && canRest && (
                <div className={layoutStyles.formGrid}>
                  {(["Primeira folga", "Segunda folga"] as const).map((label, index) => (
                    <Field key={label} label={label}>
                      {id => (
                        <select
                          id={id}
                          className={controlClass}
                          value={String(choices[index])}
                          onChange={event =>
                            setChoices(current => (index ? [current[0], restChoice(event.target.value)] : [restChoice(event.target.value), current[1]]))
                          }
                        >
                          <option value="keep">Manter como está</option>
                          <option value="rotation">No rodízio</option>
                          {DAYS.map((day, weekday) => (
                            <option key={day} value={weekday}>
                              Fixa · {day}
                            </option>
                          ))}
                        </select>
                      )}
                    </Field>
                  ))}
                  <div className={table.actions}>
                    <button
                      type="button"
                      className={primaryClass}
                      disabled={choices.every(choice => choice === "keep")}
                      onClick={() => apply("Folgas fixas aplicadas", batchFixedRest(input, ids, choices))}
                    >
                      Aplicar folgas
                    </button>
                  </div>
                </div>
              )}
              {panel === "hours" && canAdmin && (
                <div className={layoutStyles.formGrid}>
                  <Field label="Carga semanal">
                    {id => (
                      <select id={id} className={controlClass} value={hours} onChange={event => setHours(Number(event.target.value) as WeeklyHours)}>
                        {weeklyHoursOptions(hours).map(value => (
                          <option key={value} value={value}>
                            {value} horas
                          </option>
                        ))}
                      </select>
                    )}
                  </Field>
                  <div className={table.actions}>
                    <button type="button" className={primaryClass} onClick={() => apply("Carga semanal aplicada", batchWeeklyHours(input, ids, hours))}>
                      Aplicar carga
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      )}
      {notice && (
        <p role="status" className={textStyles.muted}>
          {notice}
        </p>
      )}
      {rows.length > 0 && (
        <TeamTable rows={rows} actions={actions} selection={enabled ? { ids, selectable: new Set(selectable.map(person => person.id)), mark } : undefined} />
      )}
    </>
  );
}
