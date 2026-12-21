import { useEffect, useState, useSyncExternalStore } from "react";
import {
  BarChart3, Bell, Bookmark, BookOpen, Briefcase, Bug, Calendar, ChevronDown, ChevronUp, Clapperboard, Ellipsis, ExternalLink, Flag, GraduationCap, Hash,
  House, LibraryBig, LifeBuoy, Lightbulb, Lock, Map, MessageCircle, PanelLeftClose, PanelLeftOpen, Shield, Sparkles, Trophy, Users, Wallet, type LucideIcon,
} from "lucide-react";
import { openUpgrade, useAreaHidden, useAreaLocked, useHubHidden, useMeAccess } from "../lib/access";
import { ch, type SessionUser } from "../lib/bridge";
import { useChannels, useConversations, useHeySocialAccess, type Channel } from "../lib/api";
import { commands } from "../lib/commands";
import { openSettings } from "../lib/links";
import { nav, useNav, type Location, type Section, type View, SECTIONS } from "../lib/nav";
import { Avatar, channelName, countLabel } from "../lib/ui";
import { useHsSidebar } from "../lib/heysocial";
import { ADMIN_LABELS, adminPages, useAdminAccess, useOpenReports, type AdminPage } from "../lib/admin";
import { useNewBugCount } from "../lib/adminBugs";
import { useSupportUnread } from "../lib/support";
import { useJobBoardAccess } from "../lib/jobs";
import { useVideoEditsBoard } from "../lib/videoEdits";

/*
  The left side, as on the website (Simon, Dec 9 2026): Home, then Community
  (Channels, Messages), Learn (Improve, Courses), Work (Creator Hub), More,
  and for admins and the team their pages at the bottom. Each heading opens
  and closes (remembered per member); the whole sidebar shrinks to icons with
  the name on hover, and shrinks by itself on Channels and Messages so the
  conversation has room. Hey Social keeps its own rail.
*/

const SECTION_META: Record<Section, { label: string; icon: LucideIcon; shortcut: string }> = {
  home: { label: "Home", icon: House, shortcut: "⌘1" },
  dms: { label: "DMs", icon: MessageCircle, shortcut: "⌘2" },
  hub: { label: "Hub", icon: Sparkles, shortcut: "⌘3" },
  learn: { label: "Learn", icon: GraduationCap, shortcut: "⌘4" },
  edits: { label: "Editing", icon: Clapperboard, shortcut: "" },
  activity: { label: "Activity", icon: Bell, shortcut: "⌘5" },
  later: { label: "Later", icon: Bookmark, shortcut: "" },
  admin: { label: "Admin", icon: Shield, shortcut: "" },
};

const ADMIN_ICONS: Record<AdminPage, LucideIcon> = {
  support: LifeBuoy, metrics: BarChart3, hubs: Wallet, roadmap: Map, moderation: Flag, bugs: Bug, courses: BookOpen,
};

const sum = (values: number[]) => values.reduce((total, n) => total + n, 0);
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* storage blocked */ } };

/* ---------- Shrunk to icons: the member's choice, and the automatic shrink on Channels and Messages ---------- */

const COLLAPSED_KEY = "ch.rail.collapsed";
let railState = { manual: read(COLLAPSED_KEY) === "1", openedHere: false };
const railListeners = new Set<() => void>();
const setRail = (next: typeof railState) => { railState = next; railListeners.forEach((listener) => listener()); };
const subscribeRail = (listener: () => void) => { railListeners.add(listener); return () => { railListeners.delete(listener); }; };

/** Channels and Messages want the room: the sidebar shrinks to icons there. */
const foldsHere = (location: Location) => location.ws === "ch" && (location.section === "dms" || location.view.kind === "channel" || location.view.kind === "dm");

