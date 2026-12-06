import type { Crop } from "~~/shared/utils/crop";
import {
  weekRangeLabel,
  type ReportTotals,
} from "~~/shared/utils/weeklyReport";
import {
  STUDIO_FPS,
  encodeTurntable,
  openCanvasVideo,
  openTurntableVideo,
  type CanvasVideo,
  type StudioSink,
} from "~/composables/studioExport";
import {
  RateLimitedError,
  STUDIO_VIEWS,
  type StudioFrame,
  type StudioView,
  type TurntableStage,
} from "~/composables/turntableStage";

/**
 * The Weekly Report as an Instagram carousel, made from the issue in the
 * composer (pages/newsletter.vue) with the video studio's renderer.
 *
 * Every slide is 1080 square, in this order:
 *
 *  1. Title: the reel, the week's submissions cut one into the next on one
 *     continuous turn, with the masthead card in the middle.
 *  2. Featured: one full turn of the featured scan.
 *  3. A still of each submission: the image uploaded for it in the composer,
 *     or, without one, a frame of its scan.
 *  4. Stats: the same reel again, with the totals card.
 *
 * The reel is rendered once and written to both videos as it goes, so Title
 * and Stats always match frame for frame. The cards are the email's own
 * masthead and totals (shared/utils/weeklyReport.ts) drawn at twice their
 * email size, on a white card with rounded corners.
 */

export const CAROUSEL_SIZE = 1080;
/** Instagram takes this many slides at most. */
export const CAROUSEL_MAX_SLIDES = 20;

/* --- Settings ----------------------------------------------------------------- */

export interface CarouselSettings {
  /** How long Title and Stats run. */
  reelSeconds: number;
  /** How long each restroom holds the reel before cutting to the next. */
  cutSeconds: number;
  /** One full rotation's length, which sets the reel's speed of turn. */
  turnSeconds: number;
  /** The featured scan's turn. */
  featuredSeconds: number;
  view: StudioView;
  /** On top of each restroom's own zoom from the studio. */
  zoom: number;
}

export const CAROUSEL_LIMITS = {
  reelSeconds: { min: 3, max: 60, step: 0.5 },
  cutSeconds: { min: 0.5, max: 4, step: 0.1 },
  turnSeconds: { min: 1, max: 30, step: 0.5 },
  featuredSeconds: { min: 3, max: 30, step: 0.5 },
  zoom: { min: 0.5, max: 3, step: 0.05 },
} as const;

/** What the hand-made carousels used: 1 s cuts on a 4 s turn, about 16 s. */
export const DEFAULT_CAROUSEL_SETTINGS: CarouselSettings = {
  reelSeconds: 16,
  cutSeconds: 1,
  turnSeconds: 4,
  featuredSeconds: 5,
  view: "front",
  zoom: 1,
};

export const CAROUSEL_SETTINGS_KEY = "weeklyReport:instagram";

/** Stored settings, keeping only values still in range. */
export function restoreCarouselSettings(
  stored: Partial<CarouselSettings> | null,
): CarouselSettings {
  const d = DEFAULT_CAROUSEL_SETTINGS;
  if (!stored) return { ...d };
  const num = (key: keyof typeof CAROUSEL_LIMITS) => {
    const v = Number(stored[key]);
    const { min, max } = CAROUSEL_LIMITS[key];
    return v >= min && v <= max ? v : d[key];
  };
  return {
    reelSeconds: num("reelSeconds"),
    cutSeconds: num("cutSeconds"),
    turnSeconds: num("turnSeconds"),
    featuredSeconds: num("featuredSeconds"),
    zoom: num("zoom"),
    view: STUDIO_VIEWS.some((v) => v.id === stored.view)
      ? stored.view!
      : d.view,
  };
}

/* --- The plan ----------------------------------------------------------------- */

/** A restroom drawn from its scan, framed as the studio has it. */
export interface CarouselScan {
  slug: string;
  name: string;
  modelUrl: string;
  crop: Crop | null;
  /** The studio's per-restroom adjustment, or 0 and 1. */
  startAngle: number;
  zoom: number;
}

export interface CarouselStill {
  scan: CarouselScan;
  /** The full-size image uploaded in the composer, if there is one. */
  imageUrl: string | null;
}

export interface CarouselPlan {
  weekStart: string;
  weekEnd: string;
  /** The rooms the reel cuts between, in order. */
  reel: CarouselScan[];
  featured: CarouselScan | null;
  stills: CarouselStill[];
  totals: ReportTotals | null;
}

