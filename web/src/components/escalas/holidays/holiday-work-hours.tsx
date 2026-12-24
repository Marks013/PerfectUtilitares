"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { buttonClass, controlClass, Field, primaryClass } from "../controls";
import holidayHoursStyles from "./holiday-work-hours.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { requestWorkspaceJson } from "../workspace/workspace-client";
import { EscalaRequestError } from "../workspace/workspace-feedback-model";
import { displayDate } from "../workspace/workspace-model";

const endpoint = "/api/escalas/holiday-work-hours";
const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
const categorySchema = z.enum(["ENC", "EMPLOYEE"]);
const punchesSchema = z.tuple([z.string().regex(clock), z.string().regex(clock), z.string().regex(clock), z.string().regex(clock)]);
const dataSchema = z.object({
  canEdit: z.boolean(),
  days: z.array(
    z.object({
      date: z.iso.date(),
      label: z.string(),
      entryAllowed: z.boolean(),
      employees: z.array(z.object({ id: z.string(), name: z.string(), category: categorySchema })),
    }),
  ),
  entries: z.array(
    z.object({
      date: z.iso.date(),
      employeeId: z.string(),
      category: categorySchema,
      workedMinutes: z.number().int().min(1).max(1439).nullable(),
      punches: punchesSchema.nullable(),
      version: z.number().int().positive(),
    }),
  ),
});
type Data = z.infer<typeof dataSchema>;
type Entry = Data["entries"][number];
type Punches = NonNullable<Entry["punches"]>;
type HoursValue = { mode: "TOTAL"; total: string } | { mode: "PUNCHES"; punches: Punches };
type Value = HoursValue | { mode: "MARKED" };
type SavedEntry = Pick<Entry, "category" | "workedMinutes">;
type Props = {
  workspaceId: string;
  revision: number;
  employeeId: string;
  date: string;
  onSaved?: (entry: SavedEntry | null) => void;
};
type Scope = Omit<Props, "onSaved">;
type Action = { kind: "read" } | { kind: "write"; expectedVersion: number | null; value: Value | null };
const labels = ["Entrada", "Saída para intervalo", "Retorno do intervalo", "Saída final"] as const;
const emptyPunches: Punches = ["", "", "", ""];

