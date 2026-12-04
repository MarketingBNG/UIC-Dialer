// Which app this build is: the normal UIC Dialer, or "UIC Dialer DEV" (built from the dev branch, talks to the
// dev server, installs side by side). CI writes "uicFlavor": "dev" into package.json for the DEV build.
"use strict";

const pkg = require("../package.json");

const FLAVORS = {
  prod: { name: "UIC Dialer", appId: "com.usaindiacfo.uicdialer", url: "https://calls.usaindiacfo.us", scheme: "uicdialer", updateChannel: null },
  dev: { name: "UIC Dialer DEV", appId: "com.usaindiacfo.uicdialer.dev", url: "https://dev-calls.usaindiacfo.us", scheme: "uicdialer-dev", updateChannel: "dev" },
};

module.exports = FLAVORS[pkg.uicFlavor] ?? FLAVORS.prod;
module.exports.FLAVORS = FLAVORS;
