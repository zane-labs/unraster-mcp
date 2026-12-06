#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import {
  clearApiKey,
  getApiBase,
  KEYS_URL,
  resolveApiKey,
  saveApiKey,
} from '../src/auth.mjs';
import { createMcpDispatcher, SERVER_INFO } from '../src/mcp-handler.mjs';
import { startStdioServer } from '../src/stdio-server.mjs';

const HELP = `@unraster/mcp-server v${SERVER_INFO.version}

Usage:
  npx -y @unraster/mcp-server            Start MCP stdio server (default)
  npx -y @unraster/mcp-server auth set   Save your Unraster API key to ~/.config/unraster/credentials.json
  npx -y @unraster/mcp-server auth status
  npx -y @unraster/mcp-server auth clear
  npx -y @unraster/mcp-server doctor     Check key, local PDF splitters, and API connectivity

Get an API key (first PowerPoint conversion free with Google sign-in):
  ${KEYS_URL}
`;

async function runAuth(subArgs) {
  const sub = subArgs[0] || 'status';
  if (sub === 'status') {
    const auth = resolveApiKey();
    console.log(
      JSON.stringify(
        {
          authenticated: Boolean(auth.key),
          source: auth.source,
          key_preview: auth.masked || null,
          credentials_file: auth.credentialsPath,
          api_base: getApiBase(),
        },
        null,
        2
      )
    );
    return;
  }
  if (sub === 'clear') {
    const removed = clearApiKey();
    console.log(
      removed
        ? 'Removed saved Unraster credentials.'
        : 'No saved credentials file found.'
    );
    return;
  }
  if (sub === 'set') {
    let rawKey = subArgs[1] || '';
    if (!rawKey && !process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin });
      for await (const line of rl) {
        if (line.trim()) {
          rawKey = line.trim();
          break;
        }
      }
      rl.close();
    } else if (!rawKey) {
      console.log(`Create a key at: ${KEYS_URL}`);
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      rawKey = (await rl.question('Paste your Unraster API key: ')).trim();
      rl.close();
    }
    const saved = saveApiKey(rawKey);
    console.log(
      `Saved key ${saved.masked} to ${saved.credentialsPath} (permissions 0600). No agent restart required.`
    );
    return;
  }
  console.error(`Unknown auth subcommand: ${sub}`);
  process.exit(2);
}

async function runDoctor() {
  const dispatch = createMcpDispatcher();
  const reply = await dispatch({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'check_auth', arguments: {} },
  });
  console.log(
    JSON.stringify(reply?.result?.structuredContent ?? reply, null, 2)
  );
}

const args = process.argv.slice(2);
const cmd = args[0];

if (!cmd || cmd === '--stdio' || cmd === 'stdio') {
  startStdioServer();
} else if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
  process.stdout.write(HELP);
} else if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
  process.stdout.write(`${SERVER_INFO.version}\n`);
} else if (cmd === 'auth' || cmd === 'login') {
  runAuth(args.slice(1)).catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
} else if (cmd === 'doctor') {
  runDoctor().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
} else {
  console.error(`Unknown command "${cmd}". Run with --help for usage.`);
  process.exit(2);
}
