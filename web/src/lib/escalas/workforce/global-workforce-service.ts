import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { type EscalaActor, lockEscalaAccess, requireEscalaCapability } from "../access/access";
import { EscalaError } from "../errors";
import { ensureTurnoCatalogMarkings, lockGlobalTurnoCatalog } from "../shift-catalog/catalog";
import { assertNoTrainingAbsenceOverlap } from "../training/training-absence-guard.server";
import { ownReturnCorrection, protectedWorkforceChange, returnTrail } from "./global-workforce-protected";
import { branch, commandSchema, workforceImportCommandSchema } from "./global-workforce-commands";
import { loadSnapshot, newAbsenceTime, persistChange, stale } from "./global-workforce-store";
import { dismissRemovedPeople, prepareFpre136 } from "./global-workforce-import-fpre136";
import { prepareFphi105, prepareFpre129 } from "./global-workforce-import-reports";
import {
  addWorkforcePerson,
  appendBranchClock,
  applyManualChange,
  expectedCatalogClock,
  findBranchCatalog,
  resolvePersonClock,
} from "./global-workforce-person-changes";

export { lastDayOfPreviousMonth } from "./global-workforce-import-fpre136";

export async function readEscalaWorkforceBranch(actor: EscalaActor, branchCode: string) {
  const target = branch.safeParse(branchCode);
  if (!target.success) throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_BRANCH", "Informe uma filial válida.");
  return prisma.$transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    await requireEscalaCapability(actor, "employee.manage", target.data, tx);
    const { revision, snapshot } = await loadSnapshot(tx, actor.tenantId, false);
    const people = snapshot.people.filter(person => person.branchCode === target.data);
    const registrations = new Set(people.map(person => person.employee.registration));
    return {
      revision,
      ...(actor.admin && snapshot.sourceCompanyCode !== undefined ? { sourceCompanyCode: snapshot.sourceCompanyCode } : {}),
      people: people.map(person => {
        const scoped = { ...person };
        delete scoped.previousBranchCodes;
        return scoped;
      }),
      catalogs: snapshot.catalogs.filter(catalog => catalog.branchCode === target.data),
      absences: snapshot.absences.filter(absence => registrations.has(absence.registration)),
    };
  });
}

/** Internal command boundary: scope comes from the stored identity, not from a client-supplied snapshot. */
export async function editEscalaWorkforce(actor: EscalaActor, rawCommand: unknown) {
  const parsed = commandSchema.safeParse(rawCommand);
  if (!parsed.success) throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_COMMAND", "Confira os dados da alteração.");
  const command = parsed.data;
  return prisma.$transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      if (command.action === "ADD_BRANCH_SHIFT" || command.action === "CREATE_BRANCH_SHIFT") {
        if (!actor.admin)
          throw new EscalaError(
            403,
            "ESCALA_ACTION_FORBIDDEN",
            "Somente administradores podem cadastrar ou disponibilizar horários nesta filial. Escolha um código ativo do catálogo.",
          );
        await requireEscalaCapability(actor, "settings.manage", undefined, tx);
      } else await requireEscalaCapability(actor, "employee.manage", command.branchCode, tx);
      if (command.action === "SET_PERSON_SHIFT" || command.action === "ADD_BRANCH_SHIFT" || command.action === "CREATE_BRANCH_SHIFT") {
        await requireEscalaCapability(actor, "shift.manage", command.branchCode, tx);
      }
      const current = await loadSnapshot(tx, actor.tenantId);
      if (current.revision !== command.expectedRevision) throw stale();
      if (command.action === "ADD_BRANCH_SHIFT") {
        const catalog = findBranchCatalog(current.snapshot, command.branchCode);
        await lockGlobalTurnoCatalog(tx);
        const entry = await expectedCatalogClock(tx, actor, command.catalogCode, command.expectedMarkings);
        const next = appendBranchClock(current.snapshot, catalog, entry.markings, entry.code).snapshot;
        return persistChange(tx, actor, current, next, command.action, { branchCode: command.branchCode });
      }
      if (command.action === "CREATE_BRANCH_SHIFT") {
        const catalog = findBranchCatalog(current.snapshot, command.branchCode);
        const { entries, createdCount } = await ensureTurnoCatalogMarkings(tx, actor, [command.markings]);
        const entry = entries[0];
        if (!entry) throw new EscalaError(409, "TURNO_CATALOG_CHANGED", "Não foi possível confirmar o código permanente. Nenhum horário foi cadastrado.");
        const next = appendBranchClock(current.snapshot, catalog, entry.markings, entry.code).snapshot;
        const result = await persistChange(tx, actor, current, next, command.action, { branchCode: command.branchCode });
        return {
          ...result,
          changed: result.changed || createdCount > 0,
          catalogEntry: entry,
          clockRegistration: createdCount > 0 ? ("CREATED" as const) : result.changed ? ("ADDED_TO_BRANCH" as const) : ("ALREADY_AVAILABLE" as const),
        };
      }
      if (command.action === "CREATE_PERSON") {
        return persistChange(tx, actor, current, addWorkforcePerson(current.snapshot, command), command.action, { branchCode: command.branchCode });
      }
      const person = current.snapshot.people.find(item => item.branchCode === command.branchCode && item.employee.registration === command.registration);
      if (!person) throw new EscalaError(404, "ESCALA_WORKFORCE_PERSON_NOT_FOUND", "Não foi encontrada uma matrícula correspondente nesta filial.");
      const protectedChange = protectedWorkforceChange(current.snapshot, person, command);
      const corrected =
        protectedChange && !actor.admin ? await ownReturnCorrection(tx, actor.tenantId, current.snapshot, person.employee.registration, command) : false;
      if (protectedChange && !corrected) {
        if (!actor.admin) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", protectedChange);
        await requireEscalaCapability(actor, "settings.manage", undefined, tx);
      }
      const next =
        command.action === "SET_PERSON_SHIFT"
          ? await resolvePersonClock(tx, actor, current.snapshot, person, command)
          : applyManualChange(current.snapshot, person, command, corrected);
      return persistChange(tx, actor, current, next, command.action, {
        branchCode: command.branchCode,
        ...returnTrail(next, person.employee.registration, command, corrected),
      });
    },
    { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 15000 },
  );
}

