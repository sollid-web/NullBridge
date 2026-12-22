# NullBridge

Move money from Zcash to BNB Chain without leaving a public trail that connects your two wallets.

You send shielded ZEC. A solver pays the same value in USDT into a shared pool on BNB Chain. You withdraw it to a
brand new wallet with a zero-knowledge proof that says "one of these deposits is mine" and never says which one.

## Two-minute demo

You need Node 22.18+ and Rust (`rustup` picks the pinned version).

```sh
npm ci
npm run build      # contracts, web app, Zcash listener (a few minutes the first time)
npm run demo       # then open http://localhost:4173
```

1. **Look at the yellow panel.** Every mark is a deposit your withdrawal could have come from. That crowd is the privacy.
2. **Pick 500 USDT and save the note.** The note is a secret made in your browser. It is the only way to collect.
3. **Press "Simulate this payment".** The solver decrypts the note, checks the price, locks its bond and pays the pool.
   The crowd grows by one.
4. **Withdraw to a new, empty wallet.** Your browser makes the proof in about 10 seconds. A relayer pays the gas.
   The wallet receives 495 USDT and has never held BNB.
5. **Try the same note again.** The pool refuses it.

## What is proven, and what is not yet

**Verified on a local chain, plus live reads**

| Claim | How to check it |
| --- | --- |
| The whole flow works in a browser, with a real proof checked by the contract | `npm run test:e2e` |
| The same flow works on a private copy of the live BNB testnet (chain 97) | `FORK_URL=https://bsc-testnet-rpc.publicnode.com npm run test:e2e` |
| Live BNB testnet nodes run our verifier: they accept a valid proof and reject it for another tier. This is a read-only call; nothing is deployed | `RPC_URL=https://bsc-testnet-rpc.publicnode.com npm run deploy -- --dry-run`. Without a funded key it ends in "Not ready"; look for the `ok   Verifier` line |
| Double withdrawals, changed recipients, wrong tiers and wrong chains are refused | `npm run test:contracts` |
| A solver that disappears is slashed, and the user is paid from its bond | `node --test test/recover.test.ts` |
| If the SOCKS5 proxy is down, the withdrawal goes directly and says so | `SOCKS_URL=socks5h://127.0.0.1:1 npm run test:e2e` |
| The listener reads live Zcash testnet blocks, including Ironwood outputs | `cd orchard-listener && cargo test --release -- --ignored` |
| The verifier contract is built from `circuits/src/main.nr`, byte for byte | `npm run verify:circuit` |

**Pending funded testnet keys**

| Not done yet | What it needs |
| --- | --- |
| A real ZEC payment, sent on Zcash testnet and picked up by the solver | Testnet ZEC |
| Contracts deployed on the public BNB testnet | tBNB |
| A withdrawal sent through the real Nym network or Tor. So far only through a local SOCKS5 proxy | A Nym or Tor client, and a relayer with a public address |

In the local demo the money, the ZEC payment and the starting deposits are not real. "Simulate this payment" encrypts a
Zcash note to the solver's address and decrypts it again, but never broadcasts it.

## How it works

1. **Note.** Your browser makes two random numbers. Their hash, the *commitment*, goes into the encrypted Zcash memo.
2. **Solver.** `orchard-listener` finds the payment with a view-only key. The solver checks that it is worth the tier
   plus 2% (at least two exchanges must agree on the price), locks its bond with `acceptOrder`, then pays USDT into
   the pool with `depositFromSolver`.
3. **Pool.** The contract hashes the commitment together with the amount really paid and adds it to a Merkle tree.
4. **Withdrawal.** Your browser proves it knows a note in the tree. A relayer pays the gas. The request reaches the
   relayer through SOCKS5 (Nym or Tor), so it doesn't see your IP address.

| Attack | What stops it |
| --- | --- |
| Withdraw twice | One nullifier per note. `n` and `n + p` cannot both be used |
| Pay in 100, withdraw 2,500 | The pool hashes the tier into the leaf itself; the proof must match it |
| Copy a pending withdrawal and change the recipient | Recipient, relayer, fee, pool and chain are bound into the proof |
| Replay on another chain | `chainId` is a public input and part of the nullifier |
| Solver keeps the ZEC after confirming | After the deadline and grace period, anyone can slash it: the user is owed the tier plus 10% |
| Claim both late funding and non-funding | An order ends in exactly one of `Funded`, `FundedLate` or `Slashed` |
| Zcash payment processed twice | The order's on-chain status is the only record, keyed by payment and commitment |

