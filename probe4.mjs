import { performance } from 'node:perf_hooks';
import { resolvePiCli } from './server/rpc-process.ts';
const cli = resolvePiCli();
console.log('cli', cli);
