import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Página não encontrada" };

export default function NotFound() {
  return (
    <main className="grid min-h-screen place-items-center px-4 text-center">
      <div>
        <h1 className="text-xl font-black text-[color:var(--app-fg)]">Página não encontrada</h1>
        <p className="mt-2 text-sm leading-6 text-[color:var(--app-muted)]">
          O endereço pode ter mudado ou sido digitado errado.
        </p>
        <Link
          href="/"
          className="mt-5 inline-flex min-h-11 items-center justify-center rounded-xl bg-[color:var(--app-action-blue)] px-5 py-2.5 text-sm font-black text-[color:var(--app-action-text)]"
        >
          Ir para o início
        </Link>
      </div>
    </main>
  );
}
