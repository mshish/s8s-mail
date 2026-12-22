import type { JSEvent, Participant } from "./types";

const ADDRESS = /^[^\s@<>"',;:]+@[^\s@<>"',;:]+$/;

/** Lowercased address of a `mailto:` URI (or a bare address), or null. */
export function mailAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let address = value.trim().replace(/^mailto:/i, "");
  const query = address.indexOf("?");
  if (query >= 0) address = address.slice(0, query);
  if (address.includes("%")) {
    try {
      address = decodeURIComponent(address);
    } catch {
      return null;
    }
  }
  address = address.trim().toLowerCase();
  return ADDRESS.test(address) && address.length <= 320 ? address : null;
}

export function participantAddress(p: Participant): string | null {
  return mailAddress(p.calendarAddress) ?? mailAddress(p.email);
}

export function organizerAddress(event: JSEvent): string | null {
  return mailAddress(event.organizerCalendarAddress);
}

export function participantEntries(event: JSEvent): [string, Participant][] {
  return Object.entries(event.participants ?? {});
}

export function findParticipant(
  event: JSEvent,
  matches: (address: string) => boolean,
): { id: string; participant: Participant; address: string } | null {
  for (const [id, participant] of participantEntries(event)) {
    const address = participantAddress(participant);
    if (address && matches(address)) return { id, participant, address };
  }
  return null;
}

/** People who get invitations: everyone with an address except the organizer. */
export function guests(event: JSEvent): Map<string, Participant> {
  const organizer = organizerAddress(event);
  const out = new Map<string, Participant>();
  for (const [, p] of participantEntries(event)) {
    const address = participantAddress(p);
    if (!address || address === organizer || p.roles?.owner) continue;
    if (p.scheduleAgent === "client" || p.scheduleAgent === "none") continue;
    if (!out.has(address)) out.set(address, p);
  }
  return out;
}

/**
 * True when this account decides about the event: nobody else organizes it, or the organizer
 * is one of the account's own addresses (JMAP `isOrigin`).
 */
export function isOrigin(event: JSEvent, own: ReadonlySet<string>): boolean {
  const organizer = organizerAddress(event);
  return organizer === null || own.has(organizer);
}
