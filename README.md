# NullBridge

Move money from Zcash to BNB Chain without leaving a public trail that connects your two wallets.

A solver locks its own money for you on BNB Chain. You send it shielded ZEC. It pays the same value in USDT into a
shared pool. You withdraw to a brand new wallet with a zero-knowledge proof that says "one of these deposits is mine"
and never says which one.

**The trade-off, stated plainly: shielded ZEC leg preserved; bonded solver trade-off disclosed—not trustless.**

## Two-minute demo

You need Node 22.18+ and Rust (`rustup` picks the pinned version).

```sh
npm ci
npm run build      # contracts, web app, Zcash listener (a few minutes the first time)
npm run demo       # then open http://localhost:4173
```

1. **Look at the yellow panel.** Every mark is a deposit your withdrawal could have come from. That crowd is the privacy.
2. **Pick 500 USDT and save the note.** The note is a secret made in your browser. It is the only way to collect.
   The app shows where to pay only after it has seen the solver's 550 USDT locked on-chain.
3. **Press "Simulate this payment".** The solver decrypts the payment and pays the pool. The crowd grows by one.
4. **Withdraw to a new, empty wallet.** Your browser makes the proof in about 10 seconds. The wallet receives 495 USDT
   and 0.0005 BNB for gas, so it can spend the money without help from a wallet linked to you.
5. **Try the same note again.** The pool refuses it.

**See it fail closed (20 seconds).** Strict mode sends everything through the privacy network or not at all. Start it
with a dead proxy and press "Create payment": the app stops, says why, and the solver never hears from you.

```sh
SOCKS_URL=socks5h://127.0.0.1:1 npm run demo -- --strict-nym
```

## Custody or linkability: what we chose

