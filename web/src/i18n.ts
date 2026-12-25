import type { HeatmapAxis } from "./heatmap";
import {
  ALLOWED_RESOLUTIONS,
  type CoarseRegion,
  type Locale,
  type ResolutionMinutes,
} from "./types";

export interface Messages {
  readonly premiseText: string;
  readonly axisHeadings: Readonly<Record<HeatmapAxis, string>>;
  readonly axisLabel: string;
  readonly axisTicks: readonly [string, string, string, string, string];
  readonly legendNoData: string;
  readonly resolutionLabel: string;
  readonly langSwitchAria: string;
  readonly refreshAria: string;
  readonly githubAria: string;
  readonly copyAria: string;
  readonly copiedAria: string;
  readonly copyFailedLabel: string;
  readonly cliHeading: string;
  readonly popoverHitRate: string;
  readonly popoverSamples: string;
  readonly popoverNoData: string;
  readonly errorLabel: string;
  readonly loadingLabel: string;
  readonly formatInvalidResolution: (raw: string) => string;
  readonly formatInitialError: (status: number | null) => string;
  readonly formatRefreshError: (status: number | null) => string;
  readonly formatResolution: (minutes: ResolutionMinutes) => string;
  readonly formatGapRange: (startMin: number, endMin: number) => string;
  readonly formatCallerRegion: (region: CoarseRegion) => string;
}

const EN_MESSAGES: Messages = {
  // ui-prose-exception: 1798167884723-02246e4f
  premiseText:
    "Observed agy prompt-cache hit rates over the last 60 minutes by model. The horizontal axis is elapsed time since the previous request; the vertical axis is region in the upper heatmap and context size of the previous turn (input tokens) in the lower one.",
  axisHeadings: {
    region: "Region",
    context: "Context size of the previous turn (input tokens)",
  },
  axisLabel: "Elapsed time since previous request (0m → 60m)",
  axisTicks: ["0m", "15m", "30m", "45m", "60m"],
  legendNoData: "No data",
  resolutionLabel: "Resolution",
  langSwitchAria: "Switch language",
  refreshAria: "Refresh data",
  githubAria: "Open GitHub repository",
  copyAria: "Copy install command",
  copiedAria: "Copied to clipboard",
  copyFailedLabel: "Copy failed",
  cliHeading: "CLI & Stop Hook Setup",
  popoverHitRate: "Hit rate",
  popoverSamples: "Samples",
  popoverNoData: "No data",
  errorLabel: "Fetch failed",
  loadingLabel: "Loading",
  formatInvalidResolution(raw: string): string {
    return `Invalid query parameter "res=${raw}" (expected one of ${ALLOWED_RESOLUTIONS.join(", ")})`;
  },
  formatInitialError(status: number | null): string {
    return status === null
      ? "Failed to load data"
      : `Failed to load data (HTTP ${status})`;
  },
  formatRefreshError(status: number | null): string {
    return status === null
      ? "Refresh failed"
      : `Refresh failed (HTTP ${status})`;
  },
  formatResolution(minutes: ResolutionMinutes): string {
    return `${minutes}m`;
  },
  formatGapRange(startMin: number, endMin: number): string {
    return `${startMin}–${endMin}m`;
  },
  formatCallerRegion(region: CoarseRegion): string {
    return `Caller ${region}`;
  },
};

const JA_MESSAGES: Messages = {
  // ui-prose-exception: 1798167884723-02246e4f
  premiseText:
    "直近60分の agy プロンプトキャッシュ実測ヒット率をモデル別に示す図表です。横軸は前回リクエストからの経過時間、縦軸は上の図が観測地域、下の図が直前ターンのコンテクストサイズ（入力トークン数）です。",
  axisHeadings: {
    region: "観測地域",
    context: "直前ターンのコンテクストサイズ（入力トークン数）",
  },
  axisLabel: "経過時間（0分＝直後 → 60分）",
  axisTicks: ["0分", "15分", "30分", "45分", "60分"],
  legendNoData: "未観測",
  resolutionLabel: "分解能",
  langSwitchAria: "言語を切り替え",
  refreshAria: "最新データを取得",
  githubAria: "GitHub リポジトリを開く",
  copyAria: "導入コマンドをコピー",
  copiedAria: "コピー完了",
  copyFailedLabel: "コピー失敗",
  cliHeading: "CLI・Stop フック導入",
  popoverHitRate: "実測ヒット率",
  popoverSamples: "観測件数",
  popoverNoData: "未観測",
  errorLabel: "取得失敗",
  loadingLabel: "取得中",
  formatInvalidResolution(raw: string): string {
    return `クエリパラメータ "res=${raw}" は無効です (指定可能な値: ${ALLOWED_RESOLUTIONS.join(", ")})`;
  },
  formatInitialError(status: number | null): string {
    return status === null
      ? "データの取得に失敗しました"
      : `データの取得に失敗しました (HTTP ${status})`;
  },
  formatRefreshError(status: number | null): string {
    return status === null ? "更新失敗" : `更新失敗 (HTTP ${status})`;
  },
  formatResolution(minutes: ResolutionMinutes): string {
    return `${minutes}分`;
  },
  formatGapRange(startMin: number, endMin: number): string {
    return `${startMin}–${endMin}分`;
  },
  formatCallerRegion(region: CoarseRegion): string {
    return `接続元 ${region}`;
  },
};

export const MESSAGES: Record<Locale, Messages> = {
  en: EN_MESSAGES,
  ja: JA_MESSAGES,
};

export function resolveInitialLocale(search: string): Locale {
  const params = new URLSearchParams(search);
  const queryLang = params.get("lang");
  if (queryLang === "en" || queryLang === "ja") {
    return queryLang;
  }
  return navigator.language.toLowerCase().startsWith("ja") ? "ja" : "en";
}
