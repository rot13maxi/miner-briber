use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, CloseAccount, Mint, Token, TokenAccount, TransferChecked};

use crate::bitcoin::{
    meets_target, merkle_root, parse_coinbase, target_from_bits, validate_payout_script, Header,
    HEADER_LEN, MAX_COINBASE_LEN, MAX_MERKLE_DEPTH,
};
use crate::error::MinerError;
use crate::state::*;

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::LEN, seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ MinerError::Unauthorized)]
    pub program: Program<'info, crate::program::MinerBriber>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ MinerError::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitializeDifficultyTable<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    #[account(init, payer = admin, space = 8 + DifficultyTable::LEN, seeds = [b"difficulty"], bump)]
    pub table: Account<'info, DifficultyTable>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetEpochBits<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"difficulty"], bump = table.bump)]
    pub table: Account<'info, DifficultyTable>,
}

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct CreateCampaign<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    #[account(seeds = [b"difficulty"], bump = table.bump)]
    pub table: Account<'info, DifficultyTable>,
    pub mint: Account<'info, Mint>,
    #[account(
        init,
        payer = admin,
        space = 8 + Campaign::LEN,
        seeds = [b"campaign", id.to_le_bytes().as_ref()],
        bump
    )]
    pub campaign: Account<'info, Campaign>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FundCampaign<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [b"campaign", campaign.id.to_le_bytes().as_ref()],
        bump = campaign.bump,
        has_one = mint
    )]
    pub campaign: Account<'info, Campaign>,
    #[account(
        init_if_needed,
        payer = admin,
        associated_token::mint = mint,
        associated_token::authority = campaign
    )]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = admin)]
    pub admin_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(draft_nonce: [u8; 32])]
pub struct StageClaim<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(seeds = [b"campaign", campaign.id.to_le_bytes().as_ref()], bump = campaign.bump)]
    pub campaign: Account<'info, Campaign>,
    #[account(
        init,
        payer = payer,
        space = 8 + ClaimDraft::LEN,
        seeds = [b"draft", campaign.key().as_ref(), draft_nonce.as_ref()],
        bump
    )]
    pub draft: Account<'info, ClaimDraft>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(draft_nonce: [u8; 32])]
pub struct InitProofBuffer<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(seeds = [b"campaign", campaign.id.to_le_bytes().as_ref()], bump = campaign.bump)]
    pub campaign: Account<'info, Campaign>,
    #[account(
        init,
        payer = payer,
        space = 8 + ProofBuffer::LEN,
        seeds = [b"buffer", campaign.key().as_ref(), draft_nonce.as_ref()],
        bump
    )]
    pub buffer: Box<Account<'info, ProofBuffer>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(draft_nonce: [u8; 32])]
pub struct AppendProofChunk<'info> {
    pub stager: Signer<'info>,
    #[account(seeds = [b"campaign", campaign.id.to_le_bytes().as_ref()], bump = campaign.bump)]
    pub campaign: Account<'info, Campaign>,
    #[account(
        mut,
        seeds = [b"buffer", campaign.key().as_ref(), draft_nonce.as_ref()],
        bump = buffer.bump,
        has_one = stager,
        has_one = campaign
    )]
    pub buffer: Box<Account<'info, ProofBuffer>>,
}

#[derive(Accounts)]
#[instruction(draft_nonce: [u8; 32])]
pub struct FinalizeProofBuffer<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(seeds = [b"campaign", campaign.id.to_le_bytes().as_ref()], bump = campaign.bump)]
    pub campaign: Account<'info, Campaign>,
    #[account(
        mut,
        close = payer,
        seeds = [b"buffer", campaign.key().as_ref(), draft_nonce.as_ref()],
        bump = buffer.bump,
        has_one = campaign,
        constraint = payer.key() == buffer.stager @ MinerError::Unauthorized
    )]
    pub buffer: Box<Account<'info, ProofBuffer>>,
    #[account(
        init,
        payer = payer,
        space = 8 + ClaimDraft::LEN,
        seeds = [b"draft", campaign.key().as_ref(), draft_nonce.as_ref()],
        bump
    )]
    pub draft: Account<'info, ClaimDraft>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(draft_nonce: [u8; 32])]
