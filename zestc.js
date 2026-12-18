#!/usr/bin/env node
// ZestCoin ($ZESTC) TESTNET rehearsal tool. Mainnet is deliberately not supported here:
// the real launch is signed from the Admin wallet with TON Connect, never with a key on a server.
//
//   node zestc.js wallet     create (or show) the testnet deployer wallet
//   node zestc.js status     balances, token and allocations
//   node zestc.js deploy     deploy the test token, mint 10B, move 2B/1B/1B (safe to re-run)
//   node zestc.js finalize   drop admin rights, so the supply is fixed forever
//
// Airdrop rehearsal (claim contract with the ZestCoin double-claim fix):
//   node zestc.js airdrop-test-list        write a 3-entry test snapshot (Tester, Founder, Staking)
//   node zestc.js airdrop-deploy [csv]     build the Merkle tree, deploy the airdrop, fund it exactly
//   node zestc.js airdrop-claim <index> [csv]   claim one entry (the server pays the claim fee)
//   node zestc.js airdrop-status [csv]
// [csv] is the mini app's snapshot export; default: state/airdrop-test.csv
//
// Founder lock rehearsal (1,000,000,000 tZESTC locked for 10 years, owner = Founder wallet):
//   node zestc.js lock-deploy             create the lock, move 1B into it, top up its token wallet
//   node zestc.js lock-status             dates, owner and locked balance
//   node zestc.js lock-try-withdraw       shows that anyone but the owner, or before the date, is refused
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { Address, internal, toNano, fromNano } = require("@ton/core");
const { TonClient, WalletContractV4 } = require("@ton/ton");
const { mnemonicNew, mnemonicToPrivateKey } = require("@ton/crypto");
const { Minter, JettonWallet, loadCode, allocationPlan, fmt, TOTAL_SUPPLY, UNIT } = require("./zestc-core");
const { buildTree, parseSnapshotCsv, loadAirdropCode, Airdrop, AirdropHelper } = require("./airdrop-core");
const { FounderLock, TEN_YEARS_FROM } = require("./founder-lock-core");

const NETWORK = "testnet";
const ENDPOINT = "https://testnet.toncenter.com/api/v2/jsonRPC";
const CONTENT_URI = "https://getzestcoin.com/jetton/zestc-testnet.json";
const EXPLORER = "https://testnet.tonviewer.com/";
const STATE_DIR = process.env.ZESTC_STATE_DIR || path.join(__dirname, "state");
const KEY_FILE = path.join(STATE_DIR, "testnet-wallet.json");
const WALLETS = {
  liquidity: "UQA6PkhwaQpCPm8b6eX3GdBhyMGUecRRSWAjt2oX-kpwZwHb",
  founder: "UQDAm06Z7oZkszsjEDh8dKSqAUrpdNY-qa5CR9rKy9ycEpBN",
  staking: "UQAGsDDnWmW4RIBwBU1nKgC_WXqiTRlYg59rQqUQYer-JlJD",
};
const TESTER = "UQBAIE2gnkQswivh7F8PaVdDtSjhl1DT8Hh3-ovw0sG7a3f2";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const show = (a) => a.toString({ testOnly: true, bounceable: false });
const link = (a) => EXPLORER + a.toString({ testOnly: true });

async function retry(fn, label) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const msg = String(e?.response?.status || e?.message || e);
      if (i >= 10) throw new Error(`${label}: ${msg}`);
      await sleep(msg.includes("429") ? Math.min(3000 * 2 ** i, 30_000) : 2000 * (i + 1)); // back off harder on rate limits
    }
  }
}

// toncenter allows about 1 request per second without an API key (10/s with a free key from
// @tonapibot). Every HTTP call goes through one queue that keeps that pace, so we never get 429.
function pacedAdapter(gapMs) {
  const axios = require("axios");
  const base = axios.getAdapter(axios.defaults.adapter);
  let chain = Promise.resolve();
  let last = 0;
  return (config) => {
    const run = chain.then(async () => {
      const wait = last + gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
    });
    chain = run.catch(() => {});
    return run.then(() => base(config));
  };
}

