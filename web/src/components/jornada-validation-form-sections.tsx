"use client";

import { CheckCircle2, Clock3, Loader2, RotateCcw } from "lucide-react";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { ResultCard } from "./jornada-result-card";
import type { useJornadaValidationFormController } from "./use-jornada-validation-form";
import {
  getCombinedMonthlyHours,
  getCombinedWeeklyHours,
  INTERJORNADA_HELP_TEXT,
  isCombinedResponse,
  joinCodigos,
  sumDurations,
  type ValidationResponse,
} from "./jornada-validation-form-model";
import controlStyles from "./jornada/controls.module.css";
import validationStyles from "./jornada/validation.module.css";
import { Button } from "@/components/ui/button";

type Model = ReturnType<typeof useJornadaValidationFormController>;

export function JornadaNightShiftNotice() {
  return (
    <aside className="rounded-xl border border-amber-300/40 bg-amber-100/10 p-4 text-sm leading-relaxed text-app-muted">
      <strong className="block text-app-fg">Hora noturna reduzida — aviso orientativo</strong>
      <span className="mt-1 block">
        No trabalho urbano entre 22h e 5h, cada 52min30s corresponde a 1 hora noturna: 7 horas reais equivalem a 8 horas computadas, com adicional de no mínimo
        20%. Se a jornada noturna for cumprida e continuar após 5h, a prorrogação pode receber tratamento noturno conforme o caso. Confirme sempre a convenção,
        o acordo coletivo e a orientação do RH.
      </span>
    </aside>
  );
}

type FieldsProps = Pick<
  Model,
  | "autoFormatar"
  | "autoFormatarField"
  | "canShowSabado"
  | "duracaoPrincipal"
  | "duracaoSegundaJornada"
  | "formatField"
  | "horariosField"
  | "interjornadaAtiva"
  | "sabadoField"
  | "segundaJornadaField"
> & {
  errors: Model["form"]["formState"]["errors"];
  isPending: boolean;
  onSubmit: ReturnType<Model["form"]["handleSubmit"]>;
  onModeChange: (interjornada: boolean) => void;
  onClear?: () => void;
};

export function JornadaValidationFields({
  autoFormatar,
  autoFormatarField,
  canShowSabado,
  duracaoPrincipal,
  duracaoSegundaJornada,
  errors,
  formatField,
  horariosField,
  interjornadaAtiva,
  isPending,
  onClear,
  onModeChange,
  onSubmit,
  sabadoField,
  segundaJornadaField,
}: FieldsProps) {
  return (
    <form onSubmit={onSubmit} className={validationStyles.validatorPanel}>
      <fieldset className={validationStyles.mode}>
        <legend className="sr-only">Modo de validação</legend>
        <Button variant="plain" type="button" aria-pressed={!interjornadaAtiva} onClick={() => onModeChange(false)}>
          Uma jornada
        </Button>
        <Button variant="plain" type="button" aria-pressed={interjornadaAtiva} onClick={() => onModeChange(true)}>
          Descanso entre jornadas
        </Button>
      </fieldset>
      {interjornadaAtiva ? <p className={validationStyles.fieldHint}>{INTERJORNADA_HELP_TEXT}</p> : null}

      <label className={controlStyles.field}>
        <span>{interjornadaAtiva ? "Primeira jornada" : "Marcações de segunda a sexta"}</span>
        <input
          {...horariosField}
          id="jornada-horarios"
          aria-invalid={Boolean(errors.horarios) || undefined}
          aria-describedby={errors.horarios ? "jornada-horarios-hint jornada-horarios-error" : "jornada-horarios-hint"}
          onBlur={event => {
            horariosField.onBlur(event);
            formatField("horarios");
          }}
          className={validationStyles.timeInput}
          placeholder="0800 1200 1300 1700"
        />
      </label>
      {errors.horarios ? (
        <p id="jornada-horarios-error" className={validationStyles.fieldError} role="alert">
          {errors.horarios.message}
        </p>
      ) : null}
      <p id="jornada-horarios-hint" className={validationStyles.fieldHint}>
        <Clock3 className="size-3.5" aria-hidden="true" />
        {duracaoPrincipal ? `Duração detectada: ${duracaoPrincipal.duracaoFormatada}` : "Digite 2 ou 4 horários separados por espaço"}
      </p>

      {interjornadaAtiva ? (
        <>
          <label className={controlStyles.field}>
            <span>Segunda jornada</span>
            <input
              {...segundaJornadaField}
              id="jornada-segunda"
              aria-invalid={Boolean(errors.segundaJornadaHorarios) || undefined}
              aria-describedby={errors.segundaJornadaHorarios ? "jornada-segunda-hint jornada-segunda-error" : "jornada-segunda-hint"}
              onBlur={event => {
                segundaJornadaField.onBlur(event);
                formatField("segundaJornadaHorarios");
              }}
              className={validationStyles.timeInput}
              placeholder="0800 1200 1300 1700"
            />
          </label>
          {errors.segundaJornadaHorarios ? (
            <p id="jornada-segunda-error" className={validationStyles.fieldError} role="alert">
              {errors.segundaJornadaHorarios.message}
            </p>
          ) : null}
          <p id="jornada-segunda-hint" className={validationStyles.fieldHint}>
            <Clock3 className="size-3.5" aria-hidden="true" />
            {duracaoSegundaJornada ? `Duração detectada: ${duracaoSegundaJornada.duracaoFormatada}` : "Digite a jornada seguinte para calcular a interjornada"}
          </p>
        </>
      ) : null}

      {canShowSabado ? (
        <>
          <label className={controlStyles.field}>
            <span>Complemento de sábado</span>
            <input
              {...sabadoField}
              id="jornada-sabado"
              aria-invalid={Boolean(errors.sabadoHorarios) || undefined}
              aria-describedby={errors.sabadoHorarios ? "jornada-sabado-error" : "jornada-sabado-hint"}
              onBlur={event => {
                sabadoField.onBlur(event);
                formatField("sabadoHorarios");
              }}
              className={validationStyles.timeInput}
              placeholder="0800 1200"
            />
          </label>
          {errors.sabadoHorarios ? (
            <p id="jornada-sabado-error" className={validationStyles.fieldError} role="alert">
              {errors.sabadoHorarios.message}
            </p>
          ) : (
            <p id="jornada-sabado-hint" className={validationStyles.fieldSuccess}>
              A jornada principal está apta; informe 04:00 no sábado para completar 44h semanais quando a regra ou exceção permitir.
            </p>
          )}
        </>
      ) : null}

      <label className={validationStyles.formatToggle}>
        <input type="checkbox" role="switch" aria-checked={autoFormatar} {...autoFormatarField} />
        <span>Formatar horários automaticamente</span>
      </label>

      <div className={validationStyles.validatorActions}>
        <Button variant="plain" type="submit" disabled={isPending} className={controlStyles.primaryButton}>
          {isPending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <CheckCircle2 className="size-4" aria-hidden="true" />}
          {isPending ? "Validando..." : "Validar jornada"}
        </Button>
        {onClear && (
          <Button variant="plain" type="button" className={controlStyles.secondaryButton} onClick={onClear}>
            <RotateCcw className="size-4" aria-hidden="true" /> Limpar dados
          </Button>
        )}
      </div>
    </form>
  );
}

