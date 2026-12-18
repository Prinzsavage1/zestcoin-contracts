# ZestCoin ($ZESTC) smart contracts

Public source and tests for the ZestCoin token on TON. Website: https://getzestcoin.com · Mini App: https://t.me/getzestcoin_bot

> **Status:** tested on TON testnet. **Not yet deployed on mainnet.** The airdrop changes and the founder lock
> have **not yet been independently audited**. Do not treat anything here as a live token.

## What is here

| Contract | Source | What it does |
| --- | --- | --- |
| Token (Jetton master + wallet) | Official TON Jetton 2.0, [ton-blockchain/jetton-contract](https://github.com/ton-blockchain/jetton-contract) branch `jetton-2.0`, commit `f2fb1fb`. Compiled files in `contracts/` | 10,000,000,000 $ZESTC, 9 decimals. Admin rights are dropped after the one-time mint, so no more tokens can ever be created |
| Community airdrop | `contracts/airdrop-src/`, based on [hubz_airdrop](https://github.com/cumberlandlabs/hubz_airdrop) (MIT, Hacken-audited) | Merkle-tree claims for the 60% community allocation. Each user claims once and pays their own network fee |
| Founder lock | `contracts/founder-lock/founder_lock.fc`, written for ZestCoin | Holds the 1,000,000,000 founder tokens for 10 calendar years. Only the founder wallet can withdraw, only after the unlock date. Owner and dates cannot be changed |

### Airdrop double-claim fix

While testing, we found that the upstream airdrop (and the project it was forked from) lets one entry be
claimed more than once by submitting different valid Merkle proofs for the same index. Our version keys each
claim on `(airdrop, merkle_root, index)` and verifies the proof before accepting. Details and the original files
are in [`contracts/airdrop-src/SOURCE.md`](contracts/airdrop-src/SOURCE.md); `test-airdrop.js` reproduces the bug
against the upstream code and shows it fixed.

## Allocation

| Share | Tokens | Purpose |
| --- | --- | --- |
| 60% | 6,000,000,000 | Community airdrop |
| 20% | 2,000,000,000 | DEX liquidity (DeDust, planned permanent lock) |
| 10% | 1,000,000,000 | Founder, locked 10 years |
| 10% | 1,000,000,000 | Staking and ecosystem rewards |

## Testnet rehearsal (TON testnet, no real value)

| Item | Address |
| --- | --- |
| tZESTC token | [kQBm0SGa44QirRBPflRkEcf4uwXihewgoRmjD8C0yLlnTout](https://testnet.tonviewer.com/kQBm0SGa44QirRBPflRkEcf4uwXihewgoRmjD8C0yLlnTout) |
| Airdrop | [kQDweTf_aXGWUwA2mXJkFMDGHYn0Y-fbgll5snvhfGi2-QwA](https://testnet.tonviewer.com/kQDweTf_aXGWUwA2mXJkFMDGHYn0Y-fbgll5snvhfGi2-QwA) |
| Founder lock (unlocks 2036-12-18) | [kQBGFqvTrzqSOo-xbaI0oAm7AbCEtpCgnnHSSfPtQz2Cr93V](https://testnet.tonviewer.com/kQBGFqvTrzqSOo-xbaI0oAm7AbCEtpCgnnHSSfPtQz2Cr93V) |

On testnet: 10B minted, allocations moved, admin dropped; a test claim succeeded and a second claim was refused;
1B was locked and a withdrawal attempt by a non-owner was refused.

## Run the tests yourself

With Node.js 22:

```
npm ci && npm test
```

Or with Docker only:

```
docker run --rm -v "$PWD":/app -w /app node:22-slim sh -c "npm ci && npm test"
```

Tests run in the TON emulator (`@ton/sandbox`) against the compiled contracts: token, airdrop, proof generation
and the founder lock, including a withdrawal after 10 simulated years of storage fees. The airdrop test also runs
the **upstream** contracts and prints two expected `FAIL` lines there: that is the double-claim bug being
reproduced. It ends with `ALL AIRDROP TESTS PASSED` when the fixed contracts behave correctly and the upstream bug
is confirmed. To rebuild the airdrop and lock contracts from source: `node compile-airdrop.js`.

`zestc.js` and `run.sh` are the testnet rehearsal tool (`./run.sh status`, `./run.sh lock-status`, ...).

## Security

Found a problem? Please report it privately via Telegram [@getzestcoin](https://t.me/getzestcoin) before
publishing. The team never DMs first.
