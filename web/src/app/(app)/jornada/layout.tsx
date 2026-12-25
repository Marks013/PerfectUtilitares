import { Providers } from "@/app/providers";
import { auth } from "@/auth";
import { JornadaNavTabs } from "@/components/jornada/app-jornada-nav";
import layoutStyles from "../../../components/jornada/layout.module.css";

export default async function JornadaLayout({ children }: { children: React.ReactNode }) {
  const session = await auth();
  const isAdmin = session?.user.status === "ACTIVE" && session.user.role === "ADMIN";

  return (
    <Providers>
      <div className={layoutStyles.module}>
        <header className={layoutStyles.moduleHeading}>
          <strong>Jornada</strong>
          {isAdmin ? <span>Administrador</span> : null}
        </header>
        {isAdmin && (
          <JornadaNavTabs
            items={[
              { href: "/jornada/validar", label: "Validar" },
              { href: "/jornada/regras", label: "Regras" },
              { href: "/jornada/codigos", label: "Códigos" },
              { href: "/jornada/historico", label: "Histórico" },
            ]}
          />
        )}
        <div className={layoutStyles.modulePage}>{children}</div>
      </div>
    </Providers>
  );
}
