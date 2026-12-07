"use client";

import { useEffect, useId, useRef, useState } from "react";
import { readShiftSegments, segmentsFromShiftName, type ShiftFieldError } from "./shift-editor-validation";
import { useEscalaClientAccess } from "./access-context";
import { escalaCatalogActions } from "@/lib/escalas/access-contracts";
import { isDate } from "@/lib/escalas/dates";
import { applyLocalHolidayCalendar, holidayCalendarFor } from "@/lib/escalas/calendar";
import { effectiveWorkDayLimit } from "@/lib/escalas/labor-rules";
import { isDecember2026Cutover } from "@/lib/escalas/planning-calendar";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest-configuration";
import styles from "./escalas.module.css";
import type { EscalaInput, EscalaPolicy, EscalaShift } from "@/lib/escalas/types";
import { buttonClass, controlClass, Field, panelClass, primaryClass } from "./controls";
import { clock } from "./workspace-model";
import { DecemberTransitionRestOption, LaborPolicyFields, ShortMealSimulation } from "./labor-policy-fields";
import { ShiftSummary } from "./shift-summary";
import { exceedsShiftWorkBlock, TURNO_WORK_BLOCK_LIMIT_CLOCK } from "@/lib/escalas/shift-catalog/domain";
import { assertLocalShiftCatalogIntegrity, isLocalShiftReferenced, localShiftMealIssue } from "@/lib/escalas/shift-catalog/local-integrity";

function DateList({ label, value, onChange }: { label: string; value: string[]; onChange: (dates: string[]) => void }) {
  const [text, setText] = useState(value.join(", "));
  const [error, setError] = useState("");
  return (
    <div><Field label={label} hint="Datas AAAA-MM-DD separadas por vírgula. Aplicadas ao sair do campo.">
      {(id) => (
        <input
          id={id}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onBlur={() => {
            const dates = [...new Set(text.split(",").map(date => date.trim()).filter(Boolean))];
            if (dates.some(date => !isDate(date))) { setError("Há uma data incompleta ou inválida. Complete no formato AAAA-MM-DD; as datas anteriores foram preservadas."); return; }
            setError(""); onChange(dates);
          }}
          className={controlClass}
        />
      )}
    </Field>{error && <p role="alert" className={styles.errorText}>{error}</p>}</div>
  );
}