export type CarouselSlide =
  | { kind: "title"; file: string }
  | { kind: "featured"; file: string; scan: CarouselScan }
  | { kind: "still"; file: string; still: CarouselStill }
  | { kind: "stats"; file: string };

/** The slides in posting order, each with the file name it is saved under. */
export function carouselSlides(plan: CarouselPlan): CarouselSlide[] {
  const slides: CarouselSlide[] = [];
  const n = () => String(slides.length + 1).padStart(2, "0");
  if (plan.reel.length)
    slides.push({ kind: "title", file: `${n()}-title.mp4` });
  if (plan.featured)
    slides.push({
      kind: "featured",
      file: `${n()}-featured-${plan.featured.slug}.mp4`,
      scan: plan.featured,
    });
  for (const still of plan.stills)
    slides.push({
      kind: "still",
      file: `${n()}-${still.scan.slug}.jpg`,
      still,
    });
  if (plan.reel.length && plan.totals)
    slides.push({ kind: "stats", file: `${n()}-stats.mp4` });
  return slides;
}

/**
 * The folder a week's carousel goes in: `11:22-11:28`, as the hand-made ones
 * were filed. macOS takes a colon in a name (Finder shows it as a slash).
 */
export function carouselFolderName(weekStart: string, weekEnd: string) {
  const md = (iso: string) => `${iso.slice(5, 7)}:${iso.slice(8, 10)}`;
  return `${md(weekStart)}-${md(weekEnd)}`;
}

/** One cut of the reel: which room, and which stretch of the turn. */
export interface ReelCut {
  /** Into the plan's `reel`. */
  room: number;
  /** The reel's frame this cut starts on. */
  start: number;
  frames: number;
}

/**
 * The reel's cuts, room after room and round again until it has run its
 * length. Frame counts are whole, and the turn is counted across the whole
 * reel rather than per cut, so the rotation carries on unbroken through every
 * cut, including the one back to the first room.
 */
export function reelCuts(rooms: number, s: CarouselSettings): ReelCut[] {
  if (!rooms) return [];
  const cutFrames = Math.max(1, Math.round(s.cutSeconds * STUDIO_FPS));
  const total = Math.max(1, Math.round(s.reelSeconds * STUDIO_FPS));
  const cuts: ReelCut[] = [];
  for (let start = 0, i = 0; start < total; start += cutFrames, i++)
    cuts.push({
      room: i % rooms,
      start,
      frames: Math.min(cutFrames, total - start),
    });
  return cuts;
}

/** Where the reel's `frame`th frame is in the turn, as a fraction of one. */
function reelTurn(frame: number, s: CarouselSettings) {
  return frame / Math.max(1, Math.round(s.turnSeconds * STUDIO_FPS));
}

export function carouselFrame(
  scan: CarouselScan,
  s: CarouselSettings,
): StudioFrame {
  return {
    aspect: "1:1",
    view: s.view,
    zoom: s.zoom * scan.zoom,
    startAngle: scan.startAngle,
    caption: null,
  };
}

/* --- Cards -------------------------------------------------------------------- */

/** The email's pixels to the carousel's. */
const SCALE = 2;
const FONT = "Arial, Helvetica, sans-serif";
const INK = "#000000";
const MUTED = "#666666";
const RADIUS = 24;
/** Arial's ascent and descent, as fractions of its size, to place baselines. */
const ASCENT = 0.905;
const DESCENT = 0.212;

/** The email's 32px section padding. */
const PAD = 32 * SCALE;
const TEXT_SIZE = 14 * SCALE;

function blankCard(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width);
  canvas.height = Math.ceil(height);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.roundRect(0, 0, canvas.width, canvas.height, RADIUS);
  ctx.fill();
  return { canvas, ctx };
}

/**
 * Text set as a CSS line box would set it: `top` is the top of a box
 * `lineHeight` tall, and the glyphs sit in its middle.
 */
function text(
  ctx: CanvasRenderingContext2D,
  value: string,
  x: number,
  top: number,
  lineHeight: number,
  font: string,
  color = INK,
) {
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textBaseline = "alphabetic";
  const halfLeading = (lineHeight - (ASCENT + DESCENT) * TEXT_SIZE) / 2;
  ctx.fillText(value, x, top + halfLeading + ASCENT * TEXT_SIZE);
}

function measure(value: string, font: string) {
  const ctx = document.createElement("canvas").getContext("2d")!;
  ctx.font = font;
  return ctx.measureText(value).width;
}

export async function loadCarouselLogo(): Promise<ImageBitmap> {
  const res = await fetch("/newsletter/logo.png");
  if (!res.ok) throw new Error("The logo could not be loaded.");
  return createImageBitmap(await res.blob());
}

