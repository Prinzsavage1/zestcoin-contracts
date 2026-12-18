// Compiles the airdrop contracts (contracts/airdrop-src) and the founder lock (contracts/founder-lock)
// with the official FunC compiler into contracts/*.compiled.json.
//   node compile-airdrop.js
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { compileFunc } = require("@ton-community/func-js");
const { Cell } = require("@ton/core");

const SRC = path.join(__dirname, "contracts", "airdrop-src");
const LOCK_SRC = path.join(__dirname, "contracts", "founder-lock");

async function build(name, entry, dir = SRC) {
  const result = await compileFunc({
    targets: [entry],
    sources: (p) => fs.readFileSync(path.join(dir, p), "utf8"),
  });
  if (result.status === "error") throw new Error(`${name}: ${result.message}`);
  const cell = Cell.fromBoc(Buffer.from(result.codeBoc, "base64"))[0];
  const out = { hex: cell.toBoc().toString("hex"), hash: cell.hash().toString("hex"), compiler: "func-js " + require("@ton-community/func-js/package.json").version };
  fs.writeFileSync(path.join(__dirname, "contracts", `${name}.compiled.json`), JSON.stringify(out, null, 2) + "\n");
  console.log(`${name}: code hash ${out.hash}`);
}

(async () => {
  await build("Airdrop", "airdrop.fc");
  await build("AirdropHelper", "airdrop_helper.fc");
  // Unpatched upstream versions, used only by the regression test that demonstrates the bug.
  await build("AirdropUpstream", "upstream/airdrop.fc");
  await build("AirdropHelperUpstream", "upstream/airdrop_helper.fc");
  await build("FounderLock", "founder_lock.fc", LOCK_SRC);
})().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
