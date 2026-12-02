import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { api, queryClient } from "./api";

/*
  Events come from two places on the server: community events (/api/events,
  with RSVPs) and the coaching calendars (/api/events/calendar: Office Hours
  and coaching calls, with Zoom links and Fathom recordings). The app shows
  them as one calendar.
*/

/**
 * Fathom's summary of a past call, as /api/events/calendar sends it since Oct 2026: the purpose and up to three
 * takeaways, each a jump to its moment in the recording (creatorhive-app lib/calendar/fathom-summary.ts).
 */
export interface FathomSummary {
  purpose: string | null;
  takeaways: { label: string | null; text: string; url: string | null }[];
}

/**
 * The summary in the one shape the screen draws. The server sends the object above; plain text (older servers) is
 * its purpose; anything else is no summary, never a crash (2.0.76–2.0.77: "e.replace is not a function" in Events).
 */
export function fathomSummary(value: unknown): FathomSummary | null {
  if (typeof value === "string") return value.trim() ? { purpose: value, takeaways: [] } : null;
  if (!value || typeof value !== "object") return null;
  const raw = value as { purpose?: unknown; takeaways?: unknown };
  const purpose = typeof raw.purpose === "string" && raw.purpose.trim() ? raw.purpose : null;
  const takeaways = (Array.isArray(raw.takeaways) ? raw.takeaways : [])
    .map((item) => (item && typeof item === "object" ? item as { label?: unknown; text?: unknown; url?: unknown } : null))
    .filter((item): item is { label?: unknown; text?: unknown; url?: unknown } => Boolean(item && typeof item.text === "string" && item.text.trim()))
    .map((item) => ({
      label: typeof item.label === "string" && item.label.trim() ? item.label : null,
      text: String(item.text),
      url: typeof item.url === "string" && /^https:\/\//.test(item.url) ? item.url : null,
    }));
  return purpose || takeaways.length ? { purpose, takeaways } : null;
}

export interface CommunityEvent {
  id: string;
  source: "community" | "calendar";
  title: string;
  description: string | null;
  startsAt: string;
  endsAt: string;
  joinUrl: string | null;
  /** Community events: the meeting link as typed, for Edit. */
  locationUrl?: string | null;
  rsvpd?: boolean;
  rsvpCount?: number;
  organizer?: string | null;
  recordingUrl?: string | null;
  summary?: FathomSummary | null;
  tier?: string | null;
}

interface ApiEvent { id: string; title: string; description: string | null; locationUrl: string | null; startsAt: string; endsAt: string; rsvpd: boolean; rsvpCount: number; host?: string | null }
interface CalendarEvent { id: string; title: string; description: string | null; startsAt: string; endsAt: string; joinUrl: string | null; recordingUrl: string | null; summary: unknown; organizer: string; tier: string }

/** `live`: also refresh every minute (coaching calls every five), for a screen that stays open, such as Home's This week. */
export function useEvents({ live = false }: { live?: boolean } = {}) {
  const community = useQuery({
    queryKey: ["events", "community"],
    refetchInterval: live ? 60_000 : false,
    queryFn: async () => (await api<{ events: ApiEvent[] }>("/api/events?scope=all")).events,
  });
  // A failure stays a failure (not an empty list), so Events can say coaching calls are unavailable, as the website does.
  const calendar = useQuery({
    queryKey: ["events", "calendar"],
    retry: false,
    refetchInterval: live ? 5 * 60_000 : false,
    queryFn: async () => (await api<{ events: CalendarEvent[] }>("/api/events/calendar")).events,
  });
  const all = useMemo<CommunityEvent[]>(() => [
    ...(community.data ?? []).map((e) => ({
      id: e.id, source: "community" as const, title: e.title, description: e.description, startsAt: e.startsAt, endsAt: e.endsAt,
      joinUrl: normalizeMeetingUrl(e.locationUrl), locationUrl: e.locationUrl, rsvpd: e.rsvpd, rsvpCount: e.rsvpCount, organizer: e.host ?? null,
    })),
    ...(calendar.data ?? []).map((e) => ({
      id: `cal:${e.id}`, source: "calendar" as const, title: e.title, description: e.description, startsAt: e.startsAt, endsAt: e.endsAt,
      joinUrl: e.joinUrl, organizer: e.organizer, recordingUrl: e.recordingUrl, summary: fathomSummary(e.summary), tier: e.tier,
    })),
  ].sort((a, b) => a.startsAt.localeCompare(b.startsAt)), [community.data, calendar.data]);
  return { all, isLoading: community.isLoading, isError: community.isError && calendar.isError, calendarUnavailable: calendar.isError };
}

/**
  An event's meeting link as something that opens, or null: the website's
  lib/events/meeting-url.ts. "zoom.us/j/123" gets https://, and anything that
  still isn't an http(s) address is dropped.
*/
export function normalizeMeetingUrl(raw: string | null | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (!url.hostname.includes(".")) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Going / not going. Shows the change at once, then the server's count; put back if the server says no. */
export async function toggleRsvp(event: CommunityEvent) {
  const key = ["events", "community"];
  const patch = (fields: Partial<ApiEvent>) => queryClient.setQueryData<ApiEvent[]>(key, (list) => list?.map((e) => (e.id === event.id ? { ...e, ...fields } : e)));
  const before = queryClient.getQueryData<ApiEvent[]>(key)?.find((e) => e.id === event.id);
  if (before) patch({ rsvpd: !before.rsvpd, rsvpCount: Math.max(0, before.rsvpCount + (before.rsvpd ? -1 : 1)) });
  try {
    const result = await api<{ rsvpd: boolean; rsvpCount: number }>(`/api/events/${event.id}/rsvp`, { method: "POST" });
    patch(result);
    return result;
  } catch (error) {
    if (before) patch({ rsvpd: before.rsvpd, rsvpCount: before.rsvpCount });
    throw error;
  }
}

const icsDate = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const icsText = (text: string) => text.replace(/\\/g, "\\\\").replace(/;/g, "\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/** An .ics file for Calendar, with the Zoom link and a 10-minute alert. */
export function eventIcs(event: CommunityEvent) {
  const description = [event.joinUrl ? `Join: ${event.joinUrl}` : "", event.description ?? ""].filter(Boolean).join("\n\n");
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//CreatorHive//Mac//EN", "BEGIN:VEVENT",
    `UID:${event.id}@creatorhive`, `DTSTAMP:${icsDate(new Date().toISOString())}`,
    `DTSTART:${icsDate(event.startsAt)}`, `DTEND:${icsDate(event.endsAt)}`,
    `SUMMARY:${icsText(event.title)}`,
    description ? `DESCRIPTION:${icsText(description)}` : "",
    event.joinUrl ? `URL:${event.joinUrl}` : "",
    event.joinUrl ? `LOCATION:${icsText(event.joinUrl)}` : "",
    "BEGIN:VALARM", "TRIGGER:-PT10M", "ACTION:DISPLAY", `DESCRIPTION:${icsText(event.title)}`, "END:VALARM",
    "END:VEVENT", "END:VCALENDAR",
  ].filter(Boolean).join("\r\n");
}

/** "Zoom", "Google Meet", ... for the join button. */
export function meetingName(url: string | null) {
  if (!url) return "meeting";
  if (/zoom\./i.test(url)) return "Zoom meeting";
  if (/meet\.google/i.test(url)) return "Google Meet";
  if (/teams\./i.test(url)) return "Teams meeting";
  return "meeting";
}
