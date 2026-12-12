import { describe, expect, it } from "vitest";
import {
  getImageBatchCapacityError,
  MAX_JPG_TO_PDF_IMAGES,
} from "./images-to-pdf-workspace-model";

describe("limite de imagens para criar PDF", () => {
  it("aceita exatamente as imagens que cabem no limite total", () => {
    expect(getImageBatchCapacityError(19, 1)).toBeNull();
    expect(getImageBatchCapacityError(0, MAX_JPG_TO_PDF_IMAGES)).toBeNull();
  });

  it("recusa o lote inteiro quando ele excede a capacidade restante", () => {
    expect(getImageBatchCapacityError(19, 2)).toBe(
      "Cabe mais 1 imagem. Você selecionou 2.",
    );
    expect(getImageBatchCapacityError(20, 1)).toBe(
      "Você já atingiu o limite de 20 imagens.",
    );
  });
});