function client() {
  if (module.exports.__testClient) return module.exports.__testClient; // emulator test hook
  const apiKey = process.env.TONCENTER_TESTNET_API_KEY || undefined;
  return new TonClient({ endpoint: ENDPOINT, apiKey, timeout: 30_000, httpAdapter: pacedAdapter(apiKey ? 150 : 1300) });
}

async function loadWallet(create) {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(KEY_FILE)) {
    if (!create) throw new Error("No testnet wallet yet. Run: node zestc.js wallet");
    const words = await mnemonicNew(24);
    fs.writeFileSync(KEY_FILE, JSON.stringify({ network: NETWORK, note: "TESTNET ONLY. Never send real TON here.", words }, null, 2), { mode: 0o600 });
  }
  const { words } = JSON.parse(fs.readFileSync(KEY_FILE, "utf8"));
  const key = await mnemonicToPrivateKey(words);
  const wallet = WalletContractV4.create({ workchain: 0, publicKey: key.publicKey });
  return { wallet, key };
}

async function tonBalance(c, address) {
  return retry(() => c.getBalance(address), "balance");
}

async function waitFor(check, label, timeoutMs = 180_000) {
  const end = Date.now() + timeoutMs;
  process.stdout.write(`  waiting: ${label} `);
  while (Date.now() < end) {
    try {
      if (await check()) {
        console.log("done");
        return;
      }
    } catch (_) {}
    process.stdout.write(".");
    await sleep(4000);
  }
  console.log("");
  throw new Error(`Timed out waiting for: ${label}. Run the same command again; it continues where it stopped.`);
}

async function send(c, w, fnLabel, doSend) {
  const opened = c.open(w.wallet);
  const seqno = await retry(() => opened.getSeqno(), "seqno");
  let sender = await opened.sender(w.key.secretKey);
  if (sender && typeof sender.send !== "function" && sender.result) sender = sender.result; // emulator wraps it
  await retry(() => doSend(sender), fnLabel);
  await waitFor(async () => (await opened.getSeqno()) > seqno, `${fnLabel} accepted by the network`);
}

function openMinter(c, admin) {
  const { minterCode, walletLibCode } = loadCode();
  return c.open(Minter.fromConfig({ admin, walletCode: walletLibCode, contentUri: CONTENT_URI }, minterCode));
}

async function cmdWallet() {
  const c = client();
  const w = await loadWallet(true);
  const bal = await tonBalance(c, w.wallet.address);
  console.log("\nTESTNET deployer wallet (test money only):");
  console.log("  Address:", show(w.wallet.address));
  console.log("  Balance:", fromNano(bal), "test TON");
  console.log("  Explorer:", link(w.wallet.address));
  if (bal < toNano("1")) console.log("\nNext: send the address above to @testgiver_ton_bot in Telegram, then run: node zestc.js status");
}

async function cmdStatus() {
  const c = client();
  const w = await loadWallet(false);
  const me = w.wallet.address;
  console.log("\nDeployer:", show(me), "|", fromNano(await tonBalance(c, me)), "test TON");
  const minter = openMinter(c, me);
  const st = await retry(() => c.getContractState(minter.address), "minter state");
  if (st.state !== "active") {
    console.log("Token: not deployed yet. Next: node zestc.js deploy");
    return;
  }
  const d = await retry(() => minter.getJettonData(), "jetton data");
  console.log("Token (jetton master):", minter.address.toString({ testOnly: true }));
  console.log("  Explorer:", link(minter.address));
  console.log("  Total supply:", fmt(d.totalSupply), "| Admin:", d.admin ? show(d.admin) : "NONE (supply fixed forever)");
  const rows = [{ name: "Deployer (community pool)", owner: me }, ...allocationPlan(WALLETS)];
  for (const r of rows) {
    const jw = c.open(JettonWallet.fromAddress(await retry(() => minter.getWalletAddress(r.owner), "wallet address")));
    const bal = await retry(() => jw.getBalance(), "jetton balance");
    console.log(`  ${r.name.padEnd(26)} ${fmt(bal).padStart(16)} tZESTC`);
    await sleep(800);
  }
}

