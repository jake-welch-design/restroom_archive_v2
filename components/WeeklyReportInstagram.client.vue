<script setup lang="ts">
/**
 * The Weekly Report composer's Instagram tab: the issue as a carousel of
 * 1080 square slides, previewed in posting order and exported into a folder
 * for the week. See composables/weeklyCarousel.ts for what each slide is.
 *
 * Client-only (`.client.vue`) because it pulls in Three.js and the encoder,
 * which the composer, rendered on the server, must keep out of the Worker
 * bundle; the studio keeps them out by not rendering on the server at all.
 *
 * Each restroom is framed as the video studio frames it: its start angle and
 * zoom are read from the studio's saved adjustments, so set them there.
 */
import type { RestroomSummary } from "~/types/restroom";
import type {
  ReportTotals,
  WeeklyReportIssue,
} from "~~/shared/utils/weeklyReport";
import {
  STUDIO_ADJUSTMENTS_KEY,
  STUDIO_VIEWS,
  createTurntableStage,
  type StudioAdjustment,
  type TurntableStage,
} from "~/composables/turntableStage";
import {
  canExport,
  canPickFolder,
  downloadSink,
  formatBytes,
  pickFolderSink,
  type StudioSink,
} from "~/composables/studioExport";
import {
  CAROUSEL_LIMITS,
  CAROUSEL_MAX_SLIDES,
  CAROUSEL_SETTINGS_KEY,
  canvasBlob,
  carouselFolderName,
  carouselSlides,
  drawCards,
  drawSlide,
  exportCarousel,
  loadCarouselLogo,
  restoreCarouselSettings,
  stageLoader,
  type CarouselPlan,
  type CarouselResult,
  type CarouselScan,
  type CarouselSettings,
  type CarouselSlide,
} from "~/composables/weeklyCarousel";

const props = defineProps<{
  issue: WeeklyReportIssue;
  entries: Map<string, RestroomSummary>;
  /** Full-size copies of the submissions' uploaded images, by slug. */
  images: Record<string, string>;
  totals: ReportTotals | null;
}>();

/* --- Settings ----------------------------------------------------------------- */

const settings = ref<CarouselSettings>(restoreCarouselSettings(null));
const adjustments = ref<Record<string, StudioAdjustment>>({});

function readStored<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

onMounted(() => {
  settings.value = restoreCarouselSettings(
    readStored<Partial<CarouselSettings>>(CAROUSEL_SETTINGS_KEY),
  );
  adjustments.value =
    readStored<Record<string, StudioAdjustment>>(STUDIO_ADJUSTMENTS_KEY) ?? {};
});
watch(
  settings,
  (v) => {
    try {
      localStorage.setItem(CAROUSEL_SETTINGS_KEY, JSON.stringify(v));
    } catch {
      // Private mode or a full quota: the settings just aren't kept.
    }
  },
  { deep: true },
);

/** The settings as used: a field left empty or out of range falls back. */
const effective = computed(() => restoreCarouselSettings(settings.value));

const zoomPercent = computed({
  get: () => Math.round(settings.value.zoom * 100),
  set: (v: number) => (settings.value.zoom = v / 100),
});

/* --- The plan ----------------------------------------------------------------- */

function scanFor(slug: string): CarouselScan | null {
  const e = props.entries.get(slug);
  if (!e) return null;
  const a = adjustments.value[slug];
  return {
    slug,
    name: e.name,
    modelUrl: e.modelUrl,
    crop: e.crop,
    startAngle: a?.startAngle ?? 0,
    zoom: a?.zoom ?? 1,
  };
}

const plan = computed<CarouselPlan>(() => {
  const subs = props.issue.submissions
    .map((s) => scanFor(s.slug))
    .filter((s): s is CarouselScan => !!s);
  const featured = props.issue.featured
    ? scanFor(props.issue.featured.slug)
    : null;
  return {
    weekStart: props.issue.weekStart,
    weekEnd: props.issue.weekEnd,
    // A week with no other submissions still gets a reel, of the featured.
    reel: subs.length ? subs : featured ? [featured] : [],
    featured,
    stills: subs.map((scan) => ({
      scan,
      imageUrl: props.images[scan.slug] ?? null,
    })),
    totals: props.totals,
  };
});

const slides = computed(() => carouselSlides(plan.value));

function slideTitle(s: CarouselSlide) {
  if (s.kind === "title") return "Title";
  if (s.kind === "stats") return "Stats";
  if (s.kind === "featured") return `Featured · ${s.scan.name}`;
  return s.still.scan.name;
}

