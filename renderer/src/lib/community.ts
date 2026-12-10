import { useInfiniteQuery, useQuery, type InfiniteData } from "@tanstack/react-query";
import { ch } from "./bridge";
import { HS_KEY } from "./heysocial";
import { api, ApiError, isAdminsOnly, keys, queryClient, rateLimitMessage, sendRefusal } from "./api";

/* Phase 2 data: messages, the feed, events, the leaderboard and members. Shapes as the website's routes send them. */

export interface MemberBadge {
  kind: "owner" | "team" | "new" | "hustle" | "pro" | "top" | string;
  label: string;
  colorKey?: string;
}

export interface Author {
  id: string;
  name: string;
  avatarUrl: string | null;
  role: string;
  instagram?: string | null;
  badge?: MemberBadge | null;
}

export type Reactions = Record<string, { count: number; mine: boolean }>;

export interface Attachment {
  url: string;
  name: string;
  size: number;
  mimeType: string;
  kind: "image" | "file";
  previewUrl?: string;
}

export interface VideoAttachment {
  uid: string;
  fileName: string;
  durationSeconds: number | null;
  thumbnailUrl: string | null;
  embedUrl: string;
  status: "processing" | "ready" | "error";
  processingPct?: number | null;
  /** Client-only: still uploading from this Mac, 0–100. */
  uploadProgress?: number | null;
  hlsUrl?: string | null;
  /** "file": an old Slack video kept in R2; `hlsUrl` is then a plain MP4. */
  playback?: "file";
  unavailable?: boolean;
}

export interface VoiceMemo {
  durationSeconds: number;
  waveform: number[];
  mimeType: string;
  url: string | null;
}

export interface ThreadSummary {
  replyCount: number;
  lastReplyAt: string;
  repliers: { id: string; name: string; avatarUrl: string | null }[];
}

export interface Message {
  id: string;
  clientMutationId?: string | null;
  body: string;
  bodyHtml?: string | null;
  attachments?: Attachment[];
  mediaUrls: string[];
  parentMessageId: string | null;
  createdAt: string;
  editedAt: string | null;
  author: Author;
  videoAttachment?: VideoAttachment | null;
  videoAttachments?: VideoAttachment[];
  voiceMemo?: VoiceMemo | null;
  threadSummary?: ThreadSummary | null;
  reactions?: Reactions;
  pin?: { at: string; by: { id: string; name: string } | null } | null;
  replyTo?: { id: string; body: string; author: { id: string; name: string } } | null;
  huddle?: unknown;
  /** Client-only: still on its way. */
  sending?: boolean;
  failed?: boolean;
  /** Client-only: the website's sentence when it refused for going over a limit. */
  failedReason?: string;
}

export interface Page {
  messages: Message[];
  nextCursor: string | null;
}

/** "channel" or "dm" plus its id: where a message list lives on the server. */
export interface Thread {
  kind: "channel" | "dm";
  id: string;
}

const base = (where: Thread) => (where.kind === "channel" ? `/api/channels/${where.id}` : `/api/dms/${where.id}`);

export const messageKeys = {
  list: (where: Thread) => ["messages", where.kind, where.id] as const,
  replies: (where: Thread, parentId: string) => ["replies", where.kind, where.id, parentId] as const,
};

/** Newest page first in `pages`; each page's messages are oldest first, as the server sends them. */
export function useMessages(where: Thread) {
  return useInfiniteQuery({
    queryKey: messageKeys.list(where),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api<Page>(`${base(where)}/messages?limit=50${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`),
    getNextPageParam: (last) => last.nextCursor,
    staleTime: 10_000,
  });
}

export function useReplies(where: Thread, parentId: string | null) {
  return useQuery({
    queryKey: messageKeys.replies(where, parentId ?? ""),
    enabled: Boolean(parentId),
    queryFn: async () => {
      const data = await api<{ parent: Message; replies: Message[] }>(`${base(where)}/messages/${parentId}/replies`);
      // Loading the replies reads the thread on the server: the sidebar's Activity and Threads counts catch up.
      void queryClient.invalidateQueries({ queryKey: ["activity"] });
      return data;
    },
  });
}

export const flatten = (data: InfiniteData<Page> | undefined) =>
  data ? [...data.pages].reverse().flatMap((page) => page.messages) : [];

