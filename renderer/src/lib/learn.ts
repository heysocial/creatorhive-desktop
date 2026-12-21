import { useQuery } from "@tanstack/react-query";
import { api, queryClient } from "./api";

/* Courses, Improve and Resources, as the website's routes send them. */

export interface CourseSummary {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  coverUrl: string | null;
  locked: boolean;
  moduleCount: number;
  lessonCount: number;
  completedCount: number;
}

export interface LessonSummary { id: string; title: string; videoUrl: string | null; durationSeconds: number | null; completed: boolean; /** A 10-Day upsell's bonus PDF (Dec 21 2026). */ bonus?: boolean }
export interface Module { id: string; title: string; description: string | null; lessons: LessonSummary[] }
export interface Course { id: string; title: string; description: string | null; coverUrl: string | null; modules: Module[] }
export interface Lesson { id: string; title: string; body: string; videoUrl: string | null; videoEmbedUrl?: string | null; durationSeconds: number | null; moduleId: string; courseId: string; completed: boolean; /** A 10-Day upsell's bonus PDF: no video box. */ bonus?: boolean }

export const useCourses = () => useQuery({ queryKey: ["courses"], queryFn: async () => (await api<{ courses: CourseSummary[] }>("/api/courses")).courses });
export const useCourse = (id: string) => useQuery({ queryKey: ["course", id], queryFn: async () => (await api<{ course: Course }>(`/api/courses/${id}`)).course });
export const useLesson = (id: string | null) => useQuery({ queryKey: ["lesson", id], enabled: Boolean(id), queryFn: async () => (await api<{ lesson: Lesson }>(`/api/lessons/${id}`)).lesson });

export const percent = (c: CourseSummary) => (c.lessonCount ? Math.round((c.completedCount / c.lessonCount) * 100) : 0);

export async function setComplete(lesson: { id: string; courseId?: string }, courseId: string, completed: boolean) {
  const set = (value: boolean) => {
    queryClient.setQueryData<Course>(["course", courseId], (course) => course && ({
      ...course,
      modules: course.modules.map((m) => ({ ...m, lessons: m.lessons.map((l) => (l.id === lesson.id ? { ...l, completed: value } : l)) })),
    }));
    queryClient.setQueryData<Lesson>(["lesson", lesson.id], (l) => l && ({ ...l, completed: value }));
  };
  set(completed);
  try {
    await api(`/api/lessons/${lesson.id}/complete`, { method: completed ? "POST" : "DELETE" });
    void queryClient.invalidateQueries({ queryKey: ["courses"] });
    void queryClient.invalidateQueries({ queryKey: ["improve"] });
    if (completed) void queryClient.invalidateQueries({ queryKey: ["points"] });
  } catch {
    set(!completed);
  }
}

/* ---------- Video: YouTube and Loom (and old Cloudflare Stream links), as the website plays them ---------- */

export type Embed = { provider: "youtube" | "loom" | "stream" | "mux"; id: string; src: string } | null;

/*
  Mux: lessons uploaded from the course editor (Nov 17 2026). The server sends
  the signed HLS URL as `videoUrl` and Mux's web player, with tokens, as
  `videoEmbedUrl`. Every read mints new tokens, so the first player URL is kept
  per lesson for 6 hours (tokens last 12): a refetch on focus must not reload
  the player under someone watching.
*/
const muxEmbeds = new Map<string, { src: string; at: number }>();
function stableMux(key: string, src: string) {
  const kept = muxEmbeds.get(key);
  if (kept && kept.src.split("?")[0] === src.split("?")[0] && Date.now() - kept.at < 6 * 3600_000) return kept.src;
  muxEmbeds.set(key, { src, at: Date.now() });
  return src;
}

