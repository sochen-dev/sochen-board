/**
 * The Electron fuses a packaged copy is built with. A fuse is a switch
 * baked into the binary itself, so nothing on the machine can flip it
 * back after install.
 *
 * RunAsNode stays ON on purpose. The app starts its own binary as plain
 * Node (ELECTRON_RUN_AS_NODE) for exactly three helpers: the permission
 * MCP (@sochen/engine permission-mcp.mjs), the context watchdog and the
 * Claude hook script. They are the asarUnpack entries in package.json.
 * Turning it off would stop all three. Known limit, written in SECURITY.md.
 *
 * Asar integrity is checked by Electron on Windows (and macOS) only, so
 * it is on only there; electron-builder embeds the hash at pack time.
 */
import { FuseV1Options, FuseVersion } from "@electron/fuses";

export function fuseConfig(platform) {
  return {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: true,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: platform === "win32",
  };
}
