# Contributing to Sochen Board

Thanks for helping. Bug reports, agent requests, docs fixes and code are
all welcome.

## Reporting a bug

Open an issue with:

- your system (Windows or Linux, and which distribution) and how you
  installed Sochen Board (installer, portable zip, AppImage, .deb, .rpm,
  or from source);
- the agent involved and its version (shown on its card in **Agents and
  settings**);
- what you did, what you expected, and what happened.

Please don't paste real transcripts, tokens or API keys. Sochen Board
never needs them to reproduce a bug, and the demo
(`node apps/desktop/scripts/demo.mjs`) can stand in for real work.

For a security problem, please don't open a public issue: use GitHub's
**Report a vulnerability** on the Security tab of this repository.

## Asking for an agent

Open an issue with the agent's name, its official ACP launch command or
docs, and how it signs in. Agents are added a few at a time, after
reading their maker's terms on automated use.

## Making a change

1. Read [AGENTS.md](AGENTS.md): the layout, the commands, and the rules
   that keep the app trustworthy (no telemetry, never touching anyone's
   login, green means green).
2. Set up:

   ```bash
   corepack enable
   pnpm install
   pnpm test
   ```

3. Make your change with a test. Every behaviour change comes with one,
   and tests must pass on Linux and Windows without network, keys or a
   real agent.
4. Check it:

   ```bash
   pnpm test
   pnpm --filter desktop typecheck
   pnpm --filter desktop build
   ```

5. Open a pull request saying what changed and why. Update the docs in
   the same pull request as the behaviour they describe.

### Adding an agent

One registry entry in `packages/engine/src/agents/registry.mjs`, a match
in the official ACP registry snapshot (or an allowlist entry with the
maker's page), a section in `docs/guide/agents.md`, `pnpm docs:agents`
for the policy table, and tests. [AGENTS.md](AGENTS.md#adding-an-agent)
has the details.

## License

Sochen Board is licensed under [Apache-2.0](LICENSE). By contributing,
you agree that your contribution is licensed the same way.
