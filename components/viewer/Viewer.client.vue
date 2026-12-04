<script setup lang="ts">
import * as THREE from "three";
import { useThreeScene } from "~/composables/useThreeScene";
import type { CameraSnapshot } from "~/composables/useThreeScene";
import { apiErrorMessage } from "~~/shared/utils/apiError";
import type { Crop, CropBox } from "~~/shared/utils/crop";
import type { MeasureUnit } from "./MeasureLayer.vue";

const props = defineProps<{
  modelUrl?: string | null;
  slug?: string | null;
  thumbUrl?: string | null;
  /** Needed for the crop endpoint, which is keyed by id like every admin route. */
  restroomId?: number | null;
  crop?: Crop | null;
}>();
const canvasRef = ref<HTMLCanvasElement | null>(null);
const modelUrlRef = toRef(props, "modelUrl");
const slugRef = toRef(props, "slug");
const cropRef = toRef(props, "crop");

const { loggedIn, isAdmin } = useAuth();
const { selectedAnnotationId, selectAnnotation } = useSelection();

const { data: annotations, refresh: refreshAnnotations } =
  useAnnotations(slugRef);

const pendingPoint = shallowRef<THREE.Vector3 | null>(null);
const pendingSnapshot = shallowRef<CameraSnapshot | null>(null);
const pendingScreenX = ref(0);
const pendingScreenY = ref(0);
const saving = ref(false);

function handlePickPoint(point: THREE.Vector3, snapshot: CameraSnapshot) {
  pendingSnapshot.value = snapshot;
  pendingPoint.value = point;
}

const {
  loading,
  error,
  rateLimited,
  mode,
  projection,
  createMode,
  markersVisible,
  measureVisible,
  roomMeasurement,
  cropEditing,
  cropReady,
  cropTool,
  rotateDegrees,
  cropMode,
  cropDraft,
  cropEmptiesScan,
  cropConfirmed,
  cropRoundPending,
  setMode,
  setProjection,
  flyTo,
  project,
  projectSegment,
  captureThumb,
  startCrop,
  cancelCrop,
  resetCropBox,
  setCropMode,
  setCropTool,
  turnQuarter,
  confirmCropRound,
  discardCropRound,
  cropHasChanges,
  toDraftSpace,
  pendingCrop,
  applyPendingCrop,
} = useThreeScene(canvasRef, modelUrlRef, cropRef, handlePickPoint);

// Fly to annotation when selectedAnnotationId changes
watch(selectedAnnotationId, (id) => {
  if (id == null) return;
  markersVisible.value = true;
  const a = annotations.value?.find((a) => a.id === id);
  if (!a) return;
  flyTo({
    cameraMode: a.cameraMode,
    cameraFov: a.cameraFov,
    modelRotationY: a.modelRotationY ?? 0,
    orbitPosX: a.orbitPosX ?? undefined,
    orbitPosY: a.orbitPosY ?? undefined,
    orbitPosZ: a.orbitPosZ ?? undefined,
    orbitTargetX: a.orbitTargetX ?? undefined,
    orbitTargetY: a.orbitTargetY ?? undefined,
    orbitTargetZ: a.orbitTargetZ ?? undefined,
    rotationX: a.rotationX ?? undefined,
    rotationY: a.rotationY ?? undefined,
  });
});

// Hide markers while a new model loads, restore when done
watch(modelUrlRef, () => {
  markersVisible.value = false;
});
watch(loading, (isLoading) => {
  if (!isLoading && modelUrlRef.value) markersVisible.value = true;
});

// Auto-capture thumbnail after model loads if none exists yet. Cancel on
// model/slug change or unmount so switching entries within 800ms never uploads
// the new scan's frame under the previous slug.
let thumbTimer: ReturnType<typeof setTimeout> | null = null;
watch([loading, slugRef], ([isLoading, slug]) => {
  if (thumbTimer) {
    clearTimeout(thumbTimer);
    thumbTimer = null;
  }
  if (isLoading || props.thumbUrl || !isAdmin.value || !slug) return;
  thumbTimer = setTimeout(async () => {
    thumbTimer = null;
    if (props.slug !== slug || loading.value || props.thumbUrl) return;
    const dataUrl = captureThumb();
    if (!dataUrl) return;
    try {
      await $fetch(`/api/restrooms/${slug}/thumbnail`, {
        method: "POST",
        body: { imageData: dataUrl },
      });
      await refreshNuxtData("restrooms");
    } catch {
      /* non-fatal */
    }
  }, 800);
});

// Track last pointer position for compose popup placement
function onCanvasPointerDown(e: PointerEvent) {
  pendingScreenX.value = e.clientX;
  pendingScreenY.value = e.clientY;
}

// Adjust pendingScreenX/Y relative to canvas on pick
watch(pendingPoint, (pt) => {
  if (!pt) return;
  const canvas = canvasRef.value;
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  pendingScreenX.value = pendingScreenX.value - rect.left;
  pendingScreenY.value = pendingScreenY.value - rect.top;
});

async function saveAnnotation(body: string) {
  if (!props.slug || !pendingPoint.value) return;
  saving.value = true;
  try {
    await $fetch(`/api/restrooms/${props.slug}/annotations`, {
      method: "POST",
      body: {
        body,
        pointX: pendingPoint.value.x,
        pointY: pendingPoint.value.y,
        pointZ: pendingPoint.value.z,
        ...pendingSnapshot.value,
      },
    });
    pendingPoint.value = null;
    pendingSnapshot.value = null;
    createMode.value = false;
    await refreshAnnotations();
  } catch {
    // leave popup open on error
  } finally {
    saving.value = false;
  }
}

/* --- Admin crop ----------------------------------------------------------- */

/**
 * Available on any entry that exists, published or still in the review queue:
 * the point of offering it at review time is to fix the framing before the
 * entry reaches the archive rather than afterwards. The wizard's preview of an
 * unsaved scan has no id, which is what rules it out there.
 */
const canCrop = computed(
  () => isAdmin.value && props.restroomId != null && !!props.modelUrl,
);

const cropSaving = ref(false);

/**
 * How many annotations sit on geometry the edit as it stands would take away:
 * the confirmed rounds, and the round on screen if it counts yet.
 *
 * Annotation points are stored in model-local space, the same space the boxes
 * are in, so it is a direct comparison with nothing to transform. Shown on the
 * crop note as a warning rather than stopping the save: cropping away an
 * annotated surface is a legitimate thing to do, and only the marker loses its
 * surface.
 */