pub struct CloseProofBuffer<'info> {
    #[account(mut)]
    pub closer: Signer<'info>,
    #[account(seeds = [b"campaign", campaign.id.to_le_bytes().as_ref()], bump = campaign.bump)]
    pub campaign: Account<'info, Campaign>,
    #[account(
        mut,
        close = stager,
        seeds = [b"buffer", campaign.key().as_ref(), draft_nonce.as_ref()],
        bump = buffer.bump,
        has_one = campaign
    )]
    pub buffer: Box<Account<'info, ProofBuffer>>,
    #[account(mut, constraint = stager.key() == buffer.stager @ MinerError::Unauthorized)]
    pub stager: SystemAccount<'info>,
}

#[derive(Accounts)]
#[instruction(height: u32)]
pub struct ClaimBlock<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [b"campaign", campaign.id.to_le_bytes().as_ref()],
        bump = campaign.bump,
        has_one = mint
    )]
    pub campaign: Account<'info, Campaign>,
    #[account(seeds = [b"difficulty"], bump = table.bump)]
    pub table: Account<'info, DifficultyTable>,
    #[account(
        mut,
        close = stager,
        constraint = draft.campaign == campaign.key() @ MinerError::InvalidCampaign
    )]
    pub draft: Account<'info, ClaimDraft>,
    #[account(
        init,
        payer = payer,
        space = 8 + Claim::LEN,
        seeds = [b"claim", campaign.key().as_ref(), height.to_le_bytes().as_ref()],
        bump
    )]
    pub claim: Account<'info, Claim>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = campaign)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: key is checked against the staged recipient
    #[account(constraint = recipient.key() == draft.recipient @ MinerError::MissingRecipient)]
    pub recipient: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = recipient
    )]
    pub recipient_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    #[account(mut, constraint = stager.key() == draft.stager @ MinerError::Unauthorized)]
    pub stager: SystemAccount<'info>,
}

#[derive(Accounts)]
pub struct CloseDraft<'info> {
    #[account(mut)]
    pub closer: Signer<'info>,
    #[account(mut, close = stager)]
    pub draft: Account<'info, ClaimDraft>,
    #[account(mut, constraint = stager.key() == draft.stager @ MinerError::Unauthorized)]
    pub stager: SystemAccount<'info>,
}

#[derive(Accounts)]
pub struct SetPaused<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct UpdateAdmin<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct WithdrawCampaign<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [b"campaign", campaign.id.to_le_bytes().as_ref()],
        bump = campaign.bump,
        has_one = mint
    )]
    pub campaign: Account<'info, Campaign>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = campaign)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = admin)]
    pub admin_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CloseCampaign<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        close = admin,
        seeds = [b"campaign", campaign.id.to_le_bytes().as_ref()],
        bump = campaign.bump,
        has_one = mint
    )]
    pub campaign: Account<'info, Campaign>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = campaign,
        constraint = vault.amount == 0 @ MinerError::VaultNotEmpty
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn process_initialize_config(ctx: Context<InitializeConfig>, admin: Pubkey) -> Result<()> {
    require!(admin != Pubkey::default(), MinerError::Unauthorized);
    let config = &mut ctx.accounts.config;
    config.admin = admin;
    config.paused = false;
    config.bump = ctx.bumps.config;
    Ok(())
}

pub fn process_initialize_difficulty_table(
    ctx: Context<InitializeDifficultyTable>,
    start_epoch: u64,
) -> Result<()> {
    let table = &mut ctx.accounts.table;
    table.start_epoch = start_epoch;
    table.bits = [0u32; TABLE_SIZE];
    table.bump = ctx.bumps.table;
    Ok(())
}

pub fn process_set_epoch_bits(ctx: Context<SetEpochBits>, epoch: u64, bits: u32) -> Result<()> {
    let table = &mut ctx.accounts.table;
    let table_end = table
        .start_epoch
        .checked_add(TABLE_SIZE as u64)
        .ok_or(MinerError::MathOverflow)?;
    require!(
        epoch >= table.start_epoch && epoch < table_end,
        MinerError::EpochOutOfRange
    );

    let index = (epoch - table.start_epoch) as usize;
    require!(table.bits[index] == 0, MinerError::EpochLocked);
    target_from_bits(bits)?;
    table.bits[index] = bits;
    Ok(())
}

