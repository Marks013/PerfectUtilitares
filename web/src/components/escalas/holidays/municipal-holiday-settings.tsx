"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { isDate } from "@/lib/escalas/dates";
import {
  municipalHolidayCalendarEntries,
  type MunicipalHolidayPreview,
  municipalHolidayPreviewSchema,
} from "@/lib/escalas/holidays/municipal-holiday-admin-preview";
import {
  type HolidayWorkChanges,
  type HolidayWorkDenials,
  holidayWorkDenialsSchema,
  municipalHolidaySettingsSchema,
  type MunicipalHolidaySettings,
} from "@/lib/escalas/holidays/municipal-holiday-settings";
import { canDisplayEscalaAction, isEscalaAdministrator, useEscalaClientAccess } from "../access-context";
import { buttonClass, Check, controlClass, Field, primaryClass } from "../controls";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import holidayLayout from "./municipal-holiday-layout.module.css";
import { displayDate } from "../workspace/workspace-model";

const endpoint = "/api/escalas/feriados";
const municipalities = {
  UMUARAMA: { label: "Umuarama-PR", scope: "Todas as filiais, exceto a filial 02." },
  ICARAIMA: { label: "Icaraíma-PR", scope: "Apenas a filial 02." },
} as const;
type Municipality = keyof MunicipalHolidaySettings;
type CalendarDraft = { revision: number; settings: MunicipalHolidaySettings; holidayWorkChanges: HolidayWorkChanges; calendarChanged: boolean };
type CalendarView = Pick<CalendarDraft, "revision" | "settings"> & { writesEnabled: boolean; holidayWorkDenials: HolidayWorkDenials };
type RequestResult = { data: CalendarView } | { error: string; conflict?: boolean; writePaused?: boolean };
type PreviewResult = { data: MunicipalHolidayPreview } | Exclude<RequestResult, { data: CalendarView }>;
type CalendarValues = {
  municipality: Municipality;
  year: string;
  date: string;
  /** null enquanto não há ajuste local: a tela mostra o que está salvo. */
  draft: MunicipalHolidaySettings | null;
  workChanges: HolidayWorkChanges;
};

const calendarKey = ["escalas", "municipal-holidays"];
/** Recusa do servidor com texto próprio; qualquer outra falha usa a mensagem da ação. */
class CalendarRefusal extends Error {}
const loadFailure = (cause: unknown) => (cause instanceof CalendarRefusal ? cause.message : "Não foi possível carregar os calendários. Tente novamente.");

async function readCalendar(signal: AbortSignal) {
  const result = await calendarRequest(signal);
  if ("error" in result) throw new CalendarRefusal(result.error);
  return result.data;
}

function calendarCommand({ revision, settings, holidayWorkChanges }: CalendarDraft) {
  return { expectedRevision: revision, settings, ...(holidayWorkChanges.length ? { holidayWorkChanges } : {}) };
}

async function calendarPreview(signal: AbortSignal, draft: CalendarDraft): Promise<PreviewResult> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const response = await fetch(endpoint, {
    method: "POST",
    cache: "no-store",
    signal: requestSignal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(calendarCommand(draft)),
  });
  const body = await response.json().catch(() => null);
  requestSignal.throwIfAborted();
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
    const writePaused = body?.error?.code === "ESCALA_HOLIDAY_SETTINGS_PAUSED";
    return {
      error: typeof body?.error?.message === "string" ? body.error.message : "Não foi possível conferir o impacto. Tente novamente.",
      conflict: !writePaused && response.status === 409,
      writePaused,
    };
  }
  const result = municipalHolidayPreviewSchema.safeParse(body);
  if (!result.success || result.data.revision !== draft.revision) {
    return { error: "O servidor não confirmou a prévia do calendário. Consulte novamente antes de salvar." };
  }
  return { data: result.data };
}

