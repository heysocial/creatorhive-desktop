import { useSyncExternalStore } from "react";
import type { AdminPage } from "./admin";

/*
  Where the person is: a workspace, a rail section, and a view inside it.
  Each workspace and section remembers its last view, the way Slack does, and
  every move is kept in a back/forward history (⌘[ and ⌘]).
*/

export type WorkspaceKey = "ch" | "hs";
export type Section = "home" | "dms" | "hub" | "learn" | "edits" | "activity" | "later" | "admin";

export type View =
  | { kind: "feed"; postId?: string; commentId?: string }
  | { kind: "today" }
  | { kind: "announcement"; id: string }
  | { kind: "events"; eventId?: string }
  | { kind: "profile"; id: string }
  | { kind: "leaderboard" }
  | { kind: "members" }
  | { kind: "channel"; id: string; threadId?: string; messageId?: string }
  | { kind: "dm"; id: string; threadId?: string; messageId?: string }
  | { kind: "dms-home" }
  | { kind: "hub"; page: "deals" | "dashboard" | "clients" | "invoices"; dealId?: string; board?: "outreach" | "campaigns" | "payment"; smart?: "due" | "awaiting" | "paid" | "retainers" }
  | { kind: "learn"; page: "courses" | "improve" | "resources" }
  | { kind: "activity"; tab?: "activity" | "threads"; filter?: "all" | "mentions" | "threads" | "reactions" }
  | { kind: "course"; id: string; lessonId?: string }
  | { kind: "resource"; id: string }
  | { kind: "improve-resource"; slug: string }
  | { kind: "script-writer"; chatId?: string }
  /** The AI Video Editor (Improve): Academy members and the team. */
  | { kind: "video-editor" }
  /** "Submit your 3 videos"; with `video`, only that video (website /library/videos?video=N). */
  | { kind: "starter-videos"; video?: number }
  /** The student's review of her edited videos (personal video editor). */
  | { kind: "video-review"; video?: number }
  /** Staff: the video editing board, with a card's panel open over it. */
  | { kind: "video-edits"; cardId?: string; filter?: "all" | "due" | "unread" }
  /** The Job board (Affiliates · Brands); an affiliate campaign opens over it as its own page. */
  | { kind: "jobs"; section?: "affiliates" | "brands" }
  | { kind: "affiliate-campaign"; id: string }
  | { kind: "threads" }
  | { kind: "mentions" }
  | { kind: "saved" }
  | { kind: "hs-people" }
  | { kind: "admin"; page: AdminPage; id?: string };

export interface Location {
  ws: WorkspaceKey;
  section: Section;
  view: View;
}

export const SECTIONS: Record<WorkspaceKey, Section[]> = {
  // Admin only shows on the rail for people the website lets in (Rail.tsx).
  // CreatorHive's Activity lives in the sidebar (Activity and Threads rows), not on the rail.
  // "Video editing" only shows for the editors (Rail.tsx); the owner has it in the website's Command Center.
  ch: ["home", "dms", "hub", "learn", "edits", "admin"],
  hs: ["home", "dms", "activity", "later"],
};

const DEFAULT_VIEW: Record<WorkspaceKey, Partial<Record<Section, View>>> = {
  ch: {
    home: { kind: "feed" },
    dms: { kind: "dms-home" },
    hub: { kind: "hub", page: "deals" },
    learn: { kind: "learn", page: "courses" },
    edits: { kind: "video-edits" },
    admin: { kind: "admin", page: "metrics" },
  },
  hs: {
    home: { kind: "threads" },
    dms: { kind: "dms-home" },
    activity: { kind: "mentions" },
    later: { kind: "saved" },
  },
};

const STORAGE_KEY = "ch.nav.v1";

interface State {
  current: Location;
  back: Location[];
  forward: Location[];
  remembered: Record<string, View>; // "ws:section" -> last view
  lastSection: Record<WorkspaceKey, Section>;
}

