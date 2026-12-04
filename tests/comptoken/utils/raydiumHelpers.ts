import { default as anchor, BorshCoder, type Idl as AnchorIdl } from "@anchor-lang/core";
import { addresses, type ComptokenProgram } from "@compto/comptoken.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { expect } from "chai";
import fs from "fs";
import type { AddedAccount } from "solana-bankrun";
const { BN } = anchor;
const { getUnstakedMintAddress } = addresses;

import { baseProgram, createTokenAccountAddedAccount, USDC_DECIMALS } from "./accountPreinitHelpers.ts";

// Helpers for standing up the COMP/USDC pool of our raydium cp-swap fork (loaded by prepareTest) directly as bankrun
// accounts, so that add_liquidity's deposit CPI runs against real raydium code with fully controlled reserves and
// oracle history.

const projectRoot = `${import.meta.dirname}/../../..`;
export const raydiumIdl = JSON.parse(fs.readFileSync(`${projectRoot}/idls/raydium_cp_swap.json`, "utf8")) as AnchorIdl;
export const raydiumCoder = new BorshCoder(raydiumIdl);
export const RAYDIUM_CP_SWAP_PROGRAM_ID = new PublicKey(raydiumIdl.address);

const Q32 = 1n << 32n;
const SECONDS_PER_DAY = 86_400;
const TWAP_WINDOW_SECONDS = raydiumConstantNumber("TWAP_WINDOW_SECONDS");
const TWAP_WINDOWS = raydiumConstantNumber("TWAP_LOOKBACK_SECONDS") / TWAP_WINDOW_SECONDS;
const CHECKPOINT_NUM = TWAP_WINDOWS + 1;
const DEPOSIT_FLOOR_BPS = BigInt(raydiumConstantNumber("DEPOSIT_FLOOR_BPS"));

function raydiumConstant(name: string): string {
    const constant = raydiumIdl.constants!.find((c) => c.name === name);
    if (constant === null || constant === undefined) {
        throw new Error(`bad raydium constant name: ${name}`);
    }
    return constant.value;
}

function raydiumConstantBytes(name: string): Buffer {
    return Buffer.from(JSON.parse(raydiumConstant(name)));
}

function raydiumConstantNumber(name: string): number {
    return Number(raydiumConstant(name));
}

export function getRaydiumAuthorityAndBump(): [PublicKey, number] {
    return PublicKey.findProgramAddressSync([raydiumConstantBytes("AUTH_SEED")], RAYDIUM_CP_SWAP_PROGRAM_ID);
}

/** Raydium orders a pool's tokens by ascending pubkey bytes. */
export function isComptokenToken0(): boolean {
    const unstakedMint = getUnstakedMintAddress(baseProgram);
    return Buffer.compare(unstakedMint.toBuffer(), baseProgram.constants.usdcMintAddress.toBuffer()) < 0;
}

export function getPoolAddresses(poolState: PublicKey = baseProgram.constants.compUsdcPoolAddress) {
    const unstakedMint = getUnstakedMintAddress(baseProgram);
    const usdcMint = baseProgram.constants.usdcMintAddress;
    const vault = (mint: PublicKey) =>
        PublicKey.findProgramAddressSync(
            [raydiumConstantBytes("POOL_VAULT_SEED"), poolState.toBuffer(), mint.toBuffer()],
            RAYDIUM_CP_SWAP_PROGRAM_ID
        )[0];
    return {
        poolState,
        observationState: PublicKey.findProgramAddressSync(
            [raydiumConstantBytes("OBSERVATION_SEED"), poolState.toBuffer()],
            RAYDIUM_CP_SWAP_PROGRAM_ID
        )[0],
        poolComptokenVault: vault(unstakedMint),
        poolUsdcVault: vault(usdcMint),
    };
}

export type PoolAddresses = ReturnType<typeof getPoolAddresses>;

/** Prices of both tokens in terms of each other (raw units), as raydium's Q32.32 `Prices`. */
export type Prices = { token0X32: bigint; token1X32: bigint };

