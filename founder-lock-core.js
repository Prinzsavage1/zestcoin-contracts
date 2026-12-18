// ZestCoin founder lock: wrapper for contracts/founder-lock/founder_lock.fc
"use strict";
const { beginCell, Cell, contractAddress, SendMode, toNano } = require("@ton/core");

const Op = { withdraw: 0x5a3e000f, top_up: 0xd372158c };
const TEN_YEARS_FROM = (start) => {
  // "10 full years" on the calendar: same UTC month/day/time, 10 years later
  const d = new Date(Number(start) * 1000);
  d.setUTCFullYear(d.getUTCFullYear() + 10);
  return BigInt(Math.floor(d.getTime() / 1000));
};

function loadLockCode() {
  const j = require("./contracts/FounderLock.compiled.json");
  return Cell.fromBoc(Buffer.from(j.hex, "hex"))[0];
}

class FounderLock {
  constructor(address, init) {
    this.address = address;
    this.init = init;
  }
  static fromConfig({ owner, startAt, unlockAt }, code = loadLockCode()) {
    if (BigInt(unlockAt) <= BigInt(startAt)) throw new Error("unlockAt must be after startAt");
    const data = beginCell().storeAddress(owner).storeUint(startAt, 64).storeUint(unlockAt, 64).endCell();
    const init = { code, data };
    return new FounderLock(contractAddress(0, init), init);
  }
  static fromAddress(address) {
    return new FounderLock(address);
  }
  /** Deploys the lock and leaves TON in it for 10+ years of storage fees. */
  async sendDeploy(provider, via, value = toNano("0.1")) {
    await provider.internal(via, { value, sendMode: SendMode.PAY_GAS_SEPARATELY, body: beginCell().endCell() });
  }
  /** Owner only, after unlock_at. `jettonWallet` is the lock's own jetton wallet. */
  async sendWithdraw(provider, via, { jettonWallet, amount, destination, value = toNano("0.1") }) {
    const body = beginCell()
      .storeUint(Op.withdraw, 32)
      .storeUint(0, 64)
      .storeAddress(jettonWallet)
      .storeCoins(amount)
      .storeAddress(destination)
      .endCell();
    await provider.internal(via, { value, sendMode: SendMode.PAY_GAS_SEPARATELY, body });
  }
  async getLockData(provider) {
    const { stack } = await provider.get("get_lock_data", []);
    return {
      owner: stack.readAddress(),
      startAt: stack.readBigNumber(),
      unlockAt: stack.readBigNumber(),
      unlocked: stack.readBoolean(),
      secondsLeft: stack.readBigNumber(),
    };
  }
}

/** Body for topping up any Jetton 2.0 wallet with TON for storage fees (anyone may send it). */
function jettonWalletTopUpBody() {
  return beginCell().storeUint(Op.top_up, 32).storeUint(0, 64).endCell();
}

module.exports = { FounderLock, loadLockCode, jettonWalletTopUpBody, TEN_YEARS_FROM };
