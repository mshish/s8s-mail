import assert from "node:assert/strict";
import { createHash } from "node:crypto";

// Fixes to the pinned webmail build that its own release does not have yet. The release is
// minified, so each fix is a text edit to one built file, and web/patches/ has the same change
// to the webmail's source. An edit must match exactly once: after a version bump in
// webmail.json the build stops here until the fix is dropped (released) or adapted.
//
// The edited file gets a new name. /webmail/_next/static/* is cached as immutable, so a browser
// that has the old file would never ask for a changed one under the same name.
export const FIXES = [
  {
    // web/patches/added-account.patch
    // "Add account" loaded the new account's identities and calendars into the shared stores,
    // then emptied those stores because another account was active before. Until a reload the
    // new account had no From address (Email/set refuses the empty one), no Calendar tab, and
    // the account before it was given the new one's From. Now: empty first, then load.
    file: "_next/static/chunks/26h1--2v30niz.js",
    edits: [
      [
        "let C=A.getUsername(),{identities:x,primaryIdentity:M}=tz(await A.getIdentities(),C),k=M?.email||C;ey.A&&(eB(I,k),d=null),t4(A);let T=(0,g.e)(k,r),R=a().activeAccountId;return R&&R!==T&&(ee(R),ea()),t6.set(T,A)",
        "let C=A.getUsername(),q=await A.getIdentities(),{identities:x,primaryIdentity:M}=tz(q,C),k=M?.email||C;ey.A&&(eB(I,k),d=null);let T=(0,g.e)(k,r),R=a().activeAccountId;return R&&R!==T&&(ea(),tz(q,C)),t4(A),t6.set(T,A)",
      ],
    ],
  },
];

/** Changes with the fixes, so an already extracted webmail is redone when they change. */
export const fixesId = createHash("sha256")
  .update(JSON.stringify(FIXES) + applyFixes.toString())
  .digest("hex");

const TEXT = /\.(html|txt|js|json)$/;

/** Applies the fixes to the files of the zip (name to bytes) and returns the new set. */
export function applyFixes(files, fixes = FIXES) {
  const out = { ...files };
  for (const { file, edits } of fixes) {
    assert.ok(out[file], `webmail fix: ${file} is not in this build, see webmail-fixes.mjs`);
    let text = Buffer.from(out[file]).toString("utf8");
    for (const [find, replace] of edits) {
      const matches = text.split(find).length - 1;
      assert.equal(matches, 1, `webmail fix: expected 1 match in ${file}, see webmail-fixes.mjs`);
      text = text.replace(find, () => replace);
    }
    const oldName = file.slice(file.lastIndexOf("/") + 1);
    // Same length as before: some of the pages that name it hold length-prefixed data.
    const hash = createHash("sha256").update(text).digest("hex");
    const newName = `${hash.slice(0, oldName.length - 3)}.js`;
    delete out[file];
    out[file.replace(oldName, newName)] = Buffer.from(text);
    for (const [name, bytes] of Object.entries(out)) {
      if (!TEXT.test(name)) continue;
      const content = Buffer.from(bytes).toString("utf8");
      if (content.includes(oldName)) {
        out[name] = Buffer.from(content.replaceAll(oldName, newName));
      }
    }
  }
  return out;
}
