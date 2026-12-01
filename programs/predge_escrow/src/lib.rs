//! Predge escrow: an SPL-token escrow for agent payments that pays the seller,
//! refunds the buyer, or splits between them according to a verdict signed by
//! a Predge verifier key (ed25519).
//!
//! Flow:
//! 1. `create_escrow`: the buyer locks `amount` of a mint in a vault PDA and
//!    names the seller, a hash of the agreed terms, the verifier's ed25519
//!    public key and a deadline.
//! 2. Off chain, the verifier checks the evidence and signs a 176-byte verdict
//!    message (layout in [`verdict_message`]) that binds this program, this
//!    escrow, its terms hash, nonce and amount, and the refund amount.
//! 3. `settle`: anyone submits a transaction whose previous instruction is the
//!    native Ed25519SigVerify instruction over that exact message by the
//!    escrow's verifier key. The program reads it through the instructions
//!    sysvar, then pays `amount - refund_amount` to the seller and
//!    `refund_amount` to the buyer.
//! 4. `timeout_refund`: if no verdict arrived before the deadline, anyone can
//!    return the full amount to the buyer.
//!
//! Each escrow settles once. The escrow account is kept (not closed) after
//! settlement, so its address can never be re-created and an old verdict for
//! it can never be replayed.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar;
use anchor_lang::solana_program::sysvar::instructions::{
    load_current_index_checked, load_instruction_at_checked,
};
use anchor_spl::token::{self, CloseAccount, Mint, Token, TokenAccount, Transfer};

declare_id!("4KuGnJ9eyRWXKGXaUwSzxUrc5YGvWAnMiDEqeAmdULL8");

/// Native Ed25519 signature-verification program.
pub const ED25519_PROGRAM_ID: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");

/// Domain separator at the start of every verdict message.
pub const VERDICT_DOMAIN: &[u8; 24] = b"PREDGE_ESCROW_VERDICT_V1";
/// Length of a verdict message in bytes.
pub const VERDICT_MSG_LEN: usize = 176;

pub const ESCROW_SEED: &[u8] = b"escrow";
pub const VAULT_SEED: &[u8] = b"vault";

pub mod status {
    pub const OPEN: u8 = 0;
    /// Verdict: paid as agreed, everything to the seller.
    pub const RELEASED: u8 = 1;
    /// Verdict: refund everything to the buyer.
    pub const REFUNDED: u8 = 2;
    /// Verdict: partial refund, the rest to the seller.
    pub const SPLIT: u8 = 3;
    /// No verdict before the deadline, everything back to the buyer.
    pub const TIMED_OUT: u8 = 4;
}

#[program]
pub mod predge_escrow {
    use super::*;