pub fn process_create_campaign(
    ctx: Context<CreateCampaign>,
    id: u64,
    reward_amount: u64,
    start_height: u32,
    end_height: u32,
    bip9_bit: u8,
    confirmations: u8,
    max_claims: u64,
) -> Result<()> {
    require!(reward_amount > 0, MinerError::InvalidCampaign);
    require!(
        start_height > 0 && end_height >= start_height,
        MinerError::InvalidCampaign
    );
    require!(
        confirmations >= 1 && confirmations <= MAX_CONFIRMATIONS,
        MinerError::InvalidCampaign
    );
    require!(bip9_bit <= 28, MinerError::InvalidCampaign);
    require!(max_claims > 0, MinerError::InvalidCampaign);

    let start_epoch = start_height as u64 / 2016;
    let end_epoch = (end_height as u64)
        .checked_add(confirmations as u64)
        .ok_or(MinerError::MathOverflow)?
        / 2016;
    let table_end = ctx
        .accounts
        .table
        .start_epoch
        .checked_add(TABLE_SIZE as u64)
        .ok_or(MinerError::MathOverflow)?;
    require!(
        start_epoch >= ctx.accounts.table.start_epoch && end_epoch < table_end,
        MinerError::EpochOutOfRange
    );

    let campaign = &mut ctx.accounts.campaign;
    campaign.id = id;
    campaign.admin = ctx.accounts.config.admin;
    campaign.mint = ctx.accounts.mint.key();
    campaign.reward_amount = reward_amount;
    campaign.start_height = start_height;
    campaign.end_height = end_height;
    campaign.bip9_bit = bip9_bit;
    campaign.confirmations = confirmations;
    campaign.max_claims = max_claims;
    campaign.claimed_count = 0;
    campaign.bump = ctx.bumps.campaign;
    Ok(())
}

pub fn process_fund_campaign(ctx: Context<FundCampaign>, amount: u64) -> Result<()> {
    require!(amount > 0, MinerError::InvalidCampaign);

    token::transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            TransferChecked {
                from: ctx.accounts.admin_ata.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.admin.to_account_info(),
            },
        ),
        amount,
        ctx.accounts.mint.decimals,
    )?;
    Ok(())
}

pub fn process_stage_claim(
    ctx: Context<StageClaim>,
    _draft_nonce: [u8; 32],
    height: u32,
    recipient: Pubkey,
    payout_script: Vec<u8>,
    coinbase_tx: Vec<u8>,
    merkle_path: Vec<u8>,
) -> Result<()> {
    require!(!ctx.accounts.config.paused, MinerError::Paused);

    let campaign = &ctx.accounts.campaign;
    require!(
        height >= campaign.start_height && height <= campaign.end_height,
        MinerError::HeightOutOfRange
    );
    require!(
        campaign.claimed_count < campaign.max_claims,
        MinerError::CampaignFull
    );

    validate_payout_script(&payout_script)?;
    require!(
        coinbase_tx.len() <= MAX_COINBASE_LEN,
        MinerError::CoinbaseTooLarge
    );
    require!(merkle_path.len() % 32 == 0, MinerError::InvalidMerkleProof);
    require!(
        merkle_path.len() / 32 <= MAX_MERKLE_DEPTH,
        MinerError::InvalidMerkleProof
    );

    let txid = parse_coinbase(&coinbase_tx, height, recipient.as_ref(), &payout_script)?;
    let root = merkle_root(&txid, &merkle_path)?;

    let draft = &mut ctx.accounts.draft;
    draft.campaign = campaign.key();
    draft.stager = ctx.accounts.payer.key();
    draft.height = height;
    draft.recipient = recipient;
    draft.merkle_root = root;
    draft.created_at = Clock::get()?.unix_timestamp;
    draft.bump = ctx.bumps.draft;
    draft.finalized = true;
    Ok(())
}

