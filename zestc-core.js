// ZestCoin ($ZESTC) token operations, shared by the CLI (zestc.js) and the emulator test.
// Contracts: official TON Jetton 2.0 (github.com/ton-blockchain/jetton-contract, branch jetton-2.0,
// commit f2fb1fb). The compiled files in ./contracts were rebuilt from that source and match it exactly.
"use strict";
const { Address, beginCell, Cell, contractAddress, SendMode, toNano } = require("@ton/core");

const DECIMALS = 9n;
const UNIT = 10n ** DECIMALS;
const TOTAL_SUPPLY = 10_000_000_000n * UNIT;

const Op = {
  transfer: 0xf8a7ea5,
  internal_transfer: 0x178d4519,
  mint: 0x642b7d07,
  drop_admin: 0x7431f221,
  top_up: 0xd372158c,
};

function loadCode() {
  const minter = require("./contracts/JettonMinter.compiled.json");
  const wallet = require("./contracts/JettonWallet.compiled.json");
  return {
    minterCode: Cell.fromBoc(Buffer.from(minter.hex, "hex"))[0],
    walletRawCode: Cell.fromBoc(Buffer.from(wallet.hex, "hex"))[0],
    // The minter stores the wallet code as a library cell; TON Core has published that library.
    walletLibCode: Cell.fromBoc(Buffer.from(wallet.libraryBoc, "hex"))[0],
  };
}

class Minter {
  constructor(address, init) {
    this.address = address;
    this.init = init;
  }
  static fromConfig({ admin, walletCode, contentUri }, code) {
    const content = beginCell().storeStringRefTail(contentUri).endCell();
    const data = beginCell()
      .storeCoins(0)
      .storeAddress(admin)
      .storeAddress(null)
      .storeRef(walletCode)
      .storeRef(content)
      .endCell();
    const init = { code, data };
    return new Minter(contractAddress(0, init), init);
  }
  static fromAddress(address) {
    return new Minter(address);
  }
  async sendDeploy(provider, via, value) {
    await provider.internal(via, {
      value,
      sendMode: SendMode.PAY_GAS_SEPARATELY,
      body: beginCell().storeUint(Op.top_up, 32).storeUint(0, 64).endCell(),
    });
  }
  async sendMint(provider, via, to, amount, response) {
    const forwardTon = 1n; // 1 nanoTON: the recipient wallet gets a transfer notification
    const totalTon = toNano("0.1");
    const internal = beginCell()
      .storeUint(Op.internal_transfer, 32)
      .storeUint(0, 64)
      .storeCoins(amount)
      .storeAddress(null)
      .storeAddress(response)
      .storeCoins(forwardTon)
      .storeMaybeRef(null)
      .endCell();
    const body = beginCell()
      .storeUint(Op.mint, 32)
      .storeUint(0, 64)
      .storeAddress(to)
      .storeCoins(totalTon)
      .storeRef(internal)
      .endCell();
    await provider.internal(via, { sendMode: SendMode.PAY_GAS_SEPARATELY, body, value: totalTon + toNano("0.05") });
  }
  async sendDropAdmin(provider, via) {
    await provider.internal(via, {
      sendMode: SendMode.PAY_GAS_SEPARATELY,
      body: beginCell().storeUint(Op.drop_admin, 32).storeUint(0, 64).endCell(),
      value: toNano("0.05"),
    });
  }
  async getJettonData(provider) {
    const { stack } = await provider.get("get_jetton_data", []);
    return {
      totalSupply: stack.readBigNumber(),
      mintable: stack.readBoolean(),
      admin: stack.readAddressOpt(),
      content: stack.readCell(),
      walletCode: stack.readCell(),
    };
  }
  async getWalletAddress(provider, owner) {
    const { stack } = await provider.get("get_wallet_address", [
      { type: "slice", cell: beginCell().storeAddress(owner).endCell() },
    ]);
    return stack.readAddress();
  }
}

class JettonWallet {
  constructor(address) {
    this.address = address;
  }
  static fromAddress(address) {
    return new JettonWallet(address);
  }
  async sendTransfer(provider, via, { amount, to, response }) {
    const body = beginCell()
      .storeUint(Op.transfer, 32)
      .storeUint(0, 64)
      .storeCoins(amount)
      .storeAddress(to)
      .storeAddress(response)
      .storeMaybeRef(null)
      .storeCoins(1n) // 1 nanoTON forward: recipient's wallet app shows the incoming transfer
      .storeBit(false)
      .endCell();
    await provider.internal(via, { sendMode: SendMode.PAY_GAS_SEPARATELY, body, value: toNano("0.1") });
  }
  /** Adds TON to this token wallet for storage fees (op top_up; anyone may send it). */
  async sendTopUp(provider, via, value = toNano("0.05")) {
    const body = beginCell().storeUint(0xd372158c, 32).storeUint(0, 64).endCell();
    await provider.internal(via, { value, sendMode: SendMode.PAY_GAS_SEPARATELY, body });
  }
  async getBalance(provider) {
    const state = await provider.getState();
    if (state.state.type !== "active") return 0n;
    const { stack } = await provider.get("get_wallet_data", []);
    return stack.readBigNumber();
  }
}

/** Planned allocations moved out of the deployer wallet. The 6B community pool stays with the deployer. */
function allocationPlan(wallets) {
  return [
    { name: "Liquidity", owner: Address.parse(wallets.liquidity), amount: 2_000_000_000n * UNIT },
    { name: "Founder", owner: Address.parse(wallets.founder), amount: 1_000_000_000n * UNIT },
    { name: "Staking", owner: Address.parse(wallets.staking), amount: 1_000_000_000n * UNIT },
  ];
}

function fmt(nano) {
  const whole = nano / UNIT;
  const frac = nano % UNIT;
  return whole.toLocaleString("en-US") + (frac ? "." + frac.toString().padStart(9, "0").replace(/0+$/, "") : "");
}

module.exports = { Minter, JettonWallet, loadCode, allocationPlan, fmt, TOTAL_SUPPLY, UNIT };
