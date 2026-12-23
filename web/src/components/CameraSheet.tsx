import { useEffect, useRef, useState } from "preact/hooks";
import { scannedCode, type CameraAction, type CameraActionResult, type CameraAutoShutterConfig, type CameraFrame, type CameraPhoto, type CameraScanFormat, type CameraScanResult, type CameraUndoLastResult } from "@strut/kit/camera";
import { pageHaptics } from "../app-host";
import { codeReader, containPoint, coverPoint, scanTarget, type Point } from "../code-reader";
import { useHostWords } from "../use-host-words";
import { sharedCamera } from "../camera-stream";
import { captureCrop, streamKey, streamSize } from "../camera-frame";
import {
  CAMERA_SHOTS_AHEAD,
  CARD_HEIGHT,
  CARD_WIDTH,
  PILE_MAX,
  canOpenPilePreview,
  cardCrop,
  deletePilePreview,
  flyFrom,
  handover,
  initialPilePreview,
  keepPilePreview,
  onPileShotAdded,
  openPilePreview,
  type Handover,
  type PileCard,
} from "../camera-pile";
import {
  acquireScreenWakeLock,
  advanceAutoShutter,
  autoShutterProgress,
  canAutoTick,
  initialAutoShutter,
  pauseAutoShutter,
  selectPace,
  toggleAutoPause,
  type AutoShutterState,
} from "../camera-timer";

// ── The host's camera (@strut/kit/camera) ──────────────────────────────────
//
// An app's frame is an opaque-origin document, and the browser gives it no
// camera. So strut draws the camera here, in its own page, over the frame —
// as it draws the payment and sign-in sheets — when the page asks for a photo
// (`useCamera().capture()`). The stream never reaches the page: the person
// takes a shot, looks at it, and only "Use photo" hands that one JPEG over —
// or, when the page asked with `review: false`, the shutter hands it over at
// once (one tap a photo: the pages of a book). An app may add `actions`
// beside the shutter (a book's "Finish book"): a tap closes the sheet and
// answers { action: id }, not on the Retake / Use photo screen. Every shot flashes, and the
// shutter waits for the camera's first frame. Cancel, or the page going away,
// answers null. In the page's language (../words).
//
// ONE TAP A PHOTO keeps the sheet up (../camera-pile): AppHost leaves it open
// a moment after each such photo and the page's next ask (`ask`) takes it
// over, so the camera never blinks between pages. The shutter never waits
// for a photo to reach the page: each shot waits in `handover` while its
// JPEG is made, and goes to the page's next ask, oldest first (an Android
// phone takes seconds to make one, and the shutter stayed grey meanwhile).
// An action tapped after them goes after them. Each shot shrinks into a
// page-shaped card that flies to the bar's right, where the last few lie in
// a pile: the person sees every page taken go somewhere, where before it
// only blinked and seemed lost.
//
// The shot shows the moment it is taken: the video stops on that frame while
// the JPEG is made behind it (a phone's web view takes seconds to encode one,
// and the live picture kept moving meanwhile, as if nothing was taken), and
// Use photo waits for it only if it is not done yet. The camera stays on
// while the person looks, so Retake is the live picture again at once.
//
// SCAN MODE (`scan`, off unless the page asks): a reticle over the live
// picture says a code is expected, the frames are read as they come
// (../code-reader: the browser's BarcodeDetector, else zxing-cpp), and the
// first code of a format the page asked for is outlined where it is, held a
// moment so the person sees it caught (and feels it: one short vibration
// where the page can play one — Peel, a phone's browser; nothing on iOS
// Safari, and never a sound), and answered as { code } — no shutter.
// The shutter stays, for a photo when nothing reads.

export { photoSize, streamSize } from "../camera-frame";

const base64Of = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(r.error ?? new Error("could not read the photo"));
    r.readAsDataURL(blob);
  });

type Size = { width: number; height: number };
/** What goes to the page's ask: a shot (its JPEG still being made), an action's tap, or undo-last. */
type Shot = ({ jpeg: Promise<Blob | null> } & Size) | { action: string } | { undoLast: true };

