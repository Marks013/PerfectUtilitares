"use client";

import { useState } from "react";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import type { RestOnlyClockContext } from "@/lib/escalas/rest/rest-only-clock-error";
import { escalaDuration } from "@/lib/escalas/dates";
import type { TurnoClockMarks, TurnoSwapPreviewDto } from "@/lib/escalas/shift-catalog/contracts";
import { planningMealContext } from "@/lib/escalas/shift-catalog/domain";
import { buttonClass, controlClass, Field, panelClass, primaryClass } from "../controls";
import feedbackStyles from "../styles/feedback.module.css";
import formStyles from "../styles/form.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { catalogPost, catalogRequest } from "../shift-catalog/client";
import { ShiftSwapReviewFeedback } from "../shift-catalog/shift-swap-feedback";
import { CatalogScope, useCatalogTask } from "../shift-catalog/use-catalog-task";
import { saveTypedClock, type TypedClockOutcome } from "./missing-clock-flow";
import { checkTypedClock, clockStartDate, missingClockPeople, visibleMissingClock, type MissingClockPerson } from "./missing-clock-model";
import { displayDate } from "../workspace/workspace-model";

type Marks = [string, string, string, string];
const FIELDS = ["Entrada", "Saída para o intervalo", "Volta do intervalo", "Saída final"] as const;
const EMPTY: Marks = ["", "", "", ""];

/**
 * Saving one person's clock clears the generation problem that opened this prompt. The list stays here until every
 * person is done, or until another proposal or problem takes its place.
 */
export function MissingClockPanel({
  clock,
  superseded,
  onApplied,
  ...props
}: Omit<Parameters<typeof MissingClockPrompt>[0], "clock"> & {
  clock: RestOnlyClockContext | undefined;
  superseded: boolean;
}) {
  const [kept, setKept] = useState<RestOnlyClockContext | null>(null);
  if (kept && (superseded || (clock && clock !== kept))) setKept(null);
  const shown = visibleMissingClock(clock, kept, superseded);
  if (!shown) return null;
  return (
    <MissingClockPrompt
      {...props}
      clock={shown}
      onApplied={saved => {
        const accepted = onApplied(saved);
        if (accepted) setKept(shown);
        return accepted;
      }}
    />
  );
}

/**
 * Opens when the rest suggestion cannot run because someone has no clock of the required length (typically a person back
 * from leave). The user types a valid clock; it is matched with the catalog, registered only when the person may do so,
 * saved as the person's clock from the first day of the plan, and the planning can then continue.
 */
export function MissingClockPrompt({
  workspace,
  clock,
  allowed,
  disabled,
  onApplied,
  onContinue,
}: {
  workspace: EscalaWorkspace;
  clock: RestOnlyClockContext;
  allowed: boolean;
  disabled: boolean;
  onApplied: (saved: EscalaWorkspace) => boolean;
  onContinue: () => void;
}) {
  return (
    <CatalogScope allowed={allowed && workspace.status === "DRAFT" && workspace.canEdit}>
      <Session workspace={workspace} clock={clock} disabled={disabled} onApplied={onApplied} onContinue={onContinue} />
    </CatalogScope>
  );
}

