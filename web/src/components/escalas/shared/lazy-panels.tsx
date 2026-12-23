"use client";

import dynamic from "next/dynamic";

// O id permite à navegação de recuperação esperar o código chegar antes de procurar o elemento de destino.
export const panelLoading = () => (
  <p id={LAZY_PANEL_LOADING_ID} role="status" className="text-sm text-app-muted">
    Carregando…
  </p>
);
export const LAZY_PANEL_LOADING_ID = "escala-panel-loading";

// Painéis fora da primeira tela do Escalas: o código só é baixado quando a área é aberta.
// Painéis com alvo de foco ou de navegação dependem do id de carregamento acima.
export const ApprovalAdministration = dynamic(() => import("../review/approval-administration").then(module => module.ApprovalAdministration), {
  loading: panelLoading,
});
export const OperationalReports = dynamic(() => import("../reports/operational-reports").then(module => module.OperationalReports), { loading: panelLoading });
export const PeriodReport = dynamic(() => import("../reports/period-report").then(module => module.PeriodReport), { loading: panelLoading });
export const RevisionHistory = dynamic(() => import("../review/revision-history").then(module => module.RevisionHistory), { loading: panelLoading });
export const ScheduleWorkbookImport = dynamic(() => import("../imports/schedule-workbook-import").then(module => module.ScheduleWorkbookImport), {
  loading: panelLoading,
});
export const VacationReportDownload = dynamic(() => import("../reports/vacation-report-download").then(module => module.VacationReportDownload), {
  loading: panelLoading,
});
