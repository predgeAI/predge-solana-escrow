/**
 * Client helpers for the Predge escrow program: PDAs, the verdict message,
 * verdict signing, and instruction builders.
 */
import { AnchorProvider, BN, Program, Wallet } from "@coral-xyz/anchor";
import {
  Connection,
  Ed25519Program,
  Keypair,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import nacl from "tweetnacl";
import { createHash } from "crypto";
import idl from "../target/idl/predge_escrow.json";
import type { PredgeEscrow } from "../target/types/predge_escrow";

export const PROGRAM_ID = new PublicKey((idl as { address: string }).address);
export const VERDICT_DOMAIN = Buffer.from("PREDGE_ESCROW_VERDICT_V1", "ascii");
export const VERDICT_MSG_LEN = 176;

export const Status = { OPEN: 0, RELEASED: 1, REFUNDED: 2, SPLIT: 3, TIMED_OUT: 4 } as const;

export function sha256(data: Buffer | string): Buffer {
  return createHash("sha256").update(data).digest();
}

function u64le(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}

export function escrowPda(buyer: PublicKey, nonce: bigint, programId = PROGRAM_ID): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("escrow"), buyer.toBuffer(), u64le(nonce)],
    programId,
  )[0];
}

export function vaultPda(escrow: PublicKey, programId = PROGRAM_ID): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("vault"), escrow.toBuffer()], programId)[0];
}

export interface Verdict {
  escrow: PublicKey;
  termsHash: Buffer; // 32 bytes
  nonce: bigint;
  amount: bigint; // escrowed amount, base units
  refundAmount: bigint; // 0 = paid as agreed; amount = full refund; between = split
  evidenceHash: Buffer; // 32 bytes, e.g. sha256 of the predge-attest-v1 record
}

/** The exact 176 bytes the verifier signs (see README for the layout). */
export function verdictMessage(v: Verdict, programId = PROGRAM_ID): Buffer {
  if (v.termsHash.length !== 32 || v.evidenceHash.length !== 32) throw new Error("hashes must be 32 bytes");
  const m = Buffer.concat([
    VERDICT_DOMAIN,
    programId.toBuffer(),
    v.escrow.toBuffer(),
    v.termsHash,
    u64le(v.nonce),
    u64le(v.amount),
    u64le(v.refundAmount),
    v.evidenceHash,
  ]);
  if (m.length !== VERDICT_MSG_LEN) throw new Error(`bad verdict length ${m.length}`);
  return m;
}

export interface SignedVerdict {
  verdict: Verdict;
  message: Buffer;
  publicKey: Buffer;
  signature: Buffer;
}

/** Sign a verdict with an ed25519 keypair (the Predge verifier side). */
export function signVerdict(v: Verdict, signer: Keypair, programId = PROGRAM_ID): SignedVerdict {
  const message = verdictMessage(v, programId);
  const signature = Buffer.from(nacl.sign.detached(message, signer.secretKey));
  return { verdict: v, message, publicKey: signer.publicKey.toBuffer(), signature };
}

/** Native Ed25519SigVerify instruction; must sit right before `settle`. */
export function ed25519Ix(sv: SignedVerdict): TransactionInstruction {
  return Ed25519Program.createInstructionWithPublicKey({
    publicKey: sv.publicKey,
    message: sv.message,
    signature: sv.signature,
  });
}

/** Anchor Program handle for building instructions (no RPC needed). */
export function escrowProgram(connection?: Connection): Program<PredgeEscrow> {
  const conn = connection ?? new Connection("http://127.0.0.1:8899");
  const provider = new AnchorProvider(conn, new Wallet(Keypair.generate()), {});
  return new Program<PredgeEscrow>(idl as PredgeEscrow, provider);
}

export interface CreateParams {
  buyer: PublicKey;
  seller: PublicKey;
  mint: PublicKey;
  buyerToken: PublicKey;
  nonce: bigint;
  amount: bigint;
  termsHash: Buffer;
  verifier: PublicKey;
  deadline: bigint; // unix seconds
}

export async function createEscrowIx(program: Program<PredgeEscrow>, p: CreateParams) {
  const escrow = escrowPda(p.buyer, p.nonce, program.programId);
  const ix = await program.methods
    .createEscrow(
      new BN(p.nonce.toString()),
      new BN(p.amount.toString()),
      [...p.termsHash],
      p.verifier,
      new BN(p.deadline.toString()),
    )
    .accountsStrict({
      buyer: p.buyer,
      seller: p.seller,
      mint: p.mint,
      buyerToken: p.buyerToken,
      escrow,
      vault: vaultPda(escrow, program.programId),
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  return { ix, escrow };
}

export interface SettleAccounts {
  escrow: PublicKey;
  buyer: PublicKey;
  buyerToken: PublicKey;
  sellerToken: PublicKey;
}

export async function settleIx(
  program: Program<PredgeEscrow>,
  a: SettleAccounts,
  refundAmount: bigint,
  evidenceHash: Buffer,
): Promise<TransactionInstruction> {
  return program.methods
    .settle(new BN(refundAmount.toString()), [...evidenceHash])
    .accountsStrict({
      escrow: a.escrow,
      vault: vaultPda(a.escrow, program.programId),
      sellerToken: a.sellerToken,
      buyerToken: a.buyerToken,
      buyer: a.buyer,
      instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
}

/** [Ed25519SigVerify, settle] — the two instructions of a settlement tx. */
export async function settleWithVerdictIxs(
  program: Program<PredgeEscrow>,
  a: Omit<SettleAccounts, "escrow">,
  sv: SignedVerdict,
): Promise<TransactionInstruction[]> {
  return [
    ed25519Ix(sv),
    await settleIx(program, { ...a, escrow: sv.verdict.escrow }, sv.verdict.refundAmount, sv.verdict.evidenceHash),
  ];
}

export async function timeoutRefundIx(
  program: Program<PredgeEscrow>,
  a: { escrow: PublicKey; buyer: PublicKey; buyerToken: PublicKey },
): Promise<TransactionInstruction> {
  return program.methods
    .timeoutRefund()
    .accountsStrict({
      escrow: a.escrow,
      vault: vaultPda(a.escrow, program.programId),
      buyerToken: a.buyerToken,
      buyer: a.buyer,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
}