const strandedCount = computed(() => {
  const d = cropDraft.value;
  const list = annotations.value;
  if (!d || !list?.length) return 0;
  const { keep, removals } = cropConfirmed.value;
  const removing = cropMode.value === "remove";
  const pending = cropRoundPending.value;
  const point = new THREE.Vector3();
  const inside = (b: CropBox) =>
    point.x >= b.minX &&
    point.x <= b.maxX &&
    point.y >= b.minY &&
    point.y <= b.maxY &&
    point.z >= b.minZ &&
    point.z <= b.maxZ;
  return list.filter((a) => {
    // Where the point will be under any rotation being edited, since the box
    // is drawn against that rotation, not the one the point was stored with.
    toDraftSpace(point.set(a.pointX, a.pointY, a.pointZ), point);
    if (removals.some(inside)) return true;
    // A `keep` round's box replaces the confirmed kept box; a `remove` round
    // cuts inside it.
    if (!removing) return !inside(d);
    if (keep && !inside(keep)) return true;
    return pending && inside(d);
  }).length;
});

/**
 * The crop button: the first press opens the tool, the next one saves.
 *
 * There is no separate save control, so this is it. Abandoning an edit instead
 * is Escape, or moving to another scan.
 */
function onCropButton() {
  if (!cropEditing.value) {
    // The box appears once the controls have finished moving; see startCrop.
    // On mobile with the catalog sheet open, the layout closes it for the tool
    // (see useViewerControls), and the viewer grows to the full screen as it
    // goes. The scene then waits for that instead, so the camera is reframed on
    // the final shape and the shader compile does not stall the slide.
    const sheetClosing =
      window.matchMedia("(max-width: 750px)").matches &&
      (canvasRef.value?.getBoundingClientRect().top ?? 0) > 1;
    startCrop({
      sceneDelayMs: reducedMotion()
        ? 0
        : sheetClosing
          ? SHEET_MS + 60
          : SLIDE_MS + 40,
    });
    return;
  }
  // A second press before the box has even appeared is a double click, not a
  // save of a crop nobody has seen.
  if (!cropReady.value || cropSaving.value) return;
  void saveCrop();
}

function toggleRotateTool() {
  if (!cropReady.value) return;
  const next = cropTool.value === "rotate" ? "box" : "rotate";
  const { boxReset } = setCropTool(next);
  if (next === "rotate") showToast("Rotate to level");
  else if (boxReset) showToast("Box reset to fit the new level", 2500);
  else showToast("Resize box");
}

function onTurnQuarter() {
  turnQuarter();
  showToast("Turned 90°");
}

/** The note's reading of a ring drag: signed degrees, one decimal. */
const rotateReading = computed(() => {
  const degrees = rotateDegrees.value;
  if (degrees == null) return null;
  return `${degrees > 0 ? "+" : ""}${degrees.toFixed(1)}°`;
});

function toggleCropMode() {
  // The box is not on screen while rotating, so neither is the choice of what
  // it keeps.
  if (!cropReady.value || cropTool.value === "rotate") return;
  const next = cropMode.value === "keep" ? "remove" : "keep";
  if (!setCropMode(next)) {
    showToast("No room for another removal box", 2500);
    return;
  }
  showToast(next === "keep" ? "Keep inside box" : "Remove inside box");
}

/**
 * The tick beside the mode button: confirms the round on screen, so another
 * can be drawn on top of it. Several removal boxes, one per round, is how
 * fragments scattered through a room are picked off.
 */
function onConfirmRound() {
  const removing = cropMode.value === "remove";
  switch (confirmCropRound()) {
    case "confirmed":
      showToast(removing ? "Box removed · draw the next" : "Kept box set");
      break;
    case "empties":
      showToast("That box covers the whole scan", 2500);
      break;
    case "full":
      showToast("No room for another removal box", 2500);
      break;
  }
}

/** The cross beside the mode button: drops the round on screen. */
function onDiscardRound() {
  if (discardCropRound()) showToast("Box discarded");
}

function onResetCrop() {
  if (!cropReady.value) return;
  resetCropBox();
  showToast("Crop reset");
}

function cancelCropEdit() {
  cancelCrop();
  showToast("Crop canceled");
}

async function saveCrop() {
  const id = props.restroomId;
  if (id == null) return;

  // Saving closes a rotate session first, which fits the box to the new level.
  if (cropTool.value === "rotate") setCropTool("box");

  // Opening the tool and pressing the button again without touching anything
  // is closing it, not saving the same crop over itself.
  if (!cropHasChanges()) {
    cancelCrop();
    showToast("No changes");
    return;
  }

  if (cropEmptiesScan.value) {
    showToast("That box covers the whole scan", 2500);
    return;
  }

  // Computed before the request, and in `remove` mode this is where the scan's
  // vertices get walked to find what survives.
  const pending = pendingCrop();
  if (!pending) {
    showToast("That crop would leave nothing of the scan", 2500);
    return;
  }

  cropSaving.value = true;
  try {
    await $fetch(`/api/admin/restrooms/${id}/crop`, {
      method: "POST",
      body: pending,
    });
    // Only now, so a failed save leaves the editor open on the box the admin
    // drew rather than re-framing on a crop that was never stored.
    applyPendingCrop(pending);

    // Rendering the thumbnail builds a second WebGL renderer and compiles every
    // shader for it, which stalls the page. Closing the tool has just started
    // the controls sliding back, so the render waits for that to finish rather
    // than freezing it partway. Longer than the slide itself, because the slide
    // only starts once the DOM has patched, a frame or two after this point.
    if (!reducedMotion())
      await new Promise((resolve) => setTimeout(resolve, SLIDE_MS + 150));

    // The crop changed the framing, so the catalog's thumbnail is of the old
    // one. Re-rendered here rather than left to the offline script, because
    // the corrected picture is the whole point of the correction.
    const dataUrl = captureThumb();
    if (dataUrl && props.slug) {
      await $fetch(`/api/restrooms/${props.slug}/thumbnail`, {
        method: "POST",
        body: { imageData: dataUrl },
      });
    }

    // The catalog for the new crop and thumbnail, the pending queue for the
    // same reason when the entry is still in review, and the annotations
    // because the save shifted every stored camera by the re-centre.
    await Promise.all([
      refreshNuxtData(["restrooms", "admin-restrooms"]),
      refreshAnnotations(),
    ]);
    showToast(pending.crop ? "Crop saved" : "Crop cleared");
  } catch (e) {
    // Longer than the usual toast: this is the only place the failure is said,
    // and the tool stays open on the box so the save can be tried again.
    showToast(apiErrorMessage(e, "Could not save the crop."), 3500);
  } finally {
    cropSaving.value = false;
  }
}

/* --- Control row motion -------------------------------------------------- */