export function Rules({ input, disabled, draft = false, onChange }: { input: EscalaInput; disabled: boolean; draft?: boolean; onChange: (input: EscalaInput) => void }) {
  function change<K extends keyof EscalaPolicy>(field: K, value: EscalaPolicy[K]) {
    onChange({ ...input, policy: { ...input.policy, reviewed: false, [field]: value } });
  }
  const calendar = holidayCalendarFor(input);
  const hoursOnly = input.generationMode === "HOURS_ONLY";
  const fixedWeekend = usesFixedWeekendProfile(input);
  const transition = !fixedWeekend && isDecember2026Cutover(input);
  return <section className={panelClass} aria-labelledby="escala-rules-title">
    <div><h2 id="escala-rules-title" className={styles.sectionTitle}>Premissas da simulação</h2><p className={styles.subtitle}>O algoritmo aplica os descansos e preserva as restrições informadas. Nada aqui precisa ser preenchido para gerar um rascunho.</p></div>
    <dl className="grid grid-cols-2 gap-3 text-sm lg:grid-cols-4">
      {!hoursOnly && <div><dt className="text-[color:var(--app-muted)]">Regime</dt><dd className="font-semibold">{fixedWeekend ? "Trabalho de segunda a sexta"
        : transition && input.policy.allowSingleRestDec2026Transition ? "5×2 · 1 ou 2 folgas de 13 a 19/12" : "5 dias + 2 folgas"}</dd></div>}
      <div><dt className="text-[color:var(--app-muted)]">Jornada escolhida</dt><dd className="font-semibold">{input.defaultWeeklyHours}h · {input.defaultWeeklyHours === 42 && input.mixed42Sectors?.length ? "distribuição mista por setor" : clock(input.defaultWeeklyHours * 12) + " por dia no modelo uniforme"}</dd></div>
      <div><dt className="text-[color:var(--app-muted)]">Entre jornadas</dt><dd className="font-semibold">{clock(input.policy.minInterShiftMinutes)} mínimas</dd></div>
      {!hoursOnly && <div><dt className="text-[color:var(--app-muted)]">Sequência máxima</dt><dd className="font-semibold">{effectiveWorkDayLimit(input.policy)} dias</dd></div>}
    </dl>
    {input.policy.maxConsecutiveWorkDays > 5 && <p className={styles.errorText}>Esta revisão usa um limite antigo de {input.policy.maxConsecutiveWorkDays} dias. O modelo 5×2 permite no máximo cinco dias consecutivos. Gere novamente para conferir a grade com esse limite.</p>}
    <fieldset disabled={disabled} className={styles.stackSmall}>
      {draft && transition && <DecemberTransitionRestOption input={input} onChange={onChange} />}
      <ShortMealSimulation input={input} onChange={onChange} />
      <details className={styles.stackSmall}>
        <summary className={styles.disclosureTrigger}>{hoursOnly ? "Consultar calendário e regras dos dias já registrados" : "Calendário e regras da filial"}</summary>
      <Field label="Calendário de feriados">{id => <select id={id} className={controlClass} value={input.policy.calendarMode ?? "MANUAL"} onChange={event => {
        const calendarMode = event.target.value as "LOCAL" | "MANUAL";
        const next = { ...input, policy: { ...input.policy, calendarMode, reviewed: false } };
        onChange(calendarMode === "LOCAL" ? applyLocalHolidayCalendar(next) : next);
      }}>
        <option value="LOCAL">Local automático · {calendar.label}</option><option value="MANUAL">Manual · usar as datas informadas</option>
      </select>}</Field>
      <p className={styles.muted}>{input.policy.calendarMode !== "LOCAL" ? "Usa as datas informadas abaixo, sem acrescentar o calendário local." : `Referência local: ${calendar.label}. Fechamento padrão em 01/01, 01/05 e 25/12. Os demais feriados são sinalizados. ${fixedWeekend ? "Os sábados e domingos são folgas fixas da filial." : "As folgas de domingo continuam no rodízio."}`}</p>
      <details className="space-y-4 border-t border-[color:var(--app-border)] pt-2">
        <summary className={styles.disclosureTrigger}>Datas especiais da filial</summary>
        <DateList label="Datas de fechamento obrigatório" value={input.policy.closedDates} onChange={(value) => change("closedDates", value)} />
        <DateList label="Feriados do período" value={input.policy.holidayDates} onChange={(value) => change("holidayDates", value)} />
        <p className={styles.muted}>O sistema aplica os limites de descanso e refeição da filial ao gerar. As regras já registradas foram preservadas.</p>
      </details>
      <LaborPolicyFields input={input} onChange={onChange} />
      </details>
    </fieldset>
  </section>;
}

type SegmentDraft = {
  key: string;
  start: string;
  end: string;
  kind: EscalaShift["segments"][number]["kind"];
};

