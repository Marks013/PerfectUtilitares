"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { useId, useState } from "react";
import { useFieldArray, useForm, useWatch } from "react-hook-form";
import { readShiftSegments, segmentsFromShiftName } from "../roster/shift-editor-validation";
import { useEscalaClientAccess } from "../access-context";
import { escalaCatalogActions } from "@/lib/escalas/access/access-contracts";
import { effectiveWorkDayLimit } from "@/lib/escalas/validation/labor-rules";
import { isDecember2026Cutover } from "@/lib/escalas/planning-calendar";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import type { EscalaInput, EscalaShift } from "@/lib/escalas/types";
import { buttonClass, controlClass, Field, panelClass, primaryClass } from "../controls";
import { clock } from "../workspace/workspace-model";
import { DecemberTransitionRestOption, LaborPolicyFields, ShortMealSimulation } from "./labor-policy-fields";
import { HolidayCalendarFields } from "../holidays/holiday-calendar-fields";
import { ShiftSummary } from "../roster/shift-summary";
import { exceedsShiftWorkBlock, planningMealContext, TURNO_WORK_BLOCK_LIMIT_CLOCK, type TurnoMealContext } from "@/lib/escalas/shift-catalog/domain";
import { assertLocalShiftCatalogIntegrity, isLocalShiftReferenced, localShiftMealIssue } from "@/lib/escalas/shift-catalog/local-integrity";

export function Rules({
  input,
  disabled,
  draft = false,
  onChange,
  holidaysHref,
}: {
  input: EscalaInput;
  disabled: boolean;
  draft?: boolean;
  onChange: (input: EscalaInput) => void;
  holidaysHref?: string;
}) {
  const hoursOnly = input.generationMode === "HOURS_ONLY";
  const fixedWeekend = usesFixedWeekendProfile(input);
  const transition = !fixedWeekend && isDecember2026Cutover(input);
  return (
    <section className={panelClass} aria-labelledby="escala-rules-title">
      <div>
        <h2 id="escala-rules-title" className={textStyles.sectionTitle}>
          Premissas da simulação
        </h2>
        <p className={textStyles.subtitle}>
          O algoritmo aplica os descansos e preserva as restrições informadas. Nada aqui precisa ser preenchido para gerar um rascunho.
        </p>
      </div>
      <dl className="grid grid-cols-2 gap-3 text-sm lg:grid-cols-4">
        {!hoursOnly && (
          <div>
            <dt className="text-app-muted">Regime</dt>
            <dd className="font-semibold">
              {fixedWeekend
                ? "Trabalho de segunda a sexta"
                : transition && input.policy.allowSingleRestDec2026Transition
                  ? "5×2 · 1 ou 2 folgas de 13 a 19/12"
                  : "5 dias + 2 folgas"}
            </dd>
          </div>
        )}
        <div>
          <dt className="text-app-muted">Jornada escolhida</dt>
          <dd className="font-semibold">
            {input.defaultWeeklyHours}h ·{" "}
            {input.defaultWeeklyHours === 42 && input.mixed42Sectors?.length
              ? "distribuição mista por setor"
              : `${clock(input.defaultWeeklyHours * 12)} por dia no modelo uniforme`}
          </dd>
        </div>
        <div>
          <dt className="text-app-muted">Entre jornadas</dt>
          <dd className="font-semibold">{clock(input.policy.minInterShiftMinutes)} mínimas</dd>
        </div>
        {!hoursOnly && (
          <div>
            <dt className="text-app-muted">Sequência máxima</dt>
            <dd className="font-semibold">{effectiveWorkDayLimit(input.policy)} dias</dd>
          </div>
        )}
      </dl>
      {input.policy.maxConsecutiveWorkDays > 5 && (
        <p className={textStyles.errorText}>
          Esta revisão usa um limite antigo de {input.policy.maxConsecutiveWorkDays} dias. O modelo 5×2 permite no máximo cinco dias consecutivos. Gere
          novamente para conferir a grade com esse limite.
        </p>
      )}
      <HolidayCalendarFields input={input} disabled={disabled} fixedWeekend={fixedWeekend} onChange={onChange} holidaysHref={holidaysHref} />
      <fieldset disabled={disabled} className={layoutStyles.stackSmall}>
        {draft && transition && <DecemberTransitionRestOption input={input} onChange={onChange} />}
        <ShortMealSimulation input={input} onChange={onChange} />
        <details className={layoutStyles.stackSmall}>
          <summary className={disclosureStyles.disclosureTrigger}>{hoursOnly ? "Consultar regras dos dias já registrados" : "Demais regras da filial"}</summary>
          <LaborPolicyFields input={input} onChange={onChange} />
        </details>
      </fieldset>
    </section>
  );
}

type SegmentDraft = {
  start: string;
  end: string;
  kind: EscalaShift["segments"][number]["kind"];
};