/**
 * Opening the crop tool reshapes the control row: the annotation buttons go and
 * the tool's buttons arrive. On desktop the row is anchored to the right, so
 * the buttons that stay (view mode and crop) are pushed along into the space
 * the annotation buttons leave. They slide there rather than jump, which is
 * what lets the eye follow the crop button to where it will be pressed again
 * to save.
 *
 * Done by hand rather than with TransitionGroup because the buttons that move
 * are not all siblings: view mode and crop sit in a wrapper that exists for the
 * mobile stack, and TransitionGroup only animates its own direct children. So
 * this is the same technique written out. Every button's position is read before
 * the change, the ones that stay are put back where they were with a transform
 * once the new layout exists, and the transform is then transitioned away.
 * Buttons that leave are pinned where they stood while they fade (see
 * pinForLeave), so they drop out of the layout at once instead of holding their
 * space until the fade ends and making the slide finish with a jump.
 */
const controlRowRef = ref<HTMLElement | null>(null);
const rowRectsBefore = new Map<HTMLElement, DOMRect>();

const SLIDE_MS = 260;
/** The layout's mobile sheet open/close transition (`.panel` in default.vue). */
const SHEET_MS = 350;

function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

watch(
  cropEditing,
  () => {
    rowRectsBefore.clear();
    const row = controlRowRef.value;
    if (!row) return;
    for (const el of row.querySelectorAll<HTMLElement>(".ctrl-group"))
      rowRectsBefore.set(el, el.getBoundingClientRect());
  },
  // Before the component re-renders, so these are the old positions.
  { flush: "pre" },
);

watch(
  cropEditing,
  () => {
    const row = controlRowRef.value;
    if (!row || reducedMotion()) return;
    for (const el of row.querySelectorAll<HTMLElement>("[data-slide]")) {
      const from = rowRectsBefore.get(el);
      if (!from) continue;
      // Any slide still running is dropped first, so its transform does not
      // pollute the measurement of where the button now belongs.
      el.style.transition = "none";
      el.style.transform = "";
      const to = el.getBoundingClientRect();
      const dx = from.left - to.left;
      const dy = from.top - to.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      el.style.transform = `translate(${dx}px, ${dy}px)`;
      // Reading layout commits the offset before the transition is set, or the
      // browser would coalesce the two and nothing would animate.
      void el.offsetWidth;
      el.style.transition = `transform ${SLIDE_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1)`;
      el.style.transform = "";
      // Hand the transition back to the stylesheet once the slide is done. Left
      // inline, it would outrank the compact menu's fade on these two buttons.
      const done = (e: TransitionEvent) => {
        if (e.target !== el || e.propertyName !== "transform") return;
        el.style.transition = "";
        el.removeEventListener("transitionend", done);
      };
      el.addEventListener("transitionend", done);
    }
  },
  // After the DOM has patched, so the new layout can be measured.
  { flush: "post" },
);

/**
 * Takes a leaving button out of the layout while leaving it where it was.
 *
 * Positioned against its containing block from where it stood before the
 * change, which was read before anything moved. Falls back to its current
 * position when it leaves for some other reason.
 */
function pinForLeave(el: Element) {
  const node = el as HTMLElement;
  const from = rowRectsBefore.get(node) ?? node.getBoundingClientRect();
  const base = (
    node.offsetParent as HTMLElement | null
  )?.getBoundingClientRect();
  node.style.position = "absolute";
  node.style.margin = "0";
  node.style.left = `${from.left - (base?.left ?? 0)}px`;
  node.style.top = `${from.top - (base?.top ?? 0)}px`;
}

function unpin(el: Element) {
  const node = el as HTMLElement;
  node.style.position = "";
  node.style.margin = "";
  node.style.left = "";
  node.style.top = "";
}

// --- Display mode -------------------------------------------------------------
// Light, dark or follow the system. Cycled by the first button out of the menu;
// it themes the panel, not the scan, which is always on black.
const { pref: themePref, cycleTheme } = useTheme();
const THEME_LABEL = { light: "Light", dark: "Dark", system: "System" } as const;
const THEME_NEXT = { light: "dark", dark: "system", system: "light" } as const;
const themeTitle = computed(
  () =>
    `Display: ${THEME_LABEL[themePref.value]}. Switch to ${THEME_LABEL[
      THEME_NEXT[themePref.value]
    ].toLowerCase()}.`,
);

// --- Control menu -------------------------------------------------------------
// Every control folds behind one "more" button: on desktop they slide out to its
// left along the top edge, on mobile they rise out of it up the right-hand edge.
// The flag is shared so the layout can keep its mobile sheet clear of an open
// column, and fold the menu when the sheet is dragged; see useViewerControls.
const {
  open: controlsOpen,
  columnHeight,
  cropping: sharedCropping,
} = useViewerControls();
watch(
  cropEditing,
  (on) => {
    sharedCropping.value = on;
  },
  { immediate: true },
);
// The folded pills keep their place in the layout (they are only hidden), so
// this is the height of the open column whatever the menu's state, and it
// changes only when a pill arrives or leaves.
let rowObserver: ResizeObserver | null = null;
onMounted(() => {
  const row = controlRowRef.value;
  if (!row) return;
  rowObserver = new ResizeObserver(() => {
    columnHeight.value = row.getBoundingClientRect().height;
  });
  rowObserver.observe(row);
});
onBeforeUnmount(() => {
  rowObserver?.disconnect();
  if (thumbTimer) clearTimeout(thumbTimer);
  if (toastTimer) clearTimeout(toastTimer);
  controlsOpen.value = false;
  sharedCropping.value = false;
});

// Transient toast describing the last viewport-button action
const toastMessage = ref("");
let toastTimer: ReturnType<typeof setTimeout> | null = null;
function showToast(msg: string, duration = 1200) {
  toastMessage.value = msg;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastMessage.value = "";
    toastTimer = null;
  }, duration);
}

function toggleViewMode() {
  const next = mode.value === "pov" ? "orbit" : "pov";
  setMode(next);
  showToast(next === "pov" ? "POV view" : "Orbit view");
}

// Orthographic is orbit only, so asking for it from POV goes to orbit too.
function toggleProjection() {
  const next =
    projection.value === "orthographic" ? "perspective" : "orthographic";
  if (next === "orthographic" && mode.value === "pov") setMode("orbit");
  setProjection(next);
  showToast(next === "orthographic" ? "Orthographic view" : "Perspective view");
}
const projectionTitle = computed(() =>
  cropEditing.value
    ? "Perspective while cropping"
    : projection.value === "orthographic"
      ? "Switch to perspective"
      : "Switch to orthographic",
);

function toggleMeasure() {
  measureVisible.value = !measureVisible.value;
  showToast(measureVisible.value ? "Measurements on" : "Measurements off");
}

// Units for every measurement on screen, edge lengths and floor area alike.
// Metric unless this visitor switched before: a per-browser preference, so
// local storage, read after mount and never trusted to be there.
const MEASURE_UNIT_KEY = "measureUnit";
const measureUnit = ref<MeasureUnit>("metric");
onMounted(() => {
  try {
    if (localStorage.getItem(MEASURE_UNIT_KEY) === "imperial") {
      measureUnit.value = "imperial";
    }
  } catch {
    // Storage blocked: stay metric.
  }
});
function toggleMeasureUnit() {
  measureUnit.value = measureUnit.value === "metric" ? "imperial" : "metric";
  try {
    localStorage.setItem(MEASURE_UNIT_KEY, measureUnit.value);
  } catch {
    // Storage blocked: the switch still holds for this visit.
  }
  showToast(measureUnit.value === "metric" ? "Meters" : "Feet");
}