    pub fn create_escrow(
        ctx: Context<CreateEscrow>,
        nonce: u64,
        amount: u64,
        terms_hash: [u8; 32],
        verifier: Pubkey,
        deadline: i64,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(amount > 0, EscrowError::ZeroAmount);
        require!(deadline > now, EscrowError::DeadlineInPast);
        require!(verifier != Pubkey::default(), EscrowError::BadVerifier);
        require_keys_neq!(
            ctx.accounts.seller.key(),
            ctx.accounts.buyer.key(),
            EscrowError::SellerIsBuyer
        );

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.buyer_token.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.buyer.to_account_info(),
                },
            ),
            amount,
        )?;

        let escrow = &mut ctx.accounts.escrow;
        escrow.buyer = ctx.accounts.buyer.key();
        escrow.seller = ctx.accounts.seller.key();
        escrow.mint = ctx.accounts.mint.key();
        escrow.verifier = verifier;
        escrow.terms_hash = terms_hash;
        escrow.nonce = nonce;
        escrow.amount = amount;
        escrow.deadline = deadline;
        escrow.created_at = now;
        escrow.status = status::OPEN;
        escrow.refund_amount = 0;
        escrow.evidence_hash = [0u8; 32];
        escrow.settled_at = 0;
        escrow.bump = ctx.bumps.escrow;
        escrow.vault_bump = ctx.bumps.vault;

        emit!(EscrowCreated {
            escrow: escrow.key(),
            buyer: escrow.buyer,
            seller: escrow.seller,
            mint: escrow.mint,
            verifier,
            terms_hash,
            nonce,
            amount,
            deadline,
        });
        Ok(())
    }

    /// Settle on a Predge verdict. The instruction right before this one must
    /// be an Ed25519SigVerify instruction, signed by the escrow's verifier,
    /// over `verdict_message(..., refund_amount, evidence_hash)`.
    pub fn settle(
        ctx: Context<Settle>,
        refund_amount: u64,
        evidence_hash: [u8; 32],
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let escrow_key = ctx.accounts.escrow.key();
        let e = &ctx.accounts.escrow;
        require!(e.status == status::OPEN, EscrowError::AlreadySettled);
        require!(now < e.deadline, EscrowError::DeadlinePassed);
        require!(refund_amount <= e.amount, EscrowError::RefundExceedsAmount);

        let msg = verdict_message(
            &crate::ID,
            &escrow_key,
            &e.terms_hash,
            e.nonce,
            e.amount,
            refund_amount,
            &evidence_hash,
        );
        verify_ed25519_ix(
            &ctx.accounts.instructions_sysvar.to_account_info(),
            &e.verifier.to_bytes(),
            &msg,
        )?;

        let seller_amount = e
            .amount
            .checked_sub(refund_amount)
            .ok_or(EscrowError::RefundExceedsAmount)?;
        let new_status = if refund_amount == 0 {
            status::RELEASED
        } else if seller_amount == 0 {
            status::REFUNDED
        } else {
            status::SPLIT
        };

        let buyer = e.buyer;
        let nonce_le = e.nonce.to_le_bytes();
        let bump = [e.bump];
        let seeds: &[&[u8]] = &[ESCROW_SEED, buyer.as_ref(), &nonce_le, &bump];

        payout(
            &ctx.accounts.token_program,
            &ctx.accounts.vault,
            &ctx.accounts.seller_token,
            &ctx.accounts.escrow.to_account_info(),
            seeds,
            seller_amount,
        )?;
        payout(
            &ctx.accounts.token_program,
            &ctx.accounts.vault,
            &ctx.accounts.buyer_token,
            &ctx.accounts.escrow.to_account_info(),
            seeds,
            refund_amount,
        )?;
        close_vault(
            &ctx.accounts.token_program,
            &ctx.accounts.vault,
            &ctx.accounts.buyer.to_account_info(),
            &ctx.accounts.escrow.to_account_info(),
            seeds,
        )?;

        let e = &mut ctx.accounts.escrow;
        e.status = new_status;
        e.refund_amount = refund_amount;
        e.evidence_hash = evidence_hash;
        e.settled_at = now;

        emit!(EscrowSettled {
            escrow: escrow_key,
            status: new_status,
            seller_amount,
            refund_amount,
            evidence_hash,
        });
        Ok(())
    }

    /// After the deadline, with no verdict, return everything to the buyer.
    /// Permissionless: anyone may crank it.
    pub fn timeout_refund(ctx: Context<TimeoutRefund>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let escrow_key = ctx.accounts.escrow.key();
        let e = &ctx.accounts.escrow;
        require!(e.status == status::OPEN, EscrowError::AlreadySettled);
        require!(now >= e.deadline, EscrowError::DeadlineNotReached);

        let amount = e.amount;
        let buyer = e.buyer;
        let nonce_le = e.nonce.to_le_bytes();
        let bump = [e.bump];
        let seeds: &[&[u8]] = &[ESCROW_SEED, buyer.as_ref(), &nonce_le, &bump];

        payout(
            &ctx.accounts.token_program,
            &ctx.accounts.vault,
            &ctx.accounts.buyer_token,
            &ctx.accounts.escrow.to_account_info(),
            seeds,
            amount,
        )?;
        close_vault(
            &ctx.accounts.token_program,
            &ctx.accounts.vault,
            &ctx.accounts.buyer.to_account_info(),
            &ctx.accounts.escrow.to_account_info(),
            seeds,
        )?;

        let e = &mut ctx.accounts.escrow;
        e.status = status::TIMED_OUT;
        e.refund_amount = amount;
        e.settled_at = now;

        emit!(EscrowSettled {
            escrow: escrow_key,
            status: status::TIMED_OUT,
            seller_amount: 0,
            refund_amount: amount,
            evidence_hash: [0u8; 32],
        });
        Ok(())
    }
}

