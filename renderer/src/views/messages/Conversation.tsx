import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Bell, BellOff, ExternalLink, Hash, Info, Lock, Pin, SquareArrowOutUpRight, Star, Upload, Users, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { ch, type SessionUser } from "../../lib/bridge";
import { ADMINS_ONLY_TEXT, api, ApiError, fetchChannels, keys, queryClient, rateLimitMessage, useChannels, useBrandConversations, useConversations, type Conversation as Convo, type Workspace } from "../../lib/api";
import {
  addMessage, retryVideoSend, sendVideoJobs, uploadVideo, watchVideos, deleteMessage, editMessage, flatten, isUnreadHeld, markRead, markUnread, MARKED_UNREAD_EVENT, messageKeys, refreshUnreadCounts, releaseUnread, removeMessage, sendMessage, toggleReaction, patchMessage, useChannelMentionMembers, useHsMembers, useMentionMembers, useMessages, useReplies,
  type Author, type Message, type Thread,
} from "../../lib/community";
import { dayLabel } from "../../lib/format";
import { typingLine, typingSignal, useLiveThread } from "../../lib/live";
import { nav } from "../../lib/nav";
import { sitePathFor } from "../../lib/sitePaths";
import { Avatar, channelName } from "../../lib/ui";
import { Composer, type ChannelCandidate, type ComposerHandle, type ComposerSend, type MentionCandidate } from "./Composer";
import { GetStartedCard } from "./Welcome";
import { MessageRow, type RowActions } from "./MessageRow";
import { EMPTY_EDIT } from "./MessageEditor";
import { RichText } from "../../lib/html";
import { HS_KEY, huddleFor, setPrefs, toggleSaved, useHsSidebar, useHuddles } from "../../lib/heysocial";
import { HuddleButton } from "../heysocial/Huddle";
import { ChannelMembers } from "./ChannelMembers";
import { ComingSoonOwnerBar, SoonTag } from "./ComingSoon";
import { StudentLabel, StudentStrip } from "../edits/StudentStrip";

const GROUP_GAP_MS = 5 * 60_000;

function grouped(previous: Message | undefined, message: Message) {
  if (!previous) return false;
  if (previous.author.id !== message.author.id) return false;
  if (new Date(previous.createdAt).toDateString() !== new Date(message.createdAt).toDateString()) return false;
  return new Date(message.createdAt).getTime() - new Date(previous.createdAt).getTime() < GROUP_GAP_MS && !message.pin;
}

/** A message from a link (a notification, search, Copy link): scrolled to the middle and lit up for a moment, as on the website. */
function showMessage(el: HTMLElement) {
  el.scrollIntoView({ block: "center" });
  el.classList.add("jump-target");
  setTimeout(() => el.classList.remove("jump-target"), 1800);
}

function toAuthor(user: SessionUser): Author {
  return { id: user.id, name: user.name, avatarUrl: user.image ?? null, role: user.role ?? "student", instagram: user.instagram ?? null };
}

/**
 * Slack's red New line, above `messageId` once placed. Until then: channels place it at the first message from someone
 * else after `after` (their read point, which the list gives); DMs count back `count` of other people's messages.
 * `jump`: scroll to it once it's drawn.
 */
type NewLine = { id: string; count: number; after?: string | null; messageId: string | null; jump: boolean };
type UnreadRow = { id: string; unreadCount: number; lastReadAt?: string | null };

/** What was unread as it opens: the sidebar list's row, read before opening marks it read. */
async function unreadOnOpen(where: Thread, workspace: Workspace): Promise<UnreadRow | undefined> {
  const find = (list: UnreadRow[] | undefined) => list?.find((row) => row.id === where.id);
  if (where.kind === "channel") {
    return find(queryClient.getQueryData<UnreadRow[]>(keys.channels(workspace)))
      ?? find(await queryClient.fetchQuery({ queryKey: keys.channels(workspace), queryFn: () => fetchChannels(workspace) }));
  }
  return find(queryClient.getQueryData<UnreadRow[]>(keys.conversations(workspace)))
    ?? find(queryClient.getQueryData<UnreadRow[]>(["conversations", "brand"]))
    ?? find((await api<{ conversations: UnreadRow[] }>(`/api/dms?workspace=${workspace}`)).conversations);
}

