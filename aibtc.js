#!/usr/bin/env node
const crypto = require("crypto");
const axios  = require("axios");
const fs     = require("fs");
const path   = require("path");
const { Worker, isMainThread, parentPort, workerData } = require("worker_threads");

// ─── Fast EC ─────────────────────────────────────────────────────────────────
let fastPubkey;
try {
    const secp   = require("secp256k1");
    const keccak = require("keccak");
    fastPubkey = (privBuf) => {
        const pubRaw = secp.publicKeyCreate(Buffer.from(privBuf), false);
        const pub    = Buffer.from(pubRaw).slice(1);
        const hash   = keccak("keccak256").update(pub).digest();
        return "0x" + hash.slice(12).toString("hex");
    };
    if (isMainThread) console.log("\x1b[32m⚡ Native secp256k1 — FAST MODE\x1b[0m");
} catch(e) {
    const { ethers } = require("ethers");
    fastPubkey = (privBuf) => {
        const sk = new ethers.SigningKey("0x" + privBuf.toString("hex"));
        return ethers.computeAddress(sk.publicKey).toLowerCase();
    };
    if (isMainThread) console.log("\x1b[33m⚠ Fallback ethers (slower)\x1b[0m");
}

const N = BigInt("0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141");
const CONFIG = {
    prefix:      "a1b7c",
    apiEndpoint: "http://52.44.108.84:8084/new/record",
    statsFile:   path.join(__dirname, ".aibtc.stats"),
};
const C = {
    reset:"\x1b[0m", green:"\x1b[32m", yellow:"\x1b[33m",
    blue:"\x1b[34m", cyan:"\x1b[36m", red:"\x1b[31m"
};

function log(msg, c="reset") {
    const ts = new Date().toISOString();
    console.log(C[c] + msg + C.reset);
    try { fs.appendFileSync(path.join(__dirname,".aibtc.log"), "["+ts+"] "+msg+"\n"); } catch(_){}
}
function save(s) { try { fs.writeFileSync(CONFIG.statsFile, JSON.stringify(s,null,2)); } catch(_){} }
function load() {
    try { return JSON.parse(fs.readFileSync(CONFIG.statsFile,"utf8")); } catch(_){}
    return { totalHashes:0, found:0, accepted:0, rejected:0, startTime:null, wallet:null };
}

// ─── Fast address generation ──────────────────────────────────────────────────
// ✅ كنبنيو buffer مرة وحدة، وكنبدلو فقط الseeds
function makeAddrGen(wallet) {
    const walletBuf = Buffer.from(wallet.toLowerCase(), "utf8");
    const cb        = Buffer.allocUnsafe(walletBuf.length + 16);
    walletBuf.copy(cb, 0);
    return function genAddr(seed1Big, seed2) {
        cb.writeBigInt64BE(seed1Big, walletBuf.length);
        cb.writeBigInt64BE(BigInt(seed2), walletBuf.length + 8);
        const hash = crypto.createHash("sha256").update(cb).digest();
        let pk = BigInt("0x" + hash.toString("hex")) % N;
        if (pk === 0n) pk = 1n;
        const privBuf = Buffer.from(pk.toString(16).padStart(64,"0"), "hex");
        return fastPubkey(privBuf);
    };
}

async function submit(wallet, seed1, seed2) {
    try {
        const res = await axios.post(CONFIG.apiEndpoint,
            { address: wallet, seed1: seed1.toString(), seed2 },
            { timeout: 10000, headers: { "Content-Type": "application/json" } }
        );
        const data = res.data, raw = JSON.stringify(data).toLowerCase();
        const ok = data && (
            data.code===0 || data.success===true ||
            data.status==="ok" || data.status==="success" ||
            raw==='"ok"' || raw==='"success"' ||
            raw.includes("success")
        ) && !(
            data.success===false || data.error!==undefined ||
            data.status==="error" || data.code===1 ||
            raw.includes("invalid") || raw.includes("reject") || raw.includes("duplicate")
        );
        return { ok, raw: JSON.stringify(data) };
    } catch(e) {
        return { ok:false, raw: e.response ? JSON.stringify(e.response.data) : e.message };
    }
}

