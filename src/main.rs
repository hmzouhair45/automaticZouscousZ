use sha2::{Sha256, Digest};
use secp256k1::{Secp256k1, SecretKey};
use tiny_keccak::{Hasher, Keccak};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use crossbeam_channel::bounded;
use num_bigint::BigUint;

// ─────────────────────────────────────────────────────────────────────────────
const PREFIX:        &str = "a1b7c";
const API_ENDPOINT:  &str = "http://52.44.108.84:8084/new/record";
const RATE_LIMIT:    u64  = 100;   // cooldown بعد كل 100 accepted
const COOLDOWN_SECS: u64  = 65;    // ثواني ننتظرو
const MAX_RETRIES:   u32  = 5;     // محاولات قبل نتخلاو من match
const RETRY_DELAY:   u64  = 15;    // ثواني بين retries
// ─────────────────────────────────────────────────────────────────────────────

fn get_n() -> BigUint {
    BigUint::parse_bytes(
        b"FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141",
        16,
    ).unwrap()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn gen_addr(
    wallet_bytes: &[u8],
    seed1: u64,
    seed2: u32,
    secp: &Secp256k1<secp256k1::All>,
    n: &BigUint,
) -> String {
    let mut input = Vec::with_capacity(wallet_bytes.len() + 16);
    input.extend_from_slice(wallet_bytes);
    input.extend_from_slice(&seed1.to_be_bytes());
    input.extend_from_slice(&(seed2 as u64).to_be_bytes());

    let hash   = Sha256::digest(&input);
    let pk_int = BigUint::from_bytes_be(&hash) % n;
    let pk_val = if pk_int == BigUint::ZERO { BigUint::from(1u32) } else { pk_int };

    let b = pk_val.to_bytes_be();
    let mut pk_bytes = [0u8; 32];
    pk_bytes[32 - b.len()..].copy_from_slice(&b);

    let sk      = SecretKey::from_slice(&pk_bytes).expect("invalid key");
    let pub_key = sk.public_key(secp).serialize_uncompressed();

    let mut keccak = Keccak::v256();
    let mut output = [0u8; 32];
    keccak.update(&pub_key[1..]);
    keccak.finalize(&mut output);

    format!("0x{}", hex::encode(&output[12..]))
}

async fn submit(wallet: &str, seed1: u64, seed2: u32) -> bool {
    let client = reqwest::Client::new();
    let body   = serde_json::json!({
        "address": wallet,
        "seed1":   seed1,
        "seed2":   seed2
    });
    match client
        .post(API_ENDPOINT)
        .json(&body)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
    {
        Ok(res) => {
            if let Ok(data) = res.json::<serde_json::Value>().await {
                let raw = data.to_string().to_lowercase();
                return data["code"]    == 0
                    || data["success"] == true
                    || data["status"]  == "ok"
                    || raw.contains("success");
            }
            false
        }
        Err(_) => false,
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        eprintln!("Usage: aibtc-rust <WALLETS_CSV> <INDEX>");
        std::process::exit(1);
    }

    let wallets: Vec<&str> = args[1].split(',').collect();
    let idx: usize          = args[2].parse().unwrap_or(0);
    let wallet              = wallets.get(idx).expect("Wallet index not found");
    let wallet_str          = wallet.to_string();
    let wallet_bytes: Vec<u8> = wallet_str.to_lowercase().into_bytes();

    let num_threads = num_cpus::get();

    println!("╔══════════════════════════════════════════════╗");
    println!("║     ⚡ AIBTC Rust Miner — FULL OPTIMIZED     ║");
    println!("╚══════════════════════════════════════════════╝");
    println!("🔷 Wallet  [{}]: {}", idx, wallet);
    println!("🔷 Threads    : {}", num_threads);
    println!("🔷 Prefix     : [{}]", PREFIX);
    println!("🔷 Rate limit : {} accepted → cooldown {}s", RATE_LIMIT, COOLDOWN_SECS);
    println!("🔷 Retry      : {} attempts × {}s delay", MAX_RETRIES, RETRY_DELAY);
    println!("✅ Mining started...\n");

    let total_hashes = Arc::new(AtomicU64::new(0));
    let found        = Arc::new(AtomicU64::new(0));
    let accepted     = Arc::new(AtomicU64::new(0));

    let (tx, rx) = bounded::<(u64, u32)>(512);

    // ── Mining threads ────────────────────────────────────────────────────────
    for t in 0..num_threads {
        let tx    = tx.clone();
        let total = Arc::clone(&total_hashes);
        let wb    = wallet_bytes.clone();

        std::thread::spawn(move || {
            // ✅ secp و N مرة وحدة f كل thread — مش f كل hash
            let secp = Secp256k1::new();
            let n    = get_n();
            let mut rng = rand::thread_rng();

            // offset باش ما يكررش نفس seeds مع threads الأخرين
            let thread_offset = (t as u64) * 1_000_000_000;

            loop {
                let seed1 = now_ms()
                    + thread_offset
                    + rand::Rng::gen_range(&mut rng, 0..1_000_000u64);

                for seed2 in 0u32..2_000_000 {
                    let addr = gen_addr(&wb, seed1, seed2, &secp, &n);
                    total.fetch_add(1, Ordering::Relaxed);

                    if addr[2..].contains(PREFIX) {
                        let _ = tx.try_send((seed1, seed2));
                    }
                }
            }
        });
    }

    // ── Stats printer ─────────────────────────────────────────────────────────
    {
        let total   = Arc::clone(&total_hashes);
        let found_c = Arc::clone(&found);
        let acc_c   = Arc::clone(&accepted);
        let start   = now_ms();

        tokio::spawn(async move {
            loop {
                tokio::time::sleep(tokio::time::Duration::from_secs(3)).await;
                let h    = total.load(Ordering::Relaxed);
                let secs = (now_ms() - start) as f64 / 1000.0;
                let hps  = h as f64 / secs;
                let hps_str = if hps >= 1_000_000.0 {
                    format!("{:.2} MH/s", hps / 1_000_000.0)
                } else if hps >= 1_000.0 {
                    format!("{:.1} KH/s", hps / 1_000.0)
                } else {
                    format!("{:.0} H/s", hps)
                };
                print!(
                    "\r⛏️  {} hashes | {} | Found:{} | ✓{}   ",
                    h, hps_str,
                    found_c.load(Ordering::Relaxed),
                    acc_c.load(Ordering::Relaxed)
                );
                use std::io::Write;
                let _ = std::io::stdout().flush();
            }
        });
    }

    // ── Submit loop ───────────────────────────────────────────────────────────
    while let Ok((seed1, seed2)) = rx.recv() {
        found.fetch_add(1, Ordering::Relaxed);
        println!("\n🎯 MATCH! seed1:{} seed2:{}", seed1, seed2);

        for attempt in 1..=MAX_RETRIES {
            let ok = submit(&wallet_str, seed1, seed2).await;

            if ok {
                let acc = accepted.fetch_add(1, Ordering::Relaxed) + 1;
                println!("✅ ACCEPTED! ({})", acc);

                // ✅ cooldown بعد كل RATE_LIMIT accepted
                if acc % RATE_LIMIT == 0 {
                    println!(
                        "\n⏸️  {} accepted — cooldown {}s (rate limit)...",
                        acc, COOLDOWN_SECS
                    );
                    tokio::time::sleep(
                        tokio::time::Duration::from_secs(COOLDOWN_SECS)
                    ).await;
                    println!("▶️  Resuming mining...");
                }
                break;

            } else if attempt < MAX_RETRIES {
                println!(
                    "❌ REJECTED ({}/{}) — retry in {}s...",
                    attempt, MAX_RETRIES, RETRY_DELAY
                );
                tokio::time::sleep(
                    tokio::time::Duration::from_secs(RETRY_DELAY)
                ).await;
            } else {
                println!("❌ REJECTED — skipping after {} attempts", MAX_RETRIES);
            }
        }
    }
}