async function cmdDeploy() {
  const c = client();
  const w = await loadWallet(false);
  const me = w.wallet.address;
  const bal = await tonBalance(c, me);
  if (bal < toNano("0.6")) throw new Error(`Deployer has ${fromNano(bal)} test TON; it needs at least 0.6. Get more from @testgiver_ton_bot.`);
  const minter = openMinter(c, me);
  console.log("\nToken address will be:", minter.address.toString({ testOnly: true }));

  // 1. Deploy the jetton master
  const st = await retry(() => c.getContractState(minter.address), "minter state");
  if (st.state !== "active") {
    console.log("\n1/3 Deploying the test token...");
    await send(c, w, "deploy", (via) => minter.sendDeploy(via, toNano("0.1")));
    await waitFor(async () => (await c.getContractState(minter.address)).state === "active", "token contract active");
  } else console.log("\n1/3 Token already deployed");

  // 2. Mint the full 10B to the deployer
  let d = await retry(() => minter.getJettonData(), "jetton data");
  if (d.totalSupply === 0n) {
    console.log("2/3 Minting 10,000,000,000 tZESTC...");
    await send(c, w, "mint", (via) => minter.sendMint(via, me, TOTAL_SUPPLY, me));
    await waitFor(async () => (await minter.getJettonData()).totalSupply === TOTAL_SUPPLY, "10B minted");
  } else if (d.totalSupply === TOTAL_SUPPLY) console.log("2/3 Already minted: 10,000,000,000");
  else throw new Error(`Unexpected total supply ${fmt(d.totalSupply)}; stopping.`);

  // 3. Move the allocations
  const myJw = c.open(JettonWallet.fromAddress(await retry(() => minter.getWalletAddress(me), "wallet address")));
  await waitFor(async () => (await myJw.getBalance()) > 0n, "deployer token wallet funded");
  console.log("3/3 Moving allocations...");
  for (const a of allocationPlan(WALLETS)) {
    const jw = c.open(JettonWallet.fromAddress(await retry(() => minter.getWalletAddress(a.owner), "wallet address")));
    const have = await retry(() => jw.getBalance(), "jetton balance");
    if (have >= a.amount) {
      console.log(`  ${a.name}: already has ${fmt(have)}`);
      continue;
    }
    console.log(`  ${a.name}: sending ${fmt(a.amount)}`);
    await send(c, w, `transfer to ${a.name}`, (via) => myJw.sendTransfer(via, { amount: a.amount, to: a.owner, response: me }));
    await waitFor(async () => (await jw.getBalance()) >= a.amount, `${a.name} received ${fmt(a.amount)}`);
  }
  console.log("\nDEPLOY DONE. Check everything with: node zestc.js status");
}

async function cmdFinalize() {
  const c = client();
  const w = await loadWallet(false);
  const minter = openMinter(c, w.wallet.address);
  const d = await retry(() => minter.getJettonData(), "jetton data");
  if (!d.admin) return console.log("Admin already dropped: the supply is fixed forever.");
  if (d.totalSupply !== TOTAL_SUPPLY) throw new Error("Supply is not 10B; refusing to drop admin.");
  console.log("Dropping admin rights...");
  await send(c, w, "drop admin", (via) => minter.sendDropAdmin(via));
  await waitFor(async () => !(await minter.getJettonData()).admin, "admin removed");
  console.log("FINALIZED: nobody can mint more tZESTC or change the token. Supply:", fmt(TOTAL_SUPPLY));
}

// ---------------------------------------------------------------- airdrop rehearsal

function snapshotPath(arg) {
  return arg ? path.resolve(arg) : path.join(STATE_DIR, "airdrop-test.csv");
}

async function loadAirdrop(c, me, csvArg) {
  const file = snapshotPath(csvArg);
  if (!fs.existsSync(file)) throw new Error(`Snapshot not found: ${file}. Run: node zestc.js airdrop-test-list`);
  const entries = parseSnapshotCsv(fs.readFileSync(file, "utf8"));
  if (!entries.length) throw new Error("The snapshot has no non-zero allocations.");
  const tree = buildTree(entries);
  const { airdropCode, helperCode } = loadAirdropCode();
  const airdrop = c.open(Airdrop.fromConfig({ merkleRoot: tree.root, helperCode, admin: me }, airdropCode));
  const total = entries.reduce((a, e) => a + e.amount, 0n);
  return { file, entries, tree, airdrop, helperCode, total };
}

