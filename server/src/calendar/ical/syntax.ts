/** iCalendar (RFC 5545) text to a component tree, and back to folded lines. */

export type Property = {
  name: string;
  /** Upper-case names; a list value is joined with commas. */
  params: Record<string, string>;
  value: string;
};

export type Component = { name: string; props: Property[]; children: Component[] };

export class ICalSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ICalSyntaxError";
  }
}

const MAX_DEPTH = 6;

/** RFC 6868 parameter escapes. */
const CARET: Record<string, string> = { "^n": "\n", "^'": '"', "^^": "^" };

function parseLine(line: string): Property | null {
  const colon = line.indexOf(":");
  if (colon <= 0) return null;
  const semi = line.indexOf(";");
  // The common case has no parameters, or none with quotes.
  if (semi < 0 || semi > colon) {
    return { name: line.slice(0, colon).toUpperCase(), params: {}, value: line.slice(colon + 1) };
  }
  const params: Record<string, string> = {};
  let i = semi;
  while (line[i] === ";") {
    const eq = line.indexOf("=", i);
    if (eq < 0) return null;
    const name = line.slice(i + 1, eq).toUpperCase();
    let value = "";
    i = eq + 1;
    for (;;) {
      if (line[i] === '"') {
        const end = line.indexOf('"', i + 1);
        if (end < 0) return null;
        value += line.slice(i + 1, end);
        i = end + 1;
      } else {
        const start = i;
        while (i < line.length && line[i] !== ";" && line[i] !== ":" && line[i] !== ",") i++;
        value += line.slice(start, i);
      }
      if (line[i] !== ",") break;
      value += ",";
      i++;
    }
    params[name] = value.includes("^") ? value.replace(/\^[n'^]/g, (m) => CARET[m]!) : value;
  }
  if (line[i] !== ":") return null;
  return { name: line.slice(0, semi).toUpperCase(), params, value: line.slice(i + 1) };
}

/** Parses the first VCALENDAR of a file. Lines that are not iCalendar are skipped. */
export function parseICal(text: string): Component {
  const unfolded = text.replace(/\r?\n[ \t]/g, "");
  const stack: Component[] = [];
  let root: Component | null = null;
  for (const line of unfolded.split(/\r?\n/)) {
    if (line === "") continue;
    const p = parseLine(line);
    if (!p) continue;
    if (p.name === "BEGIN") {
      const c: Component = { name: p.value.trim().toUpperCase(), props: [], children: [] };
      const parent = stack[stack.length - 1];
      if (!parent && c.name !== "VCALENDAR") continue;
      if (stack.length >= MAX_DEPTH) throw new ICalSyntaxError("Components are nested too deeply");
      parent?.children.push(c);
      stack.push(c);
    } else if (p.name === "END") {
      const done = stack.pop();
      if (done && done.name !== p.value.trim().toUpperCase()) {
        throw new ICalSyntaxError(`END:${p.value} does not close ${done.name}`);
      }
      if (done && stack.length === 0) {
        root = done;
        break;
      }
    } else {
      stack[stack.length - 1]?.props.push(p);
    }
  }
  if (!root) throw new ICalSyntaxError("No complete VCALENDAR found");
  return root;
}

export function prop(c: Component, name: string): Property | undefined {
  return c.props.find((p) => p.name === name);
}

export function props(c: Component, name: string): Property[] {
  return c.props.filter((p) => p.name === name);
}

export function unescapeText(value: string): string {
  return value.includes("\\")
    ? value.replace(/\\([\\;,nN])/g, (_m, c: string) => (c === "n" || c === "N" ? "\n" : c))
    : value;
}

/** Splits a TEXT list on commas that are not escaped. */
export function splitText(value: string): string[] {
  return value
    .split(/(?<!\\),/)
    .map((v) => unescapeText(v).trim())
    .filter(Boolean);
}

// --- writing -----------------------------------------------------------------------------

export function escapeText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\\;,]/g, "\\$&")
    .replace(/\n/g, "\\n")
    .replace(/[^\P{Cc}\t]/gu, "");
}

function paramValue(value: string): string {
  const v = value
    .replace(/\^/g, "^^")
    .replace(/\r?\n/g, "^n")
    .replace(/"/g, "^'")
    .replace(/\p{Cc}/gu, "");
  return /[:;,]/.test(v) ? `"${v}"` : v;
}

const encoder = new TextEncoder();

/** Folds one content line at 75 octets without splitting a character. */
function fold(line: string): string {
  if (line.length <= 25 || encoder.encode(line).length <= 75) return line;
  let out = "";
  let width = 0;
  for (const ch of line) {
    const code = ch.codePointAt(0)!;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (width + size > 75) {
      out += "\r\n ";
      width = 1;
    }
    out += ch;
    width += size;
  }
  return out;
}

/** Collects content lines. `value` is written as is: escape TEXT values first. */
export class ICalWriter {
  private readonly lines: string[] = [];

  add(name: string, value: string, params: Record<string, string | null | undefined> = {}): void {
    let line = name;
    for (const [k, v] of Object.entries(params)) {
      if (v !== null && v !== undefined && v !== "") line += `;${k}=${paramValue(v)}`;
    }
    this.lines.push(fold(`${line}:${value.replace(/[\r\n]+/g, " ")}`));
  }

  text(name: string, value: unknown): void {
    if (typeof value === "string" && value !== "") this.add(name, escapeText(value));
  }

  toString(): string {
    return `${this.lines.join("\r\n")}\r\n`;
  }
}