/* ---------- Edits to the cached list (sending, live updates) ---------- */

type Patch = (message: Message) => Message | null;

function patchList(where: Thread, patch: Patch) {
  queryClient.setQueryData<InfiniteData<Page>>(messageKeys.list(where), (data) => {
    if (!data) return data;
    return { ...data, pages: data.pages.map((page) => ({ ...page, messages: page.messages.map(patch).filter(Boolean) as Message[] })) };
  });
}

function patchReplies(where: Thread, patch: Patch) {
  for (const [key, data] of queryClient.getQueriesData<{ parent: Message; replies: Message[] }>({ queryKey: ["replies", where.kind, where.id] })) {
    if (!data) continue;
    const parent = patch(data.parent) ?? data.parent;
    queryClient.setQueryData(key, { parent, replies: data.replies.map(patch).filter(Boolean) as Message[] });
  }
}

export function patchMessage(where: Thread, id: string, change: (message: Message) => Message | null) {
  const patch: Patch = (message) => (message.id === id ? change(message) : message);
  patchList(where, patch);
  patchReplies(where, patch);
}

/** A new top-level message (or our own optimistic copy) at the bottom; replaces a matching optimistic copy. */
export function addMessage(where: Thread, message: Message) {
  if (message.parentMessageId) return addReply(where, message);
  queryClient.setQueryData<InfiniteData<Page>>(messageKeys.list(where), (data) => {
    if (!data) return data;
    const exists = data.pages.some((page) => page.messages.some((m) =>
      m.id === message.id || (message.clientMutationId && m.clientMutationId === message.clientMutationId)));
    if (exists) {
      return { ...data, pages: data.pages.map((page) => ({ ...page, messages: page.messages.map((m) =>
        m.id === message.id || (message.clientMutationId && m.clientMutationId === message.clientMutationId) ? { ...m, ...message, sending: false, failed: false } : m) })) };
    }
    const [newest, ...rest] = data.pages;
    return { ...data, pages: [{ ...newest, messages: [...newest.messages, message] }, ...rest] };
  });
}

/* Replies already counted on their parent's "N replies" line (our own echo and the live copy are the same reply). */
const countedReplies = new Set<string>();

function addReply(where: Thread, message: Message) {
  const parentId = message.parentMessageId!;
  queryClient.setQueryData<{ parent: Message; replies: Message[] }>(messageKeys.replies(where, parentId), (data) => {
    if (!data) return data;
    const index = data.replies.findIndex((m) => m.id === message.id || (message.clientMutationId && m.clientMutationId === message.clientMutationId));
    if (index >= 0) {
      const replies = [...data.replies];
      replies[index] = { ...replies[index], ...message, sending: false, failed: false };
      return { ...data, replies };
    }
    return { ...data, replies: [...data.replies, message] };
  });
  // The parent's "N replies" line, once per reply.
  if (!message.sending && !message.id.startsWith("local-") && !countedReplies.has(message.id)) {
    countedReplies.add(message.id);
    patchList(where, (m) => {
      if (m.id !== parentId) return m;
      const summary = m.threadSummary ?? { replyCount: 0, lastReplyAt: message.createdAt, repliers: [] };
      const repliers = [message.author, ...summary.repliers.filter((r) => r.id !== message.author.id)].slice(0, 3)
        .map((r) => ({ id: r.id, name: r.name, avatarUrl: r.avatarUrl }));
      return { ...m, threadSummary: { replyCount: summary.replyCount + 1, lastReplyAt: message.createdAt, repliers } };
    });
  }
}

export function removeMessage(where: Thread, id: string) {
  patchList(where, (m) => (m.id === id ? null : m));
  patchReplies(where, (m) => (m.id === id ? null : m));
}

/* ---------- Actions ---------- */

/**
 * Sends to one conversation go out one after another, in the order they were
 * made, so a quick run of messages lands in the order it was typed. Each
 * message still shows the moment it's sent (its optimistic copy); only the
 * request waits for the one before it.
 */
const sendQueues = new Map<string, Promise<unknown>>();

function inOrder<T>(where: Thread, request: () => Promise<T>): Promise<T> {
  const key = `${where.kind}:${where.id}`;
  const run = (sendQueues.get(key) ?? Promise.resolve()).then(request, request);
  sendQueues.set(key, run.catch(() => undefined));
  return run;
}

