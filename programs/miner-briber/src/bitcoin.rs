use anchor_lang::prelude::*;
use anchor_lang::solana_program::hash;

use crate::error::MinerError;

pub const HEADER_LEN: usize = 80;
pub const MAX_MERKLE_DEPTH: usize = 32;
pub const MAX_COINBASE_LEN: usize = 1024;

#[derive(Clone, Copy)]
pub struct Header {
    pub version: i32,
    pub prev_block: [u8; 32],
    pub merkle_root: [u8; 32],
    pub bits: u32,
}

impl Header {
    pub fn parse(raw: &[u8]) -> Result<Self> {
        require!(raw.len() == HEADER_LEN, MinerError::InvalidHeader);
        let version = i32::from_le_bytes(raw[0..4].try_into().unwrap());
        let mut prev_block = [0u8; 32];
        prev_block.copy_from_slice(&raw[4..36]);
        let mut merkle_root = [0u8; 32];
        merkle_root.copy_from_slice(&raw[36..68]);
        let bits = u32::from_le_bytes(raw[72..76].try_into().unwrap());
        Ok(Self {
            version,
            prev_block,
            merkle_root,
            bits,
        })
    }

    pub fn hash(raw: &[u8]) -> [u8; 32] {
        double_sha256(raw)
    }

    pub fn version_signals(&self, bit: u8) -> bool {
        let version = self.version as u32;
        bit <= 28
            && (version & 0xE000_0000) == 0x2000_0000
            && (version & (1u32 << bit)) != 0
    }
}

pub fn double_sha256(data: &[u8]) -> [u8; 32] {
    let first = hash::hash(data);
    hash::hash(&first.to_bytes()).to_bytes()
}

pub fn target_from_bits(bits: u32) -> Result<[u8; 32]> {
    let exponent = (bits >> 24) as usize;
    let mantissa = bits & 0x007f_ffff;
    require!(bits & 0x0080_0000 == 0, MinerError::InvalidTarget);
    require!(mantissa != 0, MinerError::InvalidTarget);
    require!((3..=32).contains(&exponent), MinerError::InvalidTarget);

    let mut target = [0u8; 32];
    let offset = exponent - 3;
    let mantissa_bytes = mantissa.to_le_bytes();
    target[offset..offset + 3].copy_from_slice(&mantissa_bytes[..3]);
    Ok(target)
}

pub fn meets_target(hash: &[u8; 32], target: &[u8; 32]) -> bool {
    for i in (0..32).rev() {
        if hash[i] < target[i] {
            return true;
        }
        if hash[i] > target[i] {
            return false;
        }
    }
    true
}

pub fn merkle_root(txid: &[u8; 32], path: &[u8]) -> Result<[u8; 32]> {
    require!(path.len() % 32 == 0, MinerError::InvalidMerkleProof);
    require!(
        path.len() / 32 <= MAX_MERKLE_DEPTH,
        MinerError::InvalidMerkleProof
    );

    let mut current = *txid;
    for sibling in path.chunks(32) {
        let mut buf = [0u8; 64];
        buf[..32].copy_from_slice(&current);
        buf[32..].copy_from_slice(sibling);
        current = double_sha256(&buf);
    }
    Ok(current)
}

pub fn validate_payout_script(script: &[u8]) -> Result<()> {
    let p2wpkh = script.len() == 22 && script[0] == 0x00 && script[1] == 0x14;
    let p2tr = script.len() == 34 && script[0] == 0x51 && script[1] == 0x20;
    require!(p2wpkh || p2tr, MinerError::InvalidPayoutScript);
    Ok(())
}

fn read_bytes<'a>(data: &'a [u8], pos: &mut usize, n: usize) -> Result<&'a [u8]> {
    let end = (*pos).checked_add(n).ok_or(MinerError::MathOverflow)?;
    let out = data.get(*pos..end).ok_or(MinerError::InvalidCoinbase)?;
    *pos = end;
    Ok(out)
}

fn read_u32_le(data: &[u8], pos: &mut usize) -> Result<u32> {
    let bytes = read_bytes(data, pos, 4)?;
    Ok(u32::from_le_bytes(bytes.try_into().unwrap()))
}

fn read_u64_le(data: &[u8], pos: &mut usize) -> Result<u64> {
    let bytes = read_bytes(data, pos, 8)?;
    Ok(u64::from_le_bytes(bytes.try_into().unwrap()))
}

