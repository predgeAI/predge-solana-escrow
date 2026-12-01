/**
 * Predge verifier step: check what the seller delivered against the terms the
 * escrow was opened under, write a predge-attest-v1 style record, and sign the
 * on-chain verdict. Here the check is simple and deterministic: the response
 * must be HTTP 200, a JSON object, with every required field present and
 * non-empty. Pass = paid as agreed; fail = full refund.
 */
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";
import { SignedVerdict, escrowProgram, sha256, signVerdict } from "../client";
import { PaymentRequirements, canonicalJson, termsHash } from "./protocol";

export interface DeliveryCheck {
  name: string;
  ok: boolean;
}

export interface VerdictRecord {
  version: "predge-attest-v1";
  kind: "escrow_verdict";
  payload: Record<string, unknown>;
  canonical: string;
  content_hash: string;
  signature: string;
  public_key: string;
}

export function checkDelivery(req: PaymentRequirements, status: number, body: string): DeliveryCheck[] {
  const checks: DeliveryCheck[] = [{ name: "http_200", ok: status === 200 }];
  let json: unknown = null;
  try {
    json = JSON.parse(body);
  } catch {
    /* not JSON */
  }
  const obj = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : null;
  checks.push({ name: "json_object", ok: obj !== null && Object.keys(obj).length > 0 });
  for (const f of req.extra.requiredFields) {
    const v = obj?.[f];
    const ok = v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);
    checks.push({ name: `field:${f}`, ok });
  }
  return checks;
}

export async function judge(
  conn: Connection,
  verifierKey: Keypair,
  escrow: PublicKey,
  req: PaymentRequirements,
  status: number,
  body: string,
): Promise<{ record: VerdictRecord; signed: SignedVerdict; refundAmount: bigint }> {
  const e = await escrowProgram(conn).account.escrow.fetch(escrow, "confirmed");
  const th = termsHash(req);
  if (!Buffer.from(e.termsHash).equals(th)) throw new Error("escrow was not opened under these terms");
  if (!e.verifier.equals(verifierKey.publicKey)) throw new Error("escrow names another verifier");

  const checks = checkDelivery(req, status, body);
  const pass = checks.every((c) => c.ok);
  const amount = BigInt(e.amount.toString());
  const refundAmount = pass ? 0n : amount;

  const payload = {
    escrow: escrow.toBase58(),
    network: req.network,
    resource: req.resource,
    terms_hash: th.toString("hex"),
    response_status: status,
    response_sha256: sha256(body).toString("hex"),
    checks,
    outcome: pass ? "paid_as_agreed" : "refund",
    amount: amount.toString(),
    refund_amount: refundAmount.toString(),
    checked_at: new Date().toISOString(),
  };
  const canonical = canonicalJson(payload);
  const contentHash = sha256(canonical);
  const record: VerdictRecord = {
    version: "predge-attest-v1",
    kind: "escrow_verdict",
    payload,
    canonical,
    content_hash: contentHash.toString("hex"),
    signature: Buffer.from(nacl.sign.detached(Buffer.from(canonical), verifierKey.secretKey)).toString("hex"),
    public_key: verifierKey.publicKey.toBuffer().toString("hex"),
  };
  const signed = signVerdict(
    {
      escrow,
      termsHash: th,
      nonce: BigInt(e.nonce.toString()),
      amount,
      refundAmount,
      evidenceHash: contentHash,
    },
    verifierKey,
  );
  return { record, signed, refundAmount };
}
