"use client";

import { type ReactNode, useState } from "react";
import { isEscalaAdministrator, useEscalaClientAccess } from "../access-context";
import { buttonClass } from "../controls";
import buttonsStyles from "../styles/button.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { MunicipalHolidaySettingsPanel } from "../holidays/municipal-holiday-settings";
import { OperatorAdministration } from "../workforce/operator-administration";
import { CatalogManagement } from "../shift-catalog/catalog-management";
import { ScheduleReports } from "../shift-catalog/schedule-reports";
import { CatalogScope } from "../shift-catalog/use-catalog-task";
import { BranchTeam } from "./branch-team";
import { CompanyImports } from "./company-imports";
import { useAdminPlans } from "./use-admin-plans";

export type EscalasAdminSection = "equipe" | "turnos" | "feriados" | "operadores" | "relatorios";

function TeamAndImports() {
  const [view, setView] = useState<"imports" | "team">("imports");
  return (
    <section className={layoutStyles.stackSmall} aria-labelledby="escala-admin-team-title">
      <header>
        <h1 id="escala-admin-team-title" className={textStyles.title}>
          Equipe e importações
        </h1>
        <p className={textStyles.muted}>Arquivos da folha que valem para a empresa toda. Escalas publicadas não mudam.</p>
      </header>
      <fieldset className={buttonsStyles.planningChoices}>
        <legend className="sr-only">O que fazer</legend>
        <button type="button" className={buttonClass} aria-pressed={view === "imports"} onClick={() => setView("imports")}>
          Importar arquivos
        </button>
        <button type="button" className={buttonClass} aria-pressed={view === "team"} onClick={() => setView("team")}>
          Equipe por filial
        </button>
      </fieldset>
      {view === "imports" ? <CompanyImports /> : <BranchTeam />}
    </section>
  );
}

function ShiftCodes() {
  const access = useEscalaClientAccess();
  return (
    <section className={layoutStyles.stackSmall} aria-labelledby="escala-admin-codes-title">
      <header>
        <h1 id="escala-admin-codes-title" className={textStyles.title}>
          Turnos e códigos
        </h1>
        <p className={textStyles.muted}>Códigos reutilizáveis. Para dar um horário a uma pessoa, use o botão Horário na lista da equipe.</p>
      </header>
      <CatalogScope allowed={isEscalaAdministrator(access)}>
        <CatalogManagement />
      </CatalogScope>
    </section>
  );
}

function HourReports() {
  const { plans, error, retry } = useAdminPlans();
  return (
    <section className={layoutStyles.stackSmall} aria-label="Relatórios para a folha">
      {!plans && !error && <p role="status">Carregando planejamentos…</p>}
      {error && (
        <>
          <p role="alert" className={textStyles.errorText}>
            {error}
          </p>
          <div className={layoutStyles.actions}>
            <button type="button" className={buttonClass} onClick={retry}>
              Carregar planejamentos novamente
            </button>
          </div>
        </>
      )}
      {plans && <ScheduleReports plans={plans} />}
    </section>
  );
}

const sections = {
  equipe: TeamAndImports,
  turnos: ShiftCodes,
  feriados: MunicipalHolidaySettingsPanel,
  operadores: OperatorAdministration,
  relatorios: HourReports,
} satisfies Record<EscalasAdminSection, () => ReactNode>;

export function EscalasAdmin({ section }: { section: EscalasAdminSection }) {
  const Section = sections[section];
  return (
    <div className={`${layoutStyles.workspace} ui-workspace`}>
      <Section />
    </div>
  );
}
