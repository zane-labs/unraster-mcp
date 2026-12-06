import { createInterface } from 'node:readline';
import { createMcpDispatcher } from './mcp-handler.mjs';

/**
 * Starts the newline-delimited JSON-RPC 2.0 stdio transport.
 * All diagnostics go strictly to stderr so stdout carries valid JSON-RPC only.
 */
export function startStdioServer(deps = {}) {
  const dispatch = createMcpDispatcher(deps);
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  // Queue messages sequentially or handle concurrently while serializing writes
  let pending = Promise.resolve();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    pending = pending.then(async () => {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error.' },
          }) + '\n'
        );
        return;
      }

      try {
        const reply = await dispatch(parsed);
        if (reply !== null) {
          process.stdout.write(JSON.stringify(reply) + '\n');
        }
      } catch (err) {
        process.stderr.write(
          `[unraster-mcp] internal error: ${err?.message || String(err)}\n`
        );
        if (parsed && typeof parsed === 'object' && 'id' in parsed) {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id ?? null,
              error: { code: -32603, message: 'Internal error.' },
            }) + '\n'
          );
        }
      }
    });
  });

  rl.on('close', () => {
    pending.finally(() => process.exit(0));
  });
}
