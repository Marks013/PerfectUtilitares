import { createHash, randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import type { JornadaValidationResult } from "./types";

export function toJornadaHistoryData(result: JornadaValidationResult, horariosOriginal: string, userId: string) {
  return {
    userId,
    horariosOriginal,
    horariosNormalizado: result.horariosNormalizado,
    valido: result.valido,
    mensagem: result.mensagem,
    duracaoCalculada: result.duracaoCalculada,
    tipoDia: result.tipoDia,
    codigo: result.codigo,
    horasSemanais: result.horasSemanais,
    horasMensais: result.horasMensais,
    intervalo: result.intervalo,
  };
}

/** Grava os dois dias juntos. Devolve `null`, sem gravar nada, quando só metade do par ainda existe. */
export async function saveJornadaHistoryPair(
  pair: ReturnType<typeof toJornadaHistoryData>[],
  { requestId, modo }: { requestId: string | undefined; modo: string },
) {
  // A retry belongs to this account, these inputs and this exact calculation.
  const group = createHash("sha256")
    .update(JSON.stringify([requestId ?? randomUUID(), modo, pair]))
    .digest("hex")
    .slice(0, 23);
  // The existing history export accepts CUID-shaped identifiers only.
  const ids = [`c${group}1`, `c${group}2`];
  const incomplete = new Error("Incomplete history pair");
  try {
    await db.transaction(async tx => {
      const saved = await tx.orm.public.JornadaValidation.createAndCount(
        pair.map((entry, index) => ({ ...entry, id: ids[index] })),
        { onConflict: "skip" },
      );
      // Two = new pair, zero = replay. Never recreate one deleted record.
      if (saved === 1) throw incomplete;
    });
  } catch (error) {
    if (error !== incomplete) throw error;
    return null;
  }
  return ids;
}
