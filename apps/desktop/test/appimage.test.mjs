import { test } from "node:test";
import assert from "node:assert/strict";
import { ownAppImage } from "../main/appimage.mjs";

test("APPIMAGE counts only when this executable runs from inside APPDIR", () => {
  const env = { APPIMAGE: "/home/a/Apps/sochen-board.AppImage", APPDIR: "/tmp/.mount_ab12" };
  assert.equal(ownAppImage({ env, execPath: "/tmp/.mount_ab12/sochen-board" }), env.APPIMAGE);
  // A .deb copy started from a terminal inside another AppImage inherits its variables.
  assert.equal(ownAppImage({ env, execPath: "/usr/lib/sochen-board/sochen-board" }), null);
  assert.equal(ownAppImage({ env, execPath: "/tmp/.mount_ab12-other/sochen-board" }), null);
  assert.equal(ownAppImage({ env: { APPIMAGE: env.APPIMAGE }, execPath: "/tmp/.mount_ab12/sochen-board" }), null);
  assert.equal(ownAppImage({ env: { APPDIR: env.APPDIR }, execPath: "/tmp/.mount_ab12/sochen-board" }), null);
  assert.equal(ownAppImage({ env: { APPIMAGE: "relative.AppImage", APPDIR: env.APPDIR }, execPath: "/tmp/.mount_ab12/x" }), null);
});
