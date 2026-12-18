// Emulator test: the audited airdrop contracts with the real ZESTC Jetton 2.0 contracts.
"use strict";
const assert = require("node:assert/strict");
const { Blockchain } = require("@ton/sandbox");
const { beginCell, Dictionary, toNano } = require("@ton/core");
const { Minter, JettonWallet, loadCode, TOTAL_SUPPLY, UNIT } = require("./zestc-core");
const { buildTree, loadAirdropCode, Airdrop, AirdropHelper } = require("./airdrop-core");

async function setup(variant) {
  const chain = await Blockchain.create();
  const { minterCode, walletRawCode, walletLibCode } = loadCode();
  const libs = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
  libs.set(BigInt("0x" + walletRawCode.hash().toString("hex")), walletRawCode);
  chain.libs = beginCell().storeDictDirect(libs).endCell();
  const deployer = await chain.treasury("deployer");
  const minter = chain.openContract(Minter.fromConfig({ admin: deployer.address, walletCode: walletLibCode, contentUri: "x" }, minterCode));
  await minter.sendDeploy(deployer.getSender(), toNano("0.1"));
  await minter.sendMint(deployer.getSender(), deployer.address, TOTAL_SUPPLY, deployer.address);
  const users = {};
  for (const n of ["alice", "bob", "carol", "mallory"]) users[n] = await chain.treasury(n);
  const entries = [
    { address: users.alice.address, amount: 1000n * UNIT },
    { address: users.bob.address, amount: 250n * UNIT },
    { address: users.carol.address, amount: 5n * UNIT },
  ];
  const tree = buildTree(entries);
  const { airdropCode, helperCode } = loadAirdropCode(variant);
  const airdrop = chain.openContract(Airdrop.fromConfig({ merkleRoot: tree.root, helperCode, admin: deployer.address }, airdropCode));
  const airdropJw = await minter.getWalletAddress(airdrop.address);
  const bal = async (owner) => chain.openContract(JettonWallet.fromAddress(await minter.getWalletAddress(owner))).getBalance();
  return { chain, deployer, minter, users, entries, tree, airdrop, airdropJw, helperCode, bal, variant };
}

async function claim(ctx, index, proof, payer) {
  const helper = ctx.chain.openContract(
    AirdropHelper.fromConfig(
      ctx.variant === "upstream"
        ? { airdrop: ctx.airdrop.address, index: BigInt(index), proofHash: proof.hash() }
        : { airdrop: ctx.airdrop.address, index: BigInt(index), merkleRoot: ctx.tree.root },
      ctx.helperCode,
    ),
  );
  await helper.sendDeploy(payer.getSender());
  try {
    await helper.sendClaim(0n, proof);
    return { helper, accepted: true };
  } catch (e) {
    return { helper, accepted: false, error: String(e.message || e).slice(0, 80) };
  }
}

let results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(["PASS", name]);
  } catch (e) {
    results.push(["FAIL", name + " :: " + (e.message || e)]);
  }
}

async function suite(variant) {
  results = [];
  const ctx = await setup(variant);
  const { deployer, users, entries, tree, airdrop, airdropJw, bal } = ctx;

  await check("attacker cannot call deploy before the admin (front-run)", async () => {
    await airdrop.sendDeploy(users.mallory.getSender(), users.mallory.address); // also deploys the contract
    const d = await airdrop.getContractData();
    assert.equal(d.jettonWallet, null);
  });

  await check("admin deploy sets the airdrop's jetton wallet once", async () => {
    await airdrop.sendDeploy(deployer.getSender(), airdropJw);
    assert.ok((await airdrop.getContractData()).jettonWallet.equals(airdropJw));
    await airdrop.sendDeploy(deployer.getSender(), users.mallory.address);
    assert.ok((await airdrop.getContractData()).jettonWallet.equals(airdropJw), "second deploy must not change it");
  });

  // Fund the airdrop with exactly the total of the list
  const total = entries.reduce((s, e) => s + e.amount, 0n);
  const deployerJw = ctx.chain.openContract(JettonWallet.fromAddress(await ctx.minter.getWalletAddress(deployer.address)));
  // Over-fund 100x so a double claim cannot be hidden by the airdrop simply running out of tokens
  await deployerJw.sendTransfer(deployer.getSender(), { amount: total * 100n, to: airdrop.address, response: deployer.address });
  assert.equal(await bal(airdrop.address), total * 100n);

  await check("valid claim pays the listed amount to the listed address", async () => {
    const r = await claim(ctx, 0, tree.dict.generateMerkleProof([0n]), users.alice);
    assert.ok(r.accepted, r.error);
    assert.equal(await bal(users.alice.address), entries[0].amount);
  });

  await check("same helper cannot claim twice", async () => {
    const r = await claim(ctx, 0, tree.dict.generateMerkleProof([0n]), users.alice);
    assert.equal(await bal(users.alice.address), entries[0].amount);
  });

  await check("a DIFFERENT valid proof for the same index cannot claim again", async () => {
    const r = await claim(ctx, 0, tree.dict.generateMerkleProof([0n, 1n]), users.alice);
    assert.equal(await bal(users.alice.address), entries[0].amount, `alice got paid twice (helper accepted=${r.accepted})`);
  });

  await check("claim triggered by someone else still pays the listed owner", async () => {
    const r = await claim(ctx, 1, tree.dict.generateMerkleProof([1n]), users.mallory);
    assert.ok(r.accepted, r.error);
    assert.equal(await bal(users.bob.address), entries[1].amount);
    assert.equal(await bal(users.mallory.address), 0n);
  });

  await check("a fake proof sent first cannot burn a real claim", async () => {
    const fake = buildTree([{ address: users.mallory.address, amount: 5n * UNIT }, { address: users.mallory.address, amount: 1n }, { address: users.mallory.address, amount: 2n }]);
    // mallory front-runs carol: deploys carol's helper and sends it a proof from another tree
    await claim(ctx, 2, fake.dict.generateMerkleProof([2n]), users.mallory);
    const r = await claim(ctx, 2, tree.dict.generateMerkleProof([2n]), users.carol);
    assert.equal(await bal(users.carol.address), entries[2].amount, `carol could not claim after a fake proof (accepted=${r.accepted})`);
  });

  await check("proof from a different tree pays nothing", async () => {
    const fake = buildTree([{ address: users.mallory.address, amount: 999n * UNIT }]);
    await claim(ctx, 0, fake.dict.generateMerkleProof([0n]), users.mallory);
    assert.equal(await bal(users.mallory.address), 0n);
  });

  await check("airdrop paid out exactly the list total, no more", async () => {
    assert.equal(await bal(airdrop.address), total * 100n - total);
  });
  return results;
}

(async () => {
  const fixed = await suite("fixed");
  console.log("== ZestCoin (fixed) contracts");
  for (const [s, n] of fixed) console.log(" ", s, n);
  const up = await suite("upstream");
  console.log("== Upstream (unpatched) contracts: regression check");
  for (const [s, n] of up) console.log(" ", s, n);
  const fixedOk = fixed.every((r) => r[0] === "PASS");
  const upstreamShowsBug = up.some((r) => r[0] === "FAIL" && r[1].startsWith("a DIFFERENT valid proof"));
  console.log(upstreamShowsBug ? "Upstream double-claim bug reproduced (expected)." : "WARNING: upstream bug NOT reproduced");
  console.log(fixedOk && upstreamShowsBug ? "ALL AIRDROP TESTS PASSED" : "AIRDROP TESTS FAILED");
  process.exit(fixedOk && upstreamShowsBug ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