pub fn process_init_proof_buffer(
    ctx: Context<InitProofBuffer>,
    _draft_nonce: [u8; 32],
    height: u32,
    recipient: Pubkey,
    payout_script: Vec<u8>,
    coinbase_len: u16,
    merkle_len: u16,
) -> Result<()> {
    require!(!ctx.accounts.config.paused, MinerError::Paused);

    let campaign = &ctx.accounts.campaign;
    require!(
        height >= campaign.start_height && height <= campaign.end_height,
        MinerError::HeightOutOfRange
    );
    require!(
        campaign.claimed_count < campaign.max_claims,
        MinerError::CampaignFull
    );

    validate_payout_script(&payout_script)?;
    require!(coinbase_len > 0, MinerError::InvalidCoinbase);
    require!(
        (coinbase_len as usize) <= MAX_STAGED_COINBASE_LEN,
        MinerError::CoinbaseTooLarge
    );
    require!(merkle_len % 32 == 0, MinerError::InvalidMerkleProof);
    require!(
        (merkle_len as usize) / 32 <= MAX_MERKLE_DEPTH,
        MinerError::InvalidMerkleProof
    );

    let buffer = &mut ctx.accounts.buffer;
    buffer.campaign = campaign.key();
    buffer.stager = ctx.accounts.payer.key();
    buffer.height = height;
    buffer.recipient = recipient;
    buffer.payout_script.fill(0);
    buffer.payout_script[..payout_script.len()].copy_from_slice(&payout_script);
    buffer.payout_len = payout_script.len() as u8;
    buffer.coinbase_len = coinbase_len;
    buffer.coinbase_received = 0;
    buffer.merkle_len = merkle_len;
    buffer.merkle_received = 0;
    buffer.created_at = Clock::get()?.unix_timestamp;
    buffer.bump = ctx.bumps.buffer;
    buffer.coinbase_tx.fill(0);
    buffer.merkle_path.fill(0);
    Ok(())
}

pub fn process_append_proof_chunk(
    ctx: Context<AppendProofChunk>,
    _draft_nonce: [u8; 32],
    is_merkle: bool,
    offset: u16,
    data: Vec<u8>,
) -> Result<()> {
    require!(!data.is_empty(), MinerError::InvalidBufferChunk);

    let buffer = &mut ctx.accounts.buffer;
    let start = offset as usize;
    let end = start
        .checked_add(data.len())
        .ok_or(MinerError::InvalidBufferChunk)?;

    if !is_merkle {
        require!(
            offset == buffer.coinbase_received,
            MinerError::InvalidBufferChunk
        );
        require!(
            end <= buffer.coinbase_len as usize && end <= MAX_STAGED_COINBASE_LEN,
            MinerError::InvalidBufferChunk
        );
        buffer.coinbase_tx[start..end].copy_from_slice(&data);
        buffer.coinbase_received = end as u16;
    } else {
        require!(
            offset == buffer.merkle_received,
            MinerError::InvalidBufferChunk
        );
        require!(
            end <= buffer.merkle_len as usize && end <= MAX_STAGED_MERKLE_LEN,
            MinerError::InvalidBufferChunk
        );
        buffer.merkle_path[start..end].copy_from_slice(&data);
        buffer.merkle_received = end as u16;
    }

    Ok(())
}

