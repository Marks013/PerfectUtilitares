import { expect, it, vi } from "vitest";
import { queuePdfThumbnail } from "./pdf-thumbnail-render-queue";

it("limits simultaneous thumbnails and skips pages that leave the viewport while waiting", async () => {
  let cancelFirst!: () => void;
  let finishSecond!: () => void;
  const first = new Promise<void>((_, reject) => {
    cancelFirst = () => reject(new Error("Página cancelada"));
  });
  const second = new Promise<void>(resolve => {
    finishSecond = resolve;
  });
  const visible = vi.fn(async () => {});
  const hidden = vi.fn(async () => {});

  queuePdfThumbnail(() => first);
  queuePdfThumbnail(() => second);
  const removeHidden = queuePdfThumbnail(hidden);
  queuePdfThumbnail(visible);
  expect(visible).not.toHaveBeenCalled();
  removeHidden();

  cancelFirst();
  await vi.waitFor(() => expect(visible).toHaveBeenCalledOnce());
  finishSecond();
  expect(hidden).not.toHaveBeenCalled();
});