async function jettonBalance(c, minter, owner) {
  const jw = c.open(JettonWallet.fromAddress(await retry(() => minter.getWalletAddress(owner), "wallet address")));
  return retry(() => jw.getBalance(), "jetton balance");
}

async function cmdAirdropTestList() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const rows = [
    [0, TESTER, 1000n],
    [1, WALLETS.founder, 10n],
    [2, WALLETS.staking, 5n],
  ];
  const lines = ["leaf_index,wallet_address_raw,eligible_points,allocation_nano,allocation_tokens"];
  for (const [i, a, tokens] of rows) lines.push(`${i},${Address.parse(a).toRawString()},${tokens},${tokens * UNIT},${tokens}`);
  const file = snapshotPath();
  fs.writeFileSync(file, lines.join("\n") + "\n");
  console.log(`Test snapshot written: ${file}`);
  console.log("  0  Tester   1,000 tZESTC\n  1  Founder     10 tZESTC\n  2  Staking      5 tZESTC");
  console.log("Next: node zestc.js airdrop-deploy");
}

async function cmdAirdropDeploy(csvArg) {
  const c = client();
  const w = await loadWallet(false);
  const me = w.wallet.address;
  const minter = openMinter(c, me);
  const { entries, tree, airdrop, total } = await loadAirdrop(c, me, csvArg);
  console.log(`\nSnapshot: ${entries.length} entries, total ${fmt(total)} tZESTC`);
  console.log("Merkle root:", tree.rootHex);
  console.log("Airdrop contract:", airdrop.address.toString({ testOnly: true }));

  const airdropJw = await retry(() => minter.getWalletAddress(airdrop.address), "airdrop jetton wallet");
  const st = await retry(() => c.getContractState(airdrop.address), "airdrop state");
  let data = st.state === "active" ? await retry(() => airdrop.getContractData(), "airdrop data") : null;
  if (!data || !data.jettonWallet) {
    console.log("\n1/2 Deploying the airdrop contract...");
    await send(c, w, "airdrop deploy", (via) => airdrop.sendDeploy(via, airdropJw));
    await waitFor(async () => {
      const d = await airdrop.getContractData();
      return d.jettonWallet && d.jettonWallet.equals(airdropJw);
    }, "airdrop contract linked to its token wallet");
  } else {
    if (!data.jettonWallet.equals(airdropJw)) throw new Error("Airdrop is linked to an unexpected token wallet; stopping.");
    console.log("\n1/2 Airdrop contract already deployed");
  }

  const have = await jettonBalance(c, minter, airdrop.address);
  if (have >= total) console.log(`2/2 Already funded: ${fmt(have)} tZESTC`);
  else {
    const missing = total - have;
    console.log(`2/2 Funding the airdrop with ${fmt(missing)} tZESTC from the community pool...`);
    const myJw = c.open(JettonWallet.fromAddress(await retry(() => minter.getWalletAddress(me), "wallet address")));
    await send(c, w, "fund airdrop", (via) => myJw.sendTransfer(via, { amount: missing, to: airdrop.address, response: me }));
    await waitFor(async () => (await jettonBalance(c, minter, airdrop.address)) >= total, "airdrop funded");
  }
  console.log("\nAIRDROP READY. Claim the Tester's entry with: node zestc.js airdrop-claim 0");
  console.log("Explorer:", link(airdrop.address));
}

