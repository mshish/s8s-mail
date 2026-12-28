/**
 * PUSH_HOSTS (comma-separated) names the push services this server may POST to. A client picks
 * the URL of its subscription, so without the list anyone with a mailbox could aim requests at
 * any host. Empty turns push off: nothing is sent, also not to subscriptions made before.
 */
export function pushHosts(env: { PUSH_HOSTS?: string }): Set<string> {
  return new Set(
    (env.PUSH_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h !== ""),
  );
}

/** True for an https URL on the default port of a listed host, without credentials. */
export function isPushUrlAllowed(url: string, hosts: ReadonlySet<string>): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return (
    u.protocol === "https:" &&
    u.port === "" &&
    u.username === "" &&
    u.password === "" &&
    hosts.has(u.hostname)
  );
}
