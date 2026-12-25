/// <reference types="vite/client" />
import "./styles.css";
import {
  aggregateModelHeatmaps,
  formatHitRatePercent,
  HEATMAP_AXES,
  type HeatmapAxis,
  type HeatmapCell,
  type HeatmapRow,
  type HeatmapSummary,
  type ModelHeatmap,
  resolveInitialResolution,
} from "./heatmap";
import { MESSAGES, resolveInitialLocale } from "./i18n";
import { canRefreshImmediately, isSnapshotStale } from "./refresh-policy";
import {
  ALLOWED_RESOLUTIONS,
  DEFAULT_RESOLUTION,
  type Locale,
  parseWeatherSnapshot,
  type ResolutionMinutes,
  type ViewState,
  type WeatherSnapshot,
  WINDOW_MINUTES,
} from "./types";

const SVG_NS = "http://www.w3.org/2000/svg";
const DEFAULT_GITHUB_REPO_URL = "https://github.com/uyuris/embercline";

function resolveSafeGithubRepoUrl(raw: string | undefined): string | null {
  const candidate = (raw ?? DEFAULT_GITHUB_REPO_URL).trim();
  if (candidate === "") {
    return null;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

const GITHUB_REPO_URL = resolveSafeGithubRepoUrl(
  import.meta.env.VITE_GITHUB_REPO_URL,
);
const AUTO_REFRESH_INTERVAL_MS = 60_000;
const UNKNOWN_TIME_TEXT = "--:--:-- UTC";
const MAX_RETRY_AFTER_INTERVAL_MS = 3_600_000;
const VISIBILITY_REFRESH_MIN_AGE_MS = 20_000;
const MIN_MANUAL_LOADING_MS = 580;
const UPDATED_FLASH_MS = 600;
const COPY_RESULT_MS = { copied: 1_600, error: 3_000 } as const;

type FetchTrigger = "initial" | "manual" | "auto";

interface ActiveFetch {
  readonly trigger: FetchTrigger;
  readonly controller: AbortController;
}

interface FetchErrorState {
  readonly status: number | null;
}

class HttpResponseError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | null;

  constructor(status: number, retryAfterSeconds: number | null) {
    super(`HTTP ${status}`);
    this.name = "HttpResponseError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

async function parseRetryAfterSeconds(
  response: Response,
): Promise<number | null> {
  const header = response.headers.get("Retry-After");
  if (header !== null) {
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      const candidate = (body as Record<string, unknown>).retry_after_seconds;
      if (
        typeof candidate === "number" &&
        Number.isFinite(candidate) &&
        candidate > 0
      ) {
        return candidate;
      }
    }
  } catch {
    // Non-JSON error bodies simply omit retry_after_seconds.
  }
  return null;
}

function computeRetryAfterWaitMs(retryAfterSeconds: number): number {
  return Math.min(
    Math.ceil(retryAfterSeconds) * 1000,
    MAX_RETRY_AFTER_INTERVAL_MS,
  );
}

interface CellPosition {
  readonly model: string | null;
  readonly axis: HeatmapAxis;
  readonly rowIdx: number;
  readonly cellIdx: number;
}

interface PopoverSelection extends CellPosition {
  readonly pinned: boolean;
}

/** One rendered heatmap. The elements outlive a snapshot; `rows` is always the latest one. */
interface HeatmapHandle {
  readonly blockEl: HTMLElement;
  readonly trackEls: readonly HTMLElement[];
  readonly cellEls: readonly (readonly HTMLDivElement[])[];
  readonly slotCount: number;
  rows: readonly HeatmapRow[];
  rovingRowIdx: number;
  rovingCellIdx: number;
}

interface ModelSectionHandle {
  readonly sectionEl: HTMLElement;
  readonly heatmaps: Readonly<Record<HeatmapAxis, HeatmapHandle>>;
}

function requireCellEl(
  handle: HeatmapHandle,
  rowIdx: number,
  cellIdx: number,
): HTMLDivElement {
  const cellEl = handle.cellEls[rowIdx]?.[cellIdx];
  if (!cellEl) {
    throw new Error(`Missing heatmap cell at (${rowIdx}, ${cellIdx})`);
  }
  return cellEl;
}

function setRovingCell(
  handle: HeatmapHandle,
  rowIdx: number,
  cellIdx: number,
): HTMLDivElement {
  const nextEl = requireCellEl(handle, rowIdx, cellIdx);
  requireCellEl(handle, handle.rovingRowIdx, handle.rovingCellIdx).tabIndex =
    -1;
  handle.rovingRowIdx = rowIdx;
  handle.rovingCellIdx = cellIdx;
  nextEl.tabIndex = 0;
  return nextEl;
}

function getCellIndexFromClientX(
  track: HTMLElement,
  clientX: number,
  cellCount: number,
): number {
  const rect = track.getBoundingClientRect();
  if (rect.width <= 0 || cellCount <= 0) {
    return 0;
  }
  const ratio = (clientX - rect.left) / rect.width;
  return Math.max(0, Math.min(cellCount - 1, Math.floor(ratio * cellCount)));
}

function appendNodes(parent: Node, ...nodes: readonly Node[]): void {
  for (const node of nodes) {
    parent.appendChild(node);
  }
}

function createSvg(
  viewBox: string,
  className: string,
  elements: readonly {
    tag: "path" | "circle" | "rect" | "line" | "polyline";
    attrs: Record<string, string>;
  }[],
  fillMode: "stroke" | "fill" = "stroke",
): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  if (fillMode === "stroke") {
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.75");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
  } else {
    svg.setAttribute("fill", "currentColor");
  }
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add(className);

  for (const item of elements) {
    const el = document.createElementNS(SVG_NS, item.tag);
    for (const [k, v] of Object.entries(item.attrs)) {
      el.setAttribute(k, v);
    }
    svg.appendChild(el);
  }
  return svg;
}

function createBrandIcon(): SVGSVGElement {
  return createSvg("0 0 24 24", "icon-brand", [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "9" } },
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "4.5" } },
    { tag: "path", attrs: { d: "M12 12L18.3 5.7" } },
    {
      tag: "circle",
      attrs: { cx: "12", cy: "12", r: "1.3", fill: "currentColor" },
    },
  ]);
}

