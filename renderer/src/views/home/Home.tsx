import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { CURRENT_COMMERCE, TEN_DAY, WEEKEND_STARTER, openUpgrade, useFeedAccess, useHubReady } from "../../lib/access";
import { ArrowUp, ChevronRight, Download, FileText, Image as ImageIcon, Loader2, Lock, MessageCircle, MoreHorizontal, Pin, Play, SquarePen, Wallet, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { ch, type SessionUser } from "../../lib/bridge";
import { api, ApiError, queryClient } from "../../lib/api";
import {
  CATEGORIES, POST_REACTIONS, POST_VIDEO_LIMIT, POST_VIDEO_SECONDS, addComment, newestPosts, onPostCreated, prependPosts, attachmentName, categoryOf, createPost, deleteComment, editComment, editPost, isImageUrl, likeComment, patchPost,
  reactToPost, splitPostBody, useComments, watchCommentVideos, watchPostVideos, useFeed, usePinnedPosts, usePost, useUnreadCategories, vote,
  type CategoryKey, type Comment, type Post,
} from "../../lib/feed";
import { ago, money } from "../../lib/format";
import { openLink, RichText } from "../../lib/html";
import { splitLinks } from "../../lib/linkify";
import { nav } from "../../lib/nav";
import { Avatar } from "../../lib/ui";
import { Badge } from "../messages/MessageRow";
import { useMentionPicker } from "../messages/MentionPicker";
import { localPosters, useMentionMembers } from "../../lib/community";
import {
  cancelPostVideo, clearPostDraft, loadPostDraft, postVideoMime, releasePostVideo, repickPostVideo, restorePostVideo, retryPostVideo, savePostDraft, startPostVideo, usePostVideo,
  type PostVideo as PostVideoState,
} from "../../lib/postVideo";
import { VideoPlayer } from "../messages/VideoPlayer";
import { videoThumbnail } from "../messages/Composer";
import { WeekPanel } from "./Week";
import { PostEditor } from "./PostEditor";
import { Modal, Monogram } from "../hub/parts";
import { landsLabel } from "../../lib/hub";
import { pastedFiles } from "../../lib/paste";
import { ReportDialog, type ReportTarget } from "../../overlays/Report";
import { AttachButton, CommentComposer, CommentEditor, CommentMedia, FeedEditTiles, feedFileProblem, feedKept, rememberPoster, serverSentence, uploadFeedFile } from "./CommentComposer";
import { UPLOAD_FAILED, useEditAttachments, useSaveWhenUploaded } from "../../lib/editAttachments";

/* ---------- Paid this month ---------- */

export interface GlanceDeal {
  id: string;
  brandName: string;
  amountUsd: number;
  statusLabel: string;
  paymentExpectedAt: string | null;
  paymentTermsDays: number | null;
  daysOverdue?: number;
}

export interface Glance {
  show: boolean;
  month: { key: string; label: string };
  paid: { amountUsd: number; count: number };
  expectedThisMonthUsd: number;
  pendingThisMonth: { amountUsd: number; deals: GlanceDeal[] };
  futureMonths: { amountUsd: number; months: { key: string; label: string; amountUsd: number; deals: GlanceDeal[] }[] };
  pastDue: { amountUsd: number; deals: GlanceDeal[] };
  noDate: { amountUsd: number; deals: GlanceDeal[] };
}

const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export function useGlance() {
  return useQuery({
    queryKey: ["hub", "glance"],
    enabled: useHubReady(),
    queryFn: async () => (await api<{ glance: Glance }>(`/api/hub/glance?tz=${encodeURIComponent(tz())}`)).glance,
  });
}

const shortDate = (date: string) => new Date(`${date.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

function PaidCard() {
  const { data: glance } = useGlance();
  const [open, setOpen] = useState(false);
  if (!glance?.show) return null;
  const pct = glance.expectedThisMonthUsd > 0 ? Math.min(100, Math.round((glance.paid.amountUsd / glance.expectedThisMonthUsd) * 100)) : 0;
  const total = Math.max(glance.expectedThisMonthUsd + glance.pastDue.amountUsd, 1);
  const paidW = (glance.paid.amountUsd / total) * 100;
  const lateW = (glance.pastDue.amountUsd / total) * 100;
  const firstLate = glance.pastDue.deals[0];
  return (
    <div className="card paid-card">
      <div className="paid-top">
        <span className="paid-ico"><Wallet /></span>
        <button className="paid-fig" onClick={() => nav.section("hub", "ch")} title="Open your Hub">
          <span className="eyebrow">Paid this month</span>
          <span><b>{money(glance.paid.amountUsd)}</b> <span className="muted">of {money(glance.expectedThisMonthUsd)} expected</span></span>
        </button>
        <span className="pct">{pct}%</span>
        <button className="btn" onClick={() => setOpen(true)}>Breakdown<ChevronRight /></button>
        <button className="btn honey" onClick={() => nav.section("hub", "ch")}>Open Hub</button>
      </div>
      <div className="paid-bar"><i className="paid" style={{ width: `${paidW}%` }} /><i className="late" style={{ width: `${lateW}%` }} /></div>
      <div className="paid-legend">
        <span><i className="dot paid" />Paid {money(glance.paid.amountUsd)}</span>
        {glance.pastDue.amountUsd > 0 ? <span><i className="dot late" />Overdue {money(glance.pastDue.amountUsd)}{firstLate ? ` · ${firstLate.brandName}${glance.pastDue.deals.length > 1 ? ` +${glance.pastDue.deals.length - 1}` : ""}` : ""}</span> : null}
        <span><i className="dot rest" />Still to come {money(glance.pendingThisMonth.amountUsd)}</span>
      </div>
      {open ? <Breakdown glance={glance} pct={pct} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

/* The server places a deal paid for a day still ahead on that day, as "Paid · landing". */
const LANDING_LABEL = "Paid · landing";

function Breakdown({ glance, pct, onClose }: { glance: Glance; pct: number; onClose: () => void }) {
  const row = (deal: GlanceDeal, detail: string, late = false) => (
    <li key={deal.id}>
      <button className="glance-row" onClick={() => { onClose(); nav.open({ kind: "hub", page: "deals", dealId: deal.id }, "hub", "ch"); }}>
        <Monogram name={deal.brandName} size={28} />
        <span className="gr-text"><b>{deal.brandName}</b>{deal.statusLabel === LANDING_LABEL && deal.paymentExpectedAt
          ? <small className="landing-text">{landsLabel(deal.paymentExpectedAt)} · counts from then</small>
          : <small className={late ? "late-text" : ""}>{detail}</small>}</span>
        <span className="amt">{money(deal.amountUsd)}</span>
        {late ? <span className="btn">Follow up</span> : null}
      </button>
    </li>
  );
  return (
    <Modal title={`${glance.month.label} payments`} onClose={onClose} width={520}>
      <div className="glance">
        <section>
          <div className="section-label">Paid so far</div>
          <div className="big">{money(glance.paid.amountUsd)}</div>
          <div className="muted">{pct}% of {money(glance.expectedThisMonthUsd)} expected this month</div>
          <div className="paid-bar" style={{ marginTop: 8 }}><i className="paid" style={{ width: `${pct}%` }} /></div>
        </section>
        <section>
          <div className="section-label">Pending this month · {money(glance.pendingThisMonth.amountUsd)}</div>
          {glance.pendingThisMonth.deals.length ? <ul className="glance-list">{glance.pendingThisMonth.deals.map((d) => row(d, `${d.statusLabel} · due ${shortDate(d.paymentExpectedAt!)}`))}</ul> : <p className="muted">Nothing else expected this month.</p>}
        </section>
        <section>
          <div className="section-label">Future months · {money(glance.futureMonths.amountUsd)}</div>
          {glance.futureMonths.months.length ? <ul className="glance-list">{glance.futureMonths.months.flatMap((m) => m.deals.map((d) => row(d, `${m.label} · due ${shortDate(d.paymentExpectedAt!)}${d.paymentTermsDays ? ` · net-${d.paymentTermsDays}` : ""}`)))}</ul> : <p className="muted">Nothing expected after this month yet.</p>}
        </section>
        {glance.pastDue.deals.length ? (
          <section>
            <div className="section-label late-text">Past due · {money(glance.pastDue.amountUsd)}</div>
            <ul className="glance-list">{glance.pastDue.deals.map((d) => row(d, `${d.daysOverdue} ${d.daysOverdue === 1 ? "day" : "days"} overdue · was due ${shortDate(d.paymentExpectedAt!)}`, true))}</ul>
          </section>
        ) : null}
        {glance.noDate.deals.length ? (
          <section>
            <div className="section-label">No payment date yet · {money(glance.noDate.amountUsd)}</div>
            <ul className="glance-list">{glance.noDate.deals.map((d) => row(d, d.statusLabel))}</ul>
          </section>
        ) : null}
      </div>
    </Modal>
  );
}

/* ---------- Writing a post ----------
   Up to four pictures, and one video (docs/post-videos.md on the website,
   "Upload v2"): the video starts for R2 the moment it's picked, with its
   progress on the tile, and Post stays off (saying how far it's got) until the
   upload is complete. Words, group and video are kept on this Mac as a draft
   (lib/postVideo.ts), so a restart in the middle of an upload carries on. */

const POST_VIDEO_TYPES = /^video\/(mp4|quicktime|webm|x-m4v)$/;
// The Mac sometimes leaves a video's type blank: its extension decides.
const isPostVideo = (file: File) => POST_VIDEO_TYPES.test(file.type) || (!file.type && /\.(mp4|mov|m4v|webm)$/i.test(file.name));
const isAnyVideo = (file: File) => file.type.startsWith("video/") || isPostVideo(file);
const POST_ACCEPT = "image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime,video/webm,video/x-m4v,.mp4,.mov,.m4v,.webm";
const VIDEO_ACCEPT = "video/mp4,video/quicktime,video/webm,video/x-m4v,.mp4,.mov,.m4v,.webm";

/** What the Post button says (and whether it's on) while a video is with the composer. */
function postLabel(video: PostVideoState | null, posting: boolean) {
  if (posting) return "Posting…";
  if (!video) return "Post";
  if (video.phase === "offline") return "Waiting for connection…";
  if (video.phase === "finishing") return "Finishing upload…";
  if (video.phase === "starting" || video.phase === "uploading") {
    const pct = video.size ? Math.floor((video.sent / video.size) * 100) : 0;
    return pct >= 100 ? "Finishing upload…" : `Uploading… ${pct}%`;
  }
  return "Post";
}

/** True when the member has a post on its way (words or a video) kept on this Mac: the composer opens with it. */
export function hasPostDraft(userId: string) {
  const saved = loadPostDraft(userId);
  return Boolean(saved && (saved.text.trim() || saved.video));
}

function NewPost({ user, open, draft, onOpen, onClose, allowed, start, prompt }: {
  user: SessionUser; open: boolean; draft: { category: CategoryKey; text: string } | null; onOpen: () => void; onClose: () => void;
  /** The categories they may post in (the website decides; lib/access.ts). */
  allowed: CategoryKey[];
  /** Where a new post starts: the open tab, when it's one they post in. */
  start: CategoryKey;
  /** The resting prompt, when it isn't the usual one. */
  prompt?: string;
}) {
  const staff = user.role === "owner" || user.role === "team";
  // What's kept on this Mac (a restart, a reload, Home left mid-upload). Share to Wins brings its own words instead.
  const [saved] = useState(() => (draft ? null : loadPostDraft(user.id)));
  const [text, setText] = useState(draft?.text ?? saved?.text ?? "");
  const [category, setCategory] = useState<CategoryKey>(() => {
    const kept = (draft?.category ?? saved?.category) as CategoryKey | undefined;
    return kept && allowed.includes(kept) ? kept : start;
  });
  const keptCategory = useRef(Boolean(draft || saved?.category));
  useEffect(() => { if (!keptCategory.current) setCategory(start); }, [start]);
  const [media, setMedia] = useState<{ url: string; preview: string }[]>([]);
  const [uploading, setUploading] = useState(0);
  const video = usePostVideo();
  const [poll, setPoll] = useState<{ question: string; options: string[] } | null>(null);
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const repicker = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (open) box.current?.focus();
  }, [open]);

  // The kept video carries on: only the parts R2 doesn't have yet are sent.
  useEffect(() => {
    if (!saved?.video) return;
    void restorePostVideo(saved.video).then((outcome) => {
      if (outcome === "gone") setError("The video from your draft isn't available any more. Add it again.");
    });
  }, [saved]);

  // Keep the draft as it changes; nothing to keep removes it.
  useEffect(() => {
    savePostDraft(user.id, {
      text, category,
      video: video?.uploadId ? { uploadId: video.uploadId, path: video.path, name: video.name, size: video.size, mimeType: video.mimeType, preview: video.preview } : null,
    });
  }, [user.id, text, category, video?.uploadId, video?.path, video?.name, video?.size, video?.mimeType, video?.preview]);

  async function addFiles(files: File[]) {
    setError(null);
    const videos = files.filter(isAnyVideo);
    if (videos.length) {
      onOpen();
      await addVideo(videos);
    }
    const others = files.filter((f) => !isAnyVideo(f));
    if (others.length) await addImages(others);
  }

  /** One video per post: checked (type, 2 GB, 30 minutes), staged and sent to R2 at once. */
  async function addVideo(files: File[]) {
    if (video || files.length > 1) return setError("A post takes one video.");
    const file = files[0];
    const mimeType = postVideoMime(file.name, file.type);
    if (!isPostVideo(file) || !mimeType) return setError("Choose an MP4, MOV, M4V or WebM video.");
    if (file.size > POST_VIDEO_LIMIT) return setError("Video must be 2 GB or smaller");
    // The parts are read from disk by the main process, so the video has to be a file on this Mac.
    const local = await ch.files.videoInfo(file);
    if (!local) return setError("Drag the video in from Finder, or choose it with the picture button.");
    // Read before staging, so a video over 30 minutes never starts uploading.
    const { url: preview, duration } = await videoThumbnail(file);
    if (duration > POST_VIDEO_SECONDS + 1) return setError("Videos must be 30 minutes or shorter.");
    void startPostVideo(local, mimeType, preview);
  }

  /** "Pick the video again" (the file moved, or the Mac can't read it): only the same one, then the missing parts. */
  async function repick(files: File[]) {
    const file = files[0];
    if (!file) return;
    const local = await ch.files.videoInfo(file);
    if (!local) return setError("Drag the video in from Finder, or choose it with the button.");
    setError(repickPostVideo(local));
  }

  async function addImages(files: File[]) {
    const images = files.filter((f) => /^image\/(jpeg|png|webp|gif)$/.test(f.type)).slice(0, 4 - media.length);
    if (images.length < files.length) setError("Posts take up to 4 pictures (JPEG, PNG, WebP or GIF).");
    onOpen();
    setUploading((n) => n + images.length);
    for (const file of images) {
      const result = await ch.files.upload({ route: "/api/upload", name: file.name, type: file.type, bytes: await file.arrayBuffer() });
      setUploading((n) => n - 1);
      if (result.ok) setMedia((m) => [...m, { url: result.url, preview: URL.createObjectURL(file) }]);
      else setError((result.error === "rate_limited" && result.message) || "A picture couldn't be uploaded.");
    }
  }

  const videoBusy = Boolean(video && video.phase !== "done");
  const canPost = !posting && uploading === 0 && !videoBusy && Boolean(text.trim() || media.length || video);

  async function post() {
    if (!canPost) return;
    const validPoll = poll && poll.question.trim() && poll.options.filter((o) => o.trim()).length >= 2
      ? { question: poll.question.trim(), options: poll.options.map((o) => o.trim()).filter(Boolean) } : null;
    setPosting(true);
    setError(null);
    try {
      const created = await createPost({ text, category, mediaUrls: media.map((m) => m.url), poll: validPoll, videoUploadId: video?.uploadId ?? undefined });
      // Mux makes its own poster a little later; until then the frame taken on this Mac stands in.
      const uid = created.videoAttachments?.[0]?.uid;
      if (uid && video?.preview) localPosters.set(uid, video.preview);
      releasePostVideo();
      clearPostDraft(user.id);
      setText("");
      setMedia([]);
      setPoll(null);
      onClose();
    } catch (error) {
      // Already in another post, or gone: the video has to be added again.
      if (error instanceof ApiError && (error.data?.code === "USED" || error.data?.code === "NOT_FOUND")) {
        releasePostVideo();
        setError("That video can't be used any more. Add it again.");
      } else {
        // The website's sentence (a video too long, a limit), else the usual one.
        setError(serverSentence(error) ?? "Couldn't post. Try again.");
      }
    } finally {
      setPosting(false);
    }
  }

  if (!open) {
    return (
      <div className="card new-post-trigger" onClick={onOpen}
        onDragOver={(e) => e.dataTransfer.types.includes("Files") && e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); void addFiles([...e.dataTransfer.files]); }}>
        <Avatar name={user.name} src={user.image} seed={user.id} size={36} />
        <span className="ph">{prompt ?? "Drop something worth talking about…"}</span>
        <button className="iconbtn" title="Add pictures or a video" onClick={(e) => { e.stopPropagation(); picker.current?.click(); }}><ImageIcon /></button>
        <input ref={picker} type="file" accept={POST_ACCEPT} multiple hidden onChange={(e) => { void addFiles([...(e.target.files ?? [])]); e.target.value = ""; }} />
      </div>
    );
  }

  const pct = video?.size ? Math.min(100, Math.floor((video.sent / video.size) * 100)) : 0;
  return (
    <div className="card new-post" onDragOver={(e) => e.dataTransfer.types.includes("Files") && e.preventDefault()}
      onDrop={(e) => { e.preventDefault(); void (video?.phase === "missing" ? repick([...e.dataTransfer.files]) : addFiles([...e.dataTransfer.files])); }}>
      <div className="np-head">
        <Avatar name={user.name} src={user.image} seed={user.id} size={36} />
        <div className="seg">
          {CATEGORIES.filter((c) => (staff || !c.staffOnly) && allowed.includes(c.key) && allowed.length > 1).map((c) => (
            <button key={c.key} className={category === c.key ? "on" : ""} onClick={() => { keptCategory.current = true; setCategory(c.key); }}><span>{c.emoji}</span>{c.label}</button>
          ))}
        </div>
        <button className="iconbtn" style={{ marginLeft: "auto" }} onClick={onClose} aria-label="Close"><X /></button>
      </div>
      <textarea ref={box} value={text} onChange={(e) => setText(e.target.value)} placeholder={prompt ?? "Share a win, ask a question, or say hi…"} rows={4}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void post(); } if (e.key === "Escape") onClose(); }}
        onPaste={(e) => { void pastedFiles(e).then((files) => files && addFiles(files)); }} />
      {media.length || uploading || video ? (
        <div className="np-media">
          {video ? (
            <span className={`np-video ${video.phase}`} title={video.name}>
              {video.preview ? <img src={video.preview} alt="" /> : null}
              {video.phase === "missing" ? (
                <i className="np-vlabel np-vaction" role="button" onClick={() => repicker.current?.click()}>Pick the video again</i>
              ) : video.phase === "failed" ? (
                <i className="np-vlabel np-vaction" role="button" onClick={() => (video.uploadId ? retryPostVideo() : undefined)}>{video.uploadId ? "Try again" : "Didn’t upload"}</i>
              ) : (
                <i className="np-vlabel">{video.phase === "done" ? <Play /> : video.phase === "offline" ? "Offline" : `${pct}%`}</i>
              )}
              {video.phase !== "done" && video.phase !== "missing" && video.phase !== "failed" ? <i className="vbar"><i style={{ width: `${pct}%` }} /></i> : null}
              <button onClick={cancelPostVideo} aria-label="Remove video"><X /></button>
            </span>
          ) : null}
          {media.map((m) => <span key={m.url}><img src={m.preview} alt="" /><button onClick={() => setMedia((all) => all.filter((x) => x.url !== m.url))} aria-label="Remove"><X /></button></span>)}
          {Array.from({ length: uploading }, (_, i) => <span key={`u${i}`} className="uploading"><Loader2 className="spin" /></span>)}
        </div>
      ) : null}
      {video?.phase === "missing" ? <div className="signin-error">This Mac can’t find {video.name} any more. Pick the video again to finish uploading it.</div> : null}
      {video?.phase === "failed" && video.error ? <div className="signin-error">{video.error}</div> : null}
      {poll ? (
        <div className="np-poll">
          <input className="field" placeholder="Ask a question" value={poll.question} maxLength={160} onChange={(e) => setPoll({ ...poll, question: e.target.value })} />
          {poll.options.map((option, i) => (
            <input key={i} className="field" placeholder={`Option ${i + 1}`} value={option} maxLength={80}
              onChange={(e) => setPoll({ ...poll, options: poll.options.map((o, j) => (j === i ? e.target.value : o)) })} />
          ))}
          <div style={{ display: "flex", gap: 8 }}>
            {poll.options.length < 4 ? <button className="btn" onClick={() => setPoll({ ...poll, options: [...poll.options, ""] })}>Add option</button> : null}
            <button className="btn" onClick={() => setPoll(null)}>Remove poll</button>
          </div>
        </div>
      ) : null}
      {error ? <div className="signin-error">{error}</div> : null}
      <div className="np-foot">
        <button className="iconbtn" title="Add pictures or a video" onClick={() => picker.current?.click()}><ImageIcon /></button>
        {!poll ? <button className="btn" onClick={() => setPoll({ question: "", options: ["", ""] })}>Add a poll</button> : null}
        <span className="faint" style={{ marginLeft: "auto", fontSize: 12 }}>⌘↩ to post</span>
        <button className="btn honey np-post" disabled={!canPost} onClick={() => void post()}>{postLabel(video, posting)}</button>
      </div>
      <input ref={picker} type="file" accept={POST_ACCEPT} multiple hidden onChange={(e) => { void addFiles([...(e.target.files ?? [])]); e.target.value = ""; }} />
      <input ref={repicker} type="file" accept={VIDEO_ACCEPT} hidden onChange={(e) => { void repick([...(e.target.files ?? [])]); e.target.value = ""; }} />
    </div>
  );
}

/* ---------- A post ---------- */

function PollView({ post, readOnly }: { post: Post; readOnly: boolean }) {
  const poll = post.poll!;
  const voted = Boolean(poll.myVote);
  return (
    <div className="poll">
      <b>{poll.question}</b>
      {poll.options.map((option) => {
        const pct = poll.totalVotes ? Math.round((option.votes / poll.totalVotes) * 100) : 0;
        return (
          <button key={option.id} className={`poll-opt ${poll.myVote === option.id ? "mine" : ""}`} onClick={() => (readOnly ? openUpgrade() : void vote(post, option.id))}>
            {voted ? <i style={{ width: `${pct}%` }} /> : null}
            <span>{option.label}</span>{voted ? <span className="pct">{pct}%</span> : null}
          </button>
        );
      })}
      <span className="faint">{poll.totalVotes === 1 ? "1 vote" : `${poll.totalVotes} votes`}</span>
    </div>
  );
}

/** The body, with its first line as a title when more follows (splitPostBody). */
function PostBody({ html }: { html: string }) {
  const { title, body } = useMemo(() => splitPostBody(html), [html]);
  return (
    <div className="post-text">
      {title ? <RichText html={title} className="rich post-title" /> : null}
      <RichText html={body} className="rich post-body" />
    </div>
  );
}

/*
  A post's pictures and files, laid out as the website's feed does
  (components/feed/FeedAttachments.tsx there). Every picture fills a frame of
  fixed shape: one sits in a 340 × 190 frame, several share a two-column grid
  of squares. The picture is cropped to its frame (object-fit: cover), so there
  is never a frame wider than its picture, which is how a GIF used to get an
  empty grey box beside it. Anything that isn't a picture (a video, a PDF) is a
  file row, as on the website.
*/
function PostMedia({ urls }: { urls: string[] }) {
  const images = urls.filter(isImageUrl);
  const files = urls.filter((url) => !isImageUrl(url));
  const menu = async (event: MouseEvent, url: string, name: string, image: boolean) => {
    event.preventDefault();
    const choice = await ch.menu.popup([
      { id: "look", label: "Quick Look" },
      { id: "save", label: "Save to Downloads…" },
      ...(image ? [{ id: "copy", label: "Copy image address" }] : []),
    ]);
    if (choice === "look") void ch.files.quickLook(url, name);
    if (choice === "save") void ch.files.save(url, name);
    if (choice === "copy") void navigator.clipboard.writeText(url);
  };
  return (
    <>
      {images.length ? (
        <div className={`post-imgs ${images.length > 1 ? "multi" : "one"}`}>
          {images.map((url) => {
            const name = attachmentName(url);
            return (
              <button key={url} className="post-img" title="Click to preview (Quick Look)" onClick={() => void ch.files.quickLook(url, name)} onContextMenu={(e) => void menu(e, url, name, true)}>
                <img src={url} alt="Post attachment" loading="lazy" decoding="async" draggable={false} />
              </button>
            );
          })}
        </div>
      ) : null}
      {files.length ? (
        <div className="post-files">
          {files.map((url) => {
            const name = attachmentName(url);
            return (
              <button key={url} className="post-file" title="Click to preview (Quick Look)" onClick={() => void ch.files.quickLook(url, name)} onContextMenu={(e) => void menu(e, url, name, false)}>
                <span><FileText /></span><b>{name}</b><Download />
              </button>
            );
          })}
        </div>
      ) : null}
    </>
  );
}

/*
  A post's video (docs/post-videos.md on the website): under the words, the
  width of the media area, a 16:9 box with the poster first. It plays here, as
  a DM's or a comment's video does (VideoPlayer, signed the same way), and
  shows "Processing…" until Mux is done (watchPostVideos asks every 4 s).
*/
function PostVideo({ post }: { post: Post }) {
  const video = post.videoAttachments?.[0];
  const status = video?.status;
  useEffect(() => {
    if (status === "processing") watchPostVideos(post);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per video and status, not per render of the post
  }, [post.id, video?.uid, status]);
  if (!video) return null;
  return <div className="post-video"><VideoPlayer video={video} /></div>;
}

/**
 * Editing a post: its words in the post editor, and the pictures and files
 * on it (each with an ×) with the Files button to add more, up to the
 * composer's four.
 */
function PostEditBox({ post, onClose }: { post: Post; onClose: () => void }) {
  const [saving, setSaving] = useState(false);
  const [files] = useState(() => feedKept(post.mediaUrls));
  const check = useCallback((file: File, video: boolean) => feedFileProblem(file, video, "post"), []);
  const staged = useEditAttachments({ surface: "post", files, videos: [], uploadFile: uploadFeedFile, check });

  const after = useSaveWhenUploaded(staged.uploading);
  function cancel() { after.cancel(); staged.discard(); onClose(); }

  async function save(html: string | null, empty: boolean) {
    if (saving) return;
    if (empty && staged.empty && !post.poll) { staged.setError("A post needs some words, a photo or a poll."); return; }
    // Still uploading: saved by itself as soon as they finish.
    if (staged.uploading) { after.later(() => void latest.current(html, empty)); return; }
    if (staged.failed) { staged.setError(UPLOAD_FAILED); return; }
    // Nothing changed: close without stamping "edited" on it.
    if (html === null && !staged.changed) { onClose(); return; }
    setSaving(true);
    staged.setError(null);
    try {
      await editPost(post, html ?? post.body, staged.changed ? staged.result().mediaUrls : undefined);
      onClose();
    } catch (error) {
      staged.setError(serverSentence(error) ?? "Couldn’t save your edit. Try again.");
    } finally {
      setSaving(false);
    }
  }

  const latest = useRef(save);
  latest.current = save;
  return (
    <PostEditor html={post.body} saving={saving || after.waiting} error={staged.error} onSave={(html, empty) => void save(html, empty)} onCancel={cancel}
      attachments={<FeedEditTiles items={staged.items} onRemove={staged.remove} />}
      attach={<AttachButton disabled={saving} onFiles={(list) => void staged.add(list)} />}
      onPasteFiles={(list) => void staged.add(list)} />
  );
}

export function PostCard({ post, user, onOpen }: { post: Post; user: SessionUser; onOpen: (post: Post) => void }) {
  const category = categoryOf(post.filterTag);
  // A category they only read (Wins on a limited plan, the group after its 30 days): reacting and voting are locked.
  const readOnly = !useFeedAccess().canWrite(post.filterTag);
  const own = post.author.id === user.id;
  const staff = user.role === "owner" || user.role === "team";
  // Never your own: reporting yourself is noise for the team's queue, as on the website.
  const canReport = !own && post.author.role !== "system";
  const [editing, setEditing] = useState(false);
  const [reporting, setReporting] = useState(false);

  async function more() {
    const choice = await ch.menu.popup([
      { id: "comments", label: "Open comments" },
      { id: "copy", label: "Copy link" },
      { id: "share", label: "Share…" },
      ...(staff ? [{ id: "pin", label: post.pinned ? "Unpin post" : "Pin post" }] : []),
      // Only the author edits: a moderator can remove a post but not rewrite it.
      ...(own || staff || canReport ? [{ type: "separator" as const }] : []),
      ...(own ? [{ id: "edit", label: "Edit post" }] : []),
      ...(own || staff ? [{ id: "delete", label: "Delete post…" }] : []),
      ...(canReport ? [{ id: "report", label: "Report post…" }] : []),
    ]);
    if (choice === "edit") setEditing(true);
    if (choice === "report") setReporting(true);
    if (choice === "comments") onOpen(post);
    if (choice === "copy") void navigator.clipboard.writeText(`${(await ch.info()).origin}/?post=${post.id}`);
    if (choice === "share") ch.app.share(`${(await ch.info()).origin}/?post=${post.id}`, `${post.author.name} on CreatorHive`);
    if (choice === "pin") {
      try {
        await api(`/api/feed-v2/posts/${post.id}/pin`, { method: "POST", body: { pinned: !post.pinned } });
      } catch {
        window.alert("Could not update the pin. Please try again.");
      }
      void queryClient.invalidateQueries({ queryKey: ["posts"] });
    }
    if (choice === "delete" && window.confirm("Delete this post?\n\nThis removes the post and its comments for everyone.")) {
      try {
        await api(`/api/posts/${post.id}`, { method: "DELETE" });
        patchPost(post.id, () => null);
      } catch {
        window.alert("Couldn't delete the post.");
      }
    }
  }

  return (
    <article className={`card post ${post.pinned ? "pinned" : ""}`}>
      <header>
        <button onClick={() => nav.open({ kind: "profile", id: post.author.id })}><Avatar name={post.author.name} src={post.author.avatarUrl} seed={post.author.id} size={38} /></button>
        <div className="by">
          <span><button className="name" onClick={() => nav.open({ kind: "profile", id: post.author.id })}>{post.author.name}</button><Badge badge={post.author.badge} role={post.author.role} /></span>
          <span className="faint">{ago(post.createdAt)}{post.editedAt ? " · edited" : ""}</span>
        </div>
        <div className="tags">
          {post.pinned ? <span className="tag pin"><Pin />Pinned</span> : null}
          {category ? <span className="tag">{category.emoji} {category.label === "Intros" ? "Intro" : category.label.replace(/s$/, "")}</span> : null}
          <button className="iconbtn" onClick={() => void more()} aria-label="More"><MoreHorizontal /></button>
        </div>
      </header>
      {editing ? <PostEditBox post={post} onClose={() => setEditing(false)} /> : <PostBody html={post.body} />}
      {post.videoAttachments?.length ? <PostVideo post={post} /> : null}
      {post.mediaUrls.length && !editing ? <PostMedia urls={post.mediaUrls} /> : null}
      {post.poll ? <PollView post={post} readOnly={readOnly} /> : null}
      <footer>
        <div className="reacts">
          {POST_REACTIONS.map((emoji) => {
            const r = post.reactions[emoji];
            return (
              <button key={emoji} className={`react ${r?.mine ? "mine" : ""} ${r?.count ? "" : "ghost"}`} onClick={() => (readOnly ? openUpgrade() : void reactToPost(post, emoji))}>
                <span>{emoji}</span>{r?.count ? r.count : null}
              </button>
            );
          })}
        </div>
        <button className="comments-btn" onClick={() => onOpen(post)}>
          <MessageCircle />{post.commentsCount ? (post.commentsCount === 1 ? "1 comment" : `${post.commentsCount} comments`) : "Comment"}
        </button>
      </footer>
      {reporting ? <ReportDialog target={{ type: "post", id: post.id, name: post.author.name }} onClose={() => setReporting(false)} /> : null}
    </article>
  );
}

/* ---------- Comments ---------- */

interface CommentActions {
  onReply: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onReport?: () => void;
}

/**
 * The comment's text with each picked "@Name" highlighted, as channel messages show mentions, and every link clickable:
 * the browser, or the app for our own pages, as a deal's notes (Simon, Dec 24 2026; comments already posted too).
 * Links are found first (lib/linkify.ts), so a link with an "@name" in it stays whole. The rest stays plain text.
 */
function CommentText({ comment, meId }: { comment: Comment; meId: string }) {
  const people = (comment.mentions ?? []).filter((m) => m.name);
  const escaped = people.map((m) => `@${m.name}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length);
  const pattern = escaped.length ? new RegExp(escaped.join("|"), "g") : null;
  function mentions(text: string, key: number): ReactNode {
    if (!pattern) return text;
    const parts: ReactNode[] = [];
    let last = 0;
    for (const match of text.matchAll(pattern)) {
      const person = people.find((m) => `@${m.name}` === match[0])!;
      parts.push(text.slice(last, match.index));
      parts.push(<span key={`${key}-${match.index}`} className={`mention ${person.id === meId ? "self" : ""}`} data-user-id={person.id}>{match[0]}</span>);
      last = match.index + match[0].length;
    }
    parts.push(text.slice(last));
    return parts;
  }
  return <>{splitLinks(comment.body).map((part, i) => part.href
    ? <a key={i} href={part.href} className="text-link" onClick={(e) => { e.preventDefault(); e.stopPropagation(); void openLink(part.href!); }}>{part.text}</a>
    : <Fragment key={i}>{mentions(part.text, i)}</Fragment>)}</>;
}

