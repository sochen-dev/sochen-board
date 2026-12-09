/**
 * The person's name, as they chose it: in the title bar, the tray, and
 * what teammates see by default. Never the raw login of the OS account;
 * that only seeds the suggestion the first-run setup offers, which the
 * person can change.
 */

/** The full name an /etc/passwd line gives for `login`, if it has one. */
export function fullNameFrom(passwd, login) {
  for (const line of String(passwd ?? "").split(/\r?\n/)) {
    const fields = line.split(":");
    if (fields[0] !== login || fields.length < 5) continue;
    const name = fields[4].split(",")[0].trim();
    // Service accounts often repeat their login there; that is not a name.
    return name && name.toLowerCase() !== login.toLowerCase() ? name : null;
  }
  return null;
}

/** What the setup suggests: the account's full name, else its login made to read like a name. */
export function suggestName({ login = "", fullName = null } = {}) {
  if (fullName && fullName.trim()) return fullName.trim().slice(0, 60);
  const word = String(login ?? "").trim().split(/[\\/]/).at(-1) ?? "";
  if (!word) return "";
  // "ana.lima" → "Ana Lima"; anything with capitals is kept as it is.
  if (word !== word.toLowerCase()) return word.slice(0, 60);
  return word.split(/[._-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ").slice(0, 60);
}

/**
 * The name to show: the Sochen account's, when signed in and the person has not turned that off; else the one chosen in
 * setup or Settings, else the one given in a team, else none.
 */
export function displayName(settings, teamName = null, sochenName = null) {
  const sochen = typeof sochenName === "string" ? sochenName.trim() : "";
  if (sochen && settings?.useSochenName !== false) return sochen.slice(0, 60);
  const chosen = typeof settings?.displayName === "string" ? settings.displayName.trim() : "";
  if (chosen) return chosen.slice(0, 60);
  const team = typeof teamName === "string" ? teamName.trim() : "";
  return team ? team.slice(0, 60) : null;
}
