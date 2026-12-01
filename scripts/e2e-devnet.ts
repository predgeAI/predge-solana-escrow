/**
 * End-to-end run on devnet:
 *   1. a test SPL mint ("tUSDC", 6 decimals) and token accounts
 *   2. four escrows: pay as agreed, partial refund, full refund, timeout
 *   3. a verdict signed with a TEST verifier key, checked on chain through the
 *      Ed25519SigVerify precompile
 * Prints explorer links and writes deployments/devnet-e2e.json (no secrets).
 *
 * Env:
 *   PAYER     path to a funded devnet keypair (default ~/.config/solana/predge-devnet.json)
 *   VERIFIER  path to the test verifier keypair (default ~/.config/solana/predge-escrow/test-verifier.json,
 *             created if missing)
 *   RPC       devnet RPC URL (default https://api.devnet.solana.com)
 */
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createMint,
  getAccount,
  getAssociatedTokenAddressSync,
  mintTo,
} from "@solana/spl-token";
import fs from "fs";
import os from "os";
import path from "path";
import {
  PROGRAM_ID,
  createEscrowIx,
  escrowProgram,
  settleWithVerdictIxs,
  sha256,
  signVerdict,
  timeoutRefundIx,
} from "../client";

const RPC = process.env.RPC ?? "https://api.devnet.solana.com";
const PAYER = process.env.PAYER ?? path.join(os.homedir(), ".config/solana/predge-devnet.json");
const VERIFIER =
  process.env.VERIFIER ?? path.join(os.homedir(), ".config/solana/predge-escrow/test-verifier.json");

const tx = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const acct = (a: PublicKey) => `https://explorer.solana.com/address/${a.toBase58()}?cluster=devnet`;

function loadKeypair(p: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
}

function loadOrCreateKeypair(p: string): Keypair {
  if (fs.existsSync(p)) return loadKeypair(p);
  const kp = Keypair.generate();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return kp;
}