/** Icons only? Hey Social's rail is always the narrow one. App.tsx sizes the window's first column from this. */
export function useRailCollapsed(): boolean {
  const { current } = useNav();
  const state = useSyncExternalStore(subscribeRail, () => railState);
  const folds = foldsHere(current);
  // Leaving Channels or Messages puts back what the member chose.
  useEffect(() => { if (!folds && railState.openedHere) setRail({ ...railState, openedHere: false }); }, [folds]);
  if (current.ws !== "ch") return true;
  return folds ? !state.openedHere : state.manual;
}

function toggleRail(collapsed: boolean) {
  if (foldsHere(nav.get())) { setRail({ ...railState, openedHere: collapsed }); return; }
  write(COLLAPSED_KEY, collapsed ? "0" : "1");
  setRail({ ...railState, manual: !collapsed });
}

export const RAIL_WIDTH = { collapsed: 76, open: 232 };

/* ---------- Which headings are open, per member ---------- */

type GroupKey = "community" | "learn" | "work" | "more" | "admin";
const OPEN_BY_DEFAULT: Record<GroupKey, boolean> = { community: true, learn: true, work: true, more: false, admin: true };

function useOpenGroups(userId: string) {
  const key = `ch.rail.groups.${userId}`;
  const [open, setOpen] = useState<Record<GroupKey, boolean>>(() => {
    try { return { ...OPEN_BY_DEFAULT, ...JSON.parse(read(key) ?? "{}") }; } catch { return OPEN_BY_DEFAULT; }
  });
  const toggle = (group: GroupKey) => setOpen((value) => {
    const next = { ...value, [group]: !value[group] };
    write(key, JSON.stringify(next));
    return next;
  });
  return { open, toggle };
}

/* ---------- The pages ---------- */

interface Entry {
  key: string;
  label: string;
  icon: LucideIcon;
  active: boolean;
  onClick: () => void;
  locked?: boolean;
  /** "Coming soon" (the Job board before it opens for this member). */
  soon?: boolean;
  /** Opens on the website. */
  external?: boolean;
  count?: number;
  dot?: boolean;
  shortcut?: string;
}

interface Group { key: GroupKey | null; heading?: string; icon?: LucideIcon; entries: Entry[] }

const LAST_CHANNEL_KEY = "ch.rail.lastChannel";
const IMPROVE_VIEWS = new Set<View["kind"]>(["script-writer", "video-editor", "improve-resource", "video-review", "starter-videos"]);
const MORE_VIEWS = new Set<View["kind"]>(["events", "members", "leaderboard", "jobs", "affiliate-campaign"]);

/** The first channel the Home sidebar lists: Welcome while the server puts it first, then A–Z. */
function firstChannel(channels: Channel[]) {
  const mine = channels.filter((c) => c.joined && !c.comingSoonLocked);
  if (channels[0]?.isWelcome && mine.includes(channels[0])) return channels[0];
  return [...mine].sort((a, b) => channelName(a.name).localeCompare(channelName(b.name)))[0];
}

