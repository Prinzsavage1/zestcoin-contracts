// Emulator test: the ZestCoin founder lock with the real ZESTC Jetton 2.0 contracts.
"use strict";
const assert = require("node:assert/strict");
const { Blockchain } = require("@ton/sandbox");
const { beginCell, Dictionary, toNano, fromNano } = require("@ton/core");
const { Minter, JettonWallet, loadCode, TOTAL_SUPPLY, UNIT } = require("./zestc-core");
const { FounderLock, jettonWalletTopUpBody, TEN_YEARS_FROM } = require("./founder-lock-core");

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(["PASS", name]);
  } catch (e) {
    results.push(["FAIL", `${name} :: ${e.message || e}`]);
  }
}

(async () => {
  const chain = await Blockchain.create();
  const START = 1798761600; // 2027-01-01T00:00:00Z
  chain.now = START;
  const { minterCode, walletRawCode, walletLibCode } = loadCode();
  const libs = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
  libs.set(BigInt("0x" + walletRawCode.hash().toString("hex")), walletRawCode);
  chain.libs = beginCell().storeDictDirect(libs).endCell();
  const admin = await chain.treasury("admin");
  const founder = await chain.treasury("founder");
  const mallory = await chain.treasury("mallory");
  const minter = chain.openContract(Minter.fromConfig({ admin: admin.address, walletCode: walletLibCode, contentUri: "x" }, minterCode));
  await minter.sendDeploy(admin.getSender(), toNano("0.1"));
  await minter.sendMint(admin.getSender(), admin.address, TOTAL_SUPPLY, admin.address);
  const jw = async (owner) => chain.openContract(JettonWallet.fromAddress(await minter.getWalletAddress(owner)));
  const bal = async (owner) => (await jw(owner)).getBalance();
  const ONE_B = 1_000_000_000n * UNIT;

  const UNLOCK = TEN_YEARS_FROM(BigInt(START));
  assert.equal(new Date(Number(UNLOCK) * 1000).toISOString(), "2037-01-01T00:00:00.000Z");
  const lock = chain.openContract(FounderLock.fromConfig({ owner: founder.address, startAt: BigInt(START), unlockAt: UNLOCK }));
  const lockJwAddr = await minter.getWalletAddress(lock.address);

  await check("deploy: lock is active and reports owner, start and unlock dates", async () => {
    await lock.sendDeploy(admin.getSender(), toNano("0.1"));
    const d = await lock.getLockData();
    assert.ok(d.owner.equals(founder.address));
    assert.equal(d.startAt, BigInt(START));
    assert.equal(d.unlockAt, UNLOCK);
    assert.equal(d.unlocked, false);
    assert.ok(d.secondsLeft > 0n);
  });

  await check("1,000,000,000 ZESTC sent straight from the admin land in the lock", async () => {
    const r = await (await jw(admin.address)).sendTransfer(admin.getSender(), { amount: ONE_B, to: lock.address, response: admin.address });
    assert.equal(await bal(lock.address), ONE_B);
    const toLock = r.transactions.find((t) => t.inMessage?.info.dest?.equals?.(lock.address));
    assert.ok(toLock && toLock.description.computePhase.success !== false, "transfer notification accepted");
    // Top up the lock's token wallet for storage (anyone can do this)
    await admin.send({ to: lockJwAddr, value: toNano("0.05"), body: jettonWalletTopUpBody() });
  });

  await check("founder CANNOT withdraw before the unlock date", async () => {
    chain.now = Number(UNLOCK) - 1;
    await lock.sendWithdraw(founder.getSender(), { jettonWallet: lockJwAddr, amount: 1n, destination: founder.address });
    assert.equal(await bal(lock.address), ONE_B);
    assert.equal(await bal(founder.address), 0n);
  });

  await check("anyone else CANNOT withdraw, even after the unlock date", async () => {
    chain.now = Number(UNLOCK) + 10;
    await lock.sendWithdraw(mallory.getSender(), { jettonWallet: lockJwAddr, amount: ONE_B, destination: mallory.address });
    await lock.sendWithdraw(admin.getSender(), { jettonWallet: lockJwAddr, amount: ONE_B, destination: admin.address });
    assert.equal(await bal(lock.address), ONE_B);
    assert.equal(await bal(mallory.address), 0n);
  });

  await check("nobody can move the tokens by writing to the lock's token wallet directly", async () => {
    const lockJw = await jw(lock.address);
    await lockJw.sendTransfer(mallory.getSender(), { amount: ONE_B, to: mallory.address, response: mallory.address });
    await lockJw.sendTransfer(founder.getSender(), { amount: ONE_B, to: founder.address, response: founder.address });
    assert.equal(await bal(lock.address), ONE_B);
  });

  await check("unknown requests are rejected and the lock data never changes", async () => {
    await mallory.send({ to: lock.address, value: toNano("0.05"), body: beginCell().storeUint(0x12345678, 32).storeUint(0, 64).endCell() });
    const d = await lock.getLockData();
    assert.ok(d.owner.equals(founder.address));
    assert.equal(d.unlockAt, UNLOCK);
  });

  await check("a wrong token-wallet address in a withdrawal moves nothing", async () => {
    await lock.sendWithdraw(founder.getSender(), { jettonWallet: mallory.address, amount: ONE_B, destination: founder.address });
    assert.equal(await bal(lock.address), ONE_B);
  });

  await check("withdrawal with too little TON for fees is refused", async () => {
    await lock.sendWithdraw(founder.getSender(), { jettonWallet: lockJwAddr, amount: 1n, destination: founder.address, value: toNano("0.01") });
    assert.equal(await bal(lock.address), ONE_B);
  });

  await check("after 10 years of storage fees the founder withdraws part, then the rest", async () => {
    chain.now = Number(UNLOCK) + 60;
    const d = await lock.getLockData();
    assert.equal(d.unlocked, true);
    assert.equal(d.secondsLeft, 0n);
    await lock.sendWithdraw(founder.getSender(), { jettonWallet: lockJwAddr, amount: 100_000_000n * UNIT, destination: founder.address });
    assert.equal(await bal(founder.address), 100_000_000n * UNIT);
    await lock.sendWithdraw(founder.getSender(), { jettonWallet: lockJwAddr, amount: 900_000_000n * UNIT, destination: founder.address });
    assert.equal(await bal(founder.address), ONE_B);
    assert.equal(await bal(lock.address), 0n);
    const lockState = await chain.getContract(lock.address);
    const jwState = await chain.getContract(lockJwAddr);
    console.log(`  after 10 years: lock TON left ${fromNano(lockState.balance)}, lock token wallet TON left ${fromNano(jwState.balance)}`);
    assert.equal(lockState.accountState.type, "active");
    assert.equal(jwState.accountState.type, "active");
  });

  for (const [s, n] of results) console.log(s, n);
  const failed = results.filter((r) => r[0] === "FAIL").length;
  console.log(failed ? `${failed} FAILED` : "FOUNDER LOCK TESTS PASSED");
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
