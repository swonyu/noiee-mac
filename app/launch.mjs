// The native launcher owns stdin. Closing it also stops this session.
import { createInterface } from 'node:readline';
import { createChatServer } from './server.mjs';

const input = createInterface({ input: process.stdin });
let current;
async function shutdown(code) {
  const app = current;
  current = null;
  if (app) await app.close();
  process.exit(code);
}

process.once('SIGTERM', () => shutdown(0));
process.once('SIGINT', () => shutdown(0));
input.once('close', () => shutdown(0));
input.once('line', async (line) => {
  try {
    const { directory, session, modelOrigin } = JSON.parse(line);
    current = createChatServer({ directory, session, modelOrigin });
    await current.listen(48371);
    process.stdout.write('ready\n');
  } catch {
    process.stderr.write(
      'Unable to start the local chat session. Check the loopback port and model endpoint.\n',
    );
    await shutdown(1);
  }
});
