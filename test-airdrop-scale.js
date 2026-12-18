// Scale test: a large airdrop list, a claim deep in the tree, and what a claim costs the user.
//   node test-airdrop-scale.js [entries]     (default 300000)
"use strict";
const assert = require("node:assert/strict");
const { Blockchain } = require("@ton/sandbox");
const { beginCell, Dictionary, toNano, fromNano } = require("@ton/core");
const { Minter, JettonWallet, loadCode, TOTAL_SUPPLY, UNIT } = require("./zestc-core");
const { buildTree, loadAirdropCode, Airdrop, AirdropHelper } = require("./airdrop-core");

(async () => {
  const N = Number(process.argv[2] || 300000);
  const chain = await Blockchain.create();
  const { minterCode, walletRawCode, walletLibCode } = loadCode();
  const libs = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
  libs.set(BigInt("0x" + walletRawCode.hash().toString("hex")), walletRawCode);
  chain.libs = beginCell().storeDictDirect(libs).endCell();
  const deployer = await chain.treasury("deployer");
  const claimer = await chain.treasury("claimer");
  const minter = chain.openContract(Minter.fromConfig({ admin: deployer.address, walletCode: walletLibCode, contentUri: "x" }, minterCode));
  await minter.sendDeploy(deployer.getSender(), toNano("0.1"));
  await minter.sendMint(deployer.getSender(), deployer.address, TOTAL_SUPPLY, deployer.address);

  const t0 = Date.now();
  const filler = (await chain.treasury("filler")).address;
  const target = N - 7;
  const entries = Array.from({ length: N }, (_, i) => ({ address: i === target ? claimer.address : filler, amount: BigInt(1 + (i % 1000)) * UNIT }));
  const tree = buildTree(entries);
  const proof = tree.dict.generateMerkleProof([BigInt(target)]);
  console.log(`tree of ${N.toLocaleString()} entries built in ${((Date.now() - t0) / 1000).toFixed(1)}s; proof BOC ${proof.toBoc().length} bytes`);

  const { airdropCode, helperCode } = loadAirdropCode();
  const airdrop = chain.openContract(Airdrop.fromConfig({ merkleRoot: tree.root, helperCode, admin: deployer.address }, airdropCode));
  await airdrop.sendDeploy(deployer.getSender(), await minter.getWalletAddress(airdrop.address));
  const djw = chain.openContract(JettonWallet.fromAddress(await minter.getWalletAddress(deployer.address)));
  await djw.sendTransfer(deployer.getSender(), { amount: 6_000_000_000n * UNIT, to: airdrop.address, response: deployer.address });

  const helper = chain.openContract(AirdropHelper.fromConfig({ airdrop: airdrop.address, index: BigInt(target), merkleRoot: tree.root }, helperCode));
  const before = (await chain.getContract(claimer.address)).balance;
  await helper.sendDeploy(claimer.getSender(), toNano("0.15"));
  const res = await helper.sendClaim(0n, proof);
  const ext = res.transactions.find((t) => t.inMessage?.info.type === "external-in");
  const gas = ext.description.computePhase.gasUsed;
  const after = (await chain.getContract(claimer.address)).balance;
  const got = await chain.openContract(JettonWallet.fromAddress(await minter.getWalletAddress(claimer.address))).getBalance();
  assert.equal(got, entries[target].amount);
  console.log(`claim OK at index ${target.toLocaleString()}: helper used ${gas} gas on the external message (free limit before accept: 10,000)`);
  console.log(`claimer paid ${fromNano(before - after)} TON net (sent 0.15, excess refunded)`);
  assert.ok(gas < 10000n, "helper must stay under the external gas credit");
  console.log("SCALE TEST PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
