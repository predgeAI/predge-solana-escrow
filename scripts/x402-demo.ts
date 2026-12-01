/**
 * x402 + Predge escrow demo on Solana devnet, two runs:
 *   good: seller delivers the report      -> Predge verdict "paid as agreed" -> seller paid
 *   bad:  seller takes payment, sends {}  -> Predge verdict "refund"          -> buyer refunded
 *
 * Roles in one process: seller HTTP server (localhost), buyer agent, Predge verifier.
 * Prints explorer links and writes deployments/devnet-x402-demo.json (no secrets).
 *
 * Env: PAYER (funded devnet keypair, acts as buyer), VERIFIER (test verifier key), RPC.
 */
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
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
import { PROGRAM_ID, escrowProgram, settleWithVerdictIxs } from "../client";
import { payAndFetch } from "../x402/buyer-agent";
import { startSeller } from "../x402/seller-server";
import { judge } from "../x402/verifier";

const RPC = process.env.RPC ?? "https://api.devnet.solana.com";
const PAYER = process.env.PAYER ?? path.join(os.homedir(), ".config/solana/predge-devnet.json");
const VERIFIER =
  process.env.VERIFIER ?? path.join(os.homedir(), ".config/solana/predge-escrow/test-verifier.json");
const PORT = Number(process.env.PORT ?? 4021);
const PRICE = 250_000n; // 0.25 tUSDC

const txl = (s: string) => `https://explorer.solana.com/tx/${s}?cluster=devnet`;
const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
function loadOrCreate(p: string): Keypair {
  if (fs.existsSync(p)) return load(p);
  const kp = Keypair.generate();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return kp;
}
const bal = async (conn: Connection, a: PublicKey) => (await getAccount(conn, a, "confirmed")).amount;

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const buyer = load(PAYER);
  const verifier = loadOrCreate(VERIFIER);
  const seller = Keypair.generate();

  // Test token standing in for devnet USDC (Circle's devnet faucet is browser-only).
  const mint = await createMint(conn, buyer, buyer.publicKey, null, 6);
  const buyerToken = getAssociatedTokenAddressSync(mint, buyer.publicKey);
  const sellerToken = getAssociatedTokenAddressSync(mint, seller.publicKey);
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(buyer.publicKey, buyerToken, buyer.publicKey, mint),
      createAssociatedTokenAccountIdempotentInstruction(buyer.publicKey, sellerToken, seller.publicKey, mint),
    ),
    [buyer],
    { commitment: "confirmed" },
  );
  await mintTo(conn, buyer, mint, buyerToken, buyer, 1_000_000n);

  const baseUrl = `http://127.0.0.1:${PORT}`;
  const server = await startSeller(
    { conn, seller: seller.publicKey, mint, verifier: verifier.publicKey, priceBaseUnits: PRICE, baseUrl },
    PORT,
  );
  console.log(`program  ${PROGRAM_ID.toBase58()}`);
  console.log(`seller   ${seller.publicKey.toBase58()}  serving ${baseUrl}`);
  console.log(`buyer    ${buyer.publicKey.toBase58()}`);
  console.log(`verifier ${verifier.publicKey.toBase58()} (test key)`);
  console.log(`mint     ${mint.toBase58()} (tUSDC)\n`);

  const runs = [
    { name: "good-delivery", path: "/api/report?topic=SOL%2FUSDC" },
    { name: "empty-delivery", path: "/api/report-flaky?topic=SOL%2FUSDC" },
  ];
  const results: Record<string, unknown>[] = [];
  const recordsDir = path.join(__dirname, "..", "deployments", "x402-records");
  fs.mkdirSync(recordsDir, { recursive: true });

  try {
    for (const r of runs) {
      console.log(`[${r.name}] GET ${r.path}`);
      const sellerBefore = await bal(conn, sellerToken);
      const buyerBefore = await bal(conn, buyerToken);

      // 1. buyer agent: 402 -> lock price in escrow -> retry with X-PAYMENT
      const paid = await payAndFetch(conn, buyer, baseUrl + r.path, {
        maxPrice: 1_000_000n,
        trustedVerifiers: [verifier.publicKey.toBase58()],
      });
      console.log(`  402 -> escrow ${paid.escrow.toBase58()}`);
      console.log(`  escrow funded   ${txl(paid.createTx)}`);
      console.log(`  response ${paid.status}: ${paid.body.slice(0, 80)}`);

      // 2. Predge verifier: check delivery vs terms, sign verdict
      const { record, signed, refundAmount } = await judge(
        conn, verifier, paid.escrow, paid.requirements, paid.status, paid.body,
      );
      fs.writeFileSync(path.join(recordsDir, `${r.name}.json`), JSON.stringify(record, null, 2) + "\n");
      console.log(`  verdict ${record.payload.outcome} (refund ${refundAmount}), record hash ${record.content_hash.slice(0, 16)}...`);

      // 3. settle on chain (anyone can submit; here the buyer agent does)
      const settleTx = await sendAndConfirmTransaction(
        conn,
        new Transaction().add(...(await settleWithVerdictIxs(escrowProgram(conn), { buyer: buyer.publicKey, buyerToken, sellerToken }, signed))),
        [buyer],
        { commitment: "confirmed" },
      );
      console.log(`  settled         ${txl(settleTx)}`);
      const e = await escrowProgram(conn).account.escrow.fetch(paid.escrow, "confirmed");
      const sellerDelta = (await bal(conn, sellerToken)) - sellerBefore;
      const buyerDelta = (await bal(conn, buyerToken)) - buyerBefore;
      console.log(`  seller +${sellerDelta}, buyer net ${buyerDelta}, escrow status ${e.status}\n`);
      results.push({
        run: r.name,
        resource: paid.requirements.resource,
        escrow: paid.escrow.toBase58(),
        response_status: paid.status,
        outcome: record.payload.outcome,
        refund_amount: refundAmount.toString(),
        escrow_status: e.status,
        seller_delta: sellerDelta.toString(),
        buyer_net_delta: buyerDelta.toString(),
        evidence_hash: record.content_hash,
        create_tx: paid.createTx,
        settle_tx: settleTx,
      });
    }
  } finally {
    server.close();
  }

  const out = {
    cluster: "devnet",
    program_id: PROGRAM_ID.toBase58(),
    mint: mint.toBase58(),
    price: PRICE.toString(),
    buyer: buyer.publicKey.toBase58(),
    seller: seller.publicKey.toBase58(),
    test_verifier: verifier.publicKey.toBase58(),
    ran_at: new Date().toISOString(),
    results,
  };
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "devnet-x402-demo.json"), JSON.stringify(out, null, 2) + "\n");
  console.log("wrote deployments/devnet-x402-demo.json");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