type DiagnosticProps = {
  data: ValidationResponse | undefined;
  error: Error | null;
  isError: boolean;
  isPending: boolean;
};

export function JornadaDiagnosticPanel({ data, error, isError, isPending }: DiagnosticProps) {
  return (
    <section className={validationStyles.resultPanel} aria-labelledby="jornada-diagnostic-title" aria-live="polite" aria-busy={isPending}>
      <div className={validationStyles.resultPanelHeader}>
        <h2 id="jornada-diagnostic-title">Diagnóstico da validação</h2>
        <span
          className={
            data
              ? data.valido
                ? `${controlStyles.status} ${controlStyles.statusValid}`
                : `${controlStyles.status} ${controlStyles.statusInvalid}`
              : controlStyles.status
          }
        >
          {data ? (data.valido ? "Válida" : "Com ajuste") : "Aguardando"}
        </span>
      </div>
      {isError ? (
        <div className={`${controlStyles.alert} ${controlStyles.alertDanger}`} role="alert">
          {clientErrorMessage(error)}
        </div>
      ) : null}
      {data ? (
        isCombinedResponse(data) ? (
          <div className={validationStyles.resultStack}>
            <ResultCard
              title="Resumo"
              result={{
                valido: data.valido,
                mensagem: data.mensagemInterjornada,
                duracaoCalculada: sumDurations(data.jornada1.duracaoCalculada, data.jornada2.duracaoCalculada),
                codigo: joinCodigos(data.jornada1.codigo, data.jornada2.codigo),
                horasSemanais: getCombinedWeeklyHours(data),
                horasMensais: getCombinedMonthlyHours(data),
                intervalo:
                  data.interjornadaMinutos == null
                    ? undefined
                    : `${Math.floor(data.interjornadaMinutos / 60)}h${String(data.interjornadaMinutos % 60).padStart(2, "0")}`,
              }}
              intervalLabel="Interjornada"
            />
            <ResultCard title={data.modo === "interjornada" ? "Primeira jornada" : "Segunda a sexta"} result={data.jornada1} />
            <ResultCard title={data.modo === "interjornada" ? "Segunda jornada" : "Sábado"} result={data.jornada2} />
          </div>
        ) : (
          <div className={validationStyles.resultStack}>
            <ResultCard title="Segunda a sexta" result={data} />
          </div>
        )
      ) : (
        <div className={validationStyles.resultEmpty}>
          <div>
            <strong>Aguardando validação</strong>
            <p>Depois de validar, este painel mostra duração, código, intervalo e motivo do erro quando houver.</p>
          </div>
        </div>
      )}
    </section>
  );
}
