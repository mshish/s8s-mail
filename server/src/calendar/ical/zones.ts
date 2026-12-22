import { isZone, localToUtc, msToLocal, offsetAt, windowsZone } from "../tz";
import { prop, type Component } from "./syntax";

/**
 * TZID to IANA zone. Google and Apple write IANA names; Outlook writes Windows names; old
 * clients write a path that ends in one ("/citadel.org/20210210_1/Europe/Berlin").
 */

/** Zones tried, in this order, when only the VTIMEZONE rules are usable. */
const COMMON = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Phoenix",
  "America/Los_Angeles",
  "America/Anchorage",
  "Pacific/Honolulu",
  "America/Halifax",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Athens",
  "Europe/Moscow",
  "Asia/Jerusalem",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Brisbane",
  "Australia/Sydney",
  "Pacific/Auckland",
];

function minutes(value: string | undefined): number | null {
  const m = /^([+-])(\d{2})(\d{2})/.exec(value ?? "");
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : null;
}

/** A zone with the same winter and summer offsets as the VTIMEZONE. */
function zoneByOffsets(tz: Component): string | null {
  const offset = (name: string) => {
    // The last observance is the one in force today.
    const c = tz.children.filter((x) => x.name === name).pop();
    return c ? minutes(prop(c, "TZOFFSETTO")?.value) : null;
  };
  const standard = offset("STANDARD") ?? offset("DAYLIGHT");
  if (standard === null) return null;
  const daylight = offset("DAYLIGHT") ?? standard;
  const january = Date.UTC(2026, 0, 15);
  const july = Date.UTC(2026, 6, 15);
  for (const zone of COMMON) {
    const a = offsetAt(january, zone) / 60_000;
    const b = offsetAt(july, zone) / 60_000;
    if (Math.min(a, b) === standard && Math.max(a, b) === daylight) return zone;
  }
  if (daylight !== standard || standard % 60 !== 0) return null;
  const hours = standard / 60;
  return hours === 0 ? "Etc/UTC" : `Etc/GMT${hours > 0 ? "-" : "+"}${Math.abs(hours)}`;
}

export class ZoneResolver {
  private readonly cache = new Map<string, string | null>();
  private readonly defined = new Map<string, Component>();

  constructor(calendar: Component) {
    for (const c of calendar.children) {
      const id = c.name === "VTIMEZONE" ? prop(c, "TZID")?.value : undefined;
      if (id) this.defined.set(id, c);
    }
  }

  /** null when the zone is unknown: the time is then kept as floating. */
  resolve(tzid: string): string | null {
    let zone = this.cache.get(tzid);
    if (zone === undefined) {
      zone = this.lookup(tzid);
      this.cache.set(tzid, zone);
    }
    return zone;
  }

  private lookup(tzid: string): string | null {
    const name = tzid.trim();
    if (isZone(name)) return name;
    const windows = windowsZone(name);
    if (windows) return windows;
    const path = name.split("/");
    for (const n of [3, 2]) {
      const tail = path.slice(-n).join("/");
      if (path.length > n && isZone(tail)) return tail;
    }
    const tz = this.defined.get(tzid);
    if (!tz) return null;
    const location = prop(tz, "X-LIC-LOCATION")?.value.trim();
    if (location && isZone(location)) return location;
    return zoneByOffsets(tz);
  }
}

// --- VTIMEZONE writing ---------------------------------------------------------------------

type Transition = { at: number; from: number; to: number };

const HOUR = 3_600_000;
const DAY = 86_400_000;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/** The offset changes of a zone in one calendar year. */
function transitions(zone: string, year: number): Transition[] {
  const out: Transition[] = [];
  const end = Date.UTC(year + 1, 0, 1);
  let at = Date.UTC(year, 0, 1);
  let offset = offsetAt(at, zone);
  while (at < end) {
    const next = Math.min(at + 7 * DAY, end);
    const now = offsetAt(next, zone);
    if (now !== offset) {
      let lo = at;
      let hi = next;
      while (hi - lo > HOUR / 4) {
        const mid = lo + Math.floor((hi - lo) / 2 / (HOUR / 4)) * (HOUR / 4);
        if (offsetAt(mid, zone) === offset) lo = mid;
        else hi = mid;
      }
      out.push({ at: hi, from: offset, to: now });
    }
    offset = now;
    at = next;
  }
  return out;
}

/** "Second Sunday of March" for a transition, seen on the clock before the change. */
function yearlyRule(t: Transition) {
  const local = new Date(t.at + t.from);
  const day = local.getUTCDate();
  const month = local.getUTCMonth();
  const daysInMonth = new Date(Date.UTC(local.getUTCFullYear(), month + 1, 0)).getUTCDate();
  const nth = day + 7 > daysInMonth ? -1 : Math.ceil(day / 7);
  return {
    key: `${month}|${nth}|${local.getUTCDay()}|${t.at + t.from - Date.UTC(local.getUTCFullYear(), month, day)}|${t.from}|${t.to}`,
    text: `FREQ=YEARLY;BYMONTH=${month + 1};BYDAY=${nth}${WEEKDAYS[local.getUTCDay()]}`,
  };
}

const basic = (local: string) => local.replace(/[-:]/g, "");

const two = (n: number) => String(n).padStart(2, "0");

function offsetText(ms: number): string {
  const total = Math.round(Math.abs(ms) / 60_000);
  return `${ms < 0 ? "-" : "+"}${two(Math.floor(total / 60))}${two(total % 60)}`;
}

/** Years of single changes written for zones whose changes follow no simple rule. */
const EXPLICIT_YEARS = 5;

const keys = (list: { key: string }[]) => list.map((r) => r.key).join();

/**
 * VTIMEZONE lines for `zone`, valid from the year of `firstLocal` on. Outlook needs them:
 * without a VTIMEZONE it reads the time in its own zone.
 */
export function vtimezone(zone: string, firstLocal: string): string[] {
  const year = new Date(localToUtc(firstLocal, zone)).getUTCFullYear();
  const lines = ["BEGIN:VTIMEZONE", `TZID:${zone}`];
  const observance = (t: Transition, standard: number, rule: string | null) => {
    const name = t.to > standard ? "DAYLIGHT" : "STANDARD";
    lines.push(
      `BEGIN:${name}`,
      `DTSTART:${basic(msToLocal(t.at + t.from))}`,
      `TZOFFSETFROM:${offsetText(t.from)}`,
      `TZOFFSETTO:${offsetText(t.to)}`,
      ...(rule ? [`RRULE:${rule}`] : []),
      `END:${name}`,
    );
  };
  const now = transitions(zone, year);
  const january = offsetAt(Date.UTC(year, 0, 1), zone);
  if (now.length === 0) {
    observance({ at: Date.UTC(1970, 0, 1) - january, from: january, to: january }, january, null);
  } else {
    const standard = Math.min(...now.flatMap((t) => [t.from, t.to]));
    const rules = now.map(yearlyRule);
    const next = transitions(zone, year + 1).map(yearlyRule);
    const later = transitions(zone, year + 3).map(yearlyRule);
    if (keys(rules) === keys(next) && keys(rules) === keys(later)) {
      // Start a year early so that dates before this year's first change are covered too.
      const before = transitions(zone, year - 1);
      const from = keys(before.map(yearlyRule)) === keys(rules) ? before : now;
      from.forEach((t, i) => observance(t, standard, rules[i]!.text));
    } else {
      for (let y = year - 1; y < year + EXPLICIT_YEARS; y++) {
        for (const t of transitions(zone, y)) observance(t, standard, null);
      }
    }
  }
  lines.push("END:VTIMEZONE");
  return lines;
}
