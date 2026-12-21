#!/usr/bin/env node
import { main } from '../installer/cli.mjs';
process.exitCode = await main();
