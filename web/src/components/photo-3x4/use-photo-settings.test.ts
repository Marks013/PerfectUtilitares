import { afterEach, describe, expect, it, vi } from "vitest";
import { usePhotoSettings } from "./use-photo-settings";

const form = vi.hoisted(() => ({ change: undefined as undefined | ((values: object) => void) }));
vi.mock("react", () => ({ useEffect: (effect: () => unknown) => void effect(), useRef: <T>(current: T) => ({ current }) }));
vi.mock("@hookform/resolvers/zod", () => ({ zodResolver: () => undefined }));
vi.mock("react-hook-form", () => ({
  useForm: () => ({
    reset: () => undefined,
    watch: (listener: (values: object) => void) => {
      form.change = listener;
      return { unsubscribe: () => undefined };
    },
  }),
}));
afterEach(() => vi.unstubAllGlobals());

describe("armazenamento do navegador bloqueado", () => {
  it("abrir a tela e mudar um ajuste não lançam erro", () => {
    const blocked = () => {
      throw new DOMException("bloqueado", "SecurityError");
    };
    vi.stubGlobal("window", { localStorage: { getItem: blocked, setItem: blocked, removeItem: blocked } });

    expect(() => usePhotoSettings("usuario")).not.toThrow();
    expect(() => form.change?.({})).not.toThrow();
  });
});
