import type { RegistryEntry } from "./registry.mjs";

export declare const TERMS_MAX_DAYS: number;
export declare const TABLE_START: string;
export declare const TABLE_END: string;
export declare function staleTerms(options?: { today?: string; maxDays?: number; registry?: RegistryEntry[] }): Array<{ id: string; label: string; url: string; reviewed: string | null; days: number | null }>;
export declare function policyTable(registry?: RegistryEntry[]): string;
export declare function withPolicyTable(text: string, table?: string): string;
