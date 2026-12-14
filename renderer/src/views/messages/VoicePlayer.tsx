import { useEffect, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import type { VoiceMemo } from "../../lib/community";

const time = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** The speed pill steps 1× → 1.5× → 2× → 1×, as on the website and phones (Mykel, Dec 14 2026). */
const SPEEDS = [1, 1.5, 2] as const;
const SEEK_STEP_SECONDS = 5;

/**
 * A voice memo: play, the waveform filling as it plays, and the time.
 * Click or drag anywhere on the waveform to jump there; the pill changes the speed.
 */
export function VoicePlayer({ memo }: { memo: VoiceMemo }) {
  const audio = useRef<HTMLAudioElement>(null);
  const wave = useRef<HTMLSpanElement>(null);
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  const [speed, setSpeed] = useState(0);
  const [mediaDuration, setMediaDuration] = useState(0);
  const bars = memo.waveform.length ? memo.waveform : Array.from({ length: 40 }, () => 0.35);
  // The server's length wins: a recording can report Infinity until it's fully read.
  const duration = memo.durationSeconds > 0 ? memo.durationSeconds : mediaDuration;

  useEffect(() => {
    const el = audio.current;
    if (!el) return;
    const tick = () => setAt(el.currentTime);
    const end = () => { setPlaying(false); setAt(0); };
    const meta = () => { if (Number.isFinite(el.duration)) setMediaDuration(el.duration); };
    el.addEventListener("timeupdate", tick);
    el.addEventListener("ended", end);
    el.addEventListener("loadedmetadata", meta);
    return () => { el.removeEventListener("timeupdate", tick); el.removeEventListener("ended", end); el.removeEventListener("loadedmetadata", meta); };
  }, []);

  const seekTo = (seconds: number) => {
    const el = audio.current;
    if (!el) return;
    const clamped = Math.min(Math.max(0, seconds), duration || 0);
    el.currentTime = clamped;
    setAt(clamped);
  };
  const seekRef = useRef(seekTo);
  useEffect(() => { seekRef.current = seekTo; });
  const durationRef = useRef(duration);
  useEffect(() => { durationRef.current = duration; }, [duration]);

  // Click or drag on the waveform; native listeners so the message row's own handlers never see the press.
  useEffect(() => {
    const el = wave.current;
    if (!el) return;
    let pointer: number | null = null;
    const seekAt = (clientX: number) => {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0) return;
      seekRef.current(Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * durationRef.current);
    };
    const down = (event: PointerEvent) => {
      event.stopPropagation();
      if (!event.isPrimary || event.button !== 0) return;
      pointer = event.pointerId;
      el.setPointerCapture(event.pointerId);
      seekAt(event.clientX);
    };
    const move = (event: PointerEvent) => { if (pointer === event.pointerId) seekAt(event.clientX); };
    const up = (event: PointerEvent) => { if (pointer === event.pointerId) pointer = null; };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    return () => {
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
  }, [memo.url]);

  if (!memo.url) return <div className="voice">Voice memo unavailable</div>;
  const progress = duration ? at / duration : 0;
  return (
    <div className="voice">
      <button className="vplay" aria-label={playing ? "Pause" : "Play"} onClick={() => {
        const el = audio.current!;
        if (playing) { el.pause(); setPlaying(false); } else {
          el.playbackRate = SPEEDS[speed];
          el.preservesPitch = true;
          void el.play();
          setPlaying(true);
        }
      }}>{playing ? <Pause /> : <Play />}</button>
      <span
        ref={wave}
        className="wave"
        role="slider"
        tabIndex={0}
        aria-label="Voice message position"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(at)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
          event.preventDefault();
          seekTo(at + (event.key === "ArrowRight" ? SEEK_STEP_SECONDS : -SEEK_STEP_SECONDS));
        }}
      >
        {bars.map((level, i) => <i key={i} className={i / bars.length < progress ? "on" : ""} style={{ height: `${Math.max(12, level * 100)}%` }} />)}
      </span>
      <span className="vtime">{time(playing || at ? at : duration)}</span>
      <button className="vspeed" aria-label={`Playback speed ${SPEEDS[speed]}×`} onClick={() => {
        const next = (speed + 1) % SPEEDS.length;
        setSpeed(next);
        const el = audio.current;
        if (el) { el.playbackRate = SPEEDS[next]; el.preservesPitch = true; }
      }}>{SPEEDS[speed]}×</button>
      <audio ref={audio} src={memo.url} preload="none" />
    </div>
  );
}
