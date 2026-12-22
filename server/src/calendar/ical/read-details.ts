import { mailAddress } from "../participants";
import { utcString, localToUtc } from "../tz";
import type { JSEvent, Participant } from "../types";
import { prop, props, splitText, unescapeText, type Component } from "./syntax";

/** Schemes a link from someone else's calendar may use: these end up as clickable links. */
const SAFE_LINK = /^(https?|ftp|mailto|tel|sip|sips):/i;

const PRIVACY: Record<string, string> = {
  PUBLIC: "public",
  PRIVATE: "private",
  CONFIDENTIAL: "secret",
};

/** Meeting links that providers write into properties of their own. */
const MEETING_PROPS = ["X-GOOGLE-CONFERENCE", "X-MICROSOFT-SKYPETEAMSMEETINGURL"];

function readPlaces(c: Component, event: JSEvent): void {
  const location = unescapeText(prop(c, "LOCATION")?.value ?? "").trim();
  const virtual: Record<string, Record<string, unknown>> = {};
  const addVirtual = (uri: string, extra: Record<string, unknown> = {}) => {
    if (!SAFE_LINK.test(uri) || Object.values(virtual).some((v) => v.uri === uri)) return;
    virtual[`v${Object.keys(virtual).length + 1}`] = { "@type": "VirtualLocation", uri, ...extra };
  };
  for (const p of props(c, "CONFERENCE")) {
    const features = (p.params.FEATURE ?? "").toLowerCase().split(",").filter(Boolean);
    addVirtual(p.value.trim(), {
      ...(p.params.LABEL ? { name: p.params.LABEL } : {}),
      ...(features.length ? { features: Object.fromEntries(features.map((f) => [f, true])) } : {}),
    });
  }
  for (const name of MEETING_PROPS) {
    const p = prop(c, name);
    if (p) addVirtual(p.value.trim());
  }
  if (/^https?:\/\/\S+$/i.test(location)) addVirtual(location);
  const geo = /^(-?[\d.]+);(-?[\d.]+)$/.exec(prop(c, "GEO")?.value.trim() ?? "");
  if (location || geo) {
    event.locations = {
      l1: {
        "@type": "Location",
        ...(location ? { name: location } : {}),
        ...(geo ? { coordinates: `geo:${geo[1]},${geo[2]}` } : {}),
      },
    };
  }
  if (Object.keys(virtual).length > 0) event.virtualLocations = virtual;
}

function readAlerts(c: Component, event: JSEvent): void {
  const alerts: Record<string, unknown> = {};
  for (const alarm of c.children) {
    const trigger = alarm.name === "VALARM" ? prop(alarm, "TRIGGER") : undefined;
    if (!trigger) continue;
    const value = trigger.value.trim();
    const absolute = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
    if (!absolute && !/^[+-]?P/.test(value)) continue;
    alerts[`a${Object.keys(alerts).length + 1}`] = {
      "@type": "Alert",
      action: prop(alarm, "ACTION")?.value.trim().toUpperCase() === "EMAIL" ? "email" : "display",
      trigger: absolute
        ? {
            "@type": "AbsoluteTrigger",
            when: utcString(
              localToUtc(
                `${absolute[1]}-${absolute[2]}-${absolute[3]}T${absolute[4]}:${absolute[5]}:${absolute[6]}`,
                null,
              ),
            ),
          }
        : {
            "@type": "OffsetTrigger",
            offset: value.replace(/^\+/, ""),
            relativeTo: trigger.params.RELATED?.toUpperCase() === "END" ? "end" : "start",
          },
    };
  }
  if (Object.keys(alerts).length > 0) event.alerts = alerts;
}

function readLinks(c: Component, event: JSEvent): void {
  const links: Record<string, unknown> = {};
  const add = (href: string, extra: Record<string, unknown>) => {
    if (SAFE_LINK.test(href)) {
      links[`k${Object.keys(links).length + 1}`] = { "@type": "Link", href, ...extra };
    }
  };
  const url = prop(c, "URL");
  if (url) add(url.value.trim(), { rel: "describedby" });
  for (const p of props(c, "ATTACH")) {
    if (p.params.VALUE?.toUpperCase() === "BINARY") continue;
    add(p.value.trim(), {
      rel: "enclosure",
      ...(p.params.FMTTYPE ? { contentType: p.params.FMTTYPE } : {}),
      ...(p.params.FILENAME ? { title: p.params.FILENAME } : {}),
    });
  }
  if (Object.keys(links).length > 0) event.links = links;
}

