/**
 * Integrations: connect, test and disconnect each service; which account
 * and scopes a token has; what each one sends and where; the fields a post
 * may carry; and, for Slack, whether Needs-you items and finished runs are
 * posted. A token is typed here once and goes to the main process; this
 * page never gets it back.
 */
import { useEffect, useState } from "react";
import { ago, api, isError, type Integration, type Keyring, type PostField } from "../api";
import { Lock } from "../icons";
import type { Navigate } from "../Shell";
import { CloudCard } from "../Cloud";
import { SlackListener } from "../SlackMentions";
import { Chip, useAction } from "../ui";

type Fields = { run: PostField[]; need: PostField[] };

function Ticks({ label, hint, list, ticked, onChange }: { label: string; hint: string; list: PostField[]; ticked: string[]; onChange: (next: string[]) => void }) {
  return (
    <fieldset className="label" style={{ border: 0, padding: 0, margin: 0 }}>
      <legend style={{ marginBottom: 6 }}>{label}</legend>
      <span className="hint">{hint}</span>
      <div className="row wrap" style={{ gap: "6px 16px", marginTop: 6 }}>
        {list.map((f) => (
          <label key={f.key} className="check" title={f.sensitive ? "Can hold code or your prompt" : undefined}>
            <input type="checkbox" checked={ticked.includes(f.key)} onChange={(e) => onChange(e.target.checked ? [...ticked, f.key] : ticked.filter((k) => k !== f.key))} />
            {f.label}
            {f.sensitive && <span className="muted">· may hold code</span>}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function Card({ it, fields, keyring, onChange }: { it: Integration; fields: Fields; keyring: { ok: boolean; reason: string | null }; onChange: (next: Integration) => void }) {
  const [token, setToken] = useState("");
  const [values, setValues] = useState<Record<string, string>>(it.values);
  const [sent, setSent] = useState(false);
  const { error, busy, run } = useAction();
  useEffect(() => setValues(it.values), [it.values]);

  const apply = async (call: Promise<{ ok: true; integration: Integration } | { error: string }>) => {
    const r = await run(call);
    if (!isError(r)) onChange(r.integration);
    return r;
  };
  const saveValues = (next: Record<string, string>) => {
    if (it.connected && JSON.stringify(next) !== JSON.stringify(it.values)) apply(api().configureIntegration(it.id, { values: next }));
  };
  const posts = Object.keys(it.actions).length > 0;
  const where = it.id === "slack" ? (values.mode === "bot" ? "slack.com" : "hooks.slack.com") : it.hosts.join(", ");

  return (
    <section className="card card-pad" style={{ display: "flex", flexDirection: "column", gap: 12 }} aria-label={it.label}>
      <div className="row" style={{ alignItems: "flex-start" }}>
        <span className="grow" style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          <b>{it.label}</b>
          <span className="muted ellipsis">
            {it.connected ? `${it.account ?? "Connected"}${it.checkedAt ? ` · checked ${ago(it.checkedAt)} ago` : ""}` : "Not connected"}
          </span>
        </span>
        {it.connected ? (
          <span className="row" style={{ gap: 6 }}>
            <span className="row" style={{ gap: 6 }}><span className="status-dot" aria-hidden="true" />Connected</span>
            <button className="btn small" disabled={busy} onClick={() => apply(api().testIntegration(it.id))}>Test</button>
            <button className="btn small danger" disabled={busy} onClick={() => apply(api().disconnectIntegration(it.id))}>Disconnect</button>
          </span>
        ) : (
          <span className="mono muted" title="The service's API documentation">{it.docs.replace(/^https:\/\//, "")}</span>
        )}
      </div>

      {it.connected && (it.scopes?.length || it.detail) ? (
        <div className="row wrap" style={{ gap: 6 }}>
          {it.scopes?.map((s) => <Chip key={s}>{s}</Chip>)}
          {it.detail && <span className="hint">{it.detail}</span>}
        </div>
      ) : null}

      {it.fields.length > 0 && (
        <div className="form-grid">
          {it.fields.map((f) => (
            <label key={f.key} className="label">
              <span>{f.label}</span>
              {f.options ? (
                <select
                  className="field"
                  value={values[f.key] ?? f.options[0][0]}
                  onChange={(e) => {
                    const next = { ...values, [f.key]: e.target.value };
                    setValues(next);
                    saveValues(next);
                  }}
                >
                  {f.options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              ) : (
                <input className="field mono" value={values[f.key] ?? ""} placeholder={f.placeholder} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} onBlur={() => saveValues(values)} />
              )}
            </label>
          ))}
        </div>
      )}

      {!it.connected && (
        <form
          className="label"
          onSubmit={async (e) => {
            e.preventDefault();
            const r = await apply(api().connectIntegration(it.id, { token, values }));
            if (!isError(r)) setToken("");
          }}
        >
          <span>{it.secret.label}</span>
          <div className="row">
            <input className="field mono grow" type="password" autoComplete="off" spellCheck={false} value={token} onChange={(e) => setToken(e.target.value)} aria-label={it.secret.label} disabled={!keyring.ok} />
            <button className="btn primary" type="submit" disabled={busy || !token.trim() || !keyring.ok}>{busy ? "Checking…" : "Connect"}</button>
          </div>
          <span className="hint">{it.secret.hint}</span>
        </form>
      )}

      {it.connected && posts && (
        <Ticks
          label={it.id === "slack" ? "A finished run's post may say" : "Posts from workflows may say"}
          hint="Only ticked fields are read and sent. A workflow can ask for fewer, never more."
          list={fields.run}
          ticked={it.ticked}
          onChange={(next) => apply(api().configureIntegration(it.id, { fields: next }))}
        />
      )}

      {it.connected && it.id === "slack" && (
        <>
          <div className="row wrap" style={{ gap: "6px 18px" }}>
            <label className="check"><input type="checkbox" checked={it.notifyNeeds} onChange={(e) => apply(api().configureIntegration(it.id, { notifyNeeds: e.target.checked }))} />Post when a task needs you</label>
            <label className="check"><input type="checkbox" checked={it.notifyRuns} onChange={(e) => apply(api().configureIntegration(it.id, { notifyRuns: e.target.checked }))} />Post when a workflow run finishes</label>
            <button className="btn small" disabled={busy} onClick={async () => { const r = await run(api().sendTestPost(it.id)); setSent(!isError(r)); }}>{sent ? "Sent" : "Send a test post"}</button>
          </div>
          {values.mode === "bot" && <SlackListener />}
          {it.notifyNeeds && (
            <Ticks label="A Needs-you post may say" hint="From when you turn it on; nothing from before." list={fields.need} ticked={it.needFields} onChange={(next) => apply(api().configureIntegration(it.id, { needFields: next }))} />
          )}
        </>
      )}

      <details>
        <summary className="muted" style={{ cursor: "pointer" }}>What this sends and where</summary>
        <ul style={{ margin: "8px 0 0", paddingLeft: 18, display: "flex", flexDirection: "column", gap: 4 }}>
          {it.sends.map((line) => <li key={line}>{line}</li>)}
          <li>Over https to <span className="mono">{where}</span>, straight from this computer. Redirects are not followed.</li>
        </ul>
      </details>

      {(error || it.error) && <span className="error" role="alert">{error ?? it.error}</span>}
    </section>
  );
}

export function Integrations({ go }: { go: Navigate }) {
  const [list, setList] = useState<Integration[] | null>(null);
  const [fields, setFields] = useState<Fields>({ run: [], need: [] });
  const [keyring, setKeyring] = useState<Keyring>({ ok: true, reason: null });
  const [failed, setFailed] = useState<string | null>(null);
  const [reread, setReread] = useState(0);
  const plain = useAction();

  useEffect(() => {
    api().integrations().then((r) => {
      if (isError(r)) return setFailed(r.error);
      setList(r.integrations);
      setFields(r.fields);
      setKeyring(r.keyring);
    });
  }, [reread]);

  const replace = (next: Integration) => setList((l) => l?.map((i) => (i.id === next.id ? next : i)) ?? null);

  return (
    <div className="page">
      <div style={{ display: "flex", gap: 24, alignItems: "flex-start" }}>
        <section className="grow" style={{ display: "flex", flexDirection: "column", gap: 12 }} aria-label="Integrations">
          <div className="page-head" style={{ marginBottom: 0 }}>
            <h1>Integrations</h1>
            <span className="grow" />
            <button className="btn" onClick={() => go({ route: "accounts" })}>Agents and settings</button>
          </div>
          <span className="sub">Start tasks from issues, errors and tickets, and post back when work is done. Each service is reached from this computer with your own token.</span>
          {!keyring.ok && <div className="card card-pad"><span className="error">{keyring.reason}</span></div>}
          {!keyring.ok && keyring.fallback && (
            <div className="box">
              <span>You can keep them with a fixed key instead. Anyone who can read your files could then read your tokens, and your team keys, which use the same choice. Installing a keyring is safer.</span>
              <span className="row">
                <button className="btn" disabled={plain.busy} onClick={async () => !isError(await plain.run(api().teamUsePlainVault())) && setReread((n) => n + 1)}>Use a fixed key on this computer</button>
                {plain.error && <span className="error">{plain.error}</span>}
              </span>
            </div>
          )}
          {keyring.weak && <p className="hint">{keyring.reason}</p>}
          {failed && <span className="error">{failed}</span>}
          {!list && !failed && <span className="muted">Loading…</span>}
          <CloudCard keyring={keyring} onKeyring={() => setReread((n) => n + 1)} />
          {list?.map((it) => <Card key={it.id} it={it} fields={fields} keyring={keyring} onChange={replace} />)}
        </section>

        <aside className="aside">
          <div className="card card-pad label" style={{ color: "var(--ink)" }}>
            <h2 className="row" style={{ gap: 6 }}><Lock /> Your tokens</h2>
            <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 6 }}>
              <li>Kept encrypted with {navigator.userAgent.includes("Windows") ? "Windows' own protection (DPAPI)" : keyring.weak ? "a fixed key you chose (no keyring), which anyone who can read your files could undo" : "your system keyring"}, in the app's data folder. Never in settings or the local store.</li>
              <li>Used only in the app's main process. This window never sees one again after you connect.</li>
              <li>Sent only to the hosts each card lists. A different host for Sentry or PostHog means connecting again.</li>
            </ul>
          </div>
          <div className="card card-pad label" style={{ color: "var(--ink)" }}>
            <h2>What leaves this computer</h2>
            <span>Requests to the services you connect, and nothing else. No server of ours is in between, and nothing is sent until you start a task from an item, turn on a post, or run a workflow that posts.</span>
          </div>
          <div className="card card-pad label" style={{ color: "var(--ink)" }}>
            <h2>Posts are never doubled</h2>
            <span>Each post has a key. If Sochen Board stops mid-post, it checks the service before trying again. A Slack webhook cannot be checked, so such a post is skipped and marked as maybe sent.</span>
          </div>
        </aside>
      </div>
    </div>
  );
}
