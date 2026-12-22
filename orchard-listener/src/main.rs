//! Finds shielded payments to the solver and prints one JSON line per payment.
//!
//!   orchard-listener keygen
//!   orchard-listener scan --server <url> --from <height|tip> --confirmations <n>
//!   orchard-listener check --server <url>
//!   orchard-listener simulate <zatoshis> <memo>
//!
//! `scan`, `check` and `simulate` read the solver's incoming viewing key from SOLVER_UIVK. That key can see
//! payments but cannot spend them, so this process never holds money.
//!
//! Zcash testnet and mainnet are past NU6.3: a payment to an Orchard address now lands in the
//! Ironwood pool, which uses the same keys but a new note version. Both pools are scanned.

use std::{env, error::Error, time::Duration};

use hyper_util::client::legacy::connect::{HttpConnector, proxy::Tunnel};
use orchard::{
    Anchor, Bundle,
    bundle::Authorization,
    keys::{IncomingViewingKey, PreparedIncomingViewingKey},
    note_encryption::{CompactAction, IronwoodDomain, OrchardDomain},
};
use serde_json::json;
use tonic::transport::{Channel, ClientTlsConfig, Endpoint};
use zcash_client_backend::proto::{
    compact_formats::{CompactOrchardAction, CompactTx},
    service::{
        BlockId, BlockRange, ChainSpec, Empty, PoolType, TxFilter,
        compact_tx_streamer_client::CompactTxStreamerClient,
    },
};
use zcash_keys::keys::{UnifiedAddressRequest, UnifiedIncomingViewingKey, UnifiedSpendingKey};
use zcash_note_encryption::try_compact_note_decryption;
use zcash_primitives::transaction::Transaction;
use zcash_protocol::consensus::{BranchId, TEST_NETWORK};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const POLL_INTERVAL: Duration = Duration::from_secs(10);
const BLOCKS_PER_REQUEST: u64 = 1_000;

#[derive(Debug, PartialEq)]
struct Payment {
    /// Pool and action index: together with the txid this identifies one payment.
    output: String,
    zatoshis: u64,
    memo: String,
}

/// Decrypts every output in a bundle that belongs to `ivk` and carries a text memo.
fn payments_in<A: Authorization, V>(
    pool: &str,
    bundle: &Bundle<A, V>,
    ivk: &IncomingViewingKey,
) -> Vec<Payment> {
    bundle
        .decrypt_outputs_with_keys(std::slice::from_ref(ivk))
        .into_iter()
        .filter_map(|(index, _, note, _, memo)| {
            let end = memo.iter().rposition(|b| *b != 0).map_or(0, |i| i + 1);
            Some(Payment {
                output: format!("{pool}:{index}"),
                zatoshis: note.value().inner(),
                memo: String::from_utf8(memo[..end].to_vec()).ok()?,
            })
        })
        .collect()
}

/// Cheap check on compact block data, so that full transactions are only fetched for real hits.
fn is_ours(tx: &CompactTx, ivk: &PreparedIncomingViewingKey) -> bool {
    let parse = |a: &CompactOrchardAction| CompactAction::try_from(a).ok();
    tx.actions.iter().filter_map(parse).any(|a| {
        try_compact_note_decryption(&OrchardDomain::for_compact_action(&a), ivk, &a).is_some()
    }) || tx.ironwood_actions.iter().filter_map(parse).any(|a| {
        try_compact_note_decryption(&IronwoodDomain::for_compact_action(&a), ivk, &a).is_some()
    })
}

fn emit(txid: &str, height: u64, payment: &Payment) {
    println!(
        "{}",
        json!({ "type": "payment", "txid": txid, "output": payment.output, "height": height,
                "zatoshis": payment.zatoshis.to_string(), "memo": payment.memo })
    );
}

/// lightwalletd returns txids in protocol order; explorers show them byte-reversed.
fn display_txid(protocol_order: &[u8]) -> String {
    protocol_order.iter().rev().map(|b| format!("{b:02x}")).collect()
}