async function calendarRequest(signal: AbortSignal, draft?: CalendarDraft): Promise<RequestResult> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const response = await fetch(endpoint, {
    method: draft ? "PUT" : "GET",
    cache: "no-store",
    signal: requestSignal,
    ...(draft ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(calendarCommand(draft)) } : {}),
  });
  const body = await response.json().catch(() => null);
  requestSignal.throwIfAborted();
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
    const writePaused = draft !== undefined && body?.error?.code === "ESCALA_HOLIDAY_SETTINGS_PAUSED";
    return {
      error: typeof body?.error?.message === "string" ? body.error.message : "Não foi possível acessar os calendários. Tente novamente.",
      conflict: !writePaused && draft !== undefined && response.status === 409,
      writePaused,
    };
  }
  const parsed = municipalHolidaySettingsSchema.safeParse(body?.settings);
  const denials = holidayWorkDenialsSchema.safeParse(body?.holidayWorkDenials);
  if (!Number.isSafeInteger(body?.revision) || body.revision < 0 || typeof body?.writesEnabled !== "boolean" || !parsed.success || !denials.success) {
    return { error: "O servidor não confirmou o calendário. Consulte a configuração antes de tentar salvar novamente.", conflict: draft !== undefined };
  }
  if (
    draft &&
    (body.revision !== draft.revision + Number(draft.calendarChanged) ||
      JSON.stringify(parsed.data) !== JSON.stringify(draft.settings) ||
      draft.holidayWorkChanges.some(({ municipality, date, allowed }) => denials.data[municipality].includes(date) === allowed))
  ) {
    return { error: "O servidor não confirmou a versão editada. Recarregue para conferir o que ficou salvo.", conflict: true };
  }
  return { data: { revision: body.revision, settings: parsed.data, writesEnabled: body.writesEnabled, holidayWorkDenials: denials.data } };
}

export function changeMunicipalHoliday(
  settings: MunicipalHolidaySettings,
  municipality: Municipality,
  date: string,
  change: "add" | "remove" | "close" | "open",
): { settings: MunicipalHolidaySettings } | { error: string } {
  if (!isDate(date)) return { error: "Informe uma data válida." };
  const region = settings[municipality];
  const known = region.holidayDates.includes(date);
  if (change === "add" && known) return { error: "Já existe um ajuste para esta data neste município." };
  if (change !== "add" && !known) return { error: "Inclua a data nos ajustes deste município primeiro." };
  const holidayDates =
    change === "add"
      ? [...region.holidayDates, date].sort()
      : change === "remove"
        ? region.holidayDates.filter(existing => existing !== date)
        : region.holidayDates;
  const closedDates =
    change === "close"
      ? [...new Set([...region.closedDates, date])].sort()
      : change === "open" || change === "remove"
        ? region.closedDates.filter(existing => existing !== date)
        : region.closedDates;
  const next = municipalHolidaySettingsSchema.safeParse({ ...settings, [municipality]: { holidayDates, closedDates } });
  return next.success ? { settings: next.data } : { error: "Não foi possível adicionar a data. Confira o formato e o limite de ajustes deste município." };
}

export function MunicipalHolidaySettingsPanel() {
  const access = useEscalaClientAccess();
  if (!isEscalaAdministrator(access) || !canDisplayEscalaAction(access, "settings.manage")) return null;
  return <MunicipalHolidayEditor />;
}

