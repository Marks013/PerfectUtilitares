import Link from "next/link";
import { ArrowUpRight, CalendarRange, Clock3, FileText, HeartPulse, ImageIcon, TrendingUp } from "lucide-react";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { isReajusteSalarialEnabled } from "@/lib/reajuste-salarial/feature";
import styles from "./dashboard.module.css";

const publicTools = [
  { href: "/fotos", title: "Fotos 3×4", description: "Corte, ajuste e baixe retratos no formato 3×4.", icon: ImageIcon },
  { href: "/pdf", title: "Ferramentas PDF", description: "Organize páginas, comprima e converta documentos.", icon: FileText },
  { href: "/jornada/validar", title: "Validar jornada", description: "Confira horários, intervalos e regras de jornada.", icon: Clock3 },
];

export default async function DashboardPage() {
  const session = await auth();
  const user = session?.user.status === "ACTIVE" ? session.user : null;
  const unimedGrant =
    user?.tenantId && user.role !== "ADMIN"
      ? await prisma.unimedUserAccess.findFirst({
          where: { userId: user.id, tenantId: user.tenantId, active: true },
          select: { id: true },
        })
      : null;
  const showUnimed = user?.role === "ADMIN" || Boolean(unimedGrant);
  const operationalTools = [
    { href: "/escala", title: "Escalas 5×2", description: "Planeje a equipe, os horários e as folgas da filial.", icon: CalendarRange },
    ...(showUnimed ? [{ href: "/unimed", title: "Unimed", description: "Calcule e confira os lançamentos do convênio.", icon: HeartPulse }] : []),
    ...(isReajusteSalarialEnabled() && user?.role === "ADMIN"
      ? [{ href: "/reajuste-salarial", title: "Reajuste salarial", description: "Prepare e revise os cálculos de reajuste.", icon: TrendingUp }]
      : []),
  ];

  return (
    <div className={styles.dashboard}>
      <section aria-labelledby="public-tools-title" className={styles.section}>
        <div>
          <h1 id="public-tools-title" className={styles.title}>
            Ferramentas online
          </h1>
          <p className={styles.description}>Use Jornada, Fotos e PDF sem cadastro.</p>
        </div>
        <ToolLinks tools={publicTools} />
      </section>
      <section id="area-operacional" aria-labelledby="operation-tools-title" className={styles.section}>
        <h2 id="operation-tools-title" className={styles.sectionTitle}>
          Área operacional
        </h2>
        <ToolLinks tools={operationalTools} />
      </section>
      {!user && (
        <p className="text-sm app-text-muted">
          <Link href="/login" className="font-semibold underline underline-offset-4">
            Entre na sua conta
          </Link>{" "}
          para consultar seu histórico de Jornada.
        </p>
      )}
    </div>
  );
}

function ToolLinks({ tools }: { tools: typeof publicTools }) {
  return (
    <ul className={styles.tools}>
      {tools.map(({ href, title, description, icon: Icon }) => {
        const descriptionId = `dashboard-tool${href.replaceAll("/", "-")}-description`;
        return (
          <li key={href}>
            <Link href={href} className={styles.tool} aria-label={title} aria-describedby={descriptionId}>
              <Icon className={styles.icon} aria-hidden="true" />
              <span>
                <strong>{title}</strong>
                <span id={descriptionId} className={styles.description}>
                  {description}
                  {href === "/escala" && <span className="block font-semibold">Acesso restrito</span>}
                </span>
              </span>
              <ArrowUpRight className={styles.arrow} aria-hidden="true" />
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
