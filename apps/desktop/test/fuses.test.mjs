import { test } from "node:test";
import assert from "node:assert/strict";
import { FuseV1Options } from "@electron/fuses";
import { fuseConfig } from "../scripts/fuses.mjs";

test("fuses: hardened, with RunAsNode left on for the three helpers", () => {
  const linux = fuseConfig("linux");
  assert.equal(linux[FuseV1Options.RunAsNode], true);
  assert.equal(linux[FuseV1Options.EnableCookieEncryption], true);
  assert.equal(linux[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false);
  assert.equal(linux[FuseV1Options.EnableNodeCliInspectArguments], false);
  assert.equal(linux[FuseV1Options.GrantFileProtocolExtraPrivileges], false);
  assert.equal(linux[FuseV1Options.OnlyLoadAppFromAsar], true);
});

test("fuses: asar integrity only where Electron checks it", () => {
  assert.equal(fuseConfig("win32")[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true);
  assert.equal(fuseConfig("linux")[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], false);
});