export function embedFor(url: string | null, embedUrl?: string | null, lessonId = ""): Embed {
  if (!url) return null;
  let u: URL;
  try { u = new URL(url.trim()); } catch { return null; }
  if (u.protocol === "https:" && u.hostname === "stream.mux.com") {
    const id = u.pathname.replace(/^\//, "").replace(/\.m3u8$/, "");
    if (!/^[A-Za-z0-9]{20,80}$/.test(id)) return null;
    const token = u.searchParams.get("token");
    const fallback = `https://player.mux.com/${id}${token && /^[\w.-]+$/.test(token) ? `?playback-token=${token}` : ""}`;
    const given = embedUrl && embedUrl.startsWith(`https://player.mux.com/${id}`) ? embedUrl : fallback;
    return { provider: "mux", id, src: stableMux(`${lessonId}:${id}`, given) };
  }
  const host = u.hostname.replace(/^www\./, "").replace(/^m\./, "");
  if (host === "youtu.be") {
    const id = u.pathname.slice(1).split("/")[0];
    return id ? { provider: "youtube", id, src: youtubeSrc(id) } : null;
  }
  if (host.endsWith("youtube.com") || host.endsWith("youtube-nocookie.com")) {
    const id = u.searchParams.get("v") ?? /\/(embed|shorts|live|v)\/([\w-]{6,})/.exec(u.pathname)?.[2];
    return id ? { provider: "youtube", id, src: youtubeSrc(id) } : null;
  }
  if (host.endsWith("loom.com")) {
    const id = /\/(share|embed)\/([0-9a-f]{20,})/i.exec(u.pathname)?.[2];
    return id ? { provider: "loom", id, src: `https://www.loom.com/embed/${id}?hide_owner=true&hide_share=true&hide_title=true` } : null;
  }
  const stream = /([0-9a-f]{32})/i.exec(u.pathname)?.[1];
  if (stream && (host.endsWith("videodelivery.net") || host.endsWith("cloudflarestream.com"))) {
    return { provider: "stream", id: stream, src: `https://iframe.videodelivery.net/${stream}` };
  }
  return null;
}

/* enablejsapi lets the app read the time for timestamped notes and seek to them. */
const youtubeSrc = (id: string) => `https://www.youtube.com/embed/${id}?rel=0&modestbranding=1&enablejsapi=1`;

/* ---------- Timestamped lesson notes ----------
   On the server (/api/lessons/<id>/notes) once that ships; until then, and
   whenever it can't be reached, kept on this Mac. Notes made on the Mac move
   up to the server the first time it answers. */

export interface LessonNote { id: string; at: number | null; text: string; createdAt: string }
const noteKey = (lessonId: string) => `ch.lesson-notes.${lessonId}`;
export function loadNotes(lessonId: string): LessonNote[] {
  try { return JSON.parse(localStorage.getItem(noteKey(lessonId)) ?? "[]"); } catch { return []; }
}
export function saveNotes(lessonId: string, notes: LessonNote[]) {
  try { localStorage.setItem(noteKey(lessonId), JSON.stringify(notes)); } catch { /* storage full or blocked */ }
}
export async function serverNotes(lessonId: string): Promise<LessonNote[] | null> {
  try {
    const { notes } = await api<{ notes: { id: string; atSeconds: number | null; body: string; createdAt: string }[] }>(`/api/lessons/${lessonId}/notes`);
    const local = loadNotes(lessonId);
    if (local.length) {
      // Move this Mac's notes up once, then forget them here.
      for (const n of local) await api(`/api/lessons/${lessonId}/notes`, { method: "POST", body: { body: n.text, atSeconds: n.at } }).catch(() => null);
      saveNotes(lessonId, []);
      return serverNotes(lessonId);
    }
    return notes.map((n) => ({ id: n.id, at: n.atSeconds, text: n.body, createdAt: n.createdAt }));
  } catch {
    return null; // not shipped yet, or offline: notes stay on this Mac
  }
}

export const stamp = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/** The lesson someone was last on, per course, for "Continue where you left off". */
export function rememberLesson(courseId: string, lessonId: string) {
  try {
    localStorage.setItem(`ch.course.last.${courseId}`, lessonId);
    localStorage.setItem("ch.course.last", JSON.stringify({ courseId, lessonId }));
  } catch { /* fine */ }
}
export function lastLesson(): { courseId: string; lessonId: string } | null {
  try { return JSON.parse(localStorage.getItem("ch.course.last") ?? "null"); } catch { return null; }
}
export function lastLessonIn(courseId: string) {
  try { return localStorage.getItem(`ch.course.last.${courseId}`); } catch { return null; }
}

/* ---------- Improve ---------- */

export interface MilestoneItem { id: string; label: string; mode: "manual" | "auto"; completed: boolean }
export interface Milestone { id: string; number: string; title: string; beeLabel: string | null; completed: boolean; current: boolean; locked: boolean; completedCount: number; totalCount: number; items: MilestoneItem[] }
export interface Improve {
  /** UGC Starter only (creatorhive-app docs/starter-track.md); null or missing for everyone else. */
  starter?: import("./starter").StarterTrack | null;
  /** The 10-Day plan (a Challenger): Improve is its two AI tools; null or missing for everyone else. Servers from Nov 25 2026. */
  tenDay?: { scriptWriter: import("./starter").ScriptAllowance | null } | null;
  grade: { overallPercentage: number; coursePercentage: number; apPercentage: number; completedLessons: number; totalLessons: number; completedItems: number; totalItems: number };
  activationPoints: Milestone[];
  completedStages: number;
}
export const useImprove = () => useQuery({ queryKey: ["improve"], queryFn: async () => (await api<{ data: Improve }>("/api/improve")).data });

export interface ImproveResource { id: string; slug: string; title: string; description: string; type: string; icon: string; flagship?: boolean; mode: string; externalUrl?: string }
export const useImproveResources = () => useQuery({
  queryKey: ["improve", "resources"],
  staleTime: 60 * 60_000,
  retry: false,
  queryFn: async () => {
    try { return (await api<{ content: { resources: ImproveResource[] } }>("/api/improve/resources/content")).content.resources; } catch { return null; }
  },
});

/**
 * "Module 3 · Title" by position, leaving out a section of only 10-Day bonus lessons ("Your bonuses", Dec 21 2026):
 * it shows just its title, and the Days keep their numbers.
 */
export function moduleLabels(modules: Array<{ title: string; lessons: Array<{ bonus?: boolean }> }>): string[] {
  let n = 0;
  return modules.map((m) => (m.lessons.length > 0 && m.lessons.every((l) => l.bonus) ? m.title : `Module ${++n} · ${m.title}`));
}
