import { QueryClient, useQuery } from "@tanstack/react-query";
import { ch } from "./bridge";

/* The server's shapes, as the website's API routes send them. */

export type Workspace = "creatorhive" | "heysocial";

export interface Channel {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  isPrivate: boolean;
  unreadCount: number;
  mentionCount: number;
  memberCount: number;
  joined: boolean;
  lastMessageAt: string | null;
  /** CreatorHive: listed with a "Soon" tag, after every other channel (views/messages/ComingSoon.tsx). */
  comingSoon?: boolean;
  /** Coming soon and locked for this member (everyone but the owner): the locked screen, nothing loaded. */
  comingSoonLocked?: boolean;
  /** The locked screen's headline, e.g. "Coming soon by the end of November". */
  comingSoonMessage?: string | null;
  /** A brand's channel (Brand Side): its name belongs to the brand, so it's never renamed here. */
  brand?: unknown;
  /** CreatorHive (Nov 27 2026): "admins" = only owner and team may post (Scam Alert). */
  postPolicy?: "everyone" | "admins";
  /** False: no composer, the read-only footer instead. Absent (older server) = can post. */
  canPost?: boolean;
  /** The Welcome channel (slug "welcome"): its Get started card shows above the messages. */
  isWelcome?: boolean;
}

export interface Participant {
  id: string;
  name: string;
  avatarUrl: string | null;
  presence?: "online" | "away" | "offline" | string;
}

export interface Conversation {
  id: string;
  createdAt?: string;
  isGroup: boolean;
  workspace: Workspace;
  displayName: string;
  realtimeChannel: string;
  participants: Participant[];
  lastMessageId?: string | null;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  lastMessageAuthorId: string | null;
  unreadCount: number;
  /** 1:1 DMs: how far the other person has received and read (null on groups). */
  receipts?: { deliveredThrough: string | null; readThrough: string | null };
  receiptsSince?: string | null;
  other: Participant;
}

export interface SearchItem {
  id: string;
  title: string;
  subtitle: string | null;
  snippet: string | null;
  avatarUrl?: string | null;
  href: string;
  locked?: boolean;
}

export interface SearchGroup {
  type: string;
  label: string;
  items: SearchItem[];
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly data?: Record<string, unknown> | null) {
    super(code ?? `HTTP ${status}`);
  }
}

/**
 * The website's own sentence when it refused an action for going over a
 * per-member limit (429 `{ code: "rate_limited", error: "<sentence>" }`,
 * creatorhive-app lib/rate-limit.ts) — "You're sending too fast. Try again in
 * a minute." and the like — or null for any other failure. Takes an ApiError,
 * or a raw `{ status, data }` result from the bridge.
 */
export function rateLimitMessage(failure: unknown): string | null {
  const { status, data } = failure instanceof ApiError
    ? failure
    : ((failure ?? {}) as { status?: number; data?: Record<string, unknown> | null });
  if (status !== 429 || data?.code !== "rate_limited") return null;
  return typeof data.error === "string" && data.error.trim() ? data.error : null;
}

/** An admin-only channel refused a post (403 ADMINS_ONLY). */
export const ADMINS_ONLY_TEXT = "Only admins can post here.";
export function isAdminsOnly(failure: unknown) {
  return failure instanceof ApiError && failure.status === 403 && failure.data?.code === "ADMINS_ONLY";
}

/** Why a send failed, when the website said: over a limit, or a channel only admins post in. */
export function sendRefusal(failure: unknown): string | null {
  return rateLimitMessage(failure) ?? (isAdminsOnly(failure) ? ADMINS_ONLY_TEXT : null);
}

/** Fired when the server answers 403 PASSWORD_CHANGE_REQUIRED: the Create your password screen takes over. */
export const PASSWORD_REQUIRED_EVENT = "ch:password-required";

/**
 * Under 18 (creatorhive-app docs/date-of-birth.md): the server locked the
 * account and answers every request 403 UNDERAGE with its message. Every
 * window hears it (through the main process's relay) and shows the blocked
 * screen (shell/FirstSteps.tsx).
 */
