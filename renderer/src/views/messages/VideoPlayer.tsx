import { useEffect, useRef, useState } from "react";
import { Loader2, Play, VideoOff } from "lucide-react";
import { ch } from "../../lib/bridge";
import { localPosters, type VideoAttachment } from "../../lib/community";

const duration = (s: number | null) => (s ? `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}` : "");

/*
  A message video. Mux videos play here (HLS through hls.js; Chromium has no
  native HLS). Older Cloudflare videos open their player in the browser. Old
  Slack videos (`playback: "file"`, kept in R2) are one MP4: <video> plays it.
*/
export function VideoPlayer({ video }: { video: VideoAttachment }) {
  const [playing, setPlaying] = useState(false);
  // An old Slack video whose file is gone (its poster and MP4 went together, Dec 2026) says so, not a black box.
  const [gone, setGone] = useState(false);
  const element = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (!playing || !video.hlsUrl || !element.current) return;
    if (video.playback === "file") {
      element.current.src = video.hlsUrl;
      void element.current.play().catch(() => {});
      return;
    }
    let destroyed = false;
    let hls: { destroy(): void } | null = null;
    void import("hls.js").then(({ default: Hls }) => {
      if (destroyed || !element.current) return;
      if (Hls.isSupported()) {
        const instance = new Hls();
        instance.loadSource(video.hlsUrl!);
        instance.attachMedia(element.current);
        hls = instance;
      } else {
        element.current.src = video.hlsUrl!;
      }
      void element.current.play().catch(() => {});
    });
    return () => {
      destroyed = true;
      hls?.destroy();
    };
  }, [playing, video.hlsUrl, video.playback]);

  if (gone || video.unavailable || video.status === "error") {
    return <div className="video unavailable"><VideoOff />Video unavailable</div>;
  }
  if (video.status === "processing") {
    return (
      <div className="video unavailable processing">
        {video.thumbnailUrl ? <img src={video.thumbnailUrl} alt="" style={{ opacity: .5 }} /> : null}
        <Loader2 className="spin" style={{ position: "relative" }} />
        <span style={{ position: "relative" }}>{video.uploadProgress != null ? `Uploading ${video.uploadProgress}%` : `Processing${video.processingPct ? ` ${Math.round(video.processingPct)}%` : ""}…`}</span>
        {video.uploadProgress != null ? <i className="vbar"><i style={{ width: `${video.uploadProgress}%` }} /></i> : null}
      </div>
    );
  }
  if (playing && video.hlsUrl) {
    return <div className="video"><video ref={element} controls playsInline poster={video.thumbnailUrl ?? undefined} onError={() => { if (video.playback === "file") setGone(true); }} /></div>;
  }
  return (
    <button className="video" onClick={() => (video.hlsUrl ? setPlaying(true) : ch.app.openExternal(video.embedUrl))} title={video.fileName}>
      {localPosters.get(video.uid) ? <img src={localPosters.get(video.uid)} alt="" /> : null}
      {video.thumbnailUrl ? <img src={video.thumbnailUrl} alt="" onError={(e) => {
        if (video.playback === "file") setGone(true);
        else (e.currentTarget as HTMLImageElement).style.display = "none";
      }} /> : null}
      <span className="play"><Play /></span>
      {video.durationSeconds ? <span className="dur">{duration(video.durationSeconds)}</span> : null}
    </button>
  );
}