pub fn process_finalize_proof_buffer(
    ctx: Context<FinalizeProofBuffer>,
    _draft_nonce: [u8; 32],
) -> Result<()> {
    require!(!ctx.accounts.config.paused, MinerError::Paused);

    let campaign = &ctx.accounts.campaign;
    let buffer = &ctx.accounts.buffer;
    require!(
        buffer.height >= campaign.start_height && buffer.height <= campaign.end_height,
        MinerError::HeightOutOfRange
    );
    require!(
        campaign.claimed_count < campaign.max_claims,
        MinerError::CampaignFull
    );
    require!(
        buffer.coinbase_received == buffer.coinbase_len
            && buffer.merkle_received == buffer.merkle_len,
        MinerError::BufferIncomplete
    );

    let payout_len = buffer.payout_len as usize;
    let coinbase_len = buffer.coinbase_len as usize;
    let merkle_len = buffer.merkle_len as usize;
    require!(
        payout_len <= buffer.payout_script.len(),
        MinerError::InvalidPayoutScript
    );
    require!(
        coinbase_len <= MAX_STAGED_COINBASE_LEN,
        MinerError::CoinbaseTooLarge
    );
    require!(
        merkle_len <= MAX_STAGED_MERKLE_LEN,
        MinerError::InvalidMerkleProof
    );

    let txid = parse_coinbase(
        &buffer.coinbase_tx[..coinbase_len],
        buffer.height,
        buffer.recipient.as_ref(),
        &buffer.payout_script[..payout_len],
    )?;
    let root = merkle_root(&txid, &buffer.merkle_path[..merkle_len])?;

    let draft = &mut ctx.accounts.draft;
    draft.campaign = campaign.key();
    draft.stager = buffer.stager;
    draft.height = buffer.height;
    draft.recipient = buffer.recipient;
    draft.merkle_root = root;
    draft.created_at = Clock::get()?.unix_timestamp;
    draft.bump = ctx.bumps.draft;
    draft.finalized = true;
    Ok(())
}

pub fn process_close_proof_buffer(
    ctx: Context<CloseProofBuffer>,
    _draft_nonce: [u8; 32],
) -> Result<()> {
    if ctx.accounts.closer.key() != ctx.accounts.buffer.stager {
        let now = Clock::get()?.unix_timestamp;
        let expires = ctx
            .accounts
            .buffer
            .created_at
            .checked_add(DRAFT_TTL_SECONDS)
            .ok_or(MinerError::MathOverflow)?;
        require!(now >= expires, MinerError::DraftNotExpired);
    }
    Ok(())
}

pub fn process_claim(ctx: Context<ClaimBlock>, height: u32, headers: Vec<u8>) -> Result<()> {
    require!(!ctx.accounts.config.paused, MinerError::Paused);
    require!(ctx.accounts.draft.finalized, MinerError::DraftNotFinalized);

    let campaign_key = ctx.accounts.campaign.key();
    let campaign_id = ctx.accounts.campaign.id;
    let campaign_bump = ctx.accounts.campaign.bump;
    let reward = ctx.accounts.campaign.reward_amount;
    let start_height = ctx.accounts.campaign.start_height;
    let end_height = ctx.accounts.campaign.end_height;
    let bip9_bit = ctx.accounts.campaign.bip9_bit;
    let confirmations = ctx.accounts.campaign.confirmations as usize;
    let max_claims = ctx.accounts.campaign.max_claims;
    let claimed_count = ctx.accounts.campaign.claimed_count;
    let recipient = ctx.accounts.draft.recipient;

    require!(
        height == ctx.accounts.draft.height,
        MinerError::HeightMismatch
    );
    require!(
        height >= start_height && height <= end_height,
        MinerError::HeightOutOfRange
    );
    require!(claimed_count < max_claims, MinerError::CampaignFull);
    require!(
        headers.len() == HEADER_LEN * (confirmations + 1),
        MinerError::InvalidHeader
    );
    require!(
        headers.len() <= HEADER_LEN * (MAX_CONFIRMATIONS as usize + 1),
        MinerError::InvalidHeader
    );

    let mut claimed_hash = [0u8; 32];
    let mut previous: Option<[u8; 32]> = None;
    let mut cached_epoch: Option<(u64, u32, [u8; 32])> = None;

    for index in 0..=confirmations {
        let offset = index * HEADER_LEN;
        let raw = &headers[offset..offset + HEADER_LEN];
        let header = Header::parse(raw)?;
        let block_hash = Header::hash(raw);

        let epoch = (height as u64 + index as u64) / 2016;
        let (expected_bits, target) = match cached_epoch {
            Some((last_epoch, bits, target)) if last_epoch == epoch => (bits, target),
            _ => {
                let bits = ctx.accounts.table.bits_for(epoch)?;
                let target = target_from_bits(bits)?;
                cached_epoch = Some((epoch, bits, target));
                (bits, target)
            }
        };
        require!(header.bits == expected_bits, MinerError::WrongDifficulty);
        require!(
            meets_target(&block_hash, &target),
            MinerError::InsufficientWork
        );

        if index == 0 {
            require!(
                header.merkle_root == ctx.accounts.draft.merkle_root,
                MinerError::InvalidMerkleProof
            );
            require!(
                header.version_signals(bip9_bit),
                MinerError::InvalidVersion
            );
            claimed_hash = block_hash;
        } else {
            require!(
                Some(header.prev_block) == previous,
                MinerError::InvalidChain
            );
        }
        previous = Some(block_hash);
    }

    let id_bytes = campaign_id.to_le_bytes();
    let bump_bytes = [campaign_bump];
    let signer_seeds: &[&[u8]] = &[&b"campaign"[..], &id_bytes, &bump_bytes];

    token::transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.recipient_ata.to_account_info(),
                authority: ctx.accounts.campaign.to_account_info(),
            },
            &[signer_seeds],
        ),
        reward,
        ctx.accounts.mint.decimals,
    )?;

    let claim = &mut ctx.accounts.claim;
    claim.campaign = campaign_key;
    claim.height = height;
    claim.recipient = recipient;
    claim.block_hash = claimed_hash;
    claim.claimed_at = Clock::get()?.unix_timestamp;
    claim.bump = ctx.bumps.claim;

    let campaign = &mut ctx.accounts.campaign;
    campaign.claimed_count = campaign
        .claimed_count
        .checked_add(1)
        .ok_or(MinerError::MathOverflow)?;

    emit!(Claimed {
        campaign: campaign_key,
        height,
        recipient,
        block_hash: claimed_hash,
        amount: reward,
    });

    Ok(())
}