function useGroups(user: SessionUser): Group[] {
  const { current } = useNav();
  const view = current.view;
  const ws = current.ws;
  const here = (section: Section) => ws === "ch" && current.section === section;
  const access = useMeAccess().data?.access;
  // A Current Commerce creator sees no Bee badges (New, Hustle, Pro, Queen/King Bee) on anyone (Sharjeel, Dec 21
  // 2026): the page is marked, and styles/app.css hides those pills, as the website does.
  const ccViewer = access?.currentCommerce === true;
  useEffect(() => {
    if (ccViewer) document.documentElement.dataset.ccViewer = "true";
    else delete document.documentElement.dataset.ccViewer;
  }, [ccViewer]);

  const conversations = useConversations("creatorhive").data ?? [];
  const channelsHidden = useAreaHidden("channels");
  const channelsLocked = useAreaLocked("channels");
  const channels = useChannels("creatorhive", !channelsLocked && !channelsHidden).data ?? [];
  const dms = sum(conversations.map((c) => c.unreadCount ?? 0));
  const mentions = sum(channels.filter((c) => !c.comingSoonLocked).map((c) => c.mentionCount ?? 0));
  const channelsUnread = channels.some((c) => !c.comingSoonLocked && c.unreadCount > 0);

  // Remember the channel last open, so Channels goes back to it.
  useEffect(() => { if (ws === "ch" && view.kind === "channel") write(LAST_CHANNEL_KEY, view.id); }, [ws, view]);
  const openChannels = () => {
    const last = channels.find((c) => c.id === read(LAST_CHANNEL_KEY) && c.joined);
    const target = last ?? firstChannel(channels);
    if (target) nav.open({ kind: "channel", id: target.id }, "home", "ch");
    else nav.open({ kind: "feed" }, "home", "ch");
  };

  // Improve: a Challenger after their 10 days has both AI tools locked, and Improve with them (the Learn sidebar's rule).
  const challenger = access?.plan === "ten_day";
  const scriptWriterLocked = useAreaLocked("scriptWriter");
  const videoEditorLocked = useAreaLocked("videoEditor");
  const improveLocked = challenger && scriptWriterLocked && videoEditorLocked;
  const hubLocked = useHubHidden();
  const eventsLocked = useAreaLocked("events");
  // The Job board: locked for 10-Day Challengers, "Part of the UGC Academy" (servers from Dec 11 2026).
  const jobsLocked = useAreaLocked("jobBoard");
  const membersLocked = useAreaLocked("members");
  const leaderboardLocked = useAreaLocked("leaderboard");
  const jobBoard = useJobBoardAccess();

  const admin = useAdminAccess().data;
  const pages = adminPages(admin);
  const reports = useOpenReports(Boolean(admin?.tabs.includes("moderation"))).data ?? 0;
  const newBugs = useNewBugCount(Boolean(admin?.tabs.includes("bugs"))).data ?? 0;
  const support = useSupportUnread(Boolean(admin?.tabs.includes("support"))).data ?? 0;
  // The video editing board: the editors only (the API answers 404 to everyone else). The owner opens it from
  // the website's Command Center → Weekend Starter video editing instead (Simon, Dec 8 2026).
  const board = useVideoEditsBoard().data;
  const edits = user.role === "owner" ? undefined : board;
  const editsWaiting = edits ? edits.counts.submitted + edits.counts.in_editing : 0;

  const homeActive = here("home") && !MORE_VIEWS.has(view.kind) && view.kind !== "channel" && view.kind !== "dm";
  const improveActive = here("learn") && ((view.kind === "learn" && view.page === "improve") || IMPROVE_VIEWS.has(view.kind));
  const coursesActive = here("learn") && !improveActive;

  const more: Entry[] = [
    { key: "events", label: "Events", icon: Calendar, active: here("home") && view.kind === "events", locked: eventsLocked, onClick: () => nav.open({ kind: "events" }, "home", "ch") },
    { key: "members", label: "Members", icon: Users, active: here("home") && view.kind === "members", locked: membersLocked, onClick: () => nav.open({ kind: "members" }, "home", "ch") },
    { key: "leaderboard", label: "Leaderboard", icon: Trophy, active: here("home") && view.kind === "leaderboard", locked: leaderboardLocked, onClick: () => nav.open({ kind: "leaderboard" }, "home", "ch") },
  ];
  // The Job board: native with its Affiliates section; an agency's creator without it keeps the website's; "Coming soon" while it's locked.
  if (jobBoard !== "none" || jobsLocked) {
    more.push({
      key: "jobs", label: "Job board", icon: Briefcase, locked: jobsLocked, soon: !jobsLocked && jobBoard === "soon", external: !jobsLocked && jobBoard === "website",
      active: here("home") && (view.kind === "jobs" || view.kind === "affiliate-campaign"),
      onClick: () => (jobBoard === "website" ? ch.app.openSite("/jobs") : nav.open({ kind: "jobs" }, "home", "ch")),
    });
  }

  const adminEntries: Entry[] = pages.map((page) => ({
    // "Courses" here is the course editor; Learn already has a Courses.
    key: `admin-${page}`, label: page === "courses" ? "Course editor" : ADMIN_LABELS[page], icon: ADMIN_ICONS[page],
    active: here("admin") && view.kind === "admin" && view.page === page,
    count: page === "moderation" ? reports : page === "bugs" ? newBugs : page === "support" ? support : 0,
    onClick: () => nav.open({ kind: "admin", page }, "admin", "ch"),
  }));
  if (edits) {
    adminEntries.push({ key: "edits", label: "Video editing", icon: Clapperboard, active: here("edits"), count: editsWaiting, onClick: () => nav.section("edits", "ch") });
  }

  const groups: Group[] = [
    { key: null, entries: [{ key: "home", label: "Home", icon: House, active: homeActive, shortcut: "⌘1", onClick: () => nav.open({ kind: "feed" }, "home", "ch") }] },
    { key: "community", heading: "Community", entries: [
      // Current Commerce's creators have no Academy channels: no row at all.
      ...(channelsHidden ? [] : [{ key: "channels", label: "Channels", icon: Hash, active: ws === "ch" && view.kind === "channel", locked: channelsLocked, count: mentions, dot: channelsUnread, onClick: openChannels }]),
      { key: "messages", label: "Messages", icon: MessageCircle, active: here("dms") || (ws === "ch" && view.kind === "dm"), count: dms, shortcut: "⌘2", onClick: () => nav.section("dms", "ch") },
    ] },
    { key: "learn", heading: "Learn", entries: [
      { key: "improve", label: "Improve", icon: Lightbulb, active: improveActive, locked: improveLocked, onClick: () => nav.open({ kind: "learn", page: "improve" }, "learn", "ch") },
      { key: "courses", label: "Courses", icon: LibraryBig, active: coursesActive, shortcut: "⌘4", onClick: () => nav.open({ kind: "learn", page: "courses" }, "learn", "ch") },
    ] },
    { key: "work", heading: "Work", entries: [
      { key: "hub", label: "Creator Hub", icon: Sparkles, active: here("hub") && !hubLocked, locked: hubLocked, shortcut: "⌘3", onClick: () => nav.section("hub", "ch") },
    ] },
    { key: "more", heading: "More", icon: Ellipsis, entries: more },
    { key: "admin", heading: "Admin", icon: Shield, entries: adminEntries },
  ];
  return groups.filter((group) => group.entries.length > 0);
}