Public inputs, in order: `root, nullifier_hash, payout_hash, exit_tier, chain_id`.

## Limits

- **You trust the solver until it confirms your payment on BNB Chain.** BNB Chain cannot see Zcash, so the bond only
  covers you from `acceptOrder` on. A payment that is too small or has a wrong memo needs a manual refund.
- **Privacy depends on the crowd and on timing.** Withdrawing seconds after a deposit is easy to guess. The app shows
  the size of the crowd. The solver knows which deposit came from which Zcash payment, but not who withdrew it.
- **If SOCKS5 fails, the app sends directly by default** and tells you so. Untick the box to forbid that.
- **Not audited.** Neither this code nor the generated verifier. Test money only.

## Run it on BNB testnet

```sh
npm run build
orchard-listener/target/release/orchard-listener keygen   # the solver's Zcash address, viewing key and seed
cp .env.testnet.example .env.testnet                      # fill in the blanks; every setting is explained there

npm run testnet:deploy:check   # sends nothing
npm run testnet:deploy         # prints the pool and test USDT addresses; put the pool in .env.testnet
npm run testnet:check          # sends nothing
npm run testnet:solver         # solver and relayer
npm run testnet:client         # the app, in a second terminal
```

Both checks list every problem at once and exit with an error if you are not ready: missing settings, a dead RPC, the
wrong chain, no gas, too little USDT or bond, a wrong verifier, a Zcash address the solver cannot see.

Keep the solver key: it also derives payment references. For real use set `DEMO_MODE=0` and remove `DEMO_ZEC_USD`:
that means 10 Zcash confirmations and a live price. Demo mode is refused on BNB Chain mainnet.

Optional settings: `ZCASH_FROM_HEIGHT` (first block to scan, default the newest), `RELAYER_PORT`, `SOLVER_CURSOR`,
`SUBMIT_TIMEOUT_MS`, `EXPLORER_URL`, `CLIENT_PORT`.

If a solver confirmed your payment and then disappeared:
`RPC_URL=… POOL=0x… SOLVER=0x… PRIVATE_KEY=0x… npm run recover -- <note>`

## Tests and exact versions

```sh
npm test                 # types, contracts, solver, relayer, transport, real proofs, Zcash decryption
npm run test:e2e         # the whole demo in a browser (npm i --no-save playwright)
npm run check:circuit    # circuit tests (needs nargo)
npm run verify:circuit   # rebuild the verifier and circuit; fail on any difference (needs nargo)
npm run test:parity      # Poseidon in Noir = Solidity = JavaScript (needs nargo)
npm run build:circuit    # after changing circuits/: write the new verifier, circuit and sample proof
```

| Tool | Version | Pinned in |
| --- | --- | --- |
| Nargo | 1.1.0, commit `c6a4fedf` (`noirup --version 1.1.0`) | `circuits/Nargo.toml`, `scripts/build-circuit.sh` |
| Barretenberg | `@aztec/bb.js` 5.3.0, whose binary reports `5.3.0-nightly.20261020` | `package-lock.json`, `scripts/build-circuit.sh` |
| Poseidon for Noir | v0.4.0 | `circuits/Nargo.toml` |
| Solidity compiler, Foundry | 0.8.30, 1.7.1 | `contracts/foundry.toml`, `package-lock.json` |
| Rust | 1.97.0 | `orchard-listener/rust-toolchain.toml` |
| Node | 22.24.0 | `.nvmrc` |

The verifier and `shared/circuit.json` rebuild byte for byte. The sample proof in `contracts/test/fixtures` does not:
proofs are randomized, which is what keeps them private.

`circuits/` Noir circuit · `contracts/` pool and generated verifier · `orchard-listener/` Zcash scanner ·
`solver/` order handling and relayer · `client/` local server and transport · `shared/` notes, tree, prover · `web/` app
