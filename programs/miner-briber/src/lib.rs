use anchor_lang::prelude::*;

pub mod bitcoin;
pub mod error;
pub mod instructions;
pub mod state;

use instructions::*;

declare_id!("5prVxtyXZTyYPH9Uh5z1hkE5qQBh1Xk1yJGBdnLEFAvt");

#[program]
pub mod miner_briber {
    use super::*;

    pub fn initialize_config(ctx: Context<InitializeConfig>, admin: Pubkey) -> Result<()> {
        process_initialize_config(ctx, admin)
    }

    pub fn initialize_difficulty_table(
        ctx: Context<InitializeDifficultyTable>,
        start_epoch: u64,
    ) -> Result<()> {
        process_initialize_difficulty_table(ctx, start_epoch)
    }

    pub fn set_epoch_bits(ctx: Context<SetEpochBits>, epoch: u64, bits: u32) -> Result<()> {
        process_set_epoch_bits(ctx, epoch, bits)
    }

    pub fn create_campaign(
        ctx: Context<CreateCampaign>,
        id: u64,
        reward_amount: u64,
        start_height: u32,
        end_height: u32,
        bip9_bit: u8,
        confirmations: u8,
        max_claims: u64,
    ) -> Result<()> {
        process_create_campaign(
            ctx,
            id,
            reward_amount,
            start_height,
            end_height,
            bip9_bit,
            confirmations,
            max_claims,
        )
    }

    pub fn fund_campaign(ctx: Context<FundCampaign>, amount: u64) -> Result<()> {
        process_fund_campaign(ctx, amount)
    }

    pub fn stage_claim(
        ctx: Context<StageClaim>,
        draft_nonce: [u8; 32],
        height: u32,
        recipient: Pubkey,
        payout_script: Vec<u8>,
        coinbase_tx: Vec<u8>,
        merkle_path: Vec<u8>,
    ) -> Result<()> {
        process_stage_claim(
            ctx,
            draft_nonce,
            height,
            recipient,
            payout_script,
            coinbase_tx,
            merkle_path,
        )
    }

    pub fn init_proof_buffer(
        ctx: Context<InitProofBuffer>,
        draft_nonce: [u8; 32],
        height: u32,
        recipient: Pubkey,
        payout_script: Vec<u8>,
        coinbase_len: u16,
        merkle_len: u16,
    ) -> Result<()> {
        process_init_proof_buffer(
            ctx,
            draft_nonce,
            height,
            recipient,
            payout_script,
            coinbase_len,
            merkle_len,
        )
    }

    pub fn append_proof_chunk(
        ctx: Context<AppendProofChunk>,
        draft_nonce: [u8; 32],
        is_merkle: bool,
        offset: u16,
        data: Vec<u8>,
    ) -> Result<()> {
        process_append_proof_chunk(ctx, draft_nonce, is_merkle, offset, data)
    }

    pub fn finalize_proof_buffer(
        ctx: Context<FinalizeProofBuffer>,
        draft_nonce: [u8; 32],
    ) -> Result<()> {
        process_finalize_proof_buffer(ctx, draft_nonce)
    }

    pub fn close_proof_buffer(
        ctx: Context<CloseProofBuffer>,
        draft_nonce: [u8; 32],
    ) -> Result<()> {
        process_close_proof_buffer(ctx, draft_nonce)
    }

    pub fn claim(ctx: Context<ClaimBlock>, height: u32, headers: Vec<u8>) -> Result<()> {
        process_claim(ctx, height, headers)
    }

    pub fn close_draft(ctx: Context<CloseDraft>) -> Result<()> {
        process_close_draft(ctx)
    }

    pub fn set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
        process_set_paused(ctx, paused)
    }

    pub fn withdraw_campaign(ctx: Context<WithdrawCampaign>, amount: u64) -> Result<()> {
        process_withdraw_campaign(ctx, amount)
    }

    pub fn update_admin(ctx: Context<UpdateAdmin>, new_admin: Pubkey) -> Result<()> {
        process_update_admin(ctx, new_admin)
    }

    pub fn close_campaign(ctx: Context<CloseCampaign>) -> Result<()> {
        process_close_campaign(ctx)
    }
}
