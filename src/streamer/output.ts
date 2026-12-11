/**
 * The seam for replacing the streaming technology. player.ts decides what plays
 * and handles failures; an Output only knows how to show it to viewers.
 */
export type Source = { kind: "slate" } | { kind: "file"; file: string; offset: number; audio: boolean };

export interface Output {
  /**
   * Shows a source until it ends or `signal` aborts; both resolve normally.
   * Returns the position reached in seconds, or undefined if no picture was sent.
   * Throws MediaError if the file is at fault, ConnectionLost if the relay is.
   */
  play(
    source: Source,
    signal: AbortSignal,
    onPosition?: (seconds: number) => void,
  ): Promise<number | undefined>;
}
