// Emulator test of the prover service logic, end to end, as the mini app will use it.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Blockchain } = require("@ton/sandbox");
const { Address, beginCell, Cell, Dictionary, loadStateInit, toNano } = require("@ton/core");
const { Minter, JettonWallet, loadCode, TOTAL_SUPPLY, UNIT } = require("./zestc-core");
const { loadAirdropCode, Airdrop } = require("./airdrop-core");
const { Prover } = require("./prover-core");
const { SnapshotTree } = require("./airdrop-tree");

(async () => {
  const chain = await Blockchain.create();
  const { minterCode, walletRawCode, walletLibCode } = loadCode();
  const libs = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
  libs.set(BigInt("0x" + walletRawCode.hash().toString("hex")), walletRawCode);
  chain.libs = beginCell().storeDictDirect(libs).endCell();
  const deployer = await chain.treasury("deployer");
  const alice = await chain.treasury("alice");
  const bob = await chain.treasury("bob");
  const payer = await chain.treasury("payer");
  const minter = chain.openContract(Minter.fromConfig({ admin: deployer.address, walletCode: walletLibCode, contentUri: "x" }, minterCode));
  await minter.sendDeploy(deployer.getSender(), toNano("0.1"));
  await minter.sendMint(deployer.getSender(), deployer.address, TOTAL_SUPPLY, deployer.address);
  const bal = async (o) => chain.openContract(JettonWallet.fromAddress(await minter.getWalletAddress(o))).getBalance();

  // Snapshot CSV exactly as the backend writes it (zero allocations are skipped)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prover-"));
  const csv = [
    "leaf_index,wallet_address_raw,eligible_points,allocation_nano,allocation_tokens",
    `0,${alice.address.toRawString()},100,${400n * UNIT},400`,
    `1,${bob.address.toRawString()},0,0,0`,
    `2,${bob.address.toRawString()},50,${200n * UNIT},200`,
  ].join("\n");
  // Row 1 has a zero allocation, so it is skipped (no claim possible for it).
  const csvOk = csv;
  fs.writeFileSync(path.join(dir, "snapshot-7.csv"), csvOk);
  assert.throws(
    () => require("./airdrop-core").parseSnapshotCsv(csv + `\n3,${bob.address.toRawString()},1,1,0`),
    /duplicate wallet/,
  );

  const client = () => ({
    open: (c) => chain.openContract(c),
    getContractState: async (a) => ({ state: (await chain.getContract(a)).accountState?.type === "active" ? "active" : "uninitialized" }),
  });
  const prover = new Prover({ snapshotDir: dir, cacheDir: path.join(dir, "cache"), client, network: "mainnet" });
  const built = prover.build(7);
  assert.equal(built.entries, 2);
  assert.equal(built.total_nano, (600n * UNIT).toString());

  // Admin deploys + funds the airdrop for this root (what the launch page will do)
  const root = BigInt(built.merkle_root);
  const { airdropCode, helperCode } = loadAirdropCode();
  const airdrop = chain.openContract(Airdrop.fromConfig({ merkleRoot: root, helperCode, admin: deployer.address }, airdropCode));
  await assert.rejects(prover.claimInfo({ snapshot_id: 7, index: 0, airdrop: airdrop.address.toString() }), /not deployed/);
  await airdrop.sendDeploy(deployer.getSender(), await minter.getWalletAddress(airdrop.address));
  const djw = chain.openContract(JettonWallet.fromAddress(await minter.getWalletAddress(deployer.address)));
  await djw.sendTransfer(deployer.getSender(), { amount: 600n * UNIT, to: airdrop.address, response: deployer.address });

  // Mini app flow for alice
  const info = await prover.claimInfo({ snapshot_id: 7, index: 0, airdrop: airdrop.address.toString() });
  assert.equal(info.claimed, false);
  assert.equal(info.marker_created, false);
  assert.equal(info.recipient_raw, alice.address.toRawString());
  assert.equal((await prover.claimSubmit({ snapshot_id: 7, index: 0, airdrop: airdrop.address.toString() })).status, "waiting_for_marker");
  // The user's wallet (here: someone else paying) sends exactly what TON Connect would send
  await payer.send({
    to: Address.parse(info.helper_address),
    value: BigInt(info.fee_nano),
    init: loadStateInit(Cell.fromBase64(info.state_init).beginParse()),
    bounce: false,
  });
  assert.equal((await prover.claimSubmit({ snapshot_id: 7, index: 0, airdrop: airdrop.address.toString() })).status, "submitted");
  assert.equal(await bal(alice.address), 400n * UNIT);
  assert.equal((await prover.claimSubmit({ snapshot_id: 7, index: 0, airdrop: airdrop.address.toString() })).status, "claimed");
  assert.equal((await prover.claimInfo({ snapshot_id: 7, index: 0, airdrop: airdrop.address.toString() })).claimed, true);
  assert.equal(await bal(payer.address), 0n, "payer never receives tokens");
  console.log("PASS claim via prover pays the listed wallet; status moves waiting -> submitted -> claimed");

  // A fresh prover (restart) reloads from the cached dictionary and still serves correct proofs
  const p2 = new Prover({ snapshotDir: dir, cacheDir: path.join(dir, "cache"), client, network: "mainnet" });
  const pr = p2.proof(7, 2);
  assert.equal(pr.merkle_root, built.merkle_root);
  assert.equal(Cell.fromBase64(pr.proof_boc).hash().toString("hex"), new SnapshotTree(require("./airdrop-core").parseSnapshotCsv(csvOk)).proof(2n).hash().toString("hex"));
  const info2 = await p2.claimInfo({ snapshot_id: 7, index: 2, airdrop: airdrop.address.toString() });
  await bob.send({ to: Address.parse(info2.helper_address), value: BigInt(info2.fee_nano), init: loadStateInit(Cell.fromBase64(info2.state_init).beginParse()), bounce: false });
  await p2.claimSubmit({ snapshot_id: 7, index: 2, airdrop: airdrop.address.toString() });
  assert.equal(await bal(bob.address), 200n * UNIT);
  console.log("PASS restart reloads the cached tree; second claim works");

  // Wrong inputs
  assert.throws(() => p2.proof(7, 1), /not in the snapshot/);
  assert.throws(() => p2.proof("../etc", 0), /Invalid snapshot id/);
  await assert.rejects(p2.claimInfo({ snapshot_id: 7, index: 0, airdrop: "nonsense" }), /Invalid airdrop/);
  const other = chain.openContract(Airdrop.fromConfig({ merkleRoot: 123n, helperCode, admin: deployer.address }, airdropCode));
  await other.sendDeploy(deployer.getSender(), await minter.getWalletAddress(other.address));
  await assert.rejects(p2.claimInfo({ snapshot_id: 7, index: 0, airdrop: other.address.toString() }), /does not match this snapshot/);
  console.log("PASS bad index, path tricks, bad address and a wrong airdrop contract are refused");
  console.log("PROVER TESTS PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