function ShiftEditor({
  shift,
  mealContext,
  onSave,
  onCancel,
}: {
  shift: EscalaShift;
  mealContext?: TurnoMealContext;
  onSave: (shift: EscalaShift) => void;
  onCancel: () => void;
}) {
  const errorId = useId();
  // Os erros só mudam numa nova conferência: digitar no campo não apaga o aviso.
  const {
    register,
    control,
    handleSubmit,
    setError,
    clearErrors,
    formState: { errors },
  } = useForm<{ name: string; segments: SegmentDraft[] }>({
    reValidateMode: "onSubmit",
    defaultValues: {
      name: shift.name,
      segments: shift.segments.map(segment => ({ kind: segment.kind, start: clock(segment.start), end: clock(segment.end) })),
    },
  });
  const { fields, append, remove, replace } = useFieldArray({ control, name: "segments" });
  const segments = useWatch({ control, name: "segments" });
  const preview = readShiftSegments(segments);
  const workBlocks = "segments" in preview ? preview.segments.filter(segment => segment.kind === "WORK").map(segment => segment.end - segment.start) : [];
  const submit = handleSubmit(values => {
    try {
      const parsed = readShiftSegments(values.segments);
      if ("error" in parsed) {
        setError(`segments.${parsed.error.index}.${parsed.error.field}`, { message: parsed.error.message }, { shouldFocus: true });
        return;
      }
      const labels = parsed.segments.filter(segment => segment.kind === "WORK").map(segment => `${clock(segment.start)} ${clock(segment.end)}`);
      const derived = labels.join(" ");
      const autoName = derived.length <= 100 ? derived : `${labels[0]} … ${labels.at(-1)}`;
      const label = values.name.trim() && !segmentsFromShiftName(values.name) ? values.name.trim() : autoName;
      onSave({ ...shift, name: label, segments: parsed.segments });
    } catch (cause) {
      setError("root", { message: clientErrorMessage(cause, "Confira os horários.") });
    }
  });
  return (
    <form className="space-y-4 border-t border-app-border pt-4" onSubmit={submit}>
      <Field
        label="Nome do turno (opcional)"
        hint="Digite quatro marcações, como 08:00 12:00 14:00 18:24, para preencher os períodos. Se deixar em branco, o horário vira o nome."
      >
        {id => (
          <input
            id={id}
            maxLength={100}
            {...register("name", {
              onChange: event => {
                const inferred = segmentsFromShiftName(event.target.value);
                if (!inferred) return;
                replace(inferred);
                clearErrors();
              },
            })}
            className={controlClass}
          />
        )}
      </Field>
      <p className={textStyles.muted}>
        Use HH:MM. Após a meia-noite, continue a contagem: 25:00 significa 01:00 do dia seguinte. Refeições e pausas não cobrem atendimento.
      </p>
      {fields.map((item, index) => {
        const segment = segments[index] ?? item;
        const startError = errors.segments?.[index]?.start?.message;
        const endError = errors.segments?.[index]?.end?.message;
        return (
          <div key={item.id} className="grid items-end gap-3 sm:grid-cols-4">
            <Field label={`Período ${index + 1}`}>
              {id => (
                <select id={id} {...register(`segments.${index}.kind`)} className={controlClass}>
                  <option value="WORK">Trabalho</option>
                  <option value="BREAK">Intervalo não remunerado</option>
                  <option value="PAID_BREAK">Pausa remunerada</option>
                </select>
              )}
            </Field>
            <Field
              label={
                segment.kind === "BREAK"
                  ? `Início do intervalo ${index + 1}`
                  : segment.kind === "WORK" && index === 0
                    ? "Entrada"
                    : segment.kind === "WORK" && segments[index - 1]?.kind === "BREAK"
                      ? "Retorno do intervalo"
                      : `Início do período ${index + 1}`
              }
            >
              {id => (
                <input
                  id={id}
                  required
                  inputMode="numeric"
                  maxLength={5}
                  {...register(`segments.${index}.start`)}
                  aria-invalid={Boolean(startError)}
                  aria-describedby={startError ? `${errorId}-${index}-start` : undefined}
                  className={controlClass}
                />
              )}
            </Field>
            {startError && (
              <p id={`${errorId}-${index}-start`} role="alert" className={textStyles.errorText}>
                {startError}
              </p>
            )}
            <Field
              label={
                segment.kind === "BREAK"
                  ? `Fim do intervalo ${index + 1}`
                  : segment.kind === "WORK" && segments[index + 1]?.kind === "BREAK"
                    ? "Saída para o intervalo"
                    : segment.kind === "WORK" && index === segments.length - 1
                      ? "Saída final"
                      : `Fim do período ${index + 1}`
              }
            >
              {id => (
                <input
                  id={id}
                  required
                  inputMode="numeric"
                  maxLength={5}
                  {...register(`segments.${index}.end`)}
                  aria-invalid={Boolean(endError)}
                  aria-describedby={endError ? `${errorId}-${index}-end` : undefined}
                  className={controlClass}
                />
              )}
            </Field>
            {endError && (
              <p id={`${errorId}-${index}-end`} role="alert" className={textStyles.errorText}>
                {endError}
              </p>
            )}
            <button type="button" className={buttonClass} onClick={() => remove(index)}>
              Remover período {index + 1}
            </button>
          </div>
        );
      })}
      {workBlocks.length > 0 && (
        <p role="status">
          Tempo trabalhado:{" "}
          <strong>
            {workBlocks.map(clock).join(" + ")}
            {workBlocks.length > 1 ? ` = ${clock(workBlocks.reduce((total, minutes) => total + minutes, 0))}` : ""}
          </strong>
          .
        </p>
      )}
      {"segments" in preview && exceedsShiftWorkBlock(preview) && (
        <p className={textStyles.errorText}>Novos períodos de trabalho podem ter no máximo {TURNO_WORK_BLOCK_LIMIT_CLOCK}.</p>
      )}
      {"segments" in preview && localShiftMealIssue(preview, mealContext) && (
        <p className={textStyles.errorText}>{localShiftMealIssue(preview, mealContext)}</p>
      )}
      {errors.root && (
        <p role="alert" className={textStyles.errorText}>
          {errors.root.message}
        </p>
      )}
      <div className={layoutStyles.actions}>
        <button
          type="button"
          className={buttonClass}
          disabled={fields.length >= 12}
          onClick={() => append({ start: "", end: "", kind: "WORK" }, { shouldFocus: false })}
        >
          Adicionar período
        </button>
        <button type="submit" className={primaryClass}>
          Aplicar turno
        </button>
        <button type="button" className={buttonClass} onClick={onCancel}>
          Cancelar
        </button>
      </div>
    </form>
  );
}

