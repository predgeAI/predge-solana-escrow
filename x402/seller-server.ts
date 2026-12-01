/**
 * Seller: an HTTP API paid over x402 with the `predge-escrow` scheme.
 *
 *   GET /api/report        -> a research report (good delivery)
 *   GET /api/report-flaky  -> takes payment, returns an empty body (bad delivery)
 *
 * Without X-PAYMENT both answer 402 with the payment requirements. With it, the
 * seller loads the named escrow from chain and serves only if the escrow is
 * open, funded with the price, names this seller, this mint, the agreed
 * verifier and the agreed terms hash, and has enough time left.
 */
import http from "http";
import { Connection, PublicKey } from "@solana/web3.js";
import { PROGRAM_ID, Status, escrowProgram } from "../client";
import {
  EscrowPaymentPayload,
  NETWORK,
  PaymentRequirements,
  SCHEME,
  b64json,
  termsHash,
  unb64json,
} from "./protocol";

export interface SellerConfig {
  conn: Connection;
  seller: PublicKey;
  mint: PublicKey;
  verifier: PublicKey;
  priceBaseUnits: bigint;
  baseUrl: string; // e.g. http://127.0.0.1:4021
  deadlineSeconds?: number;
}

const REQUIRED_FIELDS = ["title", "summary", "sources"];

export function requirementsFor(cfg: SellerConfig, path: string): PaymentRequirements {
  const base = {
    scheme: SCHEME as typeof SCHEME,
    network: NETWORK as typeof NETWORK,
    maxAmountRequired: cfg.priceBaseUnits.toString(),
    asset: cfg.mint.toBase58(),
    payTo: cfg.seller.toBase58(),
    resource: cfg.baseUrl + path,
    description: "Research report on a topic, JSON",
    mimeType: "application/json",
    maxTimeoutSeconds: 60,
    extra: {
      escrowProgram: PROGRAM_ID.toBase58(),
      verifier: cfg.verifier.toBase58(),
      deadlineSeconds: cfg.deadlineSeconds ?? 900,
      requiredFields: REQUIRED_FIELDS,
    },
  };
  return { ...base, extra: { ...base.extra, termsHash: termsHash(base).toString("hex") } };
}

/** Check the escrow on chain against the requirements. Returns an error string or null. */
export async function checkEscrowPayment(
  cfg: SellerConfig,
  req: PaymentRequirements,
  p: EscrowPaymentPayload,
): Promise<string | null> {
  if (p.x402Version !== 1 || p.scheme !== SCHEME || p.network !== NETWORK) return "unsupported payment";
  const program = escrowProgram(cfg.conn);
  let e;
  try {
    e = await program.account.escrow.fetch(new PublicKey(p.payload.escrow), "confirmed");
  } catch {
    return "escrow not found";
  }
  const now = Math.floor(Date.now() / 1000);
  if (e.status !== Status.OPEN) return "escrow not open";
  if (!e.seller.equals(cfg.seller)) return "escrow seller is not payTo";
  if (!e.mint.equals(cfg.mint)) return "wrong asset";
  if (!e.verifier.equals(cfg.verifier)) return "wrong verifier";
  if (BigInt(e.amount.toString()) < BigInt(req.maxAmountRequired)) return "escrow underfunded";
  if (Buffer.from(e.termsHash).toString("hex") !== req.extra.termsHash) return "terms hash mismatch";
  if (e.deadline.toNumber() < now + 120) return "escrow deadline too close";
  return null;
}

export function startSeller(cfg: SellerConfig, port: number): Promise<http.Server> {
  const used = new Set<string>(); // one request per escrow
  const server = http.createServer(async (rq, rs) => {
    const url = new URL(rq.url ?? "/", cfg.baseUrl);
    const routes: Record<string, (topic: string) => unknown> = {
      "/api/report": (topic) => ({
        title: `Settlement risk on ${topic}`,
        summary: `Two of the last ten ${topic} settlements were disputed; both resolved within 48h.`,
        sources: ["https://data.predge.io/", "https://explorer.solana.com/?cluster=devnet"],
      }),
      "/api/report-flaky": () => ({}),
    };
    const route = routes[url.pathname];
    if (!route) {
      rs.writeHead(404).end();
      return;
    }
    const req = requirementsFor(cfg, url.pathname);
    const header = rq.headers["x-payment"];
    if (typeof header !== "string") {
      rs.writeHead(402, { "content-type": "application/json" });
      rs.end(JSON.stringify({ x402Version: 1, error: "X-PAYMENT header is required", accepts: [req] }));
      return;
    }
    let payload: EscrowPaymentPayload;
    try {
      payload = unb64json<EscrowPaymentPayload>(header);
    } catch {
      rs.writeHead(402, { "content-type": "application/json" }).end(JSON.stringify({ x402Version: 1, error: "bad X-PAYMENT", accepts: [req] }));
      return;
    }
    const err = used.has(payload.payload?.escrow) ? "escrow already used" : await checkEscrowPayment(cfg, req, payload);
    if (err) {
      rs.writeHead(402, { "content-type": "application/json" }).end(JSON.stringify({ x402Version: 1, error: err, accepts: [req] }));
      return;
    }
    used.add(payload.payload.escrow);
    const body = JSON.stringify(route(url.searchParams.get("topic") ?? "SOL/USDC"));
    rs.writeHead(200, {
      "content-type": "application/json",
      "x-payment-response": b64json({ success: true, network: NETWORK, escrow: payload.payload.escrow, transaction: payload.payload.createTx }),
    });
    rs.end(body);
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}
