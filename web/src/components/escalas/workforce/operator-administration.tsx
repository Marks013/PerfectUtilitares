"use client";

import { SidePanel } from "@/components/admin/side-panel";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useForm, useWatch } from "react-hook-form";
import type { EscalaAdministrationView, EscalaOperatorAdminHttpCommand, EscalaOperatorView } from "@/lib/escalas/access/access-contracts";
import { canonicalBranchCode } from "@/lib/escalas/branch-code";
import { resolveEscalaPermissionScope } from "@/lib/escalas/access/permission-scope";
import { ESCALA_OPERATOR_CAPABILITIES } from "@/lib/escalas/access/permissions";
import { isEscalaAdministrator, useEscalaClientAccess } from "../access-context";
import { accessRequest } from "../workspace/operational-client";
import { buttonClass, Check, controlClass, Field, primaryClass } from "../controls";
import permissionsStyles from "../admin/permission-table.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import formStyles from "../styles/form.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";

const NEW = "new";
type OperatorCapability = (typeof ESCALA_OPERATOR_CAPABILITIES)[number];
type BranchGrant = EscalaOperatorView["branchGrants"][number];
type OperatorMode = EscalaAdministrationView["policy"]["mode"];
const capabilityLabels = {
  "workspace.read": "Consultar planejamentos",
  "workspace.create": "Criar ou abrir o planejamento do mês",
  "workspace.save": "Salvar alterações permitidas",
  "schedule.generate": "Gerar e recalcular propostas",
  "schedule.apply": "Aplicar propostas e editar dias",
  "employee.manage": "Gerenciar equipe e ocorrências",
  "workspace.publish": "Publicar a escala conferida",
  "import.schedule.xlsx": "Importar folgas e horários no rascunho (XLSX)",
  "shift.manage": "Atribuir horários permitidos",
  "export.schedule.pdf": "Baixar PDF básico",
  "export.schedule.xlsx": "Baixar XLSX básico",
} satisfies Record<OperatorCapability, string>;

export const operatorCapabilityGroups = [
  { label: "Planejamento", capabilities: ["workspace.read", "workspace.create", "workspace.save", "schedule.generate", "schedule.apply", "workspace.publish"] },
  {
    label: "Equipe e ocorrências",
    capabilities: ["employee.manage", "shift.manage"],
    hint: "A gestão de equipe inclui editar o cadastro e as folgas semanais, registrar ou corrigir afastamentos, informar o retorno e registrar desligamentos na filial.",
  },
  { label: "Arquivos", capabilities: ["import.schedule.xlsx", "export.schedule.pdf", "export.schedule.xlsx"] },
] as const satisfies readonly { label: string; capabilities: readonly OperatorCapability[]; hint?: string }[];

const actionRequirements = [
  ["workspace.create", "workspace.read"],
  ["schedule.apply", "workspace.save"],
  ["import.schedule.xlsx", "workspace.save", "schedule.apply", "shift.manage", "employee.manage"],
] as const satisfies readonly (readonly OperatorCapability[])[];

/** Same read scope used when admitting a nominal session; nothing here grants access. */
export function previewOperatorBranchAccess(grants: readonly BranchGrant[], active: boolean, mode: OperatorMode) {
  const previewId = "operator-editor-preview";
  const scope = resolveEscalaPermissionScope(
    {
      tenantId: previewId,
      mode,
      principal: {
        kind: "operator",
        id: previewId,
        tenantId: previewId,
        active,
        branchGrants: grants.map(grant => ({ ...grant, operatorId: previewId, tenantId: previewId })),
      },
    },
    "workspace.read",
  );
  const readable = new Set(scope.kind === "branches" ? scope.branchCodes : []);
  return grants.map(grant => {
    const branch = canonicalBranchCode(grant.branchCode);
    const availability = !branch
      ? "Informe o código da filial."
      : !grant.active
        ? "Vínculo desativado nesta filial."
        : !active
          ? "O operador está inativo."
          : mode !== "SCOPED"
            ? "A entrada por nome está desativada no modo atual."
            : !grant.capabilities.includes("workspace.read")
              ? "Esta filial não permite consultar planejamentos nem habilita a entrada por nome."
              : readable.has(branch)
                ? "Consulta de planejamentos disponível nesta filial."
                : "Confira o código: há mais de um vínculo para esta filial.";
    const requirements = grant.active
      ? actionRequirements.flatMap(([action, ...dependencies]) => {
          if (!grant.capabilities.includes(action)) return [];
          const missing = dependencies.filter(capability => !grant.capabilities.includes(capability));
          return missing.length ? [`${capabilityLabels[action]} requer: ${missing.map(capability => capabilityLabels[capability]).join("; ")}.`] : [];
        })
      : [];
    return { availability, requirements };
  });
}