export const UNDERAGE_TEXT = "You must be 18 or older to use CreatorHive. If your date of birth is wrong, contact us at info@creatorhiveacademy.com.";
export function isUnderage(failure: unknown) {
  return failure instanceof ApiError && failure.status === 403 && failure.data?.code === "UNDERAGE";
}
export function onUnderage(listener: (message: string) => void): () => void {
  return ch.app.onRelay((m) => { if (m.topic === "access" && m.action === "underage") listener(typeof m.data === "string" && m.data ? m.data : UNDERAGE_TEXT); });
}

/** A JSON call through the main process. Throws on anything but success. */
export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const result = await ch.api<T & { ok?: boolean; error?: string }>({ path, ...init });
  if (!result.ok || !result.data) {
    // Still on a temporary password: every request but a few is refused until it's changed (shell/FirstSteps.tsx).
    if (result.status === 403 && (result.data as { code?: unknown } | null)?.code === "PASSWORD_CHANGE_REQUIRED") {
      window.dispatchEvent(new Event(PASSWORD_REQUIRED_EVENT));
    }
    if (result.status === 403 && (result.data as { code?: unknown } | null)?.code === "UNDERAGE") {
      const message = (result.data as { error?: unknown }).error;
      ch.app.relay({ topic: "access", action: "underage", data: typeof message === "string" ? message : UNDERAGE_TEXT });
    }
    throw new ApiError(result.status, result.error ?? result.data?.error, result.data as Record<string, unknown> | null);
  }
  return result.data;
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      // Signed out and "not for you" are answers, not hiccups.
      retry: (count, error) => !(error instanceof ApiError && [401, 403, 404].includes(error.status)) && count < 2,
      refetchOnWindowFocus: true,
    },
  },
});

export const keys = {
  channels: (workspace: Workspace) => ["channels", workspace] as const,
  conversations: (workspace: Workspace) => ["conversations", workspace] as const,
  heySocialAccess: ["hey-social-access"] as const,
  search: (q: string) => ["search", q] as const,
};

// Only CreatorHive's list asks for coming-soon channels: this app draws their locked screen.
export const fetchChannels = async (workspace: Workspace) =>
  (await api<{ channels: Channel[] }>(`/api/channels?workspace=${workspace}${workspace === "creatorhive" ? "&comingSoon=1" : ""}`)).channels;

export function useChannels(workspace: Workspace, enabled = true) {
  return useQuery({ queryKey: keys.channels(workspace), enabled, queryFn: () => fetchChannels(workspace) });
}

/**
 * The viewer's brand and agency DMs (servers from Nov 28 2026): a brand's or Current Commerce's team writing to
 * a creator. Listed beside the DMs; opened like any DM. Older servers answer CreatorHive's DMs, filtered out here.
 */
export function useBrandConversations(enabled = true) {
  return useQuery({
    queryKey: ["conversations", "brand"],
    enabled,
    queryFn: async () => (await api<{ conversations: Conversation[] }>("/api/dms?workspace=brand")).conversations
      .filter((c) => (c.workspace as string) === "brand"),
  });
}

export function useConversations(workspace: Workspace, enabled = true) {
  return useQuery({
    queryKey: keys.conversations(workspace),
    enabled,
    queryFn: async () => (await api<{ conversations: Conversation[] }>(`/api/dms?workspace=${workspace}`)).conversations,
  });
}

/** Whether this member can open Hey Social Inc. (team and guests). */
export function useHeySocialAccess() {
  return useQuery({
    queryKey: keys.heySocialAccess,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      try {
        await api("/api/hey-social/access");
        return true;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return false;
        throw error;
      }
    },
  });
}

export function useSearch(q: string) {
  const query = q.trim();
  return useQuery({
    queryKey: keys.search(query),
    enabled: query.length >= 2,
    staleTime: 60_000,
    queryFn: async () => (await api<{ groups: SearchGroup[] }>(`/api/search?q=${encodeURIComponent(query)}`)).groups,
  });
}
