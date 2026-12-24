"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useForm, useWatch } from "react-hook-form";
import type { EscalaApprovedPolicyView, EscalaApprovePolicyCommand } from "@/lib/escalas/access/access-contracts";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { useEscalaClientAccess } from "../access-context";
import { useApprovedPolicies } from "./approved-forms";
import { accessRequest } from "../workspace/operational-client";
import { buttonClass, Check, controlClass, Field, panelClass, primaryClass } from "../controls";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";

type ApprovalFields = { models: Record<string, string>; includeProtectedDays: boolean; reviewed: boolean; selected: string };

export function ApprovalAdministration({
  workspace,
  disabled,
  prepare,
  rebase,
}: {
  workspace: EscalaWorkspace;
  disabled: boolean;
  prepare: () => Promise<EscalaWorkspace | null>;
  rebase: (id: string) => void;
}) {
  const access = useEscalaClientAccess();
  const administrative = access?.channel === "ACCOUNT" && access.administrator && access.allBranches;
  const input = workspace.input;
  const policies = useApprovedPolicies(input.branchCode, input.startDate, input.endDate, administrative, workspace.revision, input.periodMode);
  const form = useForm<ApprovalFields>({ defaultValues: { models: {}, includeProtectedDays: false, reviewed: false, selected: "" } });
  const [models = {}, includeProtectedDays, reviewed, selected] = useWatch({
    control: form.control,
    name: ["models", "includeProtectedDays", "reviewed", "selected"],
  });
  const running = useRef(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const operation = useMutation({
    mutationFn: ({ kind, signal }: { kind: "approve" | "revoke"; signal: AbortSignal; policyId?: string }) =>
      kind === "approve" ? approve(signal) : revoke(signal),
    gcTime: 0,
    onSettled: (_data, _error, variables) => {
      if (!variables.signal.aborted) running.current = false;
    },
  });
  const busy = operation.isPending;
  const notice = operation.data ?? "";
  const error = operation.isError
    ? clientErrorMessage(operation.error, operation.variables.kind === "approve" ? "Não foi possível aprovar." : "Não foi possível revogar.")
    : "";
  const selectedPolicy = policies.policies.find(policy => policy.id === selected);
  if (!administrative) return null;
  /** Any change to what would be approved withdraws the authorization. */
  function change(field: "models" | "includeProtectedDays", value: Record<string, string> | boolean) {
    form.setValue(field, value);
    form.setValue("reviewed", false);
  }
  function run(kind: "approve" | "revoke") {
    if (disabled || running.current || (kind === "approve" ? !form.getValues("reviewed") : !selectedPolicy)) return;
    running.current = true;
    active.current = new AbortController();
    operation.mutate({ kind, signal: active.current.signal });
  }
  async function approve(signal: AbortSignal) {
    const saved = await prepare();
    if (!saved || signal.aborted) return "";
    if (saved.id !== workspace.id || saved.revision !== workspace.revision)
      throw new Error("A revisão mudou durante a conferência. Confira a revisão salva e marque a conferência novamente.");
    const chosen = form.getValues("models");
    const regimeModelSelections = saved.input.employees
      .filter(person => Boolean(chosen[person.id]?.trim()))
      .map(person => ({ id: crypto.randomUUID(), employeeId: person.id, label: chosen[person.id].trim() }));
    const command: EscalaApprovePolicyCommand = {
      action: "APPROVE",
      input: saved.input,
      origin: { workspaceId: saved.id, revision: saved.revision },
      regimeModelSelections,
      selectedSeedAssignments: form.getValues("includeProtectedDays")
        ? saved.input.assignments.flatMap(day =>
            day.kind === "ABSENCE" || day.kind === "HOLIDAY" ? [{ employeeId: day.employeeId, date: day.date, kind: day.kind }] : [],
          )
        : [],
    };
    const result = await accessRequest<{ policy: EscalaApprovedPolicyView }>("/api/escalas/approved-policy", command, signal);
    if (signal.aborted) return "";
    if (!result.policy?.id) throw new Error("O servidor não confirmou a versão aprovada. Consulte as versões antes de repetir.");
    form.setValue("selected", result.policy.id);
    form.setValue("reviewed", false);
    policies.refresh();
    return "Configuração aprovada. Para este planejamento usar a nova versão, confira e vincule-a abaixo. A aprovação não aplicou uma proposta à grade.";
  }
  async function revoke(signal: AbortSignal) {
    await accessRequest("/api/escalas/approved-policy", { action: "REVOKE", id: form.getValues("selected") }, signal);
    if (signal.aborted) return "";
    form.setValue("selected", "");
    policies.refresh();
    return "Versão revogada. O histórico foi preservado; novos usos operacionais dessa versão ficam bloqueados.";
  }
  return (
    <section className={panelClass} aria-labelledby="escala-approval-title">
      <h2 id="escala-approval-title" className={textStyles.sectionTitle}>
        Aprovar configuração e modelos para a filial
      </h2>
      <p className={textStyles.muted}>
        Filial {input.branchCode} · {input.visibleMonth ?? input.startDate} · revisão {workspace.revision}. A filial poderá trabalhar com os parâmetros de
        jornada desta revisão. O sistema registra a conta administrativa que libera o uso. A conferência formal e o nome de quem a realizou são opcionais para
        esta liberação.
      </p>
      <fieldset disabled={disabled || busy} className={layoutStyles.stackSmall}>
        <p>Escolha os cadastros que servirão de modelo. Cada novo colaborador herda o regime do exemplar; não herda seu histórico pessoal.</p>
        {input.employees.map(person => (
          <div key={person.id} className={layoutStyles.stackSmall}>
            <Check
              label={`Liberar modelo a partir de ${person.name} · ${person.registration}`}
              checked={person.id in models}
              onChange={value => {
                const next = { ...form.getValues("models") };
                if (value) next[person.id] = `${person.sector} · ${person.role}`;
                else delete next[person.id];
                change("models", next);
              }}
            />
            {person.id in models && (
              <Field label={`Nome do modelo de ${person.name}`}>
                {id => (
                  <input
                    id={id}
                    required
                    maxLength={120}
                    className={controlClass}
                    value={models[person.id]}
                    onChange={event => change("models", { ...form.getValues("models"), [person.id]: event.target.value })}
                  />
                )}
              </Field>
            )}
          </div>
        ))}
        <Check
          label="Incluir os afastamentos e feriados já registrados como dados iniciais aprovados"
          checked={includeProtectedDays}
          onChange={value => change("includeProtectedDays", value)}
        />
        <Check
          label="Autorizo esta filial a usar a configuração, os modelos e os dados iniciais desta revisão"
          checked={reviewed}
          onChange={value => form.setValue("reviewed", value)}
        />
        <button
          type="button"
          className={primaryClass}
          disabled={!reviewed || Object.keys(models).length === 0 || Object.values(models).some(label => !label.trim())}
          onClick={() => run("approve")}
        >
          Liberar esta configuração para a filial
        </button>
        <Field label="Versão aprovada deste período">
          {id => (
            <select id={id} className={controlClass} value={selectedPolicy?.id ?? ""} onChange={event => form.setValue("selected", event.target.value)}>
              <option value="">Escolha a versão</option>
              {policies.policies.map(policy => (
                <option key={policy.id} value={policy.id}>
                  Versão {policy.version} · {policy.regimeModels.length} modelo(s)
                </option>
              ))}
            </select>
          )}
        </Field>
        <p className={textStyles.muted}>
          Vincular cria uma nova revisão preservando o histórico. Não substitui a edição aberta pelo cadastro inicial da aprovação. Gere novamente após a
          vinculação.
        </p>
        {workspace.status === "PUBLISHED" && <p className={textStyles.muted}>Reabra a publicação como rascunho para vincular outra versão.</p>}
        <button
          type="button"
          className={buttonClass}
          disabled={!selectedPolicy || workspace.status !== "DRAFT"}
          onClick={() => {
            if (selectedPolicy) rebase(selectedPolicy.id);
          }}
        >
          Vincular versão ao planejamento atual
        </button>
        <details>
          <summary className={disclosureStyles.disclosureTrigger}>Revogar uma versão aprovada</summary>
          <p>Revogar bloqueia novos usos operacionais desta versão, sem apagar o histórico. Selecione a versão acima e confira o número antes de continuar.</p>
          <button type="button" className={buttonClass} disabled={!selectedPolicy} onClick={() => run("revoke")}>
            Revogar versão {selectedPolicy?.version ?? "selecionada"}
          </button>
        </details>
      </fieldset>
      {disabled && <p className={textStyles.muted}>Salve as alterações e resolva a proposta pendente antes de aprovar ou vincular uma versão.</p>}
      {policies.loading && <p role="status">Consultando versões aprovadas…</p>}
      {(error || policies.error) && (
        <p role="alert" className={textStyles.errorText}>
          {error || policies.error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      <button type="button" className={buttonClass} disabled={busy || policies.loading} onClick={policies.refresh}>
        Consultar versões novamente
      </button>
    </section>
  );
}
