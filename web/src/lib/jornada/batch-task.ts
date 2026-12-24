import { validarJornadaBatchXlsx } from "@/lib/jornada/batch-validation";
import { generateJornadaBatchReportPdf } from "@/lib/jornada/batch-pdf";
import { JORNADA_BATCH_XLSX_LIMITS, type JornadaBatchConfig } from "@/lib/jornada/batch-types";
import type { JornadaRuleInput } from "@/lib/jornada/types";
import { prepareXlsxArchive } from "@/lib/spreadsheets/xlsx-security";

type Input = {
  buffer: Buffer;
  fileName: string;
  config: JornadaBatchConfig;
  rules: JornadaRuleInput[];
  codigoByHorario: Map<string, string>;
  format: "json" | "pdf";
  detalhado: boolean;
};

/** Devolve a resposta já em bytes: o relatório inteiro não é copiado nem serializado na thread do servidor. */
export async function jornadaBatchTask(input: Input, setStage: (stage: string) => void = () => {}): Promise<Uint8Array> {
  setStage("parse");
  const { buffer: bytes, fileName, config, rules, codigoByHorario } = input;
  const buffer = prepareXlsxArchive(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), JORNADA_BATCH_XLSX_LIMITS);
  const report = await validarJornadaBatchXlsx({ buffer, fileName, config, rules, codigoByHorario });
  if (input.format === "json") return Buffer.from(JSON.stringify(report));
  setStage("pdf");
  return generateJornadaBatchReportPdf(report, { detalhado: input.detalhado });
}
