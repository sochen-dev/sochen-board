export type Use = "any" | "interactive";

export interface Launch {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Where Windows differs. */
  win32?: { command: string; args: string[]; env?: Record<string, string> };
}

export interface AgentPolicyRule {
  /** On the person's own plan login; null when it has none. */
  plan: Use | null;
  /** Signed in with its own API key; null when keys do not apply. */
  apiKey: Use | null;
  /** With an enterprise account. */
  enterprise?: Use | null;
  billing: string;
  why: string;
  note?: string;
  keyBilling?: string;
  keyWhy?: string;
}

export interface Terms {
  url: string;
  /** "YYYY-MM-DD", or null when never read. */
  reviewed: string | null;
}

export interface Detect {
  /** A set key variable means an API-key sign-in. */
  env?: boolean;
  /** A setting in the agent's own file means an API-key sign-in (with the key set, when `withKey`). */
  settingsFile?: { path: string[]; key: string; value: string; withKey?: boolean };
  /** An environment variable that means an enterprise account. */
  enterpriseEnv?: { name: string; value: string };
}

export interface RegistryEntry {
  id: string;
  acpKey?: string;
  label: string;
  vendor: string;
  kind: "native" | "acp";
  driver: "claude" | "codex-exec" | "acp";
  launch: Launch;
  acpRegistry: string | null;
  package?: string;
  install: { linux: string | null; windows: string | null; docs: string };
  signIn: { command: string | null; description: string; docs: string };
  policy: AgentPolicyRule;
  apiKeyEnv: string[];
  loginEnv: string[];
  detect: Detect | null;
  manualApiKey?: boolean;
  /** ACP sign-ins sent for its own API key when a session asks for one. */
  acpAuth?: { methodId: string; env: string[]; meta?: Record<string, unknown>; documented?: string }[];
  /** Its own folder under the home folder, set in `env`; `fresh` files are removed before each launch. */
  ownHome?: { env: string; path: string[]; fresh?: string[] };
  /** The one mode it is kept in. */
  askMode?: { mode: string };
  /** Variables its adapter reads to pick a mode or a sign-in: removed from its environment. */
  stripEnv?: string[];
  /** `_meta` sent with its session/new. */
  sessionMeta?: Record<string, unknown>;
  /** A project settings folder it would apply without asking: it does not start where one is found. */
  refuseDir?: string;
  /** Runs on the person's own keys: gets every pay-per-use key variable, never a sign-in token. */
  anyApiKey?: boolean;
  assistant?: boolean;
  fixed?: boolean;
  terms: Terms[];
}

export declare const ANY: "any";
export declare const INTERACTIVE: "interactive";
export declare const REGISTRY: RegistryEntry[];
export declare const VENDOR_KEY_ENV: string[];
export declare function agentEntry(id: string): RegistryEntry | null;
export declare function acpEntry(key: string): RegistryEntry | null;
export declare function loginKeyEnv(): string[];
export declare function knownKeyEnv(): string[];
export declare function launchFor(entry: RegistryEntry, platform?: string): { command: string; args: string[]; env?: Record<string, string> };
export declare function installFor(entry: RegistryEntry, platform?: string): { command: string | null; docs: string };
export declare function isSet(env: Record<string, string | undefined>, name: string): boolean;
export declare function keysSet(entry: RegistryEntry, env: Record<string, string | undefined>): string[];
