use anchor_lang::prelude::*;
use anchor_spl::{
    token_2022::Token2022,
    token_interface::{Mint, TokenAccount},
};

use crate::{
    constants::{COMPTOKEN_LIQUIDITY_TOKEN_ACCOUNT_SEED, COMP_USDC_POOL_ADDRESS, GLOBAL_DATA_SEED, UNSTAKED_MINT_SEED},
    error::ComptokenError,
    raydium::{self, cpi::accounts::Deposit, program::RaydiumCpSwap},
    state::global_data::GlobalData,
    utils::helpers::{get_current_time, normalize_time},
};

#[derive(Accounts)]
#[instruction()]
pub struct AddLiquidity<'info> {
    #[account(
        seeds = [GLOBAL_DATA_SEED],
        bump,
    )]
    pub global_data: AccountLoader<'info, GlobalData>,

    // raydium accepts a deposit of either pool token; passing this as the deposit mint is what forces
    // it to be comptoken
    #[account(
        seeds = [UNSTAKED_MINT_SEED],
        bump,
        mint::token_program = token_2022_program,
    )]
    pub unstaked_mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        seeds = [COMPTOKEN_LIQUIDITY_TOKEN_ACCOUNT_SEED],
        bump,
        token::mint = unstaked_mint,
        token::authority = global_data,
        token::token_program = token_2022_program,
    )]
    pub comptoken_liquidity_token_account: InterfaceAccount<'info, TokenAccount>,

    /// CHECK: the address is fixed, and raydium validates the contents
    #[account(mut, address = COMP_USDC_POOL_ADDRESS)]
    pub pool_state: UncheckedAccount<'info>,

    /// CHECK: validated against pool_state by raydium
    #[account(mut)]
    pub pool_comptoken_vault: UncheckedAccount<'info>,

    /// CHECK: validated against pool_state by raydium
    pub pool_usdc_vault: UncheckedAccount<'info>,

    /// CHECK: validated against pool_state by raydium
    #[account(mut)]
    pub observation_state: UncheckedAccount<'info>,

    pub raydium_cp_swap_program: Program<'info, RaydiumCpSwap>,
    pub token_2022_program: Program<'info, Token2022>,
}

/// Deposits the comptoken that daily_distribution minted to the program's working balance into the
/// COMP/USDC pool, as far as the pool's price floor allows; the rest stays for a later call. Kept
/// separate from daily_distribution so that a pool-side failure only defers the deposit rather than
/// reverting the day's yield/UBI bookkeeping.
///
/// Permissionless, but the first deposit of each day sets the price that the day's floor is based on.
/// So it requires today's distribution to have run, otherwise anyone could set that price too early,
/// and it calls raydium even when there is nothing to deposit.
pub fn add_liquidity(ctx: Context<AddLiquidity>) -> Result<()> {
    let last_distribution = ctx.accounts.global_data.load()?.daily_distribution.last_update_timestamp;
    require!(last_distribution == normalize_time(get_current_time()), ComptokenError::DailyDistributionNotRun);

    raydium::cpi::deposit(
        CpiContext::new(
            ctx.accounts.raydium_cp_swap_program.to_account_info(),
            Deposit {
                depositor: ctx.accounts.global_data.to_account_info(),
                pool_state: ctx.accounts.pool_state.to_account_info(),
                depositor_token_account: ctx.accounts.comptoken_liquidity_token_account.to_account_info(),
                deposit_vault: ctx.accounts.pool_comptoken_vault.to_account_info(),
                other_vault: ctx.accounts.pool_usdc_vault.to_account_info(),
                deposit_token_mint: ctx.accounts.unstaked_mint.to_account_info(),
                deposit_token_program: ctx.accounts.token_2022_program.to_account_info(),
                observation_state: ctx.accounts.observation_state.to_account_info(),
            },
        )
        .with_signer(&[&[GLOBAL_DATA_SEED, &[ctx.bumps.global_data]]]),
        // max_amount: raydium deposits less if the price floor is hit first
        ctx.accounts.comptoken_liquidity_token_account.amount,
    )
}