export type Ranges = { id: string; start: number; end: number }[];

/** A refused send in a channel only admins post in: the list learns `canPost: false`, so the composer gives way to the footer. */
function onRefused(where: Thread, error: unknown) {
  if (where.kind === "channel" && isAdminsOnly(error)) void queryClient.invalidateQueries({ queryKey: keys.channels("creatorhive") });
}

export async function sendMessage(where: Thread, input: {
  body: string;
  mentions?: Ranges;
  /** CreatorHive DMs: `#Channel` links (channel ids), docs/academy-onboarding-nov27.md §4. */
  channelMentions?: Ranges;
  files?: Attachment[];
  parentMessageId?: string | null;
  replyToMessageId?: string | null;
}, me: Author) {
  const clientMutationId = crypto.randomUUID();
  const files = input.files ?? [];
  const optimistic: Message = {
    id: `local-${clientMutationId}`,
    clientMutationId,
    body: input.body.trim(),
    bodyHtml: null,
    attachments: files,
    mediaUrls: files.map((f) => f.url),
    parentMessageId: input.parentMessageId ?? null,
    createdAt: new Date().toISOString(),
    editedAt: null,
    author: me,
    reactions: {},
    sending: true,
  };
  addMessage(where, optimistic);
  try {
    const { message } = await inOrder(where, () => api<{ message: Message }>(`${base(where)}/messages`, {
      method: "POST",
      body: {
        body: input.body,
        mediaUrls: files.map((f) => f.url),
        attachments: files,
        parentMessageId: input.parentMessageId ?? null,
        clientMutationId,
        // Channels and every DM (CreatorHive DMs take them since Nov 27 2026).
        ...(where.kind === "channel" || input.mentions?.length ? { mentions: input.mentions ?? [] } : {}),
        ...(input.channelMentions?.length ? { channelMentions: input.channelMentions } : {}),
        ...(where.kind === "dm" && input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      },
    }));
    addMessage(where, { ...message, clientMutationId });
    return true;
  } catch (error) {
    patchMessage(where, optimistic.id, (m) => ({ ...m, sending: false, failed: true, failedReason: sendRefusal(error) ?? undefined }));
    onRefused(where, error);
    return false;
  }
}

/* ---------- Videos (Mux), the way the website sends them ----------
   1. upload-url hands out a Mux upload URL for this one file;
   2. the bytes go straight to Mux (it allows any origin), with progress;
   3. finalize turns the uploaded videos into a message;
   4. Mux processes it; the message shows "Processing" until it can play. */

/** Posters made on this Mac for videos sent from it, by Mux uid. */
export const localPosters = new Map<string, string>();

export interface UploadedVideo { uploadToken: string; uid: string; name: string }

/** A video on its way to Mux. Sending doesn't wait for it: the message waits instead, showing its progress. */
export interface VideoJob {
  name: string;
  preview: string | null;
  duration: number;
  progress: number;
  done: Promise<UploadedVideo>;
  uploaded: UploadedVideo | null;
  failed: boolean;
  /** The website's sentence when it refused the upload for going over a limit. */
  failedReason?: string;
  subscribe(listener: () => void): () => void;
  /** Stops the upload (a video taken off the composer before sending): no more bytes go to Mux. */
  cancel(): void;
  /** The same file uploaded again from the start, for "Try again" after a dropped connection. */
  restart(): VideoJob;
}

type VideoUpload = (file: File, onProgress: (pct: number) => void, signal?: AbortSignal) => Promise<UploadedVideo>;

export function startVideoJob(file: File, upload: VideoUpload): VideoJob {
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());
  const controller = new AbortController();
  const job: VideoJob = {
    name: file.name, preview: null, duration: 0, progress: 0, uploaded: null, failed: false,
    done: Promise.resolve() as unknown as Promise<UploadedVideo>,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    cancel() { if (!job.uploaded) controller.abort(); },
    restart() {
      const next = startVideoJob(file, upload);
      next.preview = job.preview;
      next.duration = job.duration;
      return next;
    },
  };
  job.done = upload(file, (pct) => { job.progress = pct; emit(); }, controller.signal)
    .then((uploaded) => { job.uploaded = uploaded; job.progress = 100; emit(); return uploaded; })
    .catch((error) => { job.failed = true; job.failedReason = rateLimitMessage(error) ?? undefined; emit(); throw error; });
  job.done.catch(() => {});
  return job;
}

