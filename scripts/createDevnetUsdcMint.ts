// Creates the devnet test USDC mint (USDC_MINT_ADDRESS under the `devnet` feature) and mints test USDC.
//
// Usage: npm run create-devnet-usdc -- [--recipient <pubkey>] [--amount <whole USDC>]
//
// Both keypairs are committed on purpose and are DEVNET ONLY: never reuse them for anything on mainnet.
//   keys/devnet/usdc-mint.json           the mint's address; only needed to create the mint
//   keys/devnet/usdc-mint-authority.json the mint authority, so anyone on the team can mint test USDC
// The local wallet (ANCHOR_WALLET, or ~/.config/solana/id.json) only pays fees. Safe to rerun: an existing
// mint is reused, so it also serves to top up test USDC (or to recreate the mint after a devnet reset).
import fs from "fs";
import os from "os";
import path from "path";

import { createMint, getMint, getOrCreateAssociatedTokenAccount, mintTo, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { clusterApiUrl, Connection, Keypair, PublicKey } from "@solana/web3.js";
import { ArgumentParser } from "argparse";

const USDC_DECIMALS = 6;
const MINT_KEYPAIR_PATH = "./keys/devnet/usdc-mint.json";
const MINT_AUTHORITY_KEYPAIR_PATH = "./keys/devnet/usdc-mint-authority.json";

const parser = new ArgumentParser({ description: "Create the devnet test USDC mint and mint test USDC" });
parser.add_argument("--recipient", { help: "Wallet to receive test USDC (default: the local wallet)" });
parser.add_argument("--amount", { default: "1000000", help: "Whole USDC to mint (default: 1000000)" });
const args: { recipient?: string; amount: string } = parser.parse_args();

function readKeypair(file: string): Keypair {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
}

const connection = new Connection(clusterApiUrl("devnet"), "confirmed");
// same lookup as anchor's Wallet.local(), which is not importable as a named ESM export in every anchor version
const payer = readKeypair(process.env.ANCHOR_WALLET ?? path.join(os.homedir(), ".config", "solana", "id.json"));
const mintKeypair = readKeypair(MINT_KEYPAIR_PATH);
const mintAuthority = readKeypair(MINT_AUTHORITY_KEYPAIR_PATH);

const recipient = args.recipient ? new PublicKey(args.recipient) : payer.publicKey;
const amount = BigInt(args.amount) * 10n ** BigInt(USDC_DECIMALS);

async function ensureMint(): Promise<PublicKey> {
    const existing = await connection.getAccountInfo(mintKeypair.publicKey);
    if (existing !== null) {
        const mint = await getMint(connection, mintKeypair.publicKey, "confirmed", TOKEN_PROGRAM_ID);
        if (mint.mintAuthority === null || !mint.mintAuthority.equals(mintAuthority.publicKey)) {
            throw new Error(
                `mint exists but its authority is ${mint.mintAuthority?.toBase58()}, not ${mintAuthority.publicKey.toBase58()}`
            );
        }
        console.log(`Using existing mint ${mint.address.toBase58()}`);
        return mint.address;
    }

    const mint = await createMint(
        connection,
        payer,
        mintAuthority.publicKey,
        null, // no freeze authority
        USDC_DECIMALS,
        mintKeypair,
        { commitment: "confirmed" },
        TOKEN_PROGRAM_ID
    );
    console.log(`Created mint ${mint.toBase58()}`);
    return mint;
}

async function main() {
    console.log(`Payer: ${payer.publicKey.toBase58()}`);
    const mint = await ensureMint();

    const ata = await getOrCreateAssociatedTokenAccount(connection, payer, mint, recipient);
    const signature = await mintTo(connection, payer, mint, ata.address, mintAuthority, amount);
    console.log(`Minted ${args.amount} USDC to ${recipient.toBase58()} (${ata.address.toBase58()})`);
    console.log(`Signature: ${signature}`);
}

await main();