async function cmdAirdropClaim(indexArg, csvArg) {
  if (indexArg === undefined || !/^\d+$/.test(indexArg)) throw new Error("Usage: node zestc.js airdrop-claim <leaf_index> [csv]");
  const c = client();
  const w = await loadWallet(false);
  const me = w.wallet.address;
  const minter = openMinter(c, me);
  const { entries, tree, airdrop, helperCode } = await loadAirdrop(c, me, csvArg);
  const index = BigInt(indexArg);
  const entry = entries.find((e) => e.index === index);
  if (!entry) throw new Error(`No entry with leaf_index ${index} in the snapshot.`);
  const helper = c.open(AirdropHelper.fromConfig({ airdrop: airdrop.address, index, merkleRoot: tree.root }, helperCode));
  console.log(`\nClaiming entry ${index}: ${fmt(entry.amount)} tZESTC for ${show(entry.address)}`);
  if (await retry(() => helper.getClaimed(), "claimed?")) return console.log("Already claimed. Nothing to do (double claims are blocked).");

  const before = await jettonBalance(c, minter, entry.address);
  const hs = await retry(() => c.getContractState(helper.address), "helper state");
  if (hs.state !== "active") {
    console.log("1/2 Creating this entry's claim marker (pays the claim fee)...");
    await send(c, w, "claim marker", (via) => helper.sendDeploy(via, toNano("0.15")));
    await waitFor(async () => (await c.getContractState(helper.address)).state === "active", "claim marker active");
  }
  console.log("2/2 Sending the Merkle proof...");
  const proof = tree.dict.generateMerkleProof([index]);
  await retry(() => helper.sendClaim(BigInt(Date.now()), proof), "send proof");
  await waitFor(async () => await helper.getClaimed(), "claim recorded");
  await waitFor(async () => (await jettonBalance(c, minter, entry.address)) >= before + entry.amount, "tokens delivered");
  console.log(`\nCLAIMED: ${fmt(entry.amount)} tZESTC delivered to ${show(entry.address)}`);
  console.log("Explorer:", link(entry.address));
}

async function cmdAirdropStatus(csvArg) {
  const c = client();
  const w = await loadWallet(false);
  const me = w.wallet.address;
  const minter = openMinter(c, me);
  const { entries, tree, airdrop, helperCode, total } = await loadAirdrop(c, me, csvArg);
  const st = await retry(() => c.getContractState(airdrop.address), "airdrop state");
  console.log("\nAirdrop:", airdrop.address.toString({ testOnly: true }), st.state === "active" ? "" : "(not deployed)");
  console.log("Merkle root:", tree.rootHex, `| ${entries.length} entries | list total ${fmt(total)}`);
  if (st.state !== "active") return;
  console.log("Tokens left in the airdrop:", fmt(await jettonBalance(c, minter, airdrop.address)));
  for (const e of entries.slice(0, 20)) {
    const h = c.open(AirdropHelper.fromConfig({ airdrop: airdrop.address, index: e.index, merkleRoot: tree.root }, helperCode));
    const claimed = await retry(() => h.getClaimed(), "claimed?");
    console.log(`  #${e.index}  ${fmt(e.amount).padStart(12)}  ${claimed ? "CLAIMED  " : "unclaimed"}  ${show(e.address)}`);
  }
}

// ---------------------------------------------------------------- founder lock rehearsal

const LOCK_FILE = () => path.join(STATE_DIR, "testnet-lock.json");
const FOUNDER_AMOUNT = 1_000_000_000n * UNIT;

function lockConfig(create) {
  if (fs.existsSync(LOCK_FILE())) return JSON.parse(fs.readFileSync(LOCK_FILE(), "utf8"));
  if (!create) throw new Error("No lock yet. Run: node zestc.js lock-deploy");
  const startAt = Math.floor(Date.now() / 1000);
  const cfg = { owner: WALLETS.founder, startAt, unlockAt: Number(TEN_YEARS_FROM(BigInt(startAt))) };
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(LOCK_FILE(), JSON.stringify(cfg, null, 2));
  return cfg;
}

function openLock(c, cfg) {
  return c.open(FounderLock.fromConfig({ owner: Address.parse(cfg.owner), startAt: BigInt(cfg.startAt), unlockAt: BigInt(cfg.unlockAt) }));
}

const iso = (t) => new Date(Number(t) * 1000).toISOString().replace(".000Z", " UTC").replace("T", " ");