/**
 * The masthead card: the 56px logo, then the archive's name in bold, "Weekly
 * Report" and the week in italics, as the email opens.
 */
export function drawTitleCard(
  weekStart: string,
  weekEnd: string,
  logo: CanvasImageSource,
): HTMLCanvasElement {
  const logoSize = 56 * SCALE;
  const gap = 16 * SCALE;
  const lines = [
    {
      value: "The Restroom Archive",
      font: `bold ${TEXT_SIZE}px ${FONT}`,
      lh: 20,
      pt: 0,
    },
    { value: "Weekly Report", font: `${TEXT_SIZE}px ${FONT}`, lh: 18, pt: 2 },
    {
      value: weekRangeLabel(weekStart, weekEnd),
      font: `italic ${TEXT_SIZE}px ${FONT}`,
      lh: 21,
      pt: 2,
    },
  ];
  const blockHeight = lines.reduce((h, l) => h + (l.lh + l.pt) * SCALE, 0);
  const textWidth = Math.max(...lines.map((l) => measure(l.value, l.font)));
  const inner = Math.max(logoSize, blockHeight);
  const { canvas, ctx } = blankCard(
    PAD + logoSize + gap + textWidth + PAD,
    PAD + inner + PAD,
  );

  ctx.drawImage(logo, PAD, PAD + (inner - logoSize) / 2, logoSize, logoSize);
  let top = PAD + (inner - blockHeight) / 2;
  const x = PAD + logoSize + gap;
  for (const l of lines) {
    top += l.pt * SCALE;
    text(ctx, l.value, x, top, l.lh * SCALE, l.font);
    top += l.lh * SCALE;
  }
  return canvas;
}

/**
 * The totals card: "Stats" over the four totals, each a grey label over its
 * figure, at the email's column spacing (a quarter of its 536px column).
 * Countries is left out while any entry lacks one, as in the email.
 */
export function drawStatsCard(totals: ReportTotals): HTMLCanvasElement {
  const cells = (
    [
      ["Restrooms", totals.restrooms],
      ["Archivists", totals.archivists],
      ["Countries", totals.countries],
      ["Cities", totals.cities],
    ] as const
  )
    .filter(([, v]) => v !== null)
    .map(([label, v]) => [label, v!.toLocaleString("en-US")] as const);

  const font = `${TEXT_SIZE}px ${FONT}`;
  const lineHeight = 18 * SCALE;
  const widths = cells.map(([l, v]) =>
    Math.max(measure(l, font), measure(v, font)),
  );
  // The email's pitch, narrowed only if the card would run off the frame.
  const maxInner = CAROUSEL_SIZE - 2 * 40 - 2 * PAD;
  const last = widths[widths.length - 1] ?? 0;
  const pitch = Math.min(
    134 * SCALE,
    cells.length > 1 ? (maxInner - last) / (cells.length - 1) : Infinity,
  );
  const innerWidth = (cells.length - 1) * pitch + last;

  const kickerGap = 16 * SCALE;
  const valueGap = 2 * SCALE;
  const { canvas, ctx } = blankCard(
    PAD + Math.max(innerWidth, measure("Stats", font)) + PAD,
    PAD + lineHeight + kickerGap + lineHeight + valueGap + lineHeight + PAD,
  );

  text(ctx, "Stats", PAD, PAD, lineHeight, font, MUTED);
  const labelTop = PAD + lineHeight + kickerGap;
  cells.forEach(([label, value], i) => {
    const x = PAD + i * pitch;
    text(ctx, label, x, labelTop, lineHeight, font, MUTED);
    text(ctx, value, x, labelTop + lineHeight + valueGap, lineHeight, font);
  });
  return canvas;
}

export interface CarouselCards {
  title: HTMLCanvasElement;
  stats: HTMLCanvasElement | null;
}

export function drawCards(
  plan: CarouselPlan,
  logo: CanvasImageSource,
): CarouselCards {
  return {
    title: drawTitleCard(plan.weekStart, plan.weekEnd, logo),
    stats: plan.totals ? drawStatsCard(plan.totals) : null,
  };
}

/* --- Drawing slides ------------------------------------------------------------- */

function squareCanvas() {
  const canvas = document.createElement("canvas");
  canvas.width = CAROUSEL_SIZE;
  canvas.height = CAROUSEL_SIZE;
  return { canvas, ctx: canvas.getContext("2d")! };
}

