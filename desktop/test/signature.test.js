"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { judge, TRUSTED_THUMBPRINTS } = require("../src/signature.js");

const OURS = TRUSTED_THUMBPRINTS[0];

test("an intact signature by the company certificate is accepted, trusted on this laptop or not", () => {
  assert.equal(judge({ Status: 0, Thumbprint: OURS }), null);
  assert.equal(judge({ Status: 1, Thumbprint: OURS }), null); // root not trusted: laptop never ran the trust installer
  assert.equal(judge({ Status: 0, Thumbprint: OURS.toLowerCase() }), null);
});

test("unsigned, changed or foreign installers are refused", () => {
  assert.match(judge({ Status: 2, Thumbprint: null }), /status 2/); // NotSigned
  assert.match(judge({ Status: 3, Thumbprint: OURS }), /status 3/); // HashMismatch: changed after signing
  assert.match(judge({ Status: 0, Thumbprint: "ABCDEF" }), /another certificate/);
  assert.match(judge({ Status: 1, Thumbprint: null }), /another certificate/);
  assert.match(judge(null), /no signature/);
  assert.match(judge({}), /no signature/);
});

test("the updater still has the hook this app replaces (an electron-updater upgrade must not drop the check)", () => {
  const src = fs.readFileSync(path.join(__dirname, "../node_modules/electron-updater/out/NsisUpdater.js"), "utf8");
  assert.match(src, /async verifySignature\(tempUpdateFile\)/);
  assert.match(src, /await this\.verifySignature\(/);
});
