export type CalendarResponse = "accept" | "decline" | "tentative";

export type CalendarInvite = {
  method: string;
  uid: string;
  summary: string;
  start?: string;
  end?: string;
  organizer?: string;
  attendee?: string;
};

const PARTSTAT: Record<CalendarResponse, string> = {
  accept: "ACCEPTED",
  decline: "DECLINED",
  tentative: "TENTATIVE",
};

function unfold(ics: string): string[] {
  const merged: string[] = [];
  for (const raw of ics.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
    if ((raw.startsWith(" ") || raw.startsWith("\t")) && merged.length) {
      merged[merged.length - 1] += raw.slice(1);
    } else if (raw.trim()) {
      merged.push(raw);
    }
  }
  return merged;
}

function paramValue(line: string): { name: string; value: string } | null {
  const index = line.indexOf(":");
  if (index <= 0) return null;
  const name = line.slice(0, index).split(";")[0]?.trim().toUpperCase() ?? "";
  const value = line.slice(index + 1).trim();
  if (!name) return null;
  return { name, value };
}

function mailto(value: string): string {
  return value.replace(/^mailto:/i, "").trim();
}

export function calendarInviteFromIcs(ics: string): CalendarInvite | null {
  if (!ics.includes("BEGIN:VCALENDAR")) return null;
  let method = "REQUEST";
  let uid = "";
  let summary = "";
  let start = "";
  let end = "";
  let organizer = "";
  let attendee = "";
  let inEvent = false;
  for (const line of unfold(ics)) {
    const upper = line.toUpperCase();
    if (upper === "BEGIN:VEVENT") {
      inEvent = true;
      continue;
    }
    if (upper === "END:VEVENT") break;
    const field = paramValue(line);
    if (!field) continue;
    if (!inEvent && field.name === "METHOD") method = field.value.toUpperCase();
    if (!inEvent) continue;
    if (field.name === "UID") uid = field.value;
    if (field.name === "SUMMARY") summary = field.value;
    if (field.name === "DTSTART") start = field.value;
    if (field.name === "DTEND") end = field.value;
    if (field.name === "ORGANIZER") organizer = mailto(field.value);
    if (field.name === "ATTENDEE" && !attendee) attendee = mailto(field.value);
  }
  if (!uid) return null;
  return {
    method,
    uid,
    summary,
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(organizer ? { organizer } : {}),
    ...(attendee ? { attendee } : {}),
  };
}

export function isCalendarPart(contentType: string, name: string): boolean {
  const type = contentType.toLowerCase();
  const file = name.toLowerCase();
  return type.includes("text/calendar") || type.includes("application/ics") || file.endsWith(".ics");
}

function escapeText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

export function buildCalendarReply(invite: CalendarInvite, response: CalendarResponse, from: string): string {
  const attendee = from.trim();
  const lines = [
    "BEGIN:VCALENDAR",
    "PRODID:-//Nx Inbox//Calendar Reply//CN",
    "VERSION:2.0",
    "METHOD:REPLY",
    "BEGIN:VEVENT",
    `UID:${invite.uid}`,
    invite.summary ? `SUMMARY:${escapeText(invite.summary)}` : null,
    invite.start ? `DTSTART:${invite.start}` : null,
    invite.end ? `DTEND:${invite.end}` : null,
    invite.organizer ? `ORGANIZER:mailto:${invite.organizer}` : null,
    `ATTENDEE;PARTSTAT=${PARTSTAT[response]};RSVP=FALSE:mailto:${attendee}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].filter((line): line is string => line !== null);
  return `${lines.join("\r\n")}\r\n`;
}