/** The prices of a pool with the given reserves. */
export function poolPrices(comptokenReserve: bigint, usdcReserve: bigint): Prices {
    const comptokenX32 = (usdcReserve * Q32) / comptokenReserve;
    const usdcX32 = (comptokenReserve * Q32) / usdcReserve;
    return isComptokenToken0()
        ? { token0X32: comptokenX32, token1X32: usdcX32 }
        : { token0X32: usdcX32, token1X32: comptokenX32 };
}

/** Mirrors raydium's deposit_room: how much comptoken fits before its price drops to the floor below the anchor. */
export function depositRoom(comptokenReserve: bigint, usdcReserve: bigint, anchor: Prices): bigint {
    const anchorX32 = isComptokenToken0() ? anchor.token0X32 : anchor.token1X32;
    const room = (usdcReserve * Q32 * 10_000n) / (anchorX32 * DEPOSIT_FLOOR_BPS) - comptokenReserve;
    return room > 0n ? room : 0n;
}

/** Days since the unix epoch, as in PoolState's anchor_day. */
export function unixDay(date: Date = new Date()): number {
    return Math.floor(date.getTime() / 1000 / SECONDS_PER_DAY);
}

export async function createPoolStateAddedAccount({
    pool,
    anchorDay = 0,
    anchorPrices = { token0X32: 0n, token1X32: 0n },
}: {
    pool: PoolAddresses;
    /** day of the last deposit that set the anchor; 0 if there hasn't been one */
    anchorDay?: number;
    anchorPrices?: Prices;
}): Promise<AddedAccount> {
    const comptokenSide = {
        vault: pool.poolComptokenVault,
        mint: getUnstakedMintAddress(baseProgram),
        program: TOKEN_2022_PROGRAM_ID,
        decimals: baseProgram.constants.mintDecimals,
    };
    const usdcSide = {
        vault: pool.poolUsdcVault,
        mint: baseProgram.constants.usdcMintAddress,
        program: TOKEN_PROGRAM_ID,
        decimals: USDC_DECIMALS,
    };
    const [token0, token1] = isComptokenToken0() ? [comptokenSide, usdcSide] : [usdcSide, comptokenSide];
    const [, authBump] = getRaydiumAuthorityAndBump();

    const data = await raydiumCoder.accounts.encode("PoolState", {
        token_0_vault: token0.vault,
        token_1_vault: token1.vault,
        token_0_mint: token0.mint,
        token_1_mint: token1.mint,
        token_0_program: token0.program,
        token_1_program: token1.program,
        observation_key: pool.observationState,
        auth_bump: authBump,
        mint_0_decimals: token0.decimals,
        mint_1_decimals: token1.decimals,
        anchor_day: new BN(anchorDay),
        anchor_token_0_price_x32: new BN(anchorPrices.token0X32.toString()),
        anchor_token_1_price_x32: new BN(anchorPrices.token1X32.toString()),
    });
    expect(data.length).to.equal(raydiumCoder.accounts.size("PoolState"), "PoolState data length mismatch");

    return {
        address: pool.poolState,
        info: {
            owner: RAYDIUM_CP_SWAP_PROGRAM_ID,
            data,
            executable: false,
            lamports: 1_000_000_000, // arbitrary lamport amount
        },
    };
}

