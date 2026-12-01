import { LogIn, LogOut } from "lucide-react";
import Link from "next/link";
import { logoutAction } from "@/app/login/actions";
import { auth } from "@/auth";
import { ThemeToggle } from "@/components/theme-toggle";
import { AppNavigation } from "@/components/app-navigation";
import { AppNavLink } from "@/components/app-nav-link";
import { isEventsEnabled } from "@/lib/presence/feature";
import { isReajusteSalarialEnabled } from "@/lib/reajuste-salarial/feature";

const buildTimeFormat = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "America/Sao_Paulo",
});

function BuildVersion() {
  const revision = process.env.SOURCE_REVISION ?? "";
  if (!/^[a-f0-9]{40}$/.test(revision)) return null;
  const buildTime = new Date(process.env.BUILD_DATE ?? "");
  const hasBuildTime = Number.isFinite(buildTime.valueOf()) && buildTime.valueOf() > 0;
  return (
    <p className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 leading-relaxed tabular-nums">
      <span className="inline-flex items-center gap-1.5 rounded-md border border-[color:var(--app-border)] px-2 py-0.5">
        Build <code className="font-medium text-[color:var(--app-fg)]">{revision.slice(0, 12)}</code>
      </span>
      {hasBuildTime && <span><time dateTime={buildTime.toISOString()}>{buildTimeFormat.format(buildTime)}</time> (Brasília)</span>}
    </p>
  );
}

export async function AppShell({ children }: { children: React.ReactNode }) {
  const session = await auth();
  const activeSession = session?.user.status !== "ACTIVE" ? null : session;
  const navItems = [
    { href: "/fotos", label: "Fotos 3x4" },
    { href: "/pdf", label: "Manutenção de PDFs" },
    { href: "/unimed", label: "Unimed" },
    ...(isReajusteSalarialEnabled() ? [{ href: "/reajuste-salarial", label: "Reajuste" }] : []),
    { href: "/escala", label: "Escalas 5×2 · Acesso restrito" },
    ...(activeSession ? [{ href: "/conta", label: "Conta" }] : []),
    ...(activeSession?.user.role === "ADMIN"
      ? [
          ...(isEventsEnabled() ? [{ href: "/admin/presencas", label: "Eventos" }] : []),
          ...(activeSession.user.tenantId
            ? [{ href: "/admin/ferias", label: "Férias" }]
            : []),
          { href: "/admin/seo", label: "Visibilidade" },
          { href: "/admin/usuarios", label: "Usuários" },
        ]
      : []),
  ];

  const userLabel =
    activeSession?.user.name ??
    activeSession?.user.email ??
    "Acesso público";

  return (
    <div className="app-frame min-h-dvh">
      <div className="app-ambient" aria-hidden="true" />
      <header className="sticky top-0 z-30 px-3 pt-3 sm:px-5">
        <div className="app-shell-bar mx-auto max-w-7xl rounded-[1.75rem] border border-white/10 bg-[color:var(--app-shell)] px-4 py-3 shadow-[var(--app-shell-shadow)] backdrop-blur-xl sm:px-5">
          <Link href="/dashboard" className="group flex items-center gap-3">
            <span className="grid size-11 place-items-center rounded-2xl bg-[linear-gradient(135deg,var(--app-coral),var(--app-teal))] text-base font-black text-white shadow-[0_18px_40px_rgba(14,165,157,0.28)] transition-transform duration-300 group-hover:rotate-3 group-hover:scale-105">
              PU
            </span>
            <span className="min-w-0">
              <span className="block text-base font-black tracking-normal text-[color:var(--app-fg)]">
                PerfectUtilitares
              </span>
              <span className="block max-w-[13rem] truncate text-xs font-medium text-[color:var(--app-muted)]">
                {userLabel}
              </span>
            </span>
          </Link>

          <AppNavigation compact={navItems.length > 5}>
          <nav aria-label="Navegação principal" className="flex max-w-full flex-wrap items-center gap-2 lg:justify-center">
            <AppNavLink href="/dashboard">Início</AppNavLink>
            <AppNavLink href="/jornada/validar">Validador de Jornada</AppNavLink>
            {navItems.map((item) => (
              <AppNavLink key={item.href} href={item.href}>{item.label}</AppNavLink>
            ))}
          </nav>
          </AppNavigation>

          <div className="flex items-center gap-2">
            <ThemeToggle />
            {activeSession ? (
              <form action={logoutAction}>
                <button
                  type="submit"
                  className="app-icon-button app-logout-button"
                  title="Sair"
                >
                  <LogOut className="size-4" aria-hidden="true" />
                  <span className="sr-only">Sair</span>
                </button>
              </form>
            ) : (
              <Link
                href="/login"
                className="app-icon-button"
                title="Entrar"
                aria-label="Entrar"
              >
                <LogIn className="size-4" aria-hidden="true" />
              </Link>
            )}
          </div>
        </div>
      </header>
      <main className="relative z-10 mx-auto max-w-7xl px-4 py-7 sm:px-6 lg:py-10">
        {children}
      </main>
      <footer className="relative z-10 mx-auto max-w-7xl px-4 pb-8 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-3 border-t border-[color:var(--app-border)] pt-5 text-xs leading-relaxed text-[color:var(--app-muted)]">
          <p>PerfectUtilitares · ferramentas online para tarefas do dia a dia.</p>
          <nav className="flex flex-wrap items-center gap-x-4 gap-y-2" aria-label="Informações legais">
            <Link href="/privacidade" className="hover:text-[color:var(--app-fg)]">
              Privacidade
            </Link>
            <Link href="/cookies" className="hover:text-[color:var(--app-fg)]">
              Cookies
            </Link>
            <Link href="/termos" className="hover:text-[color:var(--app-fg)]">
              Termos
            </Link>
            <Link href="/contato" className="hover:text-[color:var(--app-fg)]">
              Contato
            </Link>
          </nav>
          <BuildVersion />
        </div>
      </footer>
    </div>
  );
}