export function operatorBranchGrantsForCommand(
  grants: EscalaOperatorView["branchGrants"],
): Extract<EscalaOperatorAdminHttpCommand, { action: "REPLACE_BRANCH_GRANTS" }>["branchGrants"] {
  return grants.map(grant => ({
    branchCode: grant.branchCode,
    active: grant.active,
    capabilities: grant.capabilities.map(capability => {
      const allowed = ESCALA_OPERATOR_CAPABILITIES.find(value => value === capability);
      if (!allowed)
        throw new Error(
          `A filial ${grant.branchCode || "sem código"} contém a permissão ${capability}, que não pode ser concedida a operadores. A seleção foi preservada; confira o cadastro antes de substituir as permissões.`,
        );
      return allowed;
    }),
  }));
}

type EditorValues = { username: string; displayName: string; active: boolean; grants: (BranchGrant & { key: string })[] };

function OperatorEditor({
  operator,
  mode,
  busy,
  submit,
  onDirty,
}: {
  operator?: EscalaOperatorView;
  mode: OperatorMode;
  busy: boolean;
  submit: (command: EscalaOperatorAdminHttpCommand) => void;
  onDirty: (value: boolean) => void;
}) {
  const { register, handleSubmit, setValue, getValues, control } = useForm<EditorValues>({
    defaultValues: {
      username: operator?.username ?? "",
      displayName: operator?.displayName ?? "",
      active: operator?.active ?? true,
      grants: operator?.branchGrants.map(grant => ({ ...grant, capabilities: [...grant.capabilities], key: grant.branchCode })) ?? [],
    },
  });
  const { username, displayName, active, grants } = useWatch({ control }) as EditorValues;
  const setGrants = (next: (previous: EditorValues["grants"]) => EditorValues["grants"]) => setValue("grants", next(getValues("grants")));
  const branchGrants = grants.map(({ key: _key, ...grant }) => grant);
  const accessPreview = previewOperatorBranchAccess(branchGrants, active, mode);
  const profileDirty = Boolean(operator && (username !== operator.username || displayName !== operator.displayName || active !== operator.active));
  const grantsDirty = Boolean(operator && JSON.stringify(branchGrants) !== JSON.stringify(operator.branchGrants));
  const pending = profileDirty || grantsDirty || (!operator && Boolean(username || displayName || grants.length || !active));
  useEffect(() => {
    onDirty(pending);
  }, [onDirty, pending]);
  const [error, setError] = useState("");
  const validatedGrants = () => {
    try {
      return operatorBranchGrantsForCommand(branchGrants);
    } catch (cause) {
      setError(clientErrorMessage(cause, "Confira as permissões antes de salvar."));
      return null;
    }
  };
  const version = operator && { operatorId: operator.id, expectedPermissionVersion: operator.permissionVersion };
  const validateProfile = () => {
    if (!username.trim() || !displayName.trim()) {
      setError("Preencha o nome de entrada e o nome de exibição.");
      return false;
    }
    if (!operator && grants.some(grant => !grant.branchCode.trim())) {
      setError("Informe o código de cada filial antes de cadastrar.");
      return false;
    }
    setError("");
    return true;
  };
  const branchName = (grant: BranchGrant, index: number) => grant.branchCode.trim() || `nova ${index + 1}`;
  const change = (at: number, next: (grant: BranchGrant) => Partial<BranchGrant>) =>
    setGrants(previous => previous.map((grant, index) => (index === at ? { ...grant, ...next(grant) } : grant)));
  return (
    <div className={layoutStyles.stackSmall}>
      <form
        className={layoutStyles.stackSmall}
        onSubmit={handleSubmit(() => {
          if (busy || grantsDirty || !validateProfile()) return;
          if (operator && version) submit({ action: "UPDATE_OPERATOR", ...version, username: username.trim(), displayName: displayName.trim(), active });
          else {
            const validated = validatedGrants();
            if (validated) submit({ action: "CREATE_OPERATOR", username: username.trim(), displayName: displayName.trim(), active, branchGrants: validated });
          }
        })}
      >
        <fieldset disabled={busy || grantsDirty} className={layoutStyles.formGrid}>
          <Field label="Nome usado para entrar">
            {id => <input id={id} {...register("username")} className={controlClass} required maxLength={160} autoComplete="off" />}
          </Field>
          <Field label="Nome de exibição">{id => <input id={id} {...register("displayName")} className={controlClass} required maxLength={120} />}</Field>
          <Check label="Acesso ativo" checked={active} onChange={value => setValue("active", value)} />
        </fieldset>
        {error && (
          <p role="alert" className={textStyles.errorText}>
            {error}
          </p>
        )}
        <button className={primaryClass} disabled={busy || grantsDirty} type="submit">
          {operator ? "Salvar nome e situação" : "Cadastrar operador e filiais"}
        </button>
      </form>
      <fieldset disabled={busy || profileDirty} className={layoutStyles.stackSmall}>
        <legend className={textStyles.sectionTitle}>Permissões por filial</legend>
        <p className={textStyles.muted}>
          Para entrar por nome, o operador ativo precisa poder consultar planejamentos em pelo menos uma filial com vínculo ativo. Nenhuma ação é concedida
          automaticamente. Publicar não inclui reabrir uma publicação nem desbloquear dias; o que é da empresa toda fica só com o administrador.
        </p>
        {grants.length > 0 ? (
          <div className={permissionsStyles.permissionScroller}>
            <table className={permissionsStyles.permissionTable}>
              <thead>
                <tr>
                  <th scope="col">Pode fazer</th>
                  {grants.map((grant, index) => (
                    <th scope="col" key={grant.key}>
                      <Field label={`Código da filial ${index + 1}`}>
                        {id => (
                          <input
                            id={id}
                            className={controlClass}
                            required
                            maxLength={160}
                            value={grant.branchCode}
                            onChange={event => change(index, () => ({ branchCode: event.target.value }))}
                          />
                        )}
                      </Field>
                      <Check label="Vínculo ativo" checked={grant.active} onChange={value => change(index, () => ({ active: value }))} />
                      <button
                        type="button"
                        className={buttonClass}
                        aria-label={`Retirar a filial ${branchName(grant, index)} desta seleção`}
                        onClick={() => setGrants(previous => previous.filter((_, at) => at !== index))}
                      >
                        Retirar
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              {operatorCapabilityGroups.map(group => (
                <tbody key={group.label}>
                  <tr>
                    <th scope="rowgroup" colSpan={grants.length + 1}>
                      {group.label}
                      {"hint" in group && <p>{group.hint}</p>}
                    </th>
                  </tr>
                  {group.capabilities.map(capability => (
                    <tr key={capability}>
                      <th scope="row">{capabilityLabels[capability]}</th>
                      {grants.map((grant, index) => (
                        <td key={grant.key}>
                          <input
                            type="checkbox"
                            className={formStyles.checkInput}
                            aria-label={`${capabilityLabels[capability]} · filial ${branchName(grant, index)}`}
                            checked={grant.capabilities.includes(capability)}
                            onChange={event => {
                              const enabled = event.target.checked;
                              change(index, item => ({
                                capabilities: enabled ? [...item.capabilities, capability] : item.capabilities.filter(value => value !== capability),
                              }));
                            }}
                          />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </div>
        ) : (
          <p>Nenhuma filial selecionada. O operador não terá acesso a planejamentos.</p>
        )}
        {grants.map((grant, index) => (
          <div key={grant.key} role="status">
            <p>
              <strong>Filial {branchName(grant, index)}:</strong> {accessPreview[index].availability}
            </p>
            {accessPreview[index].requirements.length > 0 && (
              <ul>
                {accessPreview[index].requirements.map(note => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            )}
          </div>
        ))}
        <div className={layoutStyles.actions}>
          <button
            type="button"
            className={buttonClass}
            disabled={grants.length >= 256}
            onClick={() => setGrants(previous => [...previous, { key: crypto.randomUUID(), branchCode: "", active: true, capabilities: [] }])}
          >
            Adicionar filial
          </button>
          {operator && version && (
            <button
              type="button"
              className={primaryClass}
              onClick={() => {
                if (grants.some(grant => !grant.branchCode.trim())) {
                  setError("Informe o código de cada filial antes de salvar.");
                  return;
                }
                const validated = validatedGrants();
                if (validated) submit({ action: "REPLACE_BRANCH_GRANTS", ...version, branchGrants: validated });
              }}
            >
              Salvar filiais e ações
            </button>
          )}
        </div>
      </fieldset>
      <p className={textStyles.muted}>
        Salvar mudanças de acesso encerra as sessões desse operador. Ele precisará entrar novamente com as permissões atualizadas.
      </p>
      {(profileDirty || grantsDirty) && (
        <p role="status">
          Salve primeiro {profileDirty ? "o nome e a situação" : "as filiais e ações"} antes de alterar a outra parte. Assim as edições abertas não são
          descartadas.
        </p>
      )}
    </div>
  );
}

const adminEndpoint = "/api/escalas/access/admin";
const adminKey = ["escalas", "access-admin"];

async function requestAdministration(command: EscalaOperatorAdminHttpCommand | undefined, signal: AbortSignal) {
  const result = await accessRequest<EscalaAdministrationView>(adminEndpoint, command, signal);
  if (!result.policy || !Array.isArray(result.operators)) throw new Error("A lista de acessos não foi confirmada. Consulte novamente.");
  return result;
}

const describeAccessError = (cause: unknown) => clientErrorMessage(cause, "Não foi possível consultar os acessos.");

function Administration() {
  const [selected, setSelected] = useState<string | null>(null);
  const [editingDirty, setEditingDirty] = useState(false);
  const [editorReset, setEditorReset] = useState(0);
  const running = useRef(false);
  const lifetime = useRef(new AbortController());
  const queryClient = useQueryClient();
  // Só consulta ao abrir e a pedido: a versão lida é a que autoriza a próxima alteração.
  const list = useQuery({
    queryKey: adminKey,
    queryFn: ({ signal }) => requestAdministration(undefined, signal),
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const change = useMutation({
    gcTime: 0,
    mutationFn: (command: EscalaOperatorAdminHttpCommand) => requestAdministration(command, lifetime.current.signal),
    onSuccess: (result, command) => {
      if (command.action === "CREATE_OPERATOR") {
        const previousIds = new Set(queryClient.getQueryData<EscalaAdministrationView>(adminKey)?.operators.map(item => item.id));
        const created = result.operators.find(item => !previousIds.has(item.id));
        if (created) setSelected(created.id);
      }
      queryClient.setQueryData(adminKey, result);
    },
    onSettled: () => {
      running.current = false;
    },
  });
  useEffect(() => {
    if (lifetime.current.signal.aborted) lifetime.current = new AbortController();
    return () => lifetime.current.abort();
  }, []);
  const view = list.data;
  const busy = list.isFetching || change.isPending;
  const failure = change.isError ? change.error : !busy && list.isError ? list.error : null;
  const error = failure ? describeAccessError(failure) : "";
  const notice =
    busy || failure ? "" : change.isSuccess ? "Alteração confirmada. Confira a lista atualizada abaixo." : list.isSuccess ? "Acessos carregados." : "";

  function send(command: EscalaOperatorAdminHttpCommand) {
    if (running.current || list.isFetching) return;
    running.current = true;
    change.mutate(command);
  }

  function reload() {
    if (running.current) return;
    change.reset();
    void list.refetch();
  }

  const operator = view?.operators.find(item => item.id === selected);
  const open = selected !== null && Boolean(view) && (selected === NEW || Boolean(operator));
  const close = () => {
    setSelected(null);
    setEditingDirty(false);
    setEditorReset(value => value + 1);
  };
  const scoped = view?.policy.mode === "SCOPED";
  const feedback = (
    <>
      {busy && <p role="status">Processando acessos…</p>}
      {error && (
        <p role="alert" className={textStyles.errorText}>
          {error} As alterações abertas foram mantidas. Em conflito, consulte a lista antes de reenviar.
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
    </>
  );
  return (
    <section className={layoutStyles.stack} aria-labelledby="escala-operators-title">
      <header className={layoutStyles.areaHeading}>
        <div>
          <h1 id="escala-operators-title" className={textStyles.title}>
            Operadores e acessos
          </h1>
          <p className={textStyles.muted}>
            Quem entra no Escalas e o que pode fazer em cada filial. A entrada por nome separa a navegação; não comprova identidade pessoal.
          </p>
        </div>
        <button type="button" className={primaryClass} disabled={!view || busy} onClick={() => setSelected(NEW)}>
          Novo operador
        </button>
      </header>
      {!open && feedback}
      <div className={layoutStyles.actions}>
        <button type="button" className={buttonClass} disabled={busy} onClick={reload}>
          Consultar acessos novamente
        </button>
      </div>
      {view && (
        <>
          <div className={feedbackStyles.feedback}>
            <p>
              Entrada por nome: <strong>{scoped ? "liberada nas filiais marcadas" : "desligada, só o administrador entra"}</strong>
            </p>
            <p className={textStyles.muted}>Mudar encerra as sessões dos operadores. O acesso da conta administrativa é preservado.</p>
            <div className={layoutStyles.actions}>
              <button
                type="button"
                className={buttonClass}
                disabled={busy}
                onClick={() => send({ action: "SET_ACCESS_MODE", mode: scoped ? "ADMIN_ONLY" : "SCOPED", expectedVersion: view.policy.version })}
              >
                {scoped ? "Restringir entrada à administração" : "Permitir entrada por nome nas filiais liberadas"}
              </button>
            </div>
          </div>
          {view.operators.length ? (
            <div className={permissionsStyles.permissionScroller}>
              <table className={permissionsStyles.permissionTable}>
                <thead>
                  <tr>
                    <th scope="col">Operador</th>
                    <th scope="col">Entra como</th>
                    <th scope="col">Filiais</th>
                    <th scope="col">Situação</th>
                    <th scope="col">Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {view.operators.map(item => (
                    <tr key={item.id}>
                      <th scope="row">{item.displayName}</th>
                      <td>{item.username}</td>
                      <td>
                        {item.branchGrants
                          .filter(grant => grant.active)
                          .map(grant => grant.branchCode)
                          .join(", ") || "Nenhuma"}
                      </td>
                      <td>{item.active ? "Ativo" : "Inativo"}</td>
                      <td>
                        <div className={layoutStyles.actions}>
                          <button
                            type="button"
                            className={buttonClass}
                            aria-haspopup="dialog"
                            aria-label={`Editar ${item.displayName}`}
                            disabled={busy}
                            onClick={() => setSelected(item.id)}
                          >
                            Editar
                          </button>
                          <button
                            type="button"
                            className={buttonClass}
                            aria-label={`Encerrar sessões de ${item.displayName}`}
                            disabled={busy}
                            onClick={() => send({ action: "REVOKE_SESSIONS", operatorId: item.id, expectedPermissionVersion: item.permissionVersion })}
                          >
                            Encerrar sessões
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p>Nenhum operador cadastrado.</p>
          )}
        </>
      )}
      {open && view && (
        <SidePanel title={operator?.displayName ?? "Novo operador"} subtitle={operator?.username} onClose={close} locked={busy || editingDirty}>
          {feedback}
          {editingDirty && (
            <div className={layoutStyles.actions}>
              <p>Há alterações não salvas.</p>
              <button type="button" className={buttonClass} disabled={busy} onClick={close}>
                Descartar e fechar
              </button>
            </div>
          )}
          <OperatorEditor
            key={`${operator ? `${operator.id}:${operator.permissionVersion}` : NEW}:${editorReset}`}
            operator={operator}
            mode={view.policy.mode}
            busy={busy}
            submit={send}
            onDirty={setEditingDirty}
          />
        </SidePanel>
      )}
    </section>
  );
}

export function OperatorAdministration() {
  const access = useEscalaClientAccess();
  return isEscalaAdministrator(access) ? <Administration /> : null;
}
