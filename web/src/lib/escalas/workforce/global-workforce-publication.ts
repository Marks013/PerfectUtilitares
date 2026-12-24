import { and, or, type Transaction } from "@/lib/db";
import { jsonPathArrayContains } from "@/lib/db-sql";
import { addDays, visibleDates } from "../dates";
import { operationalEscalaInput } from "../roster/eligibility";
import { EscalaError } from "../errors";
import type { EscalaWorkforceSnapshot } from "./global-workforce-domain";
import { escalaInputSchema } from "../schema";
import type { EscalaInput, EscalaTrainingTransfer } from "../types";

type TrainingLink = Pick<EscalaTrainingTransfer, "id" | "direction" | "peerBranchCode">;
type Workday = { registration: string; date: string; anchorDate: string; training?: TrainingLink };
const dayKey = (registration: string, date: string) => JSON.stringify([registration, date]);
const isWork = (kind: string) => kind === "WORK" || kind === "DUTY";

function workdays(rawInput: EscalaInput, registrations: ReadonlySet<string>, trainingOnly = false): Workday[] {
  const input = operationalEscalaInput(rawInput);
  const visible = new Set(visibleDates(input));
  const people = new Map(input.employees.filter(person => registrations.has(person.registration)).map(person => [person.id, person]));
  const nightShifts = new Set(
    input.shifts.filter(shift => shift.segments.some(segment => segment.kind !== "BREAK" && segment.end > 1440)).map(shift => shift.id),
  );
  const anchors = new Set<string>(),
    assignments = new Map(input.assignments.map(day => [dayKey(day.employeeId, day.date), day]));
  const result: Workday[] = [];
  for (const link of input.trainingTransfers ?? []) {
    if (!registrations.has(link.registration)) continue;
    const training = { id: link.id, direction: link.direction, peerBranchCode: link.peerBranchCode };
    for (const day of link.days) {
      if (!isWork(day.kind)) continue;
      const key = dayKey(link.employeeId, day.date);
      const isSource = link.direction === "OUTBOUND";
      if (isSource) anchors.add(key);
      const shiftId = isSource ? assignments.get(key)?.shiftId : undefined;
      const overnight = day.kind === "WORK" && (day.overnight || nightShifts.has(shiftId ?? ""));
      for (const date of [day.date, ...(overnight ? [addDays(day.date, 1)] : [])])
        result.push({ registration: link.registration, date, anchorDate: day.date, training });
    }
  }
  if (trainingOnly) return result;
  for (const day of input.assignments) {
    const person = people.get(day.employeeId);
    if (
      !person ||
      !visible.has(day.date) ||
      day.date < person.activeFrom ||
      (person.activeUntil && day.date > person.activeUntil) ||
      !isWork(day.kind) ||
      anchors.has(dayKey(person.id, day.date))
    )
      continue;
    for (const date of [day.date, ...(day.kind === "WORK" && nightShifts.has(day.shiftId ?? "") ? [addDays(day.date, 1)] : [])])
      result.push({ registration: person.registration, date, anchorDate: day.date });
  }
  return result;
}

const containsTraining = (fns: Parameters<typeof jsonPathArrayContains>[0], input: unknown) =>
  or(...["OUTBOUND", "INBOUND"].map(direction => jsonPathArrayContains(fns, input, ["trainingTransfers"], [{ direction }])));

function sameTrainingPair(current: Workday, currentBranch: string, peer: Workday, peerBranch: string) {
  const a = current.training,
    b = peer.training;
  return Boolean(
    a &&
      b &&
      a.id === b.id &&
      a.direction !== b.direction &&
      a.peerBranchCode === peerBranch &&
      b.peerBranchCode === currentBranch &&
      current.anchorDate === peer.anchorDate,
  );
}

const unreadable = (branchCode?: string) =>
  new EscalaError(
    409,
    "ESCALA_TRANSFER_CONTINUITY",
    `A continuidade da escala de uma pessoa transferida não pôde ser conferida${branchCode ? ` (planejamento da filial ${branchCode})` : ""}. Se esse planejamento não abrir, encaminhe a filial ao suporte antes de publicar.`,
  );