function ShiftEditor({
  shift,
  onSave,
  onCancel,
}: {
  shift: EscalaShift;
  onSave: (shift: EscalaShift) => void;
  onCancel: () => void;
}) {
  const form = useRef<HTMLFormElement>(null);
  const errorId = useId();
  const [fieldError, setFieldError] = useState<ShiftFieldError | null>(null);
  const [name, setName] = useState(shift.name);
  const [segments, setSegments] = useState<SegmentDraft[]>(
    shift.segments.map((segment) => ({
      ...segment,
      key: `${shift.id}-${segment.start}-${segment.end}`,
      start: clock(segment.start),
      end: clock(segment.end),
    })),
  );
  const [error, setError] = useState("");
  const preview = readShiftSegments(segments);
  const workBlocks = "segments" in preview ? preview.segments
    .filter(segment => segment.kind === "WORK").map(segment => segment.end - segment.start) : [];
  useEffect(() => { if (fieldError) form.current?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus(); }, [fieldError]);
  function change(index: number, patch: Partial<SegmentDraft>) {
    setSegments((previous) =>
      previous.map((segment, position) => (position === index ? { ...segment, ...patch } : segment)),
    );
  }
  return (
    <form
      ref={form}
      className="space-y-4 border-t border-[color:var(--app-border)] pt-4"
      onSubmit={(event) => {
        event.preventDefault();
        try {
          const parsed = preview;
          if ("error" in parsed) { setFieldError(parsed.error); setError(parsed.error.message); return; }
          setFieldError(null); setError("");
          const labels = parsed.segments.filter(segment => segment.kind === "WORK").map(segment => `${clock(segment.start)} ${clock(segment.end)}`);
          const derived = labels.join(" ");
          const autoName = derived.length <= 100 ? derived : `${labels[0]} … ${labels.at(-1)}`;
          const label = name.trim() && !segmentsFromShiftName(name) ? name.trim() : autoName;
          onSave({ ...shift, name: label, segments: parsed.segments });
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : "Confira os horários.");
        }
      }}
    >
      <Field label="Nome do turno (opcional)" hint="Digite quatro marcações, como 08:00 12:00 14:00 18:24, para preencher os períodos. Se deixar em branco, o horário vira o nome.">
        {(id) => (
          <input
            id={id}
            maxLength={100}
            value={name}
            onChange={(event) => {
              const value = event.target.value;
              setName(value);
              const inferred = segmentsFromShiftName(value);
              if (inferred) {
                setSegments(inferred.map((segment, index) => ({ ...segment, key: `${shift.id}-clock-${index}` })));
                setFieldError(null);
                setError("");
              }
            }}
            className={controlClass}
          />
        )}
      </Field>
      <p className={styles.muted}>
        Use HH:MM. Após a meia-noite, continue a contagem: 25:00 significa 01:00 do dia seguinte. Refeições e pausas não
        cobrem atendimento.
      </p>
      {segments.map((segment, index) => (
        <div key={segment.key} className="grid items-end gap-3 sm:grid-cols-4">
          <Field label={`Período ${index + 1}`}>
            {(id) => (
              <select
                id={id}
                value={segment.kind}
                onChange={(event) =>
                  change(index, {
                    kind: event.target.value as SegmentDraft["kind"],
                  })
                }
                className={controlClass}
              >
                <option value="WORK">Trabalho</option>
                <option value="BREAK">Intervalo não remunerado</option>
                <option value="PAID_BREAK">Pausa remunerada</option>
              </select>
            )}
          </Field>
          <Field label={segment.kind === "BREAK" ? `Início do intervalo ${index + 1}` : segment.kind === "WORK" && index === 0
            ? "Entrada" : segment.kind === "WORK" && segments[index - 1]?.kind === "BREAK" ? "Retorno do intervalo" : `Início do período ${index + 1}`}>
            {(id) => (
              <input
                id={id}
                required
                inputMode="numeric"
                maxLength={5}
                value={segment.start}
                aria-invalid={fieldError?.index === index && fieldError.field === "start"}
                aria-describedby={fieldError?.index === index && fieldError.field === "start" ? `${errorId}-${index}-start` : undefined}
                onChange={(event) => change(index, { start: event.target.value })}
                className={controlClass}
              />
            )}
          </Field>
          {fieldError?.index === index && fieldError.field === "start" && <p id={`${errorId}-${index}-start`} role="alert" className={styles.errorText}>{fieldError.message}</p>}
          <Field label={segment.kind === "BREAK" ? `Fim do intervalo ${index + 1}` : segment.kind === "WORK" && segments[index + 1]?.kind === "BREAK"
            ? "Saída para o intervalo" : segment.kind === "WORK" && index === segments.length - 1 ? "Saída final" : `Fim do período ${index + 1}`}>
            {(id) => (
              <input
                id={id}
                required
                inputMode="numeric"
                maxLength={5}
                value={segment.end}
                aria-invalid={fieldError?.index === index && fieldError.field === "end"}
                aria-describedby={fieldError?.index === index && fieldError.field === "end" ? `${errorId}-${index}-end` : undefined}
                onChange={(event) => change(index, { end: event.target.value })}
                className={controlClass}
              />
            )}
          </Field>
          {fieldError?.index === index && fieldError.field === "end" && <p id={`${errorId}-${index}-end`} role="alert" className={styles.errorText}>{fieldError.message}</p>}
          <button
            type="button"
            className={buttonClass}
            onClick={() => setSegments((previous) => previous.filter((_, position) => position !== index))}
          >
            Remover período {index + 1}
          </button>
        </div>
      ))}
      {workBlocks.length > 0 && <p role="status">Tempo trabalhado: <strong>{workBlocks.map(clock).join(" + ")}{workBlocks.length > 1
        ? ` = ${clock(workBlocks.reduce((total, minutes) => total + minutes, 0))}` : ""}</strong>.</p>}
      {"segments" in preview && exceedsShiftWorkBlock(preview) && <p className={styles.errorText}>Novos períodos de trabalho podem ter no máximo {TURNO_WORK_BLOCK_LIMIT_CLOCK}.</p>}
      {"segments" in preview && localShiftMealIssue(preview) && <p className={styles.errorText}>{localShiftMealIssue(preview)}</p>}
      {error && !fieldError && (
        <p role="alert" className={styles.errorText}>
          {error}
        </p>
      )}
      <div className={styles.actions}>
        <button
          type="button"
          className={buttonClass}
          disabled={segments.length >= 12}
          onClick={() =>
            setSegments((previous) => [...previous, { key: crypto.randomUUID(), start: "", end: "", kind: "WORK" }])
          }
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

export function Shifts({
  input,
  disabled,
  onChange,
}: {
  input: EscalaInput;
  disabled: boolean;
  onChange: (input: EscalaInput) => void;
}) {
  const [editing, setEditing] = useState<EscalaShift | null>(null);
  const [removing, setRemoving] = useState<EscalaShift | null>(null);
  const access = useEscalaClientAccess();
  if (!access || !escalaCatalogActions(access, input.branchCode).canDefine) return null;
  return (
    <section className={panelClass} aria-labelledby="escala-shifts-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="escala-shifts-title" className={styles.sectionTitle}>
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
      <ShiftSummary input={input} disabled={disabled}
        onEdit={(shift) => { setRemoving(null); setEditing(shift); }}
        onRemove={(shift) => { setEditing(null); setRemoving(shift); }} />
      {removing && <div className={styles.stackSmall}>
        {isLocalShiftReferenced(input, removing.id)
          ? <p role="alert" className={styles.errorText}>Este turno está em uso. Atualize as referências da equipe e da grade antes de excluir.</p>
          : <>
            <p>Excluir “{removing.name}” deste rascunho? As revisões salvas anteriores não serão alteradas.</p>
            <button type="button" className={buttonClass} disabled={disabled} onClick={() => {
              const next = { ...input, shifts: input.shifts.filter(item => item.id !== removing.id) };
              assertLocalShiftCatalogIntegrity(input, next);
              onChange(next);
              setRemoving(null);
            }}>Confirmar exclusão</button>
          </>}
        <button type="button" className={buttonClass} onClick={() => setRemoving(null)}>Cancelar exclusão</button>
      </div>}
      {editing && (
        <fieldset disabled={disabled}>
          <ShiftEditor
            key={editing.id}
            shift={editing}
            onCancel={() => setEditing(null)}
            onSave={(shift) => {
              const next = {
                ...input,
                shifts: input.shifts.some((item) => item.id === shift.id)
                  ? input.shifts.map((item) => item.id === shift.id ? shift : item)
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