function MunicipalHolidayEditor() {
  const {
    register,
    control,
    setValue,
    setError: setFieldError,
    clearErrors,
    setFocus,
    formState: { errors },
  } = useForm<CalendarValues>({
    defaultValues: {
      municipality: "UMUARAMA",
      year: new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", year: "numeric" }).format(),
      date: "",
      draft: null,
      workChanges: [],
    },
  });
  const [municipality, year, date, edited, workChanges] = useWatch({ control, name: ["municipality", "year", "date", "draft", "workChanges"] });
  const [notice, setNotice] = useState("");
  const [failure, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const queryClient = useQueryClient();
  // Só recarrega a pedido: a revisão lida é a que autoriza a próxima gravação.
  const calendar = useQuery({
    queryKey: calendarKey,
    queryFn: ({ signal }) => readCalendar(signal),
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const previewing = useMutation({
    gcTime: 0,
    mutationFn: ({ command, signal }: { command: CalendarDraft; signal: AbortSignal }) => calendarPreview(signal, command),
  });
  const saving = useMutation({
    gcTime: 0,
    mutationFn: ({ command, signal }: { command: CalendarDraft; signal: AbortSignal }) => calendarRequest(signal, command),
  });
  const saved = calendar.data;
  const draft = edited ?? saved?.settings;
  const preview = previewing.data && "data" in previewing.data ? previewing.data.data : undefined;
  const busy = calendar.isFetching ? "load" : previewing.isPending ? "preview" : saving.isPending ? "save" : undefined;
  const error = saved ? failure : calendar.isError && !calendar.isFetching ? loadFailure(calendar.error) : "";
  const pending = useRef<AbortController | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  useEffect(
    () => () => {
      pending.current?.abort();
      pending.current = null;
    },
    [],
  );
  useEffect(() => {
    if (preview) previewHeading.current?.focus();
  }, [preview]);

  /** Uma operação por vez, cancelada se a tela for fechada antes da resposta. */
  async function run(operation: (signal: AbortSignal) => Promise<void>) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setError("");
    setNotice("");
    try {
      await operation(controller.signal);
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }

  function discardEdits() {
    setValue("draft", null);
    setValue("workChanges", []);
    previewing.reset();
    clearErrors("date");
  }

  function load() {
    void run(async () => {
      const result = await calendar.refetch({ cancelRefetch: false });
      if (result.isError) {
        setError(loadFailure(result.error));
        return;
      }
      discardEdits();
      setConflict(false);
    });
  }

  function command(): CalendarDraft | undefined {
    if (!saved?.writesEnabled || !draft || conflict) return;
    return {
      revision: saved.revision,
      settings: draft,
      holidayWorkChanges: workChanges,
      calendarChanged: JSON.stringify(saved.settings) !== JSON.stringify(draft),
    };
  }

  function refused(result: Exclude<RequestResult, { data: CalendarView }>) {
    setError(result.error);
    if (result.writePaused) queryClient.setQueryData<CalendarView>(calendarKey, view => view && { ...view, writesEnabled: false });
    if (result.conflict) setConflict(true);
  }

  function consultImpact() {
    const next = command();
    if (!next) return;
    void run(async signal => {
      try {
        const result = await previewing.mutateAsync({ command: next, signal });
        if (!signal.aborted && "error" in result) refused(result);
      } catch {
        if (!signal.aborted) setError("Não foi possível conferir o impacto. Tente novamente.");
      }
    });
  }

  function save() {
    const next = command();
    if (!next || !preview) return;
    void run(async signal => {
      try {
        const result = await saving.mutateAsync({ command: next, signal });
        if (signal.aborted) return;
        if ("error" in result) {
          refused(result);
          if (result.conflict || result.writePaused) previewing.reset();
          return;
        }
        queryClient.setQueryData(calendarKey, result.data);
        discardEdits();
        setConflict(false);
        setNotice("Calendários atualizados.");
      } catch {
        if (signal.aborted) return;
        setConflict(true);
        setError("Não foi possível confirmar o salvamento. Recarregue para verificar o que ficou salvo.");
      }
    });
  }

  function afterEdit() {
    previewing.reset();
    setError("");
    setNotice("");
  }

  function changeDate(value: string, change: Parameters<typeof changeMunicipalHoliday>[3]) {
    if (!saved?.writesEnabled || !draft || pending.current) return;
    const result = changeMunicipalHoliday(draft, municipality, value, change);
    if ("error" in result) {
      setFieldError("date", { message: result.error });
      setFocus("date");
      return;
    }
    setValue("draft", result.settings);
    if (
      (change === "open" || change === "remove") &&
      !municipalHolidayCalendarEntries(result.settings, municipality, value.slice(0, 4)).some(entry => entry.date === value && entry.closed)
    ) {
      setValue(
        "workChanges",
        workChanges.filter(item => item.municipality !== municipality || item.date !== value),
      );
    }
    clearErrors("date");
    afterEdit();
    if (change === "add") {
      setValue("year", value.slice(0, 4));
      setValue("date", "");
    }
    if (change === "remove") setFocus("date");
  }
  const editable = saved?.writesEnabled === true;
  const dirty = editable && saved && draft && (workChanges.length > 0 || JSON.stringify(saved.settings) !== JSON.stringify(draft));
  const shownSettings = editable ? draft : saved?.settings;
  const yearValid = /^(?:19|20)\d{2}$/.test(year);
  const entries = shownSettings && yearValid ? municipalHolidayCalendarEntries(shownSettings, municipality, year) : [];
  const savedWorkAllowed = (value: string) => !saved?.holidayWorkDenials[municipality].includes(value);

  function changeHolidayWork(value: string, allowed: boolean) {
    if (!editable || pending.current || conflict) return;
    const other = workChanges.filter(item => item.municipality !== municipality || item.date !== value);
    setValue("workChanges", allowed === savedWorkAllowed(value) ? other : [...other, { municipality, date: value, allowed }]);
    afterEdit();
  }

  function createAutomaticClosure(value: string) {
    if (!saved?.writesEnabled || !draft || pending.current || conflict) return;
    const registered = changeMunicipalHoliday(draft, municipality, value, "add");
    const closed = "error" in registered ? registered : changeMunicipalHoliday(registered.settings, municipality, value, "close");
    if ("error" in closed) {
      setFieldError("date", { message: closed.error });
      setFocus("date");
      return;
    }
    setValue("draft", closed.settings);
    clearErrors("date");
    afterEdit();
  }

  return (
    <section className={layoutStyles.stackSmall} aria-labelledby="escala-holidays-title">
      <h1 id="escala-holidays-title" className={textStyles.title}>
        Feriados e fechamentos
      </h1>
      <p className={textStyles.muted}>O município define o calendário das filiais. Salvar o calendário não modifica rascunhos nem grades publicadas.</p>
      {editable && (
        <p className={textStyles.muted}>
          Fechar a loja neste calendário não concede horas ou folgas. Tirar um ajuste manual mantém a regra automática, quando existir.
        </p>
      )}
      {saved && (
        <p className={textStyles.muted}>
          Por padrão, é possível registrar trabalho em feriado fechado. Isso não abre a loja, e desativar a opção não apaga lançamentos anteriores.
        </p>
      )}
      {!saved && (
        <button type="button" className={buttonClass} disabled={Boolean(busy)} onClick={load}>
          {busy ? "Carregando calendários…" : "Consultar calendários"}
        </button>
      )}
      {error && (
        <p role="alert" className={textStyles.errorText}>
          {error}
        </p>
      )}
      {conflict && (
        <button type="button" className={buttonClass} disabled={Boolean(busy)} onClick={load}>
          Recarregar configuração e descartar edição local
        </button>
      )}
      {saved && !editable && <p role="status">Somente consulta. A edição será liberada após a validação da recuperação.</p>}
      {saved && shownSettings && (
        <fieldset disabled={Boolean(busy) || conflict} className={`${layoutStyles.stackSmall} ${holidayLayout.fields}`}>
          <legend>Ajustes de feriados e fechamentos</legend>
          <div className={holidayLayout.filters}>
            <Field label="Município do calendário" hint={municipalities[municipality].scope}>
              {id => (
                <select
                  id={id}
                  className={controlClass}
                  {...register("municipality", {
                    onChange: () => {
                      setValue("date", "");
                      clearErrors("date");
                    },
                  })}
                >
                  {Object.entries(municipalities).map(([value, city]) => (
                    <option key={value} value={value}>
                      {city.label}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Ano do calendário" error={yearValid ? undefined : "Informe um ano de 1900 a 2099."}>
              {id => <input id={id} type="number" min={1900} max={2099} className={controlClass} {...register("year")} />}
            </Field>
          </div>
          {editable && (
            <Field label="Data do ajuste" error={errors.date?.message}>
              {(id, accessibility) => (
                <>
                  <div className={holidayLayout.dateControls}>
                    <input {...accessibility} id={id} type="date" className={controlClass} {...register("date", { onChange: () => clearErrors("date") })} />
                    <button type="button" className={buttonClass} disabled={!date} onClick={() => changeDate(date, "add")}>
                      Adicionar data
                    </button>
                  </div>
                </>
              )}
            </Field>
          )}
          {yearValid && (
            <ul className={holidayLayout.entries}>
              {entries.map(entry => (
                <li key={entry.date} className={holidayLayout.entry}>
                  <time dateTime={entry.date}>{displayDate(entry.date)}</time>
                  <div className={holidayLayout.entryTitle}>
                    <strong>{entry.name}</strong>
                    <span className={textStyles.muted}>
                      {entry.closed ? "Loja fechada" : "Sem fechamento no calendário"}
                      {" · "}
                      {entry.automatic ? (entry.manual ? "Automático com ajuste manual" : "Automático") : "Ajuste manual"}
                    </span>
                  </div>
                  {editable && entry.manual && (
                    <div className={`${layoutStyles.actions} ${holidayLayout.entryActions}`}>
                      {!entry.automaticClosure && (
                        <Check
                          label={`Fechar em ${displayDate(entry.date)}`}
                          checked={entry.closed}
                          onChange={checked => changeDate(entry.date, checked ? "close" : "open")}
                        />
                      )}
                      <button
                        type="button"
                        className={buttonClass}
                        aria-label={`Remover ajuste de ${displayDate(entry.date)}`}
                        onClick={() => changeDate(entry.date, "remove")}
                      >
                        Remover ajuste
                      </button>
                    </div>
                  )}
                  {editable && entry.automatic && !entry.manual && !entry.closed && (
                    <div className={`${layoutStyles.actions} ${holidayLayout.entryActions}`}>
                      <button
                        type="button"
                        className={buttonClass}
                        aria-label={`Cadastrar fechamento em ${displayDate(entry.date)}`}
                        onClick={() => createAutomaticClosure(entry.date)}
                      >
                        Cadastrar fechamento
                      </button>
                    </div>
                  )}
                  {entry.closed && (
                    <div className={holidayLayout.entryActions}>
                      {editable ? (
                        <Check
                          label={`Permitir lançar trabalho em ${displayDate(entry.date)}`}
                          checked={
                            workChanges.find(item => item.municipality === municipality && item.date === entry.date)?.allowed ?? savedWorkAllowed(entry.date)
                          }
                          onChange={checked => changeHolidayWork(entry.date, checked)}
                        />
                      ) : (
                        <span className={textStyles.muted}>Lançamento de trabalho: {savedWorkAllowed(entry.date) ? "permitido" : "bloqueado"}</span>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {editable && (
            <div className={layoutStyles.actions}>
              <button type="button" className={primaryClass} disabled={!dirty || Boolean(preview)} onClick={consultImpact}>
                Conferir impacto
              </button>
              <button
                type="button"
                className={buttonClass}
                disabled={!dirty}
                onClick={() => {
                  discardEdits();
                  afterEdit();
                }}
              >
                Descartar alterações
              </button>
            </div>
          )}
          {dirty && <p className={textStyles.muted}>Há ajustes não salvos. Confira o impacto antes de confirmar o novo calendário.</p>}
          {preview && (
            <>
              <h3 ref={previewHeading} tabIndex={-1}>
                Impacto das alterações
              </h3>
              <MunicipalHolidayImpact preview={preview} />
              {workChanges.length > 0 && (
                <ul className={holidayLayout.impactList}>
                  {workChanges.map(change => (
                    <li key={`${change.municipality}:${change.date}`}>
                      {municipalities[change.municipality].label} · {displayDate(change.date)}: {change.allowed ? "permitir" : "bloquear"} lançamento de
                      trabalho.
                    </li>
                  ))}
                </ul>
              )}
              <div className={layoutStyles.actions}>
                <button type="button" className={primaryClass} disabled={!dirty} onClick={save}>
                  Salvar calendários da empresa
                </button>
                <button type="button" className={buttonClass} onClick={() => previewing.reset()}>
                  Voltar aos ajustes
                </button>
              </div>
            </>
          )}
        </fieldset>
      )}
      {busy === "preview" && <p role="status">Conferindo os planejamentos…</p>}
      {busy === "save" && <p role="status">Salvando calendários…</p>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}

const dayState = { NO_HOLIDAY: "Sem feriado", OPEN_HOLIDAY: "Feriado sem fechamento", CLOSED_HOLIDAY: "Feriado com loja fechada" } as const;

function MunicipalHolidayImpact({ preview }: { preview: MunicipalHolidayPreview }) {
  return (
    <>
      {preview.changes.length ? (
        <ul className={`${layoutStyles.stackSmall} ${holidayLayout.impactList}`}>
          {preview.changes.map(change => (
            <li key={`${change.municipality}:${change.date}`}>
              <strong>
                {change.municipality === "ICARAIMA" ? "Icaraíma" : "Umuarama"} · {displayDate(change.date)} · {change.name}
              </strong>
              <div>
                {dayState[change.before]} → {dayState[change.after]}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p>O ajuste não muda abertura, fechamento ou dias de feriado na referência do município.</p>
      )}
      <p>
        Rascunhos a conferir: {preview.drafts.length}. Publicações preservadas: {preview.publications.length}.
      </p>
      {preview.drafts.length > 0 && <PlanList label="Rascunhos a conferir" plans={preview.drafts} />}
      {preview.publications.length > 0 && <PlanList label="Publicações preservadas" plans={preview.publications} />}
      <p className={textStyles.muted}>Nada foi aplicado às grades. Depois de salvar, abra o rascunho para conferir as marcações e possíveis conflitos.</p>
    </>
  );
}

function PlanList({ label, plans }: { label: string; plans: MunicipalHolidayPreview["drafts"] }) {
  return (
    <details>
      <summary className={disclosureStyles.disclosureTrigger}>
        {label} · {plans.length}
      </summary>
      <ul className={`${layoutStyles.stackSmall} ${holidayLayout.impactList}`}>
        {plans.map(plan => (
          <li key={`${plan.branchCode}:${plan.startDate}:${plan.endDate}`}>
            {plan.branchCode} · {plan.branchName} ({displayDate(plan.startDate)} a {displayDate(plan.endDate)}): {plan.dates.map(displayDate).join(", ")}
          </li>
        ))}
      </ul>
    </details>
  );
}
