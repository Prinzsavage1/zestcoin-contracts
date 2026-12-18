// Runs the full ZestCoin token flow in a local TON emulator (@ton/sandbox): deploy, mint 10B,
// move the 2B/1B/1B allocations, drop admin, and check that nobody can mint afterwards.
"use strict";
const assert = require("node:assert/strict");
const { Blockchain } = require("@ton/sandbox");
const { Dictionary, toNano } = require("@ton/core");
const { Minter, JettonWallet, loadCode, allocationPlan, fmt, TOTAL_SUPPLY, UNIT } = require("./zestc-core");

const WALLETS = {
  liquidity: "UQA6PkhwaQpCPm8b6eX3GdBhyMGUecRRSWAjt2oX-kpwZwHb",
  founder: "UQDAm06Z7oZkszsjEDh8dKSqAUrpdNY-qa5CR9rKy9ycEpBN",
  staking: "UQAGsDDnWmW4RIBwBU1nKgC_WXqiTRlYg59rQqUQYer-JlJD",
};

(async () => {
  const chain = await Blockchain.create();
  const { minterCode, walletRawCode, walletLibCode } = loadCode();
  const libs = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
  libs.set(BigInt("0x" + walletRawCode.hash().toString("hex")), walletRawCode);
  chain.libs = beginLibs(libs);

  const deployer = await chain.treasury("deployer");
  const minter = chain.openContract(
    Minter.fromConfig({ admin: deployer.address, walletCode: walletLibCode, contentUri: "https://getzestcoin.com/jetton/zestc-testnet.json" }, minterCode),
  );

  let r = await minter.sendDeploy(deployer.getSender(), toNano("0.1"));
  assert.equal((await chain.getContract(minter.address)).accountState.type, "active", "minter deployed");

  await minter.sendMint(deployer.getSender(), deployer.address, TOTAL_SUPPLY, deployer.address);
  let data = await minter.getJettonData();
  assert.equal(data.totalSupply, TOTAL_SUPPLY);
  const deployerJw = chain.openContract(JettonWallet.fromAddress(await minter.getWalletAddress(deployer.address)));
  assert.equal(await deployerJw.getBalance(), TOTAL_SUPPLY);
  console.log("minted", fmt(TOTAL_SUPPLY), "to deployer");

  for (const a of allocationPlan(WALLETS)) {
    await deployerJw.sendTransfer(deployer.getSender(), { amount: a.amount, to: a.owner, response: deployer.address });
    const jw = chain.openContract(JettonWallet.fromAddress(await minter.getWalletAddress(a.owner)));
    assert.equal(await jw.getBalance(), a.amount, a.name);
    console.log("moved", fmt(a.amount), "to", a.name);
  }
  assert.equal(await deployerJw.getBalance(), 6_000_000_000n * UNIT, "6B community pool stays with deployer");
  console.log("deployer keeps", fmt(await deployerJw.getBalance()), "(community pool)");

  await minter.sendDropAdmin(deployer.getSender());
  data = await minter.getJettonData();
  assert.equal(data.admin, null, "admin dropped");

  r = await minter.sendMint(deployer.getSender(), deployer.address, 1n * UNIT, deployer.address);
  data = await minter.getJettonData();
  assert.equal(data.totalSupply, TOTAL_SUPPLY, "no minting after admin is dropped");
  console.log("admin dropped; a later mint attempt was rejected; supply stays", fmt(data.totalSupply));
  console.log("EMULATOR TEST PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

function beginLibs(d) {
  const { beginCell } = require("@ton/core");
  return beginCell().storeDictDirect(d).endCell();
}
