import {
  ALLOWED_RESOLUTIONS,
  type CoarseRegion,
  type Locale,
  type ResolutionMinutes,
} from "./types";

export interface Messages {
  readonly premiseText: string;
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
  readonly popoverTrend: string;
  readonly popoverNoData: string;
  readonly errorLabel: string;
  readonly loadingLabel: string;
  readonly unobservedGridAria: string;
  readonly formatInvalidResolution: (raw: string) => string;
  readonly formatInitialError: (status: number | null) => string;
  readonly formatRefreshError: (status: number | null) => string;
  readonly formatResolution: (minutes: ResolutionMinutes) => string;
  readonly formatGapRange: (startMin: number, endMin: number) => string;
  readonly formatSampleCount: (count: number) => string;
  readonly formatCallerRegion: (region: CoarseRegion) => string;
}

const EN_MESSAGES: Messages = {
  // ui-prose-exception: 1797833927531-4e64d588
  premiseText:
    "Observed agy prompt-cache hit rates over the last 60 minutes by model, plotted by elapsed time since the previous request (horizontal) and region (vertical). Use this view to decide whether to continue an idle session or start a fresh one, or fetch the same snapshot JSON via the bundled CLI or HTTP API (with or without sending unsent observations).",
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
  popoverTrend: "vs prior 30m",
  popoverNoData: "No data",
  errorLabel: "Fetch failed",
  loadingLabel: "Loading",
  unobservedGridAria: "Hit rate: No data",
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
  formatSampleCount(count: number): string {
    return `${count.toLocaleString("en-US")} samples`;
  },
  formatCallerRegion(region: CoarseRegion): string {
    return `Caller ${region}`;
  },
};

const JA_MESSAGES: Messages = {
  // ui-prose-exception: 1797833927531-4e64d588
  premiseText:
    "直近60分の agy プロンプトキャッシュ実測ヒット率をモデル別に集計した図表です（横軸＝前回リクエストからの経過時間、縦軸＝観測地域）。席を外したあとの対話再開前に継続か新規セッションへの切り替えを判断するほか、同梱 CLI や HTTP API（未送信観測の送信つき取得と取得のみの両対応）で同じ JSON をスクリプトから参照できます。",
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
  popoverTrend: "前半30分比",
  popoverNoData: "未観測",
  errorLabel: "取得失敗",
  loadingLabel: "取得中",
  unobservedGridAria: "実測ヒット率: 未観測",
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
  formatSampleCount(count: number): string {
    return `観測 ${count.toLocaleString("en-US")} 件`;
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