/// Build the exact bytes the verifier signs. Layout (all integers little-endian):
///
/// | offset | size | field                                   |
/// |-------:|-----:|-----------------------------------------|
/// |      0 |   24 | domain `PREDGE_ESCROW_VERDICT_V1`        |
/// |     24 |   32 | escrow program id                        |
/// |     56 |   32 | escrow account address                   |
/// |     88 |   32 | terms hash                               |
/// |    120 |    8 | escrow nonce (u64)                       |
/// |    128 |    8 | escrowed amount (u64, base units)        |
/// |    136 |    8 | refund amount to buyer (u64, base units) |
/// |    144 |   32 | evidence hash                            |
pub fn verdict_message(
    program_id: &Pubkey,
    escrow: &Pubkey,
    terms_hash: &[u8; 32],
    nonce: u64,
    amount: u64,
    refund_amount: u64,
    evidence_hash: &[u8; 32],
) -> [u8; VERDICT_MSG_LEN] {
    let mut m = [0u8; VERDICT_MSG_LEN];
    m[0..24].copy_from_slice(VERDICT_DOMAIN);
    m[24..56].copy_from_slice(program_id.as_ref());
    m[56..88].copy_from_slice(escrow.as_ref());
    m[88..120].copy_from_slice(terms_hash);
    m[120..128].copy_from_slice(&nonce.to_le_bytes());
    m[128..136].copy_from_slice(&amount.to_le_bytes());
    m[136..144].copy_from_slice(&refund_amount.to_le_bytes());
    m[144..176].copy_from_slice(evidence_hash);
    m
}

/// Check that the instruction right before the current one is a native
/// Ed25519SigVerify instruction carrying exactly one signature, by
/// `expected_pubkey`, over exactly `expected_msg`, with all data inline. The
/// runtime has already rejected the transaction if that signature is invalid.
fn verify_ed25519_ix(
    ix_sysvar: &AccountInfo,
    expected_pubkey: &[u8; 32],
    expected_msg: &[u8],
) -> Result<()> {
    let current = load_current_index_checked(ix_sysvar)? as usize;
    require!(current > 0, EscrowError::MissingEd25519Ix);
    let ix = load_instruction_at_checked(current - 1, ix_sysvar)?;
    require_keys_eq!(ix.program_id, ED25519_PROGRAM_ID, EscrowError::MissingEd25519Ix);
    require!(ix.accounts.is_empty(), EscrowError::BadEd25519Ix);

    let d = &ix.data;
    // num_signatures (u8), padding (u8), then one 14-byte offsets struct.
    require!(d.len() >= 16, EscrowError::BadEd25519Ix);
    require!(d[0] == 1, EscrowError::BadEd25519Ix);
    let rd = |i: usize| u16::from_le_bytes([d[i], d[i + 1]]);
    let sig_off = rd(2) as usize;
    let sig_ix = rd(4);
    let pk_off = rd(6) as usize;
    let pk_ix = rd(8);
    let msg_off = rd(10) as usize;
    let msg_len = rd(12) as usize;
    let msg_ix = rd(14);
    // u16::MAX = "data lives in this same Ed25519 instruction". Anything else
    // would let the signed bytes come from an instruction we did not inspect.
    require!(
        sig_ix == u16::MAX && pk_ix == u16::MAX && msg_ix == u16::MAX,
        EscrowError::BadEd25519Ix
    );
    require!(
        sig_off.checked_add(64).map_or(false, |end| end <= d.len()),
        EscrowError::BadEd25519Ix
    );
    let pk_end = pk_off.checked_add(32).ok_or(EscrowError::BadEd25519Ix)?;
    let msg_end = msg_off.checked_add(msg_len).ok_or(EscrowError::BadEd25519Ix)?;
    require!(pk_end <= d.len() && msg_end <= d.len(), EscrowError::BadEd25519Ix);

    require!(&d[pk_off..pk_end] == expected_pubkey, EscrowError::WrongVerifier);
    require!(&d[msg_off..msg_end] == expected_msg, EscrowError::VerdictMismatch);
    Ok(())
}

fn payout<'info>(
    token_program: &Program<'info, Token>,
    vault: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    escrow: &AccountInfo<'info>,
    seeds: &[&[u8]],
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    token::transfer(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            Transfer {
                from: vault.to_account_info(),
                to: to.to_account_info(),
                authority: escrow.clone(),
            },
            &[seeds],
        ),
        amount,
    )
}

fn close_vault<'info>(
    token_program: &Program<'info, Token>,
    vault: &Account<'info, TokenAccount>,
    rent_to: &AccountInfo<'info>,
    escrow: &AccountInfo<'info>,
    seeds: &[&[u8]],
) -> Result<()> {
    token::close_account(CpiContext::new_with_signer(
        token_program.to_account_info(),
        CloseAccount {
            account: vault.to_account_info(),
            destination: rent_to.clone(),
            authority: escrow.clone(),
        },
        &[seeds],
    ))
}

