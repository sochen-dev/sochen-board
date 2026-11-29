import type { DiffFile, DiffLine } from "../renderer/src/api";

export declare const LINE: number;

export type DiffRow =
  | { kind: "head"; file: DiffFile; first: boolean }
  | { kind: "note"; file: DiffFile; text: string }
  | { kind: "hunk"; file: DiffFile; header: string }
  | { kind: "line"; file: DiffFile; line: DiffLine; at: number | null; key: string }
  | { kind: "comment"; file: DiffFile; line: DiffLine; at: number | null; key: string }
  | { kind: "end"; file: DiffFile };

export declare function diffRows(files: DiffFile[], open: string | null): DiffRow[];
export declare function rowTops(rows: DiffRow[], comment: number): Float64Array;
export declare function rowAt(tops: Float64Array, y: number): number;
export declare function widest(files: DiffFile[]): number;
