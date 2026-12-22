# NullBridge

Move money from Zcash to BNB Chain without leaving a public trail that connects your two wallets.

You send shielded ZEC. A solver pays the same value in USDT into a shared pool on BNB Chain. You withdraw it to a
brand new wallet with a zero-knowledge proof that says "one of these deposits is mine" and never says which one.

## Try it

You need Node 22.18+ and stable Rust (tested with 1.97).

```sh
npm install
npm run build      # contracts, web app, Zcash listener (a few minutes the first time)
npm run demo       # open http://localhost:4173
```

The demo runs on your machine with test money. "Simulate this payment" encrypts a real Zcash note to the solver's
address and decrypts it again, but does not broadcast it. A real Zcash **testnet** payment to the address on screen is
also picked up. Everything after that is the real thing: contracts, proof, relayer.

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
| Withdraw twice | One nullifier per note, checked to be a canonical field element so `n` and `n + p` cannot both be used |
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
RPC_URL=https://… PRIVATE_KEY=0x… npm run deploy          # prints the pool and test USDT addresses
orchard-listener/target/release/orchard-listener keygen   # the solver's Zcash address, viewing key and seed
```

Solver and relayer, `node solver/main.ts` (10 Zcash confirmations; `--demo-mode` uses 1 and is refused on mainnet):

| Variable | Meaning |
| --- | --- |
| `RPC_URL`, `POOL` | BNB Chain RPC and pool address |
| `SOLVER_PRIVATE_KEY`, `RELAYER_PRIVATE_KEY` | Two different funded accounts; the solver also needs USDT. Keep the solver key: it also derives payment references |
| `SOLVER_UIVK` | View-only Zcash key from `keygen` |
| `ZCASH_FROM_HEIGHT` | First Zcash block to scan (default: the newest) |
| `SOLVER_BOND_USDT`, `LIGHTWALLETD_URL`, `RELAYER_PORT`, `SOLVER_CURSOR` | Optional |

User's client, `node client/main.ts`:

| Variable | Meaning |
| --- | --- |
| `RPC_URL`, `CHAIN_ID`, `POOL` | BNB Chain RPC, chain id and pool address |
| `RELAYER_URL`, `RELAYER_ADDRESS`, `SOLVER_ZCASH_ADDRESS` | Who to pay and who relays |
| `SOCKS_URL`, `ROUTE_NAME` | Default `socks5h://127.0.0.1:1080` and `Nym`. For Tor: `socks5h://127.0.0.1:9050` and `Tor` |
| `SUBMIT_TIMEOUT_MS`, `EXPLORER_URL`, `CLIENT_PORT` | Optional |

If a solver confirmed your payment and then disappeared:
`RPC_URL=… POOL=0x… SOLVER=0x… PRIVATE_KEY=0x… npm run recover -- <note>`

## Tests

```sh
npm test               # types, contracts, solver, relayer, transport, real proofs, Zcash decryption
npm run test:parity    # Poseidon in Noir = Solidity = JavaScript (needs nargo 1.1.0)
npm run test:e2e       # the whole demo in a browser (npm i --no-save playwright)
npm run build:circuit  # rebuild the verifier and proof fixture after changing circuits/ (needs nargo 1.1.0)
```

`circuits/` Noir circuit · `contracts/` pool and generated verifier · `orchard-listener/` Zcash scanner ·
`solver/` order handling and relayer · `client/` local server and transport · `shared/` notes, tree, prover · `web/` app
