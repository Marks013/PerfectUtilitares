"use client";

import { useMutation } from "@tanstack/react-query";
import { Download, FileSpreadsheet, Loader2, TableProperties, Upload } from "lucide-react";
import { useForm, useWatch } from "react-hook-form";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { downloadBatchReportPdf, validateBatchSpreadsheet } from "./jornada-validation-api";

type BatchForm = {
  arquivo: FileList | null;
  validarPeriodos: boolean;
  validarJornada: boolean;
  validarIntervalos: boolean;
  usarHorariosAgrupados: boolean;
  pdfDetalhado: boolean;
};

const options = [
  { name: "validarPeriodos", title: "Validar períodos", hint: "Cada período antes/depois do intervalo deve respeitar 04:00." },
  { name: "validarJornada", title: "Validar duração da jornada", hint: "Compara o total trabalhado com as regras ativas." },
  { name: "validarIntervalos", title: "Validar intervalos", hint: "Confere mínimo e máximo conforme a jornada encontrada." },
  {
    name: "usarHorariosAgrupados",
    title: "Horários agrupados na coluna B",
    hint: "Use para planilhas com código na coluna A e a jornada completa em uma única célula.",
  },
  { name: "pdfDetalhado", title: "PDF Detalhado", hint: "Lista cada colaborador com matrícula, horário principal e horário de sábado quando existir." },
] as const;

function request({ arquivo, pdfDetalhado, ...checks }: BatchForm) {
  const file = arquivo?.[0];
  if (!file) throw new Error("Selecione um arquivo .xlsx");
  return { options: { file, ...checks }, pdfDetalhado };
}

export function JornadaBatchPanel({ signal }: { signal: () => AbortSignal }) {
  const form = useForm<BatchForm>({
    defaultValues: {
      arquivo: null,
      validarPeriodos: true,
      validarJornada: true,
      validarIntervalos: true,
      usarHorariosAgrupados: false,
      pdfDetalhado: false,
    },
  });
  const hasFile = Boolean(useWatch({ control: form.control, name: "arquivo" })?.[0]);
  const validate = useMutation({ mutationFn: async (values: BatchForm) => validateBatchSpreadsheet(request(values).options, signal()) });
  const report = useMutation({
    mutationFn: async (values: BatchForm) => {
      const { options: chosen, pdfDetalhado } = request(values);
      await downloadBatchReportPdf({ ...chosen, pdfDetalhado }, signal());
    },
  });
  // A report still being built stays pending and keeps its failure; only an old message is cleared.
  const clearReportError = () => {
    if (!report.isPending) report.reset();
  };
  const submit = form.handleSubmit(values => {
    clearReportError();
    validate.mutate(values);
  });
  const fileField = form.register("arquivo", {
    onChange: () => {
      validate.reset();
      clearReportError();
    },
  });

  const result = validate.data;
  const topErrors = result?.linhasComErro.slice(0, 12) ?? [];
  const repeated = Object.entries(result?.jornadasRepetidas ?? {})
    .sort(([, left], [, right]) => right - left)
    .slice(0, 6);

  return (
    <details className="jornada-batch-panel">
      <summary className="jornada-batch-summary">
        <div>
          <div className="jornada-history-title">
            <FileSpreadsheet className="size-4" aria-hidden="true" />
            <h2>Validação por planilha</h2>
          </div>
          <p>Importação XLSX em lote. Clique para abrir as opções, validar e gerar relatório PDF.</p>
        </div>
        <span className="jornada-status">{result ? `${result.totalLinhas} linhas` : "XLSX"}</span>
      </summary>

      <div className="jornada-batch-grid">
        <form className="jornada-batch-import" onSubmit={submit}>
          <label className="jornada-field">
            <span>Arquivo .xlsx</span>
            <input type="file" accept=".xlsx" className="jornada-compact-input" {...fileField} />
          </label>

          <div className="jornada-batch-options">
            {options.map(option => (
              <label key={option.name} className="jornada-toggle">
                <input type="checkbox" {...form.register(option.name)} />
                <span>
                  <strong>{option.title}</strong>
                  <small>{option.hint}</small>
                </span>
              </label>
            ))}
          </div>

          <button type="submit" className="jornada-primary-button" disabled={!hasFile || validate.isPending}>
            {validate.isPending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Upload className="size-4" aria-hidden="true" />}
            {validate.isPending ? "Validando planilha..." : "Validar planilha"}
          </button>

          <button
            type="button"
            className="jornada-secondary-button"
            disabled={!hasFile || report.isPending}
            onClick={form.handleSubmit(values => report.mutate(values))}
          >
            {report.isPending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Download className="size-4" aria-hidden="true" />}
            {report.isPending ? "Gerando relatório..." : "Gerar relatório PDF"}
          </button>

          {validate.isError ? (
            <div role="alert" className="jornada-alert jornada-alert--danger">
              {clientErrorMessage(validate.error)}
            </div>
          ) : null}
          {report.isError ? (
            <div role="alert" className="jornada-alert jornada-alert--danger">
              {clientErrorMessage(report.error, "Falha ao gerar relatório PDF")}
            </div>
          ) : null}
        </form>

        <div className="jornada-batch-help">
          <div className="jornada-result-card" data-valid="true">
            <div className="jornada-result-card__heading">
              <span className="jornada-result-card__icon">
                <TableProperties className="size-4" aria-hidden="true" />
              </span>
              <span>Relatório 110</span>
            </div>
            <div className="jornada-batch-instructions">
              <p>Layout padrão do sistema Senior.</p>
              <ul>
                <li>Matrícula na coluna A, nome na C e cargo na E.</li>
                <li>Horários nas colunas I, K, L e N.</li>
                <li>A leitura começa na linha 3 e ignora cabeçalhos.</li>
              </ul>
            </div>
          </div>
        </div>
      </div>

      {result ? (
        <div className="jornada-batch-results">
          <div className="jornada-batch-stats">
            <div>
              <dt>Válidas</dt>
              <dd>{result.validos}</dd>
            </div>
            <div>
              <dt>Com erro</dt>
              <dd>{result.erros}</dd>
            </div>
            <div>
              <dt>Total de validações</dt>
              <dd>{result.totalLinhas}</dd>
            </div>
          </div>

          {topErrors.length > 0 ? (
            <div className="jornada-batch-table-wrap">
              <table className="jornada-batch-table">
                <thead>
                  <tr>
                    <th>Linha</th>
                    <th>Nome/Código</th>
                    <th>Jornada</th>
                    <th>Erro</th>
                  </tr>
                </thead>
                <tbody>
                  {topErrors.map(line => (
                    <tr key={`${line.numeroLinha}:${line.jornadaCompleta}`}>
                      <td>{line.numeroLinha}</td>
                      <td>{line.nome || line.matricula || "-"}</td>
                      <td>{line.jornadaCompleta}</td>
                      <td>{line.resultado?.mensagem ?? "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="jornada-alert jornada-alert--success">Nenhum erro encontrado na planilha importada.</div>
          )}

          {repeated.length > 0 ? (
            <div className="jornada-batch-repeated">
              {repeated.map(([jornada, count]) => (
                <span key={jornada}>
                  {jornada} - {count}
                </span>
              ))}
              <strong>Total de validações - {result.totalLinhas}</strong>
            </div>
          ) : null}
        </div>
      ) : null}
    </details>
  );
}
