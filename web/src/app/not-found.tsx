import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Página não encontrada" };

export default function NotFound() {
  return (
    <main className="grid min-h-screen place-items-center px-4 text-center">
      <div>
        <h1 className="text-xl font-black text-app-fg">Página não encontrada</h1>
        <p className="mt-2 text-sm leading-6 text-app-muted">O endereço pode ter mudado ou sido digitado errado.</p>
        {/* A regra global `a { color: inherit }` vence as utilidades de cor; a classe do botão vence a regra. */}
        <Link href="/" className="app-button app-button-primary mt-5 inline-flex min-h-11">
          Ir para o início
        </Link>
      </div>
    </main>
  );
}
