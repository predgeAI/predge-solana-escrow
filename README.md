# predge-solana-escrow

Escrow for AI-agent payments on Solana, settled by a signed Predge verdict.

- A buyer's agent locks an SPL token payment (USDC) in an escrow that names the seller, a hash of the agreed terms, the Predge verifier's ed25519 key and a deadline.
- The seller delivers; Predge checks the evidence off chain and signs a verdict: paid as agreed, or refund this much.
- Anyone submits the verdict. The program checks the signature with Solana's native Ed25519 precompile (via instruction introspection), checks that the verdict names this exact escrow, and pays the seller, refunds the buyer, or splits.
- If no verdict arrives before the deadline, anyone can return the full amount to the buyer.
- Each escrow settles exactly once; verdicts cannot be replayed, redirected to another escrow, or signed by another key.

This is the Solana side of the Predge refund layer for x402 payments: the terms hash is the hash of the x402 payment requirements, and the evidence hash is the hash of the off-chain `predge-attest-v1` record behind the verdict.

## Status

**Devnet only. Mainnet after an external audit.** Not audited.

- The verifier key in the devnet run below is a test key, not a production Predge key.
- The run uses a test mint (tUSDC, 6 decimals) because Circle's devnet USDC faucet is browser-only; the program works with any classic SPL Token mint, including devnet USDC `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`. Token-2022 mints are not supported yet.
- The x402 side is a custom scheme (`predge-escrow`, below), run with our own seller, buyer agent and verifier; it is not yet in a public x402 facilitator or SDK.
- The delivery check in the demo is a deterministic schema check. Production Predge verdicts come from its evidence checks and are signed with a published key.

## Devnet: escrow program

