import { useRef, useState } from "react";

// The form library keeps its state in its own copy of React, which the interaction harnesses that replace React's primitives
// cannot reach. This stand-in keeps the fields between their manual renders and, like the library, reports each change as
// state so that those harnesses render again; the browser suite drives the real library.
type Values = Record<string, unknown>;

export function useForm({ defaultValues }: { defaultValues: Values }) {
  const values = useRef({ ...defaultValues });
  const [, setVersion] = useState(0);
  const api = useRef<ReturnType<typeof formApi> | null>(null);
  api.current ??= formApi(values, defaultValues, () => setVersion(version => version + 1));
  return api.current;
}

/** Built once per mounted form, so effects that depend on its methods do not run again on each render, as with the library. */
function formApi(values: { current: Values }, defaultValues: Values, changed: () => void) {
  const setValue = (name: string, value: unknown) => {
    if (Object.is(values.current[name], value)) return;
    values.current = { ...values.current, [name]: value };
    changed();
  };
  return {
    control: values,
    setValue,
    getValues: (name: string) => values.current[name],
    reset: () => {
      values.current = { ...defaultValues };
      changed();
    },
    register: (name: string) => ({
      name,
      ref: (_element?: unknown) => {},
      onChange: (event: { target: { value: string } }) => setValue(name, event.target.value),
    }),
    handleSubmit: (valid: (input: Values) => unknown) => (event: { preventDefault: () => void }) => {
      event.preventDefault();
      return valid(values.current);
    },
  };
}

export function useWatch({ control, name }: { control: { current: Values }; name: string[] }) {
  return name.map(field => control.current[field]);
}
