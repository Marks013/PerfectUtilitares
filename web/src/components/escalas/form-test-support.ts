import { useRef } from "react";

// The form library keeps its state in its own copy of React, which the interaction harnesses that replace React's primitives
// cannot reach. This stand-in keeps the fields between their manual renders; the browser suite drives the real library.
type Values = Record<string, unknown>;

export function useForm({ defaultValues }: { defaultValues: Values }) {
  const values = useRef({ ...defaultValues });
  const setValue = (name: string, value: unknown) => { values.current = { ...values.current, [name]: value }; };
  return {
    control: values,
    setValue,
    getValues: (name: string) => values.current[name],
    reset: () => { values.current = { ...defaultValues }; },
    register: (name: string) => ({ name, ref: (_element?: unknown) => {}, onChange: (event: { target: { value: string } }) => setValue(name, event.target.value) }),
    handleSubmit: (valid: (input: Values) => unknown) => (event: { preventDefault: () => void }) => {
      event.preventDefault();
      return valid(values.current);
    },
  };
}

export function useWatch({ control, name }: { control: { current: Values }; name: string[] }) {
  return name.map(field => control.current[field]);
}
