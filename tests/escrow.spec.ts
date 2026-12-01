import { expect } from "chai";
import { Clock, FailedTransactionMetadata, LiteSVM, TransactionMetadata } from "litesvm";
import { address, getTransactionDecoder, lamports } from "@solana/kit";
import {
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ACCOUNT_SIZE,
  AccountLayout,
  MINT_SIZE,
  MintLayout,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import path from "path";
import {
  PROGRAM_ID,
  Status,
  createEscrowIx,
  ed25519Ix,
  escrowProgram,
  settleIx,
  settleWithVerdictIxs,
  sha256,
  signVerdict,
  timeoutRefundIx,
  vaultPda,
  Verdict,
} from "../client";

const SO = path.join(__dirname, "..", "target", "deploy", "predge_escrow.so");
const program = escrowProgram();
const AMOUNT = 1_000_000n; // 1.00 of a 6-decimal token
const START = 1_780_000_000n;

let svm: LiteSVM;
let mint: PublicKey;
let buyer: Keypair;
let seller: Keypair;
let verifier: Keypair;
let buyerToken: PublicKey;
let sellerToken: PublicKey;
let nonceCounter = 1n;

function setTime(t: bigint) {
  const c = svm.getClock();
  svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, t));
}

const addr = (pk: PublicKey) => address(pk.toBase58());

function putAccount(pk: PublicKey, data: Buffer) {
  svm.setAccount({
    address: addr(pk),
    data: new Uint8Array(data),
    executable: false,
    lamports: lamports(svm.minimumBalanceForRentExemption(BigInt(data.length))),
    programAddress: addr(TOKEN_PROGRAM_ID),
    space: BigInt(data.length),
  });
}

function rawAccount(pk: PublicKey): Buffer | null {
  const acc = svm.getAccount(addr(pk));
  return acc.exists ? Buffer.from(acc.data) : null;
}

/** Write a mint / token account straight into the SVM (no mint authority needed). */
function setMint(addr: PublicKey) {
  const data = Buffer.alloc(MINT_SIZE);
  MintLayout.encode(
    {
      mintAuthorityOption: 0,
      mintAuthority: PublicKey.default,
      supply: 10n ** 15n,
      decimals: 6,
      isInitialized: true,
      freezeAuthorityOption: 0,
      freezeAuthority: PublicKey.default,
    },
    data,
  );
  putAccount(addr, data);
}

function setTokenAccount(addr: PublicKey, owner: PublicKey, amount: bigint) {
  const data = Buffer.alloc(ACCOUNT_SIZE);
  AccountLayout.encode(
    {
      mint,
      owner,
      amount,
      delegateOption: 0,
      delegate: PublicKey.default,
      delegatedAmount: 0n,
      state: 1,
      isNativeOption: 0,
      isNative: 0n,
      closeAuthorityOption: 0,
      closeAuthority: PublicKey.default,
    },
    data,
  );
  putAccount(addr, data);
}

function tokenBalance(addr: PublicKey): bigint {
  const data = rawAccount(addr);
  if (!data) return -1n;
  return AccountLayout.decode(data).amount;
}

function send(ixs: TransactionInstruction[], signers: Keypair[]): TransactionMetadata | FailedTransactionMetadata {
  const tx = new Transaction();
  tx.recentBlockhash = svm.latestBlockhash() as string;
  tx.feePayer = signers[0].publicKey;
  tx.add(...ixs);
  tx.sign(...signers);
  const res = svm.sendTransaction(getTransactionDecoder().decode(tx.serialize()) as any);
  svm.expireBlockhash();
  return res;
}

function ok(res: TransactionMetadata | FailedTransactionMetadata) {
  if (res instanceof FailedTransactionMetadata) {
    throw new Error(`tx failed: ${res.toString()}\n${res.meta().logs().join("\n")}`);
  }
  return res;
}

function fails(res: TransactionMetadata | FailedTransactionMetadata, needle: string) {
  expect(res, "transaction should fail").to.be.instanceOf(FailedTransactionMetadata);
  const f = res as FailedTransactionMetadata;
  const text = f.toString() + "\n" + f.meta().logs().join("\n");
  expect(text, text).to.include(needle);
}

function escrowState(escrow: PublicKey) {
  return program.coder.accounts.decode("escrow", rawAccount(escrow)!);
}

async function openEscrow(opts: { amount?: bigint; deadline?: bigint; verifierKey?: PublicKey } = {}) {
  const nonce = nonceCounter++;
  const termsHash = sha256(`x402 terms #${nonce}: 1.00 USDC for one research report`);
  const { ix, escrow } = await createEscrowIx(program, {
    buyer: buyer.publicKey,
    seller: seller.publicKey,
    mint,
    buyerToken,
    nonce,
    amount: opts.amount ?? AMOUNT,
    termsHash,
    verifier: opts.verifierKey ?? verifier.publicKey,
    deadline: opts.deadline ?? START + 3600n,
  });
  ok(send([ix], [buyer]));
  return { escrow, nonce, termsHash, amount: opts.amount ?? AMOUNT };
}

