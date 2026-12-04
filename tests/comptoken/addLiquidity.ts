import { transactions, type ComptokenProgram } from "@compto/comptoken.js";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { expect } from "chai";
import { Clock, type AddedAccount, type ProgramTestContext } from "solana-bankrun";
const { dailyDistribution, methodBuilders } = transactions;

import {
    createComptokenLiquidityTokenAccountAddedAccount,
    createGlobalDataAddedAccount,
    createStakedMintAddedAccount,
    createUnstakedMintAddedAccount,
    getComptokenLiquidityTokenAccountAddress,
} from "./utils/accountPreinitHelpers.ts";
import {
    addLiquidity,
    addLiquidityBuilder,
    createComptokenUsdcPoolAddedAccounts,
    depositRoom,
    fetchPoolState,
    getPoolAddresses,
    poolPrices,
    unixDay,
    type PoolAddresses,
} from "./utils/raydiumHelpers.ts";
import { normalizeTime, prepareTest, subtractDays } from "./utils/utils.ts";

// 1,000,000.00 COMP against 10,000.000000 USDC, i.e. 1 COMP = $0.01 (100 raw usdc per raw comptoken)
const POOL_COMPTOKEN_RESERVE = 100_000_000n;
const POOL_USDC_RESERVE = 10_000_000_000n;
const POOL_PRICES = poolPrices(POOL_COMPTOKEN_RESERVE, POOL_USDC_RESERVE);
// floor(10,000,000,000 / (100 * 0.98)) - 100,000,000
const POOL_ROOM = 2_040_816n;

async function setup({
    comptokenBalance = 0n,
    globalData = {},
    pool: poolOptions = {},
    extraAccounts = [],
}: {
    comptokenBalance?: bigint;
    globalData?: Parameters<typeof createGlobalDataAddedAccount>[0];
    pool?: Partial<Parameters<typeof createComptokenUsdcPoolAddedAccounts>[0]>;
    extraAccounts?: AddedAccount[];
} = {}) {
    const { pool, accounts: poolAccounts } = await createComptokenUsdcPoolAddedAccounts({
        comptokenReserve: POOL_COMPTOKEN_RESERVE,
        usdcReserve: POOL_USDC_RESERVE,
        ...poolOptions,
    });
    const accounts = await Promise.all([
        createGlobalDataAddedAccount(globalData),
        createStakedMintAddedAccount({ supply: 40_000 }),
        createUnstakedMintAddedAccount({ supply: 20_000 }),
        createComptokenLiquidityTokenAccountAddedAccount({ amount: comptokenBalance }),
    ]);
    const { context, program } = await prepareTest([...accounts, ...poolAccounts, ...extraAccounts]);
    return { context, program, pool };
}

async function tokenBalance(program: ComptokenProgram, address: PublicKey): Promise<bigint> {
    const info = await program.provider.connection.getAccountInfo(address);
    // amount is at the same offset for token and token-2022 accounts
    return info!.data.readBigUInt64LE(64);
}

