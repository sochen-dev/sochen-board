import type { RegistryEntry } from "./registry.mjs";

export interface Snapshot {
  source: string;
  fetched: string | null;
  agents: Array<{
    id: string;
    name: string;
    version: string | null;
    source: string | null;
    npx?: { package: string; args: string[]; env?: Record<string, string> };
    uvx?: { package: string; args: string[] };
    binary?: { cmd: string; args: string[]; platforms: string[] };
  }>;
}

export interface Match {
  ok: boolean;
  how: "npx" | "binary" | "package" | "allowlisted" | null;
  note: string | null;
}

export declare const REGISTRY_URL: string;
export declare const OFFICIAL_ALLOWLIST: Record<string, { reason: string; source: string }>;
export declare const DENIED_REGISTRY_IDS: Record<string, string>;
export declare const DENIED_PROGRAMS: Record<string, string>;
export declare const DENIED_OPTIONS: Array<{ pattern: RegExp; why: string }>;
export declare function packageName(spec: string): string;
export declare function programName(cmd: string): string;
export declare function launchRefusal(launch: { command: string; args?: string[] }): string | null;
export declare function trimRegistry(raw: unknown, options?: { fetched?: string | null }): Snapshot;
export declare function matchOfficial(entry: RegistryEntry, snapshot: Snapshot, options?: { allowlist?: typeof OFFICIAL_ALLOWLIST }): Match;
export declare function officialReport(snapshot: Snapshot, registry?: RegistryEntry[]): Array<Match & { id: string }>;
