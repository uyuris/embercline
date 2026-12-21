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
  // ui-prose-exception: 1797828270619-17e05cba
  premiseText:
    "Anonymous 60-minute prompt-cache hit rates by model, plotted by elapsed time since the previous request (horizontal) and region (vertical). Effective lifetime can drop from 40+ minutes to under 20 under load: check before appending to an idle heavy session to decide whether to summarize and start fresh, or use the CLI client and API (contributing unsent observations in one round trip, with read-only fetch also available) to adapt harness wait limits and fallback strategies.",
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
  // ui-prose-exception: 1797828270619-17e05cba
  premiseText:
    "直近60分の匿名実測によるモデル別のプロンプトキャッシュ生存率・ヒット率（横軸＝前回リクエストからの経過時間、縦軸＝観測地域）です。実効寿命は混雑度で40分台から20分以下へ急に縮むため、放置した重い対話へ追記する前に要約や新規セッションへの切り替えを判断できます。公式クライアントや公開 API（未送信の匿名観測があれば送信と同時に最新曲線を受け取り、送信オフ取得にも対応）を自前のハーネスや自動化スクリプトへ組み込み、待機上限や退避戦略の調整にも使えます。",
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