function Session({ workspace, clock, disabled, onApplied, onContinue }: Omit<Parameters<typeof MissingClockPrompt>[0], "allowed">) {
  const task = useCatalogTask();
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
  const [values, setValues] = useState<Readonly<Record<string, Marks>>>({});
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [review, setReview] = useState<{ employeeId: string; value: TurnoSwapPreviewDto } | null>(null);
  const [register, setRegister] = useState<{ employeeId: string; markings: TurnoClockMarks } | null>(null);
  const people = missingClockPeople(clock, workspace.input);
  const pending = people.filter(person => !done.has(person.employeeId));
  const meal = planningMealContext(workspace.input);

  function change(person: MissingClockPerson, index: number, value: string) {
    const next = [...(values[person.employeeId] ?? EMPTY)] as Marks;
    next[index] = value;
    setValues({ ...values, [person.employeeId]: next });
    setErrors({ ...errors, [person.employeeId]: "" });
    setReview(null);
    setRegister(null);
    task.invalidate();
  }

  async function save(person: MissingClockPerson, confirmedRegistration: boolean) {
    const typed = checkTypedClock(values[person.employeeId] ?? EMPTY, person.requiredMinutes, meal);
    if (!typed.ok) {
      setErrors({ ...errors, [person.employeeId]: typed.message });
      return;
    }
    const employee = workspace.input.employees.find(item => item.id === person.employeeId);
    const from = employee && clockStartDate(workspace.input, employee, person.from);
    if (!employee || !from) {
      setErrors({ ...errors, [person.employeeId]: "Não há uma data da grade para iniciar este horário." });
      return;
    }
    const key = typed.markings;
    await task.run<TypedClockOutcome>(
      `Conferindo o horário de ${person.name}…`,
      signal =>
        saveTypedClock({
          workspace,
          employeeId: employee.id,
          markings: key,
          from,
          confirmedRegistration,
          signal,
          get: (url, current) => catalogRequest(url, { signal: current }),
          post: (url, body, current) => catalogPost(url, body, current),
        }),
      result => {
        if (result.kind === "ask") {
          setRegister({ employeeId: person.employeeId, markings: typed.markings });
          return;
        }
        if (result.kind === "review") {
          setReview({ employeeId: person.employeeId, value: result.preview });
          return;
        }
        if (!onApplied(result.saved))
          throw new Error(`O horário foi salvo na revisão ${result.saved.revision}. A tela mudou durante a gravação. Confira a revisão salva.`);
        setDone(previous => new Set([...previous, person.employeeId]));
        setReview(null);
        setRegister(null);
      },
      { focusOnError: true },
    );
  }

  if (!people.length) return null;
  return (
    <section className={panelClass} aria-labelledby="missing-clock-title">
      <h3 id="missing-clock-title" className={textStyles.sectionTitle}>
        Informe um horário válido
      </h3>
      {pending.length > 0 ? (
        <p className={textStyles.muted}>
          As folgas não foram sugeridas porque {pending.length === 1 ? "esta pessoa não tem" : "estas pessoas não têm"} um horário cadastrado com a duração
          diária da jornada. Digite o horário correto: ele passa a valer a partir da data indicada em cada pessoa e as folgas são sugeridas em seguida.
        </p>
      ) : (
        <p role="status">Horários salvos. Já é possível gerar as folgas.</p>
      )}
      {task.error && (
        <div ref={task.errorRef} role="alert" tabIndex={-1} className={`${textStyles.errorText} ${feedbackStyles.feedbackFocus}`}>
          <p>{task.error}</p>
        </div>
      )}
      {pending.map(person => {
        const marks = values[person.employeeId] ?? EMPTY;
        const own = review?.employeeId === person.employeeId ? review.value : null;
        const from = (() => {
          const employee = workspace.input.employees.find(item => item.id === person.employeeId);
          return employee && clockStartDate(workspace.input, employee, person.from);
        })();
        return (
          <fieldset key={person.employeeId} className={layoutStyles.stackSmall} disabled={disabled || Boolean(task.busy)}>
            <legend className={formStyles.fieldLabel}>
              {person.registration} · {person.name}
            </legend>
            <p className={textStyles.muted}>
              Jornada diária exigida: {person.requiredMinutes.map(escalaDuration).join(" ou ")}. Horários cadastrados:{" "}
              {person.availableMinutes.length ? person.availableMinutes.map(escalaDuration).join(", ") : "nenhum"}.
              {person.payrollLoad && ` Jornada de ${person.payrollLoad}.`}
              {from && ` Vale a partir de ${displayDate(from)}.`}
            </p>
            <div className="flex flex-wrap gap-3">
              {FIELDS.map((label, index) => (
                <Field key={label} label={label}>
                  {id => (
                    <input
                      id={id}
                      type="time"
                      step={60}
                      className={controlClass}
                      value={marks[index]}
                      onChange={event => change(person, index, event.target.value)}
                    />
                  )}
                </Field>
              ))}
            </div>
            <p className={textStyles.muted}>Para uma jornada curta, sem intervalo, deixe a volta e a saída final em branco.</p>
            {errors[person.employeeId] && (
              <p role="alert" className={textStyles.errorText}>
                {errors[person.employeeId]}
              </p>
            )}
            {own && (
              <ShiftSwapReviewFeedback validationIssues={own.validationIssues} canApply={own.canApply} hasRemainingPlanErrors={own.hasRemainingPlanErrors} />
            )}
            {register?.employeeId === person.employeeId ? (
              <div className={layoutStyles.actions}>
                <p role="status">Este horário ainda não existe no catálogo. Ele será cadastrado como um código novo e permanente. Confirma?</p>
                <button type="button" className={primaryClass} onClick={() => void save(person, true)}>
                  Cadastrar e salvar horário
                </button>
                <button type="button" className={buttonClass} onClick={() => setRegister(null)}>
                  Voltar
                </button>
              </div>
            ) : (
              <div className={layoutStyles.actions}>
                <button type="button" className={primaryClass} onClick={() => void save(person, false)}>
                  Conferir e salvar horário
                </button>
              </div>
            )}
          </fieldset>
        );
      })}
      {task.busy && <p role="status">{task.busy}</p>}
      {pending.length === 0 && (
        <div className={layoutStyles.actions}>
          <button type="button" className={primaryClass} disabled={disabled} onClick={onContinue}>
            Gerar folgas agora
          </button>
        </div>
      )}
    </section>
  );
}
