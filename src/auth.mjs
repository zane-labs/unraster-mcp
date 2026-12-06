import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_SITE = 'https://unraster.ai';
export const KEYS_URL = `${DEFAULT_SITE}/developers/api-keys?utm_source=mcp&utm_medium=stdio`;
export const PRICING_URL = `${DEFAULT_SITE}/?utm_source=mcp&utm_medium=stdio#pricing`;
export const WEB_PREVIEW_URL = `${DEFAULT_SITE}/?utm_source=mcp&utm_medium=zero_key`;

export function getApiBase() {
  return (process.env.UNRASTER_API_BASE || DEFAULT_SITE).replace(/\/+$/, '');
}

export function getCredentialsPath() {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'unraster', 'credentials.json');
}

/**
 * Masks an API key so only prefix and last 4 characters are ever shown.
 * @param {string} key
 */
export function maskApiKey(key) {
  const trimmed = String(key || '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}***`;
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

function readDotenvValue(filePath, varName) {
  if (!existsSync(filePath)) return '';
  try {
    const raw = readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const k = trimmed
        .slice(0, eq)
        .trim()
        .replace(/^export\s+/, '');
      if (k !== varName) continue;
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      return val.trim();
    }
  } catch {
    return '';
  }
  return '';
}

/**
 * Resolves the Unraster API key dynamically on every call so users never need
 * to restart their MCP client after saving a key.
 * Priority: UNRASTER_API_KEY env -> .env.local -> .env -> credentials.json.
 * @param {string} [cwd]
 * @returns {{ key: string, source: 'env' | 'dotenv_local' | 'dotenv' | 'credentials_file' | 'none', masked: string, credentialsPath: string }}
 */
export function resolveApiKey(cwd = process.cwd()) {
  const credentialsPath = getCredentialsPath();

  const fromEnv = (process.env.UNRASTER_API_KEY || '').trim();
  if (fromEnv) {
    return {
      key: fromEnv,
      source: 'env',
      masked: maskApiKey(fromEnv),
      credentialsPath,
    };
  }

  const fromDotenvLocal = readDotenvValue(
    join(cwd, '.env.local'),
    'UNRASTER_API_KEY'
  );
  if (fromDotenvLocal) {
    return {
      key: fromDotenvLocal,
      source: 'dotenv_local',
      masked: maskApiKey(fromDotenvLocal),
      credentialsPath,
    };
  }

  const fromDotenv = readDotenvValue(join(cwd, '.env'), 'UNRASTER_API_KEY');
  if (fromDotenv) {
    return {
      key: fromDotenv,
      source: 'dotenv',
      masked: maskApiKey(fromDotenv),
      credentialsPath,
    };
  }

  if (existsSync(credentialsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(credentialsPath, 'utf8'));
      const fromFile = String(parsed?.apiKey || parsed?.api_key || '').trim();
      if (fromFile) {
        return {
          key: fromFile,
          source: 'credentials_file',
          masked: maskApiKey(fromFile),
          credentialsPath,
        };
      }
    } catch {
      // Ignore malformed credentials file; treat as unset.
    }
  }

  return {
    key: '',
    source: 'none',
    masked: '',
    credentialsPath,
  };
}

/**
 * Persists an API key to ~/.config/unraster/credentials.json with 0600 mode.
 * @param {string} rawKey
 */
export function saveApiKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key || /\s/.test(key) || key.length > 512) {
    throw new Error('Invalid API key format.');
  }
  const credentialsPath = getCredentialsPath();
  mkdirSync(dirname(credentialsPath), { recursive: true, mode: 0o700 });
  const payload = {
    apiKey: key,
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(credentialsPath, JSON.stringify(payload, null, 2) + '\n', {
    mode: 0o600,
  });
  try {
    chmodSync(credentialsPath, 0o600);
  } catch {
    // Windows chmod is best-effort.
  }
  return {
    credentialsPath,
    masked: maskApiKey(key),
  };
}

export function clearApiKey() {
  const credentialsPath = getCredentialsPath();
  if (existsSync(credentialsPath)) {
    rmSync(credentialsPath, { force: true });
    return true;
  }
  return false;
}

/**
 * Non-blocking guidance returned whenever UNRASTER_API_KEY is absent.
 * Gives users immediate local options + free trial paths without dead-ending.
 */
export function buildMissingKeyGuidance(context = {}) {
  const credentialsPath = getCredentialsPath();
  return {
    authenticated: false,
    charged: false,
    free_trial: {
      api_first_pptx:
        'First PowerPoint-only conversion (outputs: "pptx") on a Google-signed-in API account is FREE (agent_trial).',
      web_free_tier:
        'Basic SVG is unlimited in the browser; Google sign-in also gives 3 free watermarked PowerPoint previews/day.',
    },
    zero_key_options: [
      {
        option: 'local_pdf_split',
        available_now: true,
        summary:
          'Split a multi-page PDF (such as a NotebookLM deck) into crisp PNG slides locally with split_pdf_slides — no API key needed.',
      },
      {
        option: 'web_preview',
        available_now: true,
        url: WEB_PREVIEW_URL,
        summary:
          'Drop a split slide PNG at unraster.ai for an instant watermarked PowerPoint preview or unlimited free Basic SVG.',
      },
      {
        option: 'instant_api_key',
        available_now: true,
        url: KEYS_URL,
        command: 'npx -y @unraster/mcp-server auth set',
        credentials_file: credentialsPath,
        summary:
          'Create an API key after Google sign-in, save it via the command above (or UNRASTER_API_KEY), and retry immediately — no IDE/agent restart required.',
      },
    ],
    ...(context.local_files ? { local_files: context.local_files } : {}),
  };
}