function toggleMarkers() {
  markersVisible.value = !markersVisible.value;
  showToast(markersVisible.value ? "Annotations on" : "Annotations off");
}

function toggleCreateMode() {
  createMode.value = !createMode.value;
  if (!createMode.value) {
    pendingPoint.value = null;
    pendingSnapshot.value = null;
  }
  if (!createMode.value) showToast("Canceled");
}

// Esc to cancel create mode / close active bubble
function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    if (cropEditing.value) {
      if (!cropSaving.value) cancelCropEdit();
    } else if (pendingPoint.value) {
      pendingPoint.value = null;
      pendingSnapshot.value = null;
    } else if (createMode.value) {
      createMode.value = false;
    } else if (selectedAnnotationId.value != null) {
      selectAnnotation(null);
    }
  }
}

onMounted(() => window.addEventListener("keydown", onKeydown));
onBeforeUnmount(() => window.removeEventListener("keydown", onKeydown));
</script>

<template>
  <div class="viewer">
    <canvas ref="canvasRef" @pointerdown="onCanvasPointerDown" />

    <div class="overlay">
      <div
        ref="controlRowRef"
        class="overlay-right"
        :class="{
          open: controlsOpen,
          cropping: canCrop && cropEditing,
        }"
      >
        <!-- Counting out from the menu button: display mode, projection, view
        mode, space measurements, annotations, then crop (admins) with the crop
        tool's buttons beyond it.

        DOM order is the desktop order, left to right: the crop tool's reset,
        rotate and mode buttons, crop, annotations, space measurements, view
        mode, projection, display, and the menu button. On desktop, opening the
        tool slides crop right into the space the annotation and measurement
        buttons leave (see "Control row motion" in the script). The mobile
        column is the same order read bottom up from the button.

        The crop buttons sit in a wrapper only so that on mobile they can stack
        bottom up from crop, so the tool grows away from the button rather than
        pushing crop around; on desktop it is display: contents and the row is
        laid out as if it were not there. `order` sets that stacking, see the
        stylesheet. -->
        <div class="ctrl-stack">
          <!-- Crop tool buttons, only while it is open. -->
          <Transition
            name="ctrl-pop"
            @before-leave="pinForLeave"
            @leave-cancelled="unpin"
          >
            <div
              v-if="canCrop && cropEditing"
              class="ctrl-group crop-reset-group"
            >
              <button
                class="ctrl-btn"
                title="Reset crop"
                aria-label="Reset crop"
                @click="onResetCrop"
              >
                <!-- Counter-clockwise arrow. -->
                <svg
                  viewBox="0 0 24 24"
                  width="17"
                  height="17"
                  fill="none"
                  stroke="#ffffff"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M1 4v6h6" />
                  <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
                </svg>
              </button>
            </div>
          </Transition>

          <Transition
            name="ctrl-pop"
            @before-leave="pinForLeave"
            @leave-cancelled="unpin"
          >
            <div
              v-if="canCrop && cropEditing"
              class="ctrl-group crop-rotate-group"
            >
              <!-- While the rings are up the pill stretches out to hold a
              quarter turn about the vertical, as the measure pill holds its
              unit switch: the turn most scans need, and fiddly to drag. -->
              <Transition name="unit-grow">
                <button
                  v-if="cropTool === 'rotate'"
                  class="ctrl-btn ctrl-unit"
                  title="Turn 90° about the vertical"
                  aria-label="Turn 90 degrees about the vertical"
                  @click="onTurnQuarter"
                >
                  90°
                </button>
              </Transition>
              <!-- Switches the scene between the box and the rotation rings,
              and stays lit while the rings are up. -->
              <button
                class="ctrl-btn ctrl-rotate"
                :class="{ active: cropTool === 'rotate' }"
                :title="
                  cropTool === 'rotate'
                    ? 'Back to the crop box'
                    : 'Rotate to level'
                "
                :aria-label="
                  cropTool === 'rotate'
                    ? 'Back to the crop box'
                    : 'Rotate to level'
                "
                :aria-pressed="cropTool === 'rotate'"
                @click="toggleRotateTool"
              >
                <!-- A spirit level: the bubble centred between its marks. -->
                <svg
                  viewBox="0 0 16 16"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.3"
                  stroke-linecap="round"
                  aria-hidden="true"
                >
                  <rect x="1.5" y="5" width="13" height="6" rx="3" />
                  <circle cx="8" cy="8" r="1.4" />
                  <path d="M5.2 6.3v3.4M10.8 6.3v3.4" />
                </svg>
              </button>
            </div>
          </Transition>

          <Transition
            name="ctrl-pop"
            @before-leave="pinForLeave"
            @leave-cancelled="unpin"
          >
            <div
              v-if="canCrop && cropEditing"
              class="ctrl-group crop-mode-group"
            >
              <!-- One press flips it, like the view-mode button, and the icon
            shows the mode in force rather than the one a press would choose.
            Off while rotating, when the box it applies to is not shown. -->
              <button
                class="ctrl-btn"
                :disabled="cropTool === 'rotate'"
                :title="
                  cropMode === 'keep'
                    ? 'Keeping inside the box (switch to removing)'
                    : 'Removing inside the box (switch to keeping)'
                "
                :aria-label="
                  cropMode === 'keep'
                    ? 'Switch to removing what is inside the box'
                    : 'Switch to keeping what is inside the box'
                "
                @click="toggleCropMode"
              >
                <svg
                  viewBox="0 0 16 16"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="#ffffff"
                  stroke-width="1.6"
                  stroke-linecap="round"
                  aria-hidden="true"
                >
                  <path d="M3 8h10" />
                  <path v-if="cropMode === 'keep'" d="M8 3v10" />
                </svg>
              </button>
              <!-- The round on screen: drop it, or confirm it and draw another
              on top. Off until there is something to drop or confirm. -->
              <button
                class="ctrl-btn"
                :disabled="!cropRoundPending"
                title="Discard this box"
                aria-label="Discard this box"
                @click="onDiscardRound"
              >
                <svg
                  viewBox="0 0 16 16"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="#ffffff"
                  stroke-width="1.6"
                  stroke-linecap="round"
                  aria-hidden="true"
                >
                  <path d="M4 4l8 8M12 4l-8 8" />
                </svg>
              </button>
              <button
                class="ctrl-btn"
                :disabled="!cropRoundPending"
                :title="
                  cropMode === 'remove'
                    ? 'Confirm this box and draw another'
                    : 'Confirm this box'
                "
                :aria-label="
                  cropMode === 'remove'
                    ? 'Confirm this box and draw another'
                    : 'Confirm this box'
                "
                @click="onConfirmRound"
              >
                <svg
                  viewBox="0 0 16 16"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="#ffffff"
                  stroke-width="1.6"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3 8.5l3.2 3L13 4.5" />
                </svg>
              </button>
            </div>
          </Transition>

          <!-- Crop: admins only, and only on an entry that exists. Furthest out:
          an editing tool, used far less than anything nearer the button. -->
          <div v-if="canCrop" class="ctrl-group crop-group" data-slide>
            <button
              class="ctrl-btn ctrl-crop"
              :class="{ active: cropEditing }"
              :title="cropEditing ? 'Save crop' : 'Crop and re-centre scan'"
              :aria-label="
                cropEditing ? 'Save crop' : 'Crop and re-centre scan'
              "
              :aria-pressed="cropEditing"
              :disabled="cropSaving"
              @click="onCropButton"
            >
              <!-- Crop marks: two overlapping right angles. -->
              <svg
                viewBox="0 0 16 16"
                width="18"
                height="18"
                fill="none"
                stroke="#ffffff"
                stroke-width="1.3"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M4.5 1v10.5H15" />
                <path d="M1 4.5h10.5V15" />
              </svg>
            </button>
          </div>
        </div>

        <!-- Annotation controls: hidden without a slug (e.g. an in-progress
        submission preview, which has nothing to annotate yet). Otherwise
        toggle always visible; add button signed-in users only. -->
        <!-- Gone while cropping, fading towards the row's anchored edge. On
        desktop the crop buttons slide into the space they leave. -->
        <Transition
          name="ctrl-out"
          @before-leave="pinForLeave"
          @leave-cancelled="unpin"
        >
          <div
            v-if="props.slug && !cropEditing"
            class="ctrl-group annotation-group"
          >
            <button
              class="ctrl-toggle"
              :class="{ active: markersVisible }"
              title="Show annotations"
              :aria-label="
                markersVisible ? 'Hide annotations' : 'Show annotations'
              "
              :aria-pressed="markersVisible"
              @click="toggleMarkers"
            >
              <span class="toggle-track"><span class="toggle-thumb" /></span>
            </button>
            <button
              v-if="loggedIn"
              class="ctrl-btn ctrl-add"
              :class="{ active: createMode }"
              :title="
                createMode
                  ? 'Click to place an annotation (Esc to cancel)'
                  : 'Add annotation'
              "
              :aria-label="
                createMode
                  ? 'Click to place an annotation (Esc to cancel)'
                  : 'Add annotation'
              "
              :aria-pressed="createMode"
              @click="toggleCreateMode"
            >
              <svg
                viewBox="0 0 16 16"
                width="14"
                height="14"
                fill="none"
                stroke="#ffffff"
                stroke-width="1"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M11.5 2.5l2 2L6 12H4v-2z" />
                <path d="M10 4l2 2" />
              </svg>
            </button>
          </div>
        </Transition>

        <!-- Space measurement toggle: sits just before annotations counting
        outward from the menu button, hidden while cropping like annotations.
        Turned on, its pill stretches out to the left to hold the unit switch,
        as the annotation pill holds its add button. -->
        <Transition
          name="ctrl-out"
          @before-leave="pinForLeave"
          @leave-cancelled="unpin"
        >
          <div
            v-if="props.modelUrl && !cropEditing"
            class="ctrl-group measure-group"
          >
            <Transition name="unit-grow">
              <button
                v-if="measureVisible"
                class="ctrl-btn ctrl-unit"
                :title="
                  measureUnit === 'metric'
                    ? 'Showing meters · switch to feet'
                    : 'Showing feet · switch to meters'
                "
                :aria-label="
                  measureUnit === 'metric'
                    ? 'Units: meters. Switch to feet'
                    : 'Units: feet. Switch to meters'
                "
                @click="toggleMeasureUnit"
              >
                {{ measureUnit === "metric" ? "m" : "ft" }}
              </button>
            </Transition>
            <button
              class="ctrl-btn ctrl-measure"
              :class="{ active: measureVisible }"
              :title="
                measureVisible ? 'Hide space measurements' : 'Measure space'
              "
              :aria-label="
                measureVisible ? 'Hide space measurements' : 'Measure space'
              "
              :aria-pressed="measureVisible"
              @click="toggleMeasure"
            >
              <!-- Angled ruler with graduation ticks. -->
              <svg
                viewBox="0 0 16 16"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                stroke-width="1.3"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <g transform="rotate(-45 8 8)">
                  <rect x="1.5" y="5.25" width="13" height="5.5" rx="1" />
                  <path d="M4.75 5.25v2.1M8 5.25v2.85M11.25 5.25v2.1" />
                </g>
              </svg>
            </button>
          </div>
        </Transition>

        <!-- View mode: single circle that changes icon -->
        <div class="ctrl-group view-mode-group">
          <button
            class="ctrl-btn"
            :title="
              mode === 'pov' ? 'Switch to orbit view' : 'Switch to POV view'
            "
            :aria-label="
              mode === 'pov' ? 'Switch to orbit view' : 'Switch to POV view'
            "
            @click="toggleViewMode"
          >
            <!-- Eye icon for POV mode -->
            <svg
              v-if="mode === 'pov'"
              viewBox="0 0 16 16"
              width="20"
              height="20"
              fill="none"
              stroke="#ffffff"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M1 8s2.5-5 7-5 7 5 7 5-2.5 5-7 5-7-5-7-5z" />
              <circle cx="8" cy="8" r="2" />
            </svg>
            <!-- Orbit icon for Orbit mode -->
            <svg
              v-else
              viewBox="252 0 810 750"
              width="20"
              height="20"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M657.382716 505.679012L442.469136 379.259259V126.419753L657.382716 0l214.91358 126.419753v252.839506z m164.345679-151.703703V192.158025l-139.061728 84.878222v162.550518z m-328.691358 0l139.061728 85.586172V269.602765l-139.061728-83.361185V353.975309zM657.382716 50.567901l-144.371358 88.822519L660.214519 227.555556h5.676246l140.174223-85.560889z"
                fill="#ffffff"
              />
              <path
                d="M720.592593 670.024691l-113.777778 101.135803v-79.03763C412.988049 675.018272 252.839506 581.290667 252.839506 467.753086c0-51.098864 30.340741-98.089086 80.845432-136.06558l33.261037 35.043556C326.997333 395.39042 303.407407 430.168494 303.407407 467.753086c0 86.926222 137.569975 158.84642 303.407408 173.776593V568.888889z"
                fill="#ffffff"
              />
              <path
                d="M783.802469 632.907852C916.770765 607.446914 1011.358025 543.149827 1011.358025 467.753086c0-42.085136-29.50637-80.693728-78.569877-111.059753l34.866568-34.866568C1026.439901 361.34558 1061.925926 412.204247 1061.925926 467.753086c0 100.819753-116.67279 186.191012-278.123457 216.064v-50.909234z"
                fill="#ffffff"
              />
            </svg>
          </button>
        </div>

        <!-- Projection: the same cube drawn each way, showing the one in use.
        Held at perspective while cropping, which the crop tool needs. -->
        <div class="ctrl-group projection-group">
          <button
            class="ctrl-btn"
            :title="projectionTitle"
            :aria-label="projectionTitle"
            :aria-pressed="projection === 'orthographic'"
            :disabled="cropEditing"
            @click="toggleProjection"
          >
            <!-- Perspective: the near edge tallest, the rest receding -->
            <svg
              v-if="projection === 'perspective'"
              viewBox="0 0 16 16"
              width="18"
              height="18"
              fill="none"
              stroke="#ffffff"
              stroke-width="1.2"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M8 2.6L14.2 5 12.5 11.1 8 14.5 3.5 11.1 1.8 5z" />
              <path d="M1.8 5L8 7.9 14.2 5M8 7.9v6.6" />
            </svg>
            <!-- Orthographic: isometric, every edge parallel to its pair -->
            <svg
              v-else
              viewBox="0 0 16 16"
              width="18"
              height="18"
              fill="none"
              stroke="#ffffff"
              stroke-width="1.2"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M8 1.75L13.4 4.875v6.25L8 14.25 2.6 11.125v-6.25z" />
              <path d="M2.6 4.875L8 8l5.4-3.125M8 8v6.25" />
            </svg>
          </button>
        </div>

        <!-- Display mode: sun, moon, or a screen for "follow the system".
        Nearest the menu button, so it is the first thing out of it. -->
        <div class="ctrl-group theme-group">
          <button
            class="ctrl-btn"
            :title="themeTitle"
            :aria-label="themeTitle"
            @click="cycleTheme"
          >
            <!-- Sun -->
            <svg
              v-if="themePref === 'light'"
              viewBox="0 0 16 16"
              width="18"
              height="18"
              fill="none"
              stroke="#ffffff"
              stroke-width="1.3"
              stroke-linecap="round"
              aria-hidden="true"
            >
              <circle cx="8" cy="8" r="2.75" />
              <path
                d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M3.4 12.6l1.06-1.06M11.54 4.46l1.06-1.06"
              />
            </svg>
            <!-- Moon -->
            <svg
              v-else-if="themePref === 'dark'"
              viewBox="0 0 16 16"
              width="18"
              height="18"
              fill="none"
              stroke="#ffffff"
              stroke-width="1.3"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path
                d="M13.2 10.1A5.6 5.6 0 0 1 5.9 2.8a5.6 5.6 0 1 0 7.3 7.3z"
              />
            </svg>
            <!-- Computer: follow the system -->
            <svg
              v-else
              viewBox="0 0 16 16"
              width="18"
              height="18"
              fill="none"
              stroke="#ffffff"
              stroke-width="1.3"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1" />
              <path d="M6 14h4M8 11v3" />
            </svg>
          </button>
        </div>

        <!-- The menu button, the one control always shown: folds the rest away
        and brings them back out of it. Last in the DOM, so it ends the desktop
        row on the right and the mobile column at the bottom. One icon serves
        both: the dots are drawn vertical for mobile and turned on their side
        for desktop's row by the stylesheet. -->
        <button
          class="ctrl-more"
          :class="{ active: controlsOpen }"
          :title="controlsOpen ? 'Hide controls' : 'Show controls'"
          :aria-label="controlsOpen ? 'Hide controls' : 'Show controls'"
          :aria-expanded="controlsOpen"
          @click="controlsOpen = !controlsOpen"
        >
          <svg
            viewBox="0 0 16 16"
            width="18"
            height="18"
            fill="currentColor"
            aria-hidden="true"
          >
            <circle cx="8" cy="3" r="1.4" />
            <circle cx="8" cy="8" r="1.4" />
            <circle cx="8" cy="13" r="1.4" />
          </svg>
        </button>
      </div>
    </div>

    <!-- Toasts sit in the middle of the scan. The annotation prompt and the
    crop tool's note share the spot, and step aside while a toast is up so the
    two never overlap. The note carries the crop warning because there is no
    panel left to put it in, and it is the one thing worth knowing before the
    next press saves. -->
    <div class="viewport-toast-wrap">
      <div
        v-if="createMode && !pendingPoint && !toastMessage"
        class="viewport-toast"
      >
        Click to place an annotation
      </div>
      <div v-if="cropEditing && !toastMessage" class="viewport-toast">
        {{
          cropSaving
            ? "Saving"
            : cropTool === "rotate"
              ? "Rotating"
              : "Cropping"
        }}
        <span
          v-if="
            !cropSaving && cropTool === 'box' && cropConfirmed.removals.length
          "
        >
          · {{ cropConfirmed.removals.length }} removed
        </span>
        <span v-if="!cropSaving && rotateReading" class="crop-note-reading">
          · {{ rotateReading }}
        </span>
        <span
          v-else-if="!cropSaving && cropTool === 'box' && cropEmptiesScan"
          class="crop-note-warn"
        >
          · covers the whole scan
        </span>
        <span
          v-else-if="!cropSaving && cropTool === 'box' && strandedCount"
          class="crop-note-warn"
        >
          · {{ strandedCount }}
          {{ strandedCount === 1 ? "annotation" : "annotations" }} affected
        </span>
      </div>
      <Transition name="toast">
        <div v-if="toastMessage" class="viewport-toast">{{ toastMessage }}</div>
      </Transition>
    </div>

    <MeasureLayer
      :measurement="roomMeasurement"
      :unit="measureUnit"
      :visible="measureVisible && !loading && !cropEditing"
      :project-segment="projectSegment"
    />

    <AnnotationsLayer
      v-if="annotations"
      :annotations="annotations"
      :markers-visible="markersVisible"
      :active-annotation-id="selectedAnnotationId"
      :project="project"
      :pending-point="pendingPoint"
      :pending-screen-x="pendingScreenX"
      :pending-screen-y="pendingScreenY"
      :saving="saving"
      :restroom-slug="props.slug ?? ''"
      @select-annotation="selectAnnotation($event)"
      @close-active="selectAnnotation(null)"
      @submit-annotation="saveAnnotation($event)"
      @cancel-create="
        pendingPoint = null;
        pendingSnapshot = null;
        createMode = false;
      "
    />

    <div v-if="loading" class="loading-overlay">
      <img src="/toilet-loader.gif" alt="Loading..." width="200" height="200" />
    </div>
    <div v-else-if="rateLimited" class="status">
      <span class="rate-limited"
        >Too many refreshes! Try again in a minute.</span
      >
    </div>
    <div v-else-if="error" class="status error">{{ error }}</div>
  </div>
