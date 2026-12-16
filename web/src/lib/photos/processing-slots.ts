import { jsonError } from "@/lib/api/security";

// A batch retains more images and ZIP buffers. It uses both slots of this process.
const capacity = 2;
let occupied = 0;

export function reservePhotoProcessing(kind: "single" | "batch") {
  const units = kind === "batch" ? capacity : 1;
  if (occupied + units > capacity) {
    const response = jsonError(
      429,
      "PHOTO_PROCESSING_BUSY",
      "Há fotos sendo processadas. Aguarde alguns segundos e tente novamente.",
    );
    response.headers.set("Retry-After", "5");
    return { ok: false as const, response };
  }

  occupied += units;
  let released = false;
  return {
    ok: true as const,
    release() {
      if (released) return;
      released = true;
      occupied -= units;
    },
  };
}
