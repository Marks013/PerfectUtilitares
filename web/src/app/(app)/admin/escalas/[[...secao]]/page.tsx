import { notFound, redirect } from "next/navigation";
import { Providers } from "@/app/providers";
import { EscalasAdmin, type EscalasAdminSection } from "@/components/escalas/admin/escalas-admin";
import { EscalaAccessBoundary } from "@/components/escalas/operational-access";
import { getEscalaAccountClientAccess } from "@/lib/escalas/access/account-access-view.server";
import { requireEscalaAccountSession } from "@/lib/escalas/access/account-precedence.server";
import { Providers } from "@/app/providers";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false }, title: "Administração do Escalas" };

const sections = new Map<string, EscalasAdminSection>([
  ["", "equipe"], ["turnos", "turnos"], ["feriados", "feriados"], ["operadores", "operadores"], ["relatorios", "relatorios"],
]);

export default async function EscalasAdminPage({ params }: { params: Promise<{ secao?: string[] }> }) {
  const section = sections.get((await params).secao?.join("/") ?? "");
  if (!section) notFound();
  const account = await requireEscalaAccountSession();
  const context = account.ok ? await getEscalaAccountClientAccess(account.session) : null;
  // A tela do Escalas é quem explica falta de sessão ou de vínculo com a empresa.
  if (!context?.administrator) redirect("/escala");
  return (
    <EscalaAccessBoundary initialAccess="ACCOUNT" initialContext={context}>
      <Providers><EscalasAdmin section={section} /></Providers>
    </EscalaAccessBoundary>
  );
}