/* ---------- Drawing ---------- */

const hint = (entry: Entry) => entry.locked ? `${entry.label} · Part of the UGC Academy` : entry.soon ? `${entry.label} · Coming soon`
  : entry.external ? `${entry.label} · Opens on the website` : entry.shortcut ? `${entry.label} (${entry.shortcut})` : entry.label;

function EntryButton({ entry, iconOnly }: { entry: Entry; iconOnly: boolean }) {
  const Icon = entry.icon;
  const count = entry.locked ? 0 : entry.count ?? 0;
  return (
    <button className={`gs-item ${entry.active ? "on" : ""} ${entry.locked || entry.soon ? "locked" : ""}`}
      aria-current={entry.active ? "page" : undefined}
      aria-label={entry.locked ? `${entry.label}, part of the UGC Academy` : count ? `${entry.label}, ${count} unread` : entry.label}
      title={iconOnly ? hint(entry) : entry.locked || entry.soon || entry.external ? hint(entry) : entry.shortcut ? `${entry.label} (${entry.shortcut})` : undefined}
      onClick={entry.locked ? openUpgrade : entry.onClick}>
      <span className="gs-ib"><Icon aria-hidden />{iconOnly && (entry.locked || entry.soon) ? <span className="rlock"><Lock /></span> : null}</span>
      <span className="gs-label">{entry.label}</span>
      {entry.soon && !iconOnly ? <span className="gs-meta">Soon</span> : null}
      {entry.external && !iconOnly ? <ExternalLink className="gs-end" aria-hidden /> : null}
      {(entry.locked || entry.soon) && !iconOnly ? <Lock className="gs-end" aria-hidden /> : null}
      {count > 0 ? <span className="badge">{countLabel(count)}</span> : entry.dot ? <span className="gs-dot" aria-hidden /> : null}
    </button>
  );
}

