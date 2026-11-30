export declare const SLOW_MS: number;
export declare const MAX_GAP_MS: number;
export declare function nextGap(gap: number, took: number, slow?: number): number;

export interface PacerEnv {
  now(): number;
  /** As requestAnimationFrame: `f` is given the frame's time. */
  frame(f: (time: number) => void): number;
  cancelFrame(n: number): void;
  later(f: () => void, ms: number): number;
  cancelLater(n: number): void;
  hidden(): boolean;
}

export interface Pacer {
  changed(): void;
  visibility(): void;
  stop(): void;
  readonly gap: number;
}

export declare function drawPacer(draw: () => void, env: PacerEnv): Pacer;