function createRefreshIcon(): SVGSVGElement {
  return createSvg("0 0 24 24", "icon-svg", [
    { tag: "path", attrs: { d: "M21 12a9 9 0 1 1-2.64-6.36" } },
    { tag: "path", attrs: { d: "M21 3v6h-6" } },
  ]);
}

function createGithubIcon(): SVGSVGElement {
  return createSvg(
    "0 0 24 24",
    "icon-svg",
    [
      {
        tag: "path",
        attrs: {
          d: "M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2z",
        },
      },
    ],
    "fill",
  );
}

function createCopyIcon(): SVGSVGElement {
  return createSvg("0 0 24 24", "icon-svg", [
    {
      tag: "rect",
      attrs: { x: "9", y: "9", width: "13", height: "13", rx: "1" },
    },
    {
      tag: "path",
      attrs: { d: "M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" },
    },
  ]);
}

function createCheckIcon(): SVGSVGElement {
  return createSvg("0 0 24 24", "icon-svg", [
    { tag: "path", attrs: { d: "M20 6L9 17l-5-5" } },
  ]);
}

function createErrorIcon(className = "icon-state"): SVGSVGElement {
  return createSvg("0 0 24 24", className, [
    {
      tag: "path",
      attrs: {
        d: "M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z",
      },
    },
    { tag: "line", attrs: { x1: "12", y1: "9", x2: "12", y2: "13" } },
    { tag: "line", attrs: { x1: "12", y1: "17", x2: "12.01", y2: "17" } },
  ]);
}

function buildWeatherUrl(): string {
  const params = new URLSearchParams();
  params.set("resolution_minutes", "1");
  params.set("window_minutes", String(WINDOW_MINUTES));
  return `/api/v1/weather?${params.toString()}`;
}

function buildOneLiner(): string {
  const origin = window.location.origin;
  return `curl -fsSL "${origin}/install.sh" | sh -s -- --url "${origin}"`;
}

function formatUtcTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return UNKNOWN_TIME_TEXT;
  }
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss} UTC`;
}

class EmberclineHeatmapApp {
  private locale: Locale;
  private resolution: ResolutionMinutes = DEFAULT_RESOLUTION;
  private viewState: ViewState = { kind: "loading" };
  private lastSnapshot: WeatherSnapshot | null = null;
  private initialFetchError: FetchErrorState | null = null;
  private refreshError: FetchErrorState | null = null;
  private resolutionInvalid = false;
  private activeFetch: ActiveFetch | null = null;
  private autoRefreshTimer: number | null = null;
  private autoRefreshIntervalMs = AUTO_REFRESH_INTERVAL_MS;
  private lastFetchAtMs: number | null = null;
  private retryAfterUntilMs = 0;
  /** The connection came back in a background tab and nothing has been fetched since. */
  private reconnectedWhileHidden = false;
  private manualHoldTimer: number | null = null;
  private updatedFlashTimer: number | null = null;
  private copyState: "idle" | "copied" | "error" = "idle";
  private copyTimer: number | null = null;
  private latestCopyId = 0;
  private popoverSelection: PopoverSelection | null = null;
  /** The cell that was already pinned when the current press began; its click unpins it. */
  private unpinReservation: CellPosition | null = null;
  private readonly modelSections = new Map<string | null, ModelSectionHandle>();

  private readonly root: HTMLElement;

  // Header
  private langGroupEl!: HTMLDivElement;
  private langEnBtn!: HTMLButtonElement;
  private langJaBtn!: HTMLButtonElement;
  private refreshBtn!: HTMLButtonElement;
  private githubLinkEl: HTMLAnchorElement | null = null;
  private premiseEl!: HTMLParagraphElement;

  // Controls & legend bar
  private resolutionLabelEl!: HTMLSpanElement;
  private resolutionGroupEl!: HTMLDivElement;
  private legendNoDataLabelEl!: HTMLSpanElement;
  private callerRegionEl!: HTMLSpanElement;
  private timeEl!: HTMLSpanElement;
  private refreshErrorEl!: HTMLSpanElement;
  private refreshErrorTextEl!: HTMLSpanElement;

  // Heatmap list
  private modelsStackEl!: HTMLElement;

  // Bottom section: CLI one-liner
  private cliHeadingEl!: HTMLHeadingElement;
  private oneLinerCodeEl!: HTMLElement;
  private copyBtn!: HTMLButtonElement;
  private copyFeedbackEl!: HTMLSpanElement;

  // Shared popover
  private popoverEl!: HTMLDivElement;
  private popoverRangeEl!: HTMLSpanElement;
  private popoverRowNameEl!: HTMLSpanElement;
  private popoverHitLabelEl!: HTMLSpanElement;
  private popoverHitValEl!: HTMLSpanElement;
  private popoverSamplesLabelEl!: HTMLSpanElement;
  private popoverSamplesValEl!: HTMLSpanElement;

  constructor(root: HTMLElement) {
    this.root = root;
    this.locale = resolveInitialLocale(window.location.search);
    document.documentElement.lang = this.locale;

    const resResult = resolveInitialResolution(window.location.search);
    if (resResult.ok) {
      this.resolution = resResult.value;
    } else {
      this.resolutionInvalid = true;
      this.viewState = { kind: "error", detail: resResult.raw };
    }

    this.buildShell();
    this.bindUnpinReservationLifecycle();
    this.bindGlobalDismiss();
    this.bindVisibilityLifecycle();
    this.bindOnlineLifecycle();
    this.renderLocaleTexts();
    this.renderResolutionControls();
    this.renderViewState();

    if (resResult.ok) {
      void this.fetchWeather("initial");
    }
  }

  private buildShell(): void {
    const shell = document.createElement("div");
    shell.className = "shell";

    // Header bar
    const header = document.createElement("header");
    header.className = "top-header";

    const headerTop = document.createElement("div");
    headerTop.className = "header-top";

    const brand = document.createElement("div");
    brand.className = "header-brand";
    brand.appendChild(createBrandIcon());

    const brandName = document.createElement("h1");
    brandName.className = "brand-name";
    brandName.textContent = "Embercline";
    brand.appendChild(brandName);

    const controls = document.createElement("div");
    controls.className = "header-controls";

    this.langGroupEl = document.createElement("div");
    this.langGroupEl.className = "tab-group";
    this.langGroupEl.setAttribute("role", "group");

    this.langEnBtn = document.createElement("button");
    this.langEnBtn.type = "button";
    this.langEnBtn.className = "tab-btn";
    this.langEnBtn.textContent = "EN";
    this.langEnBtn.addEventListener("click", () => this.setLocale("en"));

    this.langJaBtn = document.createElement("button");
    this.langJaBtn.type = "button";
    this.langJaBtn.className = "tab-btn";
    this.langJaBtn.textContent = "JA";
    this.langJaBtn.addEventListener("click", () => this.setLocale("ja"));

    appendNodes(this.langGroupEl, this.langEnBtn, this.langJaBtn);

    this.refreshBtn = document.createElement("button");
    this.refreshBtn.type = "button";
    this.refreshBtn.className = "icon-btn";
    this.refreshBtn.appendChild(createRefreshIcon());
    this.refreshBtn.addEventListener("click", () => {
      if (this.resolutionInvalid) {
        this.applyResolution(this.resolution);
      }
      void this.fetchWeather("manual");
    });

    appendNodes(controls, this.langGroupEl, this.refreshBtn);
    if (GITHUB_REPO_URL !== null) {
      this.githubLinkEl = document.createElement("a");
      this.githubLinkEl.className = "icon-btn";
      this.githubLinkEl.href = GITHUB_REPO_URL;
      this.githubLinkEl.target = "_blank";
      this.githubLinkEl.rel = "noopener noreferrer";
      this.githubLinkEl.appendChild(createGithubIcon());
      controls.appendChild(this.githubLinkEl);
    }
    appendNodes(headerTop, brand, controls);

    this.premiseEl = document.createElement("p");
    this.premiseEl.className = "premise-text";

    appendNodes(header, headerTop, this.premiseEl);

    // Controls + Legend + Meta bar
    const toolbar = document.createElement("section");
    toolbar.className = "toolbar";

    const resolutionControl = document.createElement("div");
    resolutionControl.className = "control-block";

    this.resolutionLabelEl = document.createElement("span");
    this.resolutionLabelEl.id = "resolution-label";
    this.resolutionLabelEl.className = "control-label";

    this.resolutionGroupEl = document.createElement("div");
    this.resolutionGroupEl.className = "tab-group";
    this.resolutionGroupEl.setAttribute("role", "group");
    this.resolutionGroupEl.setAttribute("aria-labelledby", "resolution-label");

    appendNodes(
      resolutionControl,
      this.resolutionLabelEl,
      this.resolutionGroupEl,
    );

    const legend = document.createElement("div");
    legend.className = "legend";

    const legendMin = document.createElement("span");
    legendMin.className = "legend-tick";
    legendMin.textContent = "0%";

    const legendBar = document.createElement("span");
    legendBar.className = "legend-bar";
    legendBar.setAttribute("aria-hidden", "true");

    const legendMax = document.createElement("span");
    legendMax.className = "legend-tick";
    legendMax.textContent = "100%";

    const legendNoDataWrap = document.createElement("span");
    legendNoDataWrap.className = "legend-nodata";

    const legendNoDataSwatch = document.createElement("span");
    legendNoDataSwatch.className = "legend-nodata-swatch";
    legendNoDataSwatch.setAttribute("aria-hidden", "true");

    this.legendNoDataLabelEl = document.createElement("span");
    this.legendNoDataLabelEl.className = "legend-tick";

    appendNodes(legendNoDataWrap, legendNoDataSwatch, this.legendNoDataLabelEl);
    appendNodes(legend, legendMin, legendBar, legendMax, legendNoDataWrap);

    const meta = document.createElement("div");
    meta.className = "meta-info";

    this.callerRegionEl = document.createElement("span");
    this.callerRegionEl.className = "meta-caller";

    this.timeEl = document.createElement("span");
    this.timeEl.className = "meta-time";
    this.timeEl.textContent = UNKNOWN_TIME_TEXT;

    this.refreshErrorEl = document.createElement("span");
    this.refreshErrorEl.className = "meta-refresh-error";
    this.refreshErrorEl.setAttribute("role", "status");
    this.refreshErrorEl.setAttribute("aria-live", "polite");
    this.refreshErrorEl.hidden = true;
    this.refreshErrorTextEl = document.createElement("span");
    this.refreshErrorTextEl.className = "meta-refresh-error-text";
    appendNodes(
      this.refreshErrorEl,
      createErrorIcon("icon-inline-error"),
      this.refreshErrorTextEl,
    );

    appendNodes(meta, this.callerRegionEl, this.timeEl, this.refreshErrorEl);
    appendNodes(toolbar, resolutionControl, legend, meta);

    // Main content
    const main = document.createElement("main");
    main.className = "main-stack";

    this.modelsStackEl = document.createElement("section");
    this.modelsStackEl.className = "models-stack";

    // Bottom: CLI one-liner (flat hairline section)
    const cliSection = document.createElement("section");
    cliSection.className = "cli-section";

    this.cliHeadingEl = document.createElement("h2");
    this.cliHeadingEl.className = "section-heading";

    const commandRow = document.createElement("div");
    commandRow.className = "command-row";

    const pre = document.createElement("pre");
    pre.className = "command-pre";
    this.oneLinerCodeEl = document.createElement("code");
    this.oneLinerCodeEl.textContent = buildOneLiner();
    pre.appendChild(this.oneLinerCodeEl);

    this.copyBtn = document.createElement("button");
    this.copyBtn.type = "button";
    this.copyBtn.className = "icon-btn copy-btn";
    this.copyBtn.addEventListener("click", () => {
      void this.copyOneLiner();
    });

    appendNodes(commandRow, pre, this.copyBtn);

    this.copyFeedbackEl = document.createElement("span");
    this.copyFeedbackEl.className = "copy-feedback";
    this.copyFeedbackEl.setAttribute("aria-live", "polite");

    appendNodes(cliSection, this.cliHeadingEl, commandRow, this.copyFeedbackEl);

    appendNodes(main, this.modelsStackEl, cliSection);

    // Shared cell detail popover
    this.popoverEl = document.createElement("div");
    this.popoverEl.className = "cell-popover";
    this.popoverEl.setAttribute("role", "tooltip");
    this.popoverEl.hidden = true;

    const popHead = document.createElement("div");
    popHead.className = "pop-head";
    this.popoverRangeEl = document.createElement("span");
    this.popoverRangeEl.className = "pop-range";
    this.popoverRowNameEl = document.createElement("span");
    this.popoverRowNameEl.className = "pop-row-name";
    appendNodes(popHead, this.popoverRangeEl, this.popoverRowNameEl);

    const popGrid = document.createElement("div");
    popGrid.className = "pop-grid";

    const makePopRow = (): [
      HTMLDivElement,
      HTMLSpanElement,
      HTMLSpanElement,
    ] => {
      const row = document.createElement("div");
      row.className = "pop-row";
      const label = document.createElement("span");
      label.className = "pop-label";
      const val = document.createElement("span");
      val.className = "pop-val";
      appendNodes(row, label, val);
      return [row, label, val];
    };

    const [hitRow, hitLabel, hitVal] = makePopRow();
    this.popoverHitLabelEl = hitLabel;
    this.popoverHitValEl = hitVal;

    const [samplesRow, samplesLabel, samplesVal] = makePopRow();
    this.popoverSamplesLabelEl = samplesLabel;
    this.popoverSamplesValEl = samplesVal;

    appendNodes(popGrid, hitRow, samplesRow);
    appendNodes(this.popoverEl, popHead, popGrid);

    appendNodes(shell, header, toolbar, main);
    this.root.replaceChildren(shell, this.popoverEl);
  }

  /** Runs in the capture phase, so a new press drops the old reservation before a track makes its own. */
  private bindUnpinReservationLifecycle(): void {
    const drop = (): void => {
      this.unpinReservation = null;
    };
    document.addEventListener("pointerdown", drop, true);
    document.addEventListener("pointercancel", drop, true);
    document.addEventListener(
      "pointerup",
      (event) => {
        // The click arrives after pointerup, so a release on the reserved cell keeps the reservation.
        if (!this.isOnReservedPin(event)) {
          drop();
        }
      },
      true,
    );
  }

  private isOnReservedPin(event: MouseEvent): boolean {
    const reserved = this.unpinReservation;
    if (reserved === null || !this.isPinnedAt(reserved)) {
      return false;
    }
    const handle = this.requireHeatmap(reserved);
    const track = handle.trackEls[reserved.rowIdx];
    if (!track) {
      throw new Error(`Missing heatmap track at ${reserved.rowIdx}`);
    }
    const rect = track.getBoundingClientRect();
    const cellWidth = rect.width / handle.slotCount;
    const left = rect.left + cellWidth * reserved.cellIdx;
    // Browsers floor click coordinates to whole pixels, unlike those of pointerdown.
    return (
      event.clientX >= Math.floor(left) &&
      event.clientX <= left + cellWidth &&
      event.clientY >= Math.floor(rect.top) &&
      event.clientY <= rect.bottom
    );
  }

  private bindGlobalDismiss(): void {
    document.addEventListener("pointerdown", (event) => {
      if (this.popoverSelection === null) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Node)) {
        this.hidePopover();
        return;
      }
      if (
        this.popoverEl.contains(target) ||
        this.refreshBtn.contains(target) ||
        (target instanceof Element && target.closest(".heat-track") !== null)
      ) {
        return;
      }
      this.hidePopover();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.popoverSelection !== null) {
        this.hidePopover();
      }
    });

    window.addEventListener("resize", () => {
      this.positionPopover();
    });
  }

  private bindVisibilityLifecycle(): void {
    document.addEventListener("visibilitychange", () => {
      if (this.resolutionInvalid) {
        return;
      }
      if (document.visibilityState !== "visible") {
        this.clearAutoRefreshTimer();
        return;
      }
      const now = Date.now();
      const elapsed =
        this.lastFetchAtMs === null
          ? VISIBILITY_REFRESH_MIN_AGE_MS
          : now - this.lastFetchAtMs;
      const recovering =
        this.reconnectedWhileHidden &&
        (this.refreshError !== null || this.initialFetchError !== null) &&
        this.canRefreshImmediately();
      if (elapsed >= VISIBILITY_REFRESH_MIN_AGE_MS || recovering) {
        void this.fetchWeather("auto");
      } else {
        this.scheduleAutoRefresh();
      }
    });
  }

  private bindOnlineLifecycle(): void {
    window.addEventListener("online", () => {
      if (this.canRefreshImmediately()) {
        void this.fetchWeather("auto");
      } else if (document.visibilityState !== "visible") {
        this.reconnectedWhileHidden = true;
      }
    });
  }

  private canRefreshImmediately(): boolean {
    return canRefreshImmediately({
      resolutionInvalid: this.resolutionInvalid,
      visibilityState: document.visibilityState,
      userFetchActive: this.isUserFetchActive(),
      nowMs: Date.now(),
      retryAfterUntilMs: this.retryAfterUntilMs,
    });
  }

  private clearAutoRefreshTimer(): void {
    if (this.autoRefreshTimer !== null) {
      window.clearTimeout(this.autoRefreshTimer);
      this.autoRefreshTimer = null;
    }
  }

  private scheduleAutoRefresh(): void {
    this.clearAutoRefreshTimer();
    if (this.resolutionInvalid || document.visibilityState !== "visible") {
      return;
    }
    this.autoRefreshTimer = window.setTimeout(() => {
      this.autoRefreshTimer = null;
      if (document.visibilityState !== "visible") {
        return;
      }
      void this.fetchWeather("auto");
    }, this.autoRefreshIntervalMs);
  }

  private isUserFetchActive(): boolean {
    return this.activeFetch !== null && this.activeFetch.trigger !== "auto";
  }

  private renderRefreshButton(): void {
    const loading = this.isUserFetchActive() || this.manualHoldTimer !== null;
    this.refreshBtn.classList.toggle("is-loading", loading);
    if (loading) {
      this.refreshBtn.setAttribute("aria-busy", "true");
    } else {
      this.refreshBtn.removeAttribute("aria-busy");
    }
  }

  private restartManualHold(trigger: "initial" | "manual"): void {
    if (this.manualHoldTimer !== null) {
      window.clearTimeout(this.manualHoldTimer);
      this.manualHoldTimer = null;
    }
    if (trigger === "manual") {
      this.manualHoldTimer = window.setTimeout(() => {
        this.manualHoldTimer = null;
        this.renderRefreshButton();
      }, MIN_MANUAL_LOADING_MS);
    }
  }

  private clearUpdatedFlash(): void {
    if (this.updatedFlashTimer !== null) {
      window.clearTimeout(this.updatedFlashTimer);
      this.updatedFlashTimer = null;
    }
    this.timeEl.classList.remove("is-updated");
  }

  private triggerUpdatedFlash(): void {
    this.clearUpdatedFlash();
    void this.timeEl.offsetWidth;
    this.timeEl.classList.add("is-updated");
    this.updatedFlashTimer = window.setTimeout(() => {
      this.updatedFlashTimer = null;
      this.timeEl.classList.remove("is-updated");
    }, UPDATED_FLASH_MS);
  }

  private syncQueryParam(key: "lang" | "res", value: string): void {
    const url = new URL(window.location.href);
    url.searchParams.set(key, value);
    window.history.replaceState(null, "", url.toString());
  }

  private setLocale(next: Locale): void {
    if (this.locale === next) {
      return;
    }
    this.locale = next;
    document.documentElement.lang = next;
    this.syncQueryParam("lang", next);
    this.clearModelsStack();
    this.renderLocaleTexts();
    this.renderResolutionControls();
    this.renderViewState();
  }

  private setResolution(next: ResolutionMinutes): void {
    if (this.resolution === next && this.viewState.kind !== "error") {
      return;
    }
    this.applyResolution(next);
    this.clearModelsStack();
    this.renderResolutionControls();
    if (this.lastSnapshot !== null) {
      this.viewState = { kind: "ready", snapshot: this.lastSnapshot };
      this.renderViewState();
      return;
    }
    void this.fetchWeather("initial");
  }

  private applyResolution(next: ResolutionMinutes): void {
    this.resolution = next;
    this.resolutionInvalid = false;
    this.syncQueryParam("res", String(next));
  }

  private renderLocaleTexts(): void {
    const msg = MESSAGES[this.locale];

    // ui-prose-exception: 1798167884723-02246e4f
    this.premiseEl.textContent = msg.premiseText;

    this.langGroupEl.setAttribute("aria-label", msg.langSwitchAria);
    this.langEnBtn.classList.toggle("is-active", this.locale === "en");
    this.langEnBtn.setAttribute("aria-pressed", String(this.locale === "en"));
    this.langJaBtn.classList.toggle("is-active", this.locale === "ja");
    this.langJaBtn.setAttribute("aria-pressed", String(this.locale === "ja"));

    this.refreshBtn.setAttribute("aria-label", msg.refreshAria);
    if (this.githubLinkEl !== null) {
      this.githubLinkEl.setAttribute("aria-label", msg.githubAria);
    }
    this.resolutionLabelEl.textContent = msg.resolutionLabel;

    this.legendNoDataLabelEl.textContent = msg.legendNoData;
    this.cliHeadingEl.textContent = msg.cliHeading;
    this.renderCopyState();

    this.popoverHitLabelEl.textContent = msg.popoverHitRate;
    this.popoverSamplesLabelEl.textContent = msg.popoverSamples;
    this.renderRefreshError();
  }

  private renderRefreshError(): void {
    if (this.refreshError === null) {
      this.refreshErrorEl.hidden = true;
      this.refreshErrorTextEl.textContent = "";
      return;
    }
    const msg = MESSAGES[this.locale];
    this.refreshErrorTextEl.textContent = msg.formatRefreshError(
      this.refreshError.status,
    );
    this.refreshErrorEl.hidden = false;
  }

  private renderResolutionControls(): void {
    const msg = MESSAGES[this.locale];
    this.resolutionGroupEl.replaceChildren();
    for (const res of ALLOWED_RESOLUTIONS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tab-btn";
      const active = this.resolution === res;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
      btn.textContent = msg.formatResolution(res);
      btn.addEventListener("click", () => this.setResolution(res));
      this.resolutionGroupEl.appendChild(btn);
    }
  }

  private renderViewState(): void {
    const msg = MESSAGES[this.locale];

    if (this.viewState.kind === "loading") {
      if (this.lastSnapshot === null) {
        this.callerRegionEl.textContent = "";
        this.clearModelsStack();
        const panel = document.createElement("div");
        panel.className = "state-panel state-loading";
        panel.appendChild(createBrandIcon());
        const label = document.createElement("p");
        label.className = "state-label";
        label.textContent = msg.loadingLabel;
        panel.appendChild(label);
        this.modelsStackEl.appendChild(panel);
      }
      return;
    }

    if (this.viewState.kind === "error") {
      this.clearUpdatedFlash();
      this.timeEl.textContent = UNKNOWN_TIME_TEXT;
      this.callerRegionEl.textContent = "";
      this.clearModelsStack();
      const panel = document.createElement("div");
      panel.className = "state-panel state-error";
      panel.appendChild(createErrorIcon());
      const label = document.createElement("p");
      label.className = "state-label";
      label.textContent =
        this.initialFetchError !== null
          ? msg.formatInitialError(this.initialFetchError.status)
          : `${msg.errorLabel}: ${msg.formatInvalidResolution(this.viewState.detail)}`;
      panel.appendChild(label);
      this.modelsStackEl.appendChild(panel);
      return;
    }

    const snap = this.viewState.snapshot;
    this.timeEl.textContent = formatUtcTimestamp(snap.generated_at);

    const summary = aggregateModelHeatmaps(snap, this.resolution);
    this.callerRegionEl.textContent = msg.formatCallerRegion(
      snap.caller_region,
    );

    this.renderModels(summary);
  }

  /** Closes the popover and drops every section, so the next render builds them anew. */
  private clearModelsStack(): void {
    this.hidePopover();
    this.modelSections.clear();
    this.modelsStackEl.replaceChildren();
  }

  private renderModels(summary: HeatmapSummary): void {
    if (this.modelSections.size === 0) {
      this.modelsStackEl.replaceChildren();
    }
    const nextModels = new Set(summary.models.map((model) => model.model));
    for (const [name, handle] of this.modelSections) {
      if (nextModels.has(name)) {
        continue;
      }
      if (this.popoverSelection?.model === name) {
        this.hidePopover();
      }
      this.modelSections.delete(name);
      handle.sectionEl.remove();
    }

    // Sections already follow the sorted model order, so new ones are inserted around them
    // and existing ones never move: moving a node would blur it and drop pointer capture.
    let followingEl = this.modelsStackEl.firstElementChild;
    for (const model of summary.models) {
      const existing = this.modelSections.get(model.model);
      if (existing) {
        this.updateModelSection(existing, model);
        followingEl = existing.sectionEl.nextElementSibling;
      } else {
        const created = this.createModelSection(model);
        this.modelSections.set(model.model, created);
        this.modelsStackEl.insertBefore(created.sectionEl, followingEl);
      }
    }
    this.renderPopover();
  }

  private updateModelSection(
    handle: ModelSectionHandle,
    model: ModelHeatmap,
  ): void {
    for (const axis of HEATMAP_AXES) {
      this.updateHeatmap(handle.heatmaps[axis], model.model, model.rows[axis]);
    }
  }

  private updateHeatmap(
    handle: HeatmapHandle,
    model: string | null,
    rows: readonly HeatmapRow[],
  ): void {
    const msg = MESSAGES[this.locale];
    handle.rows = rows;
    const labelPrefix = model === null ? "" : `${model} `;
    rows.forEach((row, rowIdx) => {
      row.cells.forEach((cell, cellIdx) => {
        const cellEl = requireCellEl(handle, rowIdx, cellIdx);
        cellEl.classList.toggle("is-empty", cell.hitRate === null);
        if (cell.hitRate === null) {
          cellEl.style.removeProperty("--cell-rate");
        } else {
          cellEl.style.setProperty(
            "--cell-rate",
            `${(cell.hitRate * 100).toFixed(1)}%`,
          );
        }
        cellEl.setAttribute(
          "aria-label",
          `${labelPrefix}${row.label} ${msg.formatGapRange(cell.gapStartMin, cell.gapEndMin)} ${this.formatCellRate(cell)} (${cell.hits}/${cell.total})`,
        );
      });
    });
  }

  private formatCellRate(cell: HeatmapCell): string {
    return cell.hitRate === null
      ? MESSAGES[this.locale].popoverNoData
      : formatHitRatePercent(cell.hits, cell.total);
  }

  private isPopoverAt(position: CellPosition): boolean {
    const selection = this.popoverSelection;
    return (
      selection !== null &&
      selection.model === position.model &&
      selection.axis === position.axis &&
      selection.rowIdx === position.rowIdx &&
      selection.cellIdx === position.cellIdx
    );
  }

  private isPinnedAt(position: CellPosition): boolean {
    return this.popoverSelection?.pinned === true && this.isPopoverAt(position);
  }

  private createModelSection(model: ModelHeatmap): ModelSectionHandle {
    const section = document.createElement("article");
    section.className = "model-section";

    if (model.model !== null) {
      section.dataset.model = model.model;

      const nameEl = document.createElement("h2");
      nameEl.className = "model-name";
      nameEl.textContent = model.model;
      section.appendChild(nameEl);
    }

    const heatmaps = {
      region: this.createHeatmap(model, "region"),
      context: this.createHeatmap(model, "context"),
    };
    const pair = document.createElement("div");
    pair.className = "heatmap-pair";
    appendNodes(pair, ...HEATMAP_AXES.map((axis) => heatmaps[axis].blockEl));
    section.appendChild(pair);

    const handle: ModelSectionHandle = { sectionEl: section, heatmaps };
    this.updateModelSection(handle, model);
    return handle;
  }

  private createHeatmap(model: ModelHeatmap, axis: HeatmapAxis): HeatmapHandle {
    const msg = MESSAGES[this.locale];
    const rows = model.rows[axis];
    const headingText = msg.axisHeadings[axis];

    const block = document.createElement("section");
    block.className = "heatmap-block";
    block.dataset.axis = axis;

    const heading = document.createElement("h3");
    heading.className = "axis-heading";
    heading.textContent = headingText;

    const grid = document.createElement("div");
    grid.className = "heatmap-grid";
    grid.setAttribute("role", "grid");
    grid.setAttribute(
      "aria-label",
      model.model === null ? headingText : `${model.model} ${headingText}`,
    );
    appendNodes(block, heading, grid);

    const trackEls: HTMLElement[] = [];
    const cellEls: HTMLDivElement[][] = [];
    const handle: HeatmapHandle = {
      blockEl: block,
      trackEls,
      cellEls,
      slotCount: model.slotCount,
      rows,
      rovingRowIdx: 0,
      rovingCellIdx: 0,
    };
    const lastRowIdx = rows.length - 1;
    const lastCellIdx = model.slotCount - 1;
    const at = (rowIdx: number, cellIdx: number): CellPosition => ({
      model: model.model,
      axis,
      rowIdx,
      cellIdx,
    });

    const moveFocus = (nextRowIdx: number, nextCellIdx: number): void => {
      setRovingCell(handle, nextRowIdx, nextCellIdx).focus();
      this.showPopover(at(nextRowIdx, nextCellIdx), false);
    };

    rows.forEach((rowData, rowIdx) => {
      const row = document.createElement("div");
      row.className = "heat-row";
      row.setAttribute("role", "row");

      const rowLabel = document.createElement("span");
      rowLabel.className = "row-label";
      rowLabel.setAttribute("role", "rowheader");
      rowLabel.textContent = rowData.label;

      const track = document.createElement("div");
      track.className = "heat-track";
      track.setAttribute("role", "presentation");
      track.style.setProperty("--cell-count", String(model.slotCount));
      track.dataset.resolution = String(model.resolutionMinutes);

      const rowCells: HTMLDivElement[] = [];

      rowData.cells.forEach((_, cellIdx) => {
        const cellEl = document.createElement("div");
        cellEl.className = "heat-cell";
        cellEl.setAttribute("role", "gridcell");
        cellEl.tabIndex = rowIdx === 0 && cellIdx === 0 ? 0 : -1;

        cellEl.addEventListener("focus", () => {
          setRovingCell(handle, rowIdx, cellIdx);
          if (!this.popoverSelection?.pinned) {
            this.showPopover(at(rowIdx, cellIdx), false);
          }
        });
        cellEl.addEventListener("blur", () => {
          if (
            this.isPopoverAt(at(rowIdx, cellIdx)) &&
            !this.popoverSelection?.pinned
          ) {
            this.hidePopover();
          }
        });
        cellEl.addEventListener("keydown", (event) => {
          switch (event.key) {
            case "ArrowRight":
              event.preventDefault();
              moveFocus(rowIdx, Math.min(lastCellIdx, cellIdx + 1));
              break;
            case "ArrowLeft":
              event.preventDefault();
              moveFocus(rowIdx, Math.max(0, cellIdx - 1));
              break;
            case "ArrowDown":
              event.preventDefault();
              moveFocus(Math.min(lastRowIdx, rowIdx + 1), cellIdx);
              break;
            case "ArrowUp":
              event.preventDefault();
              moveFocus(Math.max(0, rowIdx - 1), cellIdx);
              break;
            case "Home":
              event.preventDefault();
              moveFocus(rowIdx, 0);
              break;
            case "End":
              event.preventDefault();
              moveFocus(rowIdx, lastCellIdx);
              break;
            case "Enter":
            case " ":
              event.preventDefault();
              if (!event.repeat) {
                this.togglePin(at(rowIdx, cellIdx));
              }
              break;
            case "Escape":
              event.preventDefault();
              this.hidePopover();
              break;
            default:
              break;
          }
        });

        rowCells.push(cellEl);
        track.appendChild(cellEl);
      });

      trackEls.push(track);
      cellEls.push(rowCells);

      let scrubPointerId: number | null = null;
      let lastScrubIdx = -1;

      track.addEventListener("pointerdown", (event) => {
        if (event.pointerType === "mouse" && event.button !== 0) {
          return;
        }
        const idx = getCellIndexFromClientX(
          track,
          event.clientX,
          model.slotCount,
        );
        scrubPointerId = event.pointerId;
        lastScrubIdx = idx;
        if (this.isPinnedAt(at(rowIdx, idx))) {
          // The unpin waits for the click, which follows the focus of the same press.
          this.unpinReservation = at(rowIdx, idx);
        } else {
          setRovingCell(handle, rowIdx, idx);
          this.togglePin(at(rowIdx, idx));
        }
        try {
          track.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic pointer events without active pointerId may reject capture.
        }
      });

      track.addEventListener("pointermove", (event) => {
        const idx = getCellIndexFromClientX(
          track,
          event.clientX,
          model.slotCount,
        );
        if (scrubPointerId === event.pointerId) {
          if (idx !== lastScrubIdx) {
            this.unpinReservation = null;
            lastScrubIdx = idx;
            setRovingCell(handle, rowIdx, idx);
            this.showPopover(at(rowIdx, idx), true);
          }
          return;
        }
        if (event.pointerType === "mouse" && !this.popoverSelection?.pinned) {
          if (!this.isPopoverAt(at(rowIdx, idx))) {
            this.showPopover(at(rowIdx, idx), false);
          }
        }
      });

      const finishScrub = (event: PointerEvent): void => {
        if (scrubPointerId !== event.pointerId) {
          return;
        }
        scrubPointerId = null;
        lastScrubIdx = -1;
        if (track.hasPointerCapture(event.pointerId)) {
          try {
            track.releasePointerCapture(event.pointerId);
          } catch {
            // Ignore capture release errors on detached pointers.
          }
        }
      };

      track.addEventListener("pointerup", finishScrub);
      track.addEventListener("pointercancel", finishScrub);
      track.addEventListener("click", (event) => {
        const unpins = this.isOnReservedPin(event);
        this.unpinReservation = null;
        if (unpins) {
          this.hidePopover();
        }
      });
      track.addEventListener("pointerleave", () => {
        if (
          scrubPointerId === null &&
          this.popoverSelection !== null &&
          !this.popoverSelection.pinned &&
          this.popoverSelection.model === model.model &&
          this.popoverSelection.axis === axis &&
          this.popoverSelection.rowIdx === rowIdx
        ) {
          this.hidePopover();
        }
      });

      appendNodes(row, rowLabel, track);
      grid.appendChild(row);
    });

    const axisRow = document.createElement("div");
    axisRow.className = "axis-row";
    axisRow.setAttribute("aria-hidden", "true");

    const axisSpacer = document.createElement("span");
    const axisTicks = document.createElement("div");
    axisTicks.className = "axis-ticks";
    for (const tick of msg.axisTicks) {
      const t = document.createElement("span");
      t.className = "axis-tick";
      t.textContent = tick;
      axisTicks.appendChild(t);
    }

    appendNodes(axisRow, axisSpacer, axisTicks);
    grid.appendChild(axisRow);

    // Both heatmaps share the time scale, so only the last one names it.
    if (axis === HEATMAP_AXES.at(-1)) {
      const axisCaptionRow = document.createElement("div");
      axisCaptionRow.className = "axis-caption-row";
      axisCaptionRow.setAttribute("aria-hidden", "true");
      const axisCaptionSpacer = document.createElement("span");
      const axisCaption = document.createElement("span");
      axisCaption.className = "axis-caption";
      axisCaption.textContent = msg.axisLabel;
      appendNodes(axisCaptionRow, axisCaptionSpacer, axisCaption);
      grid.appendChild(axisCaptionRow);
    }

    return handle;
  }

  private showPopover(position: CellPosition, pinned: boolean): void {
    if (!this.isPopoverAt(position)) {
      this.selectedCellEl()?.classList.remove("is-selected");
    }
    this.popoverSelection = { ...position, pinned };
    this.renderPopover();
  }

  /** The one pin rule for mouse, touch and keyboard: pin this cell, or close it if pinned. */
  private togglePin(position: CellPosition): void {
    if (this.isPinnedAt(position)) {
      this.hidePopover();
    } else {
      this.showPopover(position, true);
    }
  }

  private selectedCellEl(): HTMLDivElement | null {
    const selection = this.popoverSelection;
    if (selection === null) {
      return null;
    }
    return requireCellEl(
      this.requireHeatmap(selection),
      selection.rowIdx,
      selection.cellIdx,
    );
  }

  private requireHeatmap({ model, axis }: CellPosition): HeatmapHandle {
    const handle = this.modelSections.get(model);
    if (!handle) {
      throw new Error(`Missing model section: ${model}`);
    }
    return handle.heatmaps[axis];
  }

  /** Writes the selected cell's latest values into the popover and places it at the cell. */
  private renderPopover(): void {
    const selection = this.popoverSelection;
    if (selection === null) {
      return;
    }
    const row = this.requireHeatmap(selection).rows[selection.rowIdx];
    const cell = row?.cells[selection.cellIdx];
    if (!row || !cell) {
      throw new Error(
        `Missing heatmap data at (${selection.rowIdx}, ${selection.cellIdx})`,
      );
    }
    this.selectedCellEl()?.classList.add("is-selected");

    this.popoverRangeEl.textContent = MESSAGES[this.locale].formatGapRange(
      cell.gapStartMin,
      cell.gapEndMin,
    );
    this.popoverRowNameEl.textContent = row.label;
    this.popoverHitValEl.textContent = this.formatCellRate(cell);
    this.popoverSamplesValEl.textContent = `${cell.hits} / ${cell.total}`;

    this.popoverEl.hidden = false;
    this.positionPopover();
  }

  private positionPopover(): void {
    const anchor = this.selectedCellEl();
    if (anchor === null) {
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const popRect = this.popoverEl.getBoundingClientRect();
    const margin = 8;

    const rawLeft = rect.left + rect.width / 2 - popRect.width / 2;
    const maxLeft = Math.max(
      margin,
      window.innerWidth - popRect.width - margin,
    );
    const left = Math.min(Math.max(margin, rawLeft), maxLeft);

    const aboveTop = rect.top - popRect.height - margin;
    const top =
      aboveTop >= margin
        ? aboveTop
        : Math.min(
            rect.bottom + margin,
            window.innerHeight - popRect.height - margin,
          );

    this.popoverEl.style.left = `${Math.round(left)}px`;
    this.popoverEl.style.top = `${Math.round(Math.max(margin, top))}px`;
  }

  private hidePopover(): void {
    this.selectedCellEl()?.classList.remove("is-selected");
    this.popoverSelection = null;
    this.unpinReservation = null;
    this.popoverEl.hidden = true;
  }

  private async fetchWeather(trigger: FetchTrigger): Promise<void> {
    if (trigger === "auto" && this.isUserFetchActive()) {
      this.scheduleAutoRefresh();
      return;
    }
    this.activeFetch?.controller.abort();
    const controller = new AbortController();
    this.activeFetch = { trigger, controller };
    this.lastFetchAtMs = Date.now();
    this.reconnectedWhileHidden = false;
    this.scheduleAutoRefresh();
    if (trigger !== "auto") {
      this.restartManualHold(trigger);
    }
    this.renderRefreshButton();

    if (this.lastSnapshot === null) {
      this.initialFetchError = null;
      this.viewState = { kind: "loading" };
      this.renderViewState();
    }

    try {
      const response = await fetch(buildWeatherUrl(), {
        signal: controller.signal,
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        const retryAfterSeconds = await parseRetryAfterSeconds(response);
        throw new HttpResponseError(response.status, retryAfterSeconds);
      }
      const payload: unknown = await response.json();
      const snapshot = parseWeatherSnapshot(payload);
      if (controller.signal.aborted) {
        return;
      }
      const hadSnapshot = this.lastSnapshot !== null;
      this.lastSnapshot = snapshot;
      this.initialFetchError = null;
      this.refreshError = null;
      this.autoRefreshIntervalMs = AUTO_REFRESH_INTERVAL_MS;
      this.retryAfterUntilMs = 0;
      this.scheduleAutoRefresh();
      this.viewState = { kind: "ready", snapshot };
      this.renderRefreshError();
      this.renderViewState();
      if (hadSnapshot || trigger === "manual") {
        this.triggerUpdatedFlash();
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        return;
      }
      const status = err instanceof HttpResponseError ? err.status : null;
      const retryAfterSeconds =
        err instanceof HttpResponseError ? err.retryAfterSeconds : null;
      const nowMs = Date.now();
      if (retryAfterSeconds === null) {
        this.autoRefreshIntervalMs = AUTO_REFRESH_INTERVAL_MS;
        this.retryAfterUntilMs = 0;
      } else {
        const waitMs = computeRetryAfterWaitMs(retryAfterSeconds);
        this.autoRefreshIntervalMs = Math.max(AUTO_REFRESH_INTERVAL_MS, waitMs);
        this.retryAfterUntilMs = nowMs + waitMs;
      }
      this.scheduleAutoRefresh();
      if (
        this.lastSnapshot === null ||
        isSnapshotStale(this.lastSnapshot.generated_at, nowMs)
      ) {
        this.lastSnapshot = null;
        this.initialFetchError = { status };
        this.refreshError = null;
        this.viewState = { kind: "error", detail: "" };
        this.renderRefreshError();
        this.renderViewState();
      } else {
        this.refreshError = { status };
        this.renderRefreshError();
        this.positionPopover();
      }
    } finally {
      if (this.activeFetch?.controller === controller) {
        this.activeFetch = null;
        this.renderRefreshButton();
      }
    }
  }

  private renderCopyState(): void {
    const msg = MESSAGES[this.locale];
    const copied = this.copyState === "copied";
    this.copyBtn.classList.toggle("is-copied", copied);
    this.copyBtn.setAttribute(
      "aria-label",
      copied ? msg.copiedAria : msg.copyAria,
    );
    this.copyBtn.replaceChildren(copied ? createCheckIcon() : createCopyIcon());
    this.copyFeedbackEl.textContent =
      this.copyState === "error" ? msg.copyFailedLabel : "";
  }

  private setCopyState(next: "idle" | "copied" | "error"): void {
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
    this.copyState = next;
    this.renderCopyState();
    if (next !== "idle") {
      this.copyTimer = window.setTimeout(() => {
        this.setCopyState("idle");
      }, COPY_RESULT_MS[next]);
    }
  }

  private async copyOneLiner(): Promise<void> {
    this.latestCopyId += 1;
    const copyId = this.latestCopyId;
    this.setCopyState("idle");

    let result: "copied" | "error";
    try {
      await navigator.clipboard.writeText(buildOneLiner());
      result = "copied";
    } catch {
      result = "error";
    }
    if (copyId === this.latestCopyId) {
      this.setCopyState(result);
    }
  }
}

const mountEl = document.getElementById("app");
if (!mountEl) {
  throw new Error("Missing #app mount element");
}

new EmberclineHeatmapApp(mountEl);