export async function uploadVideo(where: Thread, file: File, onProgress: (pct: number) => void, signal?: AbortSignal): Promise<UploadedVideo> {
  const start = await api<{ uploadUrl: string; uploadToken: string; uid: string }>(`${base(where)}/videos/upload-url`, {
    method: "POST",
    body: { fileName: file.name, mimeType: file.type || "video/mp4", sizeBytes: file.size, providers: ["mux"] },
  });
  await putToMux(start.uploadUrl, file, onProgress, signal);
  onProgress(100);
  return { uploadToken: start.uploadToken, uid: start.uid, name: file.name };
}

/** A video's bytes to its Mux upload URL, with progress; an abort (a cancelled edit) stops it. */
export function putToMux(url: string, file: File, onProgress: (pct: number) => void, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"));
    const xhr = new XMLHttpRequest();
    signal?.addEventListener("abort", () => { xhr.abort(); reject(new DOMException("aborted", "AbortError")); }, { once: true });
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", file.type || "video/mp4");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`upload ${xhr.status}`)));
    xhr.onerror = () => reject(new Error("upload failed"));
    xhr.send(file);
  });
}

/** Mux takes a moment to see the bytes: finalize answers 409 until then. */
async function finalize(where: Thread, body: Record<string, unknown>) {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      return await api<{ message: Message }>(`${base(where)}/videos/finalize`, { method: "POST", body });
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 409 && !String(error.code).includes("ALREADY"))) throw error;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error("video never finished uploading");
}

/**
 * Send a message with videos right away: it appears at once with each video's
 * picture and upload progress, and becomes the real message when the uploads finish.
 */
type VideoSendInput = { jobs: VideoJob[]; body: string; mentions?: { id: string; start: number; end: number }[]; parentMessageId?: string | null };
const failedVideoSends = new Map<string, { input: VideoSendInput; me: Author }>();

/**
 * "Try again" on a message whose video didn't go: uploads the videos that
 * failed again (the ones that finished are reused) and sends the message with
 * them. False when the message had no videos, so the caller resends it as text.
 */
export function retryVideoSend(where: Thread, localId: string): boolean {
  const saved = failedVideoSends.get(localId);
  if (!saved) return false;
  failedVideoSends.delete(localId);
  removeMessage(where, localId);
  const jobs = saved.input.jobs.map((job) => (job.failed ? job.restart() : job));
  void sendVideoJobs(where, { ...saved.input, jobs }, saved.me);
  return true;
}

export async function sendVideoJobs(where: Thread, input: VideoSendInput, me: Author) {
  const clientMutationId = crypto.randomUUID();
  const localId = `local-${clientMutationId}`;
  const placeholder = (): VideoAttachment[] => input.jobs.map((job, i) => ({
    uid: `local-${clientMutationId}-${i}`, fileName: job.name, durationSeconds: job.duration || null, thumbnailUrl: job.preview, embedUrl: "",
    status: "processing", uploadProgress: job.uploaded ? null : job.progress,
  }));
  addMessage(where, {
    id: localId, clientMutationId, body: input.body.trim(), bodyHtml: null, mediaUrls: [], parentMessageId: input.parentMessageId ?? null,
    createdAt: new Date().toISOString(), editedAt: null, author: me, reactions: {}, sending: true,
    videoAttachment: placeholder()[0], videoAttachments: placeholder(),
  });
  const offs = input.jobs.map((job) => job.subscribe(() => patchMessage(where, localId, (m) => ({ ...m, videoAttachment: placeholder()[0], videoAttachments: placeholder() }))));
  try {
    const videos = await Promise.all(input.jobs.map((j) => j.done));
    // Mux makes its own poster a little later; until then the frame taken on this Mac stands in.
    videos.forEach((v, i) => { if (input.jobs[i].preview) localPosters.set(v.uid, input.jobs[i].preview!); });
    removeMessage(where, localId);
    await sendVideos(where, { ...input, videos });
    return true;
  } catch (error) {
    const failedReason = sendRefusal(error) ?? input.jobs.find((job) => job.failedReason)?.failedReason;
    patchMessage(where, localId, (m) => ({ ...m, sending: false, failed: true, failedReason }));
    onRefused(where, error);
    // Kept so "Try again" can send the videos too, not just the words (retryVideoSend).
    failedVideoSends.set(localId, { input, me });
    return false;
  } finally {
    offs.forEach((off) => off());
  }
}