/** This read runs under the tenant-wide write/admission lock of the publication transaction. */
export async function assertTransferredWorkDoesNotOverlap(tx: Transaction, tenantId: string, input: EscalaInput, snapshot?: EscalaWorkforceSnapshot) {
  const inDraft = new Set(input.employees.map(person => person.registration));
  // An initial import can already contain a transfer without prior branch metadata.
  const ordinary = new Set(
    (snapshot?.people ?? [])
      .filter(person => person.branchCode === input.branchCode && inDraft.has(person.employee.registration))
      .map(person => person.employee.registration),
  );
  const registrations = new Set([...inDraft, ...(input.trainingTransfers ?? []).map(link => link.registration)]);
  const current = workdays(input, registrations);
  const dates = current.map(day => day.date).sort();
  const first = dates[0],
    last = dates.at(-1);
  if (!first || !last) return;
  const previousDate = addDays(first, -1);
  const period = tx.orm.public.EscalaWorkspace.where({ tenantId }).where(peer =>
    and(peer.branchCode.neq(input.branchCode), peer.startDate.lte(last), peer.endDate.gte(previousDate)),
  );
  const needsOrdinaryPeers = current.some(day => day.training || ordinary.has(day.registration));
  const published = await period
    .where(peer =>
      peer.revisions.some((row, { fns }) => {
        const scope = and(row.tenantId.eq(tenantId), row.status.eq("PUBLISHED"));
        return needsOrdinaryPeers ? scope : and(scope, containsTraining(fns, row.input));
      }),
    )
    .select("branchCode")
    .include("revisions", revisions =>
      revisions
        .where({ tenantId, status: "PUBLISHED" })
        .orderBy(row => row.revision.desc())
        .limit(1)
        .select("input"),
    )
    .all();
  const drafts = await period
    .where({ status: "DRAFT" })
    .where(peer => peer.revisions.some((row, { fns }) => and(row.tenantId.eq(tenantId), row.status.eq("DRAFT"), containsTraining(fns, row.input))))
    .select("branchCode", "revision")
    .include("revisions", revisions =>
      revisions
        .where({ tenantId, status: "DRAFT" })
        .orderBy(row => row.revision.desc())
        .limit(1)
        .select("revision", "input"),
    )
    .all();
  const indexed = new Map<string, Workday[]>();
  for (const day of current) {
    const key = dayKey(day.registration, day.date);
    const matches = indexed.get(key) ?? [];
    matches.push(day);
    indexed.set(key, matches);
  }
  const ensureNoOverlap = (branchCode: string, raw: unknown, trainingOnly: boolean) => {
    const peer = escalaInputSchema.safeParse(raw);
    if (!peer.success || peer.data.branchCode !== branchCode) throw unreadable(branchCode);
    const conflict = workdays(peer.data, registrations, trainingOnly).find(day =>
      indexed
        .get(dayKey(day.registration, day.date))
        ?.some(
          currentDay =>
            (currentDay.training || day.training || ordinary.has(day.registration)) && !sameTrainingPair(currentDay, input.branchCode, day, branchCode),
        ),
    );
    if (conflict)
      throw new EscalaError(
        409,
        trainingOnly ? "ESCALA_TRAINING_OVERLAP" : "ESCALA_TRANSFER_PUBLISHED_OVERLAP",
        `Já existe ${trainingOnly ? "treinamento confirmado" : "trabalho publicado"} para a mesma matrícula em outra filial em ${conflict.date}. Confira a vigência da equipe antes de publicar.`,
      );
  };
  for (const row of published) ensureNoOverlap(row.branchCode, row.revisions[0]?.input, false);
  for (const row of drafts) {
    const version = row.revisions[0];
    if (!version || version.revision !== row.revision) throw unreadable(row.branchCode);
    ensureNoOverlap(row.branchCode, version.input, true);
  }
}
