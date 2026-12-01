/**
 * Every agent Sochen Board offers, in one list.
 *
 * Each entry is plain data: how the agent is launched (its maker's own
 * command), how to install it and sign in to it, which uses its maker's
 * terms allow on a personal plan and with an API key, which environment
 * variables are its own, how the app can tell an API-key sign-in, and
 * which terms pages the rule was read from, and when. The ACP presets,
 * the usage policy, the env scoping, sign-in detection, the Agents page
 * and the guide's table are all derived from here.
 *
 * Adding an agent = one entry here, a matching entry in the official ACP
 * registry snapshot (or an allowlisted reason), a guide section, a test.
 *
 * Never read or log the value of a key variable: only whether it is set.
 */

export const ANY = "any";
export const INTERACTIVE = "interactive";

const OWN_LOGIN = "Its own CLI on your own login; its maker documents running it in scripts and automation.";
const OWN_KEYS = "Use it with your own API keys, never with another app's subscription login.";
const ADAPTER = "An adapter for API keys; pay-per-use keys may run in workflows and queues.";
const SAFER_WITH_KEY = "For heavy automation, an API key is safer.";
const UNCLEAR = "Its plan terms say nothing clear about automated use, so on a plan login it runs only when you drive it. Signed in with an API key, it may run on its own.";
const KEY_WHY = "Signed in with an API key, pay per use: it may run in workflows and queues.";
const PAY_PER_USE = "API key, pay per use";
const OWN_KEYS_BILLING = "Your own API keys";
const SET_UP_IN_ITS_OWN = "Set its provider keys up in its own settings: vendor API keys in the app's environment are not passed to it.";

/** The day the research notes and the docs checks behind these entries were made. */
const REVIEWED = "2026-11-29";
const termsReadOn = (reviewed) => (...urls) => urls.map((url) => ({ url, reviewed }));
const terms = termsReadOn(REVIEWED);
/** Devin CLI, Grok Build, Auggie and Qoder: their docs and terms were read on this day. */
const terms20261201 = termsReadOn("2026-12-01");

/**
 * The entries, in the order the app lists them.
 *
 * Fields:
 *   id           the fleet id, everywhere in the app
 *   acpKey       ACP presets only: the short name of the launch preset
 *                (`SOCHEN_ACP_<KEY>` overrides it unless `fixed`)
 *   kind         "native" (its own driver) or "acp"
 *   driver       "claude", "codex-exec" or "acp"
 *   launch       { command, args, env? } and, where Windows differs, `win32`
 *   acpRegistry  its id in the official ACP registry, or null
 *   package      the npm package its command comes from, where it is one
 *   install      { linux, windows, docs }: commands for the person to run
 *   signIn       { command, description, docs }
 *   policy       plan / apiKey / enterprise: "any", "interactive", or null
 *                when that sign-in does not exist for it; billing, why,
 *                note, and for keyed use keyBilling and keyWhy
 *   apiKeyEnv    its own pay-per-use key variables: passed to it only when
 *                it is signed in with an API key
 *   loginEnv     its own account tokens (billed to its plan): always passed
 *                to it, and to no other agent
 *   detect       how an API-key or enterprise sign-in is recognised:
 *                { env: true } (a key variable is set), or a settings file
 *                rule; null when the app cannot tell
 *   manualApiKey the person may tick "I sign in with an API key"
 *   acpAuth      ACP sign-ins sent for it when a session asks for one:
 *                [{ methodId, env, meta?, documented? }], the method its
 *                own API key variables in `env` sign in with; `documented`
 *                (the maker's page) when the agent uses it without
 *                offering it. Only ever sent with one of those keys set.
 *   askMode      { mode }: the one mode, read from its adapter's source,
 *                it is kept in. A session in any other mode, at the start
 *                or later, is switched back; one without it does not run.
 *                Agents whose modes were not read have none.
 *   ownHome      { env, path, fresh }: its own folder under the home
 *                folder, set in `env`, so it keeps its sign-in apart from
 *                the person's own CLI; the files in `fresh` are removed
 *                before each launch
 *   stripEnv     variables its adapter reads to pick a mode or a sign-in:
 *                removed from its environment
 *   sessionMeta  `_meta` sent with its session/new, as its adapter reads it
 *   refuseDir    a folder of its own settings that it would apply from
 *                the project without asking: it does not start where the
 *                working folder, or one above it in the repo, has one
 *   assistant    a personal assistant rather than a coding agent
 *   fixed        no `SOCHEN_ACP_*` override may replace its launch
 *   terms        [{ url, reviewed: "YYYY-MM-DD" | null }]
 */
