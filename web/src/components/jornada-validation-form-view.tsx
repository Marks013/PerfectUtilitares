"use client";

import { CheckCircle2, Clock3, Loader2, RotateCcw } from "lucide-react";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { JornadaBatchPanel } from "./jornada-batch-panel";
import { ResultCard } from "./jornada-result-card";
import type { useJornadaValidationFormController } from "./jornada-validation-form";
import {
  getCombinedMonthlyHours,
  getCombinedWeeklyHours,
  INTERJORNADA_HELP_TEXT,
  isCombinedResponse,
  joinCodigos,
  sumDurations,
} from "./jornada-validation-form-model";
import { JornadaHistorySection } from "./jornada-validation-form-jornada-history-section";

type Model = ReturnType<typeof useJornadaValidationFormController>;

export function JornadaValidationFormView({ model, onClear }: { model: Model; onClear?: () => void }) {
  const {
    autoFormatar,
    autoFormatarField,
    canShowSabado,
    duracaoPrincipal,
    duracaoSegundaJornada,
    form,
    formatField,
    hasAccount,
    history,
    horariosField,
    interjornadaAtiva,
    mutation,
    sabadoField,
    segundaJornadaField,
    signal,
    submitValidation,
    temJornadaNoturna,
  } = model;
  return (
    <div className="jornada-studio">
      <section className="jornada-command" aria-labelledby="jornada-validator-title">
        <header className="jornada-command__intro">
          <h1 id="jornada-validator-title">Validar jornada</h1>
          {temJornadaNoturna ? (
            <aside className="rounded-xl border border-amber-300/40 bg-amber-100/10 p-4 text-sm leading-relaxed text-app-muted">
              <strong className="block text-app-fg">Hora noturna reduzida — aviso orientativo</strong>
              <span className="mt-1 block">
                No trabalho urbano entre 22h e 5h, cada 52min30s corresponde a 1 hora noturna: 7 horas reais equivalem a 8 horas computadas, com adicional de no
                mínimo 20%. Se a jornada noturna for cumprida e continuar após 5h, a prorrogação pode receber tratamento noturno conforme o caso. Confirme
                sempre a convenção, o acordo coletivo e a orientação do RH.
              </span>
            </aside>
          ) : null}
        </header>

        <form onSubmit={form.handleSubmit(submitValidation)} className="jornada-validator-panel">
          <fieldset className="jornada-mode">
            <legend className="sr-only">Modo de validação</legend>
            <button type="button" aria-pressed={!interjornadaAtiva} onClick={() => form.setValue("interjornadaAtiva", false)}>
              Uma jornada
            </button>
            <button type="button" aria-pressed={interjornadaAtiva} onClick={() => form.setValue("interjornadaAtiva", true)}>
              Descanso entre jornadas
            </button>
          </fieldset>
          {interjornadaAtiva ? <p className="jornada-field-hint">{INTERJORNADA_HELP_TEXT}</p> : null}

          <label className="jornada-field">
            <span>{interjornadaAtiva ? "Primeira jornada" : "Marcações de segunda a sexta"}</span>
            <input
              {...horariosField}
              id="jornada-horarios"
              aria-invalid={Boolean(form.formState.errors.horarios) || undefined}
              aria-describedby={form.formState.errors.horarios ? "jornada-horarios-hint jornada-horarios-error" : "jornada-horarios-hint"}
              onBlur={(event) => {
                horariosField.onBlur(event);
                formatField("horarios");
              }}
              className="jornada-time-input"
              placeholder="0800 1200 1300 1700"
            />
          </label>
          {form.formState.errors.horarios ? (
            <p id="jornada-horarios-error" className="jornada-field-error" role="alert">
              {form.formState.errors.horarios.message}
            </p>
          ) : null}
          <p id="jornada-horarios-hint" className="jornada-field-hint">
            <Clock3 className="size-3.5" aria-hidden="true" />
            {duracaoPrincipal ? `Duração detectada: ${duracaoPrincipal.duracaoFormatada}` : "Digite 2 ou 4 horários separados por espaço"}
          </p>

          {interjornadaAtiva ? (
            <>
              <label className="jornada-field">
                <span>Segunda jornada</span>
                <input
                  {...segundaJornadaField}
                  id="jornada-segunda"
                  aria-invalid={Boolean(form.formState.errors.segundaJornadaHorarios) || undefined}
                  aria-describedby={form.formState.errors.segundaJornadaHorarios ? "jornada-segunda-hint jornada-segunda-error" : "jornada-segunda-hint"}
                  onBlur={(event) => {
                    segundaJornadaField.onBlur(event);
                    formatField("segundaJornadaHorarios");
                  }}
                  className="jornada-time-input"
                  placeholder="0800 1200 1300 1700"
                />
              </label>
              {form.formState.errors.segundaJornadaHorarios ? (
                <p id="jornada-segunda-error" className="jornada-field-error" role="alert">
                  {form.formState.errors.segundaJornadaHorarios.message}
                </p>
              ) : null}
              <p id="jornada-segunda-hint" className="jornada-field-hint">
                <Clock3 className="size-3.5" aria-hidden="true" />
                {duracaoSegundaJornada
                  ? `Duração detectada: ${duracaoSegundaJornada.duracaoFormatada}`
                  : "Digite a jornada seguinte para calcular a interjornada"}
              </p>
            </>
          ) : null}

          {canShowSabado ? (
            <>
              <label className="jornada-field">
                <span>Complemento de sábado</span>
                <input
                  {...sabadoField}
                  id="jornada-sabado"
                  aria-invalid={Boolean(form.formState.errors.sabadoHorarios) || undefined}
                  aria-describedby={form.formState.errors.sabadoHorarios ? "jornada-sabado-error" : "jornada-sabado-hint"}
                  onBlur={(event) => {
                    sabadoField.onBlur(event);
                    formatField("sabadoHorarios");
                  }}
                  className="jornada-time-input"
                  placeholder="0800 1200"
                />
              </label>
              {form.formState.errors.sabadoHorarios ? (
                <p id="jornada-sabado-error" className="jornada-field-error" role="alert">
                  {form.formState.errors.sabadoHorarios.message}
                </p>
              ) : (
                <p id="jornada-sabado-hint" className="jornada-field-success">
                  A jornada principal está apta; informe 04:00 no sábado para completar 44h semanais quando a regra ou exceção permitir.
                </p>
              )}
            </>
          ) : null}

          <label className="jornada-format-toggle">
            <input type="checkbox" role="switch" aria-checked={autoFormatar} {...autoFormatarField} />
            <span>Formatar horários automaticamente</span>
          </label>

          <div className="jornada-validator-actions">
            <button type="submit" disabled={mutation.isPending} className="jornada-primary-button">
              {mutation.isPending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <CheckCircle2 className="size-4" aria-hidden="true" />}
              {mutation.isPending ? "Validando..." : "Validar jornada"}
            </button>
            {onClear && (
              <button type="button" className="jornada-secondary-button" onClick={onClear}>
                <RotateCcw className="size-4" aria-hidden="true" /> Limpar dados
              </button>
            )}
          </div>
        </form>

        <section className="jornada-result-panel" aria-labelledby="jornada-diagnostic-title" aria-live="polite" aria-busy={mutation.isPending}>
          <div className="jornada-result-panel__header">
            <h2 id="jornada-diagnostic-title">Diagnóstico da validação</h2>
            <span
              className={
                mutation.data ? (mutation.data.valido ? "jornada-status jornada-status--valid" : "jornada-status jornada-status--invalid") : "jornada-status"
              }
            >
              {mutation.data ? (mutation.data.valido ? "Válida" : "Com ajuste") : "Aguardando"}
            </span>
          </div>
          {mutation.isError ? (
            <div className="jornada-alert jornada-alert--danger" role="alert">
              {clientErrorMessage(mutation.error)}
            </div>
          ) : null}
          {mutation.data ? (
            isCombinedResponse(mutation.data) ? (
              <div className="jornada-result-stack">
                <ResultCard
                  title="Resumo"
                  result={{
                    valido: mutation.data.valido,
                    mensagem: mutation.data.mensagemInterjornada,
                    duracaoCalculada: sumDurations(mutation.data.jornada1.duracaoCalculada, mutation.data.jornada2.duracaoCalculada),
                    codigo: joinCodigos(mutation.data.jornada1.codigo, mutation.data.jornada2.codigo),
                    horasSemanais: getCombinedWeeklyHours(mutation.data),
                    horasMensais: getCombinedMonthlyHours(mutation.data),
                    intervalo:
                      mutation.data.interjornadaMinutos == null
                        ? undefined
                        : `${Math.floor(mutation.data.interjornadaMinutos / 60)}h${String(mutation.data.interjornadaMinutos % 60).padStart(2, "0")}`,
                  }}
                  intervalLabel="Interjornada"
                />
                <ResultCard title={mutation.data.modo === "interjornada" ? "Primeira jornada" : "Segunda a sexta"} result={mutation.data.jornada1} />
                <ResultCard title={mutation.data.modo === "interjornada" ? "Segunda jornada" : "Sábado"} result={mutation.data.jornada2} />
              </div>
            ) : (
              <div className="jornada-result-stack">
                <ResultCard title="Segunda a sexta" result={mutation.data} />
              </div>
            )
          ) : (
            <div className="jornada-result-empty">
              <div>
                <strong>Aguardando validação</strong>
                <p>Depois de validar, este painel mostra duração, código, intervalo e motivo do erro quando houver.</p>
              </div>
            </div>
          )}
        </section>
      </section>

      <JornadaBatchPanel signal={signal} />

      <JornadaHistorySection history={history} hasAccount={hasAccount} validating={mutation.isPending} />
    </div>
  );
}
