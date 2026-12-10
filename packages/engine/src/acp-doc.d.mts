export type AcpActivity = {
  kind: "tool" | "message" | "thinking" | "blocked";
  text: string;
};

export declare class TranscriptBuilder {
  cells: Array<{
    prompt: string;
    promptAt?: string;
    parts: Array<
      | { kind: "text"; text: string; at?: string }
      | { kind: "thinking"; text: string; at?: string }
      /** A message the person sent while this turn ran, taken into it. */
      | { kind: "steer"; text: string; at?: string }
      /** A card the board put in the thread (card-part.mjs): the engine keeps it and does not read it. */
      | { kind: "card"; card: { id: string; replaces?: string; [key: string]: unknown }; at?: string }
      | {
          kind: "tool";
          at?: string;
          tool: {
            id: string;
            name: string;
            input: Record<string, unknown>;
            result?: string;
            isError: boolean;
            status?: string;
          };
        }
    >;
    outputTokens: number;
    stopReason?: string;
    /** "after-stop": the person stopped the turn before to send this prompt. */
    steer?: "after-stop";
  }>;
  entryCount: number;
  plan: Array<{ content: string; priority?: string; status?: string }> | null;
  activity: AcpActivity | null;
  feed(dir: "c2a" | "a2c", msg: unknown, at?: string): void;
}
