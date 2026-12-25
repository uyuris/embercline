const MAX_SNAPSHOT_AGE_MS = 3_600_000;

/** A snapshot older than the 60-minute window, or without a readable time, no longer describes it. */
export function isSnapshotStale(generatedAt: string, nowMs: number): boolean {
  const generatedAtMs = Date.parse(generatedAt);
  return (
    Number.isNaN(generatedAtMs) || nowMs - generatedAtMs > MAX_SNAPSHOT_AGE_MS
  );
}

export interface ImmediateRefreshConditions {
  readonly resolutionInvalid: boolean;
  readonly visibilityState: DocumentVisibilityState;
  readonly userFetchActive: boolean;
  readonly nowMs: number;
  /** End of the wait the server asked for with `Retry-After`; `0` without one. */
  readonly retryAfterUntilMs: number;
}

/** Whether a restored connection may trigger an automatic fetch right away. */
export function canRefreshImmediately(
  conditions: ImmediateRefreshConditions,
): boolean {
  return (
    !conditions.resolutionInvalid &&
    conditions.visibilityState === "visible" &&
    !conditions.userFetchActive &&
    conditions.nowMs >= conditions.retryAfterUntilMs
  );
}
