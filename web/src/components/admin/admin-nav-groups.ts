export type AdminNavGroup = { label: string; items: { href: string; label: string }[] };

/** Um só lugar com as telas do administrador; cada página continua conferindo o próprio acesso. */
export function adminNavGroups({ tenant, events }: { tenant: boolean; events: boolean }): AdminNavGroup[] {
  const escalas: AdminNavGroup[] = tenant
    ? [
        {
          label: "Escalas",
          items: [
            { href: "/admin/escalas", label: "Equipe e importações" },
            { href: "/admin/escalas/turnos", label: "Turnos e códigos" },
            { href: "/admin/escalas/feriados", label: "Feriados e fechamentos" },
            { href: "/admin/escalas/operadores", label: "Operadores e acessos" },
            { href: "/admin/escalas/relatorios", label: "Relatórios de horários" },
          ],
        },
      ]
    : [];
  return [
    ...escalas,
    {
      label: "Sistema",
      items: [
        { href: "/admin/usuarios", label: "Usuários" },
        ...(tenant && events ? [{ href: "/admin/presencas", label: "Convites e eventos" }] : []),
        ...(tenant ? [{ href: "/admin/ferias", label: "Férias" }] : []),
        { href: "/admin/seo", label: "Visibilidade" },
      ],
    },
  ];
}