</template>

<style scoped>
.viewer {
  position: relative;
  width: 100%;
  height: 100%;
  background: #000;
  overflow: hidden;
  /* A long- or force-press on iOS otherwise selects the whole viewport and
  opens the callout menu, where there is no copyable text. */
  -webkit-user-select: none;
  user-select: none;
  -webkit-touch-callout: none;
  -webkit-tap-highlight-color: transparent;
}
canvas {
  display: block;
  width: 100%;
  height: 100%;
  touch-action: none;
}
.viewer canvas {
  cursor: v-bind("createMode ? 'crosshair' : 'default'");
}
.overlay {
  position: absolute;
  top: 0.75rem;
  left: 0.75rem;
  right: 0.75rem;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  pointer-events: none;
}
.overlay > * {
  pointer-events: auto;
}
.overlay-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
/* Present only for the mobile stack below. Without a box of its own, its two
   groups sit in the desktop row exactly as they did before it existed. */
.ctrl-stack {
  display: contents;
}
.ctrl-group {
  display: flex;
  align-items: center;
  gap: 2px;
  background: none;
  border: var(--ctrl-group-border, 1px) solid #fff;
  border-radius: 999px;
  padding: var(--ctrl-group-pad-y, 4px) 5px;
}
.ctrl-btn {
  width: var(--ctrl-btn-size, 26px);
  height: var(--ctrl-btn-size, 26px);
  display: flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 50%;
  background: transparent;
  cursor: pointer;
  color: #000000;
  padding: 0;
  transition:
    background 0.12s,
    color 0.12s;
}
.ctrl-btn:hover {
  color: #666;
}
.ctrl-btn.active {
  background: #000;
  color: #fff;
}
.ctrl-add {
  background: transparent;
  border: 1px solid #fff;
}
.ctrl-add:hover {
  background: rgba(255, 255, 255, 0.15);
}
.ctrl-measure {
  color: #ffffff;
}
.ctrl-measure:hover {
  background: rgba(255, 255, 255, 0.15);
  color: #ffffff;
}
.ctrl-unit {
  color: #ffffff;
  font-family: Arial, Helvetica, sans-serif;
  font-size: 12px;
  line-height: 1;
  overflow: hidden;
  white-space: nowrap;
}
.ctrl-unit:hover {
  background: rgba(255, 255, 255, 0.15);
  color: #ffffff;
}
/* The unit switch grows out to the left of the measure button, stretching
   the pill's outline with it. */
