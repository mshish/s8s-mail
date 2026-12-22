/** Small helpers for plain JSON values. */

export type Json = Record<string, unknown>;

export function isObject(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Structural equality; the order of object keys does not matter. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  }
  if (!isObject(a) || !isObject(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameJson(a[k], b[k]))
  );
}

/** A deep copy without null members: in JSCalendar a null property means "not set". */
export function withoutNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutNulls);
  if (!isObject(v)) return v;
  const out: Json = {};
  for (const [k, value] of Object.entries(v)) {
    if (value !== null && value !== undefined && k !== "__proto__") out[k] = withoutNulls(value);
  }
  return out;
}

const unescapeToken = (t: string) => t.replace(/~1/g, "/").replace(/~0/g, "~");

/**
 * Applies a PatchObject (RFC 8620 §5.3): keys are JSON Pointers without the leading slash and
 * null removes. Missing parents are created, because Bulwark patches
 * `recurrenceOverrides/<date>` on events that have no overrides yet. Returns a new object, or
 * null when a pointer leads through something that is not an object.
 */
export function applyPatch<T extends Json>(target: T, patch: Json): T | null {
  const out = structuredClone(target) as Json;
  for (const [pointer, value] of Object.entries(patch)) {
    const tokens = pointer.split("/").map(unescapeToken);
    if (tokens.includes("__proto__")) return null;
    const last = tokens.pop()!;
    let at: Json | null = out;
    for (const token of tokens) {
      const next: unknown = at[token];
      if (next === undefined || next === null) {
        if (value === null) {
          at = null; // nothing there to remove
          break;
        }
        at[token] = {};
      } else if (!isObject(next)) {
        return null;
      }
      at = at[token] as Json;
    }
    if (!at) continue;
    if (value === null) delete at[last];
    else at[last] = structuredClone(value);
  }
  return out as T;
}
