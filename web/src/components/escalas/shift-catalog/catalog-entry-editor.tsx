"use client";

import { useForm, useWatch } from "react-hook-form";
import type { TurnoCatalogEditableEntry, TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import { readTurnoClockMarks } from "@/lib/escalas/shift-catalog/domain";
import { buttonClass, controlClass, Field, primaryClass } from "../controls";
import formStyles from "../styles/form.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { catalogPost } from "./client";
import type { useCatalogTask } from "./use-catalog-task";

const labels = ["Entrada", "Saída ou início do intervalo", "Retorno do intervalo", "Saída final"] as const;
const simpleClock = (marks: TurnoClockMarks) => marks[2] === "00:00" && marks[3] === "00:00";

/** Corrects the code or the clock of the listed entry. */
export function CatalogEntryEditor({
  entry,
  task,
  onSaved,
  onCancel,
}: {
  entry: TurnoCatalogEditableEntry;
  task: ReturnType<typeof useCatalogTask>;
  onSaved: (value: TurnoCatalogEditableEntry) => void;
  onCancel: () => void;
}) {
  const { control, register, setValue, handleSubmit } = useForm<{ nextCode: string; marks: TurnoClockMarks; confirmed: boolean }>({
    defaultValues: {
      nextCode: String(entry.code),
      marks: simpleClock(entry.markings) ? [entry.markings[0], entry.markings[1], "", ""] : entry.markings,
      confirmed: false,
    },
  });
  const [nextCode, marks, confirmed] = useWatch({ control, name: ["nextCode", "marks", "confirmed"] });
  const busy = Boolean(task.busy);
  const [entered, left, returned, ended] = marks;
  const markings = readTurnoClockMarks([entered, left, returned || ended ? returned : "00:00", returned || ended ? ended : "00:00"].join(" "));
  const code = Number(nextCode);
  const changed = Boolean(markings && (code !== entry.code || markings.join(" ") !== entry.markings.join(" ")));

  async function save() {
    if (busy || !markings || !changed || !Number.isInteger(code) || code < 1 || !confirmed) return;
    await task.run(
      "Salvando a alteração…",
      signal =>
        catalogPost<TurnoCatalogEditableEntry>(
          "/api/escalas/turnos",
          { action: "UPDATE_CATALOG_ENTRY", code: entry.code, nextCode: code, expectedMarkings: entry.markings, markings, confirm: true },
          signal,
        ),
      onSaved,
      { focusOnError: true },
    );
  }

  return (
    <form className={layoutStyles.stackSmall} onSubmit={handleSubmit(save)}>
      <fieldset className={layoutStyles.stackSmall} disabled={busy}>
        <legend className={textStyles.sectionTitle}>Editar código {entry.code}</legend>
        <Field label="Novo código" hint={entry.source === "PAYROLL" ? "Folha: de 1 a 1499." : "Escalas: de 1500 a 9999."}>
          {id => (
            <input
              id={id}
              className={controlClass}
              inputMode="numeric"
              maxLength={4}
              value={nextCode}
              onChange={event => {
                setValue("nextCode", event.target.value.replace(/\D/g, ""));
                setValue("confirmed", false);
              }}
            />
          )}
        </Field>
        <div className={layoutStyles.formGrid}>
          {labels.map((label, index) => (
            <Field key={label} label={label}>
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
                    setValue("confirmed", false);
                  }}
                />
              )}
            </Field>
          ))}
        </div>
        {!markings && (
          <p role="alert" className={textStyles.errorText}>
            Confira a ordem das marcações. Sem intervalo, preencha somente as duas primeiras.
          </p>
        )}
        {changed && (
          <>
            <p>
              Escalas já salvas, publicadas ou em rascunho, continuam com o código e o horário antigos. A mudança vale para novas escolhas, importações e
              relatórios. Confira também o cadastro na folha, pois o sistema externo não é atualizado.
            </p>
            <label className={formStyles.check}>
              <input type="checkbox" className={formStyles.checkInput} {...register("confirmed")} />
              <span>Conferi e autorizo a alteração.</span>
            </label>
          </>
        )}
        <div className={layoutStyles.actions}>
          <button type="submit" className={primaryClass} disabled={!changed || !confirmed || !code}>
            Salvar alteração
          </button>
          <button type="button" className={buttonClass} onClick={onCancel}>
            Cancelar
          </button>
        </div>
      </fieldset>
    </form>
  );
}