function slideMeta(s: CarouselSlide) {
  const sec = (n: number) => `${Math.round(n * 10) / 10} s`;
  if (s.kind === "title" || s.kind === "stats")
    return `Video · ${sec(effective.value.reelSeconds)}`;
  if (s.kind === "featured")
    return `Video · ${sec(effective.value.featuredSeconds)} turn`;
  return s.still.imageUrl ? "Your image" : "Frame of the scan";
}

const missingImages = computed(
  () => plan.value.stills.filter((s) => !s.imageUrl).length,
);

/* --- Stage -------------------------------------------------------------------- */

let canvas: HTMLCanvasElement | null = null;
let stage: TurntableStage | null = null;
let logo: ImageBitmap | null = null;
/** Whatever is using the stage now; the next user waits for it to stop. */
let stageRun: Promise<unknown> = Promise.resolve();

const supported = ref(true);

onMounted(async () => {
  canvas = document.createElement("canvas");
  stage = createTurntableStage(canvas);
  supported.value = await canExport("1:1");
  try {
    logo = await loadCarouselLogo();
  } catch {
    posterError.value = "The logo could not be loaded.";
  }
  schedulePosters();
});

onBeforeUnmount(() => {
  posterAbort?.abort();
  exportAbort?.abort();
  stage?.dispose();
  stage = null;
  logo?.close();
  for (const url of Object.values(posters.value)) URL.revokeObjectURL(url);
});

/* --- Preview ------------------------------------------------------------------ */

/** A small JPEG of each slide's opening frame, by file name. */
const posters = ref<Record<string, string>>({});
const posterError = ref<string | null>(null);
const postersRunning = ref(false);
let posterAbort: AbortController | null = null;
let posterTimer: ReturnType<typeof setTimeout> | undefined;

const POSTER_SIDE = 360;

function schedulePosters() {
  clearTimeout(posterTimer);
  posterTimer = setTimeout(renderPosters, 400);
}

// Only what the slides are made of: the issue's subject or notes changing
// shouldn't reload scans.
watch(
  () => JSON.stringify([plan.value, effective.value]),
  () => schedulePosters(),
);

async function renderPosters() {
  if (!stage || !canvas || !logo || exporting.value) return;
  posterAbort?.abort();
  const abort = new AbortController();
  posterAbort = abort;
  const previous = stageRun;
  const run = (async () => {
    await previous.catch(() => {});
    if (abort.signal.aborted || !stage || !canvas || !logo) return;
    postersRunning.value = true;
    posterError.value = null;
    const p = plan.value;
    const context = {
      stage,
      canvas,
      load: stageLoader(stage, abort.signal),
      plan: p,
      settings: effective.value,
      cards: drawCards(p, logo),
    };
    const small = document.createElement("canvas");
    small.width = POSTER_SIDE;
    small.height = POSTER_SIDE;
    const ctx = small.getContext("2d")!;
    ctx.imageSmoothingQuality = "high";
    const next: Record<string, string> = {};
    try {
      for (const slide of carouselSlides(p)) {
        if (abort.signal.aborted) break;
        try {
          ctx.drawImage(
            await drawSlide(slide, context),
            0,
            0,
            POSTER_SIDE,
            POSTER_SIDE,
          );
          const url = URL.createObjectURL(
            await canvasBlob(small, "image/jpeg", 0.85),
          );
          next[slide.file] = url;
          // Swapped in as each is drawn, so the grid fills in as it goes.
          const old = posters.value[slide.file];
          posters.value = { ...posters.value, [slide.file]: url };
          if (old) URL.revokeObjectURL(old);
        } catch (e) {
          if ((e as Error).name === "AbortError") break;
          posterError.value = `${slideTitle(slide)}: ${(e as Error).message}`;
        }
      }
    } finally {
      // A finished run lets go of posters for slides that are gone; a
      // cancelled one leaves the rest for the next run to replace.
      if (!abort.signal.aborted) {
        for (const [file, url] of Object.entries(posters.value))
          if (!(file in next)) URL.revokeObjectURL(url);
        posters.value = next;
      }
      postersRunning.value = false;
    }
  })();
  stageRun = run;
  await run;
}

/* --- Export ------------------------------------------------------------------- */

const exporting = ref(false);
const progress = ref<{
  label: string;
  fraction: number;
  waiting: boolean;
} | null>(null);
const results = ref<CarouselResult[]>([]);
const sinkLabel = ref<string | null>(null);
let exportAbort: AbortController | null = null;
let chosenSink: StudioSink | null = null;

/**
 * The week's own folder inside the one picked, named as the hand-made
 * carousels were. Without folder access (Safari, Firefox) every file goes to
 * Downloads with the week in front of its name instead.
 */
