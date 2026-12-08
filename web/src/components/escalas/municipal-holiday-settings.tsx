"use client";

import { useEffect, useRef, useState } from "react";
import { isDate } from "@/lib/escalas/dates";
import { municipalHolidaySettingsSchema, type MunicipalHolidaySettings } from "@/lib/escalas/municipal-holiday-settings";
import { canDisplayEscalaAction, isEscalaAdministrator, useEscalaClientAccess } from "./access-context";
import { buttonClass, Check, controlClass, Field, panelClass, primaryClass } from "./controls";
import styles from "./escalas.module.css";
import { displayDate } from "./workspace-model";

export const MUNICIPAL_HOLIDAYS_ID = "escala-feriados-municipais";
const endpoint = "/api/escalas/feriados";
const municipalities = {
  UMUARAMA: "Umuarama-PR · todas as filiais, exceto 02",
  ICARAIMA: "Icaraíma-PR · filial 02",
} as const;
type Municipality = keyof MunicipalHolidaySettings;
type CalendarDraft = { revision: number; settings: MunicipalHolidaySettings };
type CalendarView = CalendarDraft & { writesEnabled: boolean };
type RequestResult = { data: CalendarView } | { error: string; conflict?: boolean; writePaused?: boolean };

async function calendarRequest(signal: AbortSignal, draft?: CalendarDraft): Promise<RequestResult> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const response = await fetch(endpoint, {
    method: draft ? "PUT" : "GET", cache: "no-store", signal: requestSignal,
    ...(draft ? { headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: draft.revision, settings: draft.settings }) } : {}),
  });
  const body = await response.json().catch(() => null);
  requestSignal.throwIfAborted();
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
    const writePaused = draft !== undefined && body?.error?.code === "ESCALA_HOLIDAY_SETTINGS_PAUSED";
    return { error: typeof body?.error?.message === "string" ? body.error.message : "Não foi possível acessar os calendários. Tente novamente.",
      conflict: !writePaused && draft !== undefined && response.status === 409, writePaused };
  }
  const parsed = municipalHolidaySettingsSchema.safeParse(body?.settings);
  if (!Number.isSafeInteger(body?.revision) || body.revision < 0 || typeof body?.writesEnabled !== "boolean" || !parsed.success) {
    return { error: "O servidor não confirmou o calendário. Consulte a configuração antes de tentar salvar novamente.", conflict: draft !== undefined };
  }
  if (draft && (body.revision !== draft.revision + 1 || JSON.stringify(parsed.data) !== JSON.stringify(draft.settings))) {
    return { error: "O servidor não confirmou a versão editada. Recarregue para conferir o que ficou salvo.", conflict: true };
  }
  return { data: { revision: body.revision, settings: parsed.data, writesEnabled: body.writesEnabled } };
}

export function changeMunicipalHoliday(settings: MunicipalHolidaySettings, municipality: Municipality, date: string,
  change: "add" | "remove" | "close" | "open"): { settings: MunicipalHolidaySettings } | { error: string } {
  if (!isDate(date)) return { error: "Informe uma data válida." };
  const region = settings[municipality];
  const known = region.holidayDates.includes(date);
  if (change === "add" && known) return { error: "Já existe um ajuste para esta data neste município." };
  if (change !== "add" && !known) return { error: "Inclua a data nos ajustes deste município primeiro." };
  const holidayDates = change === "add" ? [...region.holidayDates, date].sort()
    : change === "remove" ? region.holidayDates.filter(existing => existing !== date) : region.holidayDates;
  const closedDates = change === "close" ? [...new Set([...region.closedDates, date])].sort()
    : change === "open" || change === "remove" ? region.closedDates.filter(existing => existing !== date) : region.closedDates;
  const next = municipalHolidaySettingsSchema.safeParse({ ...settings, [municipality]: { holidayDates, closedDates } });
  return next.success ? { settings: next.data }
    : { error: "Não foi possível adicionar a data. Confira o formato e o limite de ajustes deste município." };
}

export function MunicipalHolidaySettingsPanel() {
  const access = useEscalaClientAccess();
  if (!isEscalaAdministrator(access) || !canDisplayEscalaAction(access, "settings.manage")) return null;
  return <MunicipalHolidayEditor />;
}