| | |
|---|---|
| Deploy tx | [4Jesk3tB…](https://explorer.solana.com/tx/4Jesk3tBLnFJeDPfjZtAf3ftd5ycCh1V37tEvTVFVGgRM6STp1nchsxX63Dq5vV3yVF618vg7UpMDaxmEon2gSAk?cluster=devnet) |
| Program (SBPF v3, upgradeable) | [`4KuGnJ9eyRWXKGXaUwSzxUrc5YGvWAnMiDEqeAmdULL8`](https://explorer.solana.com/address/4KuGnJ9eyRWXKGXaUwSzxUrc5YGvWAnMiDEqeAmdULL8?cluster=devnet) |

End-to-end run on 2026-12-01 (`npm run e2e:devnet`), test mint tUSDC [ETq7jp…](https://explorer.solana.com/address/ETq7jpynXcp5iqktKXiA1k6xd4EKV341xtGKpWGdYrWe?cluster=devnet), 1.00 tUSDC escrows (0.50 for timeout), test verifier `fujVwpkaYbyH5YC94aKhDSxRxiVmkFKMG46oqUnFgiu`:

| scenario | escrow | refund to buyer | status | create | settle |
|---|---|---:|---:|---|---|
| pay (paid as agreed) | [H5WvRH…](https://explorer.solana.com/address/H5WvRHCNZXr59byeJH8B8Pq6Vah6g4fqxr5QYc59d7BG?cluster=devnet) | 0.00 of 1.00 | 1 | [6223Gabn…](https://explorer.solana.com/tx/6223GabnzdeU9tzptmuz8egdJwEM7zRea9bThowN7j5EZBvadrHy1K2Gzy9Q43FdxNV1V7sdbgjuychLodrjizBM?cluster=devnet) | [2XLR7YHz…](https://explorer.solana.com/tx/2XLR7YHzNNUtKrrCzhBs6uX4SqmPLYqq371XtvjGdPabzcSNorTGWi417uEj7mfMFmHL1V7VUNgVHp5fU3DTXs1x?cluster=devnet) |
| split (partial refund) | [7MmJx1…](https://explorer.solana.com/address/7MmJx1TpB9NTuKtBoR7z1Z1JKDGMrYk8cTrhHtDppxKx?cluster=devnet) | 0.40 of 1.00 | 3 | [o3tftQD9…](https://explorer.solana.com/tx/o3tftQD9cxLa7mzRUEa39pWWASPsWtu6WKhaBuo7g6u3FuM35ktFFcGVKaBSFaaJQpSCcY6iofxRMQmeQZLYHso?cluster=devnet) | [1VozwHaW…](https://explorer.solana.com/tx/1VozwHaWpEzzPs4SoyA5bwfbyu51UoCpE2sAn5Aasp6EDufBVCH7gutvjrNjtQYECpoKYjnBmSUjSuqqQHsG1NK?cluster=devnet) |
| refund (full refund) | [3V1GaB…](https://explorer.solana.com/address/3V1GaBc3ge3shwqcjRVEDNRVjMm9EDK8ZGpjX9FD95rj?cluster=devnet) | 1.00 of 1.00 | 2 | [3ixhd1ky…](https://explorer.solana.com/tx/3ixhd1ky86hsyR3Km2BHr9N5GL8Wn5STbDTR94mgJRc14nd91JJmS2uEFzVLgacPXwz4WXBbihzd25YKKuzLhw74?cluster=devnet) | [2w6QxbMH…](https://explorer.solana.com/tx/2w6QxbMHRbQu26Dp6HMtRbwL8zSr1Ys5dZs7AhL84aoofAzpmg5vzfGajVRZd5qmYq1AgUHhMcv32tcMN1AnQdsS?cluster=devnet) |
| timeout (no verdict, deadline passed) | [9UZAXt…](https://explorer.solana.com/address/9UZAXtSzjBfzf7tciXKeFayyGsWFfzn9WwnaA8oYbjNF?cluster=devnet) | 0.50 of 0.50 | 4 | [5SxGNAo9…](https://explorer.solana.com/tx/5SxGNAo97xhTPKepTRkz6XZ2Ji6p6fcMDfBm1dmU5nnosA1nvakyMsn2ADfMNpb2LemVLZ6aUA6mD6YNmWRHRD6o?cluster=devnet) | [ydPB8EKG…](https://explorer.solana.com/tx/ydPB8EKGqqqmDjWQQ97FyGm4SQaNDQ7Vag4BdwE8ECiqQ1ET7BbMNmec3x7xSyhGHLK59NNkBWsH9qer5gMDCsp?cluster=devnet) |

Final balances: seller 1.60 tUSDC, buyer 8.40 tUSDC (of 10.00).

Full output of that run: [`deployments/devnet-e2e.json`](deployments/devnet-e2e.json).

## x402 on Solana: the `predge-escrow` scheme

A seller's API answers `402 Payment Required` with a standard x402 v1 body, offering the scheme `predge-escrow` instead of `exact`. The buyer's agent pays into a Predge escrow rather than straight to the seller; Predge checks what was delivered and the escrow settles on its verdict.

```
buyer agent            seller API                 Solana devnet               Predge verifier
    | GET /api/report     |                           |                            |
    |-------------------->|                           |                            |
    |  402 accepts[predge-escrow: price, payTo,       |                            |
    |      asset, verifier, terms hash, fields]       |                            |
    |<--------------------|                           |                            |
    | create_escrow(seller=payTo, amount=price, terms_hash, verifier, deadline)    |
    |------------------------------------------------>|                            |
    | GET + X-PAYMENT {escrow, createTx}              |                            |
    |-------------------->| load escrow: open, funded,|                            |
    |                     | right seller/mint/verifier/terms, deadline ok          |
    |  200 + body + X-PAYMENT-RESPONSE                |                            |
    |<--------------------|                           |                            |
    | response + terms -------------------------------------------------------->   |
    |                     |                           |  check delivery, sign      |
    |  signed verdict + predge-attest-v1 record  <----------------------------------|
    | [Ed25519SigVerify, settle] --------------------->| pay seller / refund buyer |
```

`accepts[0]` (abridged):

```json
{
  "scheme": "predge-escrow",
  "network": "solana-devnet",
  "maxAmountRequired": "250000",
  "asset": "<SPL mint>",
  "payTo": "<seller wallet, becomes the escrow's seller>",
  "resource": "http://127.0.0.1:4021/api/report",
  "mimeType": "application/json",
  "maxTimeoutSeconds": 60,
  "extra": {
    "escrowProgram": "4KuGnJ9eyRWXKGXaUwSzxUrc5YGvWAnMiDEqeAmdULL8",
    "verifier": "<Predge ed25519 key>",
    "deadlineSeconds": 900,
    "requiredFields": ["title", "summary", "sources"],
    "termsHash": "<hex sha256 of canonical JSON of the terms>"
  }
}
```

- **Terms hash**: sha256 of the canonical JSON (sorted keys) of scheme, network, asset, payTo, price, resource, mimeType, escrow program, verifier, deadline and required fields. The buyer recomputes it before paying and stores it in the escrow; the seller and the verifier both check it against the escrow on chain, so nobody can change the deal afterwards.
- **X-PAYMENT** (base64 JSON): `{"x402Version":1,"scheme":"predge-escrow","network":"solana-devnet","payload":{"escrow":"<escrow address>","createTx":"<signature>"}}`. The seller serves only if the escrow is open, holds at least the price, names this seller, mint, verifier and terms hash, and has at least 2 minutes left; each escrow buys one response.
- **Buyer policy**: the agent refuses to pay above its price limit, into an unknown escrow program, or under a verifier it does not trust.
- **Verifier check** in this demo: HTTP 200, a non-empty JSON object, every required field present and non-empty. Pass = paid as agreed, fail = full refund. The verifier writes a `predge-attest-v1` style record (payload, canonical JSON, content hash, ed25519 signature); its content hash is the `evidence_hash` in the on-chain verdict. Records from the demo: [`deployments/x402-records/`](deployments/x402-records/).

Code: [`x402/seller-server.ts`](x402/seller-server.ts), [`x402/buyer-agent.ts`](x402/buyer-agent.ts), [`x402/verifier.ts`](x402/verifier.ts), [`scripts/x402-demo.ts`](scripts/x402-demo.ts).

### Devnet demo

Run on 2026-12-01, price 0.25 tUSDC, seller `6o4XPnJm4nj8NAbmSXvtzGETSj3TBJJKcSLFtL2bHDQi`, test verifier `fujVwpkaYbyH5YC94aKhDSxRxiVmkFKMG46oqUnFgiu`:

| run | escrow | verdict | result | escrow funded (x402 payment) | settled |
|---|---|---|---|---|---|
| good delivery (`/api/report`) | [3Ge3zM…](https://explorer.solana.com/address/3Ge3zMLJigM56SV5VFtMrq5StFcffUdzzBscCHsg2iRq?cluster=devnet) | paid_as_agreed | seller paid 0.25 | [3svTbgJZ…](https://explorer.solana.com/tx/3svTbgJZLRQTt3chZscFmwprdJcdgNpnEBqSATRXJGDJ7Bt7cdLiU7rYh3auBB7SQ6oamZxYugui7zmBQmKmgKkg?cluster=devnet) | [25XmRZqc…](https://explorer.solana.com/tx/25XmRZqcCoL8jxzgeaVVsSQp4Uzt3HKLHgLp4ah1wbc9SUh7rhu9AkKa1ErnizQJJATGB3K5Fd6a49JeMRMqcbnW?cluster=devnet) |
| empty delivery (`/api/report-flaky` returns `{}`) | [3NYfw7…](https://explorer.solana.com/address/3NYfw7Rn63HguwRk6AazfgsJPRTUCya8bY7nUNwoT9JP?cluster=devnet) | refund | buyer refunded 0.25 | [3mWJLfV8…](https://explorer.solana.com/tx/3mWJLfV8gjENGHhDxmH8Bwg5gpTXMpKLGUvPExFy1R8E6P4huC2t4G1N6XjiVNYiQqFjWqfyvy1JHeZHMTZpjihv?cluster=devnet) | [NUx9tnyz…](https://explorer.solana.com/tx/NUx9tnyzZPFQynBKSgh1i4RcNF8z5fZJaZJjWNkkXTQtt52wv4pkHVcj4HFHku7TGk6UiSh7eped6ayVF4kPAdM?cluster=devnet) |

Full output: [`deployments/devnet-x402-demo.json`](deployments/devnet-x402-demo.json).

### Run the demo in 60 seconds

```sh
git clone https://github.com/predgeAI/predge-solana-escrow && cd predge-solana-escrow
npm install
solana-keygen new -o ~/.config/solana/devnet-demo.json --no-bip39-passphrase   # skip if you have one
solana airdrop 1 -u devnet -k ~/.config/solana/devnet-demo.json                # ~0.05 SOL is enough
PAYER=~/.config/solana/devnet-demo.json npm run demo:x402
```

It uses the deployed devnet program (no build needed), creates a test token, starts the seller API on `127.0.0.1:4021`, and runs both cases: a good delivery pays the seller, an empty one refunds the buyer. Each step prints its explorer link. A test verifier key is created at `~/.config/solana/predge-escrow/test-verifier.json` the first time.

## Instructions

| instruction | who | what |
|---|---|---|
| `create_escrow(nonce, amount, terms_hash, verifier, deadline)` | buyer | moves `amount` into a vault PDA owned by the escrow PDA `["escrow", buyer, nonce_le]` |
| `settle(refund_amount, evidence_hash)` | anyone | needs an `Ed25519SigVerify` instruction right before it; pays `amount - refund_amount` to the seller and `refund_amount` to the buyer, closes the vault. Only before the deadline. |
| `timeout_refund()` | anyone | at or after the deadline, with no verdict: everything back to the buyer, closes the vault |

`status` after settlement: `1` released (refund 0), `2` refunded (refund = amount), `3` split, `4` timed out.

## Verdict message

The verifier signs exactly these 176 bytes with ed25519 (integers little-endian):

| offset | size | field |
|---:|---:|---|
| 0 | 24 | domain, ASCII `PREDGE_ESCROW_VERDICT_V1` |
| 24 | 32 | escrow program id |
| 56 | 32 | escrow account address |
| 88 | 32 | terms hash (as stored in the escrow) |
| 120 | 8 | escrow nonce, u64 |
| 128 | 8 | escrowed amount, u64 base units |
| 136 | 8 | refund to buyer, u64 base units (`0` = paid as agreed, `amount` = full refund) |
| 144 | 32 | evidence hash (sha256 of the canonical `predge-attest-v1` record) |

The settlement transaction is `[Ed25519SigVerify(pubkey, message, signature), settle(refund_amount, evidence_hash)]`. The program rebuilds the message from the escrow account and the instruction arguments and requires the preceding instruction to carry exactly one signature, with signature, key and message inline, by the escrow's `verifier`, over those exact bytes. The runtime has already rejected the transaction if the signature itself is invalid.

What that prevents:

- **wrong signer**: the key in the Ed25519 instruction must equal the escrow's verifier (`WrongVerifier`)
- **wrong escrow / cross-deployment**: program id, escrow address, terms hash, nonce and amount are all in the signed bytes (`VerdictMismatch`)
- **tampered amount**: the refund amount passed to `settle` must be the one that was signed (`VerdictMismatch`)
- **overflow**: `refund_amount <= amount` is enforced, the seller share uses checked subtraction (`RefundExceedsAmount`)
- **replay**: the escrow settles once; its vault is closed and the escrow account is kept, so the same address can never be re-created for an old verdict
- **redirected payouts**: payout token accounts must be owned by the escrow's buyer and seller and use its mint (`WrongTokenAccount`)

Client code to build and sign verdicts: [`client/index.ts`](client/index.ts) (`verdictMessage`, `signVerdict`, `settleWithVerdictIxs`).

## Run it

Requirements: Rust, Solana CLI (Agave) with `cargo-build-sbf`, Anchor CLI 0.32, Node 20+.

```sh
npm install
anchor build                 # builds target/deploy/predge_escrow.so (SBPF v3)
npm test                     # 14 LiteSVM program tests + 3 x402 scheme tests
```

The tests cover pay, full refund, partial split, timeout (and that late verdicts are refused), replay, verdict for another escrow, wrong key, forged signature, tampered refund amount, refund larger than the escrow, missing signature instruction, redirected payout account, and input checks.

Devnet end to end (creates a test mint, four escrows, signs verdicts with a test key, prints explorer links):

```sh
PAYER=~/.config/solana/your-devnet-key.json npm run e2e:devnet
```

The test verifier key is created at `~/.config/solana/predge-escrow/test-verifier.json` if it does not exist. Keys never live in this repository.

To deploy your own copy: `solana-keygen new -o target/deploy/predge_escrow-keypair.json`, put its address in `declare_id!` and `Anchor.toml`, then `anchor build && anchor deploy --provider.cluster devnet`.

## Related

- [predge-verify](https://github.com/predgeAI/predge-verify): offline verifier for `predge-attest-v1` records
- [predge-deploy](https://github.com/predgeAI/predge-deploy): the EVM refund arbiter and escrow contracts with the same verdict semantics
- [predge-solana-guard](https://github.com/predgeAI/predge-solana-guard): signed settlement-risk records for prediction markets on Solana

## License

MIT
