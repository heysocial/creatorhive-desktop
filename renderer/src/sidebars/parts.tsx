import { useState, type ReactNode } from "react";
import { Bell, ChevronDown, Lock, MessagesSquare, SquarePen } from "lucide-react";
import { openUpgrade } from "../lib/access";
import { useActivityCounts } from "../lib/activity";
import { ch, type NativeMenuItem } from "../lib/bridge";
import { nav, useNav, type View } from "../lib/nav";
import { sitePathFor } from "../lib/sitePaths";
import { countLabel } from "../lib/ui";
import { holdUnread, markConversationUnread, MARKED_UNREAD_EVENT, refreshUnreadCounts } from "../lib/community";

/** Right-click "Mark as unread" on a channel or DM row: the whole conversation, as in Slack. */
export const MARK_UNREAD: NativeMenuItem = { id: "mark-unread", label: "Mark as unread" };

export async function markRowUnread(where: { kind: "channel" | "dm"; id: string }, heySocial = false) {
  try {
    const messageId = await markConversationUnread(where);
    if (!messageId) return;
    // The open one stays unread until it's left, as with a message's own Mark as unread, and shows its red New line.
    const open = nav.get().view;
    if ((open.kind === "channel" || open.kind === "dm") && open.id === where.id) {
      holdUnread(where);
      window.dispatchEvent(new CustomEvent(MARKED_UNREAD_EVENT, { detail: { id: where.id, messageId } }));
    }
    refreshUnreadCounts(heySocial);
  } catch {
    window.alert("Couldn't mark it as unread.");
  }
}

/* An open deal sits over its page; the page's row stays selected. */
const strip = (v: View) => (v.kind === "hub" ? { ...v, dealId: undefined } : v);
const sameView = (a: View, b: View) => JSON.stringify(strip(a)) === JSON.stringify(strip(b));

export function SidebarHead({ title, action, actionLabel = "New message" }: { title: string; action?: () => void; actionLabel?: string }) {
  return (
    <div className="sb-head">
      {title}
      {action ? (
        <button className="compose" aria-label={actionLabel} title={actionLabel} onClick={action}><SquarePen /></button>
      ) : null}
    </div>
  );
}

/** One row. Knows whether it's the open view, and offers a native right-click menu. */
export function SidebarItem({ icon, label, tag, view, count, quietCount, honeyCount = false, meta, unread = false, extraMenu = [], onMenu, locked = false }: {
  icon: ReactNode;
  label: string;
  /** Drawn right after the label (a coming-soon channel's "Soon"). */
  tag?: ReactNode;
  view: View;
  count?: number;
  quietCount?: number;
  honeyCount?: boolean;
  meta?: string;
  unread?: boolean;
  extraMenu?: NativeMenuItem[];
  onMenu?: (id: string) => void;
  /** Part of the UGC Academy on this plan: a lock, and a click opens the sheet instead. */
  locked?: boolean;
}) {
  const { current } = useNav();
  if (locked) {
    return (
      <button className="sb-item locked" aria-label={`${label}, part of the UGC Academy`} title={`${label} · Part of the UGC Academy`} onClick={openUpgrade}>
        {icon}
        <span className="label">{label}</span>
        <Lock className="sb-lock" aria-hidden />
      </button>
    );
  }
  const on = sameView(current.view, view);

  async function contextMenu() {
    const location = { ...current, view };
    const conversation = view.kind === "channel" || view.kind === "dm" ? { kind: view.kind, id: view.id } : null;
    const choice = await ch.menu.popup([
      { id: "open", label: "Open" },
      ...(conversation ? [MARK_UNREAD] : []),
      ...extraMenu,
      { type: "separator" },
      { id: "copy-link", label: "Copy link" },
    ]);
    const path = sitePathFor(location);
    if (choice === "open") nav.open(view);
    else if (choice === MARK_UNREAD.id && conversation) void markRowUnread(conversation, current.ws === "hs");
    else if (choice === "copy-link") void navigator.clipboard.writeText(`${(await ch.info()).origin}${path}`);
    else if (choice) onMenu?.(choice);
  }

  return (
    <button
      className={`sb-item ${on ? "on" : unread || count ? "unread" : ""}`}
      data-nav={JSON.stringify(view)}
      data-unread={unread || count ? "1" : undefined}
      aria-current={on ? "page" : undefined}
      onClick={() => nav.open(view)}
      onContextMenu={(event) => {
        event.preventDefault();
        void contextMenu();
      }}
    >
      {icon}
      <span className="label">{label}</span>
      {tag}
      {count ? <span className="cnt">{count > 99 ? "99+" : count}</span> : null}
      {!count && quietCount ? <span className={`cnt quiet ${honeyCount ? "honey" : ""}`}>{quietCount}</span> : null}
      {!count && !quietCount && meta ? <span className="meta">{meta}</span> : null}
    </button>
  );
}

/** A collapsible group ("Channels", "Direct messages"), remembered across launches. */
export function SidebarSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  const key = `ch.sb.closed.${id}`;
  const [closed, setClosed] = useState(() => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  const toggle = () => {
    setClosed(!closed);
    try {
      localStorage.setItem(key, closed ? "0" : "1");
    } catch {
      // Not remembered; fine.
    }
  };
  return (
    <>
      <button className={`sb-sec ${closed ? "closed" : ""}`} onClick={toggle} aria-expanded={!closed}>
        <ChevronDown />{title}
      </button>
      {closed ? null : children}
    </>
  );
}

export function Skeleton({ rows = 4 }: { rows?: number }) {
  return <>{Array.from({ length: rows }, (_, i) => <div key={i} className="sb-skel" style={{ width: `${70 - i * 9}%` }} />)}</>;
}

/**
 * CreatorHive's Activity and Threads, pinned at the top of every CreatorHive
 * sidebar the way Slack has them, each with its red count. They open in Home,
 * so the channel list stays beside them and one click goes straight back.
 */
export function ActivityRows() {
  const { current } = useNav();
  const counts = useActivityCounts();
  const open = current.ws === "ch" && current.view.kind === "activity" ? (current.view.tab === "threads" ? "threads" : "activity") : null;
  const row = (key: "activity" | "threads", label: string, icon: ReactNode, view: View) => {
    const count = counts[key];
    const on = open === key;
    return (
      <button key={key} className={`sb-item ${on ? "on" : count ? "unread" : ""}`} data-nav={JSON.stringify(view)} data-act-row={key}
        aria-current={on ? "page" : undefined} aria-label={count ? `${label}, ${count} unread` : label}
        onClick={() => nav.open(view, "home", "ch")}>
        {icon}
        <span className="label">{label}</span>
        {count ? <span className="cnt">{countLabel(count)}</span> : null}
      </button>
    );
  };
  return (
    <div className="sb-act-rows">
      {row("activity", "Activity", <Bell />, { kind: "activity" })}
      {row("threads", "Threads", <MessagesSquare />, { kind: "activity", tab: "threads" })}
    </div>
  );
}
