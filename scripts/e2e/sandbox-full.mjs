#!/usr/bin/env node
// Clean CLI entrypoint for HearthCade Persistent Mirror Sandbox Full End-to-End Suite.
// Delegates directly to tests/sandbox-e2e/run.mjs while preserving exit codes
// (0 = pass + zero-residue verified, 1 = test/cleanup failure, 2 = prod-host guard refusal).
import { main } from '../../tests/sandbox-e2e/run.mjs';

const code = await main(process.argv.slice(2), process.env);
process.exit(code);