pub fn process_close_draft(ctx: Context<CloseDraft>) -> Result<()> {
    if ctx.accounts.closer.key() != ctx.accounts.draft.stager {
        let now = Clock::get()?.unix_timestamp;
        let expires = ctx
            .accounts
            .draft
            .created_at
            .checked_add(DRAFT_TTL_SECONDS)
            .ok_or(MinerError::MathOverflow)?;
        require!(now >= expires, MinerError::DraftNotExpired);
    }
    Ok(())
}

pub fn process_set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
    ctx.accounts.config.paused = paused;
    Ok(())
}

pub fn process_update_admin(ctx: Context<UpdateAdmin>, new_admin: Pubkey) -> Result<()> {
    require!(new_admin != Pubkey::default(), MinerError::Unauthorized);
    ctx.accounts.config.admin = new_admin;
    Ok(())
}

pub fn process_withdraw_campaign(ctx: Context<WithdrawCampaign>, amount: u64) -> Result<()> {
    require!(amount > 0, MinerError::InvalidCampaign);

    let id_bytes = ctx.accounts.campaign.id.to_le_bytes();
    let bump_bytes = [ctx.accounts.campaign.bump];
    let signer_seeds: &[&[u8]] = &[&b"campaign"[..], &id_bytes, &bump_bytes];

    token::transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.admin_ata.to_account_info(),
                authority: ctx.accounts.campaign.to_account_info(),
            },
            &[signer_seeds],
        ),
        amount,
        ctx.accounts.mint.decimals,
    )?;
    Ok(())
}

pub fn process_close_campaign(ctx: Context<CloseCampaign>) -> Result<()> {
    let id_bytes = ctx.accounts.campaign.id.to_le_bytes();
    let bump_bytes = [ctx.accounts.campaign.bump];
    let signer_seeds: &[&[u8]] = &[&b"campaign"[..], &id_bytes, &bump_bytes];

    token::close_account(CpiContext::new_with_signer(
        ctx.accounts.token_program.to_account_info(),
        CloseAccount {
            account: ctx.accounts.vault.to_account_info(),
            destination: ctx.accounts.admin.to_account_info(),
            authority: ctx.accounts.campaign.to_account_info(),
        },
        &[signer_seeds],
    ))?;
    Ok(())
}
