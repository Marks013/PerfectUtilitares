"use client";

import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import type { TurnoCatalogEntryDto, TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import { fitsTurnoWorkBlockLimit, readTurnoClockMarks, TURNO_WORK_BLOCK_LIMIT_CLOCK, turnoClockMealIssue } from "@/lib/escalas/shift-catalog/domain";
import { controlClass, Field, panelClass } from "../controls";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { CatalogMaintenancePanel } from "./catalog-maintenance-panel";
import { catalogPost } from "./client";
import { durationLabel, ShiftRegistry } from "./shift-registry";
import { useCatalogTask } from "./use-catalog-task";
import { Button } from "@/components/ui/button";

const emptyMarks = ["", "", "", ""] as const;
const labels = ["Entrada", "Saída para o intervalo", "Retorno do intervalo", "Saída final"] as const;

export function CatalogManagement() {
  const task = useCatalogTask();
  const { control, setValue, reset, handleSubmit } = useForm<{ name: string; marks: TurnoClockMarks }>({
    defaultValues: { name: "", marks: emptyMarks },
  });
  const [name, marks] = useWatch({ control, name: ["name", "marks"] });
  const [notice, setNotice] = useState("");
  const [listVersion, setListVersion] = useState(0);
  const [sealed, setSealed] = useState(false);
  const [entered, left, returned, ended] = marks;
  const simple = !returned && !ended;
  const markings = readTurnoClockMarks([entered, left, simple ? "00:00" : returned, simple ? "00:00" : ended].join(" "));
  const overLimit = Boolean(markings && !fitsTurnoWorkBlockLimit(markings));
  const shortMeal = markings && turnoClockMealIssue(markings);
  const busy = Boolean(task.busy);

  /** A change made elsewhere on this screen makes the listed codes stale. */
  function changed() {
    setListVersion(value => value + 1);
  }

  async function create() {
    if (!markings || overLimit || shortMeal || busy) return;
    await task.run(
      "Salvando horário…",
      signal =>
        catalogPost<TurnoCatalogEntryDto>(
          "/api/escalas/turnos",
          {
            action: "CREATE_CATALOG",
            markings,
          },
          signal,
        ),
      entry => {
        setNotice(`Horário ${entry.name} cadastrado. Código automático: ${entry.code}.`);
        reset();
        changed();
      },
      { focusOnError: true },
    );
  }

  return (
    <>
      {task.error && (
        <div ref={task.errorRef} role="alert" tabIndex={-1} className={textStyles.errorText}>
          {task.error}
        </div>
      )}
      <ShiftRegistry key={listVersion} task={task} />
      <details className={panelClass}>
        <summary className={disclosureStyles.disclosureTrigger}>Cadastrar novo horário de Escalas</summary>
        <p className={textStyles.muted}>Cada horário é cadastrado uma só vez no sistema. O código é automático e compartilhado por todas as empresas.</p>
        <form className={layoutStyles.stackSmall} onSubmit={handleSubmit(create)}>
          <fieldset className={layoutStyles.stackSmall} disabled={busy}>
            <legend className={textStyles.sectionTitle}>Novo horário</legend>
            <Field label="Preencher pelo nome do horário" hint="Opcional. Digite ou cole, por exemplo: 08:00 12:00 14:00 18:24.">
              {id => (
                <input
                  id={id}
                  className={controlClass}
                  value={name}
                  maxLength={48}
                  onChange={event => {
                    const value = event.target.value;
                    setValue("name", value);
                    const match = readTurnoClockMarks(value);
                    if (match) setValue("marks", match[2] === "00:00" && match[3] === "00:00" ? [match[0], match[1], "", ""] : match);
                  }}
                />
              )}
            </Field>
            <div className={layoutStyles.formGrid}>
              {labels.map((label, index) => (
                <Field key={label} label={index === 1 && simple ? "Saída ou início do intervalo" : label}>
                  {id => (
                    <input
                      id={id}
                      className={controlClass}
                      type="time"
                      value={marks[index]}
                      onChange={event => {
                        const next = [...marks] as [string, string, string, string];
                        next[index] = event.target.value;
                        setValue("marks", next);
                      }}
                    />
                  )}
                </Field>
              ))}
            </div>
            <p className={textStyles.muted}>
              {simple
                ? "Sem intervalo? Preencha somente Entrada e Saída."
                : entered && left && returned && ended
                  ? markings
                    ? `Intervalo não remunerado: ${left} a ${returned}.`
                    : "Confira a ordem da entrada, saída, retorno e saída final."
                  : "Preencha as quatro marcações para um horário com intervalo."}
            </p>
            {markings && (
              <p role="status">
                Tempo trabalhado: <strong>{durationLabel(markings)}</strong>. Limite: {TURNO_WORK_BLOCK_LIMIT_CLOCK} por período.
              </p>
            )}
            {overLimit && (
              <p role="alert" className={textStyles.errorText}>
                Reduza o período que passa de {TURNO_WORK_BLOCK_LIMIT_CLOCK}.
              </p>
            )}
            {shortMeal && (
              <p role="alert" className={textStyles.errorText}>
                {shortMeal}
              </p>
            )}
            <Button type="submit" variant="primary" disabled={!markings || overLimit || Boolean(shortMeal)}>
              Cadastrar horário
            </Button>
          </fieldset>
        </form>
        {notice && <p role="status">{notice}</p>}
      </details>
      <CatalogMaintenancePanel sealed={sealed} task={task} onSeal={() => setSealed(true)} onChange={changed} />
      {task.busy && <p role="status">{task.busy}</p>}
    </>
  );
}
