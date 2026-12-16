import Link from "next/link";
import { UnimedAccessLogoutButton } from "@/components/unimed/unimed-access-logout-button";
import styles from "./unimed.module.css";

type UnimedModuleNavProps = {
  showManagement?: boolean;
  accessRole?: "STANDARD" | "ADMIN";
  current: "calculo" | "importar" | "configuracoes";
};

export function UnimedModuleNav({
  showManagement = false,
  accessRole,
  current,
}: UnimedModuleNavProps) {
  return (
    <header className={styles.moduleHeader}>
      <div className={styles.headerLine}>
        <strong>Unimed</strong>
        <div className={styles.session}>
          <span>{accessRole === "ADMIN" ? "Administrador" : "Acesso padrão"}</span>
          <UnimedAccessLogoutButton />
        </div>
      </div>
      <nav aria-label="Áreas do módulo Unimed" className={styles.navigation}>
        <Link href="/unimed" aria-current={current === "calculo" ? "page" : undefined}>
          Cálculo
        </Link>
        {showManagement ? (
          <>
            <Link href="/unimed/importar" aria-current={current === "importar" ? "page" : undefined}>
              Importar bases
            </Link>
            <Link href="/unimed/configuracoes" aria-current={current === "configuracoes" ? "page" : undefined}>
              Configurações
            </Link>
          </>
        ) : null}
      </nav>
    </header>
  );
}
