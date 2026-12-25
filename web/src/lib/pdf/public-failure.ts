const busy = "O serviço de documentos está indisponível. Aguarde um pouco e tente novamente.";
const timeout = "O processamento excedeu o tempo disponível. Envie menos páginas ou divida o lote.";
const integrity = "Nenhum resultado aprovado preservou a integridade do PDF. Use o original ou tente outro modo de compactação.";
const invalid = "Confira se o arquivo abre normalmente e envie uma cópia válida.";
const pageLimit = "O documento ultrapassou o limite de páginas. Divida o arquivo e tente novamente.";
const interrupted = "O processamento foi interrompido. Inicie um novo trabalho com o arquivo original.";

// Do not serialize Error.message: native tools, storage and older database
// rows can contain paths, file names or parser output.
const messages: Readonly<Record<string, string>> = {
  HOST_RESOURCE_PRESSURE: "O servidor está ocupado. Aguarde um pouco ou envie um lote menor.",
  INPUT_REQUIRED: "Adicione ao menos um arquivo.",
  INVALID_ANNOTATIONS: "Revise as anotações e tente novamente.",
  INVALID_CROP: "Revise a área de recorte e tente novamente.",
  INVALID_DOCUMENT: invalid,
  INVALID_FILE_NAME: "Renomeie o arquivo e envie novamente.",
  INVALID_IMAGE: invalid,
  INVALID_IMAGE_OPTIONS: "Revise as opções de imagem e as páginas selecionadas.",
  INVALID_MANIFEST: "Revise a organização das páginas antes de finalizar.",
  INVALID_PAGE_SOURCE: "Uma página já não está no arquivo de origem. Revise a seleção.",
  INVALID_PDF: invalid,
  OFFICE_BATCH_TIMEOUT: "O lote excedeu o tempo de conversão. Divida os arquivos em lotes menores e tente novamente.",
  OFFICE_CONVERSION_FAILED: invalid,
  OFFICE_CONVERSION_TIMEOUT: timeout,
  OFFICE_OUTPUT_INVALID: "O conversor não entregou um arquivo completo. Tente novamente com menos páginas.",
  OFFICE_OUTPUT_MISSING: "O conversor não entregou um arquivo. Tente novamente com menos páginas.",
  OFFICE_SANDBOX_DOCUMENT_REJECTED: "Confira o formato e o tamanho do documento e tente novamente.",
  OFFICE_SANDBOX_UNAVAILABLE: busy,
  OFFICE_TOOL_UNAVAILABLE: busy,
  OPERATION_NOT_READY: "Esta ferramenta ainda não está disponível. Tente novamente mais tarde.",
  PDF_ANALYSIS_FAILED: invalid,
  PDF_ANALYSIS_TIMEOUT: timeout,
  PDF_ANALYZER_UNAVAILABLE: busy,
  PDF_PROCESSOR_UNAVAILABLE: busy,
  PDF_COMPRESSION_FAILED: "Não foi possível gerar uma versão compactada. Tente novamente com o arquivo original.",
  PDF_COMPRESSION_NO_VALID_CANDIDATE: integrity,
  PDF_COMPRESSION_TIMEOUT: timeout,
  PDF_EMPTY: "Este PDF não tem páginas. Envie um arquivo com conteúdo.",
  PDF_IMAGE_PIXEL_LIMIT: "Uma imagem ou o lote ultrapassou o limite de resolução. Reduza o tamanho das imagens.",
  PDF_IMAGE_TOO_LARGE: "Uma imagem é grande demais. Reduza o tamanho e tente novamente.",
  PDF_JOB_STALE: interrupted,
  PDF_OFFICE_BATCH_LIMIT: "Converta até cinco PDFs por vez.",
  PDF_OFFICE_CONVERSION_FAILED: "Não foi possível reconstruir o PDF. Confira se ele abre normalmente e tente converter menos páginas.",
  PDF_OFFICE_OCR_FAILED:
    "Não foi possível executar o reconhecimento de texto neste PDF. Envie menos páginas ou imprima o documento como um novo PDF e tente novamente.",
  PDF_OFFICE_OCR_NO_TEXT: "Não foi possível identificar texto em nenhuma página digitalizada. Confira a nitidez do PDF.",
  PDF_OFFICE_OCR_PARTIAL: "Não foi possível confirmar a leitura de parte do conteúdo. Envie uma digitalização mais nítida.",
  PDF_OFFICE_OUTPUT_TOO_LARGE: "O documento convertido ultrapassou 100 MB. Divida o PDF e tente novamente.",
  PDF_OFFICE_PAGE_LIMIT: "Converta PDFs com até 100 páginas. Divida o documento e tente novamente.",
  PDF_OFFICE_PAGE_TOO_COMPLEX: "Uma página contém elementos demais. Divida ou simplifique o PDF.",
  PDF_OFFICE_PAGE_TOO_LARGE: "Uma página é grande demais para converter. Recorte ou reduza suas dimensões.",
  PDF_OFFICE_RESOURCE_LIMIT: "O PDF ultrapassou os recursos de conversão. Divida o documento e tente novamente.",
  PDF_OPEN_FAILED: invalid,
  PDF_OUTPUT_INVALID: "O processamento não gerou um arquivo válido. Tente novamente com o original.",
  PDF_PAGE_LIMIT_EXCEEDED: pageLimit,
  PDF_PAGE_NOT_FOUND: "Uma das páginas solicitadas não existe no PDF.",
  PDF_PAGE_RENDER_LIMIT_EXCEEDED: "Uma página ultrapassou o limite de resolução. Reduza a resolução e tente novamente.",
  PDF_PROCESSING_INTERRUPTED: interrupted,
  PDF_QUEUE_CAPACITY_REACHED: "A fila de documentos está cheia. Aguarde e tente novamente.",
  PDF_RASTER_COMPRESSION_FAILED: "Não foi possível recomprimir as páginas. Tente com resolução menor ou outro modo.",
  PDF_RENDER_BATCH_TOO_LARGE: "Há páginas demais neste lote. Reduza a resolução ou processe menos páginas por vez.",
  PDF_RENDERER_UNAVAILABLE: busy,
  PDF_RENDER_TIMEOUT: timeout,
  PDF_SEMANTIC_INTEGRITY_FAILED: integrity,
  PDF_STRUCTURAL_INTEGRITY_FAILED: integrity,
  PDF_TOOL_TIMEOUT: timeout,
  PDF_TOOL_UNAVAILABLE: busy,
  PDF_VISUAL_INTEGRITY_FAILED: integrity,
  PDF_WORKER_UNAVAILABLE: busy,
  PDF_WORKER_VERSION_MISMATCH: "O serviço foi atualizado. Inicie um novo trabalho com o arquivo original.",
  STORAGE_CAPACITY_LOW: "O armazenamento está temporariamente indisponível. Aguarde e tente novamente com menos arquivos.",
};

export function publicPdfFailure(errorCode: string | null, jobId: string) {
  if (errorCode && Object.hasOwn(messages, errorCode)) {
    const message = messages[errorCode];
    if (message) return { code: errorCode, message };
  }
  return {
    code: "PDF_PROCESSING_FAILED",
    message: `Não foi possível processar o documento. Tente novamente. Se o problema persistir, informe ao suporte a referência ${jobId}.`,
  };
}