.unit-grow-enter-active,
.unit-grow-leave-active {
  transition:
    width 0.2s ease,
    margin 0.2s ease,
    opacity 0.15s ease;
}
.unit-grow-enter-from,
.unit-grow-leave-to {
  width: 0;
  margin-right: -2px;
  opacity: 0;
}
.ctrl-add.active,
.ctrl-crop.active,
.ctrl-measure.active {
  background: #ff0000;
  color: #ffffff;
}
/* Lit white rather than red while the rings are up: red already means the crop
   button is the one that saves, and this is a switch between two views of the
   same edit. Its icon draws in currentColor so it can invert. */
.ctrl-rotate {
  color: #ffffff;
}
.ctrl-rotate.active {
  background: #ffffff;
  color: #000000;
}
.crop-note-reading {
  font-variant-numeric: tabular-nums;
}
.ctrl-btn:disabled {
  cursor: default;
  opacity: 0.6;
}
.crop-note-warn {
  color: #ff0000;
}
/* The crop tool's buttons pop in beside the crop button and out again. */
.ctrl-pop-enter-active,
.ctrl-pop-leave-active {
  transition:
    opacity 180ms ease,
    transform 180ms ease;
}
.ctrl-pop-enter-from,
.ctrl-pop-leave-to {
  opacity: 0;
  transform: scale(0.8);
}
/* The annotation buttons fade out towards the edge the row is anchored to, and
   back in from it. */