/** Icons only, More and Admin: one button each, their pages in a native menu. */
function GroupMenuButton({ group }: { group: Group }) {
  const Icon = group.icon ?? Ellipsis;
  const active = group.entries.some((entry) => entry.active);
  const count = sum(group.entries.map((entry) => (entry.locked ? 0 : entry.count ?? 0)));
  async function open() {
    const choice = await ch.menu.popup(group.entries.map((entry) => ({
      id: entry.key,
      label: entry.locked ? `${entry.label} 🔒` : entry.soon ? `${entry.label} · Coming soon` : entry.external ? `${entry.label} ↗` : entry.label,
      checked: entry.active || undefined,
    })));
    const entry = group.entries.find((item) => item.key === choice);
    if (!entry) return;
    if (entry.locked) openUpgrade();
    else entry.onClick();
  }
  return (
    <button className={`gs-item ${active ? "on" : ""}`} title={group.heading} aria-label={group.heading} aria-haspopup="menu" onClick={() => void open()}>
      <span className="gs-ib"><Icon aria-hidden /></span>
      <span className="gs-label">{group.heading}</span>
      {count > 0 ? <span className="badge">{countLabel(count)}</span> : null}
    </button>
  );
}

function Workspaces({ heySocial, otherUnread }: { heySocial: boolean; otherUnread: number }) {
  const { current } = useNav();
  return (
    <div className="gs-ws">
      <button className={`ws ${current.ws === "ch" ? "on" : ""}`} title="CreatorHive (⌃⌘1)" aria-label="CreatorHive" onClick={() => nav.workspace("ch")}>
        <img src="./ch-logo.svg" alt="" />
        {current.ws !== "ch" && otherUnread > 0 ? <span className="badge">{countLabel(otherUnread)}</span> : null}
      </button>
      {heySocial ? (
        <button className={`ws ${current.ws === "hs" ? "on" : ""}`} title="Hey Social Inc. (⌃⌘2)" aria-label="Hey Social Inc." onClick={() => nav.workspace("hs")}>
          <img src="./hs-logo.png" alt="" style={{ width: 25, height: 26 }} />
          {current.ws !== "hs" && otherUnread > 0 ? <span className="badge">{countLabel(otherUnread)}</span> : null}
        </button>
      ) : null}
    </div>
  );
}

async function meMenu(user: SessionUser) {
  const choice = await ch.menu.popup([
    { id: "profile", label: "View profile" },
    { id: "edit", label: "Edit profile…" },
    { id: "settings", label: "Settings…", accelerator: "CommandOrControl+," },
    { type: "separator" },
    { id: "sign-out", label: `Sign out ${user.name}` },
  ]);
  if (choice === "profile") nav.open({ kind: "profile", id: user.id }, "home", "ch");
  if (choice === "edit") openSettings("account");
  if (choice === "settings") commands.run("settings");
  if (choice === "sign-out") commands.run("sign-out");
}

/** Unread for a workspace: DMs with something new, plus channel @mentions. */
function useWorkspaceUnread(workspace: "creatorhive" | "heysocial", enabled: boolean) {
  const conversations = useConversations(workspace, enabled).data ?? [];
  const channels = useChannels(workspace, enabled).data ?? [];
  const dms = sum(conversations.map((c) => c.unreadCount ?? 0));
  const mentions = sum(channels.map((c) => c.mentionCount ?? 0));
  return { dms, total: dms + mentions };
}

