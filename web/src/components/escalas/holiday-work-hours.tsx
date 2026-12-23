"use client";

import { type SubmitEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { buttonClass, controlClass, Field, primaryClass } from "./controls";
import styles from "./escalas.module.css";
import { requestWorkspaceJson } from "./workspace-client";
import { EscalaRequestError } from "./workspace-feedback-model";
import { displayDate } from "./workspace-model";

const endpoint = "/api/escalas/holiday-work-hours";
const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
const categorySchema = z.enum(["ENC", "EMPLOYEE"]);
const punchesSchema = z.tuple([z.string().regex(clock), z.string().regex(clock), z.string().regex(clock), z.string().regex(clock)]);
const dataSchema = z.object({
  canEdit: z.boolean(),
  days: z.array(z.object({ date: z.iso.date(), label: z.string(), entryAllowed: z.boolean(),
    employees: z.array(z.object({ id: z.string(), name: z.string(), category: categorySchema })) })),
  entries: z.array(z.object({
    date: z.iso.date(), employeeId: z.string(), category: categorySchema,
    workedMinutes: z.number().int().min(1).max(1439).nullable(), punches: punchesSchema.nullable(),
    version: z.number().int().positive(),
  })),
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
type Action =
  | { kind: "read"; preserve?: boolean }
  | { kind: "write"; expectedVersion: number | null; value: Value | null };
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
  } else if (!punchesSchema.safeParse(value.punches).success
    || value.punches.some((punch, index) => index > 0 && punch <= value.punches[index - 1])) {
    return "Preencha as quatro marcações em ordem, no mesmo dia. Para informar só a duração, escolha Total de horas.";
  }
  return "";
}

async function fetchHours({ workspaceId: id, revision, date, employeeId }: Scope, action: Action, signal: AbortSignal) {
  const result = action.kind === "read"
    ? await requestWorkspaceJson<unknown>(`${endpoint}?${new URLSearchParams({ id, revision: String(revision) })}`, { signal })
    : await requestWorkspaceJson<unknown>(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, signal,
      body: JSON.stringify({ id, revision, date, employeeId, expectedVersion: action.expectedVersion, value: action.value }) });
  const parsed = dataSchema.safeParse(result);
  const entry = parsed.success ? findEntry(parsed.data, { date, employeeId }) : undefined;
  const confirmed = action.kind === "read" || (action.value === null ? !entry : action.value.mode === "MARKED"
    ? entry?.category === "EMPLOYEE" && entry.workedMinutes === null
    : entry?.category === "ENC" && entry.workedMinutes !== null);
  if (!parsed.success || !confirmed) {
    throw new EscalaRequestError("INVALID_RESPONSE", 200, "Não foi possível conferir os lançamentos deste planejamento.");
  }
  return parsed.data;
}

export function HolidayWorkHours(props: Props) {
  return <HolidayHoursEditor key={JSON.stringify([props.workspaceId, props.revision, props.employeeId, props.date])} {...props} />;
}