export async function sendVideos(where: Thread, input: { videos: UploadedVideo[]; body: string; mentions?: { id: string; start: number; end: number }[]; parentMessageId?: string | null }) {
  const sent: Message[] = [];
  if (where.kind === "channel") {
    const { message } = await finalize(where, { uploadTokens: input.videos.map((v) => v.uploadToken), body: input.body, mentions: input.mentions ?? [], clientMutationId: crypto.randomUUID(), parentMessageId: input.parentMessageId ?? null });
    sent.push(message);
  } else {
    for (const [i, video] of input.videos.entries()) {
      const { message } = await finalize(where, { uploadToken: video.uploadToken, body: i === 0 ? input.body : "", clientMutationId: crypto.randomUUID() });
      sent.push(message);
    }
  }
  for (const message of sent) {
    addMessage(where, message);
    watchVideos(where, message);
  }
}

const watching = new Set<string>();

/** Until Mux has made a video playable, ask its status every few seconds and update the message. */
export function watchVideos(where: Thread, message: Message) {
  const videos = message.videoAttachments?.length ? message.videoAttachments : message.videoAttachment ? [message.videoAttachment] : [];
  for (const video of videos) {
    if (video.status !== "processing" || video.uid.startsWith("local-") || watching.has(video.uid)) continue;
    watching.add(video.uid);
    let tries = 0;
    const tick = async () => {
      tries += 1;
      try {
        const { videoAttachment } = await api<{ videoAttachment: VideoAttachment }>(`${base(where)}/videos/${video.uid}`);
        patchMessage(where, message.id, (m) => ({
          ...m,
          videoAttachment: m.videoAttachment?.uid === video.uid ? videoAttachment : m.videoAttachment,
          videoAttachments: m.videoAttachments?.map((v) => (v.uid === video.uid ? videoAttachment : v)),
        }));
        if (videoAttachment.status !== "processing") { watching.delete(video.uid); return; }
      } catch { /* try again */ }
      if (tries < 200) setTimeout(() => void tick(), tries < 10 ? 1500 : 4000);
    };
    setTimeout(() => void tick(), 1200);
  }
}

export async function toggleReaction(where: Thread, message: Message, emoji: string) {
  const before = message.reactions ?? {};
  const current = before[emoji];
  const next: Reactions = { ...before };
  if (current?.mine) {
    if (current.count <= 1) delete next[emoji];
    else next[emoji] = { count: current.count - 1, mine: false };
  } else {
    next[emoji] = { count: (current?.count ?? 0) + 1, mine: true };
  }
  patchMessage(where, message.id, (m) => ({ ...m, reactions: next }));
  try {
    const { reactions } = await api<{ reactions: Reactions }>(`/api/messages/${message.id}/reactions`, { method: "POST", body: { emoji } });
    patchMessage(where, message.id, (m) => ({ ...m, reactions }));
  } catch (error) {
    patchMessage(where, message.id, (m) => ({ ...m, reactions: before }));
    // Otherwise a failed reaction just quietly undoes itself, as before.
    const limited = rateLimitMessage(error);
    if (limited) window.alert(limited);
  }
}

/** What an edit changes on a message, as the PATCH answer and `message:updated` carry it. */
export interface EditedMessage {
  body?: string;
  bodyHtml?: string | null;
  editedAt?: string | null;
  /** Only when the attachments changed: the whole new list. */
  mediaUrls?: string[];
  attachments?: Attachment[];
  videoAttachment?: VideoAttachment | null;
  videoAttachments?: VideoAttachment[];
}

/** An edit (ours or anyone's, live) on the cached message: words, and the attachments when they changed. */
export function applyEdit(where: Thread, id: string, edit: EditedMessage) {
  const swap = Array.isArray(edit.mediaUrls);
  const videos = edit.videoAttachments ?? (edit.videoAttachment ? [edit.videoAttachment] : []);
  patchMessage(where, id, (m) => ({
    ...m,
    body: typeof edit.body === "string" ? edit.body : m.body,
    bodyHtml: edit.bodyHtml !== undefined ? edit.bodyHtml : m.bodyHtml,
    editedAt: edit.editedAt ?? m.editedAt,
    ...(swap ? { mediaUrls: edit.mediaUrls!, attachments: edit.attachments ?? [], videoAttachment: videos[0] ?? null, videoAttachments: videos } : {}),
  }));
  // New videos still processing update themselves when Mux has them ready.
  if (swap && videos.length) watchVideos(where, { id, videoAttachments: videos } as Message);
}

