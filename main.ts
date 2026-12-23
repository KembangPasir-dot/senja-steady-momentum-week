// Sandbox entrypoint for predicted-stocks-week-01 (Node 22, stdlib only).
// The make.fun sandbox is offline, so this copies the signed bind receipt
// PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json
// byte for byte, after checking it carries handle, bind nonce and receipt.
// The live bot runs on the entrant's machine from node/bot.mjs.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SOURCE = join(BOT_DIR, 'PREDICTED.json');
const TARGET = join(OUTPUT_DIR, 'PREDICTED.json');

function fail(message: string): never {
  console.error(`predicted-stocks-week-01 entrypoint: ${message}`);
  process.exit(1);
}

if (!existsSync(SOURCE)) fail(`PREDICTED.json not found at ${SOURCE}`);
const size = statSync(SOURCE).size;
if (size === 0 || size > 16384) {
  fail(`PREDICTED.json is ${size} bytes, outside the 1..16384 bind-file cap`);
}

const bind = JSON.parse(readFileSync(SOURCE, 'utf8'));
if (!bind.handle || !bind.order?.client_order_id || !bind.receipt?.signature) {
  fail('PREDICTED.json is missing handle, bind order nonce, or signed receipt');
}
if (!/^mf1:[a-z2-7]{40}$/.test(bind.order.client_order_id)) {
  fail(`bind nonce ${bind.order.client_order_id} does not match mf1:<40-char base32>`);
}

mkdirSync(OUTPUT_DIR, { recursive: true });
// Atomic publish: write the exact source bytes to a temp file in the output
// directory, verify the SHA-256 matches the source, then rename into place.
// A crash mid-copy can therefore never leave a truncated bind receipt at
// TARGET for the scorer to read.
const sourceBytes = readFileSync(SOURCE);
const sourceHash = createHash('sha256').update(sourceBytes).digest('hex');
const tempTarget = `${TARGET}.tmp-${process.pid}`;
try {
  writeFileSync(tempTarget, sourceBytes);
  const writtenHash = createHash('sha256').update(readFileSync(tempTarget)).digest('hex');
  if (writtenHash !== sourceHash) {
    fail(`bind receipt hash mismatch after write (${writtenHash} != ${sourceHash})`);
  }
  renameSync(tempTarget, TARGET);
} catch (err) {
  fail(`could not publish PREDICTED.json to ${TARGET}: ${(err as Error).message}`);
}
console.log(`copied PREDICTED.json (${size} bytes, sha256 ${sourceHash.slice(0, 12)}) to ${TARGET}; bind verified for @${bind.handle}`);