function CommentRow({ comment, postId, meId, editing, actions, onSaveEdit, onCancelEdit, readOnly }: {
  /** The post's category is one they only read: no Like or Reply. */
  readOnly: boolean;
  meId: string;
  comment: Comment;
  postId: string;
  editing: boolean;
  actions: CommentActions;
  onSaveEdit: (body: string, media?: { mediaUrls: string[]; videoUids: string[]; videoUploadToken?: string }) => Promise<string | null>;
  onCancelEdit: () => void;
}) {
  // The same actions on a right-click, as messages have.
  async function menu() {
    const choice = await ch.menu.popup([
      { id: "copy", label: "Copy text" },
      { id: "reply", label: "Reply" },
      ...(actions.onEdit || actions.onDelete || actions.onReport ? [{ type: "separator" as const }] : []),
      ...(actions.onEdit ? [{ id: "edit", label: "Edit comment" }] : []),
      ...(actions.onDelete ? [{ id: "delete", label: "Delete comment…" }] : []),
      ...(actions.onReport ? [{ id: "report", label: "Report comment…" }] : []),
    ]);
    if (choice === "copy") void navigator.clipboard.writeText(comment.body);
    if (choice === "reply") actions.onReply();
    if (choice === "edit") actions.onEdit?.();
    if (choice === "delete") actions.onDelete?.();
    if (choice === "report") actions.onReport?.();
  }

  return (
    <div className={`comment ${comment.parentCommentId ? "reply" : ""}`} data-comment-id={comment.id}
      onContextMenu={(event) => {
        if (comment.deleted || editing || (event.target as HTMLElement).closest("button, a, textarea")) return;
        if (window.getSelection()?.toString()) return;
        event.preventDefault();
        void menu();
      }}>
      <Avatar name={comment.author.name} src={comment.author.avatarUrl} seed={comment.author.id} size={30} />
      <div>
        {editing ? (
          <CommentEditor postId={postId} comment={comment} onSave={onSaveEdit} onClose={onCancelEdit} />
        ) : (
          <div className="bubble">
            <span className="who"><b>{comment.author.name}</b><Badge badge={comment.author.badge} role={comment.author.role} /></span>
            <div className="selectable" style={{ whiteSpace: "pre-wrap" }}>{comment.deleted ? <i className="faint">Comment deleted</i> : <CommentText comment={comment} meId={meId} />}</div>
            <CommentMedia comment={comment} />
          </div>
        )}
        {!comment.deleted && !editing ? (
          <div className="c-meta">
            <span>{ago(comment.createdAt)}{comment.editedAt ? " · edited" : ""}</span>
            {readOnly ? null : <button className={comment.likedByMe ? "on" : ""} onClick={() => void likeComment(postId, comment)}>Like{comment.likeCount ? ` · ${comment.likeCount}` : ""}</button>}
            {readOnly ? null : <button onClick={actions.onReply}>Reply</button>}
            {actions.onEdit ? <button onClick={actions.onEdit}>Edit</button> : null}
            {actions.onDelete ? <button onClick={actions.onDelete}>Delete</button> : null}
            {actions.onReport ? <button onClick={actions.onReport}>Report</button> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Each top-level comment followed by every reply under it (replies to replies
 * included), oldest first, as the website groups them. A reply whose parent
 * isn't in the list stands on its own.
 */
function groupComments(list: Comment[]) {
  const byId = new Map(list.map((c) => [c.id, c]));
  const rootOf = (comment: Comment) => {
    let current = comment;
    const seen = new Set<string>();
    while (current.parentCommentId && byId.has(current.parentCommentId) && !seen.has(current.id)) {
      seen.add(current.id);
      current = byId.get(current.parentCommentId)!;
    }
    return current.id;
  };
  const roots = list.filter((c) => rootOf(c) === c.id);
  return roots.map((comment) => ({ comment, replies: list.filter((r) => r.id !== comment.id && rootOf(r) === comment.id) }));
}

export function PostSheet({ postId, commentId, user, onClose }: { postId: string; commentId?: string; user: SessionUser; onClose: () => void }) {
  const post = usePost(postId);
  const comments = useComments(postId);
  const [text, setText] = useState("");
  const [replyTo, setReplyTo] = useState<Comment | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [reporting, setReporting] = useState<ReportTarget | null>(null);
  const staff = user.role === "owner" || user.role === "team";
  const box = useRef<HTMLTextAreaElement>(null);
  const feedAccess = useFeedAccess();
  // Until the post loads, as before; then only in a category they write in.
  const readOnly = post.data ? !feedAccess.canWrite(post.data.filterTag) : false;
  const body = useRef<HTMLDivElement>(null);

  // The @ list: everyone in CreatorHive but me, as channels offer (only people with a name and photo, onboarded, signed in).
  const members = useMentionMembers().data;
  const searchPeople = useCallback((query: string) => {
    const q = query.toLowerCase();
    return (members ?? [])
      .filter((m) => m.id !== user.id && (!q || m.name.toLowerCase().startsWith(q) || m.name.toLowerCase().split(/\s+/).some((part) => part.startsWith(q))))
      .map((m) => ({ id: m.id, name: m.name, avatarUrl: m.avatarUrl, sub: m.badge?.label ?? null }));
  }, [members, user.id]);
  const picker = useMentionPicker({ value: text, setValue: setText, input: box, searchPeople });

  // Opened at a comment (Activity, a comment @mention): scrolled to it and lit up once it has loaded.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    // After the post itself has loaded above the comments, so the comment stays where it was scrolled to.
    if (!commentId || shown.current === commentId || !comments.data || (!post.data && !post.isError)) return;
    const el = body.current?.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(commentId)}"]`);
    if (!el) {
      if (!comments.isFetching) shown.current = commentId; // gone (deleted): the post shows anyway
      return;
    }
    shown.current = commentId;
    el.scrollIntoView({ block: "center" });
    el.classList.add("jump-target");
    setTimeout(() => el.classList.remove("jump-target"), 1800);
  }, [commentId, comments.data, comments.isFetching, post.data, post.isError]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && !document.querySelector(".emoji-pop, .gif-pop, .scrim.center") && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  const threads = useMemo(() => groupComments(comments.data ?? []), [comments.data]);

  // The website's rules: anyone replies, the author edits, the author or a moderator deletes, anyone else reports.
  function actionsFor(comment: Comment): CommentActions {
    const mine = comment.author.id === user.id;
    return {
      onReply: () => {
        setReplyTo(comment);
        // A reply to a reply names who it answers, as on the website.
        if (comment.parentCommentId) setText((current) => current.trim() ? current : `@${comment.author.name} `);
        box.current?.focus();
      },
      onEdit: mine ? () => setEditingId(comment.id) : undefined,
      onDelete: mine || staff ? () => void remove(comment) : undefined,
      onReport: !mine && comment.author.role !== "system" ? () => setReporting({ type: "comment", id: comment.id, name: comment.author.name }) : undefined,
    };
  }

  async function remove(comment: Comment) {
    const mine = comment.author.id === user.id;
    const hasReplies = (comments.data ?? []).some((c) => c.parentCommentId === comment.id);
    const detail = hasReplies ? "It will show as “Comment deleted”. The replies to it stay."
      : mine ? "This removes your comment for everyone." : `This removes ${comment.author.name || "this member"}’s comment for everyone.`;
    if (!window.confirm(`Delete this comment?\n\n${detail}`)) return;
    try {
      await deleteComment(postId, comment);
      if (replyTo?.id === comment.id) setReplyTo(null);
    } catch {
      window.alert("Couldn’t delete that comment. Try again.");
    }
  }

  async function saveEdit(comment: Comment, body: string, media?: { mediaUrls: string[]; videoUids: string[]; videoUploadToken?: string }) {
    if (body === comment.body && !media) return null;
    try {
      await editComment(postId, comment, body, media);
      return null;
    } catch (error) {
      return serverSentence(error) ?? "Couldn’t save your edit. Try again.";
    }
  }

  async function send(input: { body: string; mediaUrls: string[]; videoUploadToken?: string; videoUid?: string; videoPreview?: string | null }) {
    rememberPoster(input.videoUid, input.videoPreview);
    try {
      await addComment(postId, input.body, replyTo?.id ?? null, picker.mentionIds(input.body), { mediaUrls: input.mediaUrls, videoUploadToken: input.videoUploadToken });
      setText("");
      setReplyTo(null);
      picker.reset();
      return null;
    } catch (error) {
      return serverSentence(error) ?? "Couldn't add the comment.";
    }
  }

  // Videos still being made playable when the list loads: watch them until they are.
  useEffect(() => { for (const c of comments.data ?? []) watchCommentVideos(postId, c); }, [comments.data, postId]);

  return (
    <div className="scrim side" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="side-sheet wide" role="dialog" aria-label="Post">
        <div className="sheet-head">Post<button className="iconbtn" onClick={onClose} aria-label="Close"><X /></button></div>
        <div className="side-body scroll" ref={body}>
          {post.data ? <PostCard post={post.data} user={user} onOpen={() => box.current?.focus()} /> : post.isError ? <div className="err-state">This post isn't available.</div> : <div className="msgs-skel"><div /><div /></div>}
          <div className="comments">
            {comments.isLoading ? <div className="faint">Loading comments…</div> : null}
            {threads.map(({ comment, replies }) => (
              <div key={comment.id}>
                {[comment, ...replies].map((c) => (
                  <CommentRow key={c.id} readOnly={readOnly} comment={c} postId={postId} meId={user.id} editing={editingId === c.id} actions={actionsFor(c)}
                    onSaveEdit={(body, media) => saveEdit(c, body, media)} onCancelEdit={() => setEditingId(null)} />
                ))}
              </div>
            ))}
            {comments.data?.length === 0 ? <div className="faint">No comments yet. Start the conversation.</div> : null}
          </div>
        </div>
        {readOnly ? <div className="comment-box read-only faint"><Lock />Read-only on your plan.</div> : <div className="comment-box">
          {replyTo ? <div className="replying"><span>Replying to <b>{replyTo.author.name}</b></span><button className="iconbtn" onClick={() => setReplyTo(null)}><X /></button></div> : null}
          <CommentComposer postId={postId} value={text} setValue={setText} box={box} placeholder={replyTo ? `Reply to ${replyTo.author.name}… (@ to mention)` : "Write a comment… (@ to mention)"}
            onChange={(value, caret) => picker.track(value, caret)} onKeyDown={(e) => picker.onKeyDown(e)} extra={picker.list} onSend={send} />
        </div>}
      </aside>
      {reporting ? <ReportDialog target={reporting} onClose={() => setReporting(null)} /> : null}
    </div>
  );
}

/* ---------- Home ---------- */

export function Home({ user, openPostId, commentId }: { user: SessionUser; openPostId?: string | null; commentId?: string }) {
  const access = useFeedAccess();
  const [filter, setFilter] = useState<string>(access.home);
  // A limited plan never sits on All or a locked tab; once the plan is read, it opens on its home tab.
  useEffect(() => {
    if (access.limited ? filter === "all" || !access.canRead(filter) : !access.canRead(filter) && filter !== "all") setFilter(access.home);
  }, [access, filter]);
  /*
    The tabs: the Weekend Starter group first on The Weekend Starter (after
    All for the team); a limited plan's other tabs locked.
  */
  // A Current Commerce creator: their own feed's one tab, nothing else (no All).
  const ownFeed = access.ownFeed;
  const tabs = ownFeed
    ? CATEGORIES.filter((c) => c.key === ownFeed.key)
    : CATEGORIES.filter((c) => (c.key !== WEEKEND_STARTER || access.group) && (c.key !== TEN_DAY || access.tenDayGroup)
      && (c.key !== CURRENT_COMMERCE || access.canRead(c.key)));
  // A group's tab, where a limited plan may post (the Weekend Starter group, the 10-Day Challenge group).
  const groupTab = filter === WEEKEND_STARTER || filter === TEN_DAY || filter === CURRENT_COMMERCE;
  const lockedTab = (key: string) => access.limited && (key === "all" || !access.canRead(key));
  // Who gets a composer, and for what: a limited plan only in the group, on its tab, for its 30 days.
  const allowed = CATEGORIES.map((c) => c.key).filter((key) => access.canWrite(key) && (!access.limited || (groupTab && key === filter)));
  const start: CategoryKey = allowed.includes(filter as CategoryKey) ? (filter as CategoryKey) : allowed.includes("general") ? "general" : allowed[0] ?? "general";
  // A post on its way (kept on this Mac across a restart) opens the composer with it.
  const [writing, setWriting] = useState(() => hasPostDraft(user.id));
  const [openPost, setOpenPost] = useState<string | null>(openPostId ?? null);
  const feed = useFeed(filter);
  const pinned = usePinnedPosts();
  const unread = useUnreadCategories().data ?? {};
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => setOpenPost(openPostId ?? null), [openPostId]);

  useEffect(() => {
    if (filter === "all") return;
    void api("/api/posts/unread", { method: "POST", body: { category: filter } }).then(() => queryClient.invalidateQueries({ queryKey: ["posts-unread"] })).catch(() => {});
  }, [filter]);

  // New post from the menu (⌘⇧N), the button, or Share to Wins (which brings a draft).
  const [draft, setDraft] = useState<{ category: CategoryKey; text: string } | null>(null);
  useEffect(() => {
    const open = (event: Event) => {
      const detail = (event as CustomEvent<{ category: CategoryKey; text: string } | undefined>).detail;
      if (detail) { setDraft(detail); setFilter(access.limited ? access.home : "all"); }
      setWriting(true);
      scroller.current?.scrollTo({ top: 0, behavior: "smooth" });
    };
    window.addEventListener("ch:new-post", open);
    return () => window.removeEventListener("ch:new-post", open);
  }, [access.limited, access.home]);

  const pinnedIds = new Set((filter === "all" ? pinned.data ?? [] : []).map((p) => p.id));
  const posts = (feed.data?.pages.flatMap((p) => p.posts) ?? []).filter((p) => !pinnedIds.has(p.id));

  /*
    New posts while reading (post:created on feed:community): read the newest
    page of this filter and keep what's newer than the top of the feed, not
    mine and not shown. At the very top they go straight in; further down they
    wait behind the "New posts" pill, so nothing moves under the reader.
  */
  const [pending, setPending] = useState<Post[]>([]);
  const live = useRef({ filter, posts, pinnedIds, pending, canRead: access.canRead });
  live.current = { filter, posts, pinnedIds, pending, canRead: access.canRead };
  useEffect(() => setPending([]), [filter]);
  // Shown some other way (a refetch, my own post): no longer new.
  useEffect(() => {
    if (!pending.length) return;
    const shown = new Set(posts.map((p) => p.id));
    if (pending.some((p) => shown.has(p.id))) setPending((all) => all.filter((p) => !shown.has(p.id)));
  }, [posts, pending]);

  const checkNewPosts = useCallback(async () => {
    const asked = live.current.filter;
    const fresh = await newestPosts(asked).catch(() => null);
    const now = live.current;
    if (!fresh || now.filter !== asked) return;
    const newest = Math.max(0, ...now.posts.filter((p) => !p.pinned).slice(0, 5).map((p) => Date.parse(p.createdAt)));
    const known = new Set([...now.posts, ...now.pending].map((p) => p.id));
    const found = fresh.filter((p) => p.author.id !== user.id && !known.has(p.id) && !now.pinnedIds.has(p.id) && !p.pinned && Date.parse(p.createdAt) > newest);
    if (!found.length) return;
    if ((scroller.current?.scrollTop ?? 0) <= 4) prependPosts(asked, found);
    else setPending((all) => [...found.filter((p) => !all.some((x) => x.id === p.id)), ...all]);
  }, [user.id]);

  useEffect(() => onPostCreated((signal) => {
    if (signal?.authorId === user.id) return;
    const { filter: active } = live.current;
    if (signal?.category && active !== "all" && signal.category !== active) return;
    // The group's posts are signalled to everyone; only its members' feeds show them.
    if (signal?.category && !live.current.canRead(signal.category)) return;
    void checkNewPosts();
  }), [checkNewPosts, user.id]);

  // Back from a dropped connection: one catch-up check (no polling).
  useEffect(() => {
    let last = "connected";
    return ch.realtime.onState((state) => {
      if (state === "connected" && last !== "connected") void checkNewPosts();
      last = state;
    });
  }, [checkNewPosts]);

  function showPending() {
    prependPosts(filter, pending);
    setPending([]);
    scroller.current?.scrollTo({ top: 0, behavior: "smooth" });
  }

  return (
    <div className="home">
      <div className="mhead">
        <h1>Home</h1>
        <div className="seg home-tabs">
          {(access.limited && access.group) || ownFeed ? null : <button className={`${filter === "all" ? "on" : ""} ${lockedTab("all") ? "locked" : ""}`} onClick={() => (lockedTab("all") ? openUpgrade() : setFilter("all"))}>{lockedTab("all") ? <Lock className="tab-lock" /> : null}All</button>}
          {tabs.map((c, index) => (
            <span key={c.key} style={{ display: "contents" }}>
              <button className={`${filter === c.key ? "on" : ""} ${lockedTab(c.key) ? "locked" : ""}`} title={lockedTab(c.key) ? `${c.label}: part of the UGC Academy` : c.label}
                onClick={() => (lockedTab(c.key) ? openUpgrade() : setFilter(c.key))}>
                {lockedTab(c.key) ? <Lock className="tab-lock" /> : null}<span>{c.emoji}</span><span className="lbl">{c.label}</span>{!lockedTab(c.key) && unread[c.key] ? <i className="udot" /> : null}
              </button>
              {access.limited && access.group && index === 0 ? <button className={`locked ${filter === "all" ? "on" : ""}`} onClick={() => openUpgrade()}><Lock className="tab-lock" />All</button> : null}
            </span>
          ))}
        </div>
        <div className="acts">{allowed.length ? <button className="btn honey" onClick={() => setWriting(true)}><SquarePen />New post<span className="kbd-in">⇧⌘N</span></button> : null}</div>
      </div>
      <div className="home-body">
        <div className="feed scroll" ref={scroller} onScroll={(e) => {
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 600 && feed.hasNextPage && !feed.isFetchingNextPage) void feed.fetchNextPage();
        }}>
          {pending.length ? (
            <div className="new-posts-pin">
              <button className="new-posts-pill" onClick={showPending}><ArrowUp />{pending.length === 1 ? "1 new post" : `${pending.length} new posts`}</button>
            </div>
          ) : null}
          <div className="feed-col">
            <PaidCard />
            {allowed.length ? (
              <NewPost key={draft?.text ?? "blank"} user={user} open={writing} draft={draft} onOpen={() => setWriting(true)} onClose={() => { setWriting(false); setDraft(null); }}
                allowed={allowed} start={start} prompt={access.limited && start === TEN_DAY ? "Share with the 10-Day Challenge group…" : ownFeed && start === CURRENT_COMMERCE ? "Share with the Current Commerce creators…" : access.limited && start === WEEKEND_STARTER ? "Share with the Weekend Starter group…" : undefined} />
            ) : access.groupEnded && filter === WEEKEND_STARTER ? (
              <div className="card group-ended"><span className="ge-mark"><Lock /></span><p><b>{access.endsAt ? `Your 30 days in the Weekend Starter group ended ${new Date(access.endsAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}.` : "Your 30 days in the Weekend Starter group have ended."}</b><br />You can still read the group. Join the UGC Academy to post again.</p></div>
            ) : null}
            {filter === "all" ? (pinned.data ?? []).map((post) => <PostCard key={post.id} post={post} user={user} onOpen={(p) => setOpenPost(p.id)} />) : null}
            {feed.isLoading ? <div className="msgs-skel"><div /><div /><div /></div> : null}
            {feed.isError ? <div className="err-state">Couldn't load the feed.<button className="btn" onClick={() => void feed.refetch()}>Try again</button></div> : null}
            {posts.map((post) => <PostCard key={post.id} post={post} user={user} onOpen={(p) => setOpenPost(p.id)} />)}
            {feed.isSuccess && posts.length === 0 && pinnedIds.size === 0 ? <div className="empty-state">{filter === TEN_DAY ? (access.canWrite(TEN_DAY) ? "The group is quiet. Say hi, and tell everyone what kind of creator you want to be by day 10." : "No Challenger has posted yet.") : filter === WEEKEND_STARTER ? (access.canWrite(WEEKEND_STARTER) ? "The group is quiet. Post a hello and tell everyone which video you’re filming first." : "Nothing has been posted in the group yet.") : "Nothing here yet."}</div> : null}
            {feed.isFetchingNextPage ? <div className="faint" style={{ textAlign: "center", padding: 12 }}>Loading…</div> : null}
          </div>
        </div>
        <WeekPanel />
      </div>
      {openPost ? <PostSheet postId={openPost} commentId={openPost === openPostId ? commentId : undefined} user={user} onClose={() => { setOpenPost(null); if (openPostId) nav.open({ kind: "feed" }); }} /> : null}
    </div>
  );
}
