/**
 * The agent registry is the one list of agents: the ACP presets, the
 * usage policy and the fleet's catalog all come from it. These tests pin
 * that each ACP preset launches its maker's official command, that
 * login-copying launches are refused, that each agent gets only its own
 * key variables, and that the guide's table is the registry's.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS } from "../src/acp.mjs";
import { launchEnv, ownEnvOf, scopedEnv } from "../src/agent-bin.mjs";
import { AGENT_POLICY, policyFor } from "../src/agent-policy.mjs";
import { FLEET_AGENTS, Fleet } from "../src/fleet.mjs";
import { REGISTRY, VENDOR_KEY_ENV, agentEntry, installFor, keysSet, knownKeyEnv, launchFor, loginKeyEnv } from "../src/agents/registry.mjs";
import { DENIED_REGISTRY_IDS, OFFICIAL_ALLOWLIST, launchRefusal, matchOfficial, officialReport } from "../src/agents/official.mjs";
import { policyTable, staleTerms, withPolicyTable } from "../src/agents/check.mjs";

const SNAPSHOT = JSON.parse(readFileSync(join(import.meta.dirname, "..", "src", "agents", "acp-registry.snapshot.json"), "utf8"));
const GUIDE = join(import.meta.dirname, "..", "..", "..", "docs", "guide", "agent-use.md");
const FAKE = `node ${join(import.meta.dirname, "fake-acp-agent.mjs")}`;
const VALUE = "set-in-test";
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const fleets = [];
after(async () => {
  for (const f of fleets) await f.closeAll();
});

const until = (fn, ms = 8000) =>
  new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      if (fn()) return resolve();
      if (Date.now() - t0 > ms) return reject(new Error("timed out waiting"));
      setTimeout(tick, 20);
    };
    tick();
  });

/** Every known key variable set, as a stray environment would have them. */
const everyKey = () => Object.fromEntries([...knownKeyEnv().map((k) => [k, VALUE]), ["PATH", "x"], ["HOME", "h"]]);
const keysIn = (env) => Object.keys(env).filter((k) => knownKeyEnv().includes(k.toUpperCase())).sort();

