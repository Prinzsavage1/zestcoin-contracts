// ZestCoin airdrop: Merkle tree helpers and contract wrappers for the audited airdrop contracts
// (contracts/airdrop-src, from cumberlandlabs/hubz_airdrop @ 3ccc192, MIT).
"use strict";
const { Address, beginCell, Cell, contractAddress, Dictionary, SendMode, toNano } = require("@ton/core");

const Op = { deploy: 0x610ca46c };

/** Dictionary value: recipient address + amount (TL-B: _ address:MsgAddressInt amount:Coins = AirdropEntry). */
const entryValue = {
  serialize: (src, b) => b.storeAddress(src.address).storeCoins(src.amount),
  parse: (s) => ({ address: s.loadAddress(), amount: s.loadCoins() }),
};

/**
 * entries: [{ index?: number|bigint, address: Address, amount: bigint }] -> { dict, root (bigint), rootHex }.
 * Keys are each entry's index (the app's leaf_index) or, if absent, its position in the array.
 */
function buildTree(entries) {
  const dict = Dictionary.empty(Dictionary.Keys.BigUint(256), entryValue);
  entries.forEach((e, i) => dict.set(BigInt(e.index ?? i), { address: e.address, amount: e.amount }));
  const root = beginCell().storeDictDirect(dict).endCell().hash();
  return { dict, root: BigInt("0x" + root.toString("hex")), rootHex: root.toString("hex") };
}

/** variant "fixed" (ZestCoin, default) or "upstream" (unpatched, only for the regression test). */
function loadAirdropCode(variant = "fixed") {
  const sfx = variant === "upstream" ? "Upstream" : "";
  const a = require(`./contracts/Airdrop${sfx}.compiled.json`);
  const h = require(`./contracts/AirdropHelper${sfx}.compiled.json`);
  return {
    airdropCode: Cell.fromBoc(Buffer.from(a.hex, "hex"))[0],
    helperCode: Cell.fromBoc(Buffer.from(h.hex, "hex"))[0],
  };
}

class Airdrop {
  constructor(address, init) {
    this.address = address;
    this.init = init;
  }
  /** admin is fixed in the initial data, so nobody else can call deploy first and pick the jetton wallet. */
  static fromAddress(address) {
    return new Airdrop(address);
  }
  static fromConfig({ merkleRoot, helperCode, admin }, code) {
    const data = beginCell()
      .storeAddress(null) // jetton wallet: set once by the deploy message
      .storeUint(merkleRoot, 256)
      .storeRef(helperCode)
      .storeAddress(admin)
      .endCell();
    const init = { code, data };
    return new Airdrop(contractAddress(0, init), init);
  }
  async sendDeploy(provider, via, jettonWallet, value = toNano("0.05")) {
    await provider.internal(via, {
      value,
      sendMode: SendMode.PAY_GAS_SEPARATELY,
      body: beginCell().storeUint(Op.deploy, 32).storeUint(0, 64).storeAddress(jettonWallet).endCell(),
    });
  }
  async getContractData(provider) {
    const { stack } = await provider.get("get_contract_data", []);
    return { jettonWallet: stack.readAddressOpt(), merkleRoot: stack.readBigNumber(), helperCode: stack.readCell() };
  }
}

class AirdropHelper {
  constructor(address, init) {
    this.address = address;
    this.init = init;
  }
  /**
   * Fixed contracts: the helper is identified by (airdrop, merkleRoot, index), one per list entry.
   * Upstream contracts (regression test only): pass proofHash instead of merkleRoot.
   */
  static fromConfig({ airdrop, index, merkleRoot, proofHash }, code) {
    const b = beginCell().storeBit(false).storeAddress(airdrop);
    if (proofHash !== undefined) b.storeBuffer(proofHash, 32);
    else b.storeUint(merkleRoot, 256);
    const data = b.storeUint(index, 256).endCell();
    const init = { code, data };
    return new AirdropHelper(contractAddress(0, init), init);
  }
  /** Step 1 (from the user's wallet): create the helper and fund the claim fees. */
  async sendDeploy(provider, via, value = toNano("0.15")) {
    await provider.internal(via, { value, sendMode: SendMode.PAY_GAS_SEPARATELY, body: beginCell().endCell() });
  }
  /** Step 2 (anyone): external message carrying the Merkle proof. */
  async sendClaim(provider, queryId, proof) {
    await provider.external(beginCell().storeUint(queryId, 64).storeRef(proof).endCell());
  }
  async getClaimed(provider) {
    if ((await provider.getState()).state.type !== "active") return false;
    const { stack } = await provider.get("get_claimed", []);
    return stack.readBoolean();
  }
}

/**
 * Reads the mini app's snapshot export (admin: /airdrop/snapshots/{id}/export.csv):
 *   leaf_index,wallet_address_raw,eligible_points,allocation_nano,allocation_tokens
 * Rows with a zero allocation are skipped. Throws on duplicate indexes or addresses.
 */
function parseSnapshotCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  const header = lines.shift().split(",").map((h) => h.trim());
  const col = (n) => {
    const i = header.indexOf(n);
    if (i < 0) throw new Error(`snapshot CSV is missing the "${n}" column`);
    return i;
  };
  const [ci, ca, cn] = [col("leaf_index"), col("wallet_address_raw"), col("allocation_nano")];
  const seenIdx = new Set();
  const seenAddr = new Set();
  const entries = [];
  for (const line of lines) {
    const f = line.split(",");
    const index = BigInt(f[ci]);
    const amount = BigInt(f[cn]);
    if (amount === 0n) continue;
    const address = Address.parse(f[ca].trim());
    const key = address.toRawString();
    if (seenIdx.has(index)) throw new Error(`duplicate leaf_index ${index}`);
    if (seenAddr.has(key)) throw new Error(`duplicate wallet ${key}`);
    seenIdx.add(index);
    seenAddr.add(key);
    entries.push({ index, address, amount });
  }
  return entries;
}

module.exports = { buildTree, parseSnapshotCsv, loadAirdropCode, Airdrop, AirdropHelper, entryValue };
