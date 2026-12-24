import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { readMultipartBody } from "@/lib/api/multipart";
import {
  enforceSharedRateLimit,
  getOptionalSession,
  jsonError,
  methodNotAllowed,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { requireResourceCapacity } from "@/lib/api/resource-capacity";
import { formatCodigoJornada } from "@/lib/codigos/code-format";
import { db } from "@/lib/db";
import { fromDbList } from "@/lib/db-values";
import { DEFAULT_JORNADA_BATCH_CONFIG } from "@/lib/jornada/batch-validation";
import type { JornadaBatchConfig } from "@/lib/jornada/batch-validation";
import { JORNADA_BATCH_XLSX_LIMITS } from "@/lib/jornada/batch-types";
import { validateXlsxArchive } from "@/lib/spreadsheets/xlsx-security";
import { ProcessingWorkerError, processingStageOf } from "@/lib/processing/task-errors";
import { runInWorker } from "@/lib/processing/worker-runner";
import { recordUserUsage } from "@/lib/usage/record";
import { getRequestContentLength } from "@/lib/system/resource-capacity";

export const runtime = "nodejs";

const MAX_IMPORT_BYTES = 8 * 1024 * 1024;

/** Falha do servidor (banco, processamento ou PDF), nunca da planilha enviada: a mensagem original não vai para a tela. */
class BatchServerError extends Error {
  constructor(
    readonly stage: string,
    cause: unknown,
  ) {
    super("Falha interna na validação em lote.", { cause });
    this.name = cause instanceof Error ? cause.name : "Error";
  }
}

async function serverStep<T>(stage: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new BatchServerError(stage, error);
  }
}

function isTrustedExcelRequest(request: Request): boolean {
  const expectedKey = process.env.JORNADA_EXCEL_API_KEY?.trim();

  if (!expectedKey) {
    return false;
  }

  const authorization = request.headers.get("authorization");
  const match = authorization?.match(/^Bearer\s+(.+)$/i);

  if (!match) {
    return false;
  }

  const suppliedKey = match[1].trim();

  if (!suppliedKey) {
    return false;
  }

  const expected = Buffer.from(expectedKey, "utf8");
  const supplied = Buffer.from(suppliedKey, "utf8");

  if (expected.length !== supplied.length) {
    return false;
  }

  return timingSafeEqual(expected, supplied);
}

function parseBoolean(value: FormDataEntryValue | null, fallback: boolean) {
  if (value == null) return fallback;
  return value === "true" || value === "on" || value === "1";
}

