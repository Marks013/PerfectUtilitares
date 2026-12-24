"use client";

import { useEffect, useId, useRef, useState } from "react";
import { canonicalBranchCode } from "@/lib/escalas/branch-code";
import { canDisplayEscalaAction, isEscalaAdministrator, useEscalaClientAccess } from "../access-context";
import { buttonClass } from "../controls";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import panelStyles from "./workforce-panel.module.css";
import { NewPerson } from "../team/new-person";
import { PersonDrawer, type PersonTab } from "../team/person-drawer";
import { matchesTeamText, TeamFilters, teamSectors } from "../team/team-filters";
import { TeamTable } from "../team/team-table";
import { baseRows, matchesTeamFilter, type TeamFilter, type TeamRow } from "../team/team-table-model";
import { useBranchWorkforce } from "./use-branch-workforce";
import { WorkforceNewBranchShift } from "./workforce-shifts";
import { type BaseTeam, WorkforceRecord } from "./workforce-record";

export { EscalaCompanyImports } from "./company-imports";

type PanelProps = {
  branchCode: string;
  refreshKey?: number;
  canAddBranchShifts?: boolean;
  onChanged?: () => void | Promise<void>;
} & Pick<BaseTeam, "onTrainingStatus" | "trainingWritePending">;

export function EscalaWorkforcePanel(props: PanelProps) {
  const access = useEscalaClientAccess();
  const branchCode = canonicalBranchCode(props.branchCode);
  const canEditPeople = canDisplayEscalaAction(access, "employee.manage", branchCode);
  const canChangeShift = canEditPeople && canDisplayEscalaAction(access, "shift.manage", branchCode);
  const canAddBranchShifts = Boolean(props.canAddBranchShifts && isEscalaAdministrator(access));
  const canEditSex = isEscalaAdministrator(access) && canDisplayEscalaAction(access, "settings.manage", branchCode);
  return branchCode ? (
    <BranchWorkforcePanel
      key={`${branchCode}:${canChangeShift}:${canAddBranchShifts}:${canEditSex}`}
      {...props}
      branchCode={branchCode}
      canEditPeople={canEditPeople}
      canChangeShift={canChangeShift}
      canAddBranchShifts={canAddBranchShifts}
      canEditSex={canEditSex}
    />
  ) : null;
}

/** A Base Global de uma filial sem planejamento aberto: a mesma lista e a mesma ficha lateral da equipe. */
function BranchWorkforcePanel({
  branchCode,
  refreshKey,
  onChanged,
  canEditPeople,
  canChangeShift,
  canAddBranchShifts,
  canEditSex,
  onTrainingStatus,
  trainingWritePending,
}: PanelProps & { canEditPeople: boolean; canChangeShift: boolean; canEditSex: boolean }) {
  const workforce = useBranchWorkforce(branchCode, { refreshKey, onChanged, canChangeShift, canAddBranchShifts });
  const { snapshot, loading, busy, error, notice, setNotice, refresh } = workforce;
  const base: BaseTeam = {
    ...workforce,
    branchCode,
    canChangeShift,
    canAddShifts: Boolean(canAddBranchShifts),
    canEditSex,
    onTrainingStatus,
    trainingWritePending,
  };
  const [open, setOpen] = useState<{ registration: string; tab: PersonTab } | null>(null);
  const [search, setSearch] = useState("");
  const [sector, setSector] = useState("");
  const [filter, setFilter] = useState<TeamFilter>("all");
  const searchInput = useRef<HTMLInputElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const titleId = useId();

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const rows = snapshot ? baseRows(snapshot, snapshot.catalogs.find(item => item.branchCode === branchCode)?.shifts ?? [], today) : [];
  const found = rows.filter(row => matchesTeamText(row, search) && (!sector || row.sector === sector));
  const shown = found.filter(row => matchesTeamFilter(row, filter));
  const current = open ? rows.find(row => row.registration === open.registration) : undefined;
  const openDrawer = (registration: string, tab: PersonTab) => {
    setNotice("");
    setOpen({ registration, tab });
  };

  function actions({ name, registration, dismissed }: TeamRow) {
    const button = (label: string, tab: PersonTab) => (
      <button type="button" className={buttonClass} aria-haspopup="dialog" aria-label={`${label} ${name}`} onClick={() => openDrawer(registration, tab)}>
        {label}
      </button>
    );
    if (dismissed || !canEditPeople) return button("Ver ficha", "record");
    return (
      <>
        {button("Editar", "record")}
        {button("Horário", "clock")}
        {button("Afastar", "absences")}
        {button("Demitir", "dismissal")}
      </>
    );
  }

  const tab = (id: "record" | "clock" | "absences" | "dismissal", label: string) => ({
    id,
    label,
    content: () => open && <WorkforceRecord base={base} registration={open.registration} section={id} />,
  });

  return (
    <section className={layoutStyles.stackSmall} aria-busy={busy || loading} aria-labelledby={titleId}>
      <h3 id={titleId} className={textStyles.sectionTitle}>
        Base de pessoal · filial {branchCode}
      </h3>
      <p className={textStyles.muted}>
        Colaboradores e afastamentos da filial são usados nos rascunhos em todos os meses. Alterações não modificam publicações anteriores.
      </p>
      {snapshot && (
        <p className={panelStyles.statusTag}>
          {snapshot.revision ? `Revisão ${snapshot.revision} · ${snapshot.people.length} colaborador(es)` : "Base ainda não inicializada"}
        </p>
      )}
      {(busy || loading) && <p role="status">{busy ? "Processando alteração na base de pessoal…" : "Carregando a base de pessoal…"}</p>}
      {error && (
        <p ref={errorRef} tabIndex={-1} role="alert" className={textStyles.errorText}>
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className={textStyles.muted}>
          {notice}
        </p>
      )}
      <div className={layoutStyles.actions}>
        {canEditPeople && <NewPerson base={base} onCreated={registration => openDrawer(registration, "record")} />}
        <button type="button" className={buttonClass} disabled={loading || busy} onClick={() => void refresh()}>
          Atualizar base da filial
        </button>
      </div>
      {canAddBranchShifts && snapshot && snapshot.revision > 0 && snapshot.catalogs.some(item => item.branchCode === branchCode) && (
        <WorkforceNewBranchShift disabled={workforce.disabled} mutate={workforce.mutate} />
      )}
      {snapshot && (
        <>
          <TeamFilters
            search={search}
            onSearch={setSearch}
            searchRef={searchInput}
            sector={sector}
            onSector={setSector}
            sectors={teamSectors(rows)}
            found={found}
            filters={["all", "away", "dismissed"]}
            filter={filter}
            onFilter={setFilter}
          />
          {shown.length ? (
            <TeamTable rows={shown} actions={actions} />
          ) : (
            <p role="status" className={textStyles.muted}>
              {rows.length ? "Nenhum colaborador corresponde à busca. Tente parte do nome ou a matrícula." : "Nenhum colaborador cadastrado."}
            </p>
          )}
        </>
      )}
      {open && current && (
        <PersonDrawer
          key={open.registration}
          title={current.name}
          subtitle={`${current.registration} · ${current.sector} · ${current.role}`}
          tabs={[tab("record", "Cadastro"), tab("clock", "Horário"), tab("absences", "Afastamentos"), tab("dismissal", "Vínculo")]}
          active={open.tab}
          onTab={next => setOpen(value => value && { ...value, tab: next })}
          onClose={() => setOpen(null)}
        />
      )}
    </section>
  );
}
