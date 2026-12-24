import { POST as criacao } from "@/app/api/escalas/criacao/route";
import { POST as equipe } from "@/app/api/escalas/equipe/route";
import { POST as folgasFeriado } from "@/app/api/escalas/folgas-feriado/route";
import { POST as geracao } from "@/app/api/escalas/geracao/route";
import { POST as publicacao } from "@/app/api/escalas/publicacao/route";
import { POST as rascunho } from "@/app/api/escalas/rascunho/route";
import { POST as sincronizacao } from "@/app/api/escalas/sincronizacao/route";
import { escalaCommandUrl } from "@/lib/escalas/workspace/command-url";

const routes: Record<string, (request: Request) => Promise<Response>> = {
  "/api/escalas/criacao": criacao,
  "/api/escalas/equipe": equipe,
  "/api/escalas/folgas-feriado": folgasFeriado,
  "/api/escalas/geracao": geracao,
  "/api/escalas/publicacao": publicacao,
  "/api/escalas/rascunho": rascunho,
  "/api/escalas/sincronizacao": sincronizacao,
};

/** Entrega o pedido à rota que o navegador usaria para a ação; o que não tem ação conhecida vai para o rascunho. */
export async function postEscalaCommand(request: Request) {
  const body = await request
    .clone()
    .json()
    .catch(() => null);
  let url = "/api/escalas/rascunho";
  try {
    url = escalaCommandUrl(body?.action);
  } catch {
    // Ação inexistente: a rota do rascunho a recusa como qualquer outra faria.
  }
  return routes[url](request);
}