/** Canonical JSON (sorted keys), the same rule predge-attest-v1 uses. */
function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const payer = loadKeypair(PAYER); // acts as the buyer's agent
  const verifier = loadOrCreateKeypair(VERIFIER); // TEST key, not a production Predge key
  const seller = Keypair.generate(); // the paid API / service; only receives tokens
  const program = escrowProgram(conn);

  const send = async (ixs: TransactionInstruction[]) =>
    sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [payer], { commitment: "confirmed" });

  console.log(`program   ${PROGRAM_ID.toBase58()}  ${acct(PROGRAM_ID)}`);
  console.log(`buyer     ${payer.publicKey.toBase58()}`);
  console.log(`seller    ${seller.publicKey.toBase58()}`);
  console.log(`verifier  ${verifier.publicKey.toBase58()} (test key)`);
  console.log(`balance   ${(await conn.getBalance(payer.publicKey)) / 1e9} SOL\n`);

  const mint = await createMint(conn, payer, payer.publicKey, null, 6);
  console.log(`mint tUSDC ${mint.toBase58()}  ${acct(mint)}`);
  const buyerToken = getAssociatedTokenAddressSync(mint, payer.publicKey);
  const sellerToken = getAssociatedTokenAddressSync(mint, seller.publicKey);
  await send([
    createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, buyerToken, payer.publicKey, mint),
    createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, sellerToken, seller.publicKey, mint),
  ]);
  await mintTo(conn, payer, mint, buyerToken, payer, 10_000_000n);

  const parties = { buyer: payer.publicKey, buyerToken, sellerToken };
  const baseNonce = BigInt(Date.now());
  const results: Record<string, unknown>[] = [];

  const scenarios: { name: string; amount: bigint; refund: bigint | null; ttl: number; reason: string }[] = [
    { name: "pay", amount: 1_000_000n, refund: 0n, ttl: 3600, reason: "delivered as agreed" },
    { name: "split", amount: 1_000_000n, refund: 400_000n, ttl: 3600, reason: "2 of 5 results failed the schema" },
    { name: "refund", amount: 1_000_000n, refund: 1_000_000n, ttl: 3600, reason: "endpoint returned 5xx after payment" },
    { name: "timeout", amount: 500_000n, refund: null, ttl: 20, reason: "no verdict before the deadline" },
  ];

  for (const [i, s] of scenarios.entries()) {
    const nonce = baseNonce + BigInt(i);
    const terms = {
      scheme: "x402-exact",
      network: "solana-devnet",
      asset: mint.toBase58(),
      payTo: seller.publicKey.toBase58(),
      maxAmountRequired: s.amount.toString(),
      resource: `https://api.example.com/report/${nonce}`,
    };
    const termsHash = sha256(canonicalJson(terms));
    const now = BigInt(Math.floor(Date.now() / 1000));
    const { ix, escrow } = await createEscrowIx(program, {
      buyer: payer.publicKey,
      seller: seller.publicKey,
      mint,
      buyerToken,
      nonce,
      amount: s.amount,
      termsHash,
      verifier: verifier.publicKey,
      deadline: now + BigInt(s.ttl),
    });
    const createSig = await send([ix]);
    console.log(`\n[${s.name}] escrow ${escrow.toBase58()}`);
    console.log(`  create   ${tx(createSig)}`);

    let settleSig: string;
    let evidenceHash: string | null = null;
    if (s.refund !== null) {
      // The record Predge signs off chain; its hash is bound into the on-chain verdict.
      const record = {
        version: "predge-attest-v1",
        kind: "escrow_verdict",
        escrow: escrow.toBase58(),
        terms_hash: termsHash.toString("hex"),
        amount: s.amount.toString(),
        refund_amount: s.refund.toString(),
        reason: s.reason,
      };
      const ev = sha256(canonicalJson(record));
      evidenceHash = ev.toString("hex");
      const sv = signVerdict(
        { escrow, termsHash, nonce, amount: s.amount, refundAmount: s.refund, evidenceHash: ev },
        verifier,
      );
      settleSig = await send(await settleWithVerdictIxs(program, parties, sv));
      console.log(`  settle   ${tx(settleSig)}  (refund ${s.refund} of ${s.amount})`);
    } else {
      console.log(`  waiting ${s.ttl + 5}s for the deadline...`);
      await sleep((s.ttl + 5) * 1000);
      settleSig = await send([await timeoutRefundIx(program, { escrow, ...parties })]);
      console.log(`  timeout  ${tx(settleSig)}`);
    }
    const state = await program.account.escrow.fetch(escrow);
    console.log(`  status   ${state.status}  refund_amount ${state.refundAmount.toString()}`);
    results.push({
      scenario: s.name,
      escrow: escrow.toBase58(),
      amount: s.amount.toString(),
      refund_amount: state.refundAmount.toString(),
      status: state.status,
      evidence_hash: evidenceHash,
      create_tx: createSig,
      settle_tx: settleSig,
    });
  }

  const sellerBal = (await getAccount(conn, sellerToken)).amount;
  const buyerBal = (await getAccount(conn, buyerToken)).amount;
  console.log(`\nseller tUSDC ${sellerBal}  buyer tUSDC ${buyerBal}`);

  const out = {
    cluster: "devnet",
    program_id: PROGRAM_ID.toBase58(),
    mint: mint.toBase58(),
    buyer: payer.publicKey.toBase58(),
    seller: seller.publicKey.toBase58(),
    test_verifier: verifier.publicKey.toBase58(),
    ran_at: new Date().toISOString(),
    final_balances: { seller: sellerBal.toString(), buyer: buyerBal.toString() },
    results,
  };
  fs.mkdirSync(path.join(__dirname, "..", "deployments"), { recursive: true });
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "devnet-e2e.json"), JSON.stringify(out, null, 2) + "\n");
  console.log("wrote deployments/devnet-e2e.json");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
