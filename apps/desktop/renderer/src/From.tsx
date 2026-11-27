/**
 * "From…": pick an issue, error or ticket from a connected service to start
 * a task with. Its title, links, text and, for an error, the stack become
 * the prompt; the main process fetches it with the token it keeps.
 */
import { useEffect, useState } from "react";
import { api, isError, type Integration, type SourceItem, type SourceRef } from "./api";
import { Close } from "./icons";
import { useAction } from "./ui";

export type Picked = { prompt: string; source: SourceRef; label: string };

const PARAM_LABEL: Record<string, string> = { repo: "Repository", label: "Label", team: "Team key", project: "Project", release: "Release" };

export function FromPicker({ only, onPick, onClose, onSetUp }: { only?: string[]; onPick: (p: Picked) => void; onClose: () => void; onSetUp: () => void }) {
  const [connected, setConnected] = useState<Integration[] | null>(null);
  const [service, setService] = useState("");
  const [source, setSource] = useState("");
  const [params, setParams] = useState<Record<string, string>>({});
  const [items, setItems] = useState<SourceItem[] | null>(null);
  const { error, busy, run } = useAction();

  useEffect(() => {
    api().integrations().then((r) => {
      if (isError(r)) return setConnected([]);
      const usable = r.integrations.filter((i) => i.connected && Object.keys(i.sources).length && (!only || only.includes(i.id)));
      setConnected(usable);
      if (usable[0]) setService(usable[0].id);
    });
  }, [only?.join(",")]);

  const it = connected?.find((i) => i.id === service) ?? null;
  useEffect(() => {
    if (!it) return;
    const first = Object.keys(it.sources)[0];
    setSource(first);
    setParams(Object.fromEntries(it.sources[first].params.map((p) => [p, it.values[p] ?? ""])));
    setItems(null);
  }, [it?.id]);
  const spec = it?.sources[source];

  const find = async () => {
    const r = await run(api().browseSource(service, source, params));
    if (!isError(r)) setItems(r.items);
  };
  const pick = async (ref: string) => {
    const r = await run(api().sourceItem(service, source, ref));
    if (!isError(r)) onPick({ prompt: r.prompt, source: r.source, label: r.label });
  };

  return (
    <div className="card card-pad label" style={{ gap: 10 }} role="dialog" aria-label="Start from an issue">
      <div className="row">
        <b className="grow" style={{ color: "var(--ink)" }}>Start from…</b>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><Close /></button>
      </div>
      {connected && !connected.length && (
        <div className="row wrap">
          <span className="grow">Connect {only ? only.join(", ") : "GitHub, Linear, Sentry or HubSpot"} in Integrations first.</span>
          <button type="button" className="btn" onClick={onSetUp}>Integrations…</button>
        </div>
      )}
      {it && (
        <>
          <div className="row wrap" style={{ alignItems: "flex-end" }}>
            <label className="label">
              <span>Service</span>
              <select className="field" value={service} onChange={(e) => setService(e.target.value)}>
                {connected!.map((i) => <option key={i.id} value={i.id}>{i.label}</option>)}
              </select>
            </label>
            {Object.keys(it.sources).length > 1 && (
              <label className="label">
                <span>What</span>
                <select className="field" value={source} onChange={(e) => { setSource(e.target.value); setItems(null); }}>
                  {Object.entries(it.sources).map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}
                </select>
              </label>
            )}
            {spec?.params.map((p) => (
              <label key={p} className="label">
                <span>{PARAM_LABEL[p] ?? p}</span>
                <input className="field mono" value={params[p] ?? ""} onChange={(e) => setParams({ ...params, [p]: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); find(); } }} />
              </label>
            ))}
            <button type="button" className="btn" disabled={busy} onClick={find}>{busy && !items ? "Looking…" : "Find"}</button>
          </div>
          {items && !items.length && <span className="muted">Nothing open matches.</span>}
          {items && items.length > 0 && (
            <ul className="from-list" aria-label="Found">
              {items.map((i) => (
                <li key={i.ref}>
                  <button type="button" disabled={busy} onClick={() => pick(i.ref)}>
                    <span className="mono muted">{i.ref}</span>
                    <span className="grow ellipsis" style={{ color: "var(--ink)" }}>{i.title}</span>
                    <span className="muted ellipsis" style={{ maxWidth: 220 }}>{i.meta.slice(0, 2).join(" · ")}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {error && <span className="error" role="alert">{error}</span>}
    </div>
  );
}
