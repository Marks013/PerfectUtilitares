import { NextResponse } from "next/server";
import { z } from "zod";
import { formatCodigoJornada } from "@/lib/codigos/code-format";
import { normalizarHorarios } from "@/lib/codigos/horario-normalizer";
import {
  enforceSharedRateLimit,
  getOptionalSession,
  jsonError,
  methodNotAllowed,
  readJsonBody,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { prisma } from "@/lib/prisma";
import { recordUserUsage } from "@/lib/usage/record";
import {
  validarJornadaComInterjornada,
  validarJornadaManual,
} from "@/lib/jornada/validator";
import { saveJornadaHistoryPair, toJornadaHistoryData } from "@/lib/jornada/history-save";
import type {
  JornadaExceptionInput,
  JornadaRuleInput,
} from "@/lib/jornada/types";

export const runtime = "nodejs";

const requestSchema = z.object({
  requestId: z.uuid().optional(),
  modo: z
    .enum(["simples", "interjornada", "sabado-combinado"])
    .default("simples"),
  horarios: z.string().min(1),
  horarios2: z.string().optional(),
  tipoDia: z.enum(["util", "sabado", "domingo", "feriado"]).default("util"),
  validarInterjornada: z.boolean().default(true),
});

export function GET() {
  return methodNotAllowed(["POST"]);
}

export async function POST(request: Request) {
  const originError = requireSameOrigin(request);
  if (originError) {
    return originError;
  }

  const session = await getOptionalSession();
  const limited = await enforceSharedRateLimit(request, {
    keyPrefix: "jornada-validar",
    limit: 30,
    windowMs: 60_000,
    dailyLimit: 120,
    authenticated: Boolean(session),
  });
  if (limited) {
    return limited;
  }

  const contentTypeError = requireContentType(request, ["application/json"]);
  if (contentTypeError) {
    return contentTypeError;
  }

  const contentLengthError = requireMaxContentLength(request, 8 * 1024);
  if (contentLengthError) {
    return contentLengthError;
  }

  const json = await readJsonBody(request);
  if (!json.ok) {
    return json.response;
  }

  const parsed = requestSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(
      400,
      "VALIDATION_ERROR",
      "Dados inválidos",
      parsed.error.issues,
    );
  }

  const userId = session?.user.id;
  const horariosNormalizados = [...new Set([
    normalizarHorarios(parsed.data.horarios),
    ...(parsed.data.modo !== "simples" && parsed.data.horarios2
      ? [normalizarHorarios(parsed.data.horarios2)]
      : []),
  ])];
  const [rules, codigos, exceptions] = await Promise.all([
    prisma.jornadaRule.findMany({ where: { active: true } }),
    prisma.codigoJornada.findMany({
      where: { horariosNormalizado: { in: horariosNormalizados } },
      select: { horariosNormalizado: true, codigo: true },
    }),
    userId
      ? prisma.jornadaException.findMany({
          where: { userId, active: true },
          select: {
            id: true,
            nome: true,
            horariosNormalizado: true,
            sabadoNormalizado: true,
            active: true,
          },
        })
      : Promise.resolve([]),
  ]);

  const codigoByHorario = new Map(
    codigos.map((codigo) => [codigo.horariosNormalizado, formatCodigoJornada(codigo.codigo)]),
  );
  const buscarCodigo = (horariosNormalizado: string) =>
    codigoByHorario.get(horariosNormalizado);
  const authorizedExceptions = exceptions as JornadaExceptionInput[];

  if (parsed.data.modo !== "simples") {
    if (!parsed.data.horarios2) {
      return jsonError(
        400,
        "VALIDATION_ERROR",
        "Informe a segunda jornada",
      );
    }

    const result = validarJornadaComInterjornada(
      {
        horarios1: parsed.data.horarios,
        horarios2: parsed.data.horarios2,
        modo: parsed.data.modo,
        validarInterjornada: parsed.data.validarInterjornada,
      },
      rules as JornadaRuleInput[],
      buscarCodigo,
      authorizedExceptions,
    );

    let ids: string[] = [];
    if (userId) {
      const saved = await saveJornadaHistoryPair(
        [
          toJornadaHistoryData(result.jornada1, parsed.data.horarios, userId),
          toJornadaHistoryData(result.jornada2, parsed.data.horarios2, userId),
        ],
        { requestId: parsed.data.requestId, modo: parsed.data.modo },
      );
      if (!saved) {
        return jsonError(409, "HISTORY_CHANGED", "O histórico mudou. Confira os registros antes de validar novamente.");
      }
      ids = saved;
    }
    await recordUserUsage({
      userId,
      module: "JORNADA",
      operation: parsed.data.modo,
      inputBytes: Buffer.byteLength(
        `${parsed.data.horarios} ${parsed.data.horarios2}`,
        "utf8",
      ),
    });

    return NextResponse.json({
      ...result,
      ids,
      savedToHistory: Boolean(userId),
    });
  }

  const result = validarJornadaManual(
    {
      horarios: parsed.data.horarios,
      tipoDia: parsed.data.tipoDia,
      exigirSabadoComplementar: true,
    },
    rules as JornadaRuleInput[],
    buscarCodigo,
    authorizedExceptions,
  );

  const saved = userId ? await prisma.jornadaValidation.create({
    data: toJornadaHistoryData(result, parsed.data.horarios, userId),
  }) : null;
  await recordUserUsage({
    userId,
    module: "JORNADA",
    operation: "VALIDAR_MANUAL",
    inputBytes: Buffer.byteLength(parsed.data.horarios, "utf8"),
  });

  return NextResponse.json({
    ...result,
    id: saved?.id,
    savedToHistory: Boolean(userId),
  });
}
