// ZestCoin airdrop prover: builds the TON Merkle tree for a snapshot and serves claim data.
// It holds NO keys and never signs anything. The user's own wallet pays the claim fee; the prover
// only forwards the Merkle proof to the user's claim marker as an (unsigned) external message.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { Address, beginCell, Cell, storeStateInit } = require("@ton/core");
const { parseSnapshotCsv, loadAirdropCode, Airdrop, AirdropHelper } = require("./airdrop-core");
const { SnapshotTree } = require("./airdrop-tree");

const CLAIM_FEE_NANO = 150_000_000n; // 0.15 TON sent with the marker deploy; the unused part is refunded

class ProverError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

class Prover {
  /**
   * @param {{ snapshotDir: string, cacheDir: string, client: () => any, network: "mainnet"|"testnet" }} opts
   */
  constructor({ snapshotDir, cacheDir, client, network }) {
    this.snapshotDir = snapshotDir;
    this.cacheDir = cacheDir;
    this.client = client;
    this.network = network;
    this.trees = new Map(); // snapshotId -> SnapshotTree (most recent few)
    this.verified = new Map(); // `${snapshotId}:${airdrop}` -> expiry ms
    this.lastSubmit = new Map(); // helper address -> ms
    this.code = loadAirdropCode();
    fs.mkdirSync(cacheDir, { recursive: true });
  }

  csvPath(id) {
    return path.join(this.snapshotDir, `snapshot-${id}.csv`);
  }
  bocPath(id) {
    return path.join(this.cacheDir, `snapshot-${id}.dict.boc`);
  }

  static checkId(id) {
    if (!/^\d{1,12}$/.test(String(id))) throw new ProverError(400, "bad_snapshot_id", "Invalid snapshot id.");
    return String(id);
  }

  remember(id, tree) {
    this.trees.set(id, tree);
    while (this.trees.size > 3) this.trees.delete(this.trees.keys().next().value);
    return tree;
  }

  /** Build (or rebuild) the tree from the backend's CSV; caches the serialised dictionary. */
  build(snapshotId) {
    const id = Prover.checkId(snapshotId);
    if (!fs.existsSync(this.csvPath(id))) throw new ProverError(404, "snapshot_csv_missing", "Snapshot file not found.");
    const entries = parseSnapshotCsv(fs.readFileSync(this.csvPath(id), "utf8"));
    if (!entries.length) throw new ProverError(422, "snapshot_empty", "The snapshot has no non-zero allocations.");
    const tree = new SnapshotTree(entries);
    const tmp = this.bocPath(id) + ".tmp";
    fs.writeFileSync(tmp, tree.cell.toBoc({ idx: false }));
    fs.renameSync(tmp, this.bocPath(id));
    this.remember(id, tree);
    return { merkle_root: "0x" + tree.rootHex, entries: entries.length, total_nano: tree.total.toString() };
  }

  /** Load a built tree: from memory, else from the cached dictionary + CSV (fast), else build. */
  tree(snapshotId) {
    const id = Prover.checkId(snapshotId);
    if (this.trees.has(id)) return this.trees.get(id);
    if (!fs.existsSync(this.csvPath(id))) throw new ProverError(404, "snapshot_csv_missing", "Snapshot file not found.");
    if (!fs.existsSync(this.bocPath(id))) {
      this.build(id);
      return this.trees.get(id);
    }
    const entries = parseSnapshotCsv(fs.readFileSync(this.csvPath(id), "utf8"));
    const cell = Cell.fromBoc(fs.readFileSync(this.bocPath(id)))[0];
    const tree = SnapshotTree.fromParts(entries, cell);
    return this.remember(id, tree);
  }

  entryOrThrow(tree, index) {
    if (!/^\d{1,9}$/.test(String(index))) throw new ProverError(400, "bad_index", "Invalid index.");
    const e = tree.entry(BigInt(index));
    if (!e) throw new ProverError(404, "not_in_snapshot", "This index is not in the snapshot.");
    return e;
  }

  proof(snapshotId, index) {
    const tree = this.tree(snapshotId);
    const e = this.entryOrThrow(tree, index);
    return {
      merkle_root: "0x" + tree.rootHex,
      leaf_index: Number(index),
      wallet_address_raw: e.address.toRawString(),
      allocation_nano: e.amount.toString(),
      proof_boc: tree.proof(BigInt(index)).toBoc().toString("base64"),
    };
  }

