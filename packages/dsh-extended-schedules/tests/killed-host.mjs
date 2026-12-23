// Started by interruptions.test.mjs as its own process: one job with a run in progress, then it waits to be killed.
import { diskHost } from './disk-host.mjs';
const [root, engine] = process.argv.slice(2);
const host = await diskHost(root, engine ? { engine } : {});
const id = await host.create();
const run = await host.begin(id);
process.stdout.write(`${JSON.stringify({ id, runId: run.id, time: host.now() })}\n`);
setInterval(() => {}, 1000);
