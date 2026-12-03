import Link from "next/link";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { isReajusteSalarialEnabled } from "@/lib/reajuste-salarial/feature";

const publicTools = [
  { href: "/jornada/validar", title: "Validar jornada", description: "Confira horários, intervalos e regras de jornada." },
  { href: "/fotos", title: "Preparar fotos 3×4", description: "Corte, ajuste e baixe retratos no formato 3×4." },
  { href: "/pdf", title: "Editar e converter PDFs", description: "Organize páginas, comprima e converta documentos." },
];

export default async function DashboardPage() {
  const session = await auth();
  const user = session?.user.status === "ACTIVE" ? session.user : null;
  const unimedGrant = user?.tenantId && user.role !== "ADMIN"
    ? await prisma.unimedUserAccess.findFirst({
      where: { userId: user.id, tenantId: user.tenantId, active: true },
      select: { id: true },
    })
    : null;
  const showUnimed = user?.role === "ADMIN" || Boolean(unimedGrant);

  return (
    <div className="space-y-8">
      <section aria-labelledby="public-tools-title" className="space-y-4">
        <div>
          <h1 id="public-tools-title" className="text-3xl font-bold app-text sm:text-4xl">Ferramentas online</h1>
          <p className="mt-2 text-sm app-text-muted">Use Jornada, Fotos e PDF sem cadastro.</p>
        </div>
        <ul className="grid gap-3 sm:grid-cols-3">
          {publicTools.map((tool) => (
            <li key={tool.href}>
              <Link href={tool.href} className="block h-full rounded-xl border app-border app-bg-card p-4 app-text outline-offset-4 focus-visible:outline-2">
                <span className="block font-semibold underline underline-offset-4">{tool.title}</span>
                <span className="mt-1 block text-sm app-text-muted">{tool.description}</span>
              </Link>
            </li>
          ))}
        </ul>
      </section>
      <section id="area-operacional" aria-labelledby="operation-tools-title" className="space-y-3 border-t app-border pt-5">
        <h2 id="operation-tools-title" className="text-lg font-semibold app-text">Área operacional</h2>
        <ul className="flex flex-wrap gap-2">
          <li><Link className="app-nav-link" href="/escala">Escalas 5×2</Link></li>
          {showUnimed && <li><Link className="app-nav-link" href="/unimed">Unimed</Link></li>}
          {isReajusteSalarialEnabled() && user?.role === "ADMIN" && <li><Link className="app-nav-link" href="/reajuste-salarial">Reajuste salarial</Link></li>}
        </ul>
      </section>
      {!user && (
        <p className="text-sm app-text-muted">
          <Link href="/login" className="font-semibold underline underline-offset-4">Entre na sua conta</Link>
          {" "}para consultar seu histórico de Jornada.
        </p>
      )}
    </div>
  );
}
