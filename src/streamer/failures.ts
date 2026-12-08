/** The file could not be played. */
export class MediaError extends Error {
  override name = "MediaError";
}

/** The link to Discord is gone. Never the file's fault. */
export class ConnectionLost extends Error {
  override name = "ConnectionLost";
}

/** This many different plays failing in a row points at the system, not the files. */
export const SYSTEMIC_STREAK = 3;

/** Containers often overstate their length a little; a big gap means a truncated file or lost drive. */
export function endedEarly(position: number, duration: number | null): boolean {
  if (duration === null) return false;
  const missing = duration - position;
  return missing > 60 && missing > duration * 0.05;
}

/** Delay before connecting, given how many starts in a row went wrong: 0, 5s, 10s ... 5min. */
export function connectDelay(crashes: number): number {
  return crashes === 0 ? 0 : Math.min(300_000, 5_000 * 2 ** (crashes - 1));
}
