/** `react-hook-form` reduzido para o renderizador de teste: `vi.mock("react-hook-form", () => import("@/test/mini-form"))`. */
import { reactHooks } from "./mini-react";

type Values = Record<string, unknown>;
type Store = { current: Values; external?: Values };

export function useForm({ defaultValues = {}, values }: { defaultValues?: Values; values?: Values } = {}) {
  const [store] = reactHooks.useState<Store>(() => ({ current: { ...defaultValues } }));
  const [, redraw] = reactHooks.useState(0);
  const write = (next: Values) => {
    store.current = next;
    redraw((count: number) => count + 1);
  };
  if (values && store.external !== values) {
    store.external = values;
    store.current = values;
  }
  return {
    control: store,
    register: (name: string) => ({ name, onChange: (event: { target: { value: unknown } }) => write({ ...store.current, [name]: event.target.value }) }),
    getValues: (name?: string) => (name ? store.current[name] : store.current) as never,
    setValue: (name: string, value: unknown) => write({ ...store.current, [name]: value }),
    setValues: (next: Values) => write(next),
    reset: (next: Values = defaultValues) => write({ ...next }),
    handleSubmit: (submit: (sent: Values) => unknown) => () => submit(store.current),
  };
}

export const useWatch = ({ control, name }: { control: Store; name?: string }) => (name ? control.current[name] : control.current) as never;