function parsePositiveInteger(value: FormDataEntryValue | null, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function getConfig(formData: FormData): JornadaBatchConfig {
  return {
    validarPeriodos: parseBoolean(formData.get("validarPeriodos"), DEFAULT_JORNADA_BATCH_CONFIG.validarPeriodos),
    validarJornada: parseBoolean(formData.get("validarJornada"), DEFAULT_JORNADA_BATCH_CONFIG.validarJornada),
    validarIntervalos: parseBoolean(formData.get("validarIntervalos"), DEFAULT_JORNADA_BATCH_CONFIG.validarIntervalos),
    usarHorariosAgrupados: parseBoolean(formData.get("usarHorariosAgrupados"), DEFAULT_JORNADA_BATCH_CONFIG.usarHorariosAgrupados),
    linhaInicio: parsePositiveInteger(formData.get("linhaInicio"), DEFAULT_JORNADA_BATCH_CONFIG.linhaInicio),
    colunaHorariosAgrupados: parsePositiveInteger(formData.get("colunaHorariosAgrupados"), DEFAULT_JORNADA_BATCH_CONFIG.colunaHorariosAgrupados),
  };
}

function shouldReturnPdf(formData: FormData) {
  const format = String(formData.get("formato") ?? "").toLowerCase();
  return format === "pdf" || format === "relatorio-pdf";
}

function getUploadedFile(formData: FormData) {
  const file = formData.get("file");
  if (!(file instanceof File)) {
    throw new Error("Envie uma planilha .xlsx no campo 'file'.");
  }

  if (!file.name.toLowerCase().endsWith(".xlsx")) {
    throw new Error("Formato não suportado. Envie uma planilha .xlsx.");
  }

  if (file.size === 0) {
    throw new Error("O arquivo enviado está vazio.");
  }

  if (file.size > MAX_IMPORT_BYTES) {
    throw new Error("O arquivo ultrapassa o limite de 8MB.");
  }

  return file;
}

export function GET() {
  return methodNotAllowed(["POST"]);
}

export async function POST(request: Request) {
  try {
    const trustedExcel = isTrustedExcelRequest(request);

    if (!trustedExcel) {
      const originError = requireSameOrigin(request);
      if (originError) {
        return originError;
      }
    }

    const session = await getOptionalSession();
    const limited = await enforceSharedRateLimit(request, {
      keyPrefix: "jornada-validar-lote",
      limit: 6,
      windowMs: 60_000,
      dailyLimit: 12,
      authenticated: Boolean(session) || trustedExcel,
    });
    if (limited) {
      return limited;
    }

    const tooLarge = requireMaxContentLength(request, MAX_IMPORT_BYTES);
    if (tooLarge) {
      return tooLarge;
    }

    const contentTypeError = requireContentType(request, ["multipart/form-data"]);
    if (contentTypeError) {
      return contentTypeError;
    }

    const capacityError = await serverStep("capacity", () =>
      requireResourceCapacity({
        inputBytes: getRequestContentLength(request) || MAX_IMPORT_BYTES,
        multiplier: 3,
      }),
    );
    if (capacityError) return capacityError;

    const multipart = await readMultipartBody(request, MAX_IMPORT_BYTES);
    if (!multipart.ok) return multipart.response;
    const formData = multipart.data;
    const file = getUploadedFile(formData);
    const buffer = Buffer.from(await file.arrayBuffer());
    // Só o diretório do ZIP: recusa o arquivo inválido antes de consultar o banco, sem descompactar aqui.
    validateXlsxArchive(buffer, JORNADA_BATCH_XLSX_LIMITS);
    const config = getConfig(formData);
    const [rules, codigos] = await serverStep("rules", () =>
      Promise.all([db.orm.public.JornadaRule.where({ active: true }).all(), db.orm.public.CodigoJornada.select("codigo", "horariosNormalizado").all()]),
    );
    const codigoByHorario = new Map(codigos.map(codigo => [codigo.horariosNormalizado, formatCodigoJornada(codigo.codigo)]));
    const asPdf = shouldReturnPdf(formData);
    const body = await runInWorker("jornada-batch", {
      buffer,
      fileName: file.name,
      config,
      rules: rules.map(rule => ({ ...rule, diasValidos: fromDbList(rule.diasValidos) })),
      codigoByHorario,
      format: asPdf ? "pdf" : "json",
      detalhado: parseBoolean(formData.get("pdfDetalhado"), false),
    }).catch((error: unknown) => {
      // Falha da thread ou do PDF é do servidor; as demais são da planilha enviada.
      const stage = error instanceof ProcessingWorkerError ? "worker" : processingStageOf(error);
      if (stage === "worker" || stage === "pdf") throw new BatchServerError(stage, error);
      throw error;
    });

    if (asPdf) {
      const timestamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
      await serverStep("usage", () =>
        recordUserUsage({
          userId: session?.user.id,
          module: "JORNADA",
          operation: "VALIDAR_LOTE_PDF",
          inputBytes: file.size,
          outputBytes: body.byteLength,
        }),
      );

      return new NextResponse(new Uint8Array(body), {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "Content-Disposition": `attachment; filename="Relatorio_Validacao_${timestamp}.pdf"`,
          "Content-Length": String(body.byteLength),
          "Content-Type": "application/pdf",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    await serverStep("usage", () =>
      recordUserUsage({
        userId: session?.user.id,
        module: "JORNADA",
        operation: "VALIDAR_LOTE",
        inputBytes: file.size,
      }),
    );

    return new NextResponse(new Uint8Array(body), { headers: { "Content-Type": "application/json" } });
  } catch (error) {
    if (error instanceof BatchServerError) {
      console.error(JSON.stringify({ event: "jornada_batch_failed", stage: error.stage, name: error.name }));
      return jsonError(500, "JORNADA_BATCH_UNAVAILABLE", "Não foi possível validar a planilha agora. Tente novamente em instantes.");
    }
    return jsonError(400, "JORNADA_BATCH_VALIDATION_FAILED", error instanceof Error ? error.message : "Erro inesperado ao validar a planilha.");
  }
}
