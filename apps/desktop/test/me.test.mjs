import { test } from "node:test";
import assert from "node:assert/strict";
import { displayName, fullNameFrom, suggestName } from "../main/me.mjs";

test("the setup suggests the account's full name, else its login read as a name", () => {
  const passwd = "ana:x:1000:1000:Ana Lima,,,:/home/ana:/bin/bash\nbo:x:1001:1001::/home/bo:/bin/sh\n";
  assert.equal(fullNameFrom(passwd, "ana"), "Ana Lima");
  assert.equal(fullNameFrom(passwd, "bo"), null);
  assert.equal(fullNameFrom(passwd, "cy"), null);
  assert.equal(fullNameFrom("root:x:0:0:root:/root:/bin/bash", "root"), null, "a login repeated is not a name");
  assert.equal(suggestName({ login: "root", fullName: null }), "Root");
  assert.equal(suggestName({ login: "ana", fullName: "Ana Lima" }), "Ana Lima");
  assert.equal(suggestName({ login: "ana.lima" }), "Ana Lima");
  assert.equal(suggestName({ login: "DESKTOP\\Bo" }), "Bo");
  assert.equal(suggestName({ login: "" }), "");
});

test("the name shown is the one chosen, then the team's, and never the login", () => {
  assert.equal(displayName({ displayName: "  Ana  " }, "ana-team-name"), "Ana");
  assert.equal(displayName({ displayName: "" }, "Ana L."), "Ana L.");
  assert.equal(displayName({}, null), null);
  assert.equal(displayName({ displayName: null }, "  "), null);
});