function verdictFor(
  e: { escrow: PublicKey; nonce: bigint; termsHash: Buffer; amount: bigint },
  refundAmount: bigint,
): Verdict {
  return {
    escrow: e.escrow,
    termsHash: e.termsHash,
    nonce: e.nonce,
    amount: e.amount,
    refundAmount,
    evidenceHash: sha256(`predge-attest-v1 record for ${e.escrow.toBase58()}`),
  };
}

const parties = () => ({ buyer: buyer.publicKey, buyerToken, sellerToken });

describe("predge_escrow", () => {
  beforeEach(() => {
    svm = new LiteSVM();
    svm.addProgramFromFile(addr(PROGRAM_ID), SO);
    setTime(START);
    buyer = Keypair.generate();
    seller = Keypair.generate();
    verifier = Keypair.generate();
    svm.airdrop(addr(buyer.publicKey), lamports(10_000_000_000n));
    svm.airdrop(addr(seller.publicKey), lamports(1_000_000_000n));
    mint = Keypair.generate().publicKey;
    setMint(mint);
    buyerToken = getAssociatedTokenAddressSync(mint, buyer.publicKey);
    sellerToken = getAssociatedTokenAddressSync(mint, seller.publicKey);
    setTokenAccount(buyerToken, buyer.publicKey, 10_000_000n);
    setTokenAccount(sellerToken, seller.publicKey, 0n);
  });

  it("create_escrow locks the funds in the vault", async () => {
    const e = await openEscrow();
    expect(tokenBalance(vaultPda(e.escrow))).to.equal(AMOUNT);
    expect(tokenBalance(buyerToken)).to.equal(10_000_000n - AMOUNT);
    const s = escrowState(e.escrow);
    expect(s.status).to.equal(Status.OPEN);
    expect(s.verifier.toBase58()).to.equal(verifier.publicKey.toBase58());
    expect(s.amount.toString()).to.equal(AMOUNT.toString());
  });

  it("pay: verdict 'paid as agreed' releases everything to the seller", async () => {
    const e = await openEscrow();
    const sv = signVerdict(verdictFor(e, 0n), verifier);
    ok(send(await settleWithVerdictIxs(program, parties(), sv), [seller]));
    expect(tokenBalance(sellerToken)).to.equal(AMOUNT);
    expect(tokenBalance(buyerToken)).to.equal(10_000_000n - AMOUNT);
    expect(rawAccount(vaultPda(e.escrow))).to.equal(null);
    const s = escrowState(e.escrow);
    expect(s.status).to.equal(Status.RELEASED);
    expect(Buffer.from(s.evidenceHash).equals(sv.verdict.evidenceHash)).to.equal(true);
  });

  it("full refund: verdict refunds the whole amount to the buyer", async () => {
    const e = await openEscrow();
    const sv = signVerdict(verdictFor(e, AMOUNT), verifier);
    ok(send(await settleWithVerdictIxs(program, parties(), sv), [buyer]));
    expect(tokenBalance(sellerToken)).to.equal(0n);
    expect(tokenBalance(buyerToken)).to.equal(10_000_000n);
    expect(escrowState(e.escrow).status).to.equal(Status.REFUNDED);
  });

  it("partial split: verdict refunds part, seller gets the rest", async () => {
    const e = await openEscrow();
    const refund = 350_000n;
    const sv = signVerdict(verdictFor(e, refund), verifier);
    ok(send(await settleWithVerdictIxs(program, parties(), sv), [seller]));
    expect(tokenBalance(sellerToken)).to.equal(AMOUNT - refund);
    expect(tokenBalance(buyerToken)).to.equal(10_000_000n - AMOUNT + refund);
    const s = escrowState(e.escrow);
    expect(s.status).to.equal(Status.SPLIT);
    expect(s.refundAmount.toString()).to.equal(refund.toString());
  });

  it("timeout: no verdict before the deadline refunds the buyer; not before", async () => {
    const e = await openEscrow({ deadline: START + 60n });
    fails(send([await timeoutRefundIx(program, { escrow: e.escrow, ...parties() })], [seller]), "DeadlineNotReached");
    setTime(START + 60n);
    // A verdict that arrives after the deadline is no longer accepted.
    const late = signVerdict(verdictFor(e, 0n), verifier);
    fails(send(await settleWithVerdictIxs(program, parties(), late), [seller]), "DeadlinePassed");
    ok(send([await timeoutRefundIx(program, { escrow: e.escrow, ...parties() })], [seller]));
    expect(tokenBalance(buyerToken)).to.equal(10_000_000n);
    expect(escrowState(e.escrow).status).to.equal(Status.TIMED_OUT);
    // and only once
    setTime(START + 120n);
    fails(send([await timeoutRefundIx(program, { escrow: e.escrow, ...parties() })], [seller]), "AccountNotInitialized");
  });

  it("replay: the same verdict cannot settle twice", async () => {
    const e = await openEscrow();
    const sv = signVerdict(verdictFor(e, 0n), verifier);
    ok(send(await settleWithVerdictIxs(program, parties(), sv), [seller]));
    // Vault is closed after settlement, so a second attempt fails before any transfer.
    fails(send(await settleWithVerdictIxs(program, parties(), sv), [seller]), "AccountNotInitialized");
    expect(tokenBalance(sellerToken)).to.equal(AMOUNT);
    // The escrow address stays taken, so it cannot be re-created for a replay.
    const { ix } = await createEscrowIx(program, {
      buyer: buyer.publicKey,
      seller: seller.publicKey,
      mint,
      buyerToken,
      nonce: e.nonce,
      amount: AMOUNT,
      termsHash: e.termsHash,
      verifier: verifier.publicKey,
      deadline: START + 3600n,
    });
    fails(send([ix], [buyer]), "already in use");
  });

  it("wrong escrow: a verdict for escrow A cannot settle escrow B", async () => {
    const a = await openEscrow();
    const b = await openEscrow();
    const svA = signVerdict(verdictFor(a, 0n), verifier);
    const ixs = [
      ed25519Ix(svA),
      await settleIx(program, { escrow: b.escrow, ...parties() }, 0n, svA.verdict.evidenceHash),
    ];
    fails(send(ixs, [seller]), "VerdictMismatch");
    expect(tokenBalance(vaultPda(b.escrow))).to.equal(AMOUNT);
  });

  it("wrong key: a verdict signed by another key is rejected", async () => {
    const e = await openEscrow();
    const attacker = Keypair.generate();
    const sv = signVerdict(verdictFor(e, 0n), attacker);
    fails(send(await settleWithVerdictIxs(program, parties(), sv), [seller]), "WrongVerifier");
    expect(tokenBalance(vaultPda(e.escrow))).to.equal(AMOUNT);
  });

  it("bad signature: the Ed25519 precompile rejects a forged signature", async () => {
    const e = await openEscrow();
    const sv = signVerdict(verdictFor(e, 0n), verifier);
    sv.signature[0] ^= 0xff;
    const res = send(await settleWithVerdictIxs(program, parties(), sv), [seller]);
    expect(res).to.be.instanceOf(FailedTransactionMetadata);
    expect(tokenBalance(vaultPda(e.escrow))).to.equal(AMOUNT);
  });

  it("tampered amount: submitting a different refund than was signed fails", async () => {
    const e = await openEscrow();
    const sv = signVerdict(verdictFor(e, AMOUNT), verifier); // signed: full refund
    const ixs = [ed25519Ix(sv), await settleIx(program, { escrow: e.escrow, ...parties() }, 0n, sv.verdict.evidenceHash)];
    fails(send(ixs, [seller]), "VerdictMismatch");
  });

  it("amount overflow: refund larger than the escrow is rejected even if signed", async () => {
    const e = await openEscrow();
    const sv = signVerdict(verdictFor(e, AMOUNT + 1n), verifier);
    fails(send(await settleWithVerdictIxs(program, parties(), sv), [buyer]), "RefundExceedsAmount");
    const huge = signVerdict(verdictFor(e, 2n ** 64n - 1n), verifier);
    fails(send(await settleWithVerdictIxs(program, parties(), huge), [buyer]), "RefundExceedsAmount");
  });

  it("missing signature instruction: settle alone is rejected", async () => {
    const e = await openEscrow();
    const ix = await settleIx(program, { escrow: e.escrow, ...parties() }, 0n, Buffer.alloc(32));
    fails(send([ix], [seller]), "MissingEd25519Ix");
  });

  it("wrong payout account: seller funds cannot be redirected", async () => {
    const e = await openEscrow();
    const thief = Keypair.generate();
    const thiefToken = getAssociatedTokenAddressSync(mint, thief.publicKey);
    setTokenAccount(thiefToken, thief.publicKey, 0n);
    const sv = signVerdict(verdictFor(e, 0n), verifier);
    const ixs = await settleWithVerdictIxs(program, { ...parties(), sellerToken: thiefToken }, sv);
    fails(send(ixs, [seller]), "WrongTokenAccount");
  });

  it("create_escrow input checks", async () => {
    const mk = async (over: Partial<{ amount: bigint; deadline: bigint; seller: PublicKey; verifier: PublicKey }>) =>
      (
        await createEscrowIx(program, {
          buyer: buyer.publicKey,
          seller: over.seller ?? seller.publicKey,
          mint,
          buyerToken,
          nonce: nonceCounter++,
          amount: over.amount ?? AMOUNT,
          termsHash: Buffer.alloc(32, 7),
          verifier: over.verifier ?? verifier.publicKey,
          deadline: over.deadline ?? START + 10n,
        })
      ).ix;
    fails(send([await mk({ amount: 0n })], [buyer]), "ZeroAmount");
    fails(send([await mk({ deadline: START })], [buyer]), "DeadlineInPast");
    fails(send([await mk({ seller: buyer.publicKey })], [buyer]), "SellerIsBuyer");
    fails(send([await mk({ verifier: PublicKey.default })], [buyer]), "BadVerifier");
  });
});