function HolidayHoursEditor({ workspaceId, revision, employeeId, date, onSaved }: Props) {
  const titleId = useId();
  const [data, setData] = useState<Data | null>(null);
  const [mode, setMode] = useState<HoursValue["mode"]>("TOTAL");
  const [total, setTotal] = useState("");
  const [punches, setPunches] = useState<Punches>(emptyPunches);
  const [busy, setBusy] = useState(true);
  const [mustReload, setMustReload] = useState(false);
  const [remove, setRemove] = useState(false);
  const [error, setError] = useState("");
  const [validation, setValidation] = useState("");
  const [notice, setNotice] = useState("");
  const request = useRef<AbortController | null>(null);
  const firstInput = useRef<HTMLInputElement>(null);
  const requestError = useRef<HTMLParagraphElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const entry = findEntry(data, { date, employeeId });
  const day = data?.days.find(candidate => candidate.date === date);
  const person = day?.employees.find(candidate => candidate.id === employeeId);
  const category = entry?.category ?? person?.category;
  const canWrite = Boolean(data?.canEdit && day?.entryAllowed && person);
  const categoryChanged = Boolean(entry && entry.category !== person?.category);
  const canRecord = !categoryChanged && (person?.category === "ENC" || !entry);

  const run = useCallback(async (action: Action) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await fetchHours({ workspaceId, revision, employeeId, date }, action,
        AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]));
      if (request.current !== controller || controller.signal.aborted) return;
      const saved = findEntry(result, { date, employeeId });
      setData(result);
      setMustReload(false);
      setRemove(false);
      if (action.kind === "write" || !action.preserve) {
        setMode(saved?.punches ? "PUNCHES" : "TOTAL");
        setTotal(saved?.workedMinutes != null ? duration(saved.workedMinutes) : "");
        setPunches(saved?.punches ?? emptyPunches);
        setValidation("");
      }
      if (action.kind === "write") {
        if (!saved) {
          setNotice("Lançamento removido.");
          return { entry: null };
        }
        const { category, workedMinutes } = saved;
        setNotice(workedMinutes === null ? "Trabalho marcado para o relatório de 21 a 20."
          : `Horas registradas para o relatório de 21 a 20: ${duration(workedMinutes)}.`);
        return { entry: { category, workedMinutes } };
      }
      if (action.preserve) setNotice("Registro atual conferido. Revise o que foi digitado antes de salvar.");
    } catch (cause) {
      if (request.current !== controller || controller.signal.aborted) return;
      const known = cause instanceof EscalaRequestError && cause.code !== "INVALID_RESPONSE";
      const needsReview = action.kind === "write" && (!known || cause.status === 409 || cause.status >= 500);
      if (needsReview) setMustReload(true);
      setError(needsReview
        ? `${known ? cause.message : "Não foi possível confirmar a gravação."} O que você digitou foi mantido. Confira o registro atual antes de tentar novamente.`
        : known ? cause.message : "Não foi possível conferir as horas. Tente novamente.");
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }, [date, employeeId, revision, workspaceId]);

  useEffect(() => {
    void run({ kind: "read" });
    return () => {
      const current = request.current;
      request.current = null;
      current?.abort();
    };
  }, [run]);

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

  async function save(value: Value | null) {
    if (!canWrite || busy || mustReload || (value === null && !entry)) return;
    if (value && (!canRecord || (value.mode === "MARKED" ? person?.category !== "EMPLOYEE" : person?.category !== "ENC"))) return;
    const message = value && value.mode !== "MARKED" ? validate(value) : "";
    setValidation(message);
    if (message) {
      firstInput.current?.focus();
      return;
    }
    const result = await run({ kind: "write", expectedVersion: entry?.version ?? null, value });
    if (result) onSaved?.(result.entry);
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (remove) return;
    if (person?.category === "EMPLOYEE") void save({ mode: "MARKED" });
    else void save(mode === "TOTAL" ? { mode, total: total.trim() } : { mode, punches });
  }

  return <section aria-labelledby={titleId} aria-busy={busy} className={styles.stackSmall}>
    <div>
      <h3 id={titleId}>Trabalho no feriado</h3>
      <p className={styles.muted}>{displayDate(date)}{day && ` · ${day.label}`}{person && ` · ${person.name}`}</p>
      {category && <p className={styles.muted}>Categoria do lançamento: <strong>{category === "ENC" ? "ENC" : "Colaborador"}</strong></p>}
      <p className={styles.muted}>O registro aparece no relatório de 21 a 20 e não altera o funcionamento da loja nem a escala.</p>
    </div>
    {!data && busy && <p role="status">Conferindo lançamento…</p>}
    {error && <p ref={requestError} tabIndex={-1} role="alert" className={styles.errorText}>{error}</p>}
    {(!data && !busy || mustReload) && <div className={styles.actions}>
      <button type="button" className={buttonClass} disabled={busy} onClick={() => void run({ kind: "read", preserve: mustReload })}>Conferir registro atual</button>
    </div>}
    {day?.entryAllowed === false && <p>O cadastro deste feriado não permite lançamentos.</p>}
    {data && !person && !entry && day?.entryAllowed !== false && <p>Não é possível lançar horas para este colaborador neste feriado.</p>}
    {entry && (entry.workedMinutes === null ? <p>Trabalho registrado, sem horas informadas.</p>
      : <p>Total registrado: <strong>{duration(entry.workedMinutes)}</strong></p>)}
    {(person || entry) && !data?.canEdit && <p className={styles.muted}>Disponível somente para consulta nesta revisão.</p>}
    {notice && <p role="status">{notice}</p>}
    {canWrite && <form className={styles.stackSmall} onSubmit={submit} noValidate>
      {categoryChanged && <p className={styles.muted}>A categoria do colaborador mudou. Remova o lançamento anterior para registrar na categoria atual.</p>}
      {canRecord && person?.category === "ENC" ? <>
        <Field label="Como informar">{id => <select id={id} className={controlClass} value={mode} disabled={busy || remove}
          onChange={event => { setMode(event.currentTarget.value === "PUNCHES" ? "PUNCHES" : "TOTAL"); setValidation(""); }}>
          <option value="TOTAL">Total de horas</option><option value="PUNCHES">Quatro marcações</option>
        </select>}</Field>
        {mode === "TOTAL" ? <Field label="Total trabalhado" hint="Use HH:MM, por exemplo 06:30." error={validation || undefined}>
          {(id, aria) => <input ref={firstInput} id={id} className={controlClass} value={total} onChange={event => setTotal(event.currentTarget.value)}
            maxLength={5} required disabled={busy || remove} {...aria} />}
        </Field> : <div className={styles.rosterToolbar}>{labels.map((label, index) => <Field key={label} label={label}
          error={index === 0 ? validation || undefined : undefined}>
          {(id, aria) => <input ref={index === 0 ? firstInput : undefined} id={id} type="time" className={controlClass} value={punches[index]}
            onChange={event => { const next: Punches = [...punches]; next[index] = event.currentTarget.value; setPunches(next); }}
            required disabled={busy || remove} {...aria} />}
        </Field>)}</div>}
      </> : !entry && <p className={styles.muted}>Para o colaborador, marque apenas que houve trabalho neste feriado.</p>}
      {remove ? <div className={styles.stackSmall}>
        <p>Remover somente este lançamento de trabalho no feriado? As marcações da escala continuam como estão.</p>
        <div className={styles.actions}>
          <button type="button" className={buttonClass} disabled={busy || mustReload} onClick={() => void save(null)}>Confirmar remoção</button>
          <button ref={keepButton} type="button" className={buttonClass} disabled={busy} onClick={() => setRemove(false)}>Manter lançamento</button>
        </div>
      </div> : <div className={styles.actions}>
        {canRecord && <button ref={saveButton} type="submit" className={primaryClass} disabled={busy || mustReload}>
          {busy ? "Salvando…" : person?.category === "ENC" ? "Salvar horas" : "Marcar trabalho"}
        </button>}
        {entry && <button ref={removeButton} type="button" className={buttonClass} disabled={busy || mustReload} onClick={() => setRemove(true)}>Remover lançamento</button>}
      </div>}
    </form>}
  </section>;
}
