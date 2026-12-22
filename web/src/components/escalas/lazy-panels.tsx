"use client";

import dynamic from "next/dynamic";

const loading = () => <p role="status" className="text-sm text-[color:var(--app-muted)]">Carregando…</p>;

// Painéis fora da primeira tela do Escalas: o código só é baixado quando a área é aberta.
// Não colocar aqui painéis cujo elemento é alvo de foco ou de navegação de recuperação.
export const ApprovalAdministration = dynamic(() => import("./approval-administration").then(module => module.ApprovalAdministration), { loading });
export const DeletePlan = dynamic(() => import("./delete-plan").then(module => module.DeletePlan), { loading });
export const OperationalReports = dynamic(() => import("./operational-reports").then(module => module.OperationalReports), { loading });
export const OperatorAdministration = dynamic(() => import("./operator-administration").then(module => module.OperatorAdministration), { loading });
export const PeriodReport = dynamic(() => import("./period-report").then(module => module.PeriodReport), { loading });
export const RevisionHistory = dynamic(() => import("./revision-history").then(module => module.RevisionHistory), { loading });
export const ScheduleWorkbookImport = dynamic(() => import("./schedule-workbook-import").then(module => module.ScheduleWorkbookImport), { loading });
export const VacationReportDownload = dynamic(() => import("./vacation-report-download").then(module => module.VacationReportDownload), { loading });
export const CatalogManagement = dynamic(() => import("./shift-catalog/catalog-management").then(module => module.CatalogManagement), { loading });
export const ScheduleReports = dynamic(() => import("./shift-catalog/schedule-reports").then(module => module.ScheduleReports), { loading });
