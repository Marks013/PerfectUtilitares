/** Rota de POST de cada comando de planejamento. Sem dependências: usada no navegador e nos testes E2E. */
const ESCALA_COMMAND_ROUTES = {
  "/api/escalas/criacao": ["CREATE", "CREATE_MONTH", "CREATE_APPROVED", "UPGRADE_CALENDAR"],
  "/api/escalas/rascunho": ["SAVE", "APPLY_PROPOSAL", "VALIDATE", "ADMIN_REBASE"],
  "/api/escalas/equipe": ["ADD_EMPLOYEE", "REMOVE_EMPLOYEE", "ADD_ABSENCE", "REMOVE_ABSENCE", "UPDATE_ABSENCE"],
  "/api/escalas/folgas-feriado": ["SET_CLOSED_HOLIDAY_REST", "SET_STANDING_HOLIDAY_REST", "SET_STANDING_HOLIDAY_REST_ALL"],
  "/api/escalas/geracao": ["GENERATE", "START_GENERATION", "CANCEL_GENERATION", "GENERATION_STATUS"],
  "/api/escalas/publicacao": ["PUBLISH", "REOPEN_PUBLICATION"],
  "/api/escalas/sincronizacao": ["PREVIEW_WORKFORCE_SYNC", "SYNC_WORKFORCE", "KEEP_WORKFORCE_DRAFT"],
} as const;

export function escalaCommandUrl(action: unknown): string {
  const route = Object.entries(ESCALA_COMMAND_ROUTES).find(([, actions]) => (actions as readonly unknown[]).includes(action));
  if (!route) throw new Error(`Comando de Escalas desconhecido: ${String(action)}`);
  return route[0];
}