function initial(): State {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (saved?.current?.ws && saved?.current?.view) {
      // An open deal doesn't come back on the next launch; its page does. Nor does a jump to one message.
      // Activity's filters before the server list (comments, hub, announcements) are All now.
      const clean = (v: View): View => (v.kind === "hub" ? { ...v, dealId: undefined } : v.kind === "video-edits" ? { ...v, cardId: undefined } : v.kind === "channel" || v.kind === "dm" ? { ...v, messageId: undefined }
        : v.kind === "feed" ? { ...v, commentId: undefined }
        : v.kind === "activity" && v.filter && !["all", "mentions", "threads", "reactions"].includes(v.filter) ? { ...v, filter: undefined } : v);
      const remembered = Object.fromEntries(Object.entries(saved.remembered ?? {}).map(([k, v]) => [k, clean(v as View)]));
      // CreatorHive's rail no longer has an Activity section: what was open there opens in Home.
      const section = (ws: WorkspaceKey, s: Section) => (SECTIONS[ws].includes(s) ? s : "home");
      const current = { ...saved.current, section: section(saved.current.ws, saved.current.section), view: clean(saved.current.view) };
      const lastSection = { ch: section("ch", saved.lastSection?.ch ?? "home"), hs: section("hs", saved.lastSection?.hs ?? "home") };
      return { ...saved, current, lastSection, remembered, back: [], forward: [] };
    }
  } catch {
    // Nothing saved, or unreadable: start at Home.
  }
  return {
    current: { ws: "ch", section: "home", view: { kind: "feed" } },
    back: [],
    forward: [],
    remembered: {},
    lastSection: { ch: "home", hs: "home" },
  };
}

let state = initial();
const listeners = new Set<() => void>();

function commit(next: State) {
  state = next;
  try {
    const { current, remembered, lastSection } = next;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ current, remembered, lastSection }));
  } catch {
    // Storage unavailable: navigation still works for this session.
  }
  listeners.forEach((listener) => listener());
}

const same = (a: Location, b: Location) => JSON.stringify(a) === JSON.stringify(b);

function go(to: Location) {
  if (same(to, state.current)) return;
  commit({
    current: to,
    back: [...state.back, state.current].slice(-100),
    forward: [],
    remembered: { ...state.remembered, [`${to.ws}:${to.section}`]: to.view },
    lastSection: { ...state.lastSection, [to.ws]: to.section },
  });
}

let openGuard: ((location: Location) => boolean) | null = null;

export const nav = {
  get: () => state.current,
  /** Open a view in the current workspace and section (or the one given). */
  open(view: View, section: Section = state.current.section, ws: WorkspaceKey = state.current.ws) {
    // A place the member's plan locks opens "Part of the UGC Academy" instead (lib/access.ts installs it).
    if (openGuard?.({ ws, section, view })) return;
    go({ ws, section, view });
  },
  /** lib/access.ts: returns true (and shows the upgrade dialog) for a place the plan locks. */
  setOpenGuard(guard: ((location: Location) => boolean) | null) {
    openGuard = guard;
  },
  /** Switch rail section; lands on whatever that section showed last. */
  section(section: Section, ws: WorkspaceKey = state.current.ws) {
    if (!SECTIONS[ws].includes(section)) return;
    const view = state.remembered[`${ws}:${section}`] ?? DEFAULT_VIEW[ws][section] ?? { kind: "feed" };
    go({ ws, section, view });
  },
  workspace(ws: WorkspaceKey) {
    if (ws === state.current.ws) return;
    nav.section(state.lastSection[ws] ?? "home", ws);
  },
  back() {
    const previous = state.back.at(-1);
    if (!previous) return;
    commit({ ...state, current: previous, back: state.back.slice(0, -1), forward: [state.current, ...state.forward] });
  },
  forward() {
    const next = state.forward[0];
    if (!next) return;
    commit({ ...state, current: next, back: [...state.back, state.current], forward: state.forward.slice(1) });
  },
  canGoBack: () => state.back.length > 0,
  canGoForward: () => state.forward.length > 0,
  /** After sign-out: forget where this account was. */
  reset() {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Nothing to clear.
    }
    state = initial();
    listeners.forEach((listener) => listener());
  },
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useNav() {
  return useSyncExternalStore(subscribe, () => state);
}
