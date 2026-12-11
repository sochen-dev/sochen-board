/**
 * Confirming a risky action (merge, or a workflow approval that merges)
 * with a passkey or a security key.
 *
 * The main process makes a one-time challenge for exactly this action;
 * this page runs the WebAuthn ceremony (Windows Hello on Windows, a
 * security key anywhere) and hands the answer back, and the main process
 * checks its signature before the action runs. The first confirmation
 * registers a key on this computer. Where there is no authenticator at
 * all, and no key has been registered, the page says so and asks for the
 * name to be typed instead.
 *
 * Once a key is registered, only that key confirms. Adding another one
 * (Settings) asks the registered key first, then registers the new one.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api, isError, type Challenge, type Proof } from "./api";
import { Fingerprint } from "./icons";

type Request = { action: "merge" | "runApprove" | "handoverStart" | "handoverArm"; id: string; step?: string; url?: string; into?: string };
type Confirm = (request: Request) => Promise<Proof | null>;
type AddKey = () => Promise<boolean>;

const Ctx = createContext<{ confirm: Confirm; addKey: AddKey }>({ confirm: async () => null, addKey: async () => false });
export const useConfirm = () => useContext(Ctx).confirm;
/** Add another passkey: the registered key confirms first. Resolves true once it is added. */
export const useAddPasskey = () => useContext(Ctx).addKey;

