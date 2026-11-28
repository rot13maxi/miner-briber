use anchor_lang::prelude::*;

use crate::error::MinerError;

pub const TABLE_SIZE: usize = 64;
pub const MAX_CONFIRMATIONS: u8 = 6;
pub const DRAFT_TTL_SECONDS: i64 = 3_600;
pub const MAX_STAGED_COINBASE_LEN: usize = 1024;
pub const MAX_STAGED_MERKLE_LEN: usize = 32 * 32;

#[account]
pub struct Config {
    pub admin: Pubkey,
    pub paused: bool,
    pub bump: u8,
}

impl Config {
    pub const LEN: usize = 32 + 1 + 1;
}

#[account]
pub struct DifficultyTable {
    pub start_epoch: u64,
    pub bits: [u32; TABLE_SIZE],
    pub bump: u8,
}

impl DifficultyTable {
    pub const LEN: usize = 8 + TABLE_SIZE * 4 + 1;

    pub fn bits_for(&self, epoch: u64) -> Result<u32> {
        let end = self
            .start_epoch
            .checked_add(TABLE_SIZE as u64)
            .ok_or(MinerError::MathOverflow)?;
        require!(
            epoch >= self.start_epoch && epoch < end,
            MinerError::DifficultyMissing
        );
        let idx = (epoch - self.start_epoch) as usize;
        let bits = self.bits[idx];
        require!(bits != 0, MinerError::DifficultyMissing);
        Ok(bits)
    }
}

#[account]
pub struct Campaign {
    pub id: u64,
    pub admin: Pubkey,
    pub mint: Pubkey,
    pub reward_amount: u64,
    pub start_height: u32,
    pub end_height: u32,
    pub bip9_bit: u8,
    pub confirmations: u8,
    pub max_claims: u64,
    pub claimed_count: u64,
    pub bump: u8,
}

impl Campaign {
    pub const LEN: usize = 8 + 32 + 32 + 8 + 4 + 4 + 1 + 1 + 8 + 8 + 1;
}

#[account]
pub struct ClaimDraft {
    pub campaign: Pubkey,
    pub stager: Pubkey,
    pub height: u32,
    pub recipient: Pubkey,
    pub merkle_root: [u8; 32],
    pub created_at: i64,
    pub bump: u8,
    pub finalized: bool,
}

impl ClaimDraft {
    pub const LEN: usize = 32 + 32 + 4 + 32 + 32 + 8 + 1 + 1;
}

#[account]
pub struct ProofBuffer {
    pub campaign: Pubkey,
    pub stager: Pubkey,
    pub height: u32,
    pub recipient: Pubkey,
    pub payout_script: [u8; 34],
    pub payout_len: u8,
    pub coinbase_len: u16,
    pub coinbase_received: u16,
    pub merkle_len: u16,
    pub merkle_received: u16,
    pub created_at: i64,
    pub bump: u8,
    pub coinbase_tx: [u8; MAX_STAGED_COINBASE_LEN],
    pub merkle_path: [u8; MAX_STAGED_MERKLE_LEN],
}

impl ProofBuffer {
    pub const LEN: usize = 32
        + 32
        + 4
        + 32
        + 34
        + 1
        + 2
        + 2
        + 2
        + 2
        + 8
        + 1
        + MAX_STAGED_COINBASE_LEN
        + MAX_STAGED_MERKLE_LEN;
}

#[account]
pub struct Claim {
    pub campaign: Pubkey,
    pub height: u32,
    pub recipient: Pubkey,
    pub block_hash: [u8; 32],
    pub claimed_at: i64,
    pub bump: u8,
}

impl Claim {
    pub const LEN: usize = 32 + 4 + 32 + 32 + 8 + 1;
}

#[event]
pub struct Claimed {
    pub campaign: Pubkey,
    pub height: u32,
    pub recipient: Pubkey,
    pub block_hash: [u8; 32],
    pub amount: u64,
}
