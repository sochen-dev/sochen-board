/**
 * Integration tokens, kept with Electron's safeStorage: DPAPI on Windows,
 * the Secret Service (GNOME Keyring, KWallet) on Linux. One file in the
 * app's data folder holds them encrypted, readable only by this user.
 *
 * Tokens live in the main process only. They are never sent to a window,
 * never written to the settings file or the local store, and never
 * logged. Where the system has no keyring and safeStorage would fall back
 * to a fixed, well-known key (Linux "basic_text"), nothing is stored until
 * the person chooses that fixed key, after being told what it means. It
 * is the same choice, and the same setting (teamPlainVault), as on the
 * Team page: one fixed key for this app's secrets, never a second scheme.
 */
import { readFile, rename, writeFile } from "node:fs/promises";

export class SecretBox {
  /**
   * @param {object} o
   * @param {string} o.file
   * @param {{ isEncryptionAvailable(): boolean, encryptString(s: string): Buffer, decryptString(b: Buffer): string, getSelectedStorageBackend?: () => string }} o.safeStorage
   * @param {string} [o.platform]
   * @param {() => boolean} [o.plainChosen] whether the person chose the fixed key (settings.teamPlainVault)
   */
  constructor({ file, safeStorage, platform = process.platform, plainChosen = () => false }) {
    this.file = file;
    this.safeStorage = safeStorage;
    this.platform = platform;
    this.plainChosen = plainChosen;
    this.sealed = {}; // id → base64 of the encrypted token
    this.writing = Promise.resolve();
  }

  /**
   * Whether tokens can be kept here, and if not, why: `{ ok, weak,
   * fallback, reason }`, the shape of the team vault's answer. `fallback`
   * means the fixed key can be chosen; `weak` that it was.
   */
  available() {
    let ok = false;
    try {
      ok = Boolean(this.safeStorage?.isEncryptionAvailable());
    } catch {
      ok = false;
    }
    // On Linux, Electron reports no encryption at all when no keyring is running: say which, and what to do.
    if (!ok && this.platform === "linux") {
      return { ok: false, weak: false, fallback: true, reason: "No keyring is running (GNOME Keyring or KWallet), so no token can be kept. Start or unlock one, then connect." };
    }
    if (!ok) {
      return { ok: false, weak: false, fallback: false, reason: "This system offers no way to encrypt saved tokens, so none can be kept." };
    }
    let backend = null;
    try {
      backend = this.safeStorage.getSelectedStorageBackend?.() ?? null;
    } catch {
      backend = null;
    }
    if (this.platform === "linux" && backend === "basic_text") {
      if (this.plainChosen()) {
        return { ok: true, weak: true, fallback: false, reason: "No desktop keyring was found, so tokens are stored with a fixed key. Anyone who can read your files could read them." };
      }
      return { ok: false, weak: false, fallback: true, reason: "No keyring is running (GNOME Keyring or KWallet), so a token would be saved with a fixed key anyone could read. Start or unlock one, then connect." };
    }
    return { ok: true, weak: false, fallback: false, reason: null };
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.file, "utf8"));
      if (data && typeof data.sealed === "object") this.sealed = { ...data.sealed };
    } catch {
      this.sealed = {};
    }
    return this;
  }

  has(id) {
    return typeof this.sealed[id] === "string";
  }

  /** The token, decrypted on demand; null when there is none or it cannot be read any more. */
  get(id) {
    if (!this.has(id)) return null;
    try {
      return this.safeStorage.decryptString(Buffer.from(this.sealed[id], "base64"));
    } catch {
      return null;
    }
  }

  async set(id, token) {
    const { ok, reason } = this.available();
    if (!ok) throw new Error(reason);
    this.sealed[id] = this.safeStorage.encryptString(String(token)).toString("base64");
    return this.save();
  }

  async delete(id) {
    if (!this.has(id)) return;
    delete this.sealed[id];
    return this.save();
  }

  save() {
    const text = JSON.stringify({ version: 1, sealed: this.sealed }, null, 2);
    const temp = `${this.file}.tmp`;
    const write = () => writeFile(temp, text, { mode: 0o600 }).then(() => rename(temp, this.file));
    // Saves go one at a time; one that fails does not stop the next.
    const next = this.writing.then(write, write);
    this.writing = next.catch(() => {});
    return next;
  }
}
