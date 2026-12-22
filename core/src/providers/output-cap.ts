export type OutputCap =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "valid"; value: number };

// Validate every supplied alias so neither an invalid value nor conflicting ceilings can be hidden by
// a fallback. Only omission permits the handler to apply its configured default.
export function readOutputCap(body: any, fields: readonly string[]): OutputCap {
  let value: number | undefined;
  for (const field of fields) {
    if (!Object.hasOwn(body ?? {}, field)) continue;
    const candidate = body[field];
    if (!Number.isSafeInteger(candidate) || candidate <= 0 || (value !== undefined && candidate !== value)) {
      return { kind: "invalid" };
    }
    value = candidate;
  }
  return value === undefined ? { kind: "missing" } : { kind: "valid", value };
}
