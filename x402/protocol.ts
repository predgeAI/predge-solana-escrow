/**
 * x402 "predge-escrow" scheme on Solana.
 *
 * The 402 response is a normal x402 v1 body. Instead of `exact` (pay the
 * seller directly), the seller offers `predge-escrow`: the buyer locks the
 * price in a Predge escrow whose seller is `payTo`, then retries the request
 * with an X-PAYMENT header that names the escrow. The seller checks the escrow
 * on chain before serving. Predge later checks the delivery against the terms
 * and settles the escrow with a signed verdict.
 */
import { sha256 } from "../client";

export const SCHEME = "predge-escrow";
export const NETWORK = "solana-devnet";

export interface EscrowExtra {
  escrowProgram: string; // program id
  verifier: string; // Predge verifier ed25519 key (base58)
  deadlineSeconds: number; // escrow deadline, from creation
  requiredFields: string[]; // what a valid delivery must contain (checked by the verifier)
  termsHash: string; // hex sha256 of canonicalJson(termsOf(requirement))
}

/** One entry of `accepts` in a 402 body (x402 v1 PaymentRequirements). */
export interface PaymentRequirements {
  scheme: typeof SCHEME;
  network: typeof NETWORK;
  maxAmountRequired: string; // base units of `asset`
  asset: string; // SPL mint
  payTo: string; // seller wallet; becomes the escrow's seller
  resource: string;
  description: string;
  mimeType: string;
  maxTimeoutSeconds: number;
  extra: EscrowExtra;
}

/** X-PAYMENT header body (base64 JSON). */
export interface EscrowPaymentPayload {
  x402Version: 1;
  scheme: typeof SCHEME;
  network: typeof NETWORK;
  payload: { escrow: string; createTx: string };
}

/** Canonical JSON: sorted keys, no whitespace (same rule as predge-attest-v1). */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

/** The fields that make up the agreed terms; their hash goes on chain. */
export function termsOf(r: Omit<PaymentRequirements, "extra"> & { extra: Omit<EscrowExtra, "termsHash"> }) {
  return {
    scheme: r.scheme,
    network: r.network,
    asset: r.asset,
    payTo: r.payTo,
    maxAmountRequired: r.maxAmountRequired,
    resource: r.resource,
    mimeType: r.mimeType,
    escrowProgram: r.extra.escrowProgram,
    verifier: r.extra.verifier,
    deadlineSeconds: r.extra.deadlineSeconds,
    requiredFields: r.extra.requiredFields,
  };
}

export function termsHash(r: Parameters<typeof termsOf>[0]): Buffer {
  return sha256(canonicalJson(termsOf(r)));
}

export const b64json = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
export const unb64json = <T>(s: string): T => JSON.parse(Buffer.from(s, "base64").toString("utf8")) as T;