/** The scrolling list: loads older pages at the top, sticks to the bottom while you're there. */
function MessageList({ where, actions, header, empty, jumpTo, onJumped, newLine, onNewLine }: {
  where: Thread;
  actions: RowActions;
  header?: ReactNode;
  empty: ReactNode;
  /** A message to show (from a link): older pages load until it's there. */
  jumpTo?: string | null;
  onJumped?: () => void;
  /** Slack's red New line: above `messageId`, or (not placed yet) above the `count`th newest message from someone else. */
  newLine?: NewLine | null;
  onNewLine?: (line: NewLine | null) => void;
}) {
  const query = useMessages(where);
  const messages = useMemo(() => flatten(query.data), [query.data]);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const restore = useRef<number | null>(null);
  const lastId = messages.at(-1)?.id;
  // Videos still processing (just sent, or arriving from someone else) update themselves when ready.
  useEffect(() => { for (const m of messages) if (m.videoAttachment || m.videoAttachments?.length) watchVideos(where, m); }, [messages, where]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (restore.current !== null) {
      el.scrollTop = el.scrollHeight - restore.current;
      restore.current = null;
    } else if (atBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, lastId]);

  // A new conversation starts at the bottom.
  useLayoutEffect(() => {
    atBottom.current = true;
  }, [where.kind, where.id]);

  // Images load after layout; keep the bottom pinned while they do.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [query.isSuccess]);

  // Up to 20 older pages, as the website looks back for a pinned message; then it gives up quietly.
  useEffect(() => {
    if (!jumpTo || !query.isSuccess || query.isFetchingNextPage) return;
    const el = scroller.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(jumpTo)}"]`);
    atBottom.current = false;
    if (el) {
      showMessage(el);
      onJumped?.();
    } else if (query.hasNextPage && query.data.pages.length < 20) {
      void query.fetchNextPage();
    } else {
      atBottom.current = true;
      onJumped?.();
    }
  }, [jumpTo, query.isSuccess, query.isFetchingNextPage, query.data]);

  // The red New line: counted back from the newest message (other people's, as the unread count is), older pages loading until it's reached.
  useEffect(() => {
    // After the newest messages are in (a cached list refetches on open), so the count starts from the right one.
    if (!newLine || newLine.id !== where.id || newLine.messageId || !query.isSuccess || query.isFetching) return;
    const after = newLine.after ? Date.parse(newLine.after) : null;
    let remaining = after === null ? newLine.count : 1;
    let first: string | null = null;
    for (let i = messages.length - 1; i >= 0 && remaining > 0; i -= 1) {
      const m = messages[i];
      // Strictly older only: "Mark as unread" puts the read point a microsecond before its message, the same millisecond here.
      if (after !== null && Date.parse(m.createdAt) < after) {
        remaining = 0;
        break;
      }
      if (m.author.id === actions.meId || m.id.startsWith("local-") || m.parentMessageId) continue;
      if (after === null) remaining -= 1;
      first = m.id;
    }
    if (remaining > 0 && query.hasNextPage && query.data.pages.length < 20) {
      atBottom.current = false;
      void query.fetchNextPage();
      return;
    }
    onNewLine?.(first ? { ...newLine, messageId: first } : null);
  }, [newLine, query.isSuccess, query.isFetching, query.data]);

  // Opening (or coming back) jumps straight to it, near the top, as in Slack.
  useLayoutEffect(() => {
    const el = scroller.current;
    const line = el?.querySelector<HTMLElement>("[data-new-line]");
    if (!el || !line || !newLine?.jump) return;
    el.scrollTop += line.getBoundingClientRect().top - el.getBoundingClientRect().top - 48;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    onNewLine?.({ ...newLine, jump: false });
  }, [newLine?.messageId, newLine?.jump]);

  function onScroll() {
    const el = scroller.current!;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (el.scrollTop < 300 && query.hasNextPage && !query.isFetchingNextPage) {
      restore.current = el.scrollHeight - el.scrollTop;
      void query.fetchNextPage();
    }
  }

  if (query.isError) {
    return <div className="empty-state"><div className="err-state">Couldn't load messages.<button className="btn" onClick={() => void query.refetch()}>Try again</button></div></div>;
  }

  return (
    <div className="msgs scroll" ref={scroller} onScroll={onScroll}>
      <div className="msgs-inner">
        {query.hasNextPage ? <div className="loading-older">{query.isFetchingNextPage ? "Loading…" : ""}</div> : header}
        {query.isLoading ? <div className="msgs-skel">{Array.from({ length: 6 }, (_, i) => <div key={i} />)}</div> : null}
        {query.isSuccess && messages.length === 0 ? empty : null}
        {messages.map((message, index) => {
          const previous = messages[index - 1];
          const newDay = !previous || new Date(previous.createdAt).toDateString() !== new Date(message.createdAt).toDateString();
          return (
            <div key={message.clientMutationId ?? message.id}>
              {newDay ? <div className="day"><span>{dayLabel(message.createdAt)}</span></div> : null}
              {newLine?.id === where.id && newLine.messageId === message.id ? <div className="new-line" data-new-line role="separator" aria-label="New messages"><span>New</span></div> : null}
              <MessageRow message={message} grouped={!newDay && grouped(previous, message) && newLine?.messageId !== message.id} actions={actions} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Replies beside the channel (or alone, in a pop-out). */
export function ThreadPanel({ where, parentId, user, onClose, title, popout = false, realtimeChannel, workspace = "creatorhive", jumpTo, onJumped }: {
  workspace?: Workspace;
  /** A reply to show (from a link), once the thread has loaded. */
  jumpTo?: string | null;
  onJumped?: () => void;
  where: Thread;
  parentId: string;
  user: SessionUser;
  onClose?: () => void;
  title: string;
  popout?: boolean;
  realtimeChannel: string | null;
}) {
  const query = useReplies(where, parentId);
  const people = useMentionSearch(where, workspace);
  const scroller = useRef<HTMLDivElement>(null);
  const actions = useRowActions(where, user, { inThread: true, heySocial: workspace === "heysocial" });
  const count = query.data?.replies.length ?? 0;
  useLiveThread(where, popout ? realtimeChannel : null, user.id);
  // Replies count as posts in a channel only admins post in.
  const canPost = useChannels(workspace, where.kind === "channel").data?.find((c) => c.id === where.id)?.canPost !== false;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count, query.isSuccess]);

  useEffect(() => {
    if (!jumpTo || !query.isFetched) return;
    const el = scroller.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(jumpTo)}"]`);
    // A reply newer than the cached thread (from Activity, a notification): wait for the fresh copy.
    if (!el && query.isFetching) return;
    if (el) showMessage(el);
    onJumped?.();
  }, [jumpTo, query.isFetched, query.isFetching]);

  // A thread in its own window is named after it in the Window menu and Mission Control.
  useEffect(() => {
    if (popout && query.data) document.title = `Thread · ${query.data.parent.author.name}`;
  }, [popout, query.data?.parent.author.name]);

  return (
    <aside className={`thread ${popout ? "alone" : ""}`}>
      <div className="thread-head">
        <b>Thread</b><span className="muted">{title}</span>
        <div className="acts">
          {!popout ? <button className="iconbtn" title="Open in its own window" onClick={() => ch.window.popout({ kind: "thread", id: `${where.kind}:${where.id}:${parentId}`, title: `Thread · ${title}` })}><SquareArrowOutUpRight /></button> : null}
          {onClose ? <button className="iconbtn" title="Close (Esc)" onClick={onClose}><X /></button> : null}
        </div>
      </div>
      <div className="msgs scroll" ref={scroller}>
        <div className="msgs-inner">
          {query.isLoading ? <div className="msgs-skel">{Array.from({ length: 3 }, (_, i) => <div key={i} />)}</div> : null}
          {query.isError ? <div className="err-state">Couldn't load this thread.</div> : null}
          {query.data ? (
            <>
              <MessageRow message={query.data.parent} grouped={false} actions={actions} inThread />
              <div className="replies-rule"><span>{count === 1 ? "1 reply" : `${count} replies`}</span></div>
              {query.data.replies.map((reply, index) => (
                <MessageRow key={reply.clientMutationId ?? reply.id} message={reply} grouped={grouped(query.data!.replies[index - 1], reply)} actions={actions} inThread />
              ))}
            </>
          ) : null}
        </div>
      </div>
      {!canPost ? <ReadOnlyFooter compact /> : <Composer compact draftKey={`thread:${parentId}`}
        uploadVideo={workspace === "heysocial" || where.kind === "dm" ? undefined : (file, onProgress, signal) => uploadVideo(where, file, onProgress, signal)}
        voice={where.kind === "dm" || workspace === "heysocial" ? { path: `/api/${where.kind === "channel" ? "channels" : "dms"}/${where.id}/voice`, parentMessageId: parentId, onSent: (m) => m && addMessage(where, m as Message) } : undefined} uploadFolder={workspace === "heysocial" ? (where.kind === "channel" ? where.id : `dm-${where.id}`) : undefined} placeholder="Reply in thread…" searchPeople={where.kind === "channel" || workspace === "heysocial" ? people : undefined}
        onTyping={typingSignal(realtimeChannel)}
        onSend={async (input) => {
          if (input.videos.length) {
            void sendVideoJobs(where, { jobs: input.videos, body: input.body, mentions: input.mentions, parentMessageId: parentId }, toAuthor(user));
            return input.files.length ? sendMessage(where, { ...input, body: "", parentMessageId: parentId }, toAuthor(user)) : true;
          }
          return sendMessage(where, { ...input, parentMessageId: parentId }, toAuthor(user));
        }} />}
    </aside>
  );
}

/** Where the composer goes in a channel only admins post in. */
function ReadOnlyFooter({ compact = false }: { compact?: boolean }) {
  return <div className={`composer-readonly ${compact ? "compact" : ""}`}><Lock />{ADMINS_ONLY_TEXT}</div>;
}

const nameMatches = (name: string, q: string) => !q || name.toLowerCase().split(/\s+/).some((part) => part.startsWith(q)) || name.toLowerCase().startsWith(q);

/** CreatorHive DMs: "@" offers the conversation's other people (only they can read it), "#" every channel but locked coming-soon ones. */
function useDmSearch(conversation: Convo | undefined, enabled: boolean) {
  const channels = useChannels("creatorhive", enabled).data;
  const people = useCallback((query: string): MentionCandidate[] => {
    const q = query.toLowerCase();
    return (conversation?.participants ?? []).filter((p) => nameMatches(p.name, q)).map((p) => ({ id: p.id, name: p.name, avatarUrl: p.avatarUrl }));
  }, [conversation?.participants]);
  const rooms = useCallback((query: string): ChannelCandidate[] => {
    const q = query.trim().toLowerCase();
    return (channels ?? []).filter((c) => !c.comingSoonLocked).map((c) => ({ id: c.id, name: channelName(c.name) })).filter((c) => nameMatches(c.name, q));
  }, [channels]);
  return { people, rooms };
}

function useMentionSearch(where: Thread, workspace: Workspace) {
  // Hey Social Inc. offers everyone in the workspace, in channels and DMs alike, as Slack does.
  const heySocial = workspace === "heysocial";
  const channelMembers = useChannelMentionMembers(where.kind === "channel" && !heySocial ? where.id : null).data?.members;
  const everyone = useMentionMembers(where.kind === "channel" && !heySocial).data;
  const workspaceMembers = useHsMembers(heySocial).data;
  return useCallback((query: string): MentionCandidate[] => {
    const pool = heySocial ? workspaceMembers ?? [] : channelMembers?.length ? channelMembers : everyone ?? [];
    const q = query.toLowerCase();
    return pool
      .filter((m) => nameMatches(m.name, q))
      .map((m) => ({ id: m.id, name: m.name, avatarUrl: m.avatarUrl, sub: m.badge?.label ?? null }));
  }, [heySocial, workspaceMembers, channelMembers, everyone]);
}

function useRowActions(where: Thread, user: SessionUser, { inThread = false, onOpenThread, onReply, heySocial = false, onMarkedUnread }: {
  inThread?: boolean;
  onOpenThread?: (message: Message) => void;
  onReply?: (message: Message) => void;
  heySocial?: boolean;
  /** After "Mark as unread" went through: the red New line goes above that message. */
  onMarkedUnread?: (message: Message) => void;
} = {}): RowActions {
  const isStaff = user.role === "owner" || user.role === "team";
  const saved = useHsSidebar(heySocial).data?.savedMessageIds;
  return useMemo(() => ({
    ...(heySocial ? {
      quickEmoji: ["✅", "👀", "🙌"],
      isSaved: (id: string) => Boolean(saved?.includes(id)),
      onSave: (message: Message, value: boolean) => void toggleSaved(message.id, value),
    } : {}),
    meId: user.id,
    isStaff,
    onReact: (message, emoji) => void toggleReaction(where, message, emoji),
    onOpenThread: inThread ? undefined : onOpenThread,
    onReply,
    onEdit: async (message, body, attachments) => {
      try {
        await editMessage(where, message.id, body, attachments);
        return null;
      } catch (error) {
        return editRefusal(error);
      }
    },
    editUploads: {
      surface: heySocial ? (where.kind === "channel" ? "hey-social-channel" : "hey-social-dm") : where.kind,
      // Hey Social Inc.'s videos are files in its own folder, as its composer sends them.
      uploadFolder: heySocial ? (where.kind === "channel" ? where.id : `dm-${where.id}`) : undefined,
      uploadVideo: heySocial ? undefined : (file, onProgress, signal) => uploadVideo(where, file, onProgress, signal),
    },
    onDelete: async (message) => {
      if (!window.confirm("Delete this message? This can't be undone.")) return;
      try {
        await deleteMessage(where, message.id);
      } catch {
        window.alert("Couldn't delete the message.");
      }
    },
    onPin: where.kind === "channel" && isStaff ? async (message) => {
      try {
        await api(`/api/messages/${message.id}/pin`, { method: "POST", body: { pinned: !message.pin } });
        void queryClient.invalidateQueries({ queryKey: ["pins", where.id] });
      } catch {
        window.alert("Couldn't change the pin.");
      }
    } : undefined,
    onRetry: async (message) => {
      // A message with videos uploads them again; without this it went out as words only.
      if (retryVideoSend(where, message.id)) return;
      // Resend as new; the failed copy goes away.
      const files = message.attachments ?? [];
      removeMessage(where, message.id);
      await sendMessage(where, { body: message.body, files, parentMessageId: message.parentMessageId }, message.author);
    },
    onMarkUnread: inThread ? undefined : async (message) => {
      try {
        await markUnread(where, message);
        onMarkedUnread?.(message);
        refreshUnreadCounts(heySocial);
      } catch {
        window.alert("Couldn't mark it as unread.");
      }
    },
    onProfile: (userId) => nav.open({ kind: "profile", id: userId }),
    copyLink: async (message) => {
      // The website's own form (?thread=…&message=…), so the link opens at the message there and here.
      const { origin } = await ch.info();
      const place = sitePathFor({ ws: heySocial ? "hs" : "ch", section: "home", view: { kind: where.kind, id: where.id } });
      const thread = message.parentMessageId ? `&thread=${encodeURIComponent(message.parentMessageId)}` : "";
      void navigator.clipboard.writeText(`${origin}${place}${thread}&message=${encodeURIComponent(message.id)}`);
    },
  }), [where.kind, where.id, user.id, isStaff, inThread, onOpenThread, onReply, heySocial, saved, onMarkedUnread]);
}

/** The sentence an edit box shows when the website refused the edit. */
function editRefusal(error: unknown) {
  const limited = rateLimitMessage(error);
  if (limited) return limited;
  const sentence = error instanceof ApiError ? error.data?.error : null;
  if (sentence === "body required") return EMPTY_EDIT;
  if (error instanceof ApiError && error.status < 500 && typeof sentence === "string" && /\s/.test(sentence)) return sentence;
  return "Couldn't save your edit. Try again.";
}

/** Unpin from the pinned list, as owner and team can on the website's pins panel. */
async function unpin(where: Thread, messageId: string) {
  try {
    await api(`/api/messages/${messageId}/pin`, { method: "POST", body: { pinned: false } });
    patchMessage(where, messageId, (m) => ({ ...m, pin: null }));
    void queryClient.invalidateQueries({ queryKey: ["pins", where.id] });
  } catch {
    window.alert("Couldn't change the pin.");
  }
}

function PinsPopover({ channelId, onClose, onJump, onUnpin }: { channelId: string; onClose: () => void; onJump: (id: string) => void; onUnpin?: (id: string) => void }) {
  const { data, isLoading } = useQuery({
    queryKey: ["pins", channelId],
    queryFn: async () => (await api<{ pins: { messageId: string; body: string; bodyHtml: string | null; createdAt: string; author: { id: string; name: string; avatarUrl: string | null }; pin: { by: { name: string } | null } }[] }>(`/api/channels/${channelId}/pins`)).pins,
  });
  useEffect(() => {
    const key = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  return (
    <div className="popover pins" onMouseLeave={onClose}>
      <div className="pop-head"><Pin />Pinned messages</div>
      {isLoading ? <div className="pop-empty">Loading…</div> : null}
      {data?.length === 0 ? <div className="pop-empty">Nothing pinned yet. The team pins what matters most.</div> : null}
      {data?.map((pin) => (
        <div key={pin.messageId} className="pinx-row">
          <button className="pin-row" onClick={() => onJump(pin.messageId)}>
            <Avatar name={pin.author.name} src={pin.author.avatarUrl} seed={pin.author.id} size={26} radius="7px" />
            <span><b>{pin.author.name}</b><RichText html={pin.bodyHtml} text={pin.body} className="rich clamp" /></span>
          </button>
          {onUnpin ? <button className="pinx-unpin" onClick={() => onUnpin(pin.messageId)}>Unpin</button> : null}
        </div>
      ))}
    </div>
  );
}

/** A channel or DM: header, messages, composer, and threads beside it. */
export function Conversation({ where, user, workspace, popout = false, threadId: initialThread, messageId, dock }: {
  where: Thread; user: SessionUser; workspace: Workspace; popout?: boolean; threadId?: string; messageId?: string;
  /** Docked beside a page (the personal video editor's chat on Improve): its own header and strip replace the usual header. */
  dock?: { head: ReactNode; placeholder?: string };
}) {
  const heySocial = workspace === "heysocial";
  const hsSidebar = useHsSidebar(heySocial).data;
  const huddles = useHuddles(heySocial).data;
  const channels = useChannels(workspace, where.kind === "channel").data;
  const conversations = useConversations(workspace, where.kind === "dm").data;
  // A brand's or the agency's DM (Current Commerce's team): not in the DM list, found here.
  const brandConversations = useBrandConversations(where.kind === "dm" && workspace === "creatorhive").data;
  const channel = where.kind === "channel" ? channels?.find((c) => c.id === where.id) : undefined;
  const conversation = where.kind === "dm"
    ? conversations?.find((c) => c.id === where.id) ?? brandConversations?.find((c) => c.id === where.id)
    : undefined;
  const realtimeChannel = where.kind === "channel" ? `channel:${where.id}` : conversation?.realtimeChannel ?? null;
  const [threadId, setThreadId] = useState<string | null>(null);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [pins, setPins] = useState(false);
  const [members, setMembers] = useState(false);
  const [jump, setJump] = useState<string | null>(messageId ?? null);
  const [newLine, setNewLine] = useState<NewLine | null>(null);
  const onMarkedUnread = useCallback((message: Message) => setNewLine({ id: where.id, count: 0, messageId: message.id, jump: false }), [where.id]);
  const [dragging, setDragging] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const people = useMentionSearch(where, workspace);
  // Brand DMs (Brand Side) offer neither @ nor #: only CreatorHive's own DMs do.
  const brandDm = Boolean(conversation && ((conversation as { brand?: unknown }).brand || (conversation.workspace as string) === "brand"));
  const chDm = where.kind === "dm" && !heySocial && !brandDm;
  const dmSearch = useDmSearch(conversation, chDm);
  const canPost = channel?.canPost !== false;
  const typing = useLiveThread(where, realtimeChannel, user.id);
  const sendTyping = useMemo(() => typingSignal(realtimeChannel), [realtimeChannel]);
  const actions = useRowActions(where, user, {
    // Threads: every channel, and Hey Social Inc. DMs (CreatorHive DMs reply inline instead).
    onOpenThread: where.kind === "channel" || heySocial ? (message) => setThreadId(message.id) : undefined,
    onReply: where.kind === "dm" ? (message) => { setReplyTo(message); composer.current?.focus(); } : undefined,
    heySocial,
    onMarkedUnread,
  });
  const prefs = heySocial ? (where.kind === "channel" ? hsSidebar?.channels.find((c) => c.id === where.id) : hsSidebar?.dms.find((d) => d.id === where.id)) : undefined;
  const huddle = heySocial ? huddleFor(huddles?.huddles, where.kind, where.id) : undefined;

  // Mark read on open and whenever the window comes back to it.
  useEffect(() => {
    setThreadId(initialThread ?? null);
    setReplyTo(null);
    // Opening it reads it, even after a "Mark as unread".
    releaseUnread(where);
    // The red New line: how many were unread, taken before this read clears them; a link to a message jumps there instead.
    let open = true;
    setNewLine(null);
    void unreadOnOpen(where, workspace).catch(() => undefined).then((row) => {
      // A channel never opened (no read point) has no line: everything in it is new.
      const placeable = row && row.unreadCount > 0 && (where.kind === "dm" || row.lastReadAt);
      if (open && row && placeable) setNewLine({ id: where.id, count: row.unreadCount, after: where.kind === "channel" ? row.lastReadAt : null, messageId: null, jump: !messageId && !initialThread });
      return markRead(where);
    }).then(() => {
      void queryClient.invalidateQueries({ queryKey: where.kind === "channel" ? keys.channels(workspace) : keys.conversations(workspace) });
      // Hey Social Inc.'s sidebar has its own list.
      if (heySocial) void queryClient.invalidateQueries({ queryKey: HS_KEY });
      ch.app.refreshBadge();
    });
    if (!popout) ch.app.setViewing(where.id);
    // Coming back to the window: what arrived while away gets the red New line (a "Mark as unread" line stays).
    let awayAfter: string | null = null;
    const off = ch.window.onFocus((focused) => {
      const list = flatten(queryClient.getQueryData(messageKeys.list(where)));
      if (!focused) {
        awayAfter = list.at(-1)?.id ?? null;
        return;
      }
      const from = awayAfter ? list.findIndex((m) => m.id === awayAfter) : -1;
      const arrived = awayAfter && from >= 0 ? list.slice(from + 1).find((m) => m.author.id !== user.id && !m.id.startsWith("local-") && !m.parentMessageId) : undefined;
      awayAfter = null;
      if (arrived && !isUnreadHeld(where)) setNewLine({ id: where.id, count: 0, messageId: arrived.id, jump: true });
      void markRead(where);
    });
    // "Mark as unread" from the sidebar on this open conversation.
    const onMarked = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; messageId: string }>).detail;
      if (detail?.id === where.id) setNewLine({ id: where.id, count: 0, messageId: detail.messageId, jump: false });
    };
    window.addEventListener(MARKED_UNREAD_EVENT, onMarked);
    return () => {
      open = false;
      off();
      window.removeEventListener(MARKED_UNREAD_EVENT, onMarked);
      // Leaving ends a "Mark as unread" hold: opening it again reads it.
      releaseUnread(where);
      if (!popout) ch.app.setViewing(null);
    };
  }, [where.kind, where.id, workspace, popout]);

  // A link to a thread or a message in this same conversation, while it's open.
  useEffect(() => {
    if (initialThread) setThreadId(initialThread);
    setJump(messageId ?? null);
  }, [initialThread, messageId]);
  useEffect(() => {
    const reopen = (event: Event) => {
      const view = (event as CustomEvent<{ id?: string; threadId?: string; messageId?: string }>).detail;
      if (popout || view?.id !== where.id) return;
      if (view.threadId) setThreadId(view.threadId);
      setJump(view.messageId ?? null);
    };
    window.addEventListener("ch:reopen", reopen);
    return () => window.removeEventListener("ch:reopen", reopen);
  }, [where.id, popout]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && threadId && !document.querySelector(".emoji-pop, .scrim")) setThreadId(null);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [threadId]);

  const title = where.kind === "channel" ? (channel ? channelName(channel.name) : "") : conversation?.displayName ?? "";
  const other = conversation?.other;

  // A pop-out is named after its conversation in the Window menu and Mission Control.
  useEffect(() => {
    if (popout && title) document.title = where.kind === "channel" ? `#${title}` : title;
  }, [popout, title, where.kind]);

  const head = (
    <div className={`mhead ${popout ? "popout-head" : ""}`}>
      {where.kind === "channel" ? (
        <h1>
          {heySocial && prefs ? <button className={`star ${prefs.starred ? "on" : ""}`} title={prefs.starred ? "Unstar" : "Star"} onClick={() => void setPrefs("channel", where.id, { starred: !prefs.starred })}><Star /></button> : null}
          {channel?.isPrivate && !channel.comingSoon && !(channel as { workspaceOpen?: boolean }).workspaceOpen ? <Lock /> : <Hash />}{title}
          {channel?.comingSoon ? <SoonTag /> : null}
          {heySocial && prefs ? <button className="mute-btn" title="Mute: only @mentions notify you" onClick={() => void setPrefs("channel", where.id, { muted: !prefs.muted })}>{prefs.muted ? <BellOff /> : <Bell />}{prefs.muted ? "Muted" : ""}</button> : null}
        </h1>
      ) : (
        <h1>
          {conversation ? <Avatar name={conversation.displayName} src={conversation.isGroup ? null : other?.avatarUrl} seed={conversation.isGroup ? conversation.id : other?.id}
            size={28} radius="8px" presence={conversation.isGroup ? undefined : other?.presence} /> : null}
          {title}
          {!heySocial && other && !conversation?.isGroup ? <StudentLabel memberId={other.id} /> : null}
        </h1>
      )}
      {where.kind === "dm" && other && !conversation?.isGroup ? <span className="sub">{other.presence === "online" ? "Active now" : other.presence === "away" ? "Away" : ""}</span> : null}
      {where.kind === "channel" && channel?.description && !popout ? <span className="sub">{channel.description}</span> : null}
      {conversation?.isGroup ? <span className="sub">{conversation.participants.length + 1} people</span> : null}
      <div className="acts">
        {where.kind === "channel" && channel ? <button className="faint member-count" title="Members" onClick={() => setMembers(true)}><Users />{channel.memberCount}</button> : null}
        {heySocial && huddles?.configured ? <HuddleButton kind={where.kind} id={where.id} label={where.kind === "channel" ? `#${title}` : title} huddle={huddle} meId={user.id} /> : null}
        {where.kind === "channel" ? (
          <span style={{ position: "relative" }}>
            <button className="iconbtn" title="Pinned messages" onClick={() => setPins(!pins)}><Pin /></button>
            {pins ? <PinsPopover channelId={where.id} onClose={() => setPins(false)} onUnpin={actions.onPin ? (id) => void unpin(where, id) : undefined} onJump={(id) => {
              setPins(false);
              document.querySelector(`[data-message-id="${id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
            }} /> : null}
          </span>
        ) : null}
        {where.kind === "dm" && other && !conversation?.isGroup ? <button className="iconbtn" title="Profile" onClick={() => (popout ? ch.app.openMain(`profile:${other.id}`) : nav.open({ kind: "profile", id: other.id }))}><Info /></button> : null}
        {!popout ? <button className="iconbtn" title="Open in its own window (⌘⇧O)" onClick={() => ch.window.popout({ kind: where.kind, id: where.id, title: where.kind === "channel" ? `#${title}` : title })}><SquareArrowOutUpRight /></button> : null}
        {popout ? <button className="iconbtn" title="Show in the main window" onClick={() => ch.app.openMain(`${where.kind}:${where.id}`)}><ExternalLink /></button> : null}
      </div>
    </div>
  );

  const intro = where.kind === "channel" ? (
    <div className="convo-intro"><h2>#{title}</h2><p>{channel?.description || "This is the very beginning of the channel."}</p></div>
  ) : (
    <div className="convo-intro">
      {conversation ? <Avatar name={conversation.displayName} src={conversation.isGroup ? null : other?.avatarUrl} seed={other?.id ?? conversation.id} size={64} radius="16px" /> : null}
      <h2>{title}</h2><p>This is the beginning of your conversation{conversation?.isGroup ? "" : ` with ${title}`}.</p>
    </div>
  );

  return (
    <div className={`convo ${threadId ? "with-thread" : ""}`}
      onDragEnter={(event) => event.dataTransfer.types.includes("Files") && setDragging(true)}>
      <div className="convo-main">
        {dock ? dock.head : head}
        {/* Staff: a student with videos to edit gets her card's strip under the header. */}
        {!dock && !heySocial && where.kind === "dm" && other && !conversation?.isGroup ? <StudentStrip memberId={other.id} /> : null}
        {channel?.comingSoon && !channel.comingSoonLocked ? <ComingSoonOwnerBar channelId={channel.id} /> : null}
        {channel?.isWelcome && !heySocial ? <GetStartedCard meId={user.id} popout={popout} /> : null}
        <MessageList where={where} actions={actions} header={intro} empty={null}
          jumpTo={threadId ? null : jump} onJumped={() => setJump(null)} newLine={newLine} onNewLine={setNewLine} />
        <div className="typing">{typingLine(typing)}</div>
        {replyTo ? (
          <div className="replying"><span>Replying to <b>{replyTo.author.name}</b>: {replyTo.body.slice(0, 120)}</span><button className="iconbtn" onClick={() => setReplyTo(null)}><X /></button></div>
        ) : null}
        {!canPost ? <ReadOnlyFooter /> : <Composer ref={composer} draftKey={`${where.kind}:${where.id}`} storageKey={chDm ? `dm-draft:${where.id}` : undefined}
          uploadVideo={heySocial ? undefined : (file, onProgress, signal) => uploadVideo(where, file, onProgress, signal)}
          voice={where.kind === "dm" || heySocial ? { path: `/api/${where.kind === "channel" ? "channels" : "dms"}/${where.id}/voice`, onSent: (m) => m && addMessage(where, m as Message) } : undefined} uploadFolder={heySocial ? (where.kind === "channel" ? where.id : `dm-${where.id}`) : undefined} placeholder={dock?.placeholder ?? (where.kind === "channel" ? `Message #${title}` : `Message ${title}`)}
          searchPeople={where.kind === "channel" || heySocial ? people : chDm ? dmSearch.people : undefined} searchChannels={chDm ? dmSearch.rooms : undefined} onTyping={sendTyping}
          onSend={async (input: ComposerSend) => {
            // Our own message ends a "Mark as unread" hold, as on the website.
            if (releaseUnread(where)) void markRead(where).then(() => refreshUnreadCounts(heySocial));
            if (input.videos.length) {
              // Goes out now; the message shows the upload and becomes real when it's done.
              void sendVideoJobs(where, { jobs: input.videos, body: input.body, mentions: input.mentions }, toAuthor(user));
              if (!input.files.length) return true;
              input = { ...input, body: "" };
            }
            // Cleared as it goes, not when it lands: the next quick message
            // must not quote the same one again.
            const replyToMessageId = replyTo?.id ?? null;
            setReplyTo(null);
            return sendMessage(where, { ...input, replyToMessageId }, toAuthor(user));
          }} />}
        {dragging ? (
          <div className="drop-zone" onDragOver={(event) => event.preventDefault()} onDragLeave={(event) => event.currentTarget === event.target && setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              composer.current?.addFiles([...event.dataTransfer.files]);
            }}>
            <div><Upload /><b>{heySocial ? "Upload to" : "Drop to share in"} {where.kind === "channel" ? `#${title}` : title}</b><span>{heySocial ? "Any file up to 1 GB, 10 at a time" : "Pictures and documents (PDF, Word, Excel, PowerPoint)"}</span></div>
          </div>
        ) : null}
        {members && where.kind === "channel" ? (
          <ChannelMembers channelId={where.id} title={`#${title}`} isPrivate={Boolean(channel?.isPrivate)} workspace={workspace} meId={user.id} onClose={() => setMembers(false)}
            onProfile={(id) => { setMembers(false); if (popout) ch.app.openMain(`profile:${id}`); else nav.open({ kind: "profile", id }); }} />
        ) : null}
      </div>
      {threadId ? <ThreadPanel where={where} parentId={threadId} user={user} title={where.kind === "channel" ? `#${title}` : title} onClose={() => setThreadId(null)} realtimeChannel={realtimeChannel} workspace={workspace}
        jumpTo={jump} onJumped={() => setJump(null)} /> : null}
    </div>
  );
}
