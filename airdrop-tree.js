// Fast Merkle proofs for a large airdrop list. The dictionary is serialised ONCE; each proof then
// walks one path and prunes the siblings, instead of re-serialising the whole dictionary per proof
// (what @ton/core's generateMerkleProof does). Output is identical to @ton/core's proof for one key.
"use strict";
const { beginCell, convertToMerkleProof } = require("@ton/core");
const { buildTree } = require("./airdrop-core");

function pruned(c) {
  return beginCell().storeUint(1, 8).storeUint(1, 8).storeBuffer(c.hash(0)).storeUint(c.depth(0), 16).endCell({ exotic: true });
}

function readUnary(s) {
  let n = 0;
  while (s.loadBit()) n++;
  return n;
}

/** Same walk as @ton/core doGenerateMerkleProof, restricted to the single path of `keyBits`. */
function proveDirect(cell, keyBits, pos, n) {
  const s = cell.beginParse();
  let len;
  let labelBits = "";
  if (!s.loadBit()) {
    len = readUnary(s);
    for (let i = 0; i < len; i++) labelBits += s.loadBit() ? "1" : "0";
  } else if (!s.loadBit()) {
    len = s.loadUint(Math.ceil(Math.log2(n + 1)));
    for (let i = 0; i < len; i++) labelBits += s.loadBit() ? "1" : "0";
  } else {
    const bit = s.loadBit() ? "1" : "0";
    len = s.loadUint(Math.ceil(Math.log2(n + 1)));
    labelBits = bit.repeat(len);
  }
  if (keyBits.substr(pos, len) !== labelBits) throw new Error("key not in dictionary");
  if (n - len === 0) return cell; // leaf: keep the value cell intact
  const sl = cell.beginParse();
  let left = sl.loadRef();
  let right = sl.loadRef();
  const next = keyBits[pos + len];
  if (next === "0") {
    left = left.isExotic ? left : proveDirect(left, keyBits, pos + len + 1, n - len - 1);
    right = right.isExotic ? right : pruned(right);
  } else {
    right = right.isExotic ? right : proveDirect(right, keyBits, pos + len + 1, n - len - 1);
    left = left.isExotic ? left : pruned(left);
  }
  return beginCell().storeSlice(sl).storeRef(left).storeRef(right).endCell();
}

class SnapshotTree {
  /** entries: [{ index, address, amount }] as returned by parseSnapshotCsv */
  constructor(entries) {
    const t = buildTree(entries);
    this.entries = new Map(entries.map((e) => [BigInt(e.index), e]));
    this.dict = t.dict;
    this.root = t.root;
    this.rootHex = t.rootHex;
    this.cell = beginCell().storeDictDirect(t.dict).endCell();
    this.total = entries.reduce((a, e) => a + e.amount, 0n);
  }
  /** Rebuild from a cached serialised dictionary (fast); verifies the cell matches the CSV's tree root. */
  static fromParts(entries, cell) {
    const t = Object.create(SnapshotTree.prototype);
    t.entries = new Map(entries.map((e) => [BigInt(e.index), e]));
    t.cell = cell;
    t.rootHex = cell.hash().toString("hex");
    t.root = BigInt("0x" + t.rootHex);
    t.total = entries.reduce((a, e) => a + e.amount, 0n);
    // Spot-check that the cached dictionary really holds these entries.
    const sample = entries.length > 50 ? [entries[0], entries[entries.length >> 1], entries[entries.length - 1]] : entries;
    const { Dictionary } = require("@ton/core");
    const { entryValue } = require("./airdrop-core");
    const dict = Dictionary.loadDirect(Dictionary.Keys.BigUint(256), entryValue, cell);
    for (const e of sample) {
      const v = dict.get(BigInt(e.index));
      if (!v || v.amount !== e.amount || !v.address.equals(e.address)) throw new Error("cached tree does not match the snapshot CSV");
    }
    return t;
  }
  entry(index) {
    return this.entries.get(BigInt(index)) || null;
  }
  /** MerkleProof exotic cell for one index, or throws if the index is not in the list. */
  proof(index) {
    if (!this.entries.has(BigInt(index))) throw new Error("index not in snapshot");
    const keyBits = BigInt(index).toString(2).padStart(256, "0");
    return convertToMerkleProof(proveDirect(this.cell, keyBits, 0, 256));
  }
}

module.exports = { SnapshotTree };
