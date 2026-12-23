"use client";
import { isAdministrativeEscalaSector } from "@/lib/escalas/eligibility";
import { useId, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import type { EscalaInput } from "@/lib/escalas/types";
import { compareSectors } from "@/lib/escalas/order";
import { visibleDates } from "@/lib/escalas/dates";
import { buttonClass, Check, controlClass, Field } from "../controls";
import { addMovementSelection, movementRows } from "./movement-priorities-model";
import { displayDate } from "../workspace/workspace-model";

export function MovementPriorities({ input, disabled, onChange }: { input: EscalaInput; disabled: boolean; onChange: (input: EscalaInput) => void }) {
  const visible = visibleDates(input),
    first = visible[0] ?? input.startDate,
    last = visible.at(-1) ?? input.endDate;
  const { register, control, handleSubmit, setValue, getValues } = useForm({
    defaultValues: { startDate: first, endDate: first, sector: "", level: "HIGH" as "LOW" | "NORMAL" | "HIGH", repeat: false, weekdays: [] as number[] },
  });
  const [startDate, repeat, weekdays] = useWatch({ control, name: ["startDate", "repeat", "weekdays"] });
  const [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const feedbackId = useId();
  const priorities = input.movementPriorities ?? [];
  const operationalPriority = (entry: NonNullable<EscalaInput["movementPriorities"]>[number]) => !entry.sector || !isAdministrativeEscalaSector(entry.sector);
  const priorityCount = priorities.filter(operationalPriority).length;
  const sectors = [...new Set(input.employees.map((person) => person.sector))]
    .filter((value) => value && !isAdministrativeEscalaSector(value))
    .sort(compareSectors);
  const labels = { LOW: "Menor movimento", NORMAL: "Movimento habitual", HIGH: "Maior movimento" };
  const weekLabels = ["Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado", "Domingo"];
  function update(next: NonNullable<EscalaInput["movementPriorities"]>, message: string) {
    onChange({ ...input, movementPriorities: next, ...(input.assignments.length ? { needsRegeneration: true } : {}) });
    setNotice(message);
    setError("");
  }
  const add = handleSubmit(({ startDate, endDate, level, sector, repeat, weekdays }) => {
    if (disabled) return;
    const result = addMovementSelection(input, { startDate, endDate, level, ...(sector ? { sector } : {}), ...(repeat ? { weekdays } : {}) });
    if (!result.ok) {
      setError(result.error);
      setNotice("");
      return;
    }
    update(result.priorities, `Indicação incluída para ${result.dates} dia(s) no rascunho. Salve e gere novamente para aplicar ao planejamento.`);
  });
  return (
    <details className="space-y-3">
      <summary className="min-h-11 cursor-pointer py-2 font-semibold">
        Movimento da loja (opcional){priorityCount ? ` · ${priorityCount} indicação(ões)` : ""}
      </summary>
      <p className="text-sm text-app-muted">
        Informe os dias mais ou menos movimentados de cada setor, conforme sua operação. O algoritmo prioriza a presença da equipe e dos responsáveis nos dias
        informados, sem garantir atendimento nem criar mínimos obrigatórios. Sem informação, não presume movimento maior no fim de semana.
      </p>
      <form onSubmit={add} aria-describedby={feedbackId}>
        <fieldset disabled={disabled} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Qual setor?">
              {(id) => (
                <select id={id} className={controlClass} {...register("sector")}>
                  <option value="">Toda a filial</option>
                  {sectors.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Movimento esperado">
              {(id) => (
                <select id={id} className={controlClass} {...register("level")}>
                  {Object.entries(labels).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="A partir de">
              {(id) => (
                <input
                  id={id}
                  className={controlClass}
                  type="date"
                  required
                  min={input.startDate}
                  max={input.endDate}
                  {...register("startDate")}
                />
              )}
            </Field>
            <Field label="Até">
              {(id) => (
                <input
                  id={id}
                  className={controlClass}
                  type="date"
                  required
                  min={startDate}
                  max={input.endDate}
                  {...register("endDate")}
                />
              )}
            </Field>
          </div>
          <Check
            label="Repetir em dias da semana"
            checked={repeat}
            onChange={(checked) => {
              setValue("repeat", checked);
              if (checked && getValues("startDate") === getValues("endDate")) setValue("endDate", last);
            }}
          />
          {repeat && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">Quais dias desse período?</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                {weekLabels.map((label, day) => (
                  <Check
                    key={label}
                    label={label}
                    checked={weekdays.includes(day)}
                    onChange={(checked) => {
                      const current = getValues("weekdays");
                      setValue("weekdays", checked ? [...current, day] : current.filter((value) => value !== day));
                    }}
                  />
                ))}
              </div>
              <p className="text-xs text-app-muted">Marque somente os dias conhecidos. Nenhum dia é selecionado automaticamente.</p>
            </fieldset>
          )}
          <button type="submit" className={buttonClass}>
            Acrescentar indicação
          </button>
        </fieldset>
      </form>
      <div id={feedbackId}>
        {error && (
          <p role="alert" className="text-sm text-app-danger-text">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="text-sm">
            {notice}
          </p>
        )}
      </div>
      {priorityCount > 0 && (
        <ul className="max-h-64 space-y-2 overflow-y-auto text-sm" aria-label="Movimento informado por setor e data">
          {movementRows(priorities)
            .filter(({ priority }) => operationalPriority(priority))
            .map(({ priority, index }) => (
              <li key={index} className="flex flex-wrap items-center justify-between gap-2 border-t border-app-border py-2">
                <span className="min-w-0 break-words">
                  <strong className="font-medium">{priority.sector || "Toda a filial"}</strong> · {displayDate(priority.startDate)}
                  {priority.endDate !== priority.startDate ? `–${displayDate(priority.endDate)}` : ""} · {labels[priority.level]}
                </span>
                <button
                  type="button"
                  className={buttonClass}
                  disabled={disabled}
                  aria-label={`Remover indicação de ${priority.sector || "toda a filial"} em ${displayDate(priority.startDate)}`}
                  onClick={() =>
                    update(
                      priorities.filter((_, position) => position !== index),
                      "Indicação removida do rascunho. Salve e gere novamente para atualizar o planejamento.",
                    )
                  }
                >
                  Remover
                </button>
              </li>
            ))}
        </ul>
      )}
      {priorityCount > 0 && (
        <p className="text-xs text-app-muted">
          Nas mesmas datas, o movimento do setor prevalece sobre o da filial. A indicação orienta a distribuição da equipe, não representa demanda de pessoal
          medida. Alterações exigem nova geração.
        </p>
      )}
    </details>
  );
}
