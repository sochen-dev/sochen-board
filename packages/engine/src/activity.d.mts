export type ToolGroup = "read" | "edit" | "run" | "search" | "web" | "plan" | "helper" | "other";
export interface ToolAction {
  group: ToolGroup;
  /** "reading src/total.mjs" */
  now: string;
  /** "read src/total.mjs" */
  past: string;
}
export function relativeIn(cwd: string | null, file: string): string;
export function shortCommand(command: string | string[] | null | undefined): string;
export function toolAction(name: string | null | undefined, input?: Record<string, unknown> | null, options?: { cwd?: string | null }): ToolAction;
export function doing(name: string | null | undefined, input?: Record<string, unknown> | null, options?: { cwd?: string | null }): string;
