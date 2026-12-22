import { applyPatch } from "./json";
import type { JSEvent } from "./types";

/** Properties that belong to the series, never to one date of it. */
const SERIES_ONLY = ["recurrenceRule", "recurrenceOverrides", "excludedRecurrenceRule"];

export function isExcluded(override: Record<string, unknown> | undefined): boolean {
  return override?.excluded === true;
}

/** One date of a series as a standalone event: the series with the date's override applied. */
export function occurrence(series: JSEvent, recurrenceId: string): JSEvent {
  const base: JSEvent = { ...series, start: recurrenceId };
  for (const k of SERIES_ONLY) delete base[k];
  const override = series.recurrenceOverrides?.[recurrenceId];
  const one = override && !isExcluded(override) ? (applyPatch(base, override) ?? base) : base;
  one.recurrenceId = recurrenceId;
  if (series.timeZone) one.recurrenceIdTimeZone = series.timeZone;
  return one;
}
