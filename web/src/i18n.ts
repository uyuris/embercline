import type { Locale, ResolutionMinutes } from "./types";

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
  readonly emptyLabel: string;
  readonly formatResolution: (minutes: ResolutionMinutes) => string;
  readonly formatGapRange: (startMin: number, endMin: number) => string;
  readonly formatSampleCount: (count: number) => string;
}

const EN_MESSAGES: Messages = {
  // ui-prose-exception: 1797508030962-53450efa
  premiseText:
    "Empirical prompt-cache hit rates for Antigravity CLI observed over the last 60 minutes, plotted by elapsed time since the previous request (horizontal) and observation region (vertical).",
  axisLabel: "Elapsed time since previous request (0m → 60m)",
  axisTicks: ["0m", "15m", "30m", "45m", "60m"],
  legendNoData: "No data",
  resolutionLabel: "Resolution",
  langSwitchAria: "Switch language",
  refreshAria: "Refresh data",
  githubAria: "Open GitHub repository",
  copyAria: "Copy install one-liner",
  copiedAria: "Copied to clipboard",
  copyFailedLabel: "Copy failed",
  cliHeading: "CLI Anonymous Observation",
  popoverHitRate: "Hit rate",
  popoverSamples: "Samples",
  popoverTrend: "vs prior 30m",
  popoverNoData: "No data",
  errorLabel: "Fetch failed",
  loadingLabel: "Loading",
  emptyLabel: "No observations",
  formatResolution(minutes: ResolutionMinutes): string {
    return `${minutes}m`;
  },
  formatGapRange(startMin: number, endMin: number): string {
    return `${startMin}–${endMin}m`;
  },
  formatSampleCount(count: number): string {
    return `${count.toLocaleString("en-US")} samples`;
  },
};

const JA_MESSAGES: Messages = {
  // ui-prose-exception: 1797508030962-53450efa
  premiseText:
    "直近 60 分間に観測された Antigravity CLI のプロンプトキャッシュ実測ヒット率です。横軸は前回リクエストからの経過時間、縦軸は観測地域を表します。",
  axisLabel: "経過時間（0分＝直後 → 60分）",
  axisTicks: ["0分", "15分", "30分", "45分", "60分"],
  legendNoData: "未観測",
  resolutionLabel: "分解能",
  langSwitchAria: "言語を切り替え",
  refreshAria: "最新データを取得",
  githubAria: "GitHub リポジトリを開く",
  copyAria: "ワンライナーをコピー",
  copiedAria: "コピー完了",
  copyFailedLabel: "コピー失敗",
  cliHeading: "CLI 匿名観測への参加",
  popoverHitRate: "実測ヒット率",
  popoverSamples: "観測件数",
  popoverTrend: "前半30分比",
  popoverNoData: "未観測",
  errorLabel: "取得失敗",
  loadingLabel: "取得中",
  emptyLabel: "観測データなし",
  formatResolution(minutes: ResolutionMinutes): string {
    return `${minutes}分`;
  },
  formatGapRange(startMin: number, endMin: number): string {
    return `${startMin}–${endMin}分`;
  },
  formatSampleCount(count: number): string {
    return `観測 ${count.toLocaleString("en-US")} 件`;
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