export const REGISTRY = [
  {
    id: "claude",
    label: "Claude Code",
    vendor: "Anthropic",
    kind: "native",
    driver: "claude",
    launch: { command: "claude", args: [] },
    acpRegistry: null,
    install: {
      linux: "curl -fsSL https://claude.ai/install.sh | bash",
      windows: "irm https://claude.ai/install.ps1 | iex",
      docs: "https://code.claude.com/docs/en/setup",
    },
    signIn: { command: "claude", description: "Run claude; the first run signs you in through your browser, and /login inside it switches account.", docs: "https://code.claude.com/docs/en/authentication" },
    policy: { plan: ANY, apiKey: null, billing: "Your subscription", why: OWN_LOGIN, note: SAFER_WITH_KEY },
    // Its API keys are removed so a stray one never switches it to API billing.
    apiKeyEnv: [],
    loginEnv: ["CLAUDE_CODE_OAUTH_TOKEN"],
    detect: null,
    terms: terms("https://code.claude.com/docs/en/legal-and-compliance", "https://www.anthropic.com/legal/consumer-terms"),
  },
  {
    id: "codex",
    label: "Codex",
    vendor: "OpenAI",
    kind: "native",
    driver: "codex-exec",
    launch: { command: "codex", args: ["exec", "--json"] },
    acpRegistry: null,
    install: {
      linux: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
      windows: "npm install -g @openai/codex",
      docs: "https://learn.chatgpt.com/docs/codex/cli",
    },
    signIn: { command: "codex login", description: "Run codex login; codex login --device-auth signs in with a one-time code on a computer without a browser.", docs: "https://learn.chatgpt.com/docs/auth" },
    policy: { plan: ANY, apiKey: null, billing: "Your subscription", why: OWN_LOGIN, note: SAFER_WITH_KEY },
    apiKeyEnv: [],
    loginEnv: [],
    detect: null,
    terms: terms("https://learn.chatgpt.com/docs/auth", "https://openai.com/policies/row-terms-of-use"),
  },
  {
    id: "claude-acp",
    acpKey: "claude",
    label: "Claude Code (API key)",
    vendor: "Anthropic (adapter from the ACP project)",
    kind: "acp",
    driver: "acp",
    // Pinned, so a launch is the version that was reviewed.
    launch: { command: "npx", args: ["-y", "@agentclientprotocol/claude-agent-acp@0.113.0"] },
    acpRegistry: "claude-acp",
    install: { linux: "curl -fsSL https://claude.ai/install.sh | bash", windows: "irm https://claude.ai/install.ps1 | iex", docs: "https://github.com/agentclientprotocol/claude-agent-acp" },
    signIn: { command: null, description: "Set ANTHROPIC_API_KEY in the environment Sochen Board starts with. For your subscription, use the plain Claude Code entry.", docs: "https://code.claude.com/docs/en/authentication" },
    policy: { plan: null, apiKey: ANY, billing: PAY_PER_USE, why: ADAPTER },
    apiKeyEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
    loginEnv: [],
    // "default" is "Always ask before making changes"; from 0.101.0 a session starts in "auto",
    // where Claude decides instead (its session-mode.js).
    askMode: { mode: "default" },
    // IS_SANDBOX offers bypassPermissions to a root user (its permissions/modes.js).
    stripEnv: ["IS_SANDBOX"],
    // It starts Claude Code with the user, project and local settings, so a repo's .claude/settings.json
    // and settings.local.json (allow rules, hooks) would apply without asking. Its session/new reads
    // Claude Code options from _meta.claudeCode.options, after its own: only the person's settings load.
    // The repo's CLAUDE.md, which comes with the project source, does not load either.
    sessionMeta: { claudeCode: { options: { settingSources: ["user"] } } },
    detect: { env: true },
    terms: terms("https://code.claude.com/docs/en/legal-and-compliance", "https://www.anthropic.com/legal/consumer-terms"),
  },
  {
    id: "codex-acp",
    acpKey: "codex",
    label: "Codex (API key)",
    vendor: "OpenAI (adapter from the ACP project)",
    kind: "acp",
    driver: "acp",
    launch: { command: "npx", args: ["-y", "@agentclientprotocol/codex-acp@2.12.1"] },
    acpRegistry: "codex-acp",
    install: { linux: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", windows: "npm install -g @openai/codex", docs: "https://github.com/agentclientprotocol/codex-acp" },
    signIn: { command: null, description: "Set OPENAI_API_KEY (or CODEX_API_KEY) in the environment Sochen Board starts with. For your subscription, use the plain Codex entry.", docs: "https://learn.chatgpt.com/docs/auth" },
    policy: { plan: null, apiKey: ANY, billing: PAY_PER_USE, why: ADAPTER },
    apiKeyEnv: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    loginEnv: [],
    // Its "api-key" sign-in reads CODEX_API_KEY or OPENAI_API_KEY, and Codex saves it to its home's auth.json.
    acpAuth: [{ methodId: "api-key", env: ["CODEX_API_KEY", "OPENAI_API_KEY"] }],
    // So it never replaces, or runs on, the ChatGPT sign-in of the person's own Codex CLI.
    // A fresh sign-in at each launch, from the key set now; none once the key is gone.
    ownHome: { env: "CODEX_HOME", path: [".sochen", "codex-acp"], fresh: ["auth.json"] },
    // Read by its index.js: a starting mode, a sign-in, and config overrides.
    stripEnv: ["INITIAL_AGENT_MODE", "DEFAULT_AUTH_REQUEST", "CODEX_CONFIG"],
    // It marks the session's folder trusted, so a repo's .codex/config.toml applies, MCP server commands and all.
    refuseDir: ".codex",
    // Its default "agent" has an automatic reviewer approve. "read-only" sends on-request approval, the
    // person as reviewer and a read-only sandbox with every turn (its AgentMode): edits ask; commands run
    // in the read-only sandbox, and ask to go beyond it.
    askMode: { mode: "read-only" },
    detect: { env: true },
    terms: terms("https://learn.chatgpt.com/docs/auth", "https://openai.com/policies/row-terms-of-use"),
  },
  {
    id: "opencode",
    acpKey: "opencode",
    label: "OpenCode",
    vendor: "anomalyco",
    kind: "acp",
    driver: "acp",
    launch: { command: "opencode", args: ["acp"] },
    acpRegistry: "opencode",
    install: { linux: "curl -fsSL https://opencode.ai/v2/install | bash", windows: "npm install -g @opencode/cli", docs: "https://opencode.ai/docs/" },
    signIn: { command: "opencode", description: `Run opencode, then /connect, with your own API keys. ${SET_UP_IN_ITS_OWN}`, docs: "https://opencode.ai/docs/cli" },
    policy: { plan: null, apiKey: ANY, billing: OWN_KEYS_BILLING, why: OWN_KEYS },
    anyApiKey: true, // runs on your own keys: it gets every pay-per-use key, never a sign-in token
    apiKeyEnv: [],
    loginEnv: [],
    detect: null,
    terms: terms("https://opencode.ai/docs/cli"),
  },
  {
    id: "goose",
    acpKey: "goose",
    label: "Goose",
    vendor: "AAIF",
    kind: "acp",
    driver: "acp",
    launch: { command: "goose", args: ["acp"] },
    acpRegistry: "goose",
    install: {
      linux: "curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | bash",
      windows: 'Invoke-WebRequest -Uri "https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1" -OutFile "download_cli.ps1"; .\\download_cli.ps1',
      docs: "https://goose-docs.ai/docs/getting-started/installation",
    },
    signIn: { command: "goose configure", description: `Run goose configure, with your own API keys. ${SET_UP_IN_ITS_OWN}`, docs: "https://goose-docs.ai/docs/getting-started/installation" },
    policy: { plan: null, apiKey: ANY, billing: OWN_KEYS_BILLING, why: OWN_KEYS },
    anyApiKey: true, // runs on your own keys: it gets every pay-per-use key, never a sign-in token
    apiKeyEnv: [],
    loginEnv: [],
    detect: null,
    terms: terms("https://goose-docs.ai/docs/guides/acp-providers"),
  },
  {
    id: "qwen",
    acpKey: "qwen",
    // The npm package its command comes from.
    package: "@qwen-code/qwen-code",
    label: "Qwen Code",
    vendor: "Alibaba",
    kind: "acp",
    driver: "acp",
    launch: { command: "qwen", args: ["--acp"] },
    acpRegistry: "qwen-code",
    install: { linux: "npm install -g @qwen-code/qwen-code", windows: "npm install -g @qwen-code/qwen-code", docs: "https://qwenlm.github.io/qwen-code-docs/en/users/integration-zed/" },
    signIn: { command: "qwen", description: "Run qwen, then /auth.", docs: "https://qwenlm.github.io/qwen-code-docs/en/users/configuration/auth/" },
    policy: { plan: INTERACTIVE, apiKey: ANY, billing: "Your Qwen plan", why: UNCLEAR, keyBilling: PAY_PER_USE, keyWhy: KEY_WHY },
    // Pay-as-you-go keys only; the Coding and Token Plan keys are plans.
    apiKeyEnv: ["DASHSCOPE_API_KEY", "QWENCLOUD_API_KEY"],
    loginEnv: ["BAILIAN_CODING_PLAN_API_KEY", "BAILIAN_TOKEN_PLAN_API_KEY", "QWENCLOUD_TOKEN_PLAN_API_KEY"],
    // Its keys do not choose its sign-in by themselves (its auth docs).
    detect: null,
    manualApiKey: true,
    terms: terms("https://qwen.ai/termsservice", "https://www.alibabacloud.com/help/en/model-studio/coding-plan", "https://qwenlm.github.io/qwen-code-docs/en/users/configuration/auth/"),
  },
  {
    id: "kimi",
    acpKey: "kimi",
    // The npm package its command comes from.
    package: "@moonshot-ai/kimi-code",
    label: "Kimi Code",
    vendor: "Moonshot AI",
    kind: "acp",
    driver: "acp",
    launch: { command: "kimi", args: ["acp"] },
    acpRegistry: "kimi-code",
    install: { linux: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash", windows: "irm https://code.kimi.com/kimi-code/install.ps1 | iex", docs: "https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started" },
    signIn: { command: "kimi login", description: "Run kimi login, or kimi and then /login; a Kimi Platform API key is entered there too.", docs: "https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command" },
    policy: { plan: INTERACTIVE, apiKey: ANY, billing: "Your Kimi plan", why: UNCLEAR, keyBilling: PAY_PER_USE, keyWhy: KEY_WHY },
    // Its key is kept in its own config, not read from a variable.
    apiKeyEnv: [],
    loginEnv: [],
    detect: null,
    manualApiKey: true,
    terms: terms("https://www.kimi.com/user/agreement/en/modelUse?version=v2", "https://kimi.com/code/docs/en/kimi-code/membership.html"),
  },
  {
    id: "copilot",
    acpKey: "copilot",
    // The npm package its command comes from.
    package: "@github/copilot",
    label: "GitHub Copilot CLI",
    vendor: "GitHub",
    kind: "acp",
    driver: "acp",
    launch: { command: "copilot", args: ["--acp"] },
    acpRegistry: "github-copilot-cli",
    install: { linux: "npm install -g @github/copilot", windows: "winget install GitHub.Copilot", docs: "https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli" },
    signIn: { command: "copilot", description: "Run copilot, then /login.", docs: "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli" },
    policy: { plan: ANY, apiKey: null, billing: "Your Copilot plan", why: OWN_LOGIN },
    // GH_TOKEN and GITHUB_TOKEN are left alone: every agent's git and gh use them.
    apiKeyEnv: [],
    loginEnv: ["COPILOT_GITHUB_TOKEN"],
    detect: null,
    terms: terms("https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli"),
  },
  {
    id: "kiro",
    acpKey: "kiro",
    label: "Kiro",
    vendor: "AWS",
    kind: "acp",
    driver: "acp",
    launch: { command: "kiro-cli", args: ["acp"] },
    acpRegistry: "kiro",
    install: { linux: "curl -fsSL https://cli.kiro.dev/install | bash", windows: null, docs: "https://kiro.dev/docs/cli/" },
    signIn: { command: "kiro-cli login", description: "Run kiro-cli login and pick a sign-in method.", docs: "https://kiro.dev/docs/getting-started/authentication/" },
    policy: { plan: ANY, apiKey: null, billing: "Your Kiro plan", why: OWN_LOGIN },
    // Its API key spends the subscription's credits: a login, not pay per use.
    apiKeyEnv: [],
    loginEnv: ["KIRO_API_KEY"],
    detect: null,
    terms: terms("https://kiro.dev/docs/cli/headless"),
  },
  {
    id: "cursor",
    acpKey: "cursor",
    label: "Cursor CLI",
    vendor: "Anysphere",
    kind: "acp",
    driver: "acp",
    launch: { command: "agent", args: ["acp"] },
    acpRegistry: "cursor",
    install: { linux: "curl https://cursor.com/install -fsS | bash", windows: "irm 'https://cursor.com/install?win32=true' | iex", docs: "https://cursor.com/docs/cli/installation" },
    signIn: { command: "agent", description: "Run agent, then /login.", docs: "https://cursor.com/docs/cli/acp" },
    policy: { plan: ANY, apiKey: null, billing: "Your Cursor plan", why: OWN_LOGIN },
    loginEnv: ["CURSOR_API_KEY"],
    apiKeyEnv: [],
    detect: null,
    terms: terms("https://cursor.com/docs/cli/headless"),
  },
  {
    id: "cline",
    acpKey: "cline",
    // The npm package its command comes from.
    package: "cline",
    label: "Cline",
    vendor: "Cline",
    kind: "acp",
    driver: "acp",
    launch: { command: "cline", args: ["--acp"] },
    acpRegistry: "cline",
    install: { linux: "npm install -g cline", windows: "npm install -g cline", docs: "https://docs.cline.bot/cline-cli/installation" },
    signIn: { command: "cline auth", description: `Run cline auth and pick a provider. ${SET_UP_IN_ITS_OWN}`, docs: "https://docs.cline.bot/cline-cli/installation" },
    policy: { plan: null, apiKey: ANY, billing: OWN_KEYS_BILLING, why: OWN_KEYS },
    anyApiKey: true, // runs on your own keys: it gets every pay-per-use key, never a sign-in token
    apiKeyEnv: [],
    loginEnv: [],
    detect: null,
    terms: terms("https://docs.cline.bot/cline-cli"),
  },
  {
    id: "vibe",
    acpKey: "vibe",
    label: "Mistral Vibe",
    vendor: "Mistral AI",
    kind: "acp",
    driver: "acp",
    launch: { command: "vibe-acp", args: [] },
    acpRegistry: "mistral-vibe",
    install: {
      linux: "curl -LsSf https://mistral.ai/vibe/install.sh | bash",
      windows: "uv tool install --python 3.14 mistral-vibe",
      docs: "https://docs.mistral.ai/vibe/code/cli",
    },
    signIn: { command: "vibe", description: "Run vibe and sign in through your browser, or vibe --setup for an API key.", docs: "https://docs.mistral.ai/vibe/code/cli/api-keys-profiles" },
    policy: { plan: INTERACTIVE, apiKey: ANY, billing: "Your Mistral plan", why: UNCLEAR, keyBilling: PAY_PER_USE, keyWhy: KEY_WHY },
    apiKeyEnv: ["MISTRAL_API_KEY"],
    loginEnv: [],
    // A key also works on a plan's allowance, so its presence does not decide.
    detect: null,
    manualApiKey: true,
    terms: terms("https://legal.mistral.ai/terms/row-consumer-terms", "https://docs.mistral.ai/vibe/code/cli/work-with-cli"),
  },
  {
    id: "hermes",
    acpKey: "hermes",
    label: "Hermes Agent",
    vendor: "Nous Research",
    kind: "acp",
    driver: "acp",
    launch: { command: "hermes", args: ["acp"] },
    acpRegistry: null,
    install: { linux: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash", windows: "iex (irm https://hermes-agent.nousresearch.com/install.ps1)", docs: "https://hermes-agent.nousresearch.com/docs/getting-started/installation" },
    signIn: { command: "hermes model", description: `Run hermes model and pick a provider, with your own API keys. ${SET_UP_IN_ITS_OWN}`, docs: "https://hermes-agent.nousresearch.com/docs/user-guide/features/acp" },
    policy: { plan: null, apiKey: ANY, billing: OWN_KEYS_BILLING, why: OWN_KEYS },
    anyApiKey: true, // runs on your own keys: it gets every pay-per-use key, never a sign-in token
    apiKeyEnv: [],
    loginEnv: [],
    detect: null,
    assistant: true,
    terms: terms("https://hermes-agent.nousresearch.com/docs/user-guide/features/acp"),
  },
  {
    id: "openclaw",
    acpKey: "openclaw",
    label: "OpenClaw",
    vendor: "OpenClaw",
    kind: "acp",
    driver: "acp",
    launch: { command: "openclaw", args: ["acp"] },
    acpRegistry: null,
    install: { linux: "curl -fsSL https://openclaw.ai/install.sh | bash", windows: "iwr -useb https://openclaw.ai/install.ps1 | iex", docs: "https://docs.openclaw.ai/install" },
    signIn: { command: "openclaw onboard", description: `Run openclaw onboard, with your own API keys. ${SET_UP_IN_ITS_OWN}`, docs: "https://docs.openclaw.ai/cli/acp" },
    policy: { plan: null, apiKey: ANY, billing: OWN_KEYS_BILLING, why: OWN_KEYS },
    anyApiKey: true, // runs on your own keys: it gets every pay-per-use key, never a sign-in token
    apiKeyEnv: [],
    loginEnv: ["OPENCLAW_GATEWAY_TOKEN", "OPENCLAW_GATEWAY_PASSWORD"],
    detect: null,
    assistant: true,
    terms: terms("https://docs.openclaw.ai/cli/acp"),
  },
  {
    id: "antigravity",
    acpKey: "antigravity",
    label: "Antigravity",
    vendor: "Google",
    kind: "acp",
    driver: "acp",
    // Google's own ACP server in the Antigravity CLI (1.5.0 and later).
    launch: { command: "agy", args: ["acp"] },
    acpRegistry: "antigravity-acp",
    install: { linux: "curl -fsSL https://antigravity.google/cli/install.sh | bash", windows: "irm https://antigravity.google/cli/install.ps1 | iex", docs: "https://antigravity.google/docs/getting-started" },
    signIn: { command: "agy", description: "Run agy once to sign in through your browser; agy acp --login does it on a computer without a browser.", docs: "https://antigravity.google/docs/install.md" },
    policy: {
      plan: INTERACTIVE,
      apiKey: ANY,
      enterprise: ANY,
      billing: "Your Google plan",
      why: "On a personal Google plan it is for you to use yourself: not in automated runs, on a schedule, or with another AI handing it work.",
      keyBilling: "Gemini API key, pay per use",
      keyWhy: "Signed in with a Gemini API key or an enterprise account: it may run in workflows and queues.",
    },
    apiKeyEnv: ["GEMINI_API_KEY"],
    loginEnv: [],
    // Its docs: a GEMINI_API_KEY alone has no effect; the setting must say so too.
    detect: {
      settingsFile: { path: [".gemini", "antigravity-cli", "settings.json"], key: "modelProvider", value: "gemini", withKey: true },
      enterpriseEnv: { name: "AGY_ADC_AUTH", value: "true" },
    },
    // No override swaps it for an unofficial adapter.
    fixed: true,
    terms: terms("https://antigravity.google/terms", "https://antigravity.google/docs/faq/", "https://antigravity.google/docs/ide/extensions/acp/"),
  },
  {
    id: "devin",
    acpKey: "devin",
    label: "Devin CLI",
    vendor: "Cognition",
    kind: "acp",
    driver: "acp",
    launch: { command: "devin", args: ["acp"] },
    acpRegistry: "devin",
    install: { linux: "curl -fsSL https://cli.devin.ai/install.sh | bash", windows: "irm https://static.devin.ai/cli/setup.ps1 | iex", docs: "https://docs.devin.ai/cli" },
    signIn: { command: "devin auth login", description: "Run devin auth login; devin auth status says whether you are signed in.", docs: "https://docs.devin.ai/cli/reference/commands" },
    policy: { plan: ANY, apiKey: null, billing: "Your Devin account", why: OWN_LOGIN, note: "Its terms ask you to keep to your plan's usage limits." },
    // Its ACP server "reads credentials from WINDSURF_API_KEY if set": your Devin account's own
    // credential, spending that account's usage, so it is kept as a login.
    apiKeyEnv: [],
    loginEnv: ["WINDSURF_API_KEY"],
    detect: null,
    terms: terms20261201("https://cognition.com/legal/acceptable-use-policy", "https://cognition.com/legal/platform-terms-of-service", "https://docs.devin.ai/cli/reference/commands"),
  },
  {
    id: "grok",
    acpKey: "grok",
    // The npm package its command comes from.
    package: "@xai-official/grok",
    label: "Grok Build",
    vendor: "xAI",
    kind: "acp",
    driver: "acp",
    // --no-auto-update: its docs' advice for ACP in automated use; a flag of grok itself.
    launch: { command: "grok", args: ["--no-auto-update", "agent", "stdio"] },
    acpRegistry: "grok-build",
    install: { linux: "curl -fsSL https://x.ai/cli/install.sh | bash", windows: "irm https://x.ai/cli/install.ps1 | iex", docs: "https://docs.grok.com/build/overview" },
    signIn: { command: "grok", description: "Run grok once to sign in through your browser (grok login --device-auth on a computer without a browser), or set XAI_API_KEY for an API key.", docs: "https://docs.grok.com/build/overview" },
    policy: {
      plan: INTERACTIVE,
      apiKey: ANY,
      billing: "Your xAI account",
      why: "Its docs pair scripts and CI with an API key, so on a plan login it runs only when you drive it. Signed in with an API key, it may run on its own.",
      keyBilling: PAY_PER_USE,
      keyWhy: KEY_WHY,
    },
    apiKeyEnv: ["XAI_API_KEY"],
    loginEnv: [],
    // Its docs' ACP client signs in with xai.api_key when XAI_API_KEY is set; the agent accepts it unoffered.
    acpAuth: [{ methodId: "xai.api_key", env: ["XAI_API_KEY"], meta: { headless: true }, documented: "https://docs.grok.com/build/cli/headless-scripting" }],
    // A stored sign-in wins over the key, so its presence does not decide.
    detect: null,
    manualApiKey: true,
    terms: terms20261201("https://docs.grok.com/build/overview", "https://docs.grok.com/build/cli/headless-scripting"),
  },
  {
    id: "auggie",
    acpKey: "auggie",
    // The npm package its command comes from.
    package: "@augmentcode/auggie",
    label: "Auggie",
    vendor: "Augment Code",
    kind: "acp",
    driver: "acp",
    // No update in the middle of a session, as the official registry launches it.
    launch: { command: "auggie", args: ["--acp"], env: { AUGMENT_DISABLE_AUTO_UPDATE: "1" } },
    acpRegistry: "auggie",
    install: { linux: "npm install -g @augmentcode/auggie", windows: "npm install -g @augmentcode/auggie", docs: "https://docs.augmentcode.com/cli/overview" },
    signIn: { command: "auggie auth login", description: "Run auggie auth login; auggie auth status says whether you are signed in.", docs: "https://docs.augmentcode.com/cli/reference" },
    policy: { plan: ANY, apiKey: null, billing: "Your Augment plan", why: OWN_LOGIN, note: "An enterprise agreement may turn its non-interactive mode off." },
    // Its session JSON (auggie token print) is your own sign-in.
    apiKeyEnv: [],
    loginEnv: ["AUGMENT_SESSION_AUTH"],
    detect: null,
    terms: terms20261201("https://docs.augmentcode.com/cli/automation", "https://www.augmentcode.com/legal/professional-terms-of-service"),
  },
  {
    id: "qoder",
    acpKey: "qoder",
    // The npm package its command comes from.
    package: "@qoder-ai/qodercli",
    label: "Qoder CLI",
    vendor: "Qoder",
    kind: "acp",
    driver: "acp",
    launch: { command: "qoder", args: ["--acp"] },
    acpRegistry: "qoder",
    install: { linux: "curl -fsSL https://qoder.com/install | bash", windows: "irm https://qoder.com/install.ps1 | iex", docs: "https://docs.qoder.com/cli/installation" },
    signIn: { command: "qoder login", description: "Run qoder login, or qoder and then /login.", docs: "https://docs.qoder.com/cli/acp" },
    policy: { plan: ANY, apiKey: null, billing: "Your Qoder plan", why: OWN_LOGIN, note: "Its account is for your own individual use." },
    // Its personal access token signs in to your account: a login, not pay per use.
    apiKeyEnv: [],
    loginEnv: ["QODER_PERSONAL_ACCESS_TOKEN"],
    detect: null,
    terms: terms20261201("https://docs.qoder.com/cli/run-in-scripts", "https://qoder.com/product-service?lang=en"),
  },
];

/**
 * Vendor key variables no agent gets unless the variable is its own.
 * GH_TOKEN and GITHUB_TOKEN are deliberately absent: agents use git and
 * gh on the person's behalf.
 */
export const VENDOR_KEY_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "DASHSCOPE_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "AMP_API_KEY",
  "FACTORY_API_KEY",
  "CURSOR_API_KEY",
  "KIRO_API_KEY",
  "COPILOT_GITHUB_TOKEN",
];

const byId = new Map(REGISTRY.map((e) => [e.id, e]));
const byAcpKey = new Map(REGISTRY.filter((e) => e.acpKey).map((e) => [e.acpKey, e]));

/** The entry for a fleet id, or null. */
export const agentEntry = (id) => byId.get(id) ?? null;

/** The entry for an ACP preset's short name, or null. */
export const acpEntry = (key) => byAcpKey.get(key) ?? null;

/** Every agent's sign-in tokens (billed to a plan): never handed to another agent. */
export function loginKeyEnv() {
  // Amp and Factory access tokens are account sign-ins too, though neither agent is offered yet.
  const all = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "AMP_API_KEY", "FACTORY_API_KEY"]);
  for (const e of REGISTRY) for (const k of e.loginEnv) all.add(k);
  return [...all];
}

/** Every vendor key variable the app knows: the list above and every entry's own. */
export function knownKeyEnv() {
  const all = new Set(VENDOR_KEY_ENV);
  for (const e of REGISTRY) for (const k of [...e.apiKeyEnv, ...e.loginEnv]) all.add(k);
  return [...all];
}

/** The launch for a platform: the entry's `win32` launch on Windows, where it has one. */
export function launchFor(entry, platform = process.platform) {
  const l = platform === "win32" && entry.launch.win32 ? entry.launch.win32 : entry.launch;
  return { command: l.command, args: [...l.args], ...(l.env ? { env: { ...l.env } } : {}) };
}

/** The install command for this platform (null: see the docs), and the docs. */
export function installFor(entry, platform = process.platform) {
  return { command: (platform === "win32" ? entry.install.windows : entry.install.linux) ?? null, docs: entry.install.docs };
}

/** Whether an environment variable is set to something, case-insensitively. Never returns its value. */
export const isSet = (env, name) => Object.entries(env).some(([k, v]) => k.toUpperCase() === name.toUpperCase() && String(v ?? "").trim() !== "");

/** Which of an entry's own API key variables are set in `env`: names only. */
export const keysSet = (entry, env) => entry.apiKeyEnv.filter((name) => isSet(env, name));