/** The pause between two reads of the live picture, and how long a code read
 *  stays outlined before the sheet hands it over. */
export const SCAN_EVERY_MS = 120;
export const SCAN_HOLD_MS = 450;

export function CameraSheet(props: {
  /** Who asks: the app's title. */
  app: string;
  facing: "environment" | "user";
  maxSide: number;
  title?: string;
  /** Retake / Use photo before the page gets it; false: the shutter hands it over. */
  review: boolean;
  /** Buttons the page adds beside the shutter, on the live viewfinder only. */
  actions?: CameraAction[];
  /** Read codes of these formats off the live picture (scan mode). */
  scan?: { formats: CameraScanFormat[] };
  /** One tap a photo: each shot flies to a pile beside the shutter (the page's `pile`, on unless false). */
  pile?: boolean;
  /** A light buzz at each shot, a firmer one when a code reads (the page's `haptics`, on unless false). */
  haptics?: boolean;
  /** With `review: false`: optional hands-free auto-shutter timer (Off / 2s / 3s / 4s, plus pause). */
  autoShutter?: CameraAutoShutterConfig;
  /** With `review: false` and `pile` enabled: make the pile tappable to preview and optionally delete the last shot. */
  pileReview?: boolean;
  /** Viewfinder and capture framing: `"full"` (default, full native frame with `object-fit: contain`) or `"portrait"` (3:4). */
  frame?: CameraFrame;
  /** Which of the page's asks this is: a new one, the sheet still up, takes the next shot waiting.
   *  On the sheet as `data-ask`, where a journey's `shoot` sees the next ask take it over. */
  ask?: number;
  onDone: (photo: CameraPhoto | CameraActionResult | CameraScanResult | CameraUndoLastResult | null) => void;
}) {
  const frame: CameraFrame = props.frame ?? "full";
  const words = useHostWords();
  const video = useRef<HTMLVideoElement>(null);
  /** The pile's place, where each card lands (one tap a photo). */
  const pileSlot = useRef<HTMLElement | null>(null);
  /** The last few shots of this sitting, newest last; `fly` while one is landing. */
  const [pile, setPile] = useState<PileCard[]>([]);
  const [pilePreview, setPilePreview] = useState(initialPilePreview);
  const pilePreviewRef = useRef(pilePreview);
  pilePreviewRef.current = pilePreview;
  const pileCount = useRef(0);
  const [error, setError] = useState<string | null>(null);
  /** The shot being looked at: its JPEG, made in the background. */
  const [shot, setShot] = useState<({ jpeg: Promise<Blob | null> } & Size) | null>(null);
  const [busy, setBusy] = useState(false);
  // The camera has a frame to take: until then a tap would take nothing.
  const [ready, setReady] = useState(false);
  // Each shot's flash, so the person sees it was taken.
  const [flash, setFlash] = useState(0);
  // Scan mode: the code caught, outlined in the viewfinder's coordinates.
  const [caught, setCaught] = useState<{ value: string; outline: Point[] } | null>(null);

  // The camera, while the sheet is open: the page's held stream
  // (../camera-stream), so the next photo asks the browser for nothing.
  useEffect(() => {
    setReady(false);
    const camera = sharedCamera();
    if (!camera) return void setError(words.noCamera);
    const size = streamSize(props.maxSide, frame);
    const el = video.current;
    let gone = false;
    const hold = camera.hold(streamKey(props.facing, props.maxSide, frame), {
      video: { facingMode: props.facing, ...size, frameRate: { ideal: 30, max: 30 } },
      audio: false,
    });
    hold.stream
      .then((s) => {
        if (!gone && el) el.srcObject = s;
      })
      .catch((err: unknown) => {
        if (!gone) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      gone = true;
      if (el) el.srcObject = null;
      hold.release();
    };
  }, [props.facing, props.maxSide, frame]);

  // Scan mode: read the live picture until a code of a format asked for reads.
  const formats = props.scan?.formats.join(",");
  useEffect(() => {
    if (!props.scan || !ready) return;
    const asked = props.scan.formats;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (reader: Awaited<ReturnType<typeof codeReader>>) => {
      const v = video.current;
      if (stopped || !v) return;
      // Not while a shot is looked at or on its way: the code is for an ask nothing else answers.
      if (v.videoWidth && !v.paused && !pilePreviewRef.current.previewing && shots.current!.idle) {
        const found = await reader.detect(v).catch(() => []);
        if (stopped) return;
        for (const f of found) {
          const code = scannedCode(f.format, f.value, asked);
          if (!code) continue;
          // A shot taken meanwhile goes first; read again for the page's next ask.
          if (!shots.current!.claim()) break;
          stopped = true;
          const box = v.getBoundingClientRect();
          const mapPoint = frame === "full" ? containPoint : coverPoint;
          if (props.haptics !== false) pageHaptics()?.play("heavy");
          setCaught({ value: code.code.value, outline: f.corners.map((p) => mapPoint(p, { width: v.videoWidth, height: v.videoHeight }, box)) });
          timer = setTimeout(() => props.onDone(code), SCAN_HOLD_MS);
          return;
        }
      }
      timer = setTimeout(() => void tick(reader), SCAN_EVERY_MS);
    };
    // A reader that cannot load leaves the shutter: the photo still works.
    codeReader(asked).then((r) => void tick(r), () => undefined);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [formats, ready]);

  // What the sheet hands the page, one per ask (../camera-pile `handover`):
  // each shot once its JPEG is made, and an action tapped after them. Kept
  // outside state, so a second tap is counted even in the frame before the
  // buttons change.
  const latest = useRef(props);
  latest.current = props;
  const gone = useRef(false);
  useEffect(() => () => void (gone.current = true), []);
  const [ahead, setAhead] = useState(0);
  const [finishing, setFinishing] = useState(false);
  const shots = useRef<Handover<Shot> | null>(null);
  shots.current ??= handover<Shot>(
    async (s) => {
      if (gone.current) return;
      if ("action" in s) return latest.current.onDone({ action: s.action });
      if ("undoLast" in s) return latest.current.onDone({ undoLast: true });
      setBusy(true);
      // Let the loading state paint before the heavy part (waiting on the
      // JPEG, reading it to base64) can keep the main thread.
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      const blob = await s.jpeg;
      if (!blob) throw new Error("could not make the photo");
      const data = await base64Of(blob);
      if (!gone.current) latest.current.onDone({ name: "photo.jpg", mediaType: "image/jpeg", data, width: s.width, height: s.height });
    },
    (err) => {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    },
    setAhead,
  );
  // The page's ask, and each next one with the sheet still up: the oldest shot waiting goes to it.
  useEffect(() => {
    setBusy(false);
    shots.current!.asked();
  }, [props.ask]);
  /** The page's own button: after the shots on their way, and the last thing the sheet hands it. */
  const act = (id: string) => {
    setFinishing(true);
    shots.current!.add({ action: id });
  };
  /** The shot, as a small card that flies from the middle of the viewfinder
   *  to the pile. Small enough to make at once, before the JPEG is. */
  const toPile = (shot: HTMLCanvasElement) => {
    const crop = cardCrop(shot.width, shot.height);
    const card = document.createElement("canvas");
    card.width = CARD_WIDTH;
    card.height = CARD_HEIGHT;
    card.getContext("2d", { alpha: false })!.drawImage(shot, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, CARD_WIDTH, CARD_HEIGHT);
    const slot = pileSlot.current?.getBoundingClientRect();
    const view = video.current?.getBoundingClientRect();
    const fly = slot && view ? flyFrom(view, slot) : null;
    const id = ++pileCount.current;
    setPile((p) => [...p.slice(1 - PILE_MAX), { id, src: card.toDataURL("image/jpeg", 0.7), fly }]);
    setPilePreview(onPileShotAdded);
  };
  const landed = (id: number) => setPile((p) => p.map((c) => (c.id === id ? { ...c, fly: null } : c)));

  const take = () => {
    const v = video.current;
    if (!v?.videoWidth || shot || caught || finishing || pilePreviewRef.current.previewing || shots.current!.waiting >= CAMERA_SHOTS_AHEAD) return;
    setFlash((n) => n + 1);
    // Felt as well as seen, where the page can play one (Peel, a phone's browser).
    if (props.haptics !== false) pageHaptics()?.play("light");
    const crop = captureCrop({ width: v.videoWidth, height: v.videoHeight }, v.getBoundingClientRect(), frame, props.maxSide);
    const size = { width: crop.width, height: crop.height };
    const c = document.createElement("canvas");
    c.width = crop.width;
    c.height = crop.height;
    c.getContext("2d", { alpha: false })!.drawImage(v, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, crop.width, crop.height);
    const jpeg = new Promise<Blob | null>((resolve) => c.toBlob(resolve, "image/jpeg", 0.88));
    if (!props.review) {
      if (props.pile !== false) toPile(c);
      // On its way behind the shutter, which is free at once for the next page.
      return shots.current!.add({ jpeg, ...size });
    }
    // The picture stops on the shot at once; the JPEG is made behind it.
    v.pause();
    setShot({ jpeg, ...size });
  };
  const retake = () => {
    setShot(null);
    void video.current?.play().catch(() => undefined);
  };

  // Continuous auto-shutter timer (../camera-timer): lives in CameraSheet so
  // pace and pause persist across `review: false` asks with no extra IPC.
  const autoEnabled = !props.review && !!props.autoShutter;
  const [timer, setTimer] = useState<AutoShutterState>(() => initialAutoShutter(autoEnabled ? props.autoShutter!.defaultSec : 0));
  const timerRef = useRef(timer);
  timerRef.current = timer;
  const updateTimer = (fn: (s: AutoShutterState) => AutoShutterState) => {
    const next = fn(timerRef.current);
    if (next === timerRef.current) return;
    timerRef.current = next;
    setTimer(next);
  };
  const takeRef = useRef(take);
  takeRef.current = take;
  const [hidden, setHidden] = useState(() => (typeof document !== "undefined" ? document.visibilityState === "hidden" : false));

  // If the page's next ask turns autoShutter off or switches to review mode, reset to Off.
  useEffect(() => {
    if (!autoEnabled) updateTimer(() => initialAutoShutter(0));
  }, [autoEnabled]);

  // Auto-pause when the app is backgrounded so shots never fire unseen.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      const isHidden = document.visibilityState === "hidden";
      setHidden(isHidden);
      if (isHidden) updateTimer(pauseAutoShutter);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Auto-pause on capture/camera errors or when finishing via an action button.
  useEffect(() => {
    if (error || finishing) updateTimer(pauseAutoShutter);
  }, [error, finishing]);

  // Keep the screen awake while auto-shutter is actively running (gracefully ignored where unsupported).
  const autoRunning = autoEnabled && timer.paceSec > 0 && !timer.paused && !hidden && !error && !finishing && !pilePreview.previewing;
  useEffect(() => {
    if (!autoRunning) return;
    return acquireScreenWakeLock();
  }, [autoRunning]);

  // Freeze countdown on JPEG backpressure (`ahead >= CAMERA_SHOTS_AHEAD`), errors, previewing, or not ready.
  const autoBlocked = !!error || !!shot || !!caught || finishing || !!pilePreview.previewing || ahead >= CAMERA_SHOTS_AHEAD;
  const shouldTick = canAutoTick(timer, { enabled: autoEnabled, ready, blocked: autoBlocked, hidden });
  useEffect(() => {
    if (!shouldTick) return;
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(250, Math.max(0, now - last));
      last = now;
      const res = advanceAutoShutter(timerRef.current, dt);
      timerRef.current = res.state;
      setTimer(res.state);
      if (res.fire) takeRef.current();
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [shouldTick, timer.paceSec]);

  const autoActive = autoEnabled && timer.paceSec > 0;
  const autoShown = autoEnabled && !shot && !caught;
  const [pickerOpen, setPickerOpen] = useState(false);
  useEffect(() => {
    if (!autoShown || finishing) setPickerOpen(false);
  }, [autoShown, finishing]);

  // Opt-in tappable pile preview/delete for the single most recent shot (`pileReview: true`).
  const pileReviewEnabled = !props.review && props.pile !== false && !!props.pileReview;
  const pileInteractive = canOpenPilePreview(pileReviewEnabled, pile, pilePreview) && !finishing && !caught && !shot;
  useEffect(() => {
    if (!pileReviewEnabled || finishing || caught || shot) setPilePreview(keepPilePreview);
  }, [pileReviewEnabled, finishing, caught, shot]);
  useEffect(() => {
    if (!pilePreview.previewing || typeof window === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPilePreview(keepPilePreview);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pilePreview.previewing]);
  const handleOpenPilePreview = () => {
    if (!pileInteractive) return;
    // Immediately pause auto-shutter (if running) so no shot fires while inspecting.
    updateTimer(pauseAutoShutter);
    setPickerOpen(false);
    setPilePreview((s) => openPilePreview(pile, s));
  };
  const handleKeepPilePreview = () => {
    // Keep auto-shutter paused when returning to the viewfinder.
    setPilePreview(keepPilePreview);
  };
  const handleDeletePilePreview = () => {
    const res = deletePilePreview(pile, pilePreview);
    if (!res.deleted) return;
    setPile(res.pile);
    setPilePreview(res.state);
    shots.current!.add({ undoLast: true });
  };
  const { remainingRatio, remainingSec } = autoShutterProgress(timer);
  const ringRadius = 41;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - remainingRatio);
  const shutterClick = () => {
    if (pickerOpen) setPickerOpen(false);
    if (autoActive) return updateTimer(toggleAutoPause);
    take();
  };
  const pickPace = (sec: number) => {
    updateTimer((s) => selectPace(s, sec));
    setPickerOpen(false);
  };
  const shutterLabel = autoActive ? (timer.paused ? words.resumeAutoShutter : words.pauseAutoShutter) : words.takePhoto;
  const shutterDisabled = !!error || !ready || !!caught || finishing || (!autoActive && ahead >= CAMERA_SHOTS_AHEAD);
  const timerTriggerLabel = !autoActive
    ? `${words.autoShutter}: ${words.autoOff}`
    : timer.paused
      ? `${words.autoShutter}: ${timer.paceSec}s, ${words.autoPaused}`
      : `${words.autoShutter}: ${timer.paceSec}s`;
  const timerTriggerClass = `camera-timer-trigger${
    !autoActive ? (pickerOpen ? " is-open" : " is-off") : timer.paused ? " is-paused" : " is-running"
  }`;

  return (
    <div class="camera-sheet" role="dialog" aria-label={`${props.app} ${props.scan ? words.asksForCode : words.asksForPhoto}`} data-testid="camera-sheet" data-ask={props.ask} data-frame={frame}>
      {autoShown && pickerOpen && (
        <div class="camera-timer-backdrop" data-testid="camera-timer-backdrop" onClick={() => setPickerOpen(false)} />
      )}
      <div class="camera-head">
        <div class={`camera-top${autoShown ? " has-timer" : ""}`}>
          <div class="camera-top-left">
            <button type="button" class="camera-cancel" onClick={() => props.onDone(null)}>{words.cancel}</button>
          </div>
          <div class="camera-asks">
            {autoShown ? (
              <span class="camera-app-name">{props.app}</span>
            ) : (
              <>
                <strong>{props.app}</strong> {props.scan ? words.asksForCode : words.asksForPhoto}
              </>
            )}
            {/* Keyed by its words, so a new title (the next page's) comes in, not just changes. */}
            {props.title && !shot && <div key={props.title} class="camera-title">{props.title}</div>}
          </div>
          {autoShown && (
            <div class="camera-top-right">
              <button
                type="button"
                class={timerTriggerClass}
                aria-label={timerTriggerLabel}
                aria-expanded={pickerOpen}
                data-testid="camera-timer-trigger"
                disabled={finishing}
                onClick={() => setPickerOpen((open) => !open)}
              >
                {autoActive && timer.paused ? (
                  <>
                    <span class="camera-timer-paused-dot" aria-hidden="true" />
                    <span data-testid="camera-paused">{timer.paceSec}s · {words.autoPaused}</span>
                  </>
                ) : (
                  <>
                    <svg class="camera-timer-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <line x1="10" y1="2" x2="14" y2="2" />
                      <line x1="12" y1="14" x2="15.5" y2="10.5" />
                      <circle cx="12" cy="14" r="8" />
                    </svg>
                    {autoActive && <span>{timer.paceSec}s</span>}
                  </>
                )}
              </button>
            </div>
          )}
        </div>
        {autoShown && (
          <div class={`camera-timer-drawer${pickerOpen ? " is-open" : ""}`} aria-hidden={!pickerOpen} data-testid="camera-pace">
            <span class="camera-timer-drawer-label">{words.autoShutter}</span>
            <div class="camera-timer-options" role="group" aria-label={words.autoShutter}>
              <button
                type="button"
                class={`camera-pace-btn${timer.paceSec === 0 ? " is-active" : ""}`}
                aria-pressed={timer.paceSec === 0}
                data-testid="camera-pace-0"
                disabled={finishing}
                tabIndex={pickerOpen ? 0 : -1}
                onClick={() => pickPace(0)}
              >
                {words.autoOff}
              </button>
              {props.autoShutter!.paces.map((sec) => (
                <button
                  type="button"
                  key={sec}
                  class={`camera-pace-btn${timer.paceSec === sec ? " is-active" : ""}`}
                  aria-pressed={timer.paceSec === sec}
                  data-testid={`camera-pace-${sec}`}
                  disabled={finishing}
                  tabIndex={pickerOpen ? 0 : -1}
                  onClick={() => pickPace(sec)}
                >
                  {sec}s
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      <div class="camera-stage">
        <div class={`camera-frame is-${frame}`} data-testid="camera-frame" data-frame={frame}>
          <video ref={video} class="camera-media" autoPlay playsInline muted onLoadedData={() => setReady(true)} />
          {frame === "portrait" && !props.scan && !shot && !error && (
            <div class="camera-guide" aria-hidden="true" data-testid="camera-guide" />
          )}
          {props.scan && !shot && (
            <div class={`camera-scan${caught ? " is-caught" : ""}`} data-testid="camera-scan">
              {caught && caught.outline.length > 2 && (
                <svg class="camera-scan-outline" aria-hidden="true">
                  <polygon points={caught.outline.map((p) => `${p.x},${p.y}`).join(" ")} />
                </svg>
              )}
              <div class={`camera-reticle${scanTarget(props.scan.formats) === "qr" ? " is-square" : ""}`} aria-hidden="true">
                {!caught && <div class="camera-reticle-line" />}
              </div>
              <div class="camera-scan-hint" role="status">
                {caught ? `${words.scanFound}: ${caught.value}` : words.scanHint(scanTarget(props.scan.formats))}
              </div>
            </div>
          )}
          {flash > 0 && <div key={flash} class="camera-flash" />}
        </div>
        {error && <div class="camera-error">{words.camera}: {error}</div>}
      </div>
      <div class="camera-bar">
        {shot ? (
          <>
            <button type="button" class="camera-btn" disabled={busy} onClick={retake}>{words.retake}</button>
            <button type="button" class={`camera-btn is-primary${busy ? " is-busy" : ""}`} disabled={busy} aria-busy={busy} onClick={() => void (shots.current!.waiting || shots.current!.add(shot))}>
              {busy && <span class="camera-spinner" aria-hidden="true" />}
              {words.usePhoto}
            </button>
          </>
        ) : (
          <>
            <div class="camera-actions">
              {props.actions?.map((a) => (
                <button type="button" key={a.id} class="camera-action" data-testid={`camera-action-${a.id}`} disabled={finishing} onClick={() => act(a.id)}>{a.label}</button>
              ))}
            </div>
            <div class="camera-shutter-wrap">
              {autoActive && (
                <svg class={`camera-countdown-ring${timer.paused ? " is-paused" : ""}`} viewBox="0 0 88 88" aria-hidden="true" data-testid="camera-countdown-ring">
                  <circle class="camera-countdown-track" cx="44" cy="44" r={ringRadius} />
                  <circle
                    class="camera-countdown-progress"
                    cx="44"
                    cy="44"
                    r={ringRadius}
                    stroke-dasharray={ringCircumference}
                    stroke-dashoffset={ringOffset}
                  />
                </svg>
              )}
              <button
                type="button"
                class={`camera-shutter${autoActive ? (timer.paused ? " is-auto is-paused" : " is-auto is-running") : ""}`}
                aria-label={shutterLabel}
                disabled={shutterDisabled}
                onClick={shutterClick}
              >
                {autoActive && (
                  timer.paused ? (
                    <svg class="camera-shutter-icon" viewBox="0 0 24 24" aria-hidden="true">
                      <polygon points="8,5 20,12 8,19" fill="currentColor" />
                    </svg>
                  ) : (
                    <>
                      <svg class="camera-shutter-icon camera-shutter-pause" viewBox="0 0 24 24" aria-hidden="true">
                        <rect x="6" y="5" width="4.5" height="14" rx="1.5" fill="currentColor" />
                        <rect x="13.5" y="5" width="4.5" height="14" rx="1.5" fill="currentColor" />
                      </svg>
                      <span class="camera-countdown-num" aria-hidden="true">{remainingSec}</span>
                    </>
                  )
                )}
              </button>
            </div>
            {props.review || props.pile === false ? (
              <div class="camera-actions-balance" aria-hidden="true" />
            ) : (
              <div class="camera-pile-side" aria-hidden={!pileInteractive || undefined}>
                {pileInteractive ? (
                  <button
                    type="button"
                    class="camera-pile is-tappable"
                    ref={(el) => { pileSlot.current = el; }}
                    data-testid="camera-pile"
                    aria-label={words.previewLastPhoto}
                    onClick={handleOpenPilePreview}
                  >
                    {pile.map((c) => (
                      <img
                        key={c.id}
                        src={c.src}
                        alt=""
                        class={`camera-pile-card${c.fly ? " is-flying" : ""}`}
                        style={c.fly ? { "--fly-x": `${c.fly.x}px`, "--fly-y": `${c.fly.y}px`, "--fly-s": String(c.fly.s) } : undefined}
                        onAnimationEnd={() => landed(c.id)}
                      />
                    ))}
                  </button>
                ) : (
                  <div class="camera-pile" ref={(el) => { pileSlot.current = el; }} data-testid="camera-pile">
                    {pile.map((c) => (
                      <img
                        key={c.id}
                        src={c.src}
                        alt=""
                        class={`camera-pile-card${c.fly ? " is-flying" : ""}`}
                        style={c.fly ? { "--fly-x": `${c.fly.x}px`, "--fly-y": `${c.fly.y}px`, "--fly-s": String(c.fly.s) } : undefined}
                        onAnimationEnd={() => landed(c.id)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
      {pilePreview.previewing && (
        <div
          class="camera-pile-preview"
          role="dialog"
          aria-modal="true"
          aria-label={words.lastPhotoPreview}
          data-testid="camera-pile-preview"
        >
          <div class="camera-pile-preview-stage">
            <img class="camera-pile-preview-img" src={pilePreview.previewing.src} alt={words.lastPhotoPreview} />
          </div>
          <div class="camera-pile-preview-bar">
            <button type="button" class="camera-btn is-danger" data-testid="camera-pile-delete" onClick={handleDeletePilePreview}>
              {words.deletePhoto}
            </button>
            <button type="button" class="camera-btn is-primary" data-testid="camera-pile-keep" onClick={handleKeepPilePreview}>
              {words.keepPhoto}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