.ctrl-out-enter-active,
.ctrl-out-leave-active {
  transition:
    opacity 180ms ease,
    transform 180ms ease;
}
.ctrl-out-enter-from,
.ctrl-out-leave-to {
  opacity: 0;
  transform: translateX(12px);
}
/* A button on its way out cannot be pressed. Scoped under .overlay to outrank
   the mobile row's pointer-events rule. */
.overlay .ctrl-pop-leave-active,
.overlay .ctrl-out-leave-active {
  pointer-events: none;
}
@media (prefers-reduced-motion: reduce) {
  .ctrl-pop-enter-active,
  .ctrl-pop-leave-active,
  .ctrl-out-enter-active,
  .ctrl-out-leave-active {
    transition: none;
  }
}
/* --- Control menu ----------------------------------------------------------
   Everything folds behind the menu button. On desktop the row runs out to the
   button's left along the top edge; the mobile query below turns it into a
   column rising from the bottom-right corner. Folded pills keep their place in
   the layout and are only hidden, which is what lets the layout read the open
   column's height at any time (see useViewerControls). */

/* The row's gaps, and the space the folded pills keep, must not swallow
   clicks meant for the scan, so only the pills themselves take them. */
.overlay .overlay-right {
  pointer-events: none;
}
.overlay-right > * {
  pointer-events: auto;
}
/* A circle the height of the pills. */
.ctrl-more {
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: calc(
    var(--ctrl-btn-size, 26px) + 2 * var(--ctrl-group-pad-y, 4px) + 2 *
      var(--ctrl-group-border, 1px)
  );
  height: calc(
    var(--ctrl-btn-size, 26px) + 2 * var(--ctrl-group-pad-y, 4px) + 2 *
      var(--ctrl-group-border, 1px)
  );
  flex-shrink: 0;
  padding: 0;
  border: var(--ctrl-group-border, 1px) solid #fff;
  border-radius: 50%;
  background: transparent;
  color: #fff;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}
/* Horizontal dots for the row. */
.ctrl-more svg {
  transform: rotate(90deg);
}
.ctrl-more:hover {
  background: rgba(255, 255, 255, 0.15);
}
.ctrl-more.active {
  background: #fff;
  color: #000;
}
/* Each pill's distance from the button, counting outwards. It sets both the
   stagger and how far the pill travels, so further ones come from further
   away and the row reads as coming out of the button. The same in the desktop
   row and the mobile column: display, projection, view mode, annotations,
   crop, then the
   crop tool's buttons, which take the annotations' place while it is open. */
.theme-group {
  --reach: 0;
}
.projection-group {
  --reach: 1;
}
.view-mode-group {
  --reach: 2;
}
.measure-group {
  --reach: 3;
}
.annotation-group {
  --reach: 4;
}
.crop-group {
  --reach: 5;
}
.overlay-right.cropping .crop-group {
  --reach: 3;
}
.crop-mode-group {
  --reach: 4;
}
.crop-rotate-group {
  --reach: 5;
}
.crop-reset-group {
  --reach: 6;
}
/* Folding: all together, quickly. Visibility flips only once the fade ends, so
   nothing vanishes mid-fade, and while hidden the pills can be neither clicked
   nor tabbed to. The Vue enter/leave classes are left out so the crop tool's
   own pop and fade keep their transitions. */
.overlay-right
  .ctrl-group:not(.ctrl-pop-enter-active):not(.ctrl-pop-leave-active):not(
    .ctrl-out-enter-active
  ):not(.ctrl-out-leave-active) {
  transition:
    opacity 140ms ease,
    transform 160ms ease,
    visibility 0s linear 160ms;
}
/* Folded: faded, drawn in towards the button and out of reach. */
.overlay-right:not(.open) .ctrl-group {
  opacity: 0;
  visibility: hidden;
  transform: translateX(calc((var(--reach, 0) + 1) * 14px)) scale(0.85);
  transform-origin: right center;
}
/* Unfolding: the pill nearest the button first, each one a beat after. */
.overlay-right.open
  .ctrl-group:not(.ctrl-pop-enter-active):not(.ctrl-pop-leave-active):not(
    .ctrl-out-enter-active
  ):not(.ctrl-out-leave-active) {
  transition:
    opacity 200ms ease calc(var(--reach, 0) * 35ms),
    transform 260ms cubic-bezier(0.2, 0.8, 0.2, 1) calc(var(--reach, 0) * 35ms),
    visibility 0s linear calc(var(--reach, 0) * 35ms);
}
@media (prefers-reduced-motion: reduce) {
  .overlay-right .ctrl-group,
  .overlay-right.open .ctrl-group {
    transition: none !important;
  }
}
.ctrl-toggle {
  display: flex;
  align-items: center;
  border: 0;
  background: transparent;
  cursor: pointer;
  padding: 0 5px;
}
.toggle-track {
  width: 28px;
  height: 16px;
  background: none;
  border: 1px solid #fff;
  border-radius: 8px;
  position: relative;
  transition: background 0.15s;
}
.ctrl-toggle.active .toggle-track {
  background: #ff0000;
}
.toggle-thumb {
  position: absolute;
  width: 12px;
  height: 12px;
  background: #fff;
  border-radius: 50%;
  top: 2px;
  left: 2px;
  transition: left 0.15s;
}
.ctrl-toggle.active .toggle-thumb {
  left: 14px;
}
.loading-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.5);
  z-index: 10;
  pointer-events: none;
}
.status {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: #fff;
  pointer-events: none;
}
.status.error {
  color: #ff6b6b;
}
/* Same outlined treatment as .viewport-toast. */
.rate-limited {
  background: none;
  color: #fff;
  border: 1px solid #fff;
  font-size: 12px;
  padding: 6px 12px;
  border-radius: 3px;
}
.viewport-toast-wrap {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  pointer-events: none;
  z-index: 4;
}
.viewport-toast {
  background: none;
  color: #fff;
  border: 1px solid #fff;
  font-family: Arial, Helvetica, sans-serif;
  font-size: 12px;
  padding: 4px 10px;
  border-radius: 3px;
  white-space: nowrap;
}
.toast-enter-active,
.toast-leave-active {
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}
.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

