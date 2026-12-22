import { describe, expect, it } from "vitest";
import { senderAuth } from "../../src/calendar/auth-results";

const auth = (from: string, ...values: string[]) =>
  senderAuth(
    values.map((value) => ({ key: "authentication-results", value })),
    from,
  );

describe("senderAuth", () => {
  it("trusts DMARC, or DKIM or SPF of the From domain", () => {
    const from = "olga@example.org";
    expect(auth(from, "mx.cloudflare.net; dmarc=pass header.from=example.org").aligned).toBe(true);
    expect(auth(from, "mx.cloudflare.net; dkim=pass header.d=mail.example.org").aligned).toBe(true);
    expect(auth(from, "mx.cloudflare.net; spf=pass smtp.mailfrom=b@example.org").aligned).toBe(
      true,
    );
    expect(auth(from, "mx.cloudflare.net; dkim=pass header.d=example.net").aligned).toBe(false);
    expect(auth(from, "mx.cloudflare.net; dkim=fail header.d=example.org").aligned).toBe(false);
    expect(auth(from, "mx.cloudflare.net; dmarc=pass header.from=evil.net").aligned).toBe(false);
    expect(auth(from, "mx.cloudflare.net; spf=pass smtp.mailfrom=b@notexample.org").aligned).toBe(
      false,
    );
  });

  it("reports every DKIM domain that passed", () => {
    expect(
      auth(
        "olga@school.example",
        "mx.cloudflare.net; dkim=pass header.d=school-example.20230601.gappssmtp.com; dkim=pass header.d=google.com; dkim=fail header.d=x.org",
      ),
    ).toEqual({
      aligned: false,
      dkimDomains: ["school-example.20230601.gappssmtp.com", "google.com"],
    });
  });

  it("reads only the first field, and only Cloudflare's", () => {
    const pass = "mx.cloudflare.net; dmarc=pass header.from=example.org";
    const from = "olga@example.org";
    expect(auth(from, "mx.cloudflare.net; dmarc=fail header.from=example.org", pass).aligned).toBe(
      false,
    );
    expect(auth(from, "mx.evil.net; dmarc=pass header.from=example.org", pass).aligned).toBe(false);
    expect(auth(from).aligned).toBe(false);
  });

  it("is not fooled by comments", () => {
    expect(
      auth(
        "olga@example.org",
        "mx.cloudflare.net; spf=none (helo; dmarc=pass header.from=example.org)",
      ).aligned,
    ).toBe(false);
  });
});