  async verifyAirdrop(c, id, tree, airdropAddr) {
    const key = `${id}:${airdropAddr.toRawString()}`;
    if ((this.verified.get(key) || 0) > Date.now()) return;
    const airdrop = c.open(Airdrop.fromAddress(airdropAddr));
    let data;
    try {
      data = await airdrop.getContractData();
    } catch (_) {
      throw new ProverError(409, "airdrop_not_deployed", "The airdrop contract is not deployed yet.");
    }
    if (data.merkleRoot !== tree.root) throw new ProverError(409, "airdrop_root_mismatch", "The airdrop contract does not match this snapshot.");
    if (!data.jettonWallet) throw new ProverError(409, "airdrop_not_ready", "The airdrop contract is not linked to its token wallet yet.");
    if (data.helperCode.hash().toString("hex") !== this.code.helperCode.hash().toString("hex"))
      throw new ProverError(409, "airdrop_code_mismatch", "The airdrop contract uses unexpected claim code.");
    this.verified.set(key, Date.now() + 10 * 60_000);
  }

  helperFor(tree, airdropAddr, index) {
    return AirdropHelper.fromConfig({ airdrop: airdropAddr, index: BigInt(index), merkleRoot: tree.root }, this.code.helperCode);
  }

  static parseAirdrop(a) {
    try {
      return Address.parse(String(a));
    } catch (_) {
      throw new ProverError(400, "bad_airdrop_address", "Invalid airdrop contract address.");
    }
  }

  async helperState(c, helper) {
    const st = await c.getContractState(helper.address);
    if (st.state !== "active") return { active: false, claimed: false };
    const claimed = await c.open(helper).getClaimed();
    return { active: true, claimed };
  }

  /** Everything the mini app needs to ask the user's wallet to create the claim marker. */
  async claimInfo({ snapshot_id, index, airdrop }) {
    const id = Prover.checkId(snapshot_id);
    const tree = this.tree(id);
    const e = this.entryOrThrow(tree, index);
    const airdropAddr = Prover.parseAirdrop(airdrop);
    const c = this.client();
    await this.verifyAirdrop(c, id, tree, airdropAddr);
    const helper = this.helperFor(tree, airdropAddr, index);
    const st = await this.helperState(c, helper);
    const testOnly = this.network === "testnet";
    return {
      airdrop: airdropAddr.toString({ testOnly }),
      helper_address: helper.address.toString({ bounceable: false, testOnly }),
      state_init: beginCell().store(storeStateInit(helper.init)).endCell().toBoc().toString("base64"),
      fee_nano: CLAIM_FEE_NANO.toString(),
      recipient_raw: e.address.toRawString(),
      recipient: e.address.toString({ bounceable: false, testOnly }),
      allocation_nano: e.amount.toString(),
      marker_created: st.active,
      claimed: st.claimed,
    };
  }

  /** Called repeatedly by the backend after the user paid: sends the proof once the marker exists. */
  async claimSubmit({ snapshot_id, index, airdrop }) {
    const id = Prover.checkId(snapshot_id);
    const tree = this.tree(id);
    this.entryOrThrow(tree, index);
    const airdropAddr = Prover.parseAirdrop(airdrop);
    const c = this.client();
    await this.verifyAirdrop(c, id, tree, airdropAddr);
    const helper = this.helperFor(tree, airdropAddr, index);
    const st = await this.helperState(c, helper);
    if (st.claimed) return { status: "claimed" };
    if (!st.active) return { status: "waiting_for_marker" };
    const key = helper.address.toRawString();
    if ((this.lastSubmit.get(key) || 0) + 20_000 > Date.now()) return { status: "submitted" };
    this.lastSubmit.set(key, Date.now());
    try {
      await c.open(helper).sendClaim(BigInt(Date.now()), tree.proof(BigInt(index)));
    } catch (err) {
      this.lastSubmit.delete(key);
      throw new ProverError(502, "submit_failed", "Could not send the claim to the network. Try again shortly.");
    }
    return { status: "submitted" };
  }
}

module.exports = { Prover, ProverError, CLAIM_FEE_NANO };