@media (max-width: 750px) {
  .overlay {
    top: 0;
    bottom: 0;
    left: 0;
    right: 0;
    align-items: flex-start;
    padding: 0.75rem;
    z-index: 4;
  }
  /* The menu as a column up the right-hand edge, rising from the button in the
  bottom-right corner. A plain top-down column of the DOM order, so the button
  (last) is at the bottom, then display, projection, view mode and the
  annotation pill above it, then the crop stack, which keeps its own bottom-up `order` below. Only as
  wide as its widest pill, so it covers none of the layout's bottom nav. */
  .overlay-right {
    position: absolute;
    bottom: 0.75rem;
    right: 0.75rem;
    flex-direction: column;
    align-items: flex-end;
    justify-content: flex-end;
    gap: 8px;
  }
  /* The crop buttons, stacked: crop at the bottom, then the tool's mode, rotate
  and reset buttons above it while it is open. They grow upward from crop, so
  crop doesn't move when the tool opens. The DOM order is the desktop one, so
  `order` sets the stack's and column-reverse lays it bottom up. Transparent to pointer events like the
  column around it, so the gaps between buttons do not swallow touches meant
  for the scan. */
  .ctrl-stack {
    display: flex;
    flex-direction: column-reverse;
    align-items: flex-end;
    gap: 8px;
    pointer-events: none;
  }
  .ctrl-stack > * {
    pointer-events: auto;
  }
  .ctrl-stack > .crop-group {
    order: 0;
  }
  .ctrl-stack > .crop-mode-group {
    order: 1;
  }
  .ctrl-stack > .crop-rotate-group {
    order: 2;
  }
  .ctrl-stack > .crop-reset-group {
    order: 3;
  }
  /* Vertical dots for the column. */
  .ctrl-more svg {
    transform: none;
  }

  /* The annotation pill stands up like the column it is in: toggle on top, add
  button below, and the pill as wide as the round buttons around it (the
  desktop padding, turned on its side). */
  .annotation-group,
  .measure-group,
  .crop-rotate-group {
    flex-direction: column;
    padding: 5px var(--ctrl-group-pad-y, 4px);
    gap: 6px;
  }
  /* In the column the unit switch grows upward instead, above the ruler. */
  .unit-grow-enter-from,
  .unit-grow-leave-to {
    width: var(--ctrl-btn-size, 26px);
    height: 0;
    margin-right: 0;
    margin-bottom: -6px;
  }
  .unit-grow-enter-active,
  .unit-grow-leave-active {
    transition:
      height 0.2s ease,
      margin 0.2s ease,
      opacity 0.15s ease;
  }
  .ctrl-toggle {
    padding: 4px 0 0;
  }
  /* The switch stands up too, and on is up. */
  .toggle-track {
    width: 16px;
    height: 28px;
  }
  .toggle-thumb {
    top: 14px;
    transition: top 0.15s;
  }
  .ctrl-toggle.active .toggle-thumb {
    top: 2px;
    left: 2px;
  }

  /* Folded pills drop towards the button rather than sliding sideways. */
  .overlay-right:not(.open) .ctrl-group {
    transform: translateY(calc((var(--reach, 0) + 1) * 14px)) scale(0.85);
    transform-origin: bottom right;
  }
  /* Centred on what the sheet leaves visible: when it is dragged past its
  resting height it slides over the viewer's top (`--sheet-cover-frac`, from
  the layout). */
  .viewport-toast-wrap {
    top: calc(50% + 100dvh * var(--sheet-cover-frac, 0) / 2);
  }
}
</style>