fn read_varint(data: &[u8], pos: &mut usize) -> Result<u64> {
    let first = *data.get(*pos).ok_or(MinerError::InvalidCoinbase)?;
    *pos += 1;
    match first {
        0..=0xfc => Ok(first as u64),
        0xfd => {
            let value = read_varint_le(data, pos, 2)?;
            require!(value >= 0xfd, MinerError::InvalidCoinbase);
            Ok(value)
        }
        0xfe => {
            let value = read_varint_le(data, pos, 4)?;
            require!(value >= 0x1_0000, MinerError::InvalidCoinbase);
            Ok(value)
        }
        0xff => {
            let value = read_varint_le(data, pos, 8)?;
            require!(value >= 0x1_0000_0000, MinerError::InvalidCoinbase);
            Ok(value)
        }
    }
}

fn read_varint_le(data: &[u8], pos: &mut usize, n: usize) -> Result<u64> {
    let bytes = read_bytes(data, pos, n)?;
    let mut value = 0u64;
    for (i, byte) in bytes.iter().enumerate() {
        value |= (*byte as u64) << (8 * i);
    }
    Ok(value)
}

pub fn parse_bip34_height(script_sig: &[u8]) -> Result<(u32, usize)> {
    let len = *script_sig.first().ok_or(MinerError::InvalidCoinbase)? as usize;
    require!(len > 0 && len <= 5, MinerError::InvalidCoinbase);

    let mut pos = 0usize;
    let bytes = read_bytes(script_sig, &mut pos, len + 1)?;
    let number = &bytes[1..];
    require!(number[len - 1] & 0x80 == 0, MinerError::InvalidCoinbase);
    if len > 1 && number[len - 1] == 0 {
        require!(number[len - 2] & 0x80 != 0, MinerError::InvalidCoinbase);
    }

    let mut value = 0u64;
    for (i, byte) in number.iter().enumerate() {
        value |= (*byte as u64) << (8 * i);
    }
    require!(value <= u32::MAX as u64, MinerError::InvalidCoinbase);
    Ok((value as u32, len + 1))
}

pub fn script_sig_contains(script_sig: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || script_sig.len() < needle.len() {
        return false;
    }
    script_sig.windows(needle.len()).any(|window| window == needle)
}

