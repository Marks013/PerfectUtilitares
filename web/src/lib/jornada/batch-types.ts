/** Teto descompactado da planilha da validação em lote. */
export const JORNADA_BATCH_XLSX_LIMITS = {
  maxEntryUncompressedBytes: 16 * 1024 * 1024,
  maxTotalUncompressedBytes: 64 * 1024 * 1024,
};

export type JornadaBatchConfig = {
  validarPeriodos: boolean;
  validarJornada: boolean;
  validarIntervalos: boolean;
  usarHorariosAgrupados: boolean;
  linhaInicio: number;
  colunaHorariosAgrupados: number;
};

export type JornadaBatchLine = {
  numeroLinha: number;
  matricula: string;
  nome: string;
  cargo: string;
  horarios: string[];
  horariosOriginais: string;
  jornadaCompleta: string;
  erroEntrada?: string;
  linhaSabado?: boolean;
  jornadaReferenciaMinutos?: number | null;
  resultado?: JornadaBatchValidationResult;
};

export type JornadaBatchValidationResult = {
  valido: boolean;
  mensagem: string;
  duracaoCalculada: string;
  tipoDia: string;
  codigo?: string;
  horasSemanais: number;
  horasMensais: number;
  intervalo?: string;
};

export type JornadaBatchReport = {
  arquivoOrigem: string;
  nomePlanilha: string;
  linhasLidas: number;
  linhasIgnoradas: number;
  totalLinhas: number;
  validos: number;
  erros: number;
  avisos: number;
  linhas: JornadaBatchLine[];
  linhasComErro: JornadaBatchLine[];
  jornadasRepetidas: Record<string, number>;
};