#[derive(Accounts)]
#[instruction(nonce: u64)]
pub struct CreateEscrow<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    /// CHECK: only the address is stored; payouts go to a token account owned by it.
    pub seller: UncheckedAccount<'info>,
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = buyer)]
    pub buyer_token: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = buyer,
        space = 8 + Escrow::INIT_SPACE,
        seeds = [ESCROW_SEED, buyer.key().as_ref(), &nonce.to_le_bytes()],
        bump
    )]
    pub escrow: Account<'info, Escrow>,
    #[account(
        init,
        payer = buyer,
        seeds = [VAULT_SEED, escrow.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = escrow
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(
        mut,
        seeds = [ESCROW_SEED, escrow.buyer.as_ref(), &escrow.nonce.to_le_bytes()],
        bump = escrow.bump
    )]
    pub escrow: Account<'info, Escrow>,
    #[account(mut, seeds = [VAULT_SEED, escrow.key().as_ref()], bump = escrow.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = escrow.mint,
        constraint = seller_token.owner == escrow.seller @ EscrowError::WrongTokenAccount
    )]
    pub seller_token: Account<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = escrow.mint,
        constraint = buyer_token.owner == escrow.buyer @ EscrowError::WrongTokenAccount
    )]
    pub buyer_token: Account<'info, TokenAccount>,
    /// CHECK: receives the vault's rent; must be the buyer who paid it.
    #[account(mut, address = escrow.buyer @ EscrowError::WrongBuyer)]
    pub buyer: UncheckedAccount<'info>,
    /// CHECK: address-constrained to the instructions sysvar.
    #[account(address = sysvar::instructions::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct TimeoutRefund<'info> {
    #[account(
        mut,
        seeds = [ESCROW_SEED, escrow.buyer.as_ref(), &escrow.nonce.to_le_bytes()],
        bump = escrow.bump
    )]
    pub escrow: Account<'info, Escrow>,
    #[account(mut, seeds = [VAULT_SEED, escrow.key().as_ref()], bump = escrow.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = escrow.mint,
        constraint = buyer_token.owner == escrow.buyer @ EscrowError::WrongTokenAccount
    )]
    pub buyer_token: Account<'info, TokenAccount>,
    /// CHECK: receives the vault's rent; must be the buyer who paid it.
    #[account(mut, address = escrow.buyer @ EscrowError::WrongBuyer)]
    pub buyer: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[account]
#[derive(InitSpace)]
pub struct Escrow {
    pub buyer: Pubkey,
    pub seller: Pubkey,
    pub mint: Pubkey,
    /// ed25519 public key whose verdict this escrow accepts.
    pub verifier: Pubkey,
    /// Hash of the agreed terms (e.g. sha256 of the x402 payment requirements).
    pub terms_hash: [u8; 32],
    pub nonce: u64,
    pub amount: u64,
    pub deadline: i64,
    pub created_at: i64,
    pub status: u8,
    pub refund_amount: u64,
    pub evidence_hash: [u8; 32],
    pub settled_at: i64,
    pub bump: u8,
    pub vault_bump: u8,
}

#[event]
pub struct EscrowCreated {
    pub escrow: Pubkey,
    pub buyer: Pubkey,
    pub seller: Pubkey,
    pub mint: Pubkey,
    pub verifier: Pubkey,
    pub terms_hash: [u8; 32],
    pub nonce: u64,
    pub amount: u64,
    pub deadline: i64,
}

#[event]
pub struct EscrowSettled {
    pub escrow: Pubkey,
    pub status: u8,
    pub seller_amount: u64,
    pub refund_amount: u64,
    pub evidence_hash: [u8; 32],
}

#[error_code]
pub enum EscrowError {
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Deadline must be in the future")]
    DeadlineInPast,
    #[msg("Verifier key must be set")]
    BadVerifier,
    #[msg("Seller and buyer must differ")]
    SellerIsBuyer,
    #[msg("Escrow is already settled")]
    AlreadySettled,
    #[msg("Deadline passed; only timeout_refund is allowed")]
    DeadlinePassed,
    #[msg("Deadline not reached yet")]
    DeadlineNotReached,
    #[msg("Refund amount exceeds escrowed amount")]
    RefundExceedsAmount,
    #[msg("Previous instruction must be an Ed25519SigVerify instruction")]
    MissingEd25519Ix,
    #[msg("Malformed Ed25519SigVerify instruction")]
    BadEd25519Ix,
    #[msg("Verdict not signed by this escrow's verifier")]
    WrongVerifier,
    #[msg("Signed verdict does not match this escrow and settlement")]
    VerdictMismatch,
    #[msg("Token account owner does not match the escrow")]
    WrongTokenAccount,
    #[msg("Rent receiver must be the buyer")]
    WrongBuyer,
}
