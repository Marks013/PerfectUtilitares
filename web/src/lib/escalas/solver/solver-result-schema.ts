import { z } from "zod";
import type { EscalaSolveResult } from "../types";

const objectiveName = z.enum([
  "COVERAGE",
  "MOVEMENT_COVERAGE",
  "SUNDAY_COVERAGE",
  "SUNDAY_PEAK",
  "CLOSING_COVERAGE",
  "REST_DISTRIBUTION",
  "WEEKEND_BALANCE",
  "SUNDAY_BALANCE",
  "LEADERSHIP",
  "REST_SPACING",
  "UNTIMED_ROTATION",
  "SATURDAY_BALANCE",
  "REST_ROTATION",
  "PEOPLE_CHANGED",
  "STABILITY",
  "PREFERENCES",
  "TIE_BREAK",
  "SECONDARY_POLISH",
]);

export const resultSchema = z
  .strictObject({
    status: z.enum(["OPTIMAL", "FEASIBLE", "INFEASIBLE", "UNKNOWN", "MODEL_INVALID"]),
    rejectionStage: z.enum(["INPUT_CHECK", "COVERAGE_CHECK", "SEARCH"]).optional(),
    coverageReferenceAdvisory: z.literal(true).optional(),
    message: z.string().max(1000),
    wallTimeSeconds: z.number().min(0).max(60),
    solverDiagnostics: z
      .array(
        z.strictObject({
          family: z.enum(["AVAILABILITY", "BLOCKS", "DAYS_WORKED", "WEEKLY_MINUTES", "COVERAGE", "REST"]),
          message: z.string().min(1).max(500),
          dates: z
            .array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
            .max(42)
            .optional(),
        }),
      )
      .max(12)
      .optional(),
    optimization: z
      .strictObject({
        budgetSeconds: z.number().min(0).max(60),
        constructionSeconds: z.number().min(0).max(60).optional(),
        feasibilitySeconds: z.number().min(0).max(60).optional(),
        refinementSeconds: z.number().min(0).max(60).optional(),
        stopReason: z.string().max(100).optional(),
        leadership: z
          .strictObject({
            criticalSectorDays: z.number().int().min(0).max(10500),
            criticalSectorDaysWithoutLeader: z.number().int().min(0).max(10500),
            prioritizedSectorDays: z.number().int().min(0).max(10500),
            prioritizedSectorDaysWithoutLeader: z.number().int().min(0).max(10500),
            timedCoverageIncluded: z.literal(false),
          })
          .optional(),
        unattemptedObjectives: z.array(objectiveName).max(16).optional(),
        phases: z
          .array(
            z
              .strictObject({
                objective: objectiveName,
                status: z.enum(["OPTIMAL", "FEASIBLE", "INFEASIBLE", "UNKNOWN", "MODEL_INVALID"]),
                wallTimeSeconds: z.number().min(0).max(60),
                budgetSeconds: z.number().min(0).max(60),
                preparationSeconds: z.number().min(0).max(60).optional(),
                decisionHintStatus: z.enum(["NO_TIME", "DEADLINE", "INCOMPLETE", "EMPTY", "INVALID", "COMPLETE_DECISIONS", "FAILED"]).optional(),
                searchSkippedReason: z.enum(["DEADLINE", "INSUFFICIENT_ALLOCATION", "PREPARATION_EXHAUSTED"]).optional(),
                incumbentValue: z.number().int(),
                bestBound: z.number().optional(),
                searchScope: z.enum(["GLOBAL", "SELECTED_PEOPLE", "ROLLING_WEEKS", "ROLLING_WEEK"]).optional(),
                initialValue: z.number().int().optional(),
                workers: z.union([z.literal(1), z.literal(2)]).optional(),
                linearizationLevel: z.number().int().min(0).max(2).optional(),
                symmetryLevel: z.number().int().min(0).max(2).optional(),
                movableWeeks: z.number().int().min(1).max(6).optional(),
                movablePeople: z.number().int().min(1).max(250).optional(),
                members: z
                  .array(
                    z
                      .strictObject({
                        objective: objectiveName.exclude(["SECONDARY_POLISH"]),
                        initialValue: z.number().int(),
                        incumbentValue: z.number().int(),
                      })
                      .refine(member => member.incumbentValue <= member.initialValue, "O polimento não pode piorar um objetivo protegido"),
                  )
                  .min(1)
                  .max(10)
                  .optional(),
              })
              .superRefine((phase, context) => {
                if (phase.searchSkippedReason !== undefined) {
                  if (phase.objective !== "COVERAGE")
                    context.addIssue({ code: "custom", path: ["objective"], message: "A busca pulada deve pertencer à cobertura global" });
                  if (phase.status !== "UNKNOWN")
                    context.addIssue({ code: "custom", path: ["status"], message: "Uma busca pulada não possui resultado do processador" });
                  if (phase.searchScope !== "GLOBAL")
                    context.addIssue({ code: "custom", path: ["searchScope"], message: "A busca pulada deve ter escopo global" });
                  if (phase.budgetSeconds !== 0)
                    context.addIssue({ code: "custom", path: ["budgetSeconds"], message: "Uma busca pulada não possui orçamento de busca" });
                  if (phase.wallTimeSeconds !== 0)
                    context.addIssue({ code: "custom", path: ["wallTimeSeconds"], message: "Uma busca pulada não possui tempo de busca" });
                }
                if ((phase.objective === "SECONDARY_POLISH") !== Boolean(phase.members)) {
                  context.addIssue({ code: "custom", path: ["members"], message: "Informe os objetivos somente para a fase conjunta" });
                }
                if (phase.members && new Set(phase.members.map(member => member.objective)).size !== phase.members.length) {
                  context.addIssue({ code: "custom", path: ["members"], message: "Objetivos conjuntos duplicados" });
                }
                // Operational rest objectives and at most four bounded sector repairs.
              }),
          )
          .max(20),
      })
      .optional(),
    assignments: z
      .array(
        z.strictObject({
          employeeId: z.string().max(100),
          date: z.string().max(10),
          kind: z.enum(["WORK", "DUTY", "OFF", "ABSENCE", "HOLIDAY"]),
          shiftId: z.string().max(100).optional(),
          locked: z.boolean().optional(),
        }),
      )
      .max(10500),
  })
  .superRefine((result, context) => {
    if (result.rejectionStage !== undefined && result.status !== "INFEASIBLE") {
      context.addIssue({ code: "custom", path: ["rejectionStage"], message: "Etapa de rejeição exige resultado inviável" });
    }
  });

export function normalizeSkippedObjectives(optimization: NonNullable<EscalaSolveResult["optimization"]>) {
  const skipped = optimization.phases.filter(phase => phase.searchSkippedReason).map(phase => phase.objective);
  if (!skipped.length) return optimization;
  const attempted = new Set(
    optimization.phases
      .filter(phase => !phase.searchSkippedReason)
      .flatMap(phase => [phase.objective, ...(phase.members?.map(member => member.objective) ?? [])]),
  );
  const objectives = new Set([...(optimization.unattemptedObjectives ?? []), ...skipped]);
  return { ...optimization, unattemptedObjectives: [...objectives].filter(name => !attempted.has(name)) };
}

export type ProcessorResult = Omit<z.infer<typeof resultSchema>, "rejectionStage" | "coverageReferenceAdvisory">;
