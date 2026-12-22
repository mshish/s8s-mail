import { WINDOWS_ZONES } from "./windows-zones";

/**
 * Time zone arithmetic on `Intl` (the runtime's own zone data). JSCalendar keeps wall-clock
 * times as LocalDateTime strings ("2026-12-29T16:00:00") next to an IANA zone name.
 */

export const LOCAL_DATE_TIME =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;

const DAY = 86_400_000;
/** No zone changes its offset inside a quarter of an hour, so offsets are cached per quarter. */
const QUARTER = 900_000;
const OFFSET_CACHE_MAX = 5_000;

const formatters = new Map<string, Intl.DateTimeFormat | null>();
const offsets = new Map<string, number>();
let windowsZones: Map<string, string> | undefined;

function formatter(zone: string): Intl.DateTimeFormat | null {
  let f = formatters.get(zone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      f = null;
    }
    if (formatters.size > 200) formatters.clear();
    formatters.set(zone, f);
  }
  return f;
}

/** True for an IANA zone the runtime knows. Plain offsets ("+05:00") are not zone names. */
export function isZone(zone: string): boolean {
  return /^[A-Za-z]/.test(zone) && zone.length <= 64 && formatter(zone) !== null;
}

/** The IANA zone for a Windows zone name ("Eastern Standard Time"), or null. */
export function windowsZone(name: string): string | null {
  windowsZones ??= new Map(
    WINDOWS_ZONES.split("\n").map((line) => {
      const i = line.lastIndexOf("=");
      return [line.slice(0, i).toLowerCase(), line.slice(i + 1)];
    }),
  );
  return windowsZones.get(name.trim().toLowerCase()) ?? null;
}

/** Milliseconds to add to UTC to get the wall clock of `zone` at `ms`. Unknown zones count as UTC. */
export function offsetAt(ms: number, zone: string): number {
  if (zone === "Etc/UTC" || zone === "UTC") return 0;
  const quarter = Math.floor(ms / QUARTER);
  const key = `${zone}|${quarter}`;
  const cached = offsets.get(key);
  if (cached !== undefined) return cached;
  const f = formatter(zone);
  if (!f) return 0;
  const at = quarter * QUARTER;
  const m = /^(\d+)\/(\d+)\/(\d+), (\d+):(\d+):(\d+)$/.exec(f.format(at));
  if (!m) return 0;
  const offset = Date.UTC(+m[3]!, +m[1]! - 1, +m[2]!, +m[4]!, +m[5]!, +m[6]!) - at;
  if (offsets.size > OFFSET_CACHE_MAX) offsets.clear();
  offsets.set(key, offset);
  return offset;
}

/** The fields of a LocalDateTime read as if they were UTC. */
export function localMs(local: string): number {
  return Date.parse(`${local}Z`);
}

/** Inverse of `localMs`. */
export function msToLocal(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19);
}

/**
 * The instant of a wall-clock time. Without a zone (floating) it is read as UTC. A time that
 * happens twice (autumn) is the first one, and one that is skipped (spring) uses the offset
 * from before the gap, as RFC 5545 §3.3.5 says.
 */
export function localToUtc(local: string, zone: string | null | undefined): number {
  const wall = localMs(local);
  if (!zone) return wall;
  const before = offsetAt(wall - DAY, zone);
  const after = offsetAt(wall + DAY, zone);
  if (before === after) {
    // Two changes inside two days do not happen in practice, one brief change might.
    return wall - offsetAt(wall - before, zone);
  }
  if (offsetAt(wall - before, zone) === before) return wall - before;
  if (offsetAt(wall - after, zone) === after) return wall - after;
  return wall - before;
}

export function utcToLocal(ms: number, zone: string | null | undefined): string {
  return msToLocal(zone ? ms + offsetAt(ms, zone) : ms);
}

/** "2026-12-29T21:00:00Z" */
export function utcString(ms: number): string {
  return `${msToLocal(ms)}Z`;
}
