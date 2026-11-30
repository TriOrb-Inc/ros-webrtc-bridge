import { launch } from '/opt/bridge/.runtime/build/packages/bridge/src/app/cli.js';

const app = await launch(process.env);
const started = performance.now();
const timer = setInterval(() => console.log(JSON.stringify({
  event: 'adaptive_sender_sample',
  elapsedMs: performance.now() - started, epochMs: Date.now(),
  tracks: app.videoDiagnostics(),
})), 1000);
async function stop() {
  clearInterval(timer);
  await app.close();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
