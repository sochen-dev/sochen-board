#!/usr/bin/env node
/**
 * Run the relay. Configuration is environment variables only:
 *
 *   SOCHEN_SYNC_PORT         port to listen on (8787)
 *   SOCHEN_SYNC_HOST         address to bind (127.0.0.1; 0.0.0.0 in the container)
 *   SOCHEN_SYNC_DB           the SQLite file (./sochen-sync.db)
 *   SOCHEN_SYNC_TLS_CERT     PEM certificate and key files: serve HTTPS directly
 *   SOCHEN_SYNC_TLS_KEY
 *   SOCHEN_SYNC_TRUST_PROXY  "1" to rate-limit by the last X-Forwarded-For entry (only behind your own proxy, which appends it)
 *   SOCHEN_SYNC_MAX_MEMBERS, SOCHEN_SYNC_TEAM_MB, SOCHEN_SYNC_RETENTION_DAYS
 */
import { readFileSync } from "node:fs";
import { startSync } from "./server.mjs";

const env = process.env;
const num = (name, fallback) => (env[name] && Number.isFinite(Number(env[name])) ? Number(env[name]) : fallback);
const limits = {};
if (env.SOCHEN_SYNC_MAX_MEMBERS) limits.maxMembers = num("SOCHEN_SYNC_MAX_MEMBERS", 50);
if (env.SOCHEN_SYNC_TEAM_MB) limits.teamBytes = num("SOCHEN_SYNC_TEAM_MB", 64) * 1024 * 1024;
if (env.SOCHEN_SYNC_RETENTION_DAYS) limits.retentionMs = num("SOCHEN_SYNC_RETENTION_DAYS", 30) * 24 * 3_600_000;

const tls = env.SOCHEN_SYNC_TLS_CERT && env.SOCHEN_SYNC_TLS_KEY
  ? { cert: readFileSync(env.SOCHEN_SYNC_TLS_CERT), key: readFileSync(env.SOCHEN_SYNC_TLS_KEY) }
  : null;

const relay = await startSync({
  port: num("SOCHEN_SYNC_PORT", 8787),
  host: env.SOCHEN_SYNC_HOST || "127.0.0.1",
  db: env.SOCHEN_SYNC_DB || "sochen-sync.db",
  tls,
  trustProxy: env.SOCHEN_SYNC_TRUST_PROXY === "1",
  limits,
  log: (line) => console.error(`[sochen-sync] ${line}`),
});
console.log(`[sochen-sync] listening on ${relay.url}`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    relay.close().then(() => process.exit(0));
  });
}