function CreatorHiveRail({ user, heySocial, otherUnread }: { user: SessionUser; heySocial: boolean; otherUnread: number }) {
  const collapsed = useRailCollapsed();
  const groups = useGroups(user);
  const { open, toggle } = useOpenGroups(user.id);
  return (
    <nav className={`rail gs ${collapsed ? "gs-collapsed" : ""}`} aria-label="Workspaces and pages">
      <Workspaces heySocial={heySocial} otherUnread={otherUnread} />
      <div className="gs-scroll">
        {groups.map((group) => {
          if (collapsed) {
            return (
              <div key={group.key ?? "top"} className="gs-group">
                {group.key === "more" || group.key === "admin"
                  ? <GroupMenuButton group={group} />
                  : group.entries.map((entry) => <EntryButton key={entry.key} entry={entry} iconOnly />)}
              </div>
            );
          }
          if (!group.key) {
            return <div key="top" className="gs-group">{group.entries.map((entry) => <EntryButton key={entry.key} entry={entry} iconOnly={false} />)}</div>;
          }
          const isOpen = open[group.key];
          const groupKey = group.key;
          // A closed group still shows the page that's open, so you always see where you are.
          const shown = isOpen ? group.entries : group.entries.filter((entry) => entry.active);
          const alert = !isOpen && group.entries.some((entry) => !entry.locked && ((entry.count ?? 0) > 0 || entry.dot));
          return (
            <div key={group.key} className="gs-group">
              <button className="gs-heading" aria-expanded={isOpen} onClick={() => toggle(groupKey)}>
                <span>{group.heading}</span>
                {alert ? <span className="gs-dot" aria-label="Something new inside" /> : null}
                <ChevronDown className={`gs-chevron ${isOpen ? "" : "closed"}`} aria-hidden />
              </button>
              {shown.map((entry) => <EntryButton key={entry.key} entry={entry} iconOnly={false} />)}
            </div>
          );
        })}
      </div>
      <div className="gs-foot">
        <button className="gs-item quiet" title={collapsed ? "Expand sidebar" : undefined} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          onClick={() => toggleRail(collapsed)}>
          <span className="gs-ib">{collapsed ? <PanelLeftOpen aria-hidden /> : <PanelLeftClose aria-hidden />}</span>
          <span className="gs-label">Collapse</span>
        </button>
        <button className="gs-me" aria-label="Your account" title={collapsed ? user.name : undefined} onClick={() => void meMenu(user)}>
          <span className="gs-me-av">
            <Avatar name={user.name} src={user.image} size={34} radius="10px" seed={user.id} />
            <span className="presence" />
          </span>
          <span className="gs-me-name"><strong>{user.name}</strong><span>Your profile</span></span>
          <ChevronUp className="gs-end" aria-hidden />
        </button>
      </div>
    </nav>
  );
}

export function Rail({ user }: { user: SessionUser }) {
  const { current } = useNav();
  const heySocial = useHeySocialAccess().data === true;
  const chUnread = useWorkspaceUnread("creatorhive", true);
  const hsUnread = useWorkspaceUnread("heysocial", heySocial);
  const here = current.ws === "hs" ? hsUnread : chUnread;
  const other = current.ws === "hs" ? chUnread : hsUnread;
  const hsCounts = useHsSidebar(heySocial && current.ws === "hs").data?.counts;

  if (current.ws === "ch") return <CreatorHiveRail user={user} heySocial={heySocial} otherUnread={other.total} />;

  // Hey Social: its own rail, as before.
  return (
    <nav className="rail" aria-label="Workspaces and sections">
      <Workspaces heySocial={heySocial} otherUnread={other.total} />
      <div className="rdiv" />
      {SECTIONS.hs.map((section) => {
        const meta = SECTION_META[section];
        const Icon = meta.icon;
        const count = section === "dms" ? here.dms : section === "activity" ? hsCounts?.activity ?? 0 : 0;
        return (
          <button key={section} className={`ritem ${current.section === section ? "on" : ""}`}
            title={meta.shortcut ? `${meta.label} (${meta.shortcut})` : meta.label} onClick={() => nav.section(section)}>
            <span className="ib"><Icon /></span>
            {meta.label}
            {count > 0 ? <span className="badge">{countLabel(count)}</span> : null}
          </button>
        );
      })}
      <button className="me" aria-label="Your account" title={user.name} onClick={() => void meMenu(user)}>
        <Avatar name={user.name} src={user.image} size={34} radius="10px" seed={user.id} />
        <span className="presence" />
      </button>
    </nav>
  );
}