async function requireWorkforceImporter(tx: Prisma.TransactionClient, actor: EscalaActor) {
  await lockEscalaAccess(tx, actor.tenantId);
  await requireEscalaCapability(actor, "import.manage", undefined, tx);
  if (!actor.admin) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Somente administradores podem importar para a base global.");
}

export async function importEscalaWorkforce(actor: EscalaActor, rawCommand: unknown, file: Buffer) {
  const parsed = workforceImportCommandSchema.safeParse(rawCommand);
  if (!parsed.success) throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_COMMAND", "Abra a Base Global e confira o arquivo de novo.");
  const command = parsed.data;
  const bytes = Buffer.from(file);
  return prisma.$transaction(
    async tx => {
      await requireWorkforceImporter(tx, actor);
      const current = await loadSnapshot(tx, actor.tenantId, command.purpose !== "EMPLOYEES");
      if (command.expectedRevision !== undefined && current.revision !== command.expectedRevision) throw stale();
      const { next, summary } =
        command.purpose === "EMPLOYEES"
          ? await prepareFpre136(tx, actor.tenantId, current, bytes, command)
          : command.purpose === "DEMOGRAPHICS"
            ? prepareFpre129(actor.tenantId, current, bytes)
            : prepareFphi105(actor.tenantId, current, bytes);
      if (command.action === "IMPORT_PREVIEW") {
        await assertNoTrainingAbsenceOverlap(tx, actor.tenantId, newAbsenceTime(current.snapshot, next));
        return { preview: summary };
      }
      if ("missingJourneyCodes" in summary && summary.missingJourneyCodes?.length) {
        throw new EscalaError(
          422,
          "ESCALA_WORKFORCE_JOURNEY_CODES_REQUIRED",
          "Há horários sem código correspondente. Confira o catálogo e analise o arquivo novamente. Nada foi salvo.",
        );
      }
      if (!summary.canApply)
        throw new EscalaError(
          422,
          "ESCALA_WORKFORCE_INCOMPLETE_TEAM",
          command.purpose === "DEMOGRAPHICS"
            ? "Nenhuma matrícula do FPRE129 corresponde à filial cadastrada na base."
            : "Preencha os dados indicados na conferência antes de confirmar.",
        );
      if (summary.impactHash !== command.impactHash)
        throw new EscalaError(409, "ESCALA_WORKFORCE_PREVIEW_CHANGED", "O arquivo ou a base mudou. Confira o arquivo de novo.");
      if (summary.requiresRemovalConfirmation && command.confirmRemovals !== true) {
        throw new EscalaError(409, "ESCALA_WORKFORCE_REMOVALS_CONFIRMATION_REQUIRED", "Confira quem sairá ou mudará de filial e confirme essas mudanças.");
      }
      const actions = { EMPLOYEES: "IMPORT_FPRE136", ABSENCES: "IMPORT_FPHI105", DEMOGRAPHICS: "IMPORT_FPRE129" } as const;
      const removedPeople = "removedPeople" in summary ? summary.removedPeople : undefined;
      const final = removedPeople?.length
        ? dismissRemovedPeople(next, removedPeople, command.action === "IMPORT_APPLY" ? command.dismissals : undefined)
        : next;
      return persistChange(tx, actor, current, final, actions[command.purpose], { rowCount: summary.rowCount });
    },
    { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 30000 },
  );
}
