import { jsonError } from "@/lib/api/security";
import { prisma } from "@/lib/prisma";

export function missingCover() {
  return jsonError(409, "COVER_NOT_AVAILABLE", "A foto não está mais disponível. Envie a imagem de novo ou escolha outra capa.");
}

// A chave estrangeira composta também protege a gravação se houver limpeza simultânea.
export async function checkCover(tenantId: string, id?: string) {
  if (!id) return null;
  const found = await prisma.presenceCoverPhoto.findFirst({ where: { tenantId, id }, select: { id: true } });
  return found ? null : missingCover();
}
