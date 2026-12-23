import type { AbsencePropagation } from "@/lib/escalas/workforce/global-workforce-absence-propagation";

const dayLabel = (date: string) => date.split("-").reverse().slice(0, 2).join("/");
const monthLabel = (date: string) => date.slice(0, 7).split("-").reverse().join("/");

/** What happened to the open drafts after an absence was saved in the Base Global. */
export function absencePropagationNotice(drafts: AbsencePropagation | undefined): string {
  if (!drafts) return "";
  const parts = drafts.updated ? [`${drafts.updated === 1 ? "1 rascunho já recebeu" : `${drafts.updated} rascunhos já receberam`} a mudança na grade.`] : [];
  parts.push(
    ...drafts.blocked.map(
      item =>
        `Filial ${item.branchCode}, ${monthLabel(item.startDate)}: a matrícula ${item.registration} não foi atualizada${
          item.dates.length ? ` (dia(s) ${item.dates.map(dayLabel).join(", ")} fixado(s) ou protegido(s))` : ""
        }.`,
    ),
  );
  parts.push(...drafts.failed.map(item => `Filial ${item.branchCode}, ${monthLabel(item.startDate)}: abra o rascunho e use “Atualizar somente o necessário”.`));
  return parts.length ? ` ${parts.join(" ")}` : "";
}
