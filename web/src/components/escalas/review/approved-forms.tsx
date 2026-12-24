"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useForm, useWatch } from "react-hook-form";
import type { EscalaClockOrigin, EscalaEmployeeEnrollment, EscalaWorkspaceAccessMetadata } from "@/lib/escalas/access/access-contracts";
import { isDate } from "@/lib/escalas/dates";
import type { EscalaPeriodMode } from "@/lib/escalas/planning-calendar";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { useEscalaClientAccess } from "../access-context";
import { approvedPoliciesFor } from "../workspace/operational-client";
import { createPlanDefaults } from "../plan/create-plan-defaults";
import type { WorkspaceSummary } from "../workspace/use-escalas-workspace";
import { buttonClass, controlClass, Field, primaryClass } from "../controls";
import { ClockOriginField, PlanningPeriodFields, selectedPlanningPeriod } from "../plan/planning-period-fields";
import type { CreateMonth } from "../workspace/workspace-team-actions";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";

const emptyEnrollment = { modelId: "", name: "", registration: "", sex: "", activeFrom: "" };

export function useApprovedPolicies(
  branchCode: string,
  startDate: string,
  endDate: string,
  enabled = true,
  revision = 0,
  periodMode: EscalaPeriodMode = "CALENDAR_MONTH",
) {
  const wanted = enabled && Boolean(branchCode && startDate && endDate);
  const query = useQuery({
    queryKey: ["escalas", "approved-policies", branchCode, startDate, endDate, periodMode, revision],
    queryFn: ({ signal }) => approvedPoliciesFor({ branchCode, startDate, endDate, periodMode }, signal),
    enabled: wanted,
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const loading = enabled && (!wanted || query.isFetching);
  return {
    policies: !loading && !query.isError ? (query.data ?? []) : [],
    loading,
    error: !loading && query.isError ? clientErrorMessage(query.error, "Não foi possível consultar as configurações. Tente novamente.") : "",
    // `refetch` also runs a disabled query, which would ask with an empty period.
    refresh: () => {
      if (wanted) void query.refetch();
    },
  };
}

export function CreateApprovedPlan({
  disabled,
  createMonth,
  embedded = false,
  plans = [],
  openId,
}: {
  disabled: boolean;
  createMonth: CreateMonth;
  embedded?: boolean;
  plans?: readonly WorkspaceSummary[];
  openId?: string;
}) {
  const access = useEscalaClientAccess();
  const branches = access?.branches.filter(branch => branch.capabilities.includes("workspace.create") && branch.capabilities.includes("workspace.read")) ?? [];
  const [branchChoice, setBranch] = useState("");
  const branchCode = branches.some(branch => branch.code === branchChoice) ? branchChoice : branches.length === 1 ? branches[0].code : "";
  const [chosenMonth, setMonth] = useState<string>();
  const month = chosenMonth ?? createPlanDefaults(plans, branchCode, openId).month;
  const [periodMode, setPeriodMode] = useState<EscalaPeriodMode>("CALENDAR_MONTH");
  const [selected, setSelected] = useState("");
  const [clockOrigin, setClockOrigin] = useState<EscalaClockOrigin>("BASE");
  const period = selectedPlanningPeriod(month, periodMode);
  const policies = useApprovedPolicies(branchCode, period?.startDate ?? "", period?.endDate ?? "", Boolean(branchCode && period), 0, periodMode);
  const available = policies.policies.filter(policy => !policy.revokedAt);
  const selection = available.find(policy => policy.id === selected) ?? available[0];
  const ready = !disabled && !policies.loading && Boolean(branchCode && period);
  const form = (
    <form
      className={layoutStyles.stackSmall}
      onSubmit={event => {
        event.preventDefault();
        if (!ready) return;
        createMonth(branchCode, month, {
          periodMode,
          ...(selection ? { approvedPolicyVersionId: selection.id } : {}),
          ...(clockOrigin === "PREVIOUS" ? { clockOrigin } : {}),
        });
      }}
    >
      <p className={textStyles.muted}>
        Escolha o período da filial. A configuração aprovada dessa faixa tem prioridade. Se precisar, o sistema confere a configuração do planejamento anterior.
      </p>
      <fieldset disabled={disabled} className={layoutStyles.formGrid}>
        <Field label="Filial autorizada">
          {id => (
            <select
              id={id}
              required
              className={controlClass}
              value={branchCode}
              onChange={event => {
                setBranch(event.target.value);
                setSelected("");
              }}
            >
              <option value="">Escolha a filial</option>
              {branches.map(branch => (
                <option key={branch.code} value={branch.code}>
                  {branch.code} · {branch.label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <PlanningPeriodFields
          mode={periodMode}
          month={month}
          onMode={value => {
            setPeriodMode(value);
            setSelected("");
          }}
          onMonth={value => {
            setMonth(value);
            setSelected("");
          }}
        />
        <ClockOriginField value={clockOrigin} onChange={setClockOrigin} />
        {selection && (
          <Field label="Configuração aprovada">
            {id => (
              <select id={id} className={controlClass} value={selection.id} onChange={event => setSelected(event.target.value)}>
                {available.map(policy => (
                  <option key={policy.id} value={policy.id}>
                    Versão {policy.version} · aprovada em {new Date(policy.approvedAt).toLocaleDateString("pt-BR")}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
      </fieldset>
      {policies.loading && <p role="status">Consultando configurações aprovadas…</p>}
      {policies.error && (
        <p role="alert" className={textStyles.errorText}>
          {policies.error}
        </p>
      )}
      {!policies.loading && !policies.error && branchCode && !selection && (
        <p role="status">A configuração anterior da filial será verificada ao abrir o rascunho.</p>
      )}
      <div className={layoutStyles.actions}>
        <button type="submit" className={primaryClass} disabled={!ready}>
          {selection ? "Criar com esta equipe" : "Criar ou abrir rascunho"}
        </button>
        <button type="button" className={buttonClass} disabled={disabled || policies.loading || !branchCode} onClick={policies.refresh}>
          Consultar novamente
        </button>
      </div>
    </form>
  );
  return embedded ? (
    form
  ) : (
    <details className={disclosureStyles.disclosure}>
      <summary className={disclosureStyles.disclosureTrigger}>Criar planejamento</summary>
      {form}
    </details>
  );
}

export function ApprovedEmployeeForm({
  workspace,
  disabled,
  add,
}: {
  workspace: EscalaWorkspace;
  disabled: boolean;
  add: (enrollment: Required<EscalaEmployeeEnrollment>) => Promise<boolean>;
}) {
  const approvalId = (workspace as EscalaWorkspace & Partial<EscalaWorkspaceAccessMetadata>).approvedPolicyVersionId;
  const input = workspace.input;
  const policies = useApprovedPolicies(input.branchCode, input.startDate, input.endDate, Boolean(approvalId), workspace.revision, input.periodMode);
  const approval = policies.policies.find(policy => policy.id === approvalId);
  const { register, handleSubmit, reset: resetFields, setValue, control } = useForm({ defaultValues: emptyEnrollment });
  const { modelId, name, registration, sex, activeFrom } = useWatch({ control, defaultValue: emptyEnrollment }) as typeof emptyEnrollment;
  const enrollment = useMutation({ gcTime: 0, mutationFn: add });
  const sending = useRef(false);
  const submitting = enrollment.isPending;
  const submitError = enrollment.isError
    ? "Não foi possível confirmar o cadastro. O preenchimento foi mantido; confira a conexão e tente novamente."
    : enrollment.data === false
      ? "O cadastro não foi confirmado. O preenchimento foi mantido; confira a orientação do planejamento antes de repetir."
      : "";
  const model = approval?.regimeModels.find(item => item.id === modelId);
  const duplicate = Boolean(registration.trim() && input.employees.some(person => person.registration === registration.trim()));
  const ready = Boolean(model && name.trim() && registration.trim() && sex && isDate(activeFrom) && !duplicate);
  const reset = () => {
    resetFields(emptyEnrollment);
    enrollment.reset();
  };
  const submit = handleSubmit(async () => {
    if (disabled || sending.current || !model || (sex !== "M" && sex !== "F") || !ready) return;
    sending.current = true;
    try {
      if (await enrollment.mutateAsync({ regimeModelId: model.id, name: name.trim(), registration: registration.trim(), sex, activeFrom }))
        resetFields(emptyEnrollment);
    } catch {
      // A falha fica em enrollment.isError e o preenchimento é mantido.
    } finally {
      sending.current = false;
    }
  });
  return (
    <details className={disclosureStyles.disclosure}>
      <summary className={disclosureStyles.disclosureTrigger}>Adicionar colaborador por modelo aprovado</summary>
      <form className={layoutStyles.stackSmall} onSubmit={submit}>
        <p className={textStyles.muted}>
          O cadastro usa a jornada e as regras do modelo aprovado. A próxima importação completa da equipe pode atualizar ou retirar este cadastro do
          planejamento.
        </p>
        <fieldset disabled={disabled || submitting || policies.loading || !approval} className={layoutStyles.formGrid}>
          <Field label="Nome completo">{id => <input id={id} {...register("name")} className={controlClass} required maxLength={160} />}</Field>
          <Field
            label="Matrícula"
            hint="Mantenha os zeros do cadastro original."
            error={duplicate ? "Esta matrícula já está cadastrada na filial. Confira o cadastro existente." : undefined}
          >
            {id => <input id={id} {...register("registration")} className={controlClass} required maxLength={50} />}
          </Field>
          <Field label="Sexo cadastral">
            {id => (
              <select id={id} {...register("sex")} className={controlClass} required>
                <option value="">Selecione</option>
                <option value="F">Feminino</option>
                <option value="M">Masculino</option>
              </select>
            )}
          </Field>
          <Field label="Data real de admissão">
            {id => <input id={id} {...register("activeFrom")} type="date" min="1900-01-01" max="2099-12-31" className={controlClass} required />}
          </Field>
          <Field label="Modelo de jornada aprovado">
            {id => (
              <select id={id} required className={controlClass} value={model?.id ?? ""} onChange={event => setValue("modelId", event.target.value)}>
                <option value="">Escolha o modelo</option>
                {approval?.regimeModels.map(item => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </fieldset>
        {policies.loading && <p role="status">Consultando modelos aprovados…</p>}
        {policies.error && (
          <p role="alert" className={textStyles.errorText}>
            {policies.error}
          </p>
        )}
        {!policies.loading && !policies.error && !approval && (
          <p className={textStyles.muted}>
            Este planejamento precisa estar vinculado a uma configuração aprovada e vigente. Peça ao administrador para conferir a liberação.
          </p>
        )}
        {approval && !approval.regimeModels.length && <p className={textStyles.muted}>O administrador ainda não liberou modelos de cadastro nesta versão.</p>}
        {submitError && (
          <p role="alert" className={textStyles.errorText}>
            {submitError}
          </p>
        )}
        <div className={layoutStyles.actions}>
          <button type="submit" className={primaryClass} disabled={disabled || submitting || !ready}>
            {submitting ? "Confirmando cadastro…" : "Cadastrar e salvar colaborador"}
          </button>
          <button type="button" className={buttonClass} disabled={disabled || submitting || policies.loading || !approvalId} onClick={policies.refresh}>
            Consultar modelos novamente
          </button>
          {Boolean(name || registration || sex || activeFrom || modelId) && (
            <button type="button" className={buttonClass} disabled={disabled || submitting} onClick={reset}>
              Descartar preenchimento do novo cadastro
            </button>
          )}
        </div>
      </form>
    </details>
  );
}