async function weekSink(base: StudioSink): Promise<StudioSink> {
  const { weekStart, weekEnd } = props.issue;
  if (base.within) {
    try {
      return await base.within(carouselFolderName(weekStart, weekEnd));
    } catch {
      return base.within(`${weekStart}–${weekEnd}`);
    }
  }
  return {
    label: base.label,
    save: (name, blob) => base.save(`${weekStart}-${name}`, blob),
  };
}

async function startExport() {
  if (!stage || !canvas || !logo || exporting.value || !slides.value.length)
    return;
  // The folder picker has to open straight from the click, before anything
  // else is awaited, or the browser refuses it as not user-initiated.
  let base: StudioSink = chosenSink ?? downloadSink;
  if (!chosenSink && canPickFolder()) {
    try {
      base = await pickFolderSink("weekly-report-instagram");
      chosenSink = base;
    } catch {
      return; // The admin closed the picker.
    }
  }

  exporting.value = true;
  results.value = [];
  progress.value = { label: "", fraction: 0, waiting: false };
  posterAbort?.abort();
  clearTimeout(posterTimer);
  const abort = new AbortController();
  exportAbort = abort;

  const previous = stageRun;
  const run = (async () => {
    await previous.catch(() => {});
    try {
      const sink = await weekSink(base);
      sinkLabel.value = sink.label;
      const p = plan.value;
      await exportCarousel({
        stage: stage!,
        canvas: canvas!,
        plan: p,
        settings: effective.value,
        cards: drawCards(p, logo!),
        sink,
        signal: abort.signal,
        onProgress: (pr) => (progress.value = pr),
        onResult: (r) => results.value.push(r),
      });
    } catch (e) {
      results.value.push({
        file: "",
        status: "failed",
        error: (e as Error).message,
      });
    }
  })();
  stageRun = run;
  await run;
  exporting.value = false;
  progress.value = null;
  exportAbort = null;
}

function cancelExport() {
  exportAbort?.abort();
}

const doneCount = computed(
  () => results.value.filter((r) => r.status === "done").length,
);
const failures = computed(() =>
  results.value.filter((r) => r.status === "failed"),
);
const savedBytes = computed(() =>
  results.value.reduce((n, r) => n + (r.bytes ?? 0), 0),
);

const folderAccess = ref(false);
onMounted(() => (folderAccess.value = canPickFolder()));
</script>