const toB64url = (buf: ArrayBuffer) => {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64url = (text: string) => {
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

/** Run the ceremony the challenge asks for; resolves to the proof for the main process. */
async function ceremony(c: Challenge, signal: AbortSignal): Promise<Proof> {
  if (!window.PublicKeyCredential || !navigator.credentials) throw new Error("This window has no passkey support.");
  if (c.mode === "register") {
    const cred = (await navigator.credentials.create({
      signal,
      publicKey: {
        rp: { id: c.rpId, name: "Sochen Board" },
        user: { id: fromB64url(c.userId), name: c.user, displayName: c.user },
        challenge: fromB64url(c.challenge),
        pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -8 }, { type: "public-key", alg: -257 }],
        authenticatorSelection: { userVerification: "required", residentKey: "discouraged" },
        excludeCredentials: c.credentials.map((id) => ({ type: "public-key" as const, id: fromB64url(id) })),
        attestation: "none",
        timeout: 60_000,
      },
    })) as PublicKeyCredential | null;
    if (!cred) throw new Error("No key answered.");
    const r = cred.response as AuthenticatorAttestationResponse;
    return { kind: "register", challenge: c.challenge, clientDataJSON: toB64url(r.clientDataJSON), attestationObject: toB64url(r.attestationObject) };
  }
  const cred = (await navigator.credentials.get({
    signal,
    publicKey: {
      challenge: fromB64url(c.challenge),
      rpId: c.rpId,
      allowCredentials: c.credentials.map((id) => ({ type: "public-key" as const, id: fromB64url(id) })),
      userVerification: "required",
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("No key answered.");
  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    kind: "assert",
    challenge: c.challenge,
    credentialId: toB64url(cred.rawId),
    clientDataJSON: toB64url(r.clientDataJSON),
    authenticatorData: toB64url(r.authenticatorData),
    signature: toB64url(r.signature),
  };
}

type Phase = "ready" | "waiting" | "typed";

export function ConfirmHost({ user, platform, children }: { user: string | null; platform: string; children: React.ReactNode }) {
  const [open, setOpen] = useState<{ challenge: Challenge; resolve: (p: Proof | null) => void } | null>(null);
  const [phase, setPhase] = useState<Phase>("ready");
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [platformKey, setPlatformKey] = useState<boolean | null>(null);
  const abort = useRef<AbortController | null>(null);
  const first = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLElement | null>(null);

  useEffect(() => {
    window.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable?.().then(setPlatformKey, () => setPlatformKey(false));
  }, []);

  const ask = useCallback((challenge: Challenge) => {
    back.current = document.activeElement as HTMLElement | null;
    return new Promise<Proof | null>((resolve) => {
      setError(null);
      setTyped("");
      setPhase("ready");
      setOpen({ challenge, resolve });
    });
  }, []);

  const confirm = useCallback<Confirm>(async (request) => {
    const result = await api().confirmBegin(request);
    if (isError(result)) throw new Error(result.error);
    return ask(result);
  }, [ask]);

  const addKey = useCallback<AddKey>(async () => {
    const first = await api().passkeyAddBegin();
    if (isError(first)) throw new Error(first.error);
    const proof = await ask(first);
    if (!proof) return false;
    const step = await api().passkeyAdd(proof);
    if (isError(step)) throw new Error(step.error);
    if (!step.next) return Boolean(step.added);
    const fresh = await ask(step.next);
    if (!fresh) return false;
    const done = await api().passkeyAdd(fresh);
    if (isError(done)) throw new Error(done.error);
    return Boolean(done.added);
  }, [ask]);

  const value = useMemo(() => ({ confirm, addKey }), [confirm, addKey]);

  const finish = (proof: Proof | null) => {
    abort.current?.abort();
    open?.resolve(proof);
    setOpen(null);
    back.current?.focus?.();
  };

  useEffect(() => {
    if (open) first.current?.focus();
  }, [open, phase]);

  const start = async () => {
    if (!open) return;
    setPhase("waiting");
    setError(null);
    const controller = new AbortController();
    abort.current = controller;
    // Some systems never answer when there is no key at all; stop waiting after a while.
    const timer = window.setTimeout(() => controller.abort(), 65_000);
    try {
      const proof = await ceremony(open.challenge, controller.signal);
      finish(proof);
    } catch (err) {
      const name = (err as Error)?.name;
      setPhase("ready");
      setError(
        name === "NotAllowedError" || name === "AbortError"
          ? "No passkey or security key answered."
          : name === "InvalidStateError"
            ? "That key is already registered here."
            : (err as Error)?.message || "The key could not be used.",
      );
    } finally {
      window.clearTimeout(timer);
    }
  };

  const c = open?.challenge;
  const linuxNoKey = platform === "linux" && platformKey === false;
  return (
    <Ctx.Provider value={value}>
      {children}
      {c && (
        <div className="scrim" onKeyDown={(e) => e.key === "Escape" && finish(null)}>
          <div role="dialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-why" className="dialog">
            <div className="center">
              <Fingerprint />
              <h2 id="confirm-title">Confirm with your passkey or security key</h2>
              <span className="who">{user ? `Approving as ${user}` : "Approving on this computer"}</span>
              {c.warning && <span className="error" role="alert">{c.warning}</span>}
              {c.filesWarning && (
                <div className="confirm-files" role="alert">
                  <span className="error">{c.filesWarning}</span>
                  <ul aria-label="Files that steer agents or run code">
                    {(c.files ?? []).map((f) => (
                      <li key={f.path}><span className="mono">{f.path}</span> <span className="muted">· {f.why.join("; ")}</span></li>
                    ))}
                  </ul>
                </div>
              )}
              <span>{c.describe}</span>
            </div>
            {phase === "typed" ? (
              <form
                className="label"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (typed.trim()) finish({ kind: "typed", challenge: c.challenge, text: typed });
                }}
              >
                <span id="confirm-why" className="hint">
                  {linuxNoKey ? "This computer has no built-in authenticator, and no security key answered. " : "No passkey or security key answered. "}
                  Type <b className="ink2">{c.expected}</b> to confirm. This stops a stray click; it does not prove it is you the way a key does.
                </span>
                <input className="field" aria-label={`Type ${c.expected} to confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus />
                <button type="submit" className="btn primary" disabled={!typed.trim()}>Confirm</button>
                <button type="button" className="btn" onClick={() => finish(null)}>Cancel</button>
              </form>
            ) : (
              <>
                <span id="confirm-why" className="hint" style={{ textAlign: "center" }}>
                  {c.mode === "register"
                    ? c.credentials.length
                      ? "This registers the new key on this computer; only its public key is kept, in Sochen Board's local store. "
                      : "The first time, this registers a key on this computer; only its public key is kept, in Sochen Board's local store. "
                    : ""}
                  {platform === "win32"
                    ? "Windows Hello, your PIN or a security key. Sochen Board checks the signature before anything happens."
                    : linuxNoKey
                      ? "Linux has no built-in authenticator here, so touch a security key. Sochen Board checks the signature before anything happens."
                      : "Use this computer's own lock or touch a security key. Sochen Board checks the signature before anything happens."}
                </span>
                {phase === "waiting" && <span role="status" className="muted" style={{ textAlign: "center" }}>Waiting for your key…</span>}
                {error && <span role="alert" className="error" style={{ textAlign: "center" }}>{error}</span>}
                <button ref={first} className="btn primary" onClick={start} disabled={phase === "waiting"}>
                  {phase === "waiting" ? "Waiting…" : error ? "Try again" : "Continue"}
                </button>
                {c.typedAllowed && (error || linuxNoKey) && (
                  <button className="btn" onClick={() => setPhase("typed")}>
                    I have no key: type the name instead
                  </button>
                )}
                <button className="btn" onClick={() => finish(null)}>Cancel</button>
              </>
            )}
          </div>
        </div>
      )}
    </Ctx.Provider>
  );
}
