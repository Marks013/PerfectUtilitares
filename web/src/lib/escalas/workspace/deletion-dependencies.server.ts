import { and, or, type Transaction } from "@/lib/db";
import { jsonPathArrayContains, jsonPathEquals } from "@/lib/db-sql";
import { addDays, isDate } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { EscalaError } from "../errors";
import { publishedDayIndex } from "../calendar/publication-day-index";
import { escalaInputSchema } from "../schema";
import type { EscalaInput } from "../types";

type Plan = { id: string; tenantId: string; branchCode: string; startDate: string; endDate: string };
const dayKey = (registration: string, date: string) => JSON.stringify([registration, date]);

function dependency(message: string) {
  return new EscalaError(409, "ESCALA_DELETE_DEPENDENCY", message);
}

const brDate = (value: string) => (/^\d{4}-\d{2}-\d{2}$/.test(value) ? value.split("-").reverse().join("/") : value);

/** Names the planning that holds a deletion, so the user knows where to go. Never includes personal data. */
async function describeBlockingPlan(tx: Transaction, tenantId: string, workspaceId: string | undefined, fallbackBranch?: string) {
  const plan = workspaceId
    ? await tx.orm.public.EscalaWorkspace.select("branchCode", "branchName", "startDate", "endDate", "status").first({ tenantId, id: workspaceId })
    : null;
  if (!plan) return fallbackBranch ? `um planejamento da filial ${fallbackBranch}` : "outro planejamento";
  const status = plan.status === "DRAFT" ? "rascunho" : "publicado";
  return (
    `o planejamento ${status} da filial ${plan.branchCode}${plan.branchName ? ` (${plan.branchName})` : ""}` +
    ` de ${brDate(plan.startDate)} a ${brDate(plan.endDate)}`
  );
}

export async function assertNoExternalPlanReferences(tx: Transaction, plan: Plan) {
  const { id, tenantId } = plan;
  const reference = await tx.orm.public.EscalaRevision.where({ tenantId })
    .where((row, { fns }) =>
      and(
        row.workspaceId.neq(id),
        or(
          jsonPathEquals(fns, row.input, ["planningCalendarSource", "workspaceId"], id),
          and(row.status.eq("PUBLISHED"), jsonPathArrayContains(fns, row.input, ["trainingTransfers"], [{ peerWorkspaceId: id }])),
        ),
      ),
    )
    .select("id", "workspaceId", "status", "input")
    .first();
  if (!reference) return;
  const holder = await describeBlockingPlan(tx, tenantId, reference.workspaceId);
  const calendar =
    reference.input &&
    typeof reference.input === "object" &&
    !Array.isArray(reference.input) &&
    (reference.input as { planningCalendarSource?: { workspaceId?: unknown } }).planningCalendarSource?.workspaceId === id;
  throw dependency(
    calendar
      ? `Este planejamento é a origem do calendário de outro planejamento: ${holder}. Exclua primeiro esse planejamento derivado ou mantenha esta origem. Nenhuma revisão foi removida.`
      : `${holder[0].toUpperCase()}${holder.slice(1)} tem uma realocação publicada com este planejamento. Desfaça a realocação em Base de pessoal, na pessoa realocada, com “Desfazer realocação”. Nenhuma revisão foi removida.`,
  );
}

type TrainingPeer = { peerWorkspaceId?: string; peerBranchCode?: string };
function trainingPeer(input: unknown): TrainingPeer | undefined {
  const transfers = input && typeof input === "object" ? (input as { trainingTransfers?: unknown }).trainingTransfers : undefined;
  const first = Array.isArray(transfers) ? (transfers[0] as TrainingPeer | undefined) : undefined;
  return first && typeof first === "object" ? first : undefined;
}

/** Keeps the workspace of each yielded input only for naming a blocking planning. */
const neighborWorkspace = new WeakMap<EscalaInput, string>();

type Revisions = ReturnType<Transaction["orm"]["public"]["EscalaRevision"]["where"]>;

async function* publishedInputs(revisions: Revisions, plan: Plan) {
  const take = 4;
  let after: string | undefined;
  for (;;) {
    const cursor = after;
    const page = await (cursor ? revisions.where(row => row.id.gt(cursor)) : revisions)
      .orderBy(row => row.id.asc())
      .limit(take)
      .select("id", "input", "workspaceId")
      .all();
    for (const row of page) {
      const parsed = escalaInputSchema.safeParse(row.input);
      if (!parsed.success || parsed.data.branchCode !== plan.branchCode) {
        throw dependency("Uma revisão publicada necessária para conferir a continuidade não pôde ser lida. Nenhuma revisão foi removida.");
      }
      if (typeof row.workspaceId === "string") neighborWorkspace.set(parsed.data, row.workspaceId);
      yield parsed.data;
    }
    if (page.length < take) return;
    after = page.at(-1)?.id;
  }
}

function officialDays(input: EscalaInput, firstDate: string, lastDate: string) {
  const days = new Set([...publishedDayIndex(input, firstDate, lastDate)].filter(([, day]) => day.scheduled).map(([key]) => key));
  const employees = new Map(input.employees.filter(isEscalaPlanningParticipant).map(person => [person.id, person]));
  const overnight = new Set(input.shifts.filter(shift => shift.segments.some(segment => segment.kind === "WORK" && segment.end > 1440)).map(shift => shift.id));
  for (const day of input.assignments) {
    if (day.kind !== "WORK" || !day.shiftId || !overnight.has(day.shiftId)) continue;
    const person = employees.get(day.employeeId);
    if (!person || day.date < person.activeFrom || (person.activeUntil && day.date > person.activeUntil)) continue;
    const next = addDays(day.date, 1);
    if (next >= firstDate && next <= lastDate) days.add(dayKey(person.registration, next));
  }
  return days;
}