/**
 * Save an edit. Without `attachments` it's a words-only edit, as before; with
 * them it sets the message's photos, files and videos too (the website's
 * docs/edit-attachments.md). Mux can take a moment to see a video's bytes:
 * the edit answers 409 until then, as finalize does.
 */
export async function editMessage(where: Thread, id: string, body: string, attachments?: { mediaUrls: string[]; attachments: Attachment[]; videoUids: string[]; videoUploadTokens: string[] }) {
  const payload = { body, ...(attachments ?? {}) };
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await api<EditedMessage>(`/api/messages/${id}`, { method: "PATCH", body: payload });
      applyEdit(where, id, result);
      return;
    } catch (error) {
      const stillUploading = error instanceof ApiError && error.status === 409 && /still uploading/i.test(String(error.data?.error ?? ""));
      if (!(attachments?.videoUploadTokens.length && stillUploading && attempt < 120)) throw error;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

export async function deleteMessage(where: Thread, id: string) {
  await api(`/api/messages/${id}`, { method: "DELETE" });
  removeMessage(where, id);
}

/*
  "Mark as unread", as in Slack (POST /api/messages/unread): the conversation
  stays unread while it's still open, so its own read-on-open, read-on-focus
  and read-on-new-message skip it until it's left (or until we post in it).
*/
const heldUnread = new Set<string>();

/** Holds the open conversation unread (it was marked unread while open). */
export function holdUnread(where: Thread) {
  heldUnread.add(where.id);
}

/** Ends the hold; true when there was one. */
export function releaseUnread(where: Thread) {
  return heldUnread.delete(where.id);
}

/** This message and everything after it unread again (main timeline only). */
export async function markUnread(where: Thread, message: Message) {
  await postUnread(where, message);
  heldUnread.add(where.id);
}

/** Whether the open conversation was marked unread (its red New line stays where it was put). */
export function isUnreadHeld(where: Thread) {
  return heldUnread.has(where.id);
}

/*
  The sidebar lists take the new count from the answer right away, so opening
  the conversation straight after still knows how many are unread and where
  its red New line goes (views/messages/Conversation.tsx).
*/
async function postUnread(where: Thread, message: Message) {
  const { unreadCount } = await api<{ unreadCount?: number }>("/api/messages/unread", { method: "POST", body: { messageId: message.id } });
  if (typeof unreadCount !== "number") return;
  // The server's read point is now a microsecond before the message: the same millisecond, as channels list it (lastReadAt).
  const lastReadAt = message.createdAt;
  const set = (list: unknown) => (Array.isArray(list)
    ? list.map((row: { id: string; lastReadAt?: unknown }) => (row.id === where.id ? { ...row, unreadCount, ...("lastReadAt" in row ? { lastReadAt } : {}) } : row))
    : list);
  queryClient.setQueriesData({ queryKey: [where.kind === "channel" ? "channels" : "conversations"] }, set);
}

/** Says a conversation was marked unread from the sidebar, so the open one draws its red New line. */
export const MARKED_UNREAD_EVENT = "ch:marked-unread";

/** The sidebar lists and the app badge count again after a read or "Mark as unread". */
export function refreshUnreadCounts(heySocial: boolean) {
  void queryClient.invalidateQueries({ queryKey: ["channels"] });
  void queryClient.invalidateQueries({ queryKey: ["conversations"] });
  if (heySocial) void queryClient.invalidateQueries({ queryKey: HS_KEY });
  ch.app.refreshBadge();
}

/** The whole conversation unread (sidebar right-click), from the newest message someone else sent. */
export async function markConversationUnread(where: Thread) {
  const meId = (await ch.auth.session()).user?.id;
  const data = await api<{ messages?: Message[] }>(`${base(where)}/messages?limit=50`);
  const theirs = (data.messages ?? []).filter((m) => !m.parentMessageId && m.author?.id !== meId && !m.id.startsWith("local-"));
  const newest = theirs.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  if (!newest) return null;
  await postUnread(where, newest);
  return newest.id;
}

export async function markRead(where: Thread) {
  if (heldUnread.has(where.id)) return;
  try {
    await api("/api/messages/read", { method: "POST", body: where.kind === "channel" ? { channelId: where.id } : { conversationId: where.id } });
  } catch {
    // The count fixes itself on the next read.
  }
}

/** Reaction counts from a live update keep our own "mine" flags. */
export function mergeCounts(before: Reactions | undefined, counts: Record<string, { count: number }>): Reactions {
  const next: Reactions = {};
  for (const [emoji, { count }] of Object.entries(counts)) if (count > 0) next[emoji] = { count, mine: Boolean(before?.[emoji]?.mine) };
  return next;
}

/** Whether live counts differ from what's shown: a change this window didn't make. */
export function countsChanged(before: Reactions | undefined, counts: Record<string, { count: number }>) {
  const shown = Object.entries(before ?? {}).filter(([, r]) => r.count > 0);
  const live = Object.entries(counts).filter(([, r]) => r.count > 0);
  return shown.length !== live.length || live.some(([emoji, { count }]) => before?.[emoji]?.count !== count);
}

const reactionRefresh = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Live counts don't say whose they are, so a reaction made in another window,
 * on the website or on iPhone asks the server which ones are ours (debounced per message).
 */
export function refreshReactions(where: Thread, messageId: string) {
  clearTimeout(reactionRefresh.get(messageId));
  reactionRefresh.set(messageId, setTimeout(() => {
    reactionRefresh.delete(messageId);
    void api<{ reactions: Reactions }>(`/api/messages/${messageId}/reactions`)
      .then(({ reactions }) => patchMessage(where, messageId, (m) => ({ ...m, reactions })))
      .catch(() => {});
  }, 300));
}

/* ---------- Members (for mentions, profiles, the Members page) ---------- */

export interface Member {
  id: string;
  name: string;
  avatarUrl: string | null;
  role: string;
  presence?: string;
  joinedAt?: string;
  bio?: string | null;
  headline?: string | null;
  location?: string | null;
  instagram?: string | null;
  tiktok?: string | null;
  youtube?: string | null;
  website?: string | null;
  badge?: MemberBadge | null;
}

export function useMembers(enabled = true) {
  return useQuery({
    queryKey: ["members"],
    enabled,
    staleTime: 5 * 60_000,
    queryFn: async () => (await api<{ members: Member[] }>("/api/members")).members,
  });
}

/** Everyone in Hey Social Inc. but me, for its `@` list: channels there are often just a few people. */
export function useHsMembers(enabled = true) {
  return useQuery({
    queryKey: ["members", "heysocial"],
    enabled,
    staleTime: 5 * 60_000,
    queryFn: async () => (await api<{ members: Member[] }>("/api/members?view=picker&workspace=heysocial&limit=40")).members,
  });
}

export function useChannelMembers(channelId: string | null) {
  return useQuery({
    queryKey: ["channel-members", channelId],
    enabled: Boolean(channelId),
    staleTime: 5 * 60_000,
    queryFn: async () => api<{ members: Member[]; memberCount: number; canManage: boolean }>(`/api/channels/${channelId}/members`),
  });
}

/*
  The @ lists (Simon, Dec 3 2026): only people with a name and a photo who
  finished onboarding and have signed in. The server picks them (`for=mention`);
  the Members page and a channel's member list stay complete.
*/
export function useMentionMembers(enabled = true) {
  return useQuery({
    queryKey: ["members", "mention"],
    enabled,
    staleTime: 5 * 60_000,
    queryFn: async () => (await api<{ members: Member[] }>("/api/members?for=mention")).members,
  });
}

export function useChannelMentionMembers(channelId: string | null) {
  return useQuery({
    queryKey: ["channel-members", channelId, "mention"],
    enabled: Boolean(channelId),
    staleTime: 5 * 60_000,
    queryFn: async () => api<{ members: Member[] }>(`/api/channels/${channelId}/members?for=mention`),
  });
}

/** Staff first, the way the website orders them. */
export const roleLabel = (role: string) => (role === "owner" ? "Owner" : role === "team" ? "Team" : "");
