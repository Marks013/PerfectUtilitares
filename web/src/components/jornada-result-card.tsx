import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { type JornadaResult, splitMessage } from "./jornada-validation-form-model";

function ResultDetails({
  result,
  intervalLabel = "Intervalo",
}: {
  result: JornadaResult;
  intervalLabel?: string;
}) {
  const details = [
    ["Total trabalhado", result.duracaoCalculada],
    [intervalLabel, result.intervalo],
    ["Código", result.codigo],
    ["Horas semanais", result.horasSemanais],
    ["Horas mensais", result.horasMensais],
  ].filter(([, value]) => value != null);
  if (details.length === 0) return null;

  return (
    <dl className="jornada-result-details">
      {details.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ResultCard({
  title,
  result,
  intervalLabel,
}: {
  title: string;
  result: JornadaResult;
  intervalLabel?: string;
}) {
  const Icon = result.valido ? CheckCircle2 : AlertTriangle;
  const messages = splitMessage(result.mensagem);
  const primary = messages[0] ?? result.mensagem;
  const secondary = messages.slice(1);

  return (
    <div className="jornada-result-card" data-valid={result.valido}>
      <h3 className="jornada-result-card__heading">{title}</h3>
      <div className="jornada-result-card__message">
        <p className="jornada-result-card__notice">
          <Icon className="size-5 shrink-0" aria-hidden="true" />
          <span>{primary}</span>
        </p>
        {secondary.length > 0 ? (
          <ul>
            {secondary.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
      </div>
      <ResultDetails result={result} intervalLabel={intervalLabel} />
    </div>
  );
}

