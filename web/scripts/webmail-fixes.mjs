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
  // web/patches/browser-push.patch, this entry and the next. Bulwark leaves push out of its static
  // build, because its service worker asks a Node route for the sender and subject. Without that
  // route it shows a plain "New mail", which is what we want: register the worker, and let the
  // settings offer push.
  {
    file: "_next/static/chunks/297pp-6ny1b7l.js",
    edits: [["(n.A||navigator.serviceWorker.register(", "(navigator.serviceWorker.register("]],
  },
  {
    file: "_next/static/chunks/3mt5r-lsp0810.js",
    edits: [
      ['return!n.A&&"serviceWorker"in navigator', 'return"serviceWorker"in navigator'],
      // Our server sends an EmailPush for each new message, whatever `types` says. Asking for
      // EmailDelivery too would announce every message twice, junk included.
      ['p=["EmailDelivery"],', "p=[],"],
    ],
  },
];

/** Changes with the fixes, so an already extracted webmail is redone when they change. */
export const fixesId = createHash("sha256")
  .update(JSON.stringify(FIXES) + applyFixes.toString() + rename.toString())
  .digest("hex");

const TEXT = /\.(html|txt|js|json)$/;
const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g;

const cspHash = (text) => `sha256-${createHash("sha256").update(text).digest("base64")}`;

/**
 * Each page lists the hashes of its inline scripts in a Content-Security-Policy <meta>, and the
 * browser runs no other. Some of those scripts name the chunks, so a renamed chunk needs new hashes:
 * without them the page never gets past "Loading...".
 */
function rename(html, oldName, newName) {
  const renamed = html.replaceAll(oldName, newName);
  let out = renamed;
  const scripts = [...renamed.matchAll(INLINE_SCRIPT)].map((match) => match[1]);
  for (const [i, [, before]] of [...html.matchAll(INLINE_SCRIPT)].entries()) {
    if (before !== scripts[i]) out = out.replaceAll(cspHash(before), cspHash(scripts[i]));
  }
  return out;
}

/** Pages with an inline script that their own policy blocks. */
export function blockedPages(files) {
  return Object.entries(files)
    .filter(([name]) => name.endsWith(".html"))
    .filter(([, bytes]) => {
      const html = Buffer.from(bytes).toString("utf8");
      if (!html.includes('http-equiv="Content-Security-Policy"')) return false;
      return [...html.matchAll(INLINE_SCRIPT)].some(([, text]) => !html.includes(cspHash(text)));
    })
    .map(([name]) => name);
}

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
        out[name] = Buffer.from(rename(content, oldName, newName));
      }
    }
  }
  const [blocked] = blockedPages(out);
  assert.ok(!blocked, `webmail fix: ${blocked} would block its own inline script`);
  return out;
}
