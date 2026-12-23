# Testnet run: BNB testnet (97) + Zcash testnet

One real payment, start to finish: test ZEC → encrypted memo → reservation → deposit → withdrawal.
At the end you have five public links for the README. Plan about an hour; most of it is waiting for faucets.

## What you need

| What | Amount | Where |
| --- | --- | --- |
| Test BNB for the **deployer** | 0.1 tBNB, once | [BNB Chain faucet](https://www.bnbchain.org/en/testnet-faucet) |
| Test BNB for the **solver** and **relayer** | 0.03 tBNB each | Nothing to do: deploying sends it from the deployer |
| Test USDT for the **solver** | 50,000 | Nothing to do: deploying mints it |
| Test ZEC for the **user's wallet** | 1 TAZ. 100 USDT costs about 0.13 at $780 per ZEC | [Jack n Rose faucet](https://jacknrose.co.uk/faucet-taz), once a day |

**Check that a Zcash faucet is on the main chain.** Testnet split on 11 December 2026. On 22 December 2026 fauzec.com
was still paying on the other side: it reports "confirmed", but the payment does not exist on `testnet.zec.rocks`
or [testnet.zcashexplorer.app](https://testnet.zcashexplorer.app). If the explorer can't find it, neither can the solver.

## 1. Set up and deploy

```sh
npm ci && npm run build
npm run testnet:init           # writes .env.testnet with new throwaway keys; prints the deployer address
#   → send 0.1 tBNB to that address
npm run testnet:deploy:check   # sends nothing
npm run testnet:deploy         # prints the pool address → put it in .env.testnet as POOL=…
```

`testnet:init` fills in every key. These are the settings you may change:

| Setting in `.env.testnet` | Value |
| --- | --- |
| `RPC_URL`, `CHAIN_ID` | `https://bsc-testnet-rpc.publicnode.com`, `97` |
| `POOL` | From `testnet:deploy` |
| `LIGHTWALLETD_URL` | `https://testnet.zec.rocks:443` |
| `RELAYER_URL` | `http://127.0.0.1:8787` on one computer. For Nym or Tor: a public address on port 443 or 8787 |
| `SOCKS_URL`, `ROUTE_NAME` | Nym: `socks5h://127.0.0.1:1080`, `Nym`. Tor: `socks5h://127.0.0.1:9050`, `Tor` |
| `REQUIRE_MIXNET` | `true`: everything through the proxy, or nothing is sent. `false`: may go directly, and says so |
| `DEMO_MODE` | `1`: one Zcash confirmation (about 25 seconds). `0`: ten |
| `DEMO_ZEC_USD` | Leave it out for the live price. `10000` makes 100 USDT cost only 0.0104 TAZ |

## 2. Get a Zcash wallet with test money

Any testnet wallet that supports NU8 and memos works. We used the Zcash project's command-line wallet:

```sh
git clone https://github.com/zcash/zcash-devtool && cd zcash-devtool && git checkout fc2df9c
cargo build --release && alias zw="$PWD/target/release/zcash-devtool wallet -w $HOME/taz-wallet"
zw init --name user -i $HOME/taz-key.txt -n test
zw list-addresses              # give the utest1… address to the faucet; it pays within a few minutes
zw sync && zw balance          # repeat until "Ironwood Spendable" is 1.0: 10 blocks, 4 to 8 minutes
```

## 3. Run it

```sh
npm run testnet:check                             # sends nothing; every line must say ok or warn
npm run testnet:solver 2>&1 | tee solver.log      # terminal 1. Keep this file: the links come from it
npm run testnet:client                            # terminal 2, then open http://localhost:4173
```

1. Choose **100 USDT** and download the note. The app reserves, then shows an address, an amount and a memo.
2. Pay from the wallet. `--value` is in zatoshis: 0.1335 ZEC is `13350000`.
   `zw send -i $HOME/taz-key.txt --address <address> --value <zatoshis> --memo <memo>`
3. Wait for one block. The app moves on by itself when the pool has the deposit.
4. Withdraw to a new, empty address.

With one deposit in the pool, nobody has to guess whose withdrawal it is. Before you show the links as proof of privacy,
repeat steps 1 to 3 a few times. 1 TAZ is enough for seven 100 USDT orders.

## 4. Strict mode through Nym

Nym cannot reach your own computer, so the solver needs a public address first: run `testnet:solver` on a server and set
`RELAYER_URL`. Then start the [Nym SOCKS5 client](https://nym.com/docs/developers/clients/socks5) on port 1080 and run

```sh
npm run testnet:check -- --strict-nym    # makes a real request through Nym; fails if Nym is down
npm run testnet:client -- --strict-nym
```

**Prove that it fails closed:** stop the Nym client and press "Create payment" again. The app must say "Strict mode
stopped here: nothing was sent directly", and `solver.log` must show no new reservation.

Strict mode covers this app: the solver, the relayer, BNB Chain and the price checks. It can't tell whether the program
behind `SOCKS_URL` really is Nym, and your Zcash wallet makes its own connections.

## 5. Record the proof

```sh
npm run testnet:evidence -- solver.log   # checks each hash on-chain and prints the README table
```

- [ ] The command ends without "Not found".
- [ ] Paste its table into the README under "Public testnet run".
- [ ] Each link opens, and shows success.
- [ ] The Zcash link shows no address, amount or memo.
- [ ] The withdrawal went to a new address, which now holds 99 USDT and 0.0005 tBNB.
- [ ] The withdrawal's sender is the relayer, not you.
- [ ] Withdrawing the same note again is refused.
- [ ] Move the finished rows out of "Pending funded testnet keys" in the README.
- [ ] `git status` does not list `.env.testnet`, `solver.log` or the note.
