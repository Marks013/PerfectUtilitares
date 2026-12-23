"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { useEffect, useRef, useState } from "react";
import type { EscalaApprovedPolicyView, EscalaEmployeeEnrollment, EscalaWorkspaceAccessMetadata } from "@/lib/escalas/access/access-contracts";
import { isDate } from "@/lib/escalas/dates";
import type { EscalaPeriodMode } from "@/lib/escalas/planning-calendar";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { useEscalaClientAccess } from "./access-context";
import { approvedPoliciesFor } from "./operational-client";
import { createPlanDefaults } from "./create-plan-defaults";
import type { WorkspaceSummary } from "./use-escalas-workspace";
import { buttonClass, controlClass, Field, primaryClass } from "./controls";
import { PlanningPeriodFields, selectedPlanningPeriod } from "./planning-period-fields";
import type { CreateMonth } from "./workspace-team-actions";
import styles from "./escalas.module.css";

export function useApprovedPolicies(
  branchCode: string,
  startDate: string,
  endDate: string,
  enabled = true,
  revision = 0,
  periodMode: EscalaPeriodMode = "CALENDAR_MONTH",
) {
  const [retry, setRetry] = useState(0);
  const key = `${branchCode}:${startDate}:${endDate}:${periodMode}:${revision}:${retry}`;
  const [state, setState] = useState<{ key: string; policies: EscalaApprovedPolicyView[]; loading: boolean; error: string }>({
    key: "",
    policies: [],
    loading: enabled,
    error: "",
  });
  useEffect(() => {
    if (!enabled || !branchCode || !startDate || !endDate) return;
    const abort = new AbortController();
    setState({ key, policies: [], loading: true, error: "" });
    void approvedPoliciesFor({ branchCode, startDate, endDate, periodMode }, abort.signal)
      .then((policies) => {
        if (!abort.signal.aborted) setState({ key, policies, loading: false, error: "" });
      })
      .catch((cause) => {
        if (!abort.signal.aborted)
          setState({ key, policies: [], loading: false, error: clientErrorMessage(cause, "Não foi possível consultar as configurações. Tente novamente.") });
      });
    return () => abort.abort();
  }, [branchCode, startDate, endDate, periodMode, enabled, key]);
  return {
    policies: state.key === key ? state.policies : [],
    loading: enabled && (state.key !== key || state.loading),
    error: state.key === key ? state.error : "",
    refresh: () => setRetry((value) => value + 1),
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
  const branches =
    access?.branches.filter((branch) => branch.capabilities.includes("workspace.create") && branch.capabilities.includes("workspace.read")) ?? [];
  const [branchChoice, setBranch] = useState("");
  const branchCode = branches.some((branch) => branch.code === branchChoice) ? branchChoice : branches.length === 1 ? branches[0].code : "";
  const [chosenMonth, setMonth] = useState<string>();
  const month = chosenMonth ?? createPlanDefaults(plans, branchCode, openId).month;
  const [periodMode, setPeriodMode] = useState<EscalaPeriodMode>("CALENDAR_MONTH");
  const [selected, setSelected] = useState("");
  const period = selectedPlanningPeriod(month, periodMode);
  const policies = useApprovedPolicies(branchCode, period?.startDate ?? "", period?.endDate ?? "", Boolean(branchCode && period), 0, periodMode);
  const available = policies.policies.filter((policy) => !policy.revokedAt);
  const selection = available.find((policy) => policy.id === selected) ?? available[0];
  const ready = !disabled && !policies.loading && Boolean(branchCode && period);
  const form = (
    <form
      className={styles.stackSmall}
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        createMonth(branchCode, month, { periodMode, ...(selection ? { approvedPolicyVersionId: selection.id } : {}) });
      }}
    >
      <p className={styles.muted}>
        Escolha o período da filial. A configuração aprovada dessa faixa tem prioridade. Se precisar, o sistema confere a configuração do planejamento anterior.
      </p>
      <fieldset disabled={disabled} className={styles.formGrid}>
        <Field label="Filial autorizada">
          {(id) => (
            <select
              id={id}
              required
              className={controlClass}
              value={branchCode}
              onChange={(event) => {
                setBranch(event.target.value);
                setSelected("");
              }}
            >
              <option value="">Escolha a filial</option>
              {branches.map((branch) => (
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
          onMode={(value) => {
            setPeriodMode(value);
            setSelected("");
          }}
          onMonth={(value) => {
            setMonth(value);
            setSelected("");
          }}
        />
        {selection && (
          <Field label="Configuração aprovada">
            {(id) => (
              <select id={id} className={controlClass} value={selection.id} onChange={(event) => setSelected(event.target.value)}>
                {available.map((policy) => (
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
        <p role="alert" className={styles.errorText}>
          {policies.error}
        </p>
      )}
      {!policies.loading && !policies.error && branchCode && !selection && (
        <p role="status">A configuração anterior da filial será verificada ao abrir o rascunho.</p>
      )}
      <div className={styles.actions}>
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
    <details className={styles.disclosure}>
      <summary className={styles.disclosureTrigger}>Criar planejamento</summary>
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
  const approval = policies.policies.find((policy) => policy.id === approvalId);
  const [modelId, setModelId] = useState("");
  const [name, setName] = useState("");
  const [registration, setRegistration] = useState("");
  const [sex, setSex] = useState<Required<EscalaEmployeeEnrollment>["sex"] | "">("");
  const [activeFrom, setActiveFrom] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const submittingRef = useRef(false);
  const model = approval?.regimeModels.find((item) => item.id === modelId);
  const duplicate = Boolean(registration.trim() && input.employees.some((person) => person.registration === registration.trim()));
  const ready = Boolean(model && name.trim() && registration.trim() && sex && isDate(activeFrom) && !duplicate);
  const reset = () => {
    setName("");
    setRegistration("");
    setSex("");
    setActiveFrom("");
    setModelId("");
    setSubmitError("");
  };
  return (
    <details className={styles.disclosure}>
      <summary className={styles.disclosureTrigger}>Adicionar colaborador por modelo aprovado</summary>
      <form
        className={styles.stackSmall}
        onSubmit={async (event) => {
          event.preventDefault();
          if (disabled || submittingRef.current || !model || !sex || !ready) return;
          submittingRef.current = true;
          setSubmitting(true);
          setSubmitError("");
          try {
            if (await add({ regimeModelId: model.id, name: name.trim(), registration: registration.trim(), sex, activeFrom })) reset();
            else setSubmitError("O cadastro não foi confirmado. O preenchimento foi mantido; confira a orientação do planejamento antes de repetir.");
          } catch {
            setSubmitError("Não foi possível confirmar o cadastro. O preenchimento foi mantido; confira a conexão e tente novamente.");
          } finally {
            submittingRef.current = false;
            setSubmitting(false);
          }
        }}
      >
        <p className={styles.muted}>
          O cadastro usa a jornada e as regras do modelo aprovado. A próxima importação completa da equipe pode atualizar ou retirar este cadastro do
          planejamento.
        </p>
        <fieldset disabled={disabled || submitting || policies.loading || !approval} className={styles.formGrid}>
          <Field label="Nome completo">
            {(id) => <input id={id} className={controlClass} value={name} required maxLength={160} onChange={(event) => setName(event.target.value)} />}
          </Field>
          <Field
            label="Matrícula"
            hint="Mantenha os zeros do cadastro original."
            error={duplicate ? "Esta matrícula já está cadastrada na filial. Confira o cadastro existente." : undefined}
          >
            {(id) => (
              <input id={id} className={controlClass} value={registration} required maxLength={50} onChange={(event) => setRegistration(event.target.value)} />
            )}
          </Field>
          <Field label="Sexo cadastral">
            {(id) => (
              <select
                id={id}
                className={controlClass}
                value={sex}
                required
                onChange={(event) => {
                  const value = event.target.value;
                  setSex(value === "M" || value === "F" ? value : "");
                }}
              >
                <option value="">Selecione</option>
                <option value="F">Feminino</option>
                <option value="M">Masculino</option>
              </select>
            )}
          </Field>
          <Field label="Data real de admissão">
            {(id) => (
              <input
                id={id}
                type="date"
                min="1900-01-01"
                max="2099-12-31"
                className={controlClass}
                value={activeFrom}
                required
                onChange={(event) => setActiveFrom(event.target.value)}
              />
            )}
          </Field>
          <Field label="Modelo de jornada aprovado">
            {(id) => (
              <select id={id} required className={controlClass} value={model?.id ?? ""} onChange={(event) => setModelId(event.target.value)}>
                <option value="">Escolha o modelo</option>
                {approval?.regimeModels.map((item) => (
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
          <p role="alert" className={styles.errorText}>
            {policies.error}
          </p>
        )}
        {!policies.loading && !policies.error && !approval && (
          <p className={styles.muted}>
            Este planejamento precisa estar vinculado a uma configuração aprovada e vigente. Peça ao administrador para conferir a liberação.
          </p>
        )}
        {approval && !approval.regimeModels.length && <p className={styles.muted}>O administrador ainda não liberou modelos de cadastro nesta versão.</p>}
        {submitError && (
          <p role="alert" className={styles.errorText}>
            {submitError}
          </p>
        )}
        <div className={styles.actions}>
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