/** `source` laid over `ctx`'s square, with `card` centred on it. */
function compose(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  card: HTMLCanvasElement | null,
) {
  ctx.drawImage(source, 0, 0, CAROUSEL_SIZE, CAROUSEL_SIZE);
  if (card)
    ctx.drawImage(
      card,
      Math.round((CAROUSEL_SIZE - card.width) / 2),
      Math.round((CAROUSEL_SIZE - card.height) / 2),
    );
}

/** An image filling the square, cropped to its middle if it isn't square. */
async function drawCover(ctx: CanvasRenderingContext2D, url: string) {
  const res = await fetch(url);
  if (!res.ok)
    throw new Error(`The image could not be loaded (${res.status}).`);
  const bitmap = await createImageBitmap(await res.blob());
  const side = Math.min(bitmap.width, bitmap.height);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, CAROUSEL_SIZE, CAROUSEL_SIZE);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(
    bitmap,
    (bitmap.width - side) / 2,
    (bitmap.height - side) / 2,
    side,
    side,
    0,
    0,
    CAROUSEL_SIZE,
    CAROUSEL_SIZE,
  );
  bitmap.close();
}

/** How long to wait out the scan route's burst limit before trying again. */
const RATE_LIMIT_WAIT_MS = 60_000;
const RATE_LIMIT_TRIES = 6;

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted)
      return reject(new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Loads scans onto the stage for one run, skipping a load when the room asked
 * for is already there (a one-room reel, or a still after the featured turn of
 * the same room), and waiting out the scan route's rate limit as the studio
 * does.
 */
export function stageLoader(
  stage: TurntableStage,
  signal: AbortSignal,
  onWait?: (waiting: boolean) => void,
) {
  let current: string | null = null;
  return async function load(scan: CarouselScan) {
    if (current === scan.slug && stage.hasModel()) return;
    current = null;
    for (let attempt = 1; ; attempt++) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        const loaded = await stage.load(scan.modelUrl, scan.crop, signal);
        // Overtaken by another load: only a cancelled run gets here.
        if (!loaded) throw new DOMException("Aborted", "AbortError");
        current = scan.slug;
        return;
      } catch (e) {
        if (!(e instanceof RateLimitedError) || attempt >= RATE_LIMIT_TRIES)
          throw e;
        onWait?.(true);
        await sleep(RATE_LIMIT_WAIT_MS, signal);
        onWait?.(false);
      }
    }
  };
}

export type StageLoad = ReturnType<typeof stageLoader>;

export interface SlideContext {
  stage: TurntableStage;
  /** The stage's own output canvas. */
  canvas: HTMLCanvasElement;
  load: StageLoad;
  plan: CarouselPlan;
  settings: CarouselSettings;
  cards: CarouselCards;
}

/**
 * A slide as one 1080 square: a still as it will be saved, and a video's
 * opening frame. Used for the composer's preview and for the stills.
 */
export async function drawSlide(
  slide: CarouselSlide,
  c: SlideContext,
): Promise<HTMLCanvasElement> {
  const { canvas: out, ctx } = squareCanvas();
  const fromScan = async (scan: CarouselScan, turn: number) => {
    await c.load(scan);
    c.stage.render(carouselFrame(scan, c.settings), turn);
    return c.canvas;
  };

  if (slide.kind === "title" || slide.kind === "stats") {
    const card = slide.kind === "title" ? c.cards.title : c.cards.stats;
    compose(ctx, await fromScan(c.plan.reel[0], 0), card);
  } else if (slide.kind === "featured") {
    compose(ctx, await fromScan(slide.scan, 0), null);
  } else if (slide.still.imageUrl) {
    await drawCover(ctx, slide.still.imageUrl);
  } else {
    compose(ctx, await fromScan(slide.still.scan, 0), null);
  }
  return out;
}

export function canvasBlob(
  canvas: HTMLCanvasElement,
  type: "image/jpeg" | "image/png",
  quality?: number,
): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (b) =>
        b ? resolve(b) : reject(new Error("The image could not be made.")),
      type,
      quality,
    ),
  );
}

/* --- Export ------------------------------------------------------------------- */

export interface CarouselProgress {
  /** What is being made: "Title and Stats", a restroom's name. */
  label: string;
  /** Of the whole export, 0 to 1. */
  fraction: number;
  waiting: boolean;
}

export interface CarouselResult {
  file: string;
  status: "done" | "failed" | "cancelled";
  bytes?: number;
  error?: string;
}

/**
 * Renders and saves every slide. One that fails is reported and the rest
 * carry on, except that a room whose scan won't load is dropped from the reel
 * rather than failing Title and Stats with it.
 */
