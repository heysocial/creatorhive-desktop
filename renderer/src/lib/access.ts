import { useQuery } from "@tanstack/react-query";
import { api, queryClient } from "./api";
import { nav, type Location } from "./nav";

/*
  The member's plan, from the website (GET /api/me/access). The server
  enforces every lock; this decides what the app offers. Today that is the
  Creator Hub: The Weekend Starter (first3) has none, so its rail item, its
  views and every Hub request wait until the plan is known and has it.

  Same query key and shape as Courses' upgrade link, so they share one fetch.
*/

export interface MeAccess {
  state: "academy" | "starter" | "starter_ended" | "guest";
  /** "ten_day": the 10-Day Portfolio Challenge (a Challenger; servers from Nov 24 2026). */
  plan?: "academy" | "starter" | "first3" | "ten_day" | "guest" | "brand" | "marketplace";
  /** The areas the plan locks: "hub" on The Weekend Starter (servers from Nov 9 2026). */
  locked: string[];
  upgradeUrl: string | null;
  /** What the UGC Academy includes, for the locked sheet (limited plans; null otherwise). Servers from Nov 12 2026. */
  academyIncludes?: string[] | null;
  /** The feed categories a limited plan reads (null: every category). */
  feedCategories?: string[] | null;
  /** It may write nowhere in the feed. */
  feedReadOnly?: boolean;
  /** In the Weekend Starter group (its buyers and the team): its tab shows. Servers from Nov 10 2026. */
  weekendGroup?: boolean;
  /** In the 10-Day Challenge group (Challengers and the team): its tab shows. Servers from Nov 24 2026. */
  tenDayGroup?: boolean;
  /** The categories it may post, comment and react in (null: every one it reads). */
  feedWritable?: string[] | null;
  /** The tab the feed opens on: "weekend_starter" on The Weekend Starter. */
  feedHome?: string | null;
  /** When The Weekend Starter's 30 days end (or ended). */
  communityEndsAt?: string | null;
  /** Who a limited plan may start a DM with (see useStarterContacts). */
  starterContacts?: StarterContact[];
  /** A Challenger's AI tools: open for their first 10 days, 1 script and 1 video a day (null for others). Servers from Nov 25 2026. */
  tenDayAi?: { open: boolean; endsAt: string | null; dailyScripts: number; dailyVideos: number } | null;
  /** The locked sheet's button: "Talk to Academy" for a Challenger; null means "Talk to our team". */
  talkLabel?: string | null;
  /** A Challenger's locked Hub: its button opens a DM with this person (Vince). Servers from Nov 27 2026. */
  hubTalk?: { label: string; userId: string; name: string } | null;
  /** A Current Commerce creator's own feed, in place of the Academy's: its one tab. Servers from Nov 27 2026. */
  ownFeed?: { key: string; label: string } | null;
  /** The team: other feeds shown as tabs after All (Current Commerce). */
  staffFeeds?: { key: string; label: string }[] | null;
  /** A Current Commerce creator (servers from Nov 27 2026). */
  currentCommerce?: boolean;
  /** Areas left out entirely rather than shown locked: "channels" for Current Commerce. */
  hidden?: string[];
  /**
   * A Marketplace Creator's CreatorHive assistant (creatorhive-app docs/creatorhive-assistant.md): the robot
   * button opens a DM with it. Null for everyone else; servers from Dec 10 2026.
   */
  assistant?: { userId: string; name: string; avatarUrl: string | null } | null;
}

/**
 * GET /api/me/access. Beside `access`, a Weekend Starter buyer's first steps
 * (creatorhive-app docs/weekend-signup.md): `mustChangePassword` (still on the
 * temporary password from the email) and `welcomePending` (the profile step).
 */
export interface MeAccessResponse {
  access: MeAccess;
  /** An agency's creator: their Job board is open (servers from Nov 27 2026: Current Commerce). */
  jobBoard?: boolean;
  /** The Job board with its Affiliates section (and Brands): the native Job board (servers from Nov 30 2026). */
  affiliateJobs?: boolean;
  /** "Job board · Coming soon": the board isn't open for this member yet. */
  jobBoardLocked?: boolean;
  /** Gender, age range or ethnicity still missing: the profile step comes back first (docs/affiliate-job-board-v2.md §4). */
  profileFieldsRequired?: boolean;
  mustChangePassword?: boolean;
  welcomePending?: boolean;
}

export const ME_ACCESS_KEY = ["me", "access"] as const;

export function useMeAccess() {
  return useQuery({
    queryKey: ME_ACCESS_KEY,
    staleTime: 300_000,
    queryFn: () => api<MeAccessResponse>("/api/me/access"),
  });
}

/** `known`: the plan has been read, or reading it failed (then everything is offered, as before). */
export function useHubAccess(): { known: boolean; open: boolean } {
  const access = useMeAccess();
  const known = access.isSuccess || access.isError;
  const locked = access.data?.access?.locked;
  return { known, open: !(Array.isArray(locked) && locked.includes("hub")) };
}

/** The Hub's data may be asked for: the plan is known and includes it. */
export function useHubReady(): boolean {
  const { known, open } = useHubAccess();
  return known && open;
}

/** The Hub is not offered: the plan is known and has no Hub (The Weekend Starter). */
export function useHubHidden(): boolean {
  const { known, open } = useHubAccess();
  return known && !open;
}

export const WEEKEND_STARTER = "weekend_starter";
/** The 10-Day Portfolio Challenge group (creatorhive-app docs/ten-day-challenge.md). */
export const TEN_DAY = "ten_day";
/** Current Commerce's feed (creatorhive-app docs/current-commerce.md). */
export const CURRENT_COMMERCE = "current_commerce";

