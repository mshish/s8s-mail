import { compileFilter, QueryError } from "../../store/jmap-filter";
import { URGENCIES, type EmailPushConfig, type Urgency } from "../../store/push-types";
import type { MethodContext } from "../context";
import { MethodError } from "../errors";
import { asRecord } from "../util";
import { normalizeFilter } from "./email-query";

/**
 * What an EmailPush may say about a message. The draft wants every push encrypted; without
 * that, only opaque ids leave the server and the client fetches the rest itself.
 */
const EMAIL_PUSH_PROPERTIES: readonly string[] = ["id", "threadId"];
const CONFIG_KEYS = new Set(["filter", "properties", "urgency"]);
/** A DO statement takes 100 bound parameters, and the sender adds one of its own. */
const MAX_FILTER_PARAMS = 90;
const MAX_CONFIG_LENGTH = 64 * 1024;

/** A property value that makes the object invalid (`invalidProperties`). */
export class InvalidProperty extends Error {
  constructor(
    readonly property: string,
    description: string,
  ) {
    super(description);
    this.name = "InvalidProperty";
  }
}

function parseFilter(ctx: MethodContext, value: unknown, path: string): EmailPushConfig["filter"] {
  if (value === undefined || value === null) return null;
  try {
    const filter = normalizeFilter(ctx, value);
    if (compileFilter(filter).params.length > MAX_FILTER_PARAMS) {
      throw new InvalidProperty(path, "The filter has too many conditions");
    }
    return filter;
  } catch (err) {
    if (err instanceof MethodError || err instanceof QueryError) {
      throw new InvalidProperty(path, err.message);
    }
    throw err;
  }
}

/**
 * Validates the `emailPush` property (draft-ietf-jmap-emailpush) and returns the config of the
 * account that pushes as JSON, or null when there is none.
 */
export function parseEmailPush(
  ctx: MethodContext,
  accountId: string,
  value: unknown,
): string | null {
  if (value === null) return null;
  const map = asRecord(value);
  if (!map) throw new InvalidProperty("emailPush", "emailPush must be an object or null");
  let config: EmailPushConfig | null = null;
  for (const [id, raw] of Object.entries(map)) {
    const path = `emailPush/${id}`;
    if (id !== accountId) throw new InvalidProperty(path, "This account has no EmailPush");
    const obj = asRecord(raw);
    if (!obj) throw new InvalidProperty(path, "An EmailPushConfig must be an object");
    const unknown = Object.keys(obj).find((k) => !CONFIG_KEYS.has(k));
    if (unknown) throw new InvalidProperty(`${path}/${unknown}`, "Unknown property");
    const properties = obj.properties ?? [];
    if (!Array.isArray(properties) || properties.some((p) => !EMAIL_PUSH_PROPERTIES.includes(p))) {
      throw new InvalidProperty(
        `${path}/properties`,
        `Pushes are not encrypted, so they can only carry ${EMAIL_PUSH_PROPERTIES.join(" and ")}`,
      );
    }
    const urgency = obj.urgency ?? "normal";
    if (!(URGENCIES as readonly unknown[]).includes(urgency)) {
      throw new InvalidProperty(`${path}/urgency`, `urgency must be ${URGENCIES.join(", ")}`);
    }
    config = {
      source: asRecord(obj.filter),
      filter: parseFilter(ctx, obj.filter, `${path}/filter`),
      properties: properties as string[],
      urgency: urgency as Urgency,
    };
  }
  const text = config && JSON.stringify(config);
  if (text && text.length > MAX_CONFIG_LENGTH) {
    throw new InvalidProperty("emailPush", "emailPush is too large");
  }
  return text;
}

/** The `emailPush` property as the client set it (defaults filled in). */
export function formatEmailPush(accountId: string, stored: string | null) {
  if (stored === null) return null;
  const { source, properties, urgency } = JSON.parse(stored) as EmailPushConfig;
  return { [accountId]: { filter: source, properties, urgency } };
}
