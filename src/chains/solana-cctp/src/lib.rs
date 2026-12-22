//! `deposit_for_burn` really burns; `receive_message` pays from a custody account after checking the simulated Circle's
//! signature (the first 32 bytes of the attestation are keccak256 of the message) and records the nonce.
#![allow(unexpected_cfgs)]

use solana_program::{
    account_info::AccountInfo, clock::Clock, entrypoint::ProgramResult, hash::hash, instruction::AccountMeta,
    instruction::Instruction, keccak, msg, program::invoke, program::invoke_signed, program_error::ProgramError,
    pubkey::Pubkey, rent::Rent, system_instruction, sysvar::Sysvar,
};

solana_program::entrypoint!(process);

fn bytes<'a>(d: &'a [u8], at: &mut usize) -> Result<&'a [u8], ProgramError> {
    let len = d.get(*at..*at + 4).ok_or(ProgramError::InvalidInstructionData)?;
    let len = u32::from_le_bytes(len.try_into().unwrap()) as usize;
    let out = d.get(*at + 4..*at + 4 + len).ok_or(ProgramError::InvalidInstructionData)?;
    *at += 4 + len;
    Ok(out)
}

fn be64(m: &[u8], at: usize) -> u64 {
    u64::from_be_bytes(m[at + 24..at + 32].try_into().unwrap())
}

pub fn process(program_id: &Pubkey, a: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let disc = data.get(..8).ok_or(ProgramError::InvalidInstructionData)?;
    if disc == &hash(b"global:deposit_for_burn").to_bytes()[..8] {
        let amount = data.get(8..16).ok_or(ProgramError::InvalidInstructionData)?;
        let mut burn = vec![8u8];
        burn.extend_from_slice(amount);
        let ix = Instruction {
            program_id: *a[14].key,
            accounts: vec![
                AccountMeta::new(*a[3].key, false),
                AccountMeta::new(*a[10].key, false),
                AccountMeta::new_readonly(*a[0].key, true),
            ],
            data: burn,
        };
        return invoke(&ix, a);
    }
    if disc != &hash(b"global:receive_message").to_bytes()[..8] {
        return Err(ProgramError::InvalidInstructionData);
    }
    let mut at = 8;
    let message = bytes(data, &mut at)?;
    let attestation = bytes(data, &mut at)?;
    if message.len() < 376 || attestation.len() < 32 || attestation[..32] != keccak::hash(message).to_bytes() {
        msg!("Error Code: InvalidAttestation");
        return Err(ProgramError::InvalidArgument);
    }
    let expiration = be64(message, 344);
    if expiration != 0 && Clock::get()?.slot > expiration {
        msg!("Error Code: MessageExpired");
        return Err(ProgramError::InvalidArgument);
    }
    let (payer, used, custody, tp) = (&a[0], &a[4], &a[16], &a[17]);
    let nonce = &message[12..44];
    let (key, bump) = Pubkey::find_program_address(&[b"used_nonce", nonce], program_id);
    if used.key != &key || used.data_len() != 0 {
        msg!("Error Code: NonceAlreadyUsed");
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    let rent = Rent::get()?.minimum_balance(1);
    invoke_signed(
        &system_instruction::create_account(payer.key, used.key, rent, 1, program_id),
        a,
        &[&[b"used_nonce", nonce, &[bump]]],
    )?;
    if a[15].owner != tp.key || message.get(184..216) != Some(a[15].key.as_ref()) {
        msg!("Error Code: InvalidMintRecipient");
        return Err(ProgramError::InvalidArgument);
    }
    // the only address of this program's own that the real client passes: it owns the custody account
    let token_messenger = *a[5].key;
    let seeds: &[&[u8]] = &[b"message_transmitter_authority", token_messenger.as_ref()];
    let (owner, owner_bump) = Pubkey::find_program_address(seeds, program_id);
    let fee = be64(message, 312);
    let pay = |to: &AccountInfo, amount: u64| {
        let mut d = vec![3u8];
        d.extend_from_slice(&amount.to_le_bytes());
        let ix = Instruction {
            program_id: *tp.key,
            accounts: vec![
                AccountMeta::new(*custody.key, false),
                AccountMeta::new(*to.key, false),
                AccountMeta::new_readonly(owner, true),
            ],
            data: d,
        };
        invoke_signed(&ix, a, &[&[seeds[0], seeds[1], &[owner_bump]]])
    };
    pay(&a[15], be64(message, 216).saturating_sub(fee))?;
    pay(&a[14], fee)
}
