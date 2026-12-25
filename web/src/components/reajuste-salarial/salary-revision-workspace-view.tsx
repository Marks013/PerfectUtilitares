"use client";

import { AlertCircle, Check, Download, FileSearch, FileSpreadsheet, Loader2, Plus, RotateCcw, Search, Trash2, Users } from "lucide-react";
import { useMemo } from "react";
import { bytesLabel } from "./reajuste-salarial-workspace-model";
import type { useSalaryRevisionWorkspaceController } from "./salary-revision-workspace";
import styles from "./reajuste-salarial.module.css";
import {
  candidatesForRule,
  createEmployeeSearchMatcher,
  formatClientCents,
  normalizeMoneyInput,
  selectedByOtherRules,
} from "./salary-revision-workspace-model";
import { Button } from "@/components/ui/button";

type Model = ReturnType<typeof useSalaryRevisionWorkspaceController>;
const MAX_VISIBLE_CANDIDATES_PER_RULE = 100;

export function SalaryRevisionWorkspaceView({ model }: { model: Model }) {
  const analysis = model.analysis;
  const employees = analysis?.employees;
  const roles = useMemo(
    () => [...new Set(employees?.map(employee => employee.role) ?? [])].sort((left, right) => left.localeCompare(right, "pt-BR")),
    [employees],
  );
  const matchesSearch = createEmployeeSearchMatcher(model.search);
  return (
    <div className={styles.workflow}>
      <section className={styles.panel}>
        <div className="flex items-start gap-3">
          <span className="grid size-10 place-items-center rounded-xl bg-app-surface-strong text-app-teal">
            <FileSpreadsheet className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="font-black text-app-fg">Relação de empregados FPRE131</h2>
            <p className="mt-1 text-sm text-app-muted">Envie um único `.xlsx`. A estrutura interna, salários e cadastros serão validados antes das regras.</p>
          </div>
        </div>

        <input
          ref={model.inputRef}
          id="salary-revision-file"
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          className="peer sr-only"
          disabled={model.busy}
          onChange={event => {
            model.setFile(event.target.files?.[0] ?? null);
            event.target.value = "";
          }}
        />
        <label
          htmlFor="salary-revision-file"
          className="mt-5 flex min-h-28 cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed border-app-border-strong bg-app-input px-5 py-5 text-center transition hover:border-app-teal peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-app-teal"
        >
          <FileSearch className="size-7 text-app-teal" aria-hidden="true" />
          <span className="mt-2 text-sm font-black text-app-fg">Selecionar FPRE131</span>
          <span className="mt-1 text-xs text-app-subtle">Somente `.xlsx`, até 10 MB</span>
        </label>

        {model.file ? (
          <div className="mt-4 flex flex-col gap-3 rounded-xl border border-app-border bg-app-card p-3 sm:flex-row sm:items-center">
            <Check className="size-4 shrink-0 text-app-lime" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-bold text-app-fg">{model.file.name}</p>
              <p className="text-xs text-app-subtle">{bytesLabel(model.file.size)}</p>
            </div>
            <Button
              variant="plain"
              type="button"
              onClick={model.analyze}
              disabled={model.busy}
              className="inline-flex items-center justify-center gap-2 app-radius-lg bg-app-teal px-4 py-2 text-xs font-black text-white disabled:opacity-50"
            >
              {model.state.status === "analyzing" ? <Loader2 className="size-4 animate-spin" /> : <FileSearch className="size-4" />}
              Analisar arquivo
            </Button>
          </div>
        ) : null}

        {analysis ? (
          <>
            <dl className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {[
                ["Colaboradores", analysis.employeeCount.toLocaleString("pt-BR")],
                ["Filiais", analysis.branchCount.toLocaleString("pt-BR")],
                ["Salários distintos", analysis.distinctSalaryCount.toLocaleString("pt-BR")],
                ["Faixa completa", `${formatClientCents(analysis.minimumSalaryCents)} – ${formatClientCents(analysis.maximumSalaryCents)}`],
              ].map(([label, value]) => (
                <div key={label} className="rounded-xl bg-app-surface-strong p-3">
                  <dt className="text-xs text-app-subtle">{label}</dt>
                  <dd className="mt-1 text-sm font-black text-app-fg">{value}</dd>
                </div>
              ))}
            </dl>

            <fieldset className="mt-6">
              <legend className="text-sm font-black text-app-fg">Escopo do reajuste</legend>
              <div className="mt-2 grid gap-3 md:grid-cols-2">
                {[
                  {
                    value: "all" as const,
                    title: "Todos os colaboradores",
                    description: "Usa o cálculo escolhido em cada regra e aplica o percentual geral aos demais.",
                  },
                  {
                    value: "rules_only" as const,
                    title: "Somente selecionados nas regras",
                    description: "Aceita várias regras e inclui no PDF somente quem foi selecionado nelas.",
                  },
                ].map(option => (
                  <label key={option.value} className="flex cursor-pointer gap-3 rounded-xl border border-app-border-strong bg-app-input p-4">
                    <input
                      type="radio"
                      name="salary-revision-scope"
                      value={option.value}
                      checked={model.adjustmentScope === option.value}
                      disabled={model.busy}
                      onChange={() => model.setAdjustmentScope(option.value)}
                      className="mt-1"
                    />
                    <span>
                      <span className="block text-sm font-black text-app-fg">{option.title}</span>
                      <span className="mt-1 block text-xs leading-5 text-app-muted">{option.description}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>

            <div className={`mt-6 ${!model.usesGeneralPercentage ? "opacity-55" : ""}`}>
              <label htmlFor="salary-revision-percentage" className="text-sm font-black text-app-fg">
                Percentual geral (%)
              </label>
              <input
                id="salary-revision-percentage"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                placeholder="4,42"
                value={model.percentage}
                disabled={model.busy || !model.usesGeneralPercentage}
                onChange={event => model.setPercentage(event.target.value)}
                className="mt-2 w-full rounded-xl border border-app-border-strong bg-app-input px-4 py-3 font-bold text-app-fg outline-none focus:border-app-teal focus-visible:ring-2 focus-visible:ring-app-teal"
              />
              <p className="mt-2 text-xs text-app-muted">
                {model.usesGeneralPercentage
                  ? "Usado pelas regras com cálculo Percentual geral e, no escopo Todos, pelos colaboradores sem regra."
                  : "Escolha Percentual geral no cálculo de uma regra para usar este campo com os selecionados."}
              </p>
            </div>

            <div className="mt-7 flex flex-col gap-3 border-t border-app-border pt-6 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="font-black text-app-fg">Regras especiais</h2>
                <p className="mt-1 text-xs text-app-muted">Faixas inclusivas e cargo opcional. Escolha salário fixo ou percentual e marque os colaboradores.</p>
              </div>
              <Button
                variant="plain"
                type="button"
                onClick={model.addRule}
                disabled={model.busy || model.rules.length >= 20}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-app-border-strong px-4 py-2 text-sm font-black text-app-fg disabled:opacity-50"
              >
                <Plus className="size-4" /> Adicionar regra
              </Button>
            </div>

            <div className="mt-4 space-y-5">
              {model.rules.map(rule => {
                const candidates = candidatesForRule(analysis, rule);
                const unavailable = selectedByOtherRules(model.rules, rule.id);
                const visible = candidates.filter(matchesSearch);
                const visibleCandidates = visible.slice(0, MAX_VISIBLE_CANDIDATES_PER_RULE);
                const selected = new Set(rule.selectedRegistrations);
                return (
                  <article key={rule.id} className="rounded-2xl border border-app-border bg-app-card p-4 sm:p-5">
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <label htmlFor={`rule-name-${rule.id}`} className="text-xs font-black text-app-muted">
                          Nome da regra
                        </label>
                        <input
                          id={`rule-name-${rule.id}`}
                          value={rule.name}
                          disabled={model.busy}
                          onChange={event => model.updateRule(rule.id, { name: event.target.value })}
                          className="mt-1 w-full app-radius-lg border border-app-border-strong bg-app-input px-3 py-2 font-bold text-app-fg"
                        />
                      </div>
                      <Button
                        variant="plain"
                        type="button"
                        disabled={model.busy}
                        onClick={() => model.removeRule(rule.id)}
                        aria-label={`Excluir ${rule.name}`}
                        className="grid size-9 place-items-center app-radius-lg text-app-danger-text hover:bg-app-danger-soft"
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </div>
                    <div className="mt-4 grid gap-3 sm:grid-cols-2">
                      {[
                        ["Salário mínimo", "minimumSalary" as const, rule.minimumSalary, "1.300,00"],
                        ["Salário máximo", "maximumSalary" as const, rule.maximumSalary, "2.100,00"],
                      ].map(([label, field, value, placeholder]) => (
                        <label key={field} className="text-xs font-black text-app-muted">
                          {label}
                          <span className="relative mt-1 block">
                            <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm font-black text-app-subtle">R$</span>
                            <input
                              type="text"
                              inputMode="decimal"
                              autoComplete="off"
                              value={value}
                              disabled={model.busy}
                              placeholder={placeholder}
                              onChange={event => model.updateRule(rule.id, { [field]: event.target.value })}
                              onBlur={event => model.updateRule(rule.id, { [field]: normalizeMoneyInput(event.target.value) })}
                              className="w-full app-radius-lg border border-app-border-strong bg-app-input py-2 pl-10 pr-3 font-bold text-app-fg"
                            />
                          </span>
                        </label>
                      ))}
                    </div>
                    <div className="mt-4 grid gap-3 sm:grid-cols-2">
                      <label className="text-xs font-black text-app-muted">
                        Cargo (opcional)
                        <select
                          value={rule.roleFilter ?? ""}
                          disabled={model.busy}
                          onChange={event => model.updateRule(rule.id, { roleFilter: event.target.value })}
                          className="mt-1 w-full min-w-0 app-radius-lg border border-app-border-strong bg-app-input px-3 py-2 text-app-fg"
                        >
                          <option value="">Todos os cargos na faixa</option>
                          {roles.map(role => (
                            <option key={role} value={role}>
                              {role}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="text-xs font-black text-app-muted">
                        Cálculo da regra
                        <select
                          value={rule.calculation ?? "fixed"}
                          disabled={model.busy}
                          onChange={event => model.updateRule(rule.id, { calculation: event.target.value as "fixed" | "general_percentage" | "percentage" })}
                          className="mt-1 w-full app-radius-lg border border-app-border-strong bg-app-input px-3 py-2 text-app-fg"
                        >
                          <option value="general_percentage">Percentual geral</option>
                          <option value="percentage">Percentual próprio</option>
                          <option value="fixed">Novo salário fixo</option>
                        </select>
                      </label>
                    </div>
                    {(rule.calculation ?? "fixed") === "fixed" ? (
                      <label className="mt-4 block text-xs font-black text-app-muted">
                        Novo salário fixo (R$)
                        <input
                          type="text"
                          inputMode="decimal"
                          autoComplete="off"
                          value={rule.newSalary}
                          disabled={model.busy}
                          placeholder="2.250,00"
                          onChange={event => model.updateRule(rule.id, { newSalary: event.target.value })}
                          onBlur={event => model.updateRule(rule.id, { newSalary: normalizeMoneyInput(event.target.value) })}
                          className="mt-1 w-full app-radius-lg border border-app-border-strong bg-app-input px-3 py-2 text-app-fg"
                        />
                      </label>
                    ) : rule.calculation === "percentage" ? (
                      <label className="mt-4 block text-xs font-black text-app-muted">
                        Percentual próprio (%)
                        <input
                          type="text"
                          inputMode="decimal"
                          autoComplete="off"
                          value={rule.percentage ?? ""}
                          disabled={model.busy}
                          placeholder="1,03"
                          onChange={event => model.updateRule(rule.id, { percentage: event.target.value })}
                          className="mt-1 w-full app-radius-lg border border-app-border-strong bg-app-input px-3 py-2 text-app-fg"
                        />
                      </label>
                    ) : (
                      <p className="mt-3 text-xs text-app-muted">Cada selecionado recebe o percentual geral sobre o próprio salário atual.</p>
                    )}
                    <p className="mt-3 text-xs text-app-muted">
                      O nome identifica a regra. Faixa e cargo filtram os candidatos; a seleção define quem recebe a regra. Ao mudar os filtros, seleções fora
                      deles são removidas.
                    </p>
                    <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <p className="text-xs text-app-muted">
                        {candidates.length.toLocaleString("pt-BR")} na faixa · {selected.size.toLocaleString("pt-BR")} selecionados
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          variant="plain"
                          type="button"
                          disabled={model.busy}
                          onClick={() => model.updateRule(rule.id, { selectedRegistrations: [] })}
                          className="app-radius-lg border border-app-border-strong px-3 py-2 text-xs font-black text-app-fg"
                        >
                          Desmarcar tudo
                        </Button>
                        <Button
                          variant="plain"
                          type="button"
                          disabled={model.busy || visible.length === 0}
                          onClick={() => model.selectRange(rule.id)}
                          className="app-radius-lg bg-app-teal px-3 py-2 text-xs font-black text-white disabled:opacity-50"
                        >
                          {model.search.trim() ? "Selecionar resultados" : "Selecionar faixa"}
                        </Button>
                      </div>
                    </div>
                    {candidates.length > 0 ? (
                      <>
                        <label className="relative mt-4 block">
                          <span className="sr-only">Filtrar candidatos de {rule.name}</span>
                          <Search className="absolute left-3 top-2.5 size-4 text-app-subtle" />
                          <input
                            type="search"
                            value={model.search}
                            disabled={model.busy}
                            onChange={event => model.setSearch(event.target.value)}
                            placeholder="Filtrar por nome, cadastro, cargo ou filial"
                            className="w-full app-radius-lg border border-app-border-strong bg-app-input py-2 pl-9 pr-3 text-sm text-app-fg"
                          />
                        </label>
                        <p className="mt-2 text-xs text-app-muted">
                          A busca restringe a lista e Selecionar resultados. Seleções anteriores continuam marcadas; use Desmarcar tudo para reiniciar.
                        </p>
                        <div className="mt-3 max-h-72 overflow-auto rounded-xl border border-app-border bg-app-card">
                          <table className="w-full min-w-[680px] bg-app-card text-left text-xs">
                            <thead className="sticky top-0 bg-app-surface-strong text-app-muted">
                              <tr>
                                <th className="px-3 py-2">Usar</th>
                                <th className="px-3 py-2">Filial</th>
                                <th className="px-3 py-2">Cadastro</th>
                                <th className="px-3 py-2">Nome</th>
                                <th className="px-3 py-2">Cargo</th>
                                <th className="min-w-28 whitespace-nowrap border-l border-app-border bg-app-surface-strong px-4 py-2 text-right">Salário</th>
                              </tr>
                            </thead>
                            <tbody>
                              {visibleCandidates.map(employee => {
                                const locked = unavailable.has(employee.registration);
                                return (
                                  <tr key={employee.registration} className="border-t border-app-border text-app-fg">
                                    <td className="px-3 py-2">
                                      <input
                                        type="checkbox"
                                        checked={selected.has(employee.registration)}
                                        disabled={locked || model.busy}
                                        onChange={() => model.toggleRegistration(rule.id, employee.registration)}
                                        aria-label={`Selecionar ${employee.employeeName}`}
                                      />
                                    </td>
                                    <td className="px-3 py-2">{employee.branchAlias}</td>
                                    <td className="px-3 py-2 tabular-nums">{employee.registration}</td>
                                    <td className="px-3 py-2 font-bold">{employee.employeeName}</td>
                                    <td className="px-3 py-2">{employee.role}</td>
                                    <td className="min-w-28 whitespace-nowrap border-l border-app-border bg-app-surface px-4 py-2 text-right font-bold tabular-nums">
                                      {formatClientCents(employee.currentSalaryCents)}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                        {visible.length > visibleCandidates.length ? (
                          <p className="mt-2 text-xs text-app-muted">
                            Exibindo os primeiros {MAX_VISIBLE_CANDIDATES_PER_RULE.toLocaleString("pt-BR")} de {visible.length.toLocaleString("pt-BR")}. Use o
                            filtro para localizar os demais colaboradores.
                          </p>
                        ) : null}
                      </>
                    ) : (
                      <p className="mt-3 rounded-xl bg-app-surface-strong p-3 text-xs text-app-muted">
                        Nenhum colaborador atende à faixa e ao cargo informados. Confira a faixa completa do arquivo:{" "}
                        {formatClientCents(analysis.minimumSalaryCents)} a {formatClientCents(analysis.maximumSalaryCents)}.
                      </p>
                    )}
                  </article>
                );
              })}
            </div>
          </>
        ) : null}

        {model.state.status === "error" ? (
          <div className="mt-5 rounded-xl border app-border-danger app-bg-danger-soft p-4 text-sm app-text-danger" role="alert">
            <p className="font-black">Revise os dados:</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {model.state.messages.map(message => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {model.state.status === "success" ? (
          <div className="mt-5 rounded-xl border app-border-success app-bg-success-soft p-4 text-sm app-text-success [overflow-wrap:anywhere]" role="status">
            <strong>PDF gerado.</strong> Baixando {model.state.fileName}.
          </div>
        ) : null}
        {model.state.status === "generating" ? (
          <div className="mt-5" aria-live="polite">
            <div className="flex justify-between text-xs font-bold text-app-muted">
              <span>{model.state.progress < 99 ? "Enviando arquivo" : "Validando regras e gerando PDF"}</span>
              <span>{model.state.progress < 99 ? `${model.state.progress}%` : "Processando"}</span>
            </div>
            <div className="mt-2 h-2 overflow-hidden rounded-full bg-app-surface-strong">
              <div
                className={`h-full rounded-full bg-app-teal ${model.state.progress >= 99 ? "animate-pulse" : ""}`}
                style={{ width: `${model.state.progress}%` }}
              />
            </div>
          </div>
        ) : null}

        <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <Button
            variant="plain"
            type="button"
            onClick={model.reset}
            className="inline-flex items-center justify-center gap-2 rounded-xl border border-app-border-strong px-5 py-3 text-sm font-black text-app-fg"
          >
            <RotateCcw className="size-4" /> Limpar
          </Button>
          <Button
            variant="plain"
            type="button"
            onClick={model.generate}
            disabled={model.busy || !model.analysis}
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-app-canvas px-5 py-3 text-sm font-black text-white disabled:opacity-50"
          >
            {model.busy ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />} Gerar PDF de reajuste
          </Button>
        </div>
      </section>

      <aside className="space-y-4">
        <section className={styles.panel}>
          <Users className="size-6 text-app-teal" />
          <h2 className="mt-3 font-black text-app-fg">Distribuição atual</h2>
          <dl className="mt-4 grid grid-cols-2 gap-3 text-xs">
            <div className="rounded-xl bg-app-surface-strong p-3">
              <dt className="text-app-subtle">{model.adjustmentScope === "all" ? "Regra geral" : "Fora do escopo"}</dt>
              <dd className="mt-1 font-black text-app-fg">{((model.analysis?.employeeCount ?? 0) - model.specialCount).toLocaleString("pt-BR")}</dd>
            </div>
            <div className="rounded-xl bg-app-surface-strong p-3">
              <dt className="text-app-subtle">Regras especiais</dt>
              <dd className="mt-1 font-black text-app-fg">{model.specialCount.toLocaleString("pt-BR")}</dd>
            </div>
          </dl>
        </section>
        <section className={styles.panel}>
          <AlertCircle className="size-6 text-app-amber" />
          <h2 className="mt-3 font-black text-app-fg">Regra de cálculo</h2>
          <p className="mt-2 text-sm leading-6 text-app-muted">
            {model.adjustmentScope === "all"
              ? "Selecionados recebem o cálculo escolhido na regra: salário fixo, percentual geral ou próprio. Os demais recebem o percentual geral e aparecem no PDF."
              : "Somente selecionados nas regras entram no cálculo e no PDF, com salário fixo ou percentual conforme cada regra. Os demais ficam fora."}
          </p>
        </section>
      </aside>
    </div>
  );
}
