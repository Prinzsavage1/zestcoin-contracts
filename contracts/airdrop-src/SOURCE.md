Copied unchanged from https://github.com/cumberlandlabs/hubz_airdrop (MIT licence),
commit 3ccc1921aeba53d66034fb9df59423f95986fac5 (17 Dec 2024), after the Hacken audit fixes
(report: https://hacken.io/a/JKJRjX). That project is a fork of https://github.com/Gusarich/airdrop (MIT).
Only the files the airdrop and helper contracts include are copied here.

## ZestCoin changes (double-claim fix)

Upstream identifies each claim helper by `(proof_hash, index)`. One index can be proven with many
different valid Merkle proof cells (for example a proof for key 0 and a proof for keys 0 and 1),
so a claimant could deploy one helper per proof variant and claim the same entry repeatedly,
draining unclaimed allocations. ZestCoin's emulator test reproduces this against the upstream code.

Changes (originals kept in `upstream/`):
- `airdrop.fc`: `helper_stateinit(index)` uses `(airdrop, merkle_root, index)`; the sender check uses it.
- `airdrop_helper.fc`: storage holds `merkle_root` instead of `proof_hash`; the helper verifies the proof
  (Merkle proof cell, root, entry present) **before** `accept_message()` and before marking claimed,
  so an invalid proof is rejected at no cost and cannot burn a legitimate claim.
- `scheme.tlb` updated to match.

These modified contracts have NOT been independently audited. Get them reviewed before mainnet.
