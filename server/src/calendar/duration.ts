/** JSCalendar durations ("P1DT2H"): days and weeks are nominal, the time part is exact. */
export type Duration = { days: number; seconds: number };

const DURATION =
  /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.\d+)?S)?)?$/;

/** Parses an unsigned or signed duration; null when it is not one. The sign applies to both parts. */
export function parseDuration(value: unknown): Duration | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const m = DURATION.exec(value);
  if (!m || /[PT]$/.test(value)) return null;
  const sign = m[1] === "-" ? -1 : 1;
  const n = (i: number) => Number(m[i] ?? 0);
  return {
    days: sign * (n(2) * 7 + n(3)) || 0,
    seconds: sign * (n(4) * 3600 + n(5) * 60 + n(6)) || 0,
  };
}

export function formatDuration({ days, seconds }: Duration): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const time = `${h ? `${h}H` : ""}${m ? `${m}M` : ""}${s ? `${s}S` : ""}`;
  const date = days ? `${days}D` : "";
  if (!date && !time) return "PT0S";
  return `P${date}${time ? `T${time}` : ""}`;
}