async function snapshot(program: ComptokenProgram, pool: PoolAddresses) {
    const poolState = await fetchPoolState(program, pool);
    return {
        comptokenBalance: await tokenBalance(program, getComptokenLiquidityTokenAccountAddress()),
        poolComptokenVault: await tokenBalance(program, pool.poolComptokenVault),
        poolUsdcVault: await tokenBalance(program, pool.poolUsdcVault),
        anchorDay: Number(poolState.anchor_day),
        anchorPrices: {
            token0X32: BigInt(poolState.anchor_token_0_price_x32.toString()),
            token1X32: BigInt(poolState.anchor_token_1_price_x32.toString()),
        },
    };
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;

function expectDeposited(before: Snapshot, after: Snapshot, amount: bigint) {
    expect(after.comptokenBalance).to.equal(before.comptokenBalance - amount, "comptoken balance");
    expect(after.poolComptokenVault).to.equal(before.poolComptokenVault + amount, "pool comptoken vault");
    expect(after.poolUsdcVault).to.equal(before.poolUsdcVault, "pool usdc vault should be unchanged");
}

/** Moves to a new blockhash, so that a repeated transaction isn't rejected as a duplicate. */
async function advanceBlock(context: ProgramTestContext) {
    context.warpToSlot((await context.banksClient.getSlot()) + 1n);
}

async function advanceDay(context: ProgramTestContext) {
    await advanceBlock(context);
    const clock = await context.banksClient.getClock();
    context.setClock(
        new Clock(
            clock.slot,
            clock.epochStartTimestamp,
            clock.epoch,
            clock.leaderScheduleEpoch,
            clock.unixTimestamp + 86_400n
        )
    );
}

async function expectAddLiquidityError(promise: Promise<unknown>, pattern: RegExp, description: string) {
    let error: any;
    try {
        await promise;
    } catch (err) {
        error = err;
    }
    expect(error, `Expected add_liquidity to fail with ${description}`).to.not.be.undefined;
    // the logs name the error that was actually thrown. the client would look raydium's error codes up in comptoken's
    // IDL, where they mean something else
    const message = [error.message, ...(error.logs ?? [])].join("\n");
    expect(message).to.match(pattern, `Expected ${description}`);
}

describe("add_liquidity", () => {
    describe("depositing", () => {
        it("deposits the whole balance when it fits above the price floor", async () => {
            const { program, pool } = await setup({ comptokenBalance: 1_000_000n });
            const before = await snapshot(program, pool);

            await addLiquidity({ program, pool });

            const after = await snapshot(program, pool);
            expectDeposited(before, after, 1_000_000n);
            expect(after.anchorDay).to.equal(unixDay());
            expect(after.anchorPrices).to.deep.equal(POOL_PRICES);
        });

        it("deposits down to the price floor and keeps the rest", async () => {
            const { program, pool } = await setup({ comptokenBalance: 5_000_000n });
            const before = await snapshot(program, pool);

            await addLiquidity({ program, pool });

            expectDeposited(before, await snapshot(program, pool), POOL_ROOM);
        });

        it("sets the day's anchor even when there is no comptoken to deposit", async () => {
            const { program, pool } = await setup({ comptokenBalance: 0n });
            const before = await snapshot(program, pool);
            expect(before.anchorDay).to.equal(0);

            await addLiquidity({ program, pool });

            const after = await snapshot(program, pool);
            expectDeposited(before, after, 0n);
            expect(after.anchorDay).to.equal(unixDay());
            expect(after.anchorPrices).to.deep.equal(POOL_PRICES);
        });

        it("deposits nothing when called again at the price floor", async () => {
            const { context, program, pool } = await setup({ comptokenBalance: 5_000_000n });
            await addLiquidity({ program, pool });
            const afterFirst = await snapshot(program, pool);

            await advanceBlock(context);
            await addLiquidity({ program, pool });

            const afterSecond = await snapshot(program, pool);
            expectDeposited(afterFirst, afterSecond, 0n);
            expect(afterSecond.anchorPrices).to.deep.equal(afterFirst.anchorPrices);
        });

        it("tops up against the existing anchor when buys have raised the price since", async () => {
            // the oracle has caught up with the higher price, so re-anchoring would give a different amount
            const comptokenReserve = 99_000_000n;
            const usdcReserve = 10_101_010_101n;
            const { program, pool } = await setup({
                comptokenBalance: 10_000_000n,
                pool: { comptokenReserve, usdcReserve, anchorDay: unixDay(), anchorPrices: POOL_PRICES },
            });
            const before = await snapshot(program, pool);
            const room = depositRoom(comptokenReserve, usdcReserve, POOL_PRICES);
            expect(room).to.not.equal(
                depositRoom(comptokenReserve, usdcReserve, poolPrices(comptokenReserve, usdcReserve))
            );

            await addLiquidity({ program, pool });

            const after = await snapshot(program, pool);
            expectDeposited(before, after, room);
            expect(after.anchorPrices).to.deep.equal(POOL_PRICES);
        });

        it("bases the floor on the TWAP rather than the spot price", async () => {
            // the spot price has been pushed 10% below the TWAP, so there is no room
            const { program, pool } = await setup({
                comptokenBalance: 1_000_000n,
                pool: { oraclePrices: poolPrices(POOL_COMPTOKEN_RESERVE * 9n, POOL_USDC_RESERVE * 10n) },
            });
            const before = await snapshot(program, pool);

            await addLiquidity({ program, pool });

            expectDeposited(before, await snapshot(program, pool), 0n);
        });
    });

    describe("daily_distribution", () => {
        const yesterday = normalizeTime(subtractDays(new Date(), 1));

        for (const { description, highWaterMark, minted, deposited } of [
            // 5% of the high water mark increase * the distribution multiplier (146,000)
            { description: "all of", highWaterMark: 5_400, minted: 730_000n, deposited: 730_000n },
            { description: "as much as fits of", highWaterMark: 4_000, minted: 10_950_000n, deposited: POOL_ROOM },
        ]) {
            it(`deposits ${description} the comptoken it minted`, async () => {
                const { program, pool } = await setup({
                    globalData: { totalMinedToday: 5_500, highWaterMark, lastUpdate: yesterday },
                });

                await dailyDistribution({ program });
                const before = await snapshot(program, pool);
                expect(before.comptokenBalance).to.equal(minted);

                await addLiquidity({ program, pool });

                expectDeposited(before, await snapshot(program, pool), deposited);
            });
        }

        it("can run in the same transaction", async () => {
            const { program, pool } = await setup({
                globalData: { totalMinedToday: 5_500, highWaterMark: 5_400, lastUpdate: yesterday },
            });
            const before = await snapshot(program, pool);

            await addLiquidityBuilder({ program, pool })
                .preInstructions([await methodBuilders.dailyDistributionBuilder({ program }).instruction()])
                .rpc();

            const after = await snapshot(program, pool);
            expect(after.comptokenBalance).to.equal(0n);
            expect(after.poolComptokenVault).to.equal(before.poolComptokenVault + 730_000n);
        });

        it("must have run today", async () => {
            const { program, pool } = await setup({
                comptokenBalance: 1_000_000n,
                globalData: { lastUpdate: yesterday },
            });
            const before = await snapshot(program, pool);

            await expectAddLiquidityError(
                addLiquidity({ program, pool }),
                /DailyDistributionNotRun/,
                "DailyDistributionNotRun"
            );
            expect(await snapshot(program, pool)).to.deep.equal(before);
        });

        it("is followed by a deposit that sets a new anchor each day", async () => {
            const { context, program, pool } = await setup({ comptokenBalance: 5_000_000n });
            await addLiquidity({ program, pool });
            const firstDay = await snapshot(program, pool);

            await advanceDay(context);
            await dailyDistribution({ program });
            await addLiquidity({ program, pool });

            const secondDay = await snapshot(program, pool);
            expect(secondDay.anchorDay).to.equal(firstDay.anchorDay + 1);
            expect(secondDay.anchorPrices).to.not.deep.equal(firstDay.anchorPrices);
            expect(secondDay.poolComptokenVault > firstDay.poolComptokenVault, "a lower anchor makes room").to.be.true;
        });
    });

    describe("validation", () => {
        const otherPool = getPoolAddresses(Keypair.generate().publicKey);

        async function setupWithOtherPool() {
            const { accounts: extraAccounts } = await createComptokenUsdcPoolAddedAccounts({
                pool: otherPool,
                comptokenReserve: POOL_COMPTOKEN_RESERVE,
                usdcReserve: POOL_USDC_RESERVE,
            });
            return setup({ comptokenBalance: 1_000_000n, extraAccounts });
        }

        for (const { account, error } of [
            { account: "poolState", error: "ConstraintAddress" },
            { account: "poolComptokenVault", error: "InvalidVault" },
            { account: "poolUsdcVault", error: "InvalidVault" },
            { account: "observationState", error: "ConstraintAddress" },
        ] as const) {
            it(`fails when ${account} belongs to another pool`, async () => {
                const { program, pool } = await setupWithOtherPool();

                await expectAddLiquidityError(
                    addLiquidity({ program, pool, accounts: { [account]: otherPool[account] } }),
                    new RegExp(error),
                    error
                );
            });
        }

        it("fails when the vaults are swapped", async () => {
            const { program, pool } = await setup({ comptokenBalance: 1_000_000n });

            await expectAddLiquidityError(
                addLiquidity({
                    program,
                    pool,
                    accounts: { poolComptokenVault: pool.poolUsdcVault, poolUsdcVault: pool.poolComptokenVault },
                }),
                /ConstraintTokenTokenProgram/,
                "ConstraintTokenTokenProgram"
            );
        });
    });
});
