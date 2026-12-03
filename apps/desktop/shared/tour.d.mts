export declare const TOUR: { video: string; poster: string; seconds: number };
export interface TourChapter {
  at: number;
  title: string;
  text: string;
}
export declare const TOUR_CHAPTERS: readonly TourChapter[];
export declare function clock(seconds: number): string;
export declare function dialogKey(e: { key: string; isComposing?: boolean }): "close" | null;
export declare function wrapFocus(guard: "start" | "end", count: number): number;