export function Shifts({ input, disabled, onChange }: { input: EscalaInput; disabled: boolean; onChange: (input: EscalaInput) => void }) {
  const [editing, setEditing] = useState<EscalaShift | null>(null);
  const [removing, setRemoving] = useState<EscalaShift | null>(null);
  const access = useEscalaClientAccess();
  if (!access || !escalaCatalogActions(access, input.branchCode).canDefine) return null;
  return (
    <section className={panelClass} aria-labelledby="escala-shifts-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="escala-shifts-title" className={textStyles.sectionTitle}>
          Turnos disponíveis para a proposta
        </h2>
        <button
          type="button"
          className={buttonClass}
          disabled={disabled}
          onClick={() => {
            setRemoving(null);
            setEditing({
              id: crypto.randomUUID(),
              name: "",
              segments: [
                { start: 480, end: 720, kind: "WORK" },
                { start: 720, end: 780, kind: "BREAK" },
                { start: 780, end: 780 + input.defaultWeeklyHours * 12 - 240, kind: "WORK" },
              ],
            });
          }}
        >
          Adicionar turno
        </button>
      </div>
      <ShiftSummary
        input={input}
        disabled={disabled}
        onEdit={shift => {
          setRemoving(null);
          setEditing(shift);
        }}
        onRemove={shift => {
          setEditing(null);
          setRemoving(shift);
        }}
      />
      {removing && (
        <div className={layoutStyles.stackSmall}>
          {isLocalShiftReferenced(input, removing.id) ? (
            <p role="alert" className={textStyles.errorText}>
              Este turno está em uso. Atualize as referências da equipe e da grade antes de excluir.
            </p>
          ) : (
            <>
              <p>Excluir “{removing.name}” deste rascunho? As revisões salvas anteriores não serão alteradas.</p>
              <button
                type="button"
                className={buttonClass}
                disabled={disabled}
                onClick={() => {
                  const next = { ...input, shifts: input.shifts.filter(item => item.id !== removing.id) };
                  assertLocalShiftCatalogIntegrity(input, next);
                  onChange(next);
                  setRemoving(null);
                }}
              >
                Confirmar exclusão
              </button>
            </>
          )}
          <button type="button" className={buttonClass} onClick={() => setRemoving(null)}>
            Cancelar exclusão
          </button>
        </div>
      )}
      {editing && (
        <fieldset disabled={disabled}>
          <ShiftEditor
            key={editing.id}
            shift={editing}
            mealContext={planningMealContext(input)}
            onCancel={() => setEditing(null)}
            onSave={shift => {
              const next = {
                ...input,
                shifts: input.shifts.some(item => item.id === shift.id)
                  ? input.shifts.map(item => (item.id === shift.id ? shift : item))
                  : [...input.shifts, shift],
              };
              assertLocalShiftCatalogIntegrity(input, next);
              onChange(next);
              setEditing(null);
            }}
          />
        </fieldset>
      )}
    </section>
  );
}
