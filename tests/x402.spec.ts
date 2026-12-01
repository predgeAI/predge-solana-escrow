import { expect } from "chai";
import { Connection, Keypair } from "@solana/web3.js";
import { PaymentRequirements, termsHash } from "../x402/protocol";
import { requirementsFor, startSeller } from "../x402/seller-server";
import { checkDelivery } from "../x402/verifier";

const cfg = {
  conn: new Connection("http://127.0.0.1:1"),
  seller: Keypair.generate().publicKey,
  mint: Keypair.generate().publicKey,
  verifier: Keypair.generate().publicKey,
  priceBaseUnits: 250_000n,
  baseUrl: "http://127.0.0.1:4099",
};

describe("x402 predge-escrow scheme", () => {
  it("402 response offers predge-escrow with a terms hash the buyer can recompute", async () => {
    const server = await startSeller(cfg, 4099);
    try {
      const r = await fetch(cfg.baseUrl + "/api/report");
      expect(r.status).to.equal(402);
      const body = (await r.json()) as { x402Version: number; accepts: PaymentRequirements[] };
      expect(body.x402Version).to.equal(1);
      const req = body.accepts[0];
      expect(req.scheme).to.equal("predge-escrow");
      expect(req.payTo).to.equal(cfg.seller.toBase58());
      expect(termsHash(req).toString("hex")).to.equal(req.extra.termsHash);
    } finally {
      server.close();
    }
  });

  it("terms hash changes if any agreed term changes", () => {
    const req = requirementsFor(cfg, "/api/report");
    const tampered = { ...req, maxAmountRequired: "1" };
    expect(termsHash(tampered).toString("hex")).to.not.equal(req.extra.termsHash);
    const otherVerifier = { ...req, extra: { ...req.extra, verifier: Keypair.generate().publicKey.toBase58() } };
    expect(termsHash(otherVerifier).toString("hex")).to.not.equal(req.extra.termsHash);
  });

  it("delivery check: complete report passes, empty / partial / non-JSON / error fail", () => {
    const req = requirementsFor(cfg, "/api/report");
    const pass = (status: number, body: string) => checkDelivery(req, status, body).every((c) => c.ok);
    expect(pass(200, JSON.stringify({ title: "t", summary: "s", sources: ["x"] }))).to.equal(true);
    expect(pass(200, "{}")).to.equal(false);
    expect(pass(200, JSON.stringify({ title: "t", summary: "", sources: ["x"] }))).to.equal(false);
    expect(pass(200, JSON.stringify({ title: "t", summary: "s", sources: [] }))).to.equal(false);
    expect(pass(200, "<html>oops</html>")).to.equal(false);
    expect(pass(500, JSON.stringify({ title: "t", summary: "s", sources: ["x"] }))).to.equal(false);
  });
});