/**
 * The feed's locks, from the website's rules (creatorhive-app lib/access.ts):
 * UGC Starter reads Wins; The Weekend Starter reads its group (writing in it
 * for its 30 days) and Wins; only the group and the team see the group. The
 * server refuses the rest anyway; this decides tabs, the composer and buttons.
 * Until the plan is read, nothing is locked (as before).
 */
export function useFeedAccess() {
  const access = useMeAccess().data?.access;
  const list = access?.feedCategories;
  const limited = Array.isArray(list);
  const group = access?.weekendGroup === true;
  const tenDayGroup = access?.tenDayGroup === true;
  // Each group's tab only for its members (and the team, whose list is null).
  // Current Commerce's feed: its creators (their list) and the team (`staffFeeds`).
  const staffFeeds = Array.isArray(access?.staffFeeds) ? access.staffFeeds : [];
  const canRead = (category: string) => (limited ? list.includes(category)
    : category === WEEKEND_STARTER ? group : category === TEN_DAY ? tenDayGroup
    : category === CURRENT_COMMERCE ? staffFeeds.some((feed) => feed.key === category) : true);
  const writable = access?.feedWritable;
  const canWrite = (category: string) => {
    if (!canRead(category)) return false;
    if (Array.isArray(writable)) return writable.includes(category);
    return access?.feedReadOnly !== true;
  };
  return {
    limited,
    group,
    tenDayGroup,
    /** A feed of their own (Current Commerce): its one tab, and no other. */
    ownFeed: access?.ownFeed ?? null,
    staffFeeds,
    canRead,
    canWrite,
    home: access?.feedHome ?? (limited ? list[0] ?? "win" : "all"),
    /** The group became read-only: its 30 days are over. */
    groupEnded: limited && group && !canWrite(WEEKEND_STARTER),
    endsAt: access?.communityEndsAt ?? null,
  };
}

/** The plan leaves this area out entirely, not even locked: Current Commerce's creators and "channels". */
export function useAreaHidden(area: string): boolean {
  const hidden = useMeAccess().data?.access?.hidden;
  return Array.isArray(hidden) && hidden.includes(area);
}

/** The plan is known and locks this area ("channels", "events", "members", "leaderboard"…). */
export function useAreaLocked(area: string): boolean {
  const locked = useMeAccess().data?.access?.locked;
  return Array.isArray(locked) && locked.includes(area);
}

/** Opens "Part of the UGC Academy" over whatever is showing (shell/Upgrade.tsx UpgradeHost listens for this). */
export function openUpgrade() {
  window.dispatchEvent(new Event("ch:upgrade"));
}

/** Someone a limited plan can start a DM with (GET /api/me/access → starterContacts). */
export interface StarterContact {
  id: string;
  name: string;
  avatarUrl: string | null;
  /** "Video editor": The Weekend Starter's contacts have one (servers from Nov 10 2026). */
  title?: string | null;
}

/**
 * Who a limited plan may start a DM with, pinned at the top of its DMs:
 * Vince on UGC Starter; Vince, Simon and Valentin on The Weekend Starter.
 * Empty for everyone else (the Academy messages anyone).
 */
export function useStarterContacts(): StarterContact[] {
  const access = useMeAccess().data?.access as (MeAccess & { starterContacts?: StarterContact[] }) | undefined;
  if (!access || access.state !== "starter") return [];
  return Array.isArray(access.starterContacts) ? access.starterContacts : [];
}

/** "Valentin · Video editor" when the contact has a title, else their name. */
export function contactLabel(contact: StarterContact): string {
  const first = contact.name.split(" ")[0] || contact.name;
  return contact.title ? `${first} · ${contact.title}` : contact.name;
}


/*
  Every way into a place (links, notifications, Activity, ⌘K, buttons) goes
  through nav.open: a place the plan locks opens "Part of the UGC Academy"
  instead of a screen that can only fail. The server refuses these anyway;
  this is so the member sees why. Hub keeps its own locked screen (HubLocked).
  Until the plan is known nothing is blocked (as before).
*/
const AREA_OF_VIEW: Partial<Record<string, string>> = {
  channel: "channels", events: "events", leaderboard: "leaderboard", members: "members",
  resource: "library", "improve-resource": "library", "video-editor": "videoEditor", "script-writer": "scriptWriter",
  // The Job board: locked for 10-Day Challengers (servers from Dec 11 2026).
  jobs: "jobBoard", "affiliate-campaign": "jobBoard",
};

export function lockedAreaOf(location: Location): string | null {
  if (location.ws !== "ch") return null;
  const view = location.view;
  if (view.kind === "learn") return view.page === "resources" ? "library" : null;
  return AREA_OF_VIEW[view.kind] ?? null;
}

function blockedByPlan(location: Location): boolean {
  const access = queryClient.getQueryData<MeAccessResponse>(ME_ACCESS_KEY)?.access;
  const locked = Array.isArray(access?.locked) ? access.locked : [];
  const area = lockedAreaOf(location);
  let blocked = area != null && locked.includes(area);
  // A course the plan doesn't open (the server marks it on the course list).
  if (!blocked && location.ws === "ch" && location.view.kind === "course") {
    const id = location.view.id;
    const courses = queryClient.getQueryData<{ id: string; slug?: string | null; locked?: boolean }[]>(["courses"]);
    blocked = Boolean(courses?.find((course) => course.id === id || course.slug === id)?.locked);
  }
  if (blocked) openUpgrade();
  return blocked;
}

nav.setOpenGuard(blockedByPlan);
