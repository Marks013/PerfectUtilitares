import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { type JornadaResult, splitMessage } from "./jornada-validation-form-model";
import resultStyles from "./jornada/result-card.module.css";

function ResultDetails({ result, intervalLabel = "Intervalo" }: { result: JornadaResult; intervalLabel?: string }) {
  const details = [
    ["Total trabalhado", result.duracaoCalculada],
    [intervalLabel, result.intervalo],
    ["Código", result.codigo],
    ["Horas semanais", result.horasSemanais],
    ["Horas mensais", result.horasMensais],
  ].filter(([, value]) => value != null);
  if (details.length === 0) return null;

  return (
    <dl className={resultStyles.resultDetails}>
      {details.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ResultCard({ title, result, intervalLabel }: { title: string; result: JornadaResult; intervalLabel?: string }) {
  const Icon = result.valido ? CheckCircle2 : AlertTriangle;
  const messages = splitMessage(result.mensagem);
  const primary = messages[0] ?? result.mensagem;
  const secondary = messages.slice(1);

  return (
    <div className={resultStyles.resultCard} data-valid={result.valido}>
      <h3 className={resultStyles.resultCardHeading}>{title}</h3>
      <div className={resultStyles.resultCardMessage}>
        <p className={resultStyles.resultCardNotice}>
          <Icon className="size-5 shrink-0" aria-hidden="true" />
          <span>{primary}</span>
        </p>
        {secondary.length > 0 ? (
          <ul>
            {secondary.map(line => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
      </div>
      <ResultDetails result={result} intervalLabel={intervalLabel} />
    </div>
  );
}