async function cmdLockDeploy() {
  const c = client();
  const w = await loadWallet(false);
  const me = w.wallet.address;
  const minter = openMinter(c, me);
  const cfg = lockConfig(true);
  const lock = openLock(c, cfg);
  console.log("\nFounder lock:", lock.address.toString({ testOnly: true }));
  console.log("  Owner (only one who can ever withdraw):", show(Address.parse(cfg.owner)));
  console.log("  Start: ", iso(cfg.startAt));
  console.log("  Unlock:", iso(cfg.unlockAt));

  const st = await retry(() => c.getContractState(lock.address), "lock state");
  if (st.state !== "active") {
    console.log("\n1/3 Creating the lock contract...");
    await send(c, w, "lock deploy", (via) => lock.sendDeploy(via, toNano("0.1")));
    await waitFor(async () => (await c.getContractState(lock.address)).state === "active", "lock active");
  } else console.log("\n1/3 Lock already created");

  const have = await jettonBalance(c, minter, lock.address);
  if (have >= FOUNDER_AMOUNT) console.log(`2/3 Already locked: ${fmt(have)} tZESTC`);
  else {
    console.log(`2/3 Moving ${fmt(FOUNDER_AMOUNT - have)} tZESTC into the lock...`);
    const myJw = c.open(JettonWallet.fromAddress(await retry(() => minter.getWalletAddress(me), "wallet address")));
    await send(c, w, "fund lock", (via) => myJw.sendTransfer(via, { amount: FOUNDER_AMOUNT - have, to: lock.address, response: me }));
    await waitFor(async () => (await jettonBalance(c, minter, lock.address)) >= FOUNDER_AMOUNT, "1B locked");
  }

  const lockJw = await retry(() => minter.getWalletAddress(lock.address), "lock token wallet");
  const jwTon = await tonBalance(c, lockJw);
  if (jwTon < toNano("0.04")) {
    console.log("3/3 Topping up the lock's token wallet for 10+ years of storage fees...");
    const lockJwC = c.open(JettonWallet.fromAddress(lockJw));
    await send(c, w, "top up", (via) => lockJwC.sendTopUp(via, toNano("0.05")));
  } else console.log("3/3 Token wallet already topped up");
  console.log("\nLOCK DONE. Check it with: node zestc.js lock-status");
  console.log("Explorer:", link(lock.address));
}

async function cmdLockStatus() {
  const c = client();
  const w = await loadWallet(false);
  const minter = openMinter(c, w.wallet.address);
  const cfg = lockConfig(false);
  const lock = openLock(c, cfg);
  const d = await retry(() => lock.getLockData(), "lock data");
  console.log("\nFounder lock:", lock.address.toString({ testOnly: true }));
  console.log("  Owner:   ", show(d.owner));
  console.log("  Start:   ", iso(d.startAt));
  console.log("  Unlock:  ", iso(d.unlockAt), d.unlocked ? "(UNLOCKED)" : `(${Math.floor(Number(d.secondsLeft) / 86400).toLocaleString()} days left)`);
  console.log("  Locked:  ", fmt(await jettonBalance(c, minter, lock.address)), "tZESTC");
  console.log("  Explorer:", link(lock.address));
}

async function cmdLockTryWithdraw() {
  const c = client();
  const w = await loadWallet(false);
  const minter = openMinter(c, w.wallet.address);
  const cfg = lockConfig(false);
  const lock = openLock(c, cfg);
  const before = await jettonBalance(c, minter, lock.address);
  const lockJw = await retry(() => minter.getWalletAddress(lock.address), "lock token wallet");
  console.log("\nTrying to take 1B out of the lock from a wallet that is NOT the owner, before the unlock date...");
  await send(c, w, "withdraw attempt", (via) => lock.sendWithdraw(via, { jettonWallet: lockJw, amount: before, destination: w.wallet.address }));
  await sleep(15000);
  const after = await jettonBalance(c, minter, lock.address);
  console.log(after === before ? `REFUSED as expected: the lock still holds ${fmt(after)} tZESTC.` : "WARNING: the balance changed!");
}

const cmds = {
  wallet: cmdWallet,
  status: cmdStatus,
  deploy: cmdDeploy,
  finalize: cmdFinalize,
  "airdrop-test-list": cmdAirdropTestList,
  "airdrop-deploy": cmdAirdropDeploy,
  "airdrop-claim": cmdAirdropClaim,
  "airdrop-status": cmdAirdropStatus,
  "lock-deploy": cmdLockDeploy,
  "lock-status": cmdLockStatus,
  "lock-try-withdraw": cmdLockTryWithdraw,
};
module.exports = { cmds, loadWallet };
if (require.main === module) {
  const cmd = cmds[process.argv[2]];
  if (!cmd) {
    console.log("Usage: node zestc.js " + Object.keys(cmds).join(" | ") + "   (testnet only)");
    process.exit(1);
  }
  cmd(...process.argv.slice(3)).catch((e) => {
    console.error("\nERROR:", e.message || e);
    process.exit(1);
  });
}
