/** A card's tree as the main process read it (genui.mjs): only these components, text as text. */
export type CardNode =
  | { t: "Card"; title: string; children: CardNode[] }
  | { t: "Section"; title: string; children: CardNode[] }
  | { t: "Text"; text: string }
  | { t: "Stat"; label: string; value: string; note?: string }
  | { t: "Table"; columns: string[]; rows: string[][]; more?: number }
  | { t: "Steps"; items: { text: string; status: "done" | "doing" | "todo" }[]; more?: number }
  | { t: "Callout"; text: string; tone: "info" | "ok" | "warn" | "bad" }
  | { t: "Diff"; files: { path: string; added: number; removed: number }[]; more?: number }
  | { t: "Tests"; items: { name: string; status: "pass" | "fail" | "skip"; note?: string }[]; more?: number }
  | { t: "Code"; text: string; lang?: string }
  | { t: "Link"; label: string; url: string }
  | { t: "TaskTests"; task: string }
  | { t: "HelperStatus"; task: string }
  | { t: "Compare"; tasks: string[] };

export type FormField =
  | { type: "text"; name: string; label: string; required: boolean; max: number; long?: boolean }
  | { type: "number"; name: string; label: string; required: boolean; min?: number; max?: number; whole?: boolean }
  | { type: "date"; name: string; label: string; required: boolean; min?: string; max?: string }
  | { type: "choice"; name: string; label: string; required: boolean; options: string[]; multi?: boolean; max?: number };

export interface FormSpec {
  fields: FormField[];
}

export type FormValue = string | number | string[] | null;

/**
 * What the board puts in a task's thread (main/cards.mjs):
 *   "ui"      a card its agent showed; `root` is null when it could not be read, and the summary is all there is
 *   "form"    a question with a form, answered there or in Needs you while `message` still waits
 *   "answer"  what the person answered, in place of the form
 */
export type ThreadCard =
  | { id: string; kind: "ui"; text: string; root: CardNode | null; replaces?: string }
  | { id: string; kind: "form"; text: string; form: FormSpec; message: string }
  | { id: string; kind: "answer"; text: string; rows: { label: string; value: string }[]; dropped?: boolean; replaces?: string };

export declare const LIMITS: Record<string, number>;
export declare class UiError extends Error {}
export declare function readCard(source: unknown, options?: { self?: string | null; sees?: (id: string) => boolean }): { ok: true; root: CardNode; tasks: string[]; notes: string[] } | { ok: false; error: string };
export declare function readForm(source: unknown): { ok: true; form: FormSpec; notes: string[] } | { ok: false; error: string };
export declare function summaryLine(text: unknown): string | null;
export declare function safeLink(url: unknown): string | null;
export declare function checkAnswers(form: FormSpec, input: unknown): { ok: true; values: Record<string, FormValue> } | { ok: false; errors: Record<string, string> };
export declare function answerRows(form: FormSpec, values: Record<string, FormValue>): { label: string; value: string }[];
export declare function answerText(form: FormSpec, values: Record<string, FormValue>): string;
export declare const CARD_SPEC: string;
export declare const FORM_SPEC: string;
export declare const CARD_HELP: string;
export declare const FORM_HELP: string;
export declare function approxTokens(text: string): number;
export declare function namesBoard(text: unknown): boolean;