async fn connect(server: &str) -> Result<CompactTxStreamerClient<Channel>> {
    let endpoint = Endpoint::from_shared(server.to_owned())?
        .tls_config(ClientTlsConfig::new().with_native_roots())?
        .connect_timeout(Duration::from_secs(15))
        .http2_keep_alive_interval(Duration::from_secs(30));
    let channel = match env::var("HTTPS_PROXY") {
        Ok(proxy) if !proxy.is_empty() => {
            let mut tcp = HttpConnector::new();
            tcp.enforce_http(false);
            endpoint.connect_with_connector(Tunnel::new(proxy.parse()?, tcp)).await?
        }
        _ => endpoint.connect().await?,
    };
    Ok(CompactTxStreamerClient::new(channel))
}

/// Follows the chain forever. Only blocks with at least `confirmations` confirmations are read, so
/// every payment printed is already final enough to act on.
async fn scan(server: &str, from: Option<u64>, confirmations: u64, ivk: &IncomingViewingKey) -> Result<()> {
    let mut client = connect(server).await?;
    let mut next = match from {
        Some(height) => height,
        None => client.get_latest_block(ChainSpec {}).await?.into_inner().height,
    };
    let prepared = ivk.prepare();
    let block = |height| Some(BlockId { height, hash: vec![] });
    loop {
        let tip = client.get_latest_block(ChainSpec {}).await?.into_inner().height;
        let confirmed = (tip + 1).saturating_sub(confirmations);
        while next <= confirmed {
            let end = confirmed.min(next + BLOCKS_PER_REQUEST - 1);
            let range = BlockRange {
                start: block(next),
                end: block(end),
                pool_types: vec![PoolType::Orchard.into(), PoolType::Ironwood.into()],
            };
            let mut blocks = client.get_block_range(range).await?.into_inner();
            let mut hits = vec![];
            while let Some(b) = blocks.message().await? {
                hits.extend(b.vtx.iter().filter(|tx| is_ours(tx, &prepared)).map(|tx| (b.height, tx.txid.clone())));
            }
            for (height, txid) in hits {
                let filter = TxFilter { block: None, index: 0, hash: txid.clone() };
                let raw = client.get_transaction(filter).await?.into_inner().data;
                let branch = BranchId::for_height(&TEST_NETWORK, u32::try_from(height)?.into());
                let tx = Transaction::read(raw.as_slice(), branch)?;
                let orchard = tx.orchard_bundle().map(|b| payments_in("orchard", b, ivk));
                let ironwood = tx.ironwood_bundle().map(|b| payments_in("ironwood", b, ivk));
                for payment in orchard.into_iter().chain(ironwood).flatten() {
                    emit(&display_txid(&txid), height, &payment);
                }
            }
            println!("{}", json!({ "type": "scanned", "height": end, "tip": tip }));
            next = end + 1;
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

mod simulate {
    //! A payment that is really encrypted to the solver's address but never broadcast.
    use super::*;
    use orchard::{
        builder::{Builder, BundleType, InProgress, Unauthorized, Unproven},
        bundle::BundleVersion,
        value::NoteValue,
    };
    use rand::{rand_core::UnwrapErr, rngs::SysRng};

    pub type Unsent = Bundle<InProgress<Unproven, Unauthorized>, i64>;

    pub fn payment(version: BundleVersion, to: orchard::Address, zatoshis: u64, memo: &str) -> Result<Unsent> {
        if memo.len() > 512 {
            return Err("memo is longer than 512 bytes".into());
        }
        let mut memo_bytes = [0u8; 512];
        memo_bytes[..memo.len()].copy_from_slice(memo.as_bytes());
        let mut builder = Builder::new(BundleType::DEFAULT, version, version.default_flags(), Anchor::empty_tree())?;
        builder.add_output(None, to, NoteValue::from_raw(zatoshis), memo_bytes)?;
        let (bundle, _) = builder.build(UnwrapErr(SysRng))?.ok_or("empty bundle")?;
        Ok(bundle)
    }
}

fn new_key() -> Result<(UnifiedIncomingViewingKey, [u8; 32])> {
    use rand::{TryRng, rngs::SysRng};
    let mut seed = [0u8; 32];
    SysRng.try_fill_bytes(&mut seed)?;
    let usk = UnifiedSpendingKey::from_seed(&TEST_NETWORK, &seed, zip32::AccountId::ZERO)?;
    Ok((usk.to_unified_full_viewing_key().to_unified_incoming_viewing_key(), seed))
}

fn solver_uivk() -> Result<UnifiedIncomingViewingKey> {
    let encoded = env::var("SOLVER_UIVK").map_err(|_| "set SOLVER_UIVK (run `orchard-listener keygen`)")?;
    Ok(UnifiedIncomingViewingKey::decode(&TEST_NETWORK, &encoded).map_err(|e| format!("SOLVER_UIVK is not a testnet viewing key: {e}"))?)
}

fn solver_ivk() -> Result<IncomingViewingKey> {
    solver_uivk()?.orchard().clone().ok_or_else(|| "SOLVER_UIVK has no Orchard key".into())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn flag(args: &[String], name: &str) -> Result<String> {
    let at = args.iter().position(|a| a == name).ok_or_else(|| format!("missing {name}"))?;
    args.get(at + 1).cloned().ok_or_else(|| format!("missing value for {name}").into())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("keygen") => {
            let (uivk, seed) = new_key()?;
            let (address, _) = uivk.default_address(UnifiedAddressRequest::AllAvailableKeys)?;
            println!("{}", json!({ "address": address.encode(&TEST_NETWORK), "uivk": uivk.encode(&TEST_NETWORK)?,
                                   "spendingSeed": hex(&seed) }));
        }
        Some("scan") => {
            let from = match flag(&args, "--from")?.as_str() {
                "tip" => None,
                height => Some(height.trim().parse()?),
            };
            let confirmations = flag(&args, "--confirmations")?.parse::<u64>()?.max(1);
            scan(&flag(&args, "--server")?, from, confirmations, &solver_ivk()?).await?;
        }
        Some("check") => {
            let ivk = solver_uivk()?;
            let (address, _) = ivk.default_address(UnifiedAddressRequest::AllAvailableKeys)?;
            let mut client = connect(&flag(&args, "--server")?).await?;
            let info = client.get_lightd_info(Empty {}).await?.into_inner();
            println!("{}", json!({ "address": address.encode(&TEST_NETWORK), "chain": info.chain_name, "tip": info.block_height }));
        }
        Some("simulate") if args.len() == 3 => {
            let ivk = solver_ivk()?;
            let version = orchard::bundle::BundleVersion::ironwood_v3();
            let bundle = simulate::payment(version, ivk.address_at(0u32), args[1].parse()?, &args[2])?;
            let mut txid = [0u8; 32];
            rand::TryRng::try_fill_bytes(&mut rand::rngs::SysRng, &mut txid)?;
            for payment in payments_in("ironwood", &bundle, &ivk) {
                emit(&hex(&txid), 0, &payment);
            }
        }
        _ => return Err("usage: orchard-listener keygen | scan --server URL --from HEIGHT|tip --confirmations N | check --server URL | simulate ZATOSHIS MEMO".into()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use orchard::bundle::BundleVersion;

    const MEMO: &str = "NB1:100:abc:0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

    fn ivk() -> IncomingViewingKey {
        new_key().unwrap().0.orchard().clone().unwrap()
    }

    fn compact(bundle: &simulate::Unsent) -> Vec<CompactOrchardAction> {
        bundle
            .actions()
            .iter()
            .map(|a| CompactOrchardAction {
                nullifier: a.nullifier().to_bytes().to_vec(),
                cmx: a.cmx().to_bytes().to_vec(),
                ephemeral_key: a.encrypted_note().epk_bytes.to_vec(),
                ciphertext: a.encrypted_note().enc_ciphertext.0[..52].to_vec(),
            })
            .collect()
    }

    #[test]
    fn reads_amount_and_memo_from_both_pools() {
        for (pool, version) in [("ironwood", BundleVersion::ironwood_v3()), ("orchard", BundleVersion::orchard_v2())] {
            let ivk = ivk();
            let bundle = simulate::payment(version, ivk.address_at(0u32), 16_340_000, MEMO).unwrap();
            let found = payments_in(pool, &bundle, &ivk);
            assert_eq!(found.len(), 1, "{pool}");
            assert_eq!((found[0].zatoshis, found[0].memo.as_str()), (16_340_000, MEMO));
            assert!(found[0].output.starts_with(pool));
        }
    }

    #[test]
    fn cannot_see_payments_to_someone_else() {
        let bundle = simulate::payment(BundleVersion::ironwood_v3(), ivk().address_at(0u32), 1, MEMO).unwrap();
        assert_eq!(payments_in("ironwood", &bundle, &ivk()), vec![]);
    }

    #[test]
    fn compact_scan_flags_only_our_transactions_in_the_right_pool() {
        let ivk = ivk();
        let bundle = simulate::payment(BundleVersion::ironwood_v3(), ivk.address_at(0u32), 1, MEMO).unwrap();
        let tx = CompactTx { ironwood_actions: compact(&bundle), ..Default::default() };
        assert!(is_ours(&tx, &ivk.prepare()));
        assert!(!is_ours(&tx, &new_key().unwrap().0.orchard().clone().unwrap().prepare()));
        let wrong_pool = CompactTx { actions: compact(&bundle), ..Default::default() };
        assert!(!is_ours(&wrong_pool, &ivk.prepare()));
    }

    #[test]
    fn viewing_key_round_trips_through_its_text_form() {
        let (uivk, _) = new_key().unwrap();
        let text = uivk.encode(&TEST_NETWORK).unwrap();
        let decoded = UnifiedIncomingViewingKey::decode(&TEST_NETWORK, &text).unwrap();
        assert_eq!(decoded.orchard(), uivk.orchard());
    }

    /// Needs the network: `cargo test --release -- --ignored`. Guards against a Zcash upgrade
    /// changing the transaction format under us.
    #[tokio::test]
    #[ignore = "needs network"]
    async fn parses_recent_ironwood_transactions_from_live_testnet() {
        let mut client = connect("https://testnet.zec.rocks:443").await.unwrap();
        let tip = client.get_latest_block(ChainSpec {}).await.unwrap().into_inner().height;
        let block = |height| Some(BlockId { height, hash: vec![] });
        let range = BlockRange { start: block(tip - 500), end: block(tip), pool_types: vec![PoolType::Ironwood.into()] };
        let mut blocks = client.get_block_range(range).await.unwrap().into_inner();
        let mut found = vec![];
        while let Some(b) = blocks.message().await.unwrap() {
            found.extend(b.vtx.into_iter().filter(|tx| !tx.ironwood_actions.is_empty()).map(|tx| (b.height, tx)));
        }
        assert!(!found.is_empty(), "no Ironwood transactions in the last 500 blocks");
        for (height, compact) in found.iter().rev().take(5) {
            let filter = TxFilter { block: None, index: 0, hash: compact.txid.clone() };
            let raw = client.get_transaction(filter).await.unwrap().into_inner().data;
            let branch = BranchId::for_height(&TEST_NETWORK, u32::try_from(*height).unwrap().into());
            let tx = Transaction::read(raw.as_slice(), branch).unwrap();
            assert_eq!(tx.txid().as_ref(), compact.txid.as_slice());
            assert_eq!(tx.ironwood_bundle().unwrap().actions().len(), compact.ironwood_actions.len());
            println!("parsed {} at {height}", display_txid(&compact.txid));
        }
    }
}
