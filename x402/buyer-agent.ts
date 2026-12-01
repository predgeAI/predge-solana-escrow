/**
 * Buyer agent: calls an x402 endpoint, and on 402 with the `predge-escrow`
 * scheme locks the price in a Predge escrow, then retries with X-PAYMENT.
 */
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PROGRAM_ID, createEscrowIx, escrowProgram } from "../client";
import {
  EscrowPaymentPayload,
  NETWORK,
  PaymentRequirements,
  SCHEME,
  b64json,
  termsHash,
} from "./protocol";

export interface PaidResponse {
  status: number;
  body: string;
  requirements: PaymentRequirements;
  escrow: PublicKey;
  nonce: bigint;
  createTx: string;
  paymentResponse: unknown;
}

export interface BuyerPolicy {
  maxPrice: bigint; // refuse to pay more than this
  trustedVerifiers: string[]; // only escrow under these Predge keys
}

export async function payAndFetch(
  conn: Connection,
  buyer: Keypair,
  url: string,
  policy: BuyerPolicy,
): Promise<PaidResponse> {
  const first = await fetch(url);
  if (first.status !== 402) throw new Error(`expected 402, got ${first.status}`);
  const challenge = (await first.json()) as { accepts: PaymentRequirements[] };
  const req = challenge.accepts.find((a) => a.scheme === SCHEME && a.network === NETWORK);
  if (!req) throw new Error("no predge-escrow option offered");

  // Policy checks an agent must do before locking money.
  if (BigInt(req.maxAmountRequired) > policy.maxPrice) throw new Error("price above policy");
  if (req.extra.escrowProgram !== PROGRAM_ID.toBase58()) throw new Error("unknown escrow program");
  if (!policy.trustedVerifiers.includes(req.extra.verifier)) throw new Error("untrusted verifier");
  const th = termsHash(req);
  if (th.toString("hex") !== req.extra.termsHash) throw new Error("terms hash does not match the offered terms");

  const mint = new PublicKey(req.asset);
  const nonce = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  const { ix, escrow } = await createEscrowIx(escrowProgram(conn), {
    buyer: buyer.publicKey,
    seller: new PublicKey(req.payTo),
    mint,
    buyerToken: getAssociatedTokenAddressSync(mint, buyer.publicKey),
    nonce,
    amount: BigInt(req.maxAmountRequired),
    termsHash: th,
    verifier: new PublicKey(req.extra.verifier),
    deadline: BigInt(Math.floor(Date.now() / 1000) + req.extra.deadlineSeconds),
  });
  const createTx = await sendAndConfirmTransaction(conn, new Transaction().add(ix), [buyer], {
    commitment: "confirmed",
  });

  const payment: EscrowPaymentPayload = {
    x402Version: 1,
    scheme: SCHEME,
    network: NETWORK,
    payload: { escrow: escrow.toBase58(), createTx },
  };
  const paid = await fetch(url, { headers: { "X-PAYMENT": b64json(payment) } });
  const pr = paid.headers.get("x-payment-response");
  return {
    status: paid.status,
    body: await paid.text(),
    requirements: req,
    escrow,
    nonce,
    createTx,
    paymentResponse: pr ? JSON.parse(Buffer.from(pr, "base64").toString("utf8")) : null,
  };
}
