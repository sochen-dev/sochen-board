/** A service error, already redacted: safe to show and to log. */
export declare class IntegrationError extends Error {
  service: string | null;
  status: number | null;
  code: string | null;
  /** Trying again later may work. */
  retryable: boolean;
  /** True when the request certainly did not take effect; false when a write may have happened. */
  notSent: boolean;
  /** A 4xx no retry fixes. */
  permanent: boolean;
  retryAfterMs: number | null;
}

export declare function redact(text: unknown, secrets?: string[]): string;
export declare function linkNext(header: string | null | undefined): string | null;
export declare function retryAfterMs(value: string | null | undefined, now?: number): number | null;
export declare function rateLimitWait(headers: Headers, now?: number): number | null;

type RequestOptions = { headers?: Record<string, string>; query?: Record<string, unknown> | null; json?: unknown; body?: string; ok?: number[] };
type Response = { status: number; headers: Headers; data: any; text: string; url: string };

export type Http = {
  request(method: string, url: string | URL, options?: RequestOptions): Promise<Response>;
  get(url: string | URL, options?: RequestOptions): Promise<Response>;
  post(url: string | URL, options?: RequestOptions): Promise<Response>;
  patch(url: string | URL, options?: RequestOptions): Promise<Response>;
  redact(text: unknown): string;
  check(url: string): URL;
};

export declare function createHttp(options: {
  service: string;
  hosts: string[];
  secrets?: string[];
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  retries?: number;
  maxWaitMs?: number;
  backoffMs?: number;
  log?: (line: string) => void;
  env?: Record<string, string | undefined>;
}): Http;

/** Something that can become a task. */
export type SourceItem = { ref: string; title: string; url: string | null; meta: string[]; labels?: string[]; updatedAt?: string | null };

/** The whole of an item, for a task's first prompt. */
export type SourceDetail = {
  service: string;
  ref: string;
  title: string;
  url: string | null;
  links: string[];
  meta: string[];
  body: string;
  exception?: string | null;
  stack?: { function: string | null; file: string | null; line: number | null; inApp: boolean; code: string | null }[];
  notes?: string[];
  /** Only from people with a say in the repo or workspace (the connector filters). */
  comments?: { author: string; body: string }[];
};

export type Dedupe = "marker" | "id" | "metadata" | "natural" | "none";

export type Connector = {
  test(): Promise<{ account: string; scopes: string[] | null; detail: string | null }>;
  sources: Record<string, { label: string; params: string[]; list(params?: Record<string, unknown>): Promise<SourceItem[]>; get(ref: string): Promise<SourceDetail> }>;
  signals: Record<string, { label: string; params: string[]; read(params: Record<string, unknown>): Promise<{ value: unknown; unit?: string; capped?: boolean; detail?: unknown; url?: string }> }>;
  actions: Record<string, {
    label: string;
    dedupe: Dedupe;
    run(params: Record<string, unknown>, options: { key: string; check?: boolean; since?: string | null }): Promise<{ url?: string | null; id?: string | null; already?: boolean; uncertain?: boolean; state?: string }>;
  }>;
};

export type ConnectorSpec = {
  id: string;
  label: string;
  docs: string;
  secret: { label: string; hint: string };
  fields: { key: string; label: string; placeholder?: string; options?: [string, string][] }[];
  hosts(config?: Record<string, unknown>): string[];
  sends(config?: Record<string, unknown>): string[];
};

export declare const CONNECTORS: Record<"github" | "linear" | "sentry" | "posthog" | "hubspot" | "slack", ConnectorSpec>;

export declare function describe(id: string, config?: Record<string, unknown>): Omit<ConnectorSpec, "hosts" | "sends"> & {
  hosts: string[];
  sends: string[];
  sources: Record<string, { label: string; params: string[] }>;
  signals: Record<string, { label: string; params: string[] }>;
  actions: Record<string, { label: string; params: string[]; dedupe?: Dedupe }>;
};

export declare function connect(
  id: string,
  options: { config?: Record<string, unknown>; token: string; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; log?: (line: string) => void; base?: string | null; timeoutMs?: number; retries?: number; maxWaitMs?: number },
): Connector & { id: string; label: string; hosts: string[]; http: Http };

export declare class Deliveries {
  constructor(options: { store: { sql(text: string): any }; now?: () => number });
  status(key: string): "sent" | "uncertain" | null;
  deliver<T extends object>(request: { key: string; dedupe: Dedupe; send(o: { check: boolean; since: string }): Promise<T> }): Promise<T & { already?: boolean; uncertain?: boolean }>;
}

export type Field = { key: string; label: string; default: boolean; sensitive?: boolean };
export declare const RUN_FIELDS: Field[];
export declare const NEED_FIELDS: Field[];
export declare function defaultFields(list: Field[]): string[];
export declare function allowedFields(list: Field[], ticked: string[] | null | undefined): Set<string>;
export declare function runMessage(run: object, options?: { status?: string; fields?: string[] | null; note?: string | null }): string;
export declare function needMessage(need: object, options?: { fields?: string[] | null }): string;
export declare function promptFor(item: SourceDetail, options?: { max?: number }): string;
/** The sentences before and after a block of another service's text. */
export declare function untrustedNote(service: string): string;
export declare function untrustedAfter(service: string): string;
/** A backtick fence longer than any run of backticks or tildes in the text. */
export declare function fenceFor(text: string): string;
/** Text from another service in a block it cannot close, the instruction before and after. */
export declare function fenceUntrusted(service: string, text: string): string;
export declare function tagOf(key: string): string;
export declare function uuidOf(key: string): string;

/** The orchestrator's notifier: posts a finished run's `notify` entry once, with only the allowed fields. */
export declare function createRunNotifier(options: {
  deliveries: Deliveries;
  open(service: string): (Connector & { id: string }) | null;
  ticked(service: string): string[] | null;
}): (request: { key: string; target: { to: string; issue?: string; state?: string; fields?: string[]; note?: string }; status: string; run: object; retry?: boolean }) => Promise<object>;
