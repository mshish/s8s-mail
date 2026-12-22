/**
 * Whether the From address of a delivered message is genuine, from the receiving server's
 * Authentication-Results (RFC 8601). Calendar mail may change a stored event only then.
 *
 * Email Routing prepends one such field with the id `mx.cloudflare.net`. A sender can write a
 * field with that id too, so only the very first one in the message counts, and none of the
 * later ones when the first is not Cloudflare's (Cloudflare's own guidance for `message.raw`).
 */

const AUTHSERV_ID = "mx.cloudflare.net";

export type SenderAuth = {
  /** DMARC passed, or DKIM or SPF passed for the From domain itself. */
  aligned: boolean;
  /** Domains with a valid DKIM signature, whether or not they match From. */
  dkimDomains: string[];
};

const NONE: SenderAuth = { aligned: false, dkimDomains: [] };

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

/** True for the same domain, or a parent or subdomain of it with at least two labels. */
function related(a: string, b: string): boolean {
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return a === b || (short.includes(".") && long.endsWith(`.${short}`));
}

/** Removes comments; they may contain `;` and text the sender chose (such as a HELO name). */
function stripComments(value: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === "\\" && depth > 0) i++;
    else if (c === "(") depth++;
    else if (c === ")" && depth > 0) depth--;
    else if (depth === 0) out += c;
  }
  return out;
}

export function senderAuth(
  headers: readonly { key: string; value: string }[],
  from: string,
): SenderAuth {
  const first = headers.find((h) => h.key.toLowerCase() === "authentication-results");
  if (!first) return NONE;
  const [id, ...results] = stripComments(first.value).split(";");
  if (id?.trim().split(/\s+/)[0]?.toLowerCase() !== AUTHSERV_ID) return NONE;

  const fromDomain = domainOf(from);
  let aligned = false;
  const dkimDomains: string[] = [];
  for (const result of results) {
    const m = /^\s*(dmarc|dkim|spf)\s*=\s*([a-z]+)/i.exec(result);
    if (!m || m[2]!.toLowerCase() !== "pass") continue;
    const value = (name: string) =>
      new RegExp(`\\s${name}\\s*=\\s*"?([^\\s";]+)`, "i").exec(result)?.[1]?.toLowerCase();
    if (/dmarc/i.test(m[1]!)) {
      const domain = value("header\\.from");
      if (!domain || related(domain, fromDomain)) aligned = true;
    } else if (/dkim/i.test(m[1]!)) {
      const domain = value("header\\.d") ?? value("header\\.i")?.replace(/^.*@/, "");
      if (!domain) continue;
      dkimDomains.push(domain);
      if (related(domain, fromDomain)) aligned = true;
    } else {
      const domain = value("smtp\\.mailfrom");
      if (domain && related(domainOf(domain), fromDomain)) aligned = true;
    }
  }
  return { aligned, dkimDomains };
}
