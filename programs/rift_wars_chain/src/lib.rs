use anchor_lang::prelude::*;

declare_id!("11111111111111111111111111111111");

#[program]
pub mod rift_wars_chain {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        let config = &mut ctx.accounts.config;
        config.authority = ctx.accounts.authority.key();
        config.total_commanders = 0;
        config.total_matches = 0;
        config.bump = ctx.bumps.config;
        Ok(())
    }

    pub fn register_commander(ctx: Context<RegisterCommander>, name: String) -> Result<()> {
        let trimmed = name.trim();
        require!(
            !trimmed.is_empty() && trimmed.len() <= 24,
            RiftError::InvalidName
        );

        let now = Clock::get()?.unix_timestamp;
        let profile = &mut ctx.accounts.commander_profile;
        profile.wallet = ctx.accounts.wallet.key();
        profile.name = trimmed.to_string();
        profile.wins = 0;
        profile.matches_played = 0;
        profile.total_score = 0;
        profile.win_streak = 0;
        profile.best_streak = 0;
        profile.created_at = now;
        profile.updated_at = now;
        profile.bump = ctx.bumps.commander_profile;

        let config = &mut ctx.accounts.config;
        config.total_commanders = config
            .total_commanders
            .checked_add(1)
            .ok_or(RiftError::MathOverflow)?;

        Ok(())
    }

    pub fn update_name(ctx: Context<UpdateName>, name: String) -> Result<()> {
        let trimmed = name.trim();
        require!(
            !trimmed.is_empty() && trimmed.len() <= 24,
            RiftError::InvalidName
        );

        let profile = &mut ctx.accounts.commander_profile;
        profile.name = trimmed.to_string();
        profile.updated_at = Clock::get()?.unix_timestamp;
        Ok(())
    }

    pub fn record_victory(
        ctx: Context<RecordVictory>,
        match_id: [u8; 32],
        player_count: u8,
        rounds_played: u16,
        winner_score: u32,
    ) -> Result<()> {
        require!(
            (2..=8).contains(&player_count),
            RiftError::InvalidPlayerCount
        );

        let now = Clock::get()?.unix_timestamp;
        let profile = &mut ctx.accounts.winner_profile;

        profile.wins = profile.wins.saturating_add(1);
        profile.matches_played = profile.matches_played.saturating_add(1);
        profile.total_score = profile.total_score.saturating_add(winner_score as u64);
        profile.win_streak = profile.win_streak.saturating_add(1);
        if profile.win_streak > profile.best_streak {
            profile.best_streak = profile.win_streak;
        }
        profile.updated_at = now;

        let record = &mut ctx.accounts.match_record;
        record.match_id = match_id;
        record.winner = profile.wallet;
        record.player_count = player_count;
        record.rounds_played = rounds_played;
        record.winner_score = winner_score;
        record.recorded_at = now;
        record.bump = ctx.bumps.match_record;

        let config = &mut ctx.accounts.config;
        config.total_matches = config
            .total_matches
            .checked_add(1)
            .ok_or(RiftError::MathOverflow)?;

        emit!(VictoryRecorded {
            match_id,
            winner: profile.wallet,
            player_count,
            rounds_played,
            winner_score,
            recorded_at: now,
        });

        Ok(())
    }
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        init,
        payer = authority,
        space = 8 + GameConfig::INIT_SPACE,
        seeds = [b"config"],
        bump
    )]
    pub config: Account<'info, GameConfig>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RegisterCommander<'info> {
    #[account(mut)]
    pub wallet: Signer<'info>,

    #[account(
        mut,
        seeds = [b"config"],
        bump = config.bump
    )]
    pub config: Account<'info, GameConfig>,

    #[account(
        init,
        payer = wallet,
        space = 8 + CommanderProfile::INIT_SPACE,
        seeds = [b"commander", wallet.key().as_ref()],
        bump
    )]
    pub commander_profile: Account<'info, CommanderProfile>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateName<'info> {
    pub wallet: Signer<'info>,

    #[account(
        mut,
        seeds = [b"commander", wallet.key().as_ref()],
        bump = commander_profile.bump,
        has_one = wallet
    )]
    pub commander_profile: Account<'info, CommanderProfile>,
}

#[derive(Accounts)]
#[instruction(match_id: [u8; 32])]
pub struct RecordVictory<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    pub authority: Signer<'info>,

    #[account(
        mut,
        seeds = [b"config"],
        bump = config.bump,
        has_one = authority @ RiftError::Unauthorized
    )]
    pub config: Account<'info, GameConfig>,

    #[account(
        mut,
        seeds = [b"commander", winner_profile.wallet.as_ref()],
        bump = winner_profile.bump
    )]
    pub winner_profile: Account<'info, CommanderProfile>,

    #[account(
        init,
        payer = payer,
        space = 8 + MatchRecord::INIT_SPACE,
        seeds = [b"match", match_id.as_ref()],
        bump
    )]
    pub match_record: Account<'info, MatchRecord>,

    pub system_program: Program<'info, System>,
}

#[account]
#[derive(InitSpace)]
pub struct GameConfig {
    pub authority: Pubkey,
    pub total_commanders: u64,
    pub total_matches: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct CommanderProfile {
    pub wallet: Pubkey,
    #[max_len(24)]
    pub name: String,
    pub wins: u32,
    pub matches_played: u32,
    pub total_score: u64,
    pub win_streak: u16,
    pub best_streak: u16,
    pub created_at: i64,
    pub updated_at: i64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct MatchRecord {
    pub match_id: [u8; 32],
    pub winner: Pubkey,
    pub player_count: u8,
    pub rounds_played: u16,
    pub winner_score: u32,
    pub recorded_at: i64,
    pub bump: u8,
}

#[event]
pub struct VictoryRecorded {
    pub match_id: [u8; 32],
    pub winner: Pubkey,
    pub player_count: u8,
    pub rounds_played: u16,
    pub winner_score: u32,
    pub recorded_at: i64,
}

#[error_code]
pub enum RiftError {
    #[msg("Only the authorized Rift Wars server can verify match results.")]
    Unauthorized,
    #[msg("Commander name must be 1–24 characters.")]
    InvalidName,
    #[msg("Rift Wars matches must have between 2 and 8 commanders.")]
    InvalidPlayerCount,
    #[msg("Arithmetic overflow.")]
    MathOverflow,
}