pub fn parse_coinbase(
    tx: &[u8],
    height: u32,
    recipient: &[u8],
    payout_script: &[u8],
) -> Result<[u8; 32]> {
    require!(tx.len() <= MAX_COINBASE_LEN, MinerError::CoinbaseTooLarge);

    let mut pos = 0usize;
    read_bytes(tx, &mut pos, 4)?; // version

    let input_count = read_varint(tx, &mut pos)?;
    require!(input_count == 1, MinerError::InvalidCoinbase);

    let prev_txid = read_bytes(tx, &mut pos, 32)?;
    require!(prev_txid.iter().all(|byte| *byte == 0), MinerError::InvalidCoinbase);
    let prev_index = read_u32_le(tx, &mut pos)?;
    require!(prev_index == u32::MAX, MinerError::InvalidCoinbase);

    let script_len =
        usize::try_from(read_varint(tx, &mut pos)?).map_err(|_| MinerError::InvalidCoinbase)?;
    require!(
        script_len >= 2 && script_len <= 100,
        MinerError::InvalidCoinbase
    );
    let script_sig = read_bytes(tx, &mut pos, script_len)?;

    read_bytes(tx, &mut pos, 4)?; // sequence

    let output_count = read_varint(tx, &mut pos)?;
    require!(
        output_count > 0 && output_count <= 32,
        MinerError::InvalidCoinbase
    );

    let mut payout_found = false;
    for _ in 0..output_count {
        let value = read_u64_le(tx, &mut pos)?;
        let output_len =
            usize::try_from(read_varint(tx, &mut pos)?).map_err(|_| MinerError::InvalidCoinbase)?;
        require!(output_len <= 256, MinerError::InvalidCoinbase);
        let output_script = read_bytes(tx, &mut pos, output_len)?;
        if value > 0 && output_script == payout_script {
            payout_found = true;
        }
    }
    require!(payout_found, MinerError::PayoutNotFound);

    read_bytes(tx, &mut pos, 4)?; // locktime
    require!(pos == tx.len(), MinerError::InvalidCoinbase);

    let (bip34_height, bip34_consumed) = parse_bip34_height(script_sig)?;
    require!(bip34_height == height, MinerError::HeightMismatch);
    require!(recipient.len() == 32, MinerError::MissingRecipient);
    let mut needle = [0u8; 35];
    needle[0] = b'M';
    needle[1] = b'B';
    needle[2] = 0x20;
    needle[3..].copy_from_slice(recipient);
    require!(
        script_sig_contains(&script_sig[bip34_consumed..], &needle),
        MinerError::MissingRecipient
    );
    Ok(double_sha256(tx))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_mainnet_target() {
        let target = target_from_bits(0x1d00_ffff).unwrap();
        assert!(target[..26].iter().all(|byte| *byte == 0));
        assert_eq!(target[26], 0xff);
        assert_eq!(target[27], 0xff);
        assert_eq!(target[28], 0x00);
        assert!(target[29..].iter().all(|byte| *byte == 0));
    }

    #[test]
    fn rejects_invalid_targets() {
        assert!(target_from_bits(0x1d80_ffff).is_err());
        assert!(target_from_bits(0x1d00_0000).is_err());
        assert!(target_from_bits(0x0200_ffff).is_err());
        assert!(target_from_bits(0x2100_ffff).is_err());
    }

    #[test]
    fn compares_256_bit_little_endian() {
        let mut hash = [0u8; 32];
        let mut target = [0u8; 32];
        hash[31] = 1;
        target[31] = 2;
        assert!(meets_target(&hash, &target));
        target[31] = 1;
        assert!(meets_target(&hash, &target));
        target[31] = 0;
        assert!(!meets_target(&hash, &target));
    }

    #[test]
    fn parses_bip34_height() {
        assert_eq!(parse_bip34_height(&[0x01, 0x01]).unwrap(), (1, 2));
        assert_eq!(parse_bip34_height(&[0x02, 0x80, 0x00]).unwrap(), (128, 3));
        assert_eq!(
            parse_bip34_height(&[0x03, 0x00, 0x80, 0x00]).unwrap(),
            (32_768, 4)
        );
        assert_eq!(
            parse_bip34_height(&[0x03, 0x00, 0x35, 0x0c]).unwrap(),
            (800_000, 4)
        );
        // Reject negative
        assert!(parse_bip34_height(&[0x01, 0x81]).is_err());
        // Reject non-minimal
        assert!(parse_bip34_height(&[0x02, 0x01, 0x00]).is_err());
        assert!(parse_bip34_height(&[0x03, 0x00, 0x7f, 0x00]).is_err());
        // Reject truncated
        assert!(parse_bip34_height(&[]).is_err());
        assert!(parse_bip34_height(&[0x02, 0x80]).is_err());
    }

    #[test]
    fn parses_canonical_varints() {
        let mut pos = 0;
        assert_eq!(read_varint(&[0xfc], &mut pos).unwrap(), 0xfc);
        assert_eq!(pos, 1);

        pos = 0;
        assert_eq!(read_varint(&[0xfd, 0xfd, 0x00], &mut pos).unwrap(), 0xfd);
        assert_eq!(pos, 3);

        pos = 0;
        assert_eq!(
            read_varint(&[0xfe, 0x00, 0x00, 0x01, 0x00], &mut pos).unwrap(),
            0x1_0000
        );
        assert_eq!(pos, 5);

        pos = 0;
        assert_eq!(
            read_varint(
                &[0xff, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00],
                &mut pos
            )
            .unwrap(),
            0x1_0000_0000
        );
        assert_eq!(pos, 9);

        // Reject non-canonical
        pos = 0;
        assert!(read_varint(&[0xfd, 0xfc, 0x00], &mut pos).is_err());
        pos = 0;
        assert!(read_varint(&[0xfe, 0xff, 0xff, 0x00, 0x00], &mut pos).is_err());
        pos = 0;
        assert!(read_varint(
            &[0xff, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00],
            &mut pos
        )
        .is_err());

        // Reject truncated
        pos = 0;
        assert!(read_varint(&[], &mut pos).is_err());
        pos = 0;
        assert!(read_varint(&[0xfd, 0xfd], &mut pos).is_err());
        pos = 0;
        assert!(read_varint(&[0xfe, 0x00, 0x00, 0x01], &mut pos).is_err());
    }

    #[test]
    fn parses_header_fields() {
        let mut raw = [0u8; HEADER_LEN];
        raw[0..4].copy_from_slice(&0x2000_0004u32.to_le_bytes());
        raw[4..36].copy_from_slice(&[0x11; 32]);
        raw[36..68].copy_from_slice(&[0x22; 32]);
        raw[72..76].copy_from_slice(&0x207f_ffffu32.to_le_bytes());
        let header = Header::parse(&raw).unwrap();
        assert_eq!(header.version, 0x2000_0004);
        assert_eq!(header.prev_block, [0x11; 32]);
        assert_eq!(header.merkle_root, [0x22; 32]);
        assert_eq!(header.bits, 0x207f_ffff);
        assert!(header.version_signals(2));
        assert!(!header.version_signals(3));
    }

    #[test]
    fn computes_merkle_roots() {
        let tx0 = [0x11u8; 32];
        let tx1 = [0x22u8; 32];
        let tx2 = [0x33u8; 32];

        // Single leaf
        assert_eq!(merkle_root(&tx0, &[]).unwrap(), tx0);

        // 2-leaf
        let mut pair01 = [0u8; 64];
        pair01[..32].copy_from_slice(&tx0);
        pair01[32..].copy_from_slice(&tx1);
        let h01 = double_sha256(&pair01);
        assert_eq!(merkle_root(&tx0, &tx1).unwrap(), h01);

        // 3-leaf (odd leaf duplicated: h22 = H(tx2 || tx2))
        let mut pair22 = [0u8; 64];
        pair22[..32].copy_from_slice(&tx2);
        pair22[32..].copy_from_slice(&tx2);
        let h22 = double_sha256(&pair22);
        let mut top = [0u8; 64];
        top[..32].copy_from_slice(&h01);
        top[32..].copy_from_slice(&h22);
        let root3 = double_sha256(&top);

        let mut path3 = Vec::with_capacity(64);
        path3.extend_from_slice(&tx1);
        path3.extend_from_slice(&h22);
        assert_eq!(merkle_root(&tx0, &path3).unwrap(), root3);

        // Wrong sibling
        let mut bad_path = path3.clone();
        bad_path[0] ^= 0xff;
        assert_ne!(merkle_root(&tx0, &bad_path).unwrap(), root3);
    }

    fn build_test_coinbase(
        bip34_bytes: &[u8],
        extra_script_sig: &[u8],
        prev_txid: [u8; 32],
        prev_index: u32,
        payout_value: u64,
        payout_script: &[u8],
    ) -> Vec<u8> {
        let mut script_sig = Vec::new();
        script_sig.extend_from_slice(bip34_bytes);
        script_sig.extend_from_slice(extra_script_sig);

        let mut tx = Vec::new();
        tx.extend_from_slice(&1u32.to_le_bytes()); // version
        tx.push(1); // input_count
        tx.extend_from_slice(&prev_txid);
        tx.extend_from_slice(&prev_index.to_le_bytes());
        tx.push(script_sig.len() as u8);
        tx.extend_from_slice(&script_sig);
        tx.extend_from_slice(&0xffff_ffffu32.to_le_bytes()); // sequence
        tx.push(1); // output_count
        tx.extend_from_slice(&payout_value.to_le_bytes());
        tx.push(payout_script.len() as u8);
        tx.extend_from_slice(payout_script);
        tx.extend_from_slice(&0u32.to_le_bytes()); // locktime
        tx
    }

    #[test]
    fn parses_and_validates_coinbase() {
        let recipient = [0xabu8; 32];
        let mut tagged_recipient = Vec::with_capacity(35);
        tagged_recipient.extend_from_slice(b"MB\x20");
        tagged_recipient.extend_from_slice(&recipient);

        let mut p2wpkh = [0u8; 22];
        p2wpkh[0] = 0x00;
        p2wpkh[1] = 0x14;
        p2wpkh[2..].copy_from_slice(&[0x55; 20]);

        let mut p2tr = [0u8; 34];
        p2tr[0] = 0x51;
        p2tr[1] = 0x20;
        p2tr[2..].copy_from_slice(&[0x66; 32]);

        let bip34 = &[0x03, 0x00, 0x35, 0x0c]; // height 800_000

        // Valid P2WPKH
        let tx_wpkh = build_test_coinbase(
            bip34,
            &tagged_recipient,
            [0u8; 32],
            u32::MAX,
            625_000_000,
            &p2wpkh,
        );
        assert_eq!(
            parse_coinbase(&tx_wpkh, 800_000, &recipient, &p2wpkh).unwrap(),
            double_sha256(&tx_wpkh)
        );

        // Valid P2TR
        let tx_tr = build_test_coinbase(
            bip34,
            &tagged_recipient,
            [0u8; 32],
            u32::MAX,
            625_000_000,
            &p2tr,
        );
        assert_eq!(
            parse_coinbase(&tx_tr, 800_000, &recipient, &p2tr).unwrap(),
            double_sha256(&tx_tr)
        );

        // Witness marker (00 01) rejected
        let mut tx_witness = Vec::new();
        tx_witness.extend_from_slice(&tx_wpkh[..4]);
        tx_witness.extend_from_slice(&[0x00, 0x01]);
        tx_witness.extend_from_slice(&tx_wpkh[4..]);
        assert!(parse_coinbase(&tx_witness, 800_000, &recipient, &p2wpkh).is_err());

        // Wrong prev_txid rejected
        let tx_bad_prev = build_test_coinbase(
            bip34,
            &tagged_recipient,
            [1u8; 32],
            u32::MAX,
            625_000_000,
            &p2wpkh,
        );
        assert!(parse_coinbase(&tx_bad_prev, 800_000, &recipient, &p2wpkh).is_err());

        // Wrong prev_index rejected
        let tx_bad_idx = build_test_coinbase(
            bip34,
            &tagged_recipient,
            [0u8; 32],
            0,
            625_000_000,
            &p2wpkh,
        );
        assert!(parse_coinbase(&tx_bad_idx, 800_000, &recipient, &p2wpkh).is_err());

        // Missing payout script rejected
        assert!(parse_coinbase(&tx_wpkh, 800_000, &recipient, &p2tr).is_err());

        // Zero-value payout rejected
        let tx_zero_val = build_test_coinbase(
            bip34,
            &tagged_recipient,
            [0u8; 32],
            u32::MAX,
            0,
            &p2wpkh,
        );
        assert!(parse_coinbase(&tx_zero_val, 800_000, &recipient, &p2wpkh).is_err());

        // Raw 32-byte recipient without MB\x20 prefix rejected
        let tx_raw_recipient = build_test_coinbase(
            bip34,
            &recipient,
            [0u8; 32],
            u32::MAX,
            625_000_000,
            &p2wpkh,
        );
        assert!(parse_coinbase(&tx_raw_recipient, 800_000, &recipient, &p2wpkh).is_err());

        // Height mismatch rejected
        assert!(parse_coinbase(&tx_wpkh, 800_001, &recipient, &p2wpkh).is_err());

        // Trailing bytes rejected
        let mut tx_trailing = tx_wpkh.clone();
        tx_trailing.push(0x00);
        assert!(parse_coinbase(&tx_trailing, 800_000, &recipient, &p2wpkh).is_err());
    }

    #[test]
    fn hashes_mainnet_genesis_block_header() {
        let mut raw = [0u8; HEADER_LEN];
        raw[0..4].copy_from_slice(&1u32.to_le_bytes());
        // prev_block: 32 zero bytes
        // merkle_root (internal byte order)
        raw[36..68].copy_from_slice(&[
            0x3b, 0xa3, 0xed, 0xfd, 0x7a, 0x7b, 0x12, 0xb2, 0x7a, 0xc7, 0x2c, 0x3e, 0x67, 0x76,
            0x8f, 0x61, 0x7f, 0xc8, 0x1b, 0xc3, 0x88, 0x8a, 0x51, 0x32, 0x3a, 0x9f, 0xb8, 0xaa,
            0x4b, 0x1e, 0x5e, 0x4a,
        ]);
        raw[68..72].copy_from_slice(&1_231_006_505u32.to_le_bytes());
        raw[72..76].copy_from_slice(&0x1d00_ffffu32.to_le_bytes());
        raw[76..80].copy_from_slice(&2_083_236_893u32.to_le_bytes());

        let hash = Header::hash(&raw);
        // Display order: 000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f
        let expected_le: [u8; 32] = [
            0x6f, 0xe2, 0x8c, 0x0a, 0xb6, 0xf1, 0xb3, 0x72, 0xc1, 0xa6, 0xa2, 0x46, 0xae, 0x63,
            0xf7, 0x4f, 0x93, 0x1e, 0x83, 0x65, 0xe1, 0x5a, 0x08, 0x9c, 0x68, 0xd6, 0x19, 0x00,
            0x00, 0x00, 0x00, 0x00,
        ];
        assert_eq!(hash, expected_le);
    }

    #[test]
    fn rejects_unsupported_payout_scripts() {
        assert!(validate_payout_script(&[0x00; 22]).is_err());
        let mut p2wpkh = [0u8; 22];
        p2wpkh[0] = 0x00;
        p2wpkh[1] = 0x14;
        assert!(validate_payout_script(&p2wpkh).is_ok());
        let mut p2tr = [0u8; 34];
        p2tr[0] = 0x51;
        p2tr[1] = 0x20;
        assert!(validate_payout_script(&p2tr).is_ok());
    }
}
