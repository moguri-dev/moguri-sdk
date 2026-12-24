import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";

/**
 * Checks `schema` once per retained object. Each commit projects the whole history again, so an object still equal to its private
 * checked copy passes without another schema walk; a changed one gets the full check.
 */
export function checkedOnce<T extends TSchema>(schema: T): (value: unknown) => value is Static<T> {
  const checked = new WeakMap<object, unknown>();
  return (value): value is Static<T> => {
    if (typeof value !== "object" || value === null) return false;
    const known = checked.get(value);
    if (known !== undefined && Value.Equal(known, value)) return true;
    if (!Value.Check(schema, value)) return false;
    const copy: unknown = structuredClone(value);
    if (Value.Equal(copy, value)) checked.set(value, copy);
    return true;
  };
}