/** Everything about an event except its times and people. */
export function readDetails(c: Component, event: JSEvent): void {
  event.title = unescapeText(prop(c, "SUMMARY")?.value ?? "");
  const description = unescapeText(prop(c, "DESCRIPTION")?.value ?? "");
  if (description) event.description = description;
  const status = prop(c, "STATUS")?.value.trim().toLowerCase();
  event.status = status === "tentative" || status === "cancelled" ? status : "confirmed";
  event.sequence = Math.max(0, Math.trunc(Number(prop(c, "SEQUENCE")?.value) || 0));
  if (prop(c, "TRANSP")?.value.trim().toUpperCase() === "TRANSPARENT")
    event.freeBusyStatus = "free";
  const privacy = PRIVACY[prop(c, "CLASS")?.value.trim().toUpperCase() ?? ""];
  if (privacy && privacy !== "public") event.privacy = privacy;
  const color = prop(c, "COLOR")?.value.trim();
  if (color && /^[a-z]{3,30}$/i.test(color)) event.color = color.toLowerCase();
  const keywords = props(c, "CATEGORIES").flatMap((p) => splitText(p.value));
  if (keywords.length) event.keywords = Object.fromEntries(keywords.map((k) => [k, true]));
  readPlaces(c, event);
  readLinks(c, event);
  readAlerts(c, event);
}

const KIND: Record<string, string> = {
  INDIVIDUAL: "individual",
  GROUP: "group",
  RESOURCE: "resource",
  ROOM: "location",
};

const ROLES: Record<string, Record<string, boolean>> = {
  CHAIR: { attendee: true, chair: true },
  "OPT-PARTICIPANT": { attendee: true, optional: true },
  "NON-PARTICIPANT": { informational: true },
};

/** ORGANIZER and ATTENDEE. The organizer is always in the map, with the `owner` role. */
export function readParticipants(c: Component, event: JSEvent): void {
  const participants: Record<string, Participant> = {};
  const byAddress = new Map<string, Participant>();
  const comment = unescapeText(prop(c, "COMMENT")?.value ?? "").trim();
  const attendees = props(c, "ATTENDEE");
  for (const p of attendees) {
    const address = mailAddress(p.value);
    if (!address || byAddress.has(address)) continue;
    const status = (p.params.PARTSTAT ?? "NEEDS-ACTION").toLowerCase();
    const participant: Participant = {
      "@type": "Participant",
      ...(p.params.CN ? { name: p.params.CN } : {}),
      email: address,
      calendarAddress: `mailto:${address}`,
      kind: KIND[p.params.CUTYPE?.toUpperCase() ?? ""] ?? "individual",
      roles: { ...(ROLES[p.params.ROLE?.toUpperCase() ?? ""] ?? { attendee: true }) },
      participationStatus: status,
      expectReply: p.params.RSVP?.toUpperCase() === "TRUE",
      // A reply names one attendee, and its comment is theirs.
      ...(comment && attendees.length === 1 ? { participationComment: comment } : {}),
    };
    byAddress.set(address, participant);
    participants[`p${byAddress.size}`] = participant;
  }
  const organizer = prop(c, "ORGANIZER");
  const address = organizer ? mailAddress(organizer.value) : null;
  if (organizer && address) {
    event.organizerCalendarAddress = `mailto:${address}`;
    const known = byAddress.get(address);
    if (known) {
      known.roles = { ...known.roles, owner: true };
      if (!known.name && organizer.params.CN) known.name = organizer.params.CN;
    } else {
      participants.p0 = {
        "@type": "Participant",
        ...(organizer.params.CN ? { name: organizer.params.CN } : {}),
        email: address,
        calendarAddress: `mailto:${address}`,
        kind: "individual",
        roles: { owner: true },
        participationStatus: "accepted",
        expectReply: false,
      };
    }
  }
  if (Object.keys(participants).length > 0) event.participants = participants;
}