export async function exportCarousel(o: {
  stage: TurntableStage;
  canvas: HTMLCanvasElement;
  plan: CarouselPlan;
  settings: CarouselSettings;
  cards: CarouselCards;
  sink: StudioSink;
  signal: AbortSignal;
  onProgress: (p: CarouselProgress) => void;
  onResult: (r: CarouselResult) => void;
}): Promise<void> {
  const { stage, canvas, plan, settings, cards, sink, signal } = o;
  const slides = carouselSlides(plan);
  let waiting = false;
  let label = "";
  let done = 0;
  // Work in steps: the reel, which makes two slides, then a step a slide.
  const reelSlides = slides.filter(
    (s) => s.kind === "title" || s.kind === "stats",
  );
  const steps = (reelSlides.length ? 1 : 0) + slides.length - reelSlides.length;
  const report = (within: number) =>
    o.onProgress({ label, fraction: (done + within) / steps, waiting });
  const load = stageLoader(stage, signal, (w) => {
    waiting = w;
    report(0);
  });
  const context: SlideContext = { stage, canvas, load, plan, settings, cards };

  const fail = (file: string, e: unknown) =>
    o.onResult(
      (e as Error).name === "AbortError"
        ? { file, status: "cancelled" }
        : { file, status: "failed", error: (e as Error).message },
    );

  if (reelSlides.length) {
    label = "Title and Stats";
    report(0);
    try {
      const results = await exportReel(context, reelSlides, signal, report);
      for (const r of results) {
        await sink.save(r.file, r.blob);
        o.onResult({ file: r.file, status: "done", bytes: r.blob.size });
      }
    } catch (e) {
      for (const s of reelSlides) fail(s.file, e);
    }
    done++;
  }

  for (const slide of slides) {
    if (slide.kind === "title" || slide.kind === "stats") continue;
    label = slide.kind === "featured" ? slide.scan.name : slide.still.scan.name;
    report(0);
    try {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      let blob: Blob;
      if (slide.kind === "featured") {
        await load(slide.scan);
        const frame = carouselFrame(slide.scan, settings);
        blob = await encodeTurntable(
          await openTurntableVideo(stage, canvas, frame),
          frame,
          { seconds: settings.featuredSeconds, signal, onProgress: report },
        );
      } else {
        blob = await canvasBlob(
          await drawSlide(slide, context),
          "image/jpeg",
          0.92,
        );
      }
      await sink.save(slide.file, blob);
      o.onResult({ file: slide.file, status: "done", bytes: blob.size });
    } catch (e) {
      fail(slide.file, e);
    }
    done++;
  }
}

/**
 * Title and Stats, in one pass over the reel: each frame is rendered once and
 * drawn onto two canvases, one with each card, each feeding its own MP4.
 */
async function exportReel(
  c: SlideContext,
  slides: CarouselSlide[],
  signal: AbortSignal,
  report: (within: number) => void,
): Promise<{ file: string; blob: Blob }[]> {
  // Every room is opened once up front: one that won't load is dropped here,
  // so the cuts are planned without it, and the scans are then in the stage's
  // cache for the cuts that come back to them.
  const rooms: CarouselScan[] = [];
  let lastError: unknown = null;
  for (const room of c.plan.reel) {
    try {
      await c.load(room);
      rooms.push(room);
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      lastError = e;
    }
  }
  if (!rooms.length)
    throw lastError ?? new Error("No scan in the reel loaded.");

  const outputs = slides.map((slide) => {
    const { canvas, ctx } = squareCanvas();
    const card = slide.kind === "title" ? c.cards.title : c.cards.stats;
    return {
      file: slide.file,
      canvas,
      ctx,
      card,
      video: null as CanvasVideo | null,
    };
  });

  try {
    for (const out of outputs) out.video = await openCanvasVideo(out.canvas);
    const cuts = reelCuts(rooms.length, c.settings);
    const total = cuts.reduce((n, cut) => n + cut.frames, 0);
    for (const cut of cuts) {
      const room = rooms[cut.room];
      await c.load(room);
      const frame = carouselFrame(room, c.settings);
      for (let i = 0; i < cut.frames; i++) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        c.stage.render(frame, reelTurn(cut.start + i, c.settings));
        for (const out of outputs) {
          compose(out.ctx, c.canvas, out.card);
          await out.video!.addFrame();
        }
        report((cut.start + i + 1) / total);
      }
    }
    const results: { file: string; blob: Blob }[] = [];
    for (const out of outputs)
      results.push({ file: out.file, blob: await out.video!.finish() });
    return results;
  } catch (e) {
    for (const out of outputs) await out.video?.cancel();
    throw e;
  }
}