/** Builds the oracle of a pool that has always traded at `prices`, last updated at `now` (unix seconds). */
export function createObservationStateAddedAccount({
    pool,
    prices,
    now = Math.floor(Date.now() / 1000),
}: {
    pool: PoolAddresses;
    prices: Prices;
    now?: number;
}): AddedAccount {
    const cumulativeAt = (timestamp: number): Prices => ({
        token0X32: prices.token0X32 * BigInt(timestamp),
        token1X32: prices.token1X32 * BigInt(timestamp),
    });
    const checkpoints = new Array<Prices>(CHECKPOINT_NUM);
    const currentWindow = Math.floor(now / TWAP_WINDOW_SECONDS);
    for (let window = currentWindow - TWAP_WINDOWS; window <= currentWindow; window++) {
        checkpoints[window % CHECKPOINT_NUM] = cumulativeAt(window * TWAP_WINDOW_SECONDS);
    }

    // ObservationState is too large for raydiumCoder.accounts.encode's fixed buffer, so encode manually (packed layout)
    const data = Buffer.alloc(raydiumCoder.accounts.size("ObservationState"));
    let offset = 0;
    data.set(raydiumCoder.accounts.accountDiscriminator("ObservationState"), offset);
    offset += 8;
    data.set(pool.poolState.toBuffer(), offset);
    offset += 32;
    data.writeBigUInt64LE(BigInt(now), offset); // last_update_timestamp
    offset += 8;
    for (const { token0X32, token1X32 } of [prices, cumulativeAt(now), ...checkpoints]) {
        offset = writeU128LE(token0X32, data, offset);
        offset = writeU128LE(token1X32, data, offset);
    }
    expect(offset).to.equal(data.length, "ObservationState data length mismatch");

    return {
        address: pool.observationState,
        info: {
            owner: RAYDIUM_CP_SWAP_PROGRAM_ID,
            data,
            executable: false,
            lamports: 1_000_000_000, // arbitrary lamport amount
        },
    };
}

function writeU128LE(value: bigint, buffer: Buffer, offset: number): number {
    const wrapped = BigInt.asUintN(128, value);
    buffer.writeBigUInt64LE(wrapped & ((1n << 64n) - 1n), offset);
    buffer.writeBigUInt64LE(wrapped >> 64n, offset + 8);
    return offset + 16;
}

/**
 * All accounts making up a COMP/USDC pool (pool state, oracle and vaults). By default the oracle shows the pool having
 * always traded at its current price, and there hasn't been a deposit yet.
 */
export async function createComptokenUsdcPoolAddedAccounts({
    pool = getPoolAddresses(),
    comptokenReserve,
    usdcReserve,
    oraclePrices = poolPrices(comptokenReserve, usdcReserve),
    anchorDay,
    anchorPrices,
}: {
    pool?: PoolAddresses;
    comptokenReserve: bigint;
    usdcReserve: bigint;
    oraclePrices?: Prices;
    anchorDay?: number;
    anchorPrices?: Prices;
}): Promise<{ pool: PoolAddresses; accounts: AddedAccount[] }> {
    const [raydiumAuthority] = getRaydiumAuthorityAndBump();

    const accounts = [
        await createPoolStateAddedAccount({ pool, anchorDay, anchorPrices }),
        createObservationStateAddedAccount({ pool, prices: oraclePrices }),
        createTokenAccountAddedAccount({
            address: pool.poolComptokenVault,
            mint: getUnstakedMintAddress(baseProgram),
            owner: raydiumAuthority,
            amount: comptokenReserve,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
        }),
        createTokenAccountAddedAccount({
            address: pool.poolUsdcVault,
            mint: baseProgram.constants.usdcMintAddress,
            owner: raydiumAuthority,
            amount: usdcReserve,
            tokenProgram: TOKEN_PROGRAM_ID,
        }),
    ];

    return { pool, accounts };
}

export async function fetchPoolState(program: ComptokenProgram, pool: PoolAddresses) {
    const info = await program.provider.connection.getAccountInfo(pool.poolState);
    return raydiumCoder.accounts.decode("PoolState", info!.data);
}

export function addLiquidityBuilder({
    program,
    pool,
    accounts = {},
}: {
    program: ComptokenProgram;
    pool: PoolAddresses;
    accounts?: Partial<PoolAddresses>;
}) {
    // comptoken.js's bundled IDL types still describe add_liquidity's accounts for the old raydium fork
    return (program as any).methods.addLiquidity().accountsPartial({ ...pool, ...accounts });
}

export async function addLiquidity(args: Parameters<typeof addLiquidityBuilder>[0]): Promise<string> {
    return addLiquidityBuilder(args).rpc();
}