export async function assertNoOperationalPlanData(tx: Transaction, { id, tenantId }: Plan) {
  const scope = { tenantId, workspaceId: id };
  const events = await tx.orm.public.EscalaHolidayWorkHours.where(scope)
    .orderBy(event => event.revision.desc())
    .select("employeeId", "date", "revision", "removed")
    .all();
  // An event applies until the next change for that person and date, including
  // publications made without a new entry. A withdrawal does not erase those.
  const newer = new Map<string, number>();
  let publications: { revision: number }[] | undefined;
  for (const event of events) {
    const key = dayKey(event.employeeId, event.date);
    const until = newer.get(key);
    newer.set(key, event.revision);
    if (event.removed) continue;
    if (until === undefined)
      throw new EscalaError(
        409,
        "ESCALA_DELETE_HOLIDAY_HOURS",
        `Há horas de feriado registradas neste planejamento em ${brDate(event.date)}. Retire os lançamentos em Montar escala, no quadro “Trabalho no feriado”, e tente excluir de novo.`,
      );
    publications ??= await tx.orm.public.EscalaRevision.where({ ...scope, status: "PUBLISHED" })
      .select("revision")
      .all();
    if (publications.some(({ revision }) => revision >= event.revision && revision < until)) {
      throw dependency(
        `A revisão publicada deste planejamento contém trabalho no feriado de ${brDate(event.date)}. A retirada posterior não apaga esse histórico; só a administração pode decidir mantê-lo ou arquivá-lo.`,
      );
    }
  }
  // A cancelled (or cancel-requested) or expired calculation is never applied, and its row cascades with the workspace.
  const calculation = await tx.orm.public.EscalaSolveOperation.where(scope)
    .where(operation => and(operation.state.in(["CREATED", "RUNNING"]), operation.expiresAt.gt(new Date())))
    .select("id")
    .first();
  if (calculation)
    throw new EscalaError(
      409,
      "ESCALA_DELETE_SOLVE_ACTIVE",
      "Há um cálculo em andamento neste planejamento. Use “Cancelar análise” em Montar escala ou aguarde o fim do cálculo; depois a exclusão fica liberada.",
    );
}

/** Called under the branch publication lock. Proximity only selects candidates; it does not prove a dependency. */
export async function assertPublishedPlanCanBeDeleted(tx: Transaction, plan: Plan) {
  const { id, tenantId, branchCode, startDate, endDate } = plan;
  const scope = { tenantId, workspaceId: id };
  const training = await tx.orm.public.EscalaRevision.where({ ...scope, status: "PUBLISHED" })
    .where((row, { fns }) => or(...["OUTBOUND", "INBOUND"].map(direction => jsonPathArrayContains(fns, row.input, ["trainingTransfers"], [{ direction }]))))
    .select("id", "input")
    .first();
  if (training) {
    const peer = trainingPeer(training.input);
    const holder = await describeBlockingPlan(tx, tenantId, peer?.peerWorkspaceId, peer?.peerBranchCode);
    throw dependency(
      `Uma revisão publicada deste planejamento registra uma realocação com ${holder}. O histórico de treinamento publicado é preservado; mantenha este planejamento ou peça à administração para arquivá-lo.`,
    );
  }

  const firstDate = addDays(startDate, -21),
    lastDate = addDays(endDate, 21);
  const neighbors = tx.orm.public.EscalaRevision.where({ tenantId, status: "PUBLISHED" }).where(row =>
    and(
      row.workspaceId.neq(id),
      row.workspace.some(workspace =>
        and(workspace.tenantId.eq(tenantId), workspace.branchCode.eq(branchCode), workspace.startDate.lte(lastDate), workspace.endDate.gte(firstDate)),
      ),
    ),
  );
  const sourceDays = new Set<string>();
  for await (const input of publishedInputs(tx.orm.public.EscalaRevision.where({ ...scope, status: "PUBLISHED" }), plan)) {
    for (const key of officialDays(input, firstDate, lastDate)) sourceDays.add(key);
  }
  if (!sourceDays.size) return;
  for await (const neighbor of publishedInputs(neighbors, plan)) {
    const shared =
      [...officialDays(neighbor, firstDate, lastDate)].some(key => sourceDays.has(key)) ||
      neighbor.employees.some(
        person =>
          isEscalaPlanningParticipant(person) &&
          [...(person.planningHistory ?? []), ...(person.planningFuture ?? [])].some(
            day => isDate(day.date) && sourceDays.has(dayKey(person.registration, day.date)),
          ),
      );
    if (shared) {
      const holder = await describeBlockingPlan(tx, tenantId, neighborWorkspace.get(neighbor), branchCode);
      throw dependency(
        `${holder[0].toUpperCase()}${holder.slice(1)} está publicado e compartilha dias ou usa marcações deste planejamento no histórico. Exclua ou republique primeiro esse planejamento. Nenhuma revisão foi removida.`,
      );
    }
  }
}
