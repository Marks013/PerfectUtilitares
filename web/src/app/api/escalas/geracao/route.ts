import { z } from "zod";
import { generateEscala } from "@/lib/escalas/workspace/service";
import {
  cancelGenerationOperation,
  generationOperationStatus,
  runGenerationOperation,
  solveOwner,
  startGenerationOperation,
} from "@/lib/escalas/solver/solve-operations";
import { escalaCommandRoute, type CommandQuota } from "../command-route";
import { version } from "../fields";
import { escalaJson } from "../http";

export const runtime = "nodejs";
export const maxDuration = 120;

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("GENERATE"), ...version, operationId: z.uuid().optional(), comparisonReference: z.unknown().optional() }).strict(),
  z.object({ action: z.literal("START_GENERATION"), ...version }).strict(),
  z.object({ action: z.literal("CANCEL_GENERATION"), operationId: z.uuid() }).strict(),
  z.object({ action: z.literal("GENERATION_STATUS"), operationId: z.uuid() }).strict(),
]);

const solverQuota: CommandQuota = { bucket: "escalas-solver", limit: 6, windowMs: 120_000 };
const controlQuota: CommandQuota = { bucket: "escalas-control", limit: 90, windowMs: 60_000 };
const startQuota: CommandQuota = { bucket: "escalas-write", limit: 30, windowMs: 60_000 };

/** Cálculo da escala: abrir a operação, calcular, consultar e cancelar. */
export const POST = escalaCommandRoute({
  schema,
  quota: ({ action }) => (action === "GENERATE" ? solverQuota : action === "START_GENERATION" ? startQuota : controlQuota),
  async run(request, actor, data) {
    switch (data.action) {
      case "START_GENERATION":
        return escalaJson(await startGenerationOperation(actor, solveOwner(request, actor), data.id, data.expectedRevision), 201);
      case "CANCEL_GENERATION":
        return escalaJson(await cancelGenerationOperation(actor, solveOwner(request, actor), data.operationId));
      case "GENERATION_STATUS":
        return escalaJson(await generationOperationStatus(actor, solveOwner(request, actor), data.operationId));
      case "GENERATE":
        return escalaJson(
          data.operationId
            ? await runGenerationOperation(
                actor,
                solveOwner(request, actor),
                data.operationId,
                data.id,
                data.expectedRevision,
                request.signal,
                ...(data.comparisonReference === undefined ? ([] as []) : ([data.comparisonReference] as [unknown])),
              )
            : await generateEscala(actor, data.id, data.expectedRevision, {
                signal: request.signal,
                ...(data.comparisonReference === undefined ? {} : { comparisonReference: data.comparisonReference }),
              }),
        );
    }
  },
});
