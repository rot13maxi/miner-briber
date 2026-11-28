use anchor_lang::prelude::*;

#[error_code]
pub enum MinerError {
    #[msg("Invalid header length or encoding")]
    InvalidHeader,
    #[msg("Invalid compact target")]
    InvalidTarget,
    #[msg("Block hash does not meet target")]
    InsufficientWork,
    #[msg("BIP9 version bits invalid or signaling bit not set")]
    InvalidVersion,
    #[msg("Header chain linkage broken")]
    InvalidChain,
    #[msg("Invalid coinbase transaction")]
    InvalidCoinbase,
    #[msg("Coinbase height does not match claimed height")]
    HeightMismatch,
    #[msg("Recipient pubkey not committed in coinbase")]
    MissingRecipient,
    #[msg("Payout script not found in coinbase outputs")]
    PayoutNotFound,
    #[msg("Unsupported payout script (P2WPKH or P2TR only)")]
    InvalidPayoutScript,
    #[msg("Invalid Merkle proof")]
    InvalidMerkleProof,
    #[msg("Height outside campaign range")]
    HeightOutOfRange,
    #[msg("Difficulty table entry missing")]
    DifficultyMissing,
    #[msg("Header nBits does not match difficulty table")]
    WrongDifficulty,
    #[msg("Campaign is full")]
    CampaignFull,
    #[msg("Claims are paused")]
    Paused,
    #[msg("Unauthorized")]
    Unauthorized,
    #[msg("Invalid campaign parameters")]
    InvalidCampaign,
    #[msg("Coinbase transaction too large")]
    CoinbaseTooLarge,
    #[msg("Draft not yet expired")]
    DraftNotExpired,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Epoch outside difficulty table")]
    EpochOutOfRange,
    #[msg("Epoch bits already set")]
    EpochLocked,
    #[msg("Campaign vault must be empty before closing")]
    VaultNotEmpty,
    #[msg("Claim draft is not finalized")]
    DraftNotFinalized,
    #[msg("Invalid proof buffer chunk offset or length")]
    InvalidBufferChunk,
    #[msg("Proof buffer upload is incomplete")]
    BufferIncomplete,
}