function MunicipalHolidayEditor() {
  const [saved, setSaved] = useState<CalendarView>();
  const [draft, setDraft] = useState<MunicipalHolidaySettings>();
  const [municipality, setMunicipality] = useState<Municipality>("UMUARAMA");
  const [date, setDate] = useState("");
  const [fieldError, setFieldError] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState<"load" | "save">();
  const pending = useRef<AbortController | null>(null);
  const dateInput = useRef<HTMLInputElement>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function request(action: "load" | "save") {
    if (pending.current || (action === "save" && (!saved?.writesEnabled || !draft || conflict))) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(action);
    setError("");
    setNotice("");
    try {
      const result = await calendarRequest(controller.signal, action === "save" && saved && draft ? { revision: saved.revision, settings: draft } : undefined);
      if (controller.signal.aborted) return;
      if ("error" in result) {
        setError(result.error);
        if (result.writePaused && saved) setSaved({ ...saved, writesEnabled: false });
        if (result.conflict) setConflict(true);
        return;
      }
      setSaved(result.data);
      setDraft(result.data.settings);
      setConflict(false);
      setFieldError("");
      setNotice(action === "save" ? "Calendários atualizados." : "");
    } catch {
      if (!controller.signal.aborted) {
        if (action === "save") setConflict(true);
        setError(action === "save" ? "Não foi possível confirmar o salvamento. Recarregue para verificar o que ficou salvo."
          : "Não foi possível carregar os calendários. Tente novamente.");
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        if (!controller.signal.aborted) setBusy(undefined);
      }
    }
  }

  function changeDate(value: string, change: Parameters<typeof changeMunicipalHoliday>[3]) {
    if (!saved?.writesEnabled || !draft || pending.current) return;
    const result = changeMunicipalHoliday(draft, municipality, value, change);
    if ("error" in result) { setFieldError(result.error); dateInput.current?.focus(); return; }
    setDraft(result.settings);
    setFieldError("");
    setNotice("");
    if (change === "add") setDate("");
    if (change === "remove") dateInput.current?.focus();
  }
  const editable = saved?.writesEnabled === true;
  const dirty = editable && saved && draft && JSON.stringify(saved.settings) !== JSON.stringify(draft);
  const region = (editable ? draft : saved?.settings)?.[municipality];
  return <details id={MUNICIPAL_HOLIDAYS_ID} className={panelClass}>
    <summary className={styles.disclosureTrigger}>Feriados globais por município</summary>
    <p className={styles.muted}>O município define o calendário das filiais. Os ajustes entram no cálculo de uma nova proposta e não alteram grades publicadas.</p>
    {editable && <p className={styles.muted}>Para fechar a loja em um feriado automático, adicione a data abaixo e marque o fechamento. Remover o ajuste não apaga o feriado automático.</p>}
    {!saved && <button type="button" className={buttonClass} disabled={Boolean(busy)} onClick={() => void request("load")}>
      {busy ? "Carregando calendários…" : "Consultar calendários"}</button>}
    {error && <p role="alert" className={styles.errorText}>{error}</p>}
    {conflict && <button type="button" className={buttonClass} disabled={Boolean(busy)} onClick={() => void request("load")}>
      Recarregar configuração e descartar edição local</button>}
    {saved && !editable && <p role="status">Somente consulta. A edição será liberada após a validação da recuperação.</p>}
    {saved && region && <fieldset disabled={Boolean(busy) || conflict} className={styles.stackSmall}>
      <legend>Ajustes de feriados e fechamentos</legend>
      <Field label="Município do calendário">{id => <select id={id} value={municipality} className={controlClass} onChange={event => {
        const selected = event.target.value;
        if (selected === "UMUARAMA" || selected === "ICARAIMA") setMunicipality(selected);
        setDate(""); setFieldError("");
      }}>{Object.entries(municipalities).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>}</Field>
      {editable && <div className={styles.actions}>
        <Field label="Data do ajuste" error={fieldError}>{id => <input id={id} ref={dateInput} type="date" value={date} className={controlClass}
          onChange={event => { setDate(event.target.value); setFieldError(""); }} />}</Field>
        <button type="button" className={buttonClass} disabled={!date} onClick={() => changeDate(date, "add")}>Adicionar data</button>
      </div>}
      {!region.holidayDates.length ? <p className={styles.muted}>Nenhum ajuste cadastrado para este município.</p>
        : <ul className={styles.stackSmall}>{region.holidayDates.map(day => <li key={day} className={styles.actions}>
          <time dateTime={day}>{displayDate(day)}</time>
          {editable ? <>
            <Check label={`Fechar em ${displayDate(day)}`} checked={region.closedDates.includes(day)}
              onChange={checked => changeDate(day, checked ? "close" : "open")} />
            <button type="button" className={buttonClass} aria-label={`Remover ajuste de ${displayDate(day)}`} onClick={() => changeDate(day, "remove")}>Remover</button>
          </> : <span>{region.closedDates.includes(day) ? "Fechamento cadastrado" : "Sem fechamento adicional"}</span>}
        </li>)}</ul>}
      {editable && <div className={styles.actions}>
        <button type="button" className={primaryClass} disabled={!dirty} onClick={() => void request("save")}>Salvar calendários da empresa</button>
        <button type="button" className={buttonClass} disabled={!dirty} onClick={() => {
          setDraft(saved.settings); setFieldError(""); setNotice(""); setError("");
        }}>Descartar alterações</button>
      </div>}
      {dirty && <p className={styles.muted}>Há ajustes não salvos. O salvamento confirma as alterações dos dois municípios.</p>}
    </fieldset>}
    {busy === "save" && <p role="status">Salvando calendários…</p>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