function minutes(time: string) {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

function duration(value: number) {
  return `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
}

function findEntry(result: Data | null, { date, employeeId }: Pick<Props, "date" | "employeeId">) {
  return result?.entries.find(entry => entry.date === date && entry.employeeId === employeeId);
}

function validate(value: HoursValue) {
  if (value.mode === "TOTAL") {
    if (!clock.test(value.total) || minutes(value.total) < 1) {
      return "Informe uma duração de 00:01 a 23:59, no formato HH:MM.";
    }
  } else if (!punchesSchema.safeParse(value.punches).success || value.punches.some((punch, index) => index > 0 && punch <= value.punches[index - 1])) {
    return "Preencha as quatro marcações em ordem, no mesmo dia. Para informar só a duração, escolha Total de horas.";
  }
  return "";
}

async function fetchHours({ workspaceId: id, revision, date, employeeId }: Scope, action: Action, signal: AbortSignal) {
  const result =
    action.kind === "read"
      ? await requestWorkspaceJson<unknown>(`${endpoint}?${new URLSearchParams({ id, revision: String(revision) })}`, { signal })
      : await requestWorkspaceJson<unknown>(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal,
          body: JSON.stringify({ id, revision, date, employeeId, expectedVersion: action.expectedVersion, value: action.value }),
        });
  const parsed = dataSchema.safeParse(result);
  const entry = parsed.success ? findEntry(parsed.data, { date, employeeId }) : undefined;
  const confirmed =
    action.kind === "read" ||
    (action.value === null
      ? !entry
      : action.value.mode === "MARKED"
        ? entry?.category === "EMPLOYEE" && entry.workedMinutes === null
        : entry?.category === "ENC" && entry.workedMinutes !== null);
  if (!parsed.success || !confirmed) {
    throw new EscalaRequestError("INVALID_RESPONSE", 200, "Não foi possível conferir os lançamentos deste planejamento.");
  }
  return parsed.data;
}

function formValues(entry: Entry | undefined): { mode: HoursValue["mode"]; total: string; punches: Punches } {
  return {
    mode: entry?.punches ? "PUNCHES" : "TOTAL",
    total: entry?.workedMinutes != null ? duration(entry.workedMinutes) : "",
    punches: entry?.punches ?? emptyPunches,
  };
}

/** Recusa do servidor com texto próprio; o resto usa a mensagem genérica da operação. */
const knownRefusal = (cause: unknown) => (cause instanceof EscalaRequestError && cause.code !== "INVALID_RESPONSE" ? cause : undefined);

const limited = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(20_000)]);

export function HolidayWorkHours(props: Props) {
  return <HolidayHoursEditor key={JSON.stringify([props.workspaceId, props.revision, props.employeeId, props.date])} {...props} />;
}

function HolidayHoursEditor({ workspaceId, revision, employeeId, date, onSaved }: Props) {
  const titleId = useId();
  const [mustReload, setMustReload] = useState(false);
  const [remove, setRemove] = useState(false);
  const [writeError, setError] = useState("");
  const [notice, setNotice] = useState("");
  const {
    register,
    control,
    handleSubmit,
    reset,
    setError: setFieldError,
    clearErrors,
    formState: { errors },
  } = useForm({
    defaultValues: formValues(undefined),
  });
  const mode = useWatch({ control, name: "mode" });
  const queryClient = useQueryClient();
  const queryKey = ["escalas", "holiday-hours", workspaceId, revision, employeeId, date];
  const scope = { workspaceId, revision, employeeId, date };
  // Só relê a pedido: a versão lida é a que autoriza a próxima gravação.
  const hours = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchHours(scope, { kind: "read" }, limited(signal)),
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const writing = useMutation({
    gcTime: 0,
    mutationFn: ({ action, signal }: { action: Action; signal: AbortSignal }) => fetchHours(scope, action, limited(signal)),
  });
  const data = hours.data;
  const busy = hours.isFetching || writing.isPending;
  const readError = hours.isError && !hours.isFetching ? (knownRefusal(hours.error)?.message ?? "Não foi possível conferir as horas. Tente novamente.") : "";
  const error = writeError || readError;
  const request = useRef<AbortController | null>(null);
  const filled = useRef(false);
  const requestError = useRef<HTMLParagraphElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const entry = findEntry(data ?? null, { date, employeeId });
  const day = data?.days.find(candidate => candidate.date === date);
  const person = day?.employees.find(candidate => candidate.id === employeeId);
  const category = entry?.category ?? person?.category;
  const canWrite = Boolean(data?.canEdit && day?.entryAllowed && person);
  const categoryChanged = Boolean(entry && entry.category !== person?.category);
  const canRecord = !categoryChanged && (person?.category === "ENC" || !entry);

  // A primeira leitura preenche o formulário; conferências posteriores mantêm o que foi digitado.
  useLayoutEffect(() => {
    if (!data || filled.current) return;
    filled.current = true;
    reset(formValues(findEntry(data, { date, employeeId })));
  }, [data, date, employeeId, reset]);
  useEffect(
    () => () => {
      request.current?.abort();
      request.current = null;
    },
    [],
  );
  useEffect(() => {
    if (busy) return;
    if (remove) {
      returnFocus.current = true;
      keepButton.current?.focus();
    } else if (returnFocus.current) {
      returnFocus.current = false;
      (removeButton.current ?? saveButton.current)?.focus();
    }
  }, [busy, remove]);
  useEffect(() => {
    if (error) requestError.current?.focus();
  }, [error]);

  async function reload() {
    if (request.current) return;
    const preserve = mustReload;
    setError("");
    setNotice("");
    const result = await hours.refetch({ cancelRefetch: false });
    if (!result.isSuccess) return;
    setMustReload(false);
    setRemove(false);
    if (preserve) setNotice("Registro atual conferido. Revise o que foi digitado antes de salvar.");
  }

  async function write(expectedVersion: number | null, value: Value | null) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setNotice("");
    try {
      const result = await writing.mutateAsync({ action: { kind: "write", expectedVersion, value }, signal: controller.signal });
      if (controller.signal.aborted) return;
      const saved = findEntry(result, { date, employeeId });
      queryClient.setQueryData(queryKey, result);
      setMustReload(false);
      setRemove(false);
      reset(formValues(saved));
      if (!saved) {
        setNotice("Lançamento removido.");
        return { entry: null };
      }
      const { category, workedMinutes } = saved;
      setNotice(
        workedMinutes === null ? "Trabalho marcado para o relatório de 21 a 20." : `Horas registradas para o relatório de 21 a 20: ${duration(workedMinutes)}.`,
      );
      return { entry: { category, workedMinutes } };
    } catch (cause) {
      if (controller.signal.aborted) return;
      const known = knownRefusal(cause);
      const needsReview = !known || known.status === 409 || known.status >= 500;
      if (needsReview) setMustReload(true);
      setError(
        needsReview
          ? `${known ? known.message : "Não foi possível confirmar a gravação."} O que você digitou foi mantido. Confira o registro atual antes de tentar novamente.`
          : known.message,
      );
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  async function save(value: Value | null) {
    if (!canWrite || busy || mustReload || (value === null && !entry)) return;
    if (value && (!canRecord || (value.mode === "MARKED" ? person?.category !== "EMPLOYEE" : person?.category !== "ENC"))) return;
    const message = value && value.mode !== "MARKED" ? validate(value) : "";
    clearErrors();
    if (message) {
      setFieldError(value?.mode === "PUNCHES" ? "punches.0" : "total", { message }, { shouldFocus: true });
      return;
    }
    const result = await write(entry?.version ?? null, value);
    if (result) onSaved?.(result.entry);
  }

  const submit = handleSubmit(values => {
    if (remove) return;
    if (person?.category === "EMPLOYEE") void save({ mode: "MARKED" });
    else void save(values.mode === "TOTAL" ? { mode: "TOTAL", total: values.total.trim() } : { mode: "PUNCHES", punches: values.punches });
  });

  return (
    <section aria-labelledby={titleId} aria-busy={busy} className={layoutStyles.stackSmall}>
      <div>
        <h3 id={titleId}>Trabalho no feriado</h3>
        <p className={textStyles.muted}>
          {displayDate(date)}
          {day && ` · ${day.label}`}
          {person && ` · ${person.name}`}
        </p>
        {category && (
          <p className={textStyles.muted}>
            Categoria do lançamento: <strong>{category === "ENC" ? "ENC" : "Colaborador"}</strong>
          </p>
        )}
        <p className={textStyles.muted}>O registro aparece no relatório de 21 a 20 e não altera o funcionamento da loja nem a escala.</p>
      </div>
      {!data && busy && <p role="status">Conferindo lançamento…</p>}
      {error && (
        <p ref={requestError} tabIndex={-1} role="alert" className={textStyles.errorText}>
          {error}
        </p>
      )}
      {((!data && !busy) || mustReload) && (
        <div className={layoutStyles.actions}>
          <button type="button" className={buttonClass} disabled={busy} onClick={() => void reload()}>
            Conferir registro atual
          </button>
        </div>
      )}
      {day?.entryAllowed === false && <p>O cadastro deste feriado não permite lançamentos.</p>}
      {data && !person && !entry && day?.entryAllowed !== false && <p>Não é possível lançar horas para este colaborador neste feriado.</p>}
      {entry &&
        (entry.workedMinutes === null ? (
          <p>Trabalho registrado, sem horas informadas.</p>
        ) : (
          <p>
            Total registrado: <strong>{duration(entry.workedMinutes)}</strong>
          </p>
        ))}
      {(person || entry) && !data?.canEdit && <p className={textStyles.muted}>Disponível somente para consulta nesta revisão.</p>}
      {notice && <p role="status">{notice}</p>}
      {canWrite && (
        <form className={layoutStyles.stackSmall} onSubmit={submit} noValidate>
          {categoryChanged && (
            <p className={textStyles.muted}>A categoria do colaborador mudou. Remova o lançamento anterior para registrar na categoria atual.</p>
          )}
          {canRecord && person?.category === "ENC" ? (
            <>
              <Field label="Como informar">
                {id => (
                  <select id={id} className={controlClass} disabled={busy || remove} {...register("mode", { onChange: () => clearErrors() })}>
                    <option value="TOTAL">Total de horas</option>
                    <option value="PUNCHES">Quatro marcações</option>
                  </select>
                )}
              </Field>
              {mode === "TOTAL" ? (
                <Field label="Total trabalhado" hint="Use HH:MM, por exemplo 06:30." error={errors.total?.message}>
                  {(id, aria) => <input id={id} className={controlClass} maxLength={5} required disabled={busy || remove} {...register("total")} {...aria} />}
                </Field>
              ) : (
                <div className={holidayHoursStyles.rosterToolbar}>
                  {labels.map((label, index) => (
                    <Field key={label} label={label} error={index === 0 ? errors.punches?.[0]?.message : undefined}>
                      {(id, aria) => (
                        <input
                          id={id}
                          type="time"
                          className={controlClass}
                          required
                          disabled={busy || remove}
                          {...register(`punches.${index as 0 | 1 | 2 | 3}`)}
                          {...aria}
                        />
                      )}
                    </Field>
                  ))}
                </div>
              )}
            </>
          ) : (
            !entry && <p className={textStyles.muted}>Para o colaborador, marque apenas que houve trabalho neste feriado.</p>
          )}
          {remove ? (
            <div className={layoutStyles.stackSmall}>
              <p>Remover somente este lançamento de trabalho no feriado? As marcações da escala continuam como estão.</p>
              <div className={layoutStyles.actions}>
                <button type="button" className={buttonClass} disabled={busy || mustReload} onClick={() => void save(null)}>
                  Confirmar remoção
                </button>
                <button ref={keepButton} type="button" className={buttonClass} disabled={busy} onClick={() => setRemove(false)}>
                  Manter lançamento
                </button>
              </div>
            </div>
          ) : (
            <div className={layoutStyles.actions}>
              {canRecord && (
                <button ref={saveButton} type="submit" className={primaryClass} disabled={busy || mustReload}>
                  {busy ? "Salvando…" : person?.category === "ENC" ? "Salvar horas" : "Marcar trabalho"}
                </button>
              )}
              {entry && (
                <button ref={removeButton} type="button" className={buttonClass} disabled={busy || mustReload} onClick={() => setRemove(true)}>
                  Remover lançamento
                </button>
              )}
            </div>
          )}
        </form>
      )}
    </section>
  );
}
