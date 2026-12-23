import { describe, expect, it } from "vitest";
import { applyFixes } from "../../scripts/webmail-fixes.mjs";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (b: Uint8Array | undefined) => new TextDecoder().decode(b);

const FILE = "_next/static/chunks/abc123def.js";
const fixes = [{ file: FILE, edits: [["clear();load()", "load();clear()"]] }];
const build = (js: string) => ({
  [FILE]: bytes(js),
  "_next/static/chunks/other.js": bytes("other()"),
  "en/index.html": bytes(`<script src="/webmail/${FILE}"></script>`),
  "en/index.txt": bytes(`["/webmail/${FILE}"]`),
  "logo.png": new Uint8Array([0, 255, 1]),
});

describe("applyFixes", () => {
  it("edits the file under a new name of the same length and updates the pages", () => {
    const before = build("a();clear();load();b()");
    const after = applyFixes(before, fixes);
    const name = Object.keys(after).find((n) => n.endsWith(".js") && !n.endsWith("other.js"))!;
    expect(name).not.toBe(FILE);
    expect(name).toHaveLength(FILE.length);
    expect(text(after[name])).toBe("a();load();clear();b()");
    expect(after[FILE]).toBeUndefined();
    expect(text(after["en/index.html"])).toBe(`<script src="/webmail/${name}"></script>`);
    expect(text(after["en/index.txt"])).toBe(`["/webmail/${name}"]`);
    expect(after["logo.png"]).toEqual(before["logo.png"]);
    expect(text(after["_next/static/chunks/other.js"])).toBe("other()");
  });

  it("stops the build when a new webmail version no longer matches", () => {
    expect(() => applyFixes(build("changed()"), fixes)).toThrow(/expected 1 match/);
    expect(() => applyFixes(build("clear();load();clear();load()"), fixes)).toThrow(/1 match/);
    const { [FILE]: _, ...missing } = build("");
    expect(() => applyFixes(missing, fixes)).toThrow(/not in this build/);
  });
});