// ─── WORKER ───────────────────────────────────────────────────────────────────
if (!isMainThread) {
    const { wallet, prefix, threadId } = workerData;
    const genAddr = makeAddrGen(wallet);
    const REPORT_EVERY = 10_000;
    let hashes = 0;

    // كل thread عندو offset ديالو
    const THREAD_OFFSET = BigInt(threadId) * 1_000_000_000n;

    while (true) {
        // seed1 كبير — كنحسبو مرة ونديرو loop على seed2
        const seed1Big = BigInt(Date.now()) + THREAD_OFFSET +
                         BigInt(Math.floor(Math.random() * 1_000_000));

        for (let seed2 = 0; seed2 < 2_000_000; seed2++) {
            const addr   = genAddr(seed1Big, seed2);
            const addr10 = addr.slice(2, 12); // first 10 hex chars
            hashes++;

            if (hashes % REPORT_EVERY === 0) {
                parentPort.postMessage({ type:"hashes", count: REPORT_EVERY });
            }

            if (addr10.includes(prefix)) {
                parentPort.postMessage({
                    type:"found", addr,
                    seed1: seed1Big.toString(), seed2
                });
                // small pause before continuing
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
            }
        }
    }
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────
async function mine(wallet) {
    const { ethers } = require("ethers");
    if (!ethers.isAddress(wallet)) {
        log("❌ Invalid wallet: " + wallet, "red"); process.exit(1);
    }

    const NUM_THREADS = require("os").cpus().length;
    const stats = load();
    stats.startTime = Date.now();
    stats.wallet = wallet;
    save(stats);

    console.log("\n" + C.cyan +
        "╔══════════════════════════════════════════════════════════╗\n" +
        "║    ⛏️  AIBTC MINER v5.1 - OPTIMIZED MULTI-THREAD ⛏️     ║\n" +
        "╚══════════════════════════════════════════════════════════╝"
    + C.reset + "\n");
    log("🔷 Wallet  : " + wallet, "blue");
    log("🔷 Threads : " + NUM_THREADS, "blue");
    log("🔷 Prefix  : [" + CONFIG.prefix + "]", "blue");
    console.log("");

    let totalHashes = 0, found = 0, accepted = 0, rejected = 0;
    const startTime = Date.now();

    const workers = [];
    for (let i = 0; i < NUM_THREADS; i++) {
        const w = new Worker(__filename, {
            workerData: { wallet, prefix: CONFIG.prefix, threadId: i }
        });

        w.on("message", async (msg) => {
            if (msg.type === "hashes") {
                totalHashes += msg.count;
                const secs = (Date.now() - startTime) / 1000;
                const hps  = Math.floor(totalHashes / secs);
                const hpsStr = hps > 1_000_000
                    ? (hps/1_000_000).toFixed(2) + " MH/s"
                    : (hps/1000).toFixed(1) + " KH/s";
                process.stdout.write(
                    "\r" + C.cyan +
                    "⛏️  " + totalHashes.toLocaleString() +
                    " | " + hpsStr +
                    " | T:" + NUM_THREADS +
                    " | Found:" + found +
                    " | " + C.green + "✓" + accepted + C.cyan +
                    " | " + C.red + "✗" + rejected + C.reset + "   "
                );
            } else if (msg.type === "found") {
                found++;
                console.log("");
                log("🎯 MATCH! addr:" + msg.addr, "green");
                log("   seed1:" + msg.seed1 + " seed2:" + msg.seed2, "yellow");

                const r = await submit(wallet, msg.seed1, msg.seed2);
                log("📨 " + r.raw, r.ok ? "green" : "red");
                if (r.ok) { accepted++; log("✅ ACCEPTED! (" + accepted + ")", "green"); }
                else       { rejected++; log("❌ REJECTED (" + rejected + ")", "red"); }

                const s = load();
                s.totalHashes = (s.totalHashes||0) + totalHashes;
                s.found    = (s.found||0) + found;
                s.accepted = (s.accepted||0) + accepted;
                s.rejected = (s.rejected||0) + rejected;
                save(s);
            }
        });

        w.on("error", e => log("Worker error: " + e.message, "red"));
        workers.push(w);
    }

    log("✅ " + NUM_THREADS + " threads mining... Ctrl+C to stop", "green");
    console.log("");

    process.on("SIGINT",  () => { workers.forEach(w=>w.terminate()); process.exit(0); });
    process.on("SIGTERM", () => { workers.forEach(w=>w.terminate()); process.exit(0); });
    await new Promise(() => {});
}

// ─── CLI ──────────────────────────────────────────────────────────────────────
const cmd = process.argv[2];
if (cmd === "run-single") {
    const walletsStr  = process.argv[3] || "";
    const walletIndex = parseInt(process.argv[4], 10) || 0;
    const wallets     = walletsStr.split(",").map(w=>w.trim()).filter(Boolean);
    const wallet      = wallets[walletIndex];
    if (!wallet) { log("❌ Wallet index " + walletIndex + " not found!", "red"); process.exit(1); }
    mine(wallet);
} else if (cmd === "run") {
    const wallet = process.argv[3];
    if (!wallet) { console.log("Usage: node aibtc.js run <WALLET>"); process.exit(1); }
    mine(wallet);
} else {
    console.log("Usage:");
    console.log("  node aibtc.js run-single <WALLETS_CSV> <INDEX>");
    console.log("  node aibtc.js run <WALLET>");
    process.exit(0);
}
