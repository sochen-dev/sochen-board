/**
 * electron-builder's afterPack hook: a packaged app must carry its own
 * pagefault-server and its notices, or context help would say "not found"
 * in a normal install. extraResources only warns about a missing source
 * folder, so a build without a staged binary stops here instead
 * (`node scripts/pagefault.mjs --os <os> --arch <arch>` stages one).
 *
 * SOCHEN_PACK_WITHOUT_PAGEFAULT=1 lets a local build go on without it.
 */
import { accessSync, constants, existsSync } from "node:fs";
import { join } from "node:path";
import { fuseConfig } from "./fuses.mjs";

export default async function afterPack(context) {
  const { appOutDir, electronPlatformName } = context;
  if (electronPlatformName === "darwin") return;
  checkPagefault({ appOutDir, electronPlatformName });
  // Flip the fuses here (before electron-builder signs), because the asar
  // integrity fuse is Windows-only and electron-builder's own setting is
  // one list for every platform.
  await context.packager.addElectronFuses(context, fuseConfig(electronPlatformName));
}

function checkPagefault({ appOutDir, electronPlatformName }) {
  const dir = join(appOutDir, "resources", "pagefault");
  const binary = join(dir, `pagefault-server${electronPlatformName === "win32" ? ".exe" : ""}`);
  const problems = [];
  if (!existsSync(binary)) problems.push(`missing ${binary}`);
  else if (electronPlatformName !== "win32") {
    try {
      accessSync(binary, constants.X_OK);
    } catch {
      problems.push(`${binary} is not executable`);
    }
  }
  if (!existsSync(join(dir, "THIRD-PARTY-NOTICES.txt"))) problems.push(`missing ${join(dir, "THIRD-PARTY-NOTICES.txt")}`);
  if (!problems.length) return;
  const message = `pagefault: ${problems.join("; ")}. Build it with cargo and stage it with scripts/pagefault.mjs first.`;
  if (process.env.SOCHEN_PACK_WITHOUT_PAGEFAULT === "1") console.warn(`${message} Going on without it (SOCHEN_PACK_WITHOUT_PAGEFAULT=1).`);
  else throw new Error(message);
}