test("every entry says how it launches, installs, signs in and is billed, and when its terms were read", () => {
  const ids = new Set();
  for (const e of REGISTRY) {
    assert.ok(!ids.has(e.id), `${e.id} twice`);
    ids.add(e.id);
    assert.ok(e.label && e.vendor, e.id);
    assert.ok(["native", "acp"].includes(e.kind), e.id);
    assert.ok(e.launch.command && Array.isArray(e.launch.args), e.id);
    assert.match(e.install.docs, /^https:\/\//, e.id);
    assert.ok(e.install.linux, `${e.id} has a Linux install command`);
    assert.match(e.signIn.docs, /^https:\/\//, e.id);
    assert.ok(e.signIn.description, e.id);
    assert.ok([null, "any", "interactive"].includes(e.policy.plan), e.id);
    assert.ok([null, "any", "interactive"].includes(e.policy.apiKey), e.id);
    assert.ok(e.policy.plan !== null || e.policy.apiKey !== null, `${e.id} can be used somehow`);
    assert.ok(e.policy.why && e.policy.billing, e.id);
    assert.ok(Array.isArray(e.apiKeyEnv) && Array.isArray(e.loginEnv), e.id);
    for (const k of [...e.apiKeyEnv, ...e.loginEnv]) assert.match(k, /^[A-Z][A-Z0-9_]+$/, `${e.id}: ${k}`);
    assert.ok(e.terms.length > 0, `${e.id} cites its terms`);
    for (const t of e.terms) {
      assert.match(t.url, /^https:\/\//, e.id);
      assert.ok(t.reviewed === null || DATE.test(t.reviewed), `${e.id}: ${t.reviewed}`);
    }
    if (e.manualApiKey) assert.ok(e.policy.apiKey, `${e.id}: the tick must change something`);
  }
});

test("the ACP presets, the fleet and the policy table are all the registry's", () => {
  assert.deepEqual(Object.keys(FLEET_AGENTS), REGISTRY.map((e) => e.id));
  assert.deepEqual(Object.keys(AGENT_POLICY), REGISTRY.map((e) => e.id));
  const acp = REGISTRY.filter((e) => e.kind === "acp");
  assert.deepEqual(Object.keys(AGENTS), acp.map((e) => e.acpKey));
  for (const e of acp) {
    assert.deepEqual([AGENTS[e.acpKey].command, AGENTS[e.acpKey].args], [e.launch.command, e.launch.args], e.id);
    assert.equal(FLEET_AGENTS[e.id].acp, e.acpKey);
  }
  // The legacy shape other packages read keeps its fields.
  assert.deepEqual(AGENTS.antigravity, { label: "Antigravity", command: "agy", args: ["acp"], fixed: true });
  assert.equal(AGENTS.opencode.fixed, undefined);
  assert.equal(launchFor(agentEntry("cursor"), "win32").command, "agent");
  assert.deepEqual(installFor(agentEntry("claude"), "win32"), { command: "irm https://claude.ai/install.ps1 | iex", docs: "https://code.claude.com/docs/en/setup" });
});

test("every ACP preset launches its maker's official command, or says why not and where that is documented", () => {
  for (const r of officialReport(SNAPSHOT)) assert.ok(r.ok, `${r.id}: ${r.note}`);
  for (const [id, a] of Object.entries(OFFICIAL_ALLOWLIST)) {
    const entry = agentEntry(id);
    assert.ok(entry, `allowlisted ${id} is a registry entry`);
    assert.match(a.source, /^https:\/\//);
    assert.ok(a.reason.length > 20, id);
    // The allowlist stays small: an entry that matches anyway is taken off it.
    assert.equal(matchOfficial(entry, SNAPSHOT, { allowlist: {} }).ok, false, `${id} matches the registry; drop it from the allowlist`);
  }
});

test("Devin CLI, Grok Build, Auggie and Qoder launch their makers' own ACP servers", () => {
  const want = {
    devin: { command: "devin", args: ["acp"], how: "binary", registry: "devin" },
    grok: { command: "grok", args: ["--no-auto-update", "agent", "stdio"], how: "allowlisted", registry: "grok-build" },
    auggie: { command: "auggie", args: ["--acp"], env: { AUGMENT_DISABLE_AUTO_UPDATE: "1" }, how: "package", registry: "auggie" },
    qoder: { command: "qoder", args: ["--acp"], how: "package", registry: "qoder" },
  };
  for (const [id, w] of Object.entries(want)) {
    const e = agentEntry(id);
    const launch = { command: w.command, args: w.args, ...(w.env ? { env: w.env } : {}) };
    assert.deepEqual(launchFor(e, "linux"), launch, id);
    assert.deepEqual(launchFor(e, "win32"), launch, `${id} on Windows`);
    assert.deepEqual([AGENTS[e.acpKey].command, AGENTS[e.acpKey].args, AGENTS[e.acpKey].env], [w.command, w.args, w.env], id);
    assert.equal(e.acpRegistry, w.registry, id);
    assert.equal(matchOfficial(e, SNAPSHOT).how, w.how, id);
    assert.equal(e.fixed, undefined, `${id} takes a SOCHEN_ACP_ override like other presets`);
    assert.ok(e.signIn.command && e.install.windows, id);
    for (const t of e.terms) assert.equal(t.reviewed, "2026-12-01", `${id}: ${t.url}`);
  }
  // The npm package each registry entry runs is the one the installed command comes from.
  for (const id of ["grok", "auggie", "qoder"]) {
    const official = SNAPSHOT.agents.find((a) => a.id === agentEntry(id).acpRegistry);
    assert.match(official.npx.package, new RegExp(`^${agentEntry(id).package}@`), id);
  }
  // Grok differs from the registry only by its docs' no-update flag, before the registry's own arguments.
  const official = SNAPSHOT.agents.find((a) => a.id === "grok-build");
  assert.deepEqual(agentEntry("grok").launch.args, ["--no-auto-update", ...official.npx.args]);
  assert.match(OFFICIAL_ALLOWLIST.grok.source, /^https:\/\/docs\.grok\.com\//);
  // Auggie's launch env is the registry's.
  assert.deepEqual(agentEntry("auggie").launch.env, SNAPSHOT.agents.find((a) => a.id === "auggie").npx.env);
  assert.equal(installFor(agentEntry("devin"), "win32").command, "irm https://static.devin.ai/cli/setup.ps1 | iex");
  assert.equal(installFor(agentEntry("qoder"), "linux").command, "curl -fsSL https://qoder.com/install | bash");
  for (const flag of ["--from-devin", "--from-grok", "--from-auggie", "--from-qoder"]) {
    assert.match(launchRefusal({ command: "some-agent", args: [flag] }) ?? "", /copies another CLI's login/, flag);
  }
});

test("the API-key adapters are pinned at the registry's versions, and start in modes that ask", () => {
  for (const [id, version] of [["codex-acp", "2.12.1"], ["claude-acp", "0.113.0"]]) {
    const m = matchOfficial(agentEntry(id), SNAPSHOT);
    assert.deepEqual([m.ok, m.how, m.note], [true, "npx", null], id);
    assert.match(agentEntry(id).launch.args[1], new RegExp(`@${version.replace(/\./g, "\\.")}$`), id);
  }
  // Both start sessions in a mode that acts without asking; the driver keeps them in the one that asks.
  assert.deepEqual(agentEntry("claude-acp").askMode, { mode: "default" });
  assert.deepEqual(agentEntry("codex-acp").askMode, { mode: "read-only" });
  assert.deepEqual(agentEntry("codex-acp").stripEnv, ["INITIAL_AGENT_MODE", "DEFAULT_AUTH_REQUEST", "CODEX_CONFIG"]);
  assert.deepEqual(agentEntry("claude-acp").stripEnv, ["IS_SANDBOX"]);
  assert.equal(agentEntry("codex-acp").refuseDir, ".codex");
  assert.deepEqual(agentEntry("codex-acp").ownHome.fresh, ["auth.json"]);
  for (const e of REGISTRY) for (const k of e.stripEnv ?? []) assert.ok(![...e.apiKeyEnv, ...e.loginEnv].includes(k), `${e.id} strips its own key ${k}`);
  for (const e of REGISTRY.filter((x) => x.launch.command === "npx")) {
    assert.match(e.launch.args[1], /@\d+\.\d+\.\d+$/, `${e.id} pins an exact version`);
  }
});

test("the snapshot is the registry's own data, trimmed", () => {
  assert.match(SNAPSHOT.source, /^https:\/\/cdn\.agentclientprotocol\.com\/registry\//);
  assert.ok(SNAPSHOT.agents.length > 10);
  for (const a of SNAPSHOT.agents) assert.ok(a.id && a.name && (a.npx || a.binary || a.uvx), a.id);
  const claude = SNAPSHOT.agents.find((a) => a.id === "claude-acp");
  assert.match(claude.npx.package, /^@agentclientprotocol\/claude-agent-acp@/);
});

test("login-copying options, community adapters and archived agents are never offered or launched", () => {
  for (const e of REGISTRY) {
    assert.equal(Object.hasOwn(DENIED_REGISTRY_IDS, e.acpRegistry ?? ""), false, `${e.id} maps to a denied registry entry`);
    assert.equal(launchRefusal(e.launch), null, `${e.id} launches cleanly`);
    assert.equal(e.launch.args.some((a) => /--from-/.test(a)), false, e.id);
  }
  for (const [command, args] of [
    ["vtcode", ["login", "openai", "--from-codex"]],
    ["some-agent", ["--from-claude=yes"]],
    ["some-agent", ["--import-login"]],
    ["npx", ["-y", "pi-acp@0.0.35"]],
    ["npx", ["glm-acp-agent"]],
    ["npx", ["-y", "agoragentic-mcp@1.3.0", "--acp"]],
    [join("opt", "amp-acp", "amp-acp"), []],
    ["agy-acp", []],
  ]) {
    assert.match(launchRefusal({ command, args }) ?? "", /does not launch/, `${command} ${args.join(" ")}`);
  }
  assert.equal(launchRefusal({ command: "node", args: ["--from-file", "x.mjs"] }), null, "only login-copying options are refused");
});

test("an override or a named command that copies a login is refused at launch", () => {
  const fleet = new Fleet({ record: false });
  const prev = process.env.SOCHEN_ACP_OPENCODE;
  process.env.SOCHEN_ACP_OPENCODE = "node vtcode.mjs acp --from-codex";
  try {
    assert.throws(() => fleet.launch({ agent: "opencode", cwd: process.cwd(), by: "person" }), /does not launch --from-codex/);
  } finally {
    if (prev === undefined) delete process.env.SOCHEN_ACP_OPENCODE;
    else process.env.SOCHEN_ACP_OPENCODE = prev;
  }
  assert.throws(() => fleet.launch({ agent: "npx -y pi-acp@0.0.35", cwd: process.cwd(), by: "person" }), /does not launch pi-acp/);
  assert.equal(fleet.list().length, 0);
});

test("each agent's environment holds only its own key variables", () => {
  const base = everyKey();
  for (const e of REGISTRY) {
    for (const signIn of ["plan", "api-key", "enterprise"]) {
      const { passEnv } = policyFor(e.id, { signIn });
      const got = keysIn(launchEnv(e.id, { base, passEnv }));
      if (e.anyApiKey) {
        // A harness on the person's own keys: every pay-per-use key, never another agent's sign-in.
        const logins = new Set(loginKeyEnv());
        const want = [...new Set([...e.loginEnv, ...knownKeyEnv().filter((k) => !logins.has(k))])].sort();
        assert.deepEqual(got, want, `${e.id} as ${signIn}`);
        for (const k of got) assert.ok(!logins.has(k) || e.loginEnv.includes(k), `${e.id} got sign-in ${k}`);
        continue;
      }
      const own = [...e.loginEnv, ...passEnv];
      assert.deepEqual(got, [...own].sort(), `${e.id} as ${signIn}`);
      for (const k of got) assert.ok(e.apiKeyEnv.includes(k) || e.loginEnv.includes(k), `${e.id} got ${k}`);
    }
  }
  // The cases that matter most, spelled out.
  const of = (id, signIn = "plan") => keysIn(launchEnv(id, { base, passEnv: policyFor(id, { signIn }).passEnv }));
  assert.deepEqual(of("claude"), ["CLAUDE_CODE_OAUTH_TOKEN"], "a stray API key never switches Claude Code to API billing");
  assert.deepEqual(of("codex"), []);
  assert.deepEqual(of("claude-acp"), ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], "the adapter never sees the subscription token");
  assert.deepEqual(of("codex-acp"), ["CODEX_API_KEY", "OPENAI_API_KEY"]);
  assert.deepEqual(of("antigravity"), []);
  assert.deepEqual(of("antigravity", "api-key"), ["GEMINI_API_KEY"]);
  assert.deepEqual(of("vibe"), [], "a plan login does not get its key");
  assert.deepEqual(of("vibe", "api-key"), ["MISTRAL_API_KEY"]);
  // Account tokens are logins: always their own agent's, never another's.
  assert.deepEqual(of("devin"), ["WINDSURF_API_KEY"]);
  assert.deepEqual(of("auggie"), ["AUGMENT_SESSION_AUTH"]);
  assert.deepEqual(of("qoder"), ["QODER_PERSONAL_ACCESS_TOKEN"]);
  for (const id of ["devin", "auggie", "qoder"]) assert.deepEqual(of(id, "api-key"), of(id), `${id}: no API-key mode to switch to`);
  assert.deepEqual(of("grok"), [], "a Grok plan login does not get XAI_API_KEY");
  assert.deepEqual(of("grok", "api-key"), ["XAI_API_KEY"]);
  assert.deepEqual(ownEnvOf("grok", ["XAI_API_KEY", "OPENAI_API_KEY"]), ["XAI_API_KEY"], "only its own key passes");
  assert.deepEqual(ownEnvOf("devin", ["XAI_API_KEY"]), ["WINDSURF_API_KEY"]);
  for (const k of ["WINDSURF_API_KEY", "AUGMENT_SESSION_AUTH", "QODER_PERSONAL_ACCESS_TOKEN"]) assert.ok(loginKeyEnv().includes(k), `${k} is a sign-in`);
  for (const id of ["claude", "claude-acp", "antigravity", "copilot", "vibe", "kiro"]) {
    for (const signIn of ["plan", "api-key"]) {
      const got = of(id, signIn);
      for (const k of ["WINDSURF_API_KEY", "AUGMENT_SESSION_AUTH", "QODER_PERSONAL_ACCESS_TOKEN", "XAI_API_KEY"]) assert.ok(!got.includes(k), `${id} as ${signIn} got ${k}`);
    }
  }
  const oc = of("opencode");
  assert.ok(oc.includes("OPENAI_API_KEY") && oc.includes("ANTHROPIC_API_KEY"), "a harness on its own keys gets them");
  for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "COPILOT_GITHUB_TOKEN", "KIRO_API_KEY", "CURSOR_API_KEY", "AMP_API_KEY", "WINDSURF_API_KEY", "AUGMENT_SESSION_AUTH", "QODER_PERSONAL_ACCESS_TOKEN"]) assert.ok(!oc.includes(k), `opencode never gets ${k}`);
  assert.ok(oc.includes("XAI_API_KEY"), "a pay-per-use key is not a sign-in");
  // Everything that is not a key variable passes through, compared case-insensitively.
  const mixed = scopedEnv({ Path: "p", openai_api_key: VALUE, OTHER: "1", CLAUDECODE: "1" }, { PORT: "3000" }, []);
  assert.deepEqual(mixed, { Path: "p", OTHER: "1", PORT: "3000" });
});

test("a command the person named keeps the app's environment, all but the held key", () => {
  const base = everyKey();
  const got = keysIn(launchEnv(null, { base }));
  assert.deepEqual(got, knownKeyEnv().filter((k) => k !== "GEMINI_API_KEY").sort());
  assert.ok(VENDOR_KEY_ENV.includes("XAI_API_KEY") && VENDOR_KEY_ENV.includes("MOONSHOT_API_KEY"));
});

test("only names of set keys are read, never values", () => {
  assert.deepEqual(keysSet(agentEntry("codex-acp"), { OPENAI_API_KEY: VALUE, CODEX_API_KEY: "  " }), ["OPENAI_API_KEY"]);
  assert.deepEqual(keysSet(agentEntry("claude"), { ANTHROPIC_API_KEY: VALUE }), []);
});

test("launched presets see only their own keys", async () => {
  const keyed = { vibe: "api-key" };
  const saved = {};
  const set = (k, v) => {
    if (!(k in saved)) saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  for (const k of knownKeyEnv()) set(k, VALUE);
  for (const id of ["opencode", "vibe", "copilot", "kiro"]) set(`SOCHEN_ACP_${agentEntry(id).acpKey.toUpperCase()}`, FAKE);
  try {
    const fleet = new Fleet({ record: false, policy: (id) => policyFor(id, { signIn: keyed[id] ?? "plan" }) });
    fleets.push(fleet);
    // Each runs the fake through SOCHEN_ACP_*: a command in place of the agent's own gets no login token.
    const expect = { opencode: null, vibe: "MISTRAL_API_KEY", copilot: "none", kiro: "none" };
    for (const [id, said] of Object.entries(expect)) {
      const s = fleet.get(fleet.launch({ agent: id, cwd: process.cwd(), by: "person" }).id);
      await until(() => s.status === "idle");
      s.prompt("which keys");
      await until(() => s.status === "done");
      const text = JSON.stringify(s.doc().cells);
      if (said) assert.match(text, new RegExp(`keys: ${said} `), id);
      else {
        assert.match(text, /OPENAI_API_KEY/, id);
        assert.doesNotMatch(text, /CLAUDE_CODE_OAUTH_TOKEN|COPILOT_GITHUB_TOKEN|KIRO_API_KEY/, id);
      }
      fleet.close(s.id);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("agents on a personal plan are marked, so automation can default to one at a time", () => {
  assert.equal(policyFor("claude").onPlan, true);
  assert.equal(policyFor("copilot").onPlan, true);
  assert.equal(policyFor("claude-acp").onPlan, false);
  assert.equal(policyFor("opencode").onPlan, false);
  assert.equal(policyFor("antigravity", { signIn: "api-key" }).onPlan, false);
  assert.equal(policyFor("antigravity", { signIn: "enterprise" }).onPlan, false);
  assert.equal(policyFor("qwen", { signIn: "api-key" }).onPlan, false);
  assert.equal(policyFor("node my-agent.mjs").onPlan, undefined, "a named command is the person's to judge");
  for (const id of ["devin", "auggie", "qoder"]) {
    assert.equal(policyFor(id).onPlan, true, id);
    assert.equal(policyFor(id, { signIn: "api-key" }).onPlan, true, `${id}: its token is its plan`);
  }
  assert.equal(policyFor("grok").onPlan, true);
  assert.equal(policyFor("grok", { signIn: "api-key" }).onPlan, false);
});

test("Devin CLI, Auggie and Qoder may run on their own on your login; Grok Build only with an API key", () => {
  for (const id of ["devin", "auggie", "qoder"]) {
    for (const signIn of ["plan", "api-key", "enterprise"]) {
      const p = policyFor(id, { signIn });
      assert.deepEqual([p.use, p.signIn, p.keyChoice, p.passEnv], ["any", "plan", false, []], `${id} as ${signIn}`);
    }
    assert.ok(policyFor(id).note, `${id} says what its terms ask`);
  }
  assert.match(policyFor("devin").note, /usage limits/);
  assert.match(policyFor("auggie").note, /enterprise agreement/);
  assert.match(policyFor("qoder").note, /individual use/);
  const plan = policyFor("grok");
  assert.deepEqual([plan.use, plan.billing, plan.keyChoice, plan.detected, plan.passEnv], ["interactive", "Your xAI account", true, false, []]);
  const keyed = policyFor("grok", { signIn: "api-key" });
  assert.deepEqual([keyed.use, keyed.billing, keyed.passEnv], ["any", "API key, pay per use", ["XAI_API_KEY"]]);
  assert.equal(policyFor("grok", { signIn: "enterprise" }).use, "interactive", "only an API key counts");
});

test("terms reviews: old or missing dates are listed, as a warning only", (t) => {
  for (const s of staleTerms()) t.diagnostic(`terms to read again: ${s.label} ${s.url} (${s.reviewed ?? "never"})`);
  const later = staleTerms({ today: "2027-06-01" });
  assert.equal(new Set(later.map((s) => s.id)).size, REGISTRY.length, "every review ages out");
  assert.ok(later.every((s) => s.days > 90));
  const never = staleTerms({ registry: [{ id: "x", label: "X", terms: [{ url: "https://example.org/terms", reviewed: null }] }] });
  assert.deepEqual(never, [{ id: "x", label: "X", url: "https://example.org/terms", reviewed: null, days: null }]);
  assert.deepEqual(staleTerms({ today: "2026-12-01" }).filter((s) => s.reviewed === "2026-11-29"), []);
});

test("the guide's policy table is written from the registry (pnpm docs:agents)", () => {
  const text = readFileSync(GUIDE, "utf8");
  assert.equal(withPolicyTable(text), text, "run pnpm docs:agents");
  const table = policyTable();
  for (const e of REGISTRY) assert.match(table, new RegExp(`^\\| ${e.label.replace(/[()]/g, "\\$&")} \\|`, "m"));
  assert.throws(() => withPolicyTable("no markers here"), /markers are missing/);
  // A Windows checkout with CRLF line endings is up to date too, and keeps them.
  const crlf = text.replace(/\r?\n/g, "\r\n");
  assert.equal(withPolicyTable(crlf), crlf);
});

test("the denylist holds in any case, behind npx's package options, and in a script's path", () => {
  for (const [command, args] of [
    ["AMP-ACP.cmd", []],
    ["Pi-Acp", ["--stdio"]],
    ["npx", ["--package=amp-acp", "amp"]],
    ["npx", ["-p", "glm-acp-agent@2.0.0", "run"]],
    ["npx", ["--package", "@someone/pi-acp@1.0.0", "go"]],
    ["node", [join("opt", "tools", "node_modules", "amp-acp", "dist", "index.js")]],
    ["node", ["C:\\Users\\ada\\AppData\\Roaming\\npm\\node_modules\\Agy-Acp\\bin\\cli.mjs"]],
    ["node", ["/home/ada/bin/pi-acp.mjs"]],
  ]) {
    assert.match(launchRefusal({ command, args }) ?? "", /does not launch/, `${command} ${args.join(" ")}`);
  }
  assert.equal(launchRefusal({ command: "node", args: [join("opt", "acp-tools", "index.js")] }), null, "a near name is fine");
});

test("SOCHEN_CLAUDE and SOCHEN_CODEX overrides are checked like any launch, and get no login token", () => {
  const fleet = new Fleet({ record: false });
  for (const [name, agent] of [["SOCHEN_CLAUDE", "claude"], ["SOCHEN_CODEX", "codex"]]) {
    const prev = process.env[name];
    try {
      process.env[name] = "npx -y --package=amp-acp amp";
      assert.throws(() => fleet.launch({ agent, cwd: process.cwd(), by: "person" }), /does not launch amp-acp/, name);
      process.env[name] = "node wrapper.mjs --from-claude";
      assert.throws(() => fleet.launch({ agent, cwd: process.cwd(), by: "person" }), /does not launch --from-claude/, name);
    } finally {
      if (prev === undefined) delete process.env[name];
      else process.env[name] = prev;
    }
  }
  assert.equal(fleet.list().length, 0);
  const base = { CLAUDE_CODE_OAUTH_TOKEN: "x", PATH: "/bin" };
  assert.equal(launchEnv("claude", { base }).CLAUDE_CODE_OAUTH_TOKEN, "x", "Claude Code as shipped keeps its own sign-in");
  assert.equal(launchEnv("claude", { base, withLogin: false }).CLAUDE_CODE_OAUTH_TOKEN, undefined, "a command put in its place does not");
  assert.equal(launchEnv("claude", { base, withLogin: false }).PATH, "/bin");
});