[ZeroLine](https://github.com/phucpm89/zeroline-bnb) solves the same problem with an atomic swap. As we read its code
in December 2026:

| | ZeroLine | NullBridge |
| --- | --- | --- |
| Can the other side take your ZEC? | No. The swap completes or you get a refund | **Yes, if the solver lies.** Silence costs it its bond; a false "I was not paid" does not |
| ZEC payment | Transparent script; address and amount are public | Shielded; amount, sender and memo are encrypted |
| Public value on both chains | The same hash lock | None. The solver publishes a keyed hash that only it can match to a payment |
| Who can still link the two sides | Anyone who compares hash locks | The solver knows which deposit you paid for, but not which withdrawal is yours |

If losing the money to a dishonest solver worries you more than being traced, choose an atomic swap.

## What is proven, and what is not yet

**Verified on a local chain, plus live reads: run these yourself**

| Claim | How to check it |
| --- | --- |
| The whole flow works in a browser, with a real proof checked by the contract | `npm run test:e2e` |
| The same flow works on a private copy of the live BNB testnet (chain 97) | `FORK_URL=https://bsc-testnet-rpc.publicnode.com npm run test:e2e` |
| Live BNB testnet nodes run our verifier: they accept a valid proof and reject it for another tier. This is a read-only call; nothing is deployed | `RPC_URL=https://bsc-testnet-rpc.publicnode.com npm run deploy -- --dry-run`. Without a funded key it ends in "Not ready"; look for the `ok   Verifier` line |
| Double withdrawals, changed recipients, wrong tiers and wrong chains are refused | `npm run test:contracts` |
| If a solver goes silent, its bond funds the user's note inside the pool. Double claims and replays are refused | `node --test test/recover.test.ts` |
| The new wallet makes its first transfer with the BNB it received | `npm run test:e2e` |
| Strict mode, proxy down: the app stops, the solver gets no reservation, and nothing is contacted directly | `REQUIRE_MIXNET=true SOCKS_URL=socks5h://127.0.0.1:1 npm run test:e2e` |
| Strict mode, proxy up: the whole flow works and the browser itself blocks direct connections | `REQUIRE_MIXNET=true npm run test:e2e` |
| Default mode, proxy down: the withdrawal goes directly and says so | `SOCKS_URL=socks5h://127.0.0.1:1 npm run test:e2e` |
| The listener reads live Zcash testnet blocks, including Ironwood outputs | `cd orchard-listener && cargo test --release -- --ignored` |
| The verifier contract is built from `circuits/src/main.nr`, byte for byte | `npm run verify:circuit` |

**One real shielded payment, on 23 December 2026**

We sent 0.1335 test ZEC from the Zcash project's own wallet (`zcash-devtool`) to the solver's address, with the memo from
the app: [`4f87ba2d…`](https://testnet.zcashexplorer.app/transactions/4f87ba2d5bd55b0cd59b85b9c0c1258389f3ee697adf741c05f07a803619ce27).
Anyone can see that transaction; the explorer shows no sender, recipient, amount or memo. The solver found it, checked
amount and memo, funded the note, and the browser withdrew it with a real proof: 125 seconds from paying to USDT in the
new wallet, in strict mode.
**The BNB Chain side ran on a private copy of BNB testnet**, so it has no public links yet, and the proxy was a local one.

**Pending funded testnet keys**

| Not done yet | What it needs |
| --- | --- |
| Contracts deployed on the public BNB testnet | tBNB |
| A payment from the real NoirWallet extension. We use its official adapter, tested against a stand-in extension | NoirWallet with testnet ZEC |
| A withdrawal sent through the real Nym network or Tor. So far only through a local SOCKS5 proxy | A Nym or Tor client, and a relayer with a public address |

In the local demo the money, the ZEC payment and the starting deposits are not real. "Simulate this payment" encrypts a
Zcash note to the solver's address and decrypts it again, but never broadcasts it.

## How it works

1. **Note.** Your browser makes two random numbers. Their hash is the *commitment*.
2. **Reservation.** The solver locks the amount plus 10% with `reserveOrder` and fixes the ZEC price. The app checks this
   on-chain, and compares the price with public exchanges, before it shows you where to pay.
3. **Payment.** You send shielded ZEC with the commitment in the encrypted memo, from NoirWallet or any wallet that
   supports memos. `orchard-listener` finds it with a view-only key, and the solver pays with `depositFromSolver`.
4. **Pool.** The contract hashes the commitment together with the amount really paid and adds it to a Merkle tree.
5. **Withdrawal.** Your browser proves it knows a note in the tree. A relayer pays the gas and adds 0.0005 BNB, in return
   for 1% of the USDT.

Reservations and withdrawals go through SOCKS5 (Nym or Tor), so the solver and relayer don't see your IP address.

| | Default | Strict: `--strict-nym` or `REQUIRE_MIXNET=true` |
| --- | --- | --- |
| Reservation, withdrawal | Proxy. If it fails: directly, and the app says so | Proxy only |
| Reading BNB Chain, price checks | Directly | Proxy only |
| Proxy down | Continues | Stops: "Strict mode stopped here: nothing was sent directly" |

**If the solver goes silent:** you tell the pool "I paid". The solver has one hour to pay or to deny it. If it does
neither, its bond funds your note in the pool. You then withdraw like anyone else. No address of yours is recorded.

| Attack | What stops it |
| --- | --- |
| Withdraw twice | One nullifier per note. `n` and `n + p` cannot both be used |
| Pay in 100, withdraw 500 | The pool hashes the tier into the leaf itself; the proof must match it |
| Copy a pending withdrawal and change the recipient | Recipient, relayer, fee, gas stipend, pool and chain are bound into the proof |
| Replay on another chain | `chainId` is a public input and part of the nullifier |
| Solver takes the ZEC and goes silent | After one hour anyone can make its bond fund the note, and earns the 10% for doing so |
| Solver takes the ZEC and denies it | **Nothing on-chain.** The reservation is public evidence of what it agreed to, no more |
| Claim twice, or get both the payment and the bond | An order can be funded once: by the solver or from its bond, never both |
| Someone else claims for your note | The claim needs a secret that only the note's owner can derive |
| One Zcash payment funds two notes | The pool refuses a payment reference that was already used |

Public inputs, in order: `root, nullifier_hash, payout_hash, exit_tier, chain_id`.

## Limits

- **You trust the solver not to lie.** BNB Chain cannot see Zcash, so the contract cannot check a denial. A payment that
  is late, too small or has a wrong memo needs the solver's help.
- **Free reservations can be abused.** Anyone can reserve without paying and tie up the solver's bond for two hours. An
  honest solver that stays offline for an hour can also lose bond to a false claim.
- **Privacy depends on the crowd and on timing.** Withdrawing seconds after a deposit is easy to guess. The app shows
  the size of the crowd. The solver knows which deposit came from which Zcash payment, but not who withdrew it.
  Two amounts only, because every extra one splits the crowd.
- **By default the app sends directly if SOCKS5 fails**, and tells you so. Strict mode forbids it for every connection the
  app makes. It cannot tell whether the program behind `SOCKS_URL` really is Nym, and your Zcash wallet makes its own
  connections.
- **Not audited.** Neither this code nor the generated verifier. Test money only.

## Run it on BNB testnet

The full run, with faucets, amounts and a checklist: **[docs/TESTNET.md](docs/TESTNET.md)**. Its commands were run in order on a private copy of BNB testnet. In short:

```sh
npm run build
npm run testnet:init           # new throwaway keys in .env.testnet. Send 0.1 tBNB to the address it prints
npm run testnet:deploy:check   # sends nothing
npm run testnet:deploy         # put the pool address it prints in .env.testnet
npm run testnet:check          # sends nothing
npm run testnet:solver 2>&1 | tee solver.log   # solver and relayer
npm run testnet:client                         # the app, in a second terminal
npm run testnet:evidence -- solver.log         # checks the transactions and prints a table of public links
```

Both checks list every problem at once and exit with an error if you are not ready: missing settings, a dead RPC, the
wrong chain, no gas, too little USDT or bond, a wrong verifier, a Zcash address the solver cannot see.

Keep the solver key: it also derives payment references. For real use set `DEMO_MODE=0` and remove `DEMO_ZEC_USD`:
that means 10 Zcash confirmations and a live price. Demo mode is refused on BNB Chain mainnet.

Optional settings: `ZCASH_FROM_HEIGHT` (first block to scan, default the newest), `RELAYER_PORT`, `SOLVER_CURSOR`,
`SUBMIT_TIMEOUT_MS`, `REQUIRE_MIXNET`, `EXPLORER_URL`, `CLIENT_PORT`.

If you paid and the solver went silent, run this once to claim, and again after the time it prints:
`RPC_URL=… POOL=0x… SOLVER=0x… PRIVATE_KEY=0x… npm run recover -- <note>`
The key only pays gas. Don't use a wallet that people know is yours.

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