<template>
  <div class="ig thin-scroll">
    <section class="ig-settings" aria-label="Carousel settings">
      <label class="ig-field">
        <span>Reel</span>
        <input
          v-model.number="settings.reelSeconds"
          type="number"
          class="field-input"
          v-bind="CAROUSEL_LIMITS.reelSeconds"
          :disabled="exporting"
        />
        <span class="ig-unit">s</span>
      </label>
      <label class="ig-field">
        <span>Cut every</span>
        <input
          v-model.number="settings.cutSeconds"
          type="number"
          class="field-input"
          v-bind="CAROUSEL_LIMITS.cutSeconds"
          :disabled="exporting"
        />
        <span class="ig-unit">s</span>
      </label>
      <label class="ig-field">
        <span>One turn in</span>
        <input
          v-model.number="settings.turnSeconds"
          type="number"
          class="field-input"
          v-bind="CAROUSEL_LIMITS.turnSeconds"
          :disabled="exporting"
        />
        <span class="ig-unit">s</span>
      </label>
      <label class="ig-field">
        <span>Featured turn</span>
        <input
          v-model.number="settings.featuredSeconds"
          type="number"
          class="field-input"
          v-bind="CAROUSEL_LIMITS.featuredSeconds"
          :disabled="exporting"
        />
        <span class="ig-unit">s</span>
      </label>
      <label class="ig-field">
        <span>View</span>
        <select
          v-model="settings.view"
          class="field-input"
          :disabled="exporting"
        >
          <option v-for="v in STUDIO_VIEWS" :key="v.id" :value="v.id">
            {{ v.label }}
          </option>
        </select>
      </label>
      <label class="ig-field">
        <span>Zoom</span>
        <input
          v-model.number="zoomPercent"
          type="number"
          class="field-input"
          :min="CAROUSEL_LIMITS.zoom.min * 100"
          :max="CAROUSEL_LIMITS.zoom.max * 100"
          step="5"
          :disabled="exporting"
        />
        <span class="ig-unit">%</span>
      </label>
    </section>
    <p class="ig-note">
      Each restroom keeps the start angle and zoom set for it in the
      <NuxtLink to="/studio">video studio</NuxtLink>.
      <template v-if="missingImages">
        {{ missingImages }}
        {{ missingImages === 1 ? "submission has" : "submissions have" }} no
        image uploaded here since full-size copies began, so
        {{ missingImages === 1 ? "it shows" : "they show" }} a frame of the
        scan; upload under Images to use your own.
      </template>
    </p>

    <p v-if="!slides.length" class="ig-empty">
      Choose a featured scan or some submissions to make a carousel.
    </p>
    <ol v-else class="ig-grid">
      <li v-for="(s, i) in slides" :key="s.file" class="ig-slide">
        <div class="ig-poster">
          <img v-if="posters[s.file]" :src="posters[s.file]" alt="" />
          <span v-if="s.kind !== 'still'" class="ig-badge">Video</span>
        </div>
        <div class="ig-caption">
          <span class="ig-num">{{ i + 1 }}</span>
          <span class="ig-caption-text">
            <span class="ig-title">{{ slideTitle(s) }}</span>
            <span class="ig-meta">{{ slideMeta(s) }}</span>
          </span>
        </div>
      </li>
    </ol>
    <p v-if="postersRunning" class="ig-note">Drawing the preview…</p>
    <p v-if="posterError" class="form-error">{{ posterError }}</p>
    <p v-if="slides.length > CAROUSEL_MAX_SLIDES" class="form-error">
      {{ slides.length }} slides: Instagram takes {{ CAROUSEL_MAX_SLIDES }} at
      most.
    </p>

    <footer class="ig-foot">
      <p v-if="!supported" class="form-error">
        This browser can't encode H.264 video. Use Chrome or Safari.
      </p>
      <div class="ig-foot-row">
        <button
          v-if="!exporting"
          type="button"
          class="primary-btn"
          :disabled="!slides.length || !supported"
          @click="startExport"
        >
          Export carousel
        </button>
        <button v-else type="button" class="btn" @click="cancelExport">
          Cancel
        </button>
        <span class="ig-meta">
          {{
            exporting && progress
              ? progress.waiting
                ? "Waiting on the scan rate limit…"
                : `${progress.label}…`
              : folderAccess
                ? "Into a folder for the week, inside the folder you pick."
                : "To Downloads."
          }}
        </span>
      </div>
      <div v-if="exporting && progress" class="ig-progress">
        <div
          class="ig-progress-bar"
          :style="{ width: `${Math.round(progress.fraction * 100)}%` }"
        />
      </div>
      <p v-if="!exporting && results.length" class="field-hint">
        {{ doneCount }} of {{ slides.length }} saved
        <template v-if="sinkLabel">to {{ sinkLabel }}</template
        ><template v-if="savedBytes"> ({{ formatBytes(savedBytes) }})</template
        >.
      </p>
      <p v-for="f in failures" :key="f.file" class="form-error">
        {{ f.file || "Export" }}: {{ f.error }}
      </p>
    </footer>
  </div>
</template>

<style scoped>
.ig {
  flex: 1 1 auto;
  overflow: auto;
  padding: 0 20px 20px;
  font-size: 12px;
  color: #000;
}

.ig-settings {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  align-items: center;
}
.ig-field {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ig-field .field-input {
  width: 64px;
  box-sizing: border-box;
}
.ig-field select.field-input {
  width: auto;
}
.ig-unit {
  color: #666;
}

.ig-note {
  margin: 10px 0 0;
  color: #666;
  max-width: 70ch;
}
.ig-note a {
  color: inherit;
}

.ig-empty {
  margin: 24px 0;
  color: #666;
}

.ig-grid {
  list-style: none;
  margin: 16px 0 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 16px;
}
.ig-poster {
  position: relative;
  aspect-ratio: 1;
  background: #000;
}
.ig-poster img {
  display: block;
  width: 100%;
  height: 100%;
}
.ig-badge {
  position: absolute;
  top: 6px;
  right: 6px;
  padding: 2px 6px;
  background: #000;
  color: #fff;
  font-size: 10px;
}
.ig-caption {
  display: flex;
  gap: 8px;
  padding-top: 6px;
}
.ig-num {
  color: #666;
}
.ig-caption-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.ig-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ig-meta {
  color: #666;
}

.ig-foot {
  margin-top: 20px;
  padding-top: 12px;
  border-top: 1px solid #000;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ig-foot p {
  margin: 0;
}
.ig-foot-row {
  display: flex;
  align-items: center;
  gap: 12px;
}
.ig-progress {
  height: 4px;
  background: #e0e0e0;
}
.ig-progress-bar {
  height: 100%;
  background: #000;
  transition: width 0.2s linear;
}
</style>
