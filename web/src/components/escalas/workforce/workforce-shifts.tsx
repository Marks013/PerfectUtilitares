"use client";

import { useInfiniteQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import { effectiveScheduleMode } from "@/lib/escalas/imports/fpre136-schedule";
import { workforceShiftLoadCheck } from "@/lib/escalas/workforce/global-workforce-shift-load";
import { dailyMinuteCeiling, legalWeeklyHours, maximumMealMinutes } from "@/lib/escalas/validation/labor-rules";
import type { TurnoCatalogEntryDto, TurnoCatalogPageDto, TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import {
  clockMinutes,
  fitsTurnoWorkBlockLimit,
  readTurnoClockMarks,
  TURNO_WORK_BLOCK_LIMIT_CLOCK,
  turnoClockMealIssue,
  turnoClockWorkMinutes,
} from "@/lib/escalas/shift-catalog/domain";
import { buttonClass, controlClass, Field, primaryClass } from "../controls";
import disclosureStyles from "../styles/disclosure.module.css";
import formStyles from "../styles/form.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { catalogError, catalogRequest } from "../shift-catalog/client";
import catalogStyles from "../shift-catalog/flow.module.css";
import { revealCatalogError } from "../shift-catalog/use-catalog-task";
import type { WorkforceAbsence, WorkforceBranchShift, WorkforceChange, WorkforcePerson } from "./workforce-panel-client";
import { clock } from "../workspace/workspace-model";

function shiftLabel(shift: WorkforceBranchShift) {
  const periods = shift.segments.filter(segment => segment.kind === "WORK");
  const minutes = periods.reduce((sum, { start, end }) => sum + end - start, 0);
  const ranges = periods.length ? periods.map(({ start, end }) => `${clock(start)}–${clock(end)}`).join(" / ") : "Sem período de trabalho";
  return `${ranges} · ${clock(minutes)} de trabalho`;
}

function importedClockLabel(reference: string) {
  if (!reference.trim()) return "Sem marcações no arquivo";
  const periods = reference
    .trim()
    .split(/\s*\/\s*/)
    .filter(period => !/^00:00\s*-\s*00:00$/.test(period));
  return periods.length ? periods.join(" / ") : "Sem expediente";
}

function restriction(person: WorkforcePerson, absences: WorkforceAbsence[], today: string) {
  if (person.listed === false || (person.dismissedFrom && person.dismissedFrom <= today) || (person.employee.activeFrom && person.employee.activeFrom > today))
    return "Colaborador fora da equipe ativa.";
  if (!isEscalaPlanningParticipant(person.employee)) return "Colaborador fora do planejamento da filial.";
  if (untimed(person.employee)) return "Colaborador sem controle de horário.";
  if (absences.some(item => item.registration === person.employee.registration && item.startDate <= today && (!item.endDate || item.endDate >= today))) {
    return "Colaborador em afastamento vigente.";
  }
  return null;
}

const untimed = (person: WorkforcePerson["employee"]) =>
  effectiveScheduleMode(person) === "UNTIMED" || /^00:00(?:\s*(?:[-/]\s*)?00:00){3}$/.test(person.sourceSchedule?.weekday.trim() ?? "");

function shiftRestriction(marks: TurnoClockMarks, today: string) {
  const start = clockMinutes(marks[0]),
    end = clockMinutes(marks[marks[3] === "00:00" ? 1 : 3]);
  if (!readTurnoClockMarks(marks.join(" ")) || start === null || end === null) return "Confira a ordem das marcações do mesmo dia";
  const [before, after] = turnoClockWorkMinutes(marks);
  if (!fitsTurnoWorkBlockLimit(marks)) {
    const longest = after && marks[1] === marks[2] ? before + after : Math.max(before, after);
    return `Período contínuo de ${clock(longest)}. O limite é ${TURNO_WORK_BLOCK_LIMIT_CLOCK}`;
  }
  const mealIssue = turnoClockMealIssue(marks);
  if (mealIssue) return mealIssue;
  const meal = after ? Number(clockMinutes(marks[2])) - Number(clockMinutes(marks[1])) : 0;
  if (before + after > 360 && meal > maximumMealMinutes({}, today)) return `Intervalo de ${clock(meal)}. Para o padrão da Base Global, use até 02:00`;
  if (start < 300 || end > 1320)
    return `Horário de ${marks[0]} a ${marks[marks[3] === "00:00" ? 1 : 3]}. Para usar horário noturno, confira a vigência no planejamento`;
  const dayLimit = Math.min(dailyMinuteCeiling(today), legalWeeklyHours(today) * 12);
  if (before + after > dayLimit) return `Horário de ${clock(before + after)}. A jornada padrão vigente permite até ${clock(dayLimit)}`;
  return null;
}

export function WorkforceShifts({
  branchCode,
  person,
  absences,
  shifts,
  registeredClock,
  canEdit,
  disabled,
  mutate,
  expanded = false,
}: {
  branchCode: string;
  person: WorkforcePerson;
  absences: WorkforceAbsence[];
  shifts: WorkforceBranchShift[];
  registeredClock?: TurnoCatalogEntryDto;
  canEdit: boolean;
  disabled: boolean;
  mutate: (command: WorkforceChange) => Promise<boolean>;
  /** Na ficha, a troca do horário padrão já começa aberta. */
  expanded?: boolean;
}) {
  const { register, control, setValue, handleSubmit } = useForm({ defaultValues: { search: "", code: "" } });
  const code = useWatch({ control, name: "code" });
  /** Busca enviada; `null` enquanto o texto digitado ainda não foi consultado. */
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [review, setReview] = useState(false);
  /** Falha que continua à vista enquanto o texto da busca é corrigido. */
  const [keptError, setKeptError] = useState("");
  const errorRef = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const { employee } = person;
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const unavailable = restriction(person, absences, today);
  const mayEdit = canEdit && !unavailable;
  const queryKey = ["escalas", "turnos", "workforce", branchCode, employee.registration, submitted];
  const catalog = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) => {
      const query = new URLSearchParams({ branchCode, search: submitted ?? "", limit: "100" });
      if (pageParam) query.set("cursor", pageParam);
      return catalogRequest<TurnoCatalogPageDto>(`/api/escalas/turnos?${query}`, { signal });
    },
    initialPageParam: "",
    getNextPageParam: last => last.nextCursor ?? undefined,
    enabled: mayEdit && submitted !== null,
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const lastPage = catalog.data?.pages.at(-1);
  const error = catalog.isError && !catalog.isFetching ? catalogError(catalog.error) : keptError;
  useLayoutEffect(() => {
    if (error && errorRef.current) revealCatalogError(errorRef.current);
  }, [error]);
  const byId = new Map(shifts.map(shift => [shift.id, shift]));
  const loaded = new Map(catalog.data?.pages.flatMap(page => page.entries).map(entry => [entry.code, entry]));
  const entries = [...loaded.values()].filter(shift => !shift.archived);
  const options = registeredClock && !entries.some(entry => entry.code === registeredClock.code) ? [registeredClock, ...entries] : entries;
  const checkLoad = workforceShiftLoadCheck(employee, shifts, today);
  const optionRestriction = new Map(
    options.map(shift => {
      const [before, after] = turnoClockWorkMinutes(shift.markings);
      return [shift.code, shiftRestriction(shift.markings, today) ?? checkLoad(before + after)?.message];
    }),
  );
  const compatible = options.filter(shift => !optionRestriction.get(shift.code));
  const unavailableOptions = options.filter(shift => optionRestriction.get(shift.code));
  const chosen = compatible.find(shift => String(shift.code) === code);
  const fixed = employee.fixedImportedShiftId ? byId.get(employee.fixedImportedShiftId) : undefined;
  const references = [...new Set([...(employee.shiftIds ?? []), ...(employee.originalShiftIds ?? [])])].flatMap(id => {
    const shift = byId.get(id);
    return shift ? [shiftLabel(shift)] : [];
  });
  const busy = disabled || catalog.isFetching;
  const mayConfirm = Boolean(mayEdit && chosen && !busy);

  const consult = handleSubmit(values => {
    if (!mayEdit || busy) return;
    setValue("code", "");
    setReview(false);
    setKeptError("");
    const term = values.search.trim();
    if (term !== submitted) {
      setSubmitted(term);
      return;
    }
    // Mesma busca de novo: volta à primeira página.
    queryClient.setQueryData<InfiniteData<TurnoCatalogPageDto, string>>(
      queryKey,
      data => data && { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) },
    );
    void catalog.refetch();
  });

  async function confirm() {
    if (!mayConfirm || !review || !chosen) return;
    if (await mutate({ action: "SET_PERSON_SHIFT", registration: employee.registration, catalogCode: chosen.code, expectedMarkings: chosen.markings })) {
      setReview(false);
    }
  }

  return (
    <section className={`${disclosureStyles.disclosure} ${layoutStyles.stackSmall}`} aria-label="Horários do colaborador">
      <h4 className={formStyles.fieldLabel}>Horários do colaborador</h4>
      <dl className={layoutStyles.formGrid}>
        {employee.sourceSchedule && (
          <div>
            <dt className={formStyles.fieldLabel}>Referência do RH (FPRE136)</dt>
            <dd className={textStyles.muted}>
              Dias úteis · {untimed(employee) ? "Sem controle de horário" : importedClockLabel(employee.sourceSchedule.weekday)}
            </dd>
            <dd className={textStyles.muted}>Sábado · {importedClockLabel(employee.sourceSchedule.saturday)}</dd>
          </div>
        )}
        <div>
          <dt className={formStyles.fieldLabel}>Horário padrão do colaborador</dt>
          <dd className={textStyles.muted}>
            {untimed(employee)
              ? "Sem controle de horário"
              : fixed
                ? shiftLabel(fixed)
                : references.length
                  ? [...new Set(references)].join("; ")
                  : "Nenhum horário definido"}
          </dd>
        </div>
      </dl>
      <p className={textStyles.muted}>Confira a proposta do mês em Montar escala.</p>
      {(unavailable || !canEdit) && <p className={textStyles.muted}>{unavailable ?? "Seu acesso permite consultar o horário padrão."}</p>}
      {mayEdit && (
        <details open={expanded || undefined}>
          <summary className={disclosureStyles.disclosureTrigger}>{fixed ? "Alterar horário padrão" : "Definir horário padrão"}</summary>
          <div className={layoutStyles.stackSmall}>
            <p className={textStyles.muted}>
              Escolha um horário do catálogo para este colaborador. Sincronize os rascunhos em “Atualizar somente o necessário” para usar o novo padrão.
            </p>
            <form className={layoutStyles.stackSmall} onSubmit={consult}>
              <Field label="Buscar no catálogo global" hint="Busque pelo código ou pelas marcações. Em branco, lista os turnos ativos.">
                {(id, accessibility) => (
                  <input
                    id={id}
                    {...accessibility}
                    type="search"
                    className={controlClass}
                    maxLength={48}
                    disabled={busy}
                    {...register("search", {
                      onChange: () => {
                        setKeptError(error);
                        setSubmitted(null);
                        setValue("code", "");
                        setReview(false);
                      },
                    })}
                  />
                )}
              </Field>
              <button type="submit" className={buttonClass} disabled={busy}>
                Buscar horários
              </button>
            </form>
            {catalog.isFetching && <p role="status">Consultando catálogo global…</p>}
            {error && (
              <div ref={errorRef} role="alert" tabIndex={-1} className={textStyles.errorText}>
                {error}
              </div>
            )}
            {lastPage && !entries.length && <p role="status">A busca não encontrou horários ativos. Confira o código ou as marcações.</p>}
            {lastPage && options.length > 0 && !compatible.length && (
              <p role="status">
                Nenhum horário compatível nesta lista. Confira os motivos abaixo, busque pelo seu horário{catalog.hasNextPage ? " ou carregue mais opções" : ""}
                .
              </p>
            )}
            {!!compatible.length && (
              <fieldset className={catalogStyles.filterOptions} disabled={busy}>
                <legend className={formStyles.fieldLabel}>Novo horário padrão</legend>
                <ul className={catalogStyles.rows}>
                  {compatible.map(shift => (
                    <li key={shift.code}>
                      <label className={formStyles.check}>
                        <input
                          className={formStyles.checkInput}
                          type="radio"
                          name={`workforce-clock-${branchCode}-${employee.registration}`}
                          value={shift.code}
                          checked={code === String(shift.code)}
                          onChange={() => {
                            setValue("code", String(shift.code));
                            setReview(false);
                          }}
                        />
                        <span>
                          {shift.code} · {catalogClockLabel(shift.markings)}
                          {shift.code === registeredClock?.code && " · conferido agora"}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </fieldset>
            )}
            {!!unavailableOptions.length && (
              <details>
                <summary className={disclosureStyles.disclosureTrigger}>Ver horários incompatíveis ({unavailableOptions.length})</summary>
                <ul>
                  {unavailableOptions.map(shift => (
                    <li key={shift.code}>
                      {shift.code} · {catalogClockLabel(shift.markings)} — {optionRestriction.get(shift.code)}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {catalog.hasNextPage && (
              <button type="button" className={buttonClass} disabled={busy} onClick={() => void catalog.fetchNextPage()}>
                Carregar mais horários
              </button>
            )}
            {review && chosen ? (
              <div className={layoutStyles.stackSmall}>
                <p role="status">
                  Salvar {chosen.code} · {catalogClockLabel(chosen.markings)} como horário padrão de {employee.name}?
                </p>
                <div className={layoutStyles.actions}>
                  <button type="button" className={primaryClass} disabled={!mayConfirm} onClick={() => void confirm()}>
                    Confirmar horário padrão
                  </button>
                  <button type="button" className={buttonClass} disabled={disabled} onClick={() => setReview(false)}>
                    Cancelar alteração
                  </button>
                </div>
              </div>
            ) : (
              chosen && (
                <button type="button" className={buttonClass} disabled={!mayConfirm} onClick={() => setReview(true)}>
                  Conferir horário padrão
                </button>
              )
            )}
          </div>
        </details>
      )}
    </section>
  );
}

function catalogClockLabel(marks: TurnoClockMarks) {
  const [first, last] = turnoClockWorkMinutes(marks);
  return `${marks[0]}–${marks[1]}${last ? ` / ${marks[2]}–${marks[3]}` : ""} · ${clock(first + last)} de trabalho`;
}

export function WorkforceNewBranchShift({ disabled, mutate }: { disabled: boolean; mutate: (command: WorkforceChange) => Promise<boolean> }) {
  const { register, control, setValue, handleSubmit } = useForm({ defaultValues: { markings: "" } });
  const input = useWatch({ control, name: "markings" });
  const [review, setReview] = useState(false);
  const trimmed = input.trim();
  const marks = readTurnoClockMarks(trimmed.split(/\s+/).length === 2 ? `${trimmed} 00:00 00:00` : trimmed);
  const issue = review && marks ? shiftRestriction(marks, new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" })) : null;

  async function save() {
    if (disabled || !review || !marks || issue) return;
    setReview(false);
    if (await mutate({ action: "CREATE_BRANCH_SHIFT", markings: marks, confirm: true })) setValue("markings", "");
  }

  return (
    <details className={disclosureStyles.disclosure}>
      <summary className={disclosureStyles.disclosureTrigger}>Cadastrar horário no catálogo global</summary>
      <div className={layoutStyles.stackSmall}>
        <p className={textStyles.muted}>O turno recebe um código único e fica disponível para todas as filiais. O cadastro não atribui o horário a ninguém.</p>
        <form
          className={layoutStyles.stackSmall}
          onSubmit={handleSubmit(() => {
            if (!disabled) setReview(true);
          })}
        >
          <Field label="Marcações do horário" hint="Exemplo: 08:00 12:00 14:00 18:24. Se não houver intervalo, informe apenas entrada e saída.">
            {id => (
              <input
                id={id}
                className={controlClass}
                disabled={disabled}
                required
                maxLength={35}
                {...register("markings", { onChange: () => setReview(false) })}
              />
            )}
          </Field>
          {review && !marks && (
            <p role="alert" className={textStyles.errorText}>
              Informe as marcações em ordem, no formato HH:MM.
            </p>
          )}
          {issue && (
            <p role="alert" className={textStyles.errorText}>
              {issue}.
            </p>
          )}
          {review && marks && !issue ? (
            <div className={layoutStyles.stackSmall}>
              <p role="status">Cadastrar {catalogClockLabel(marks)}?</p>
              <div className={layoutStyles.actions}>
                <button type="button" className={primaryClass} disabled={disabled} onClick={() => void save()}>
                  Confirmar cadastro do horário
                </button>
                <button type="button" className={buttonClass} disabled={disabled} onClick={() => setReview(false)}>
                  Voltar
                </button>
              </div>
            </div>
          ) : (
            <button type="submit" className={buttonClass} disabled={disabled || !trimmed}>
              Conferir novo horário
            </button>
          )}
        </form>
      </div>
    </details>
  );
}
