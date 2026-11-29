#!/usr/bin/env node
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildConfig, runBriefingSession } from './src/engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const argv = process.argv.slice(2);

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`
Le Pli — Local-First AI Morning Dispatch & Evening Catch-Up

Usage:
  npm run setup          Interactive 2-minute setup & daily scheduler wizard
  npm start              Send Morning Dispatch now (--mode=morning)
  npm run evening        Run Evening Catch-Up now (--mode=evening)
  npm run dry-run        Preview Morning Dispatch in console (nothing sent)
  npm run dry-evening    Preview Evening Catch-Up in console (nothing sent)
  npm run pair           Link WhatsApp via QR code without sending a dispatch
  npm run unschedule     Remove automatic daily scheduled tasks

Flags:
  --mode=morning|evening Select dispatch mode (default: morning)
  --dry-run              Print output in terminal without sending to WhatsApp
  --force                Bypass morning-hours skip guard for evening mode
  --pair-only            Link companion device and sync initial cache, then exit
`);
  process.exit(0);
}

const argMode = argv.find((a) => a.startsWith('--mode='))?.split('=')[1];
const dryRunFlag = argv.includes('--dry-run') ? true : undefined;
const force = argv.includes('--force');
const pairOnly = argv.includes('--pair-only');

const config = buildConfig(__dirname, {
  mode: argMode,
  dryRun: dryRunFlag,
  force,
  pairOnly,
});

process.on('unhandledRejection', (err) => {
  console.warn('[UnhandledRejection]', err?.message || err);
});

process.on('SIGINT', () => {
  console.log('\nInterrupted — exiting.');
  process.exit(130);
});

runBriefingSession(config)
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Fatal error:', err?.message || err);
    process.exit(1);
  });
