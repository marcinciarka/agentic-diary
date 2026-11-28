#!/usr/bin/env node
import { main } from '../src/cli.js';

// Piping into `head` etc. closes stdout early; that is not an error.
process.stdout.on('error', (e) => {
  if (e.code === 'EPIPE') process.exit(0);
  throw e;
});

await main();
