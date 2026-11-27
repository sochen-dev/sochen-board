/**
 * Where team secrets live: one file in the app's data folder, encrypted
 * with Electron's safeStorage (DPAPI on Windows, the desktop keyring on
 * Linux). It holds this device's private keys, the team keys and what
 * teammates shared, so none of it sits on disk in the clear.
 *
 * Linux without a keyring has only a fixed key ("basic_text"), which
 * Electron does not use unless asked. The vault refuses until the person
 * chooses it on the Team page (index.mjs then calls
 * safeStorage.setUsePlainTextEncryption), and from then on says it is weak.
 */
import { readFile, rename, writeFile } from "node:fs/promises";

/**
 * @param {object} o
 * @param {string} o.file
 * @param {{ isEncryptionAvailable(): boolean, encryptString(text: string): Buffer, decryptString(data: Buffer): string, getSelectedStorageBackend?(): string }} o.safe
 */
export function createVault({ file, safe, platform = process.platform }) {
  let writing = Promise.resolve();

  function available() {
    let ok = false;
    try {
      ok = Boolean(safe?.isEncryptionAvailable());
    } catch {
      ok = false;
    }
    if (!ok && platform === "linux") {
      return { ok: false, weak: false, fallback: true, reason: "No desktop keyring (such as GNOME Keyring or KWallet) was found, so team keys can't be kept encrypted here." };
    }
    if (!ok) return { ok: false, weak: false, reason: "This computer offers no way to encrypt secrets for this app, so team keys can't be kept here." };
    let backend = null;
    try {
      backend = safe.getSelectedStorageBackend?.() ?? null;
    } catch {
      backend = null;
    }
    if (backend === "basic_text") {
      return { ok: true, weak: true, reason: "No desktop keyring was found, so team keys are stored with a fixed key. Anyone who can read your files could read them." };
    }
    return { ok: true, weak: false, reason: null };
  }

  return {
    file,
    available,
    /** The saved object, or null when there is none (or it cannot be read). */
    async load() {
      let data;
      try {
        data = await readFile(file);
      } catch {
        return null;
      }
      try {
        return JSON.parse(safe.decryptString(data));
      } catch {
        // Another user's keyring, or a damaged file: set it aside, never overwrite it.
        await rename(file, `${file}.unreadable-${Date.now()}`).catch(() => {});
        return null;
      }
    },
    /** Save the whole object, encrypted; writes are queued and atomic. */
    save(value) {
      if (!available().ok) return Promise.reject(new Error("no way to encrypt secrets on this computer"));
      const data = safe.encryptString(JSON.stringify(value));
      const temp = `${file}.tmp`;
      writing = writing
        .catch(() => {})
        .then(() => writeFile(temp, data, { mode: 0o600 }))
        .then(() => rename(temp, file));
      return writing;
    },
  };
}
