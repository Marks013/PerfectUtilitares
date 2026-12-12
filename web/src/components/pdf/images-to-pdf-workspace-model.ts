export const MAX_JPG_TO_PDF_IMAGES = 20;

export function getImageBatchCapacityError(
  currentCount: number,
  incomingCount: number,
) {
  const remaining = Math.max(0, MAX_JPG_TO_PDF_IMAGES - currentCount);
  if (incomingCount <= remaining) return null;
  if (remaining === 0) return "Você já atingiu o limite de 20 imagens.";
  return `Cabe mais ${remaining === 1 ? "1 imagem" : `${remaining} imagens`}. Você selecionou ${incomingCount}.`;
}
