"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { isAdministrativeEscalaSector } from "@/lib/escalas/eligibility";
import { hasFpre136FortyHourWeek } from "@/lib/escalas/imports/fpre136-schedule";
import { effectiveSundayLimit, SUNDAY_RULE_START } from "@/lib/escalas/validation/labor-rules";
import type { EscalaEmployee, EscalaInput, WeeklyHours } from "@/lib/escalas/types";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { canDisplayEscalaAction, useEscalaClientAccess } from "../access-context";
import { buttonClass, Check, controlClass, Field, panelClass, primaryClass } from "../controls";
import { EmployeeClockChoices } from "./employee-clock-choices";
import { validateEmployeeForm } from "./employee-form";
import { HistoryEditor } from "./employee-history-editor";
import formStyles from "../styles/form.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { FixedRestFields, PreferredRestDays } from "../holidays/fixed-rest-fields";
import { LeadershipFields } from "./leadership-fields";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import { displayDate, weeklyHoursOptions } from "../workspace/workspace-model";

export function EmployeeEditor({
  employee,
  input,
  managedTeam = false,
  onOpenCatalog,
  onSave,
  onCancel,
}: {
  employee: EscalaEmployee;
  input: EscalaInput;
  managedTeam?: boolean;
  onOpenCatalog?: () => void;
  onSave: (employee: EscalaEmployee) => void;
  onCancel: () => void;
}) {
  const access = useEscalaClientAccess();
  const administrative = canDisplayEscalaAction(access, "settings.manage", input.branchCode);
  const canManage = canDisplayEscalaAction(access, "employee.manage", input.branchCode) && canDisplayEscalaAction(access, "workspace.save", input.branchCode);
  const fixedWeekend = usesFixedWeekendProfile(input);
  const canEditRests = input.generationMode !== "HOURS_ONLY" && !fixedWeekend;
  const existing = input.employees.find(item => item.id === employee.id);
  // O rascunho inteiro é o único campo: várias partes da ficha trocam mais de uma informação de uma vez.
  const {
    control,
    handleSubmit,
    setValue,
    getValues,
    formState: { submitCount },
  } = useForm({ defaultValues: { draft: employee } });
  const draft = useWatch({ control, name: "draft" }) as EscalaEmployee;
  const setDraft = (next: EscalaEmployee | ((previous: EscalaEmployee) => EscalaEmployee)) =>
    setValue("draft", typeof next === "function" ? next(getValues("draft")) : next);
  const activeShiftIds = existing && JSON.stringify(draft.shiftIds) === JSON.stringify(employee.shiftIds) ? existing.shiftIds : draft.shiftIds;
  const usesRegisteredSundayRule = Boolean(draft.sex && input.startDate >= SUNDAY_RULE_START);
  const defaultSundayLimit = effectiveSundayLimit(draft, SUNDAY_RULE_START, false);
  const sundayExceptionHintId = useId();
  const [error, setError] = useState("");
  function change<K extends keyof EscalaEmployee>(field: K, value: EscalaEmployee[K]) {
    setDraft(previous => ({ ...previous, ...(field === "weeklyHours" ? { weeklyHoursMode: "INDIVIDUAL" as const } : {}), [field]: value }));
  }
  const form = useRef<HTMLFormElement>(null);
  const checked = useMemo(() => {
    if (!existing) return validateEmployeeForm(draft, input.employees);
    const fields = Object.entries(draft).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(employee[key as keyof EscalaEmployee]));
    return validateEmployeeForm({ ...existing, ...Object.fromEntries(fields) }, input.employees);
  }, [draft, employee, existing, input.employees]);
  const fieldErrors = submitCount ? checked.errors : {};
  // Na equipe da Base Global os dados pessoais são só leitura e ficam nas abas Cadastro e Vínculo; aqui só voltam se houver erro neles.
  const identity = (field: keyof typeof fieldErrors) => !managedTeam || Boolean(fieldErrors[field]);
  useEffect(() => {
    if (submitCount) form.current?.querySelector<HTMLElement>('[aria-invalid="true"], [role="alert"]')?.focus();
  }, [submitCount]);
  const submit = handleSubmit(() => {
    setError("");
    if (!canManage || !administrative || !checked.employee) return;
    try {
      onSave(checked.employee);
    } catch (cause) {
      setError(clientErrorMessage(cause, "Confira o cadastro."));
    }
  });
  if (!canManage) return null;
  if (!administrative) {
    if (!existing) return null;
    if (managedTeam && !canEditRests)
      return (
        <section id="escala-employee-editor" tabIndex={-1} aria-labelledby="escala-employee-editor-title" className={panelClass}>
          <h3 id="escala-employee-editor-title" className="font-semibold">
            Consultar cadastro · {existing.name}
          </h3>
          <p className={textStyles.muted}>
            Matrícula {existing.registration} · {existing.sector} · {existing.role}. Os dados cadastrais são mantidos na área de equipe e afastamentos da
            filial.
          </p>
          <FixedRestFields employee={existing} input={input} onChange={setDraft} />
          <button type="button" className={buttonClass} onClick={onCancel}>
            Fechar consulta
          </button>
        </section>
      );
    return (
      <form
        id="escala-employee-editor"
        tabIndex={-1}
        aria-labelledby="escala-employee-editor-title"
        className={panelClass}
        onSubmit={handleSubmit(() => {
          const name = managedTeam ? existing.name : draft.name.trim();
          if (!name) {
            setError("Informe o nome do colaborador.");
            return;
          }
          setError("");
          try {
            onSave({
              ...existing,
              name,
              ...(canEditRests
                ? {
                    preferredOffDays: draft.preferredOffDays,
                    offMode: draft.offMode,
                    fixedOffDays: draft.fixedOffDays,
                    fixedRestSlots: draft.fixedRestSlots,
                  }
                : {}),
            });
          } catch (cause) {
            setError(clientErrorMessage(cause, "Não foi possível aplicar o cadastro. Confira os dados e tente novamente."));
          }
        })}
      >
        <h3 id="escala-employee-editor-title" className="font-semibold">
          Editar colaborador
        </h3>
        <p className={textStyles.muted}>
          Matrícula {existing.registration} · {existing.sector} · {existing.role}
        </p>
        {!managedTeam && (
          <Field label="Nome completo">
            {(id, accessibility) => (
              <input
                id={id}
                {...accessibility}
                className={controlClass}
                required
                maxLength={160}
                value={draft.name}
                onChange={event => change("name", event.target.value)}
              />
            )}
          </Field>
        )}
        <FixedRestFields employee={draft} input={input} onChange={setDraft} />
        {canEditRests && (
          <PreferredRestDays
            label="Dias de folga preferidos (não obrigatórios)"
            values={draft.preferredOffDays}
            change={days => change("preferredOffDays", days)}
          />
        )}
        {error && (
          <p role="alert" className={textStyles.errorText}>
            {error}
          </p>
        )}
        <div className={layoutStyles.actions}>
          <button type="submit" className={primaryClass}>
            {managedTeam ? "Aplicar folgas semanais à proposta" : "Aplicar cadastro à proposta"}
          </button>
          <button type="button" className={buttonClass} onClick={onCancel}>
            Cancelar edição
          </button>
        </div>
      </form>
    );
  }
  return (
    <form
      ref={form}
      noValidate
      id="escala-employee-editor"
      tabIndex={-1}
      aria-labelledby="escala-employee-editor-title"
      onSubmit={submit}
      className={`${panelClass} border-app-teal focus:outline-2 focus:outline-app-action-blue`}
    >
      <h3 id="escala-employee-editor-title" className="font-semibold">
        {!input.employees.some(item => item.id === employee.id) ? "Novo colaborador" : managedTeam ? "Regras nesta escala" : "Editar colaborador"}
      </h3>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] items-start gap-4">
        {identity("registration") && (
          <Field label="Matrícula" error={fieldErrors.registration}>
            {(id, accessibility) => (
              <input
                id={id}
                {...accessibility}
                required
                maxLength={50}
                readOnly={managedTeam}
                value={draft.registration}
                onChange={event => change("registration", event.target.value)}
                className={controlClass}
              />
            )}
          </Field>
        )}
        {identity("name") && (
          <Field label="Nome completo" error={fieldErrors.name}>
            {(id, accessibility) => (
              <input
                id={id}
                {...accessibility}
                required
                maxLength={160}
                readOnly={managedTeam}
                value={draft.name}
                onChange={event => change("name", event.target.value)}
                className={controlClass}
              />
            )}
          </Field>
        )}
        <Field label="Carga semanal de referência" hint="O cálculo respeita o teto legal vigente em cada semana; uma carga menor é preservada.">
          {(id, accessibility) => (
            <select
              id={id}
              {...accessibility}
              value={hasFpre136FortyHourWeek(draft) ? 40 : draft.weeklyHours}
              onChange={event => change("weeklyHours", Number(event.target.value) as WeeklyHours)}
              className={controlClass}
            >
              {weeklyHoursOptions(hasFpre136FortyHourWeek(draft) ? 40 : draft.weeklyHours).map(hours => (
                <option key={hours} value={hours}>
                  {hours} horas
                </option>
              ))}
            </select>
          )}
        </Field>
        {identity("sector") && (
          <Field label="Setor" error={fieldErrors.sector}>
            {(id, accessibility) => (
              <input
                id={id}
                {...accessibility}
                required
                maxLength={100}
                value={draft.sector}
                readOnly={managedTeam}
                onChange={event => change("sector", event.target.value)}
                className={controlClass}
              />
            )}
          </Field>
        )}
        {identity("role") && (
          <Field label="Cargo" error={fieldErrors.role}>
            {(id, accessibility) => (
              <input
                id={id}
                {...accessibility}
                required
                maxLength={100}
                value={draft.role}
                readOnly={managedTeam}
                onChange={event => change("role", event.target.value)}
                className={controlClass}
              />
            )}
          </Field>
        )}
        {identity("activeFrom") && (
          <Field
            label={existing ? "Data real de admissão (opcional)" : "Data real de admissão"}
            error={fieldErrors.activeFrom}
            hint={existing ? "Confira a data no cadastro de pessoal antes de preencher." : "Use a data registrada no cadastro de pessoal."}
          >
            {(id, accessibility) => (
              <input
                id={id}
                {...accessibility}
                type="date"
                max="2099-12-31"
                min="1900-01-01"
                value={draft.activeFrom}
                readOnly={managedTeam}
                required={!existing}
                onChange={event => change("activeFrom", event.target.value)}
                className={controlClass}
              />
            )}
          </Field>
        )}
        {identity("sex") && (
          <Field label="Sexo cadastral" error={fieldErrors.sex}>
            {(id, accessibility) => (
              <select
                id={id}
                {...accessibility}
                className={controlClass}
                required={!existing}
                disabled={managedTeam}
                value={draft.sex ?? ""}
                onChange={event => {
                  const sex = event.target.value;
                  change("sex", sex === "M" || sex === "F" ? sex : undefined);
                }}
              >
                <option value="">{existing ? "Não informado" : "Selecione"}</option>
                <option value="F">Feminino</option>
                <option value="M">Masculino</option>
              </select>
            )}
          </Field>
        )}
        {identity("activeUntil") && (
          <Field label="Fim do vínculo, se aplicável" error={fieldErrors.activeUntil}>
            {(id, accessibility) => (
              <input
                id={id}
                {...accessibility}
                type="date"
                max="2099-12-31"
                min={draft.activeFrom || "1900-01-01"}
                value={draft.activeUntil ?? ""}
                readOnly={managedTeam}
                onChange={event => change("activeUntil", event.target.value || undefined)}
                className={controlClass}
              />
            )}
          </Field>
        )}
        {fixedWeekend && <FixedRestFields employee={draft} input={input} onChange={setDraft} />}
        {!fixedWeekend && input.generationMode === "HOURS_ONLY" && (
          <details>
            <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold">Consultar regras dos dias já registrados</summary>
            <p className="text-sm text-app-muted">Neste modo, os dias já registrados são preservados. A organização das folgas não será recalculada.</p>
            <p className="text-sm">
              Organização registrada: {draft.offMode === "VARIABLE" ? "variável" : draft.offMode === "MIXED" ? "uma folga fixa" : "duas folgas fixas"}. Dias
              fixos: {draft.fixedOffDays.map(day => ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"][day]).join(", ") || "nenhum"}.
            </p>
          </details>
        )}
        {!fixedWeekend && input.generationMode !== "HOURS_ONLY" && (
          <>
            <FixedRestFields employee={draft} input={input} onChange={setDraft} />
            <Field label="Organização das folgas">
              {(id, accessibility) => (
                <select
                  id={id}
                  {...accessibility}
                  value={draft.offPattern}
                  onChange={event => change("offPattern", event.target.value as EscalaEmployee["offPattern"])}
                  className={controlClass}
                >
                  <option value="ANY">Priorizar folgas separadas (padrão)</option>
                  <option value="PREFER_CONSECUTIVE">Preferir consecutivas</option>
                  <option value="CONSECUTIVE">Consecutivas obrigatórias</option>
                </select>
              )}
            </Field>
            {usesRegisteredSundayRule ? (
              <p className={formStyles.fieldHint}>
                <strong>Regra padrão de descanso aos domingos.</strong> Com o sexo cadastral informado, o limite padrão é{" "}
                {defaultSundayLimit === 2 ? "de dois domingos trabalhados seguidos" : "de um domingo trabalhado por vez"}.
              </p>
            ) : (
              <>
                {draft.sex && input.endDate >= SUNDAY_RULE_START && (
                  <p className={formStyles.fieldHint}>
                    As opções abaixo valem para o período anterior a 13/12/2026. A partir dessa data, o sexo cadastral define o limite padrão de{" "}
                    {defaultSundayLimit} {defaultSundayLimit === 1 ? "domingo trabalhado seguido" : "domingos trabalhados seguidos"}.
                  </p>
                )}
                <Field label="Descanso aos domingos" hint="Esta configuração vale antes de 13/12/2026 ou enquanto o sexo cadastral estiver pendente.">
                  {(id, accessibility) => (
                    <select
                      id={id}
                      {...accessibility}
                      value={draft.sundayRestRule ?? "PROTECTIVE"}
                      onChange={event =>
                        setDraft(previous => ({
                          ...previous,
                          sundayRestRule: event.target.value as EscalaEmployee["sundayRestRule"],
                          maxConsecutiveSundays: event.target.value === "COMMERCE" ? 2 : 1,
                        }))
                      }
                      className={controlClass}
                    >
                      <option value="PROTECTIVE">Quinzenal protetivo — todos</option>
                      <option value="UNREVIEWED">Não conferido — limite protetivo</option>
                      <option value="CLT_386">Mulheres — quinzenal (art. 386 da CLT)</option>
                      <option value="COMMERCE">Regra geral do comércio — a cada 3 semanas</option>
                    </select>
                  )}
                </Field>
                <Field
                  label="Máximo de domingos seguidos"
                  hint="O padrão protetivo permite no máximo um domingo seguido. Dois exigem enquadramento específico conferido."
                >
                  {(id, accessibility) => (
                    <select
                      id={id}
                      {...accessibility}
                      value={draft.sundayRestRule === "COMMERCE" ? draft.maxConsecutiveSundays : 1}
                      onChange={event => change("maxConsecutiveSundays", Number(event.target.value) as 1 | 2)}
                      className={controlClass}
                    >
                      <option value={1}>1 domingo</option>
                      {draft.sundayRestRule === "COMMERCE" && <option value={2}>2 domingos</option>}
                    </select>
                  )}
                </Field>
              </>
            )}
          </>
        )}
        <div className={formStyles.field}>
          <label className={formStyles.check}>
            <input
              className={formStyles.checkInput}
              type="checkbox"
              checked={draft.allowTwoConsecutiveSundays === true}
              aria-describedby={sundayExceptionHintId}
              onChange={event => change("allowTwoConsecutiveSundays", event.target.checked ? true : undefined)}
            />
            <span>Permitir até dois domingos trabalhados seguidos para este colaborador</span>
          </label>
          <p id={sundayExceptionHintId} className={formStyles.fieldHint}>
            Ao desmarcar, volta a valer a regra padrão. O terceiro domingo seguido continua bloqueado. Esta opção não altera os dias já registrados nem comprova
            conformidade legal.
          </p>
        </div>
      </div>
      <Field
        label="Horário de trabalho"
        hint={
          input.generationMode === "HOURS_ONLY"
            ? "Informe uma referência real para propor horários. Sem horário fixo, nenhuma jornada fictícia é atribuída."
            : "Sem horário fixo, o sistema planeja as folgas, mas não conta essa pessoa por hora."
        }
      >
        {(id, accessibility) => (
          <select
            id={id}
            {...accessibility}
            value={draft.scheduleMode ?? "TIMED"}
            className={controlClass}
            onChange={event =>
              setDraft(previous => ({
                ...previous,
                scheduleMode: event.target.value as EscalaEmployee["scheduleMode"],
                ...(event.target.value !== "TIMED" ? { shiftIds: [] } : {}),
              }))
            }
          >
            <option value="TIMED">Com horário informado</option>
            <option value="MISSING">
              {input.generationMode === "HOURS_ONLY"
                ? "Horário não informado (não atribuir referência fictícia)"
                : "Horário não informado (simular presença e folgas)"}
            </option>
            <option value="UNTIMED">Sem horário fixo · enquadramento conferido</option>
          </select>
        )}
      </Field>
      {draft.scheduleMode === "MISSING" && (
        <p className="text-sm">
          {input.generationMode === "HOURS_ONLY" ? "Nenhuma referência fictícia será atribuída." : "Essa pessoa participa das folgas."} Se o arquivo trouxe
          horários zerados, eles ficam identificados como sem horário fixo (ENC). Acrescente um horário somente se houver uma referência real.
        </p>
      )}
      {draft.scheduleMode === "UNTIMED" && (
        <p className="text-sm">
          {input.generationMode === "HOURS_ONLY"
            ? "Os dias já registrados são mantidos. Sem grade, não são criadas presenças ou folgas."
            : fixedWeekend
              ? "Participa da grade com as folgas fixas da filial."
              : "Incluído no rodízio 5×2 e descanso quinzenal protetivo, com no máximo cinco dias seguidos de trabalho."}
          Os dias de trabalho não recebem turno nem horas fictícias: os já marcados viram presença e os horários salvos com data saem ao aplicar. A carga
          semanal é apenas uma referência cadastral.
        </p>
      )}
      {isAdministrativeEscalaSector(draft.sector) ? (
        <p className={textStyles.muted}>Setor administrativo: o cadastro fica salvo, mas não entra na escala nem na cobertura.</p>
      ) : (
        <Check
          label="Incluir colaborador no planejamento desta proposta"
          checked={draft.planningEnabled !== false}
          onChange={checked =>
            setDraft(previous => ({
              ...previous,
              planningEnabled: checked,
              planningExclusionReason: checked ? undefined : "Não incluído manualmente nesta proposta.",
            }))
          }
        />
      )}
      {draft.planningEnabled === false && (
        <Field label="Motivo da não inclusão" hint="Explique a decisão ou a informação que precisa ser corrigida. O cadastro permanece na equipe.">
          {(id, accessibility) => (
            <input
              id={id}
              {...accessibility}
              maxLength={240}
              value={draft.planningExclusionReason ?? ""}
              onChange={event => change("planningExclusionReason", event.target.value)}
              className={controlClass}
            />
          )}
        </Field>
      )}
      {draft.scheduleMode !== "UNTIMED" && draft.scheduleMode !== "MISSING" && (
        <EmployeeClockChoices shifts={input.shifts} ids={activeShiftIds} onChange={ids => change("shiftIds", ids)} />
      )}
      {onOpenCatalog && (
        <button type="button" className={buttonClass} onClick={onOpenCatalog}>
          Consultar catálogo global e alterar horário
        </button>
      )}
      {!fixedWeekend && input.generationMode !== "HOURS_ONLY" && (
        <PreferredRestDays
          label="Preferências de folga (não são bloqueios)"
          values={draft.preferredOffDays}
          change={values => change("preferredOffDays", values)}
        />
      )}
      <LeadershipFields employee={draft} input={input} onChange={value => change("leadership", value)} />
      <details className="space-y-3 border-t border-app-border pt-3">
        <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold">Histórico anterior e continuidade (avançado, opcional)</summary>
        <p className="text-sm text-app-muted">
          Informe os 21 dias anteriores a {displayDate(input.startDate)}, ou os dias desde a admissão real quando ela for recente. Não preencha folgas por
          suposição. Sem histórico, a continuidade anterior fica não verificada; isso não impede a proposta interna nem certifica sua conformidade legal
          completa.
        </p>
        <HistoryEditor employee={draft} input={input} entries={draft.history} onChange={value => change("history", value)} />
        <Check
          label="Conferi o histórico com os registros reais do colaborador"
          checked={draft.historyKnown}
          onChange={value => change("historyKnown", value)}
        />
      </details>
      {(error || (submitCount > 0 && !checked.employee)) && (
        <div role="alert" tabIndex={-1} className="text-sm text-app-danger-text">
          <p>{error || "Confira os campos indicados. O cadastro ainda não foi aplicado."}</p>
          {Object.entries(fieldErrors)
            .filter(([field]) => !["registration", "name", "sector", "role", "activeFrom", "activeUntil", "sex"].includes(field))
            .map(([field, message]) => (
              <p key={field}>{message}</p>
            ))}
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        <button className={primaryClass} type="submit">
          Aplicar cadastro à proposta
        </button>
        <button className={buttonClass} type="button" onClick={onCancel}>
          Cancelar edição
        </button>
      </div>
    </form>
  );
}
