import { z } from "zod";
import { isDate } from "../dates";
import { OPERATIONAL_REPORT_SECTIONS, reportDateRequired, type OperationalReportSection } from "./operational-report-contracts";

export const PERIOD_REPORT_PATH = "/api/escalas/period-report";
const daySections = new Set<OperationalReportSection>(["coverage-map", "presence", "coverage"]);
export const isPeriodReportDaySection = (section: OperationalReportSection) => daySections.has(section);
const identity = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_-]+$/);
const revision = z
  .string()
  .regex(/^[1-9]\d{0,9}$/)
  .refine(value => Number(value) <= 2_000_000_000);
const sector = z
  .string()
  .min(1)
  .max(120)
  .refine(
    value =>
      value.trim().length > 0 &&
      !Array.from(value).some(character => {
        const code = character.charCodeAt(0);
        return code <= 0x1f || code === 0x7f;
      }),
  );
const query = z
  .object({
    id: identity,
    revision,
    otherId: identity,
    otherRevision: revision,
    kind: z.enum(["schedule", "operational"]),
    format: z.enum(["pdf", "xlsx"]),
    mode: z.enum(["rest", "hours", "both"]).optional(),
    encOnly: z.enum(["true", "false"]).optional(),
    sectors: z.array(sector).max(100),
    sections: z.array(z.enum(OPERATIONAL_REPORT_SECTIONS)).max(OPERATIONAL_REPORT_SECTIONS.length),
    date: z.string().refine(isDate).optional(),
  })
  .superRefine((value, context) => {
    if (value.id === value.otherId) context.addIssue({ code: "custom", path: ["otherId"], message: "Selecione dois planejamentos distintos" });
    if (value.encOnly === "true" && value.format !== "pdf")
      context.addIssue({ code: "custom", path: ["encOnly"], message: "Somente ENC está disponível no PDF" });
    if (value.kind === "schedule" && (value.sections.length || value.date)) {
      context.addIssue({ code: "custom", path: ["kind"], message: "Selecione as seções e datas no PDF operacional" });
    }
    if (value.kind === "operational") {
      if (value.format !== "pdf" || value.mode || !value.sections.length) {
        context.addIssue({ code: "custom", path: ["kind"], message: "Selecione pelo menos uma seção para o PDF operacional" });
      }
      if (value.date ? !value.sections.some(isPeriodReportDaySection) : reportDateRequired(value.sections)) {
        context.addIssue({ code: "custom", path: ["date"], message: "Confira a data das seções diárias" });
      }
      if (value.encOnly === "true" && value.sections.some(isPeriodReportDaySection)) {
        context.addIssue({ code: "custom", path: ["encOnly"], message: "Relatórios de cobertura por horário exigem colaboradores com turno" });
      }
    }
  })
  .transform(value => ({
    ...value,
    revision: Number(value.revision),
    otherRevision: Number(value.otherRevision),
    mode: value.mode ?? "both",
    encOnly: value.encOnly === "true",
    sectors: [...new Set(value.sectors)],
    sections: OPERATIONAL_REPORT_SECTIONS.filter(section => value.sections.includes(section)),
  }));

export type PeriodReportOptions = z.output<typeof query>;
const repeatable = new Set(["sector", "section"]);
const scalars = ["id", "revision", "otherId", "otherRevision", "kind", "format", "mode", "encOnly", "date"] as const;
const known = new Set<string>([...scalars, ...repeatable]);

export function parsePeriodReportQuery(params: URLSearchParams) {
  if ([...params.keys()].some(key => !known.has(key)) || scalars.some(key => params.getAll(key).length > 1)) return null;
  const result = query.safeParse({
    ...Object.fromEntries(scalars.map(key => [key, params.get(key) ?? undefined])),
    sectors: params.getAll("sector"),
    sections: params.getAll("section"),
  });
  return result.success ? result.data : null;
}
