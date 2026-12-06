import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { getApiBase, KEYS_URL, PRICING_URL } from './auth.mjs';
import {
  inspectLocalFile,
  MAX_IMAGE_BYTES,
  readImageDimensions,
  sniffFileType,
} from './image-meta.mjs';
import { getPdfPageCount, parseDeckPageRange } from './pdf-splitter.mjs';

const TERMINAL_CONVERSION = new Set([
  'completed',
  'needs_review',
  'failed',
  'deleted',
]);
const TERMINAL_DECK = new Set(['completed', 'partial', 'failed', 'cancelled']);

export class UnrasterApiError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

export function normalizeOutputs(outputs = 'pptx') {
  if (outputs === 'both') return ['svg', 'pptx'];
  const list = String(outputs)
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const unique = [...new Set(list)];
  if (!unique.length || unique.some((f) => f !== 'svg' && f !== 'pptx')) {
    throw new UnrasterApiError(
      'invalid_arguments',
      'outputs must be "pptx", "svg", or "both" (or "svg,pptx").'
    );
  }
  return ['svg', 'pptx'].filter((f) => unique.includes(f));
}

export function validatePublicHttpsUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnrasterApiError(
      'invalid_url',
      'image_url must be a valid https URL.'
    );
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new UnrasterApiError(
      'invalid_url',
      'image_url must be a public https URL without credentials.'
    );
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::1' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^fc|^fd|^fe80:/i.test(host)
  ) {
    throw new UnrasterApiError(
      'blocked_destination',
      'image_url cannot point to a private, loopback, or internal address. Pass file_path instead for local files.'
    );
  }
  return url.toString();
}

/**
 * Builds an explicit multipart/form-data payload so exact Content-Length can
 * always be sent (required by Unraster Cloudflare Worker gateways).
 */
export function buildMultipartBody({ fields = {}, fileField }) {
  const boundary = `unraster-${randomUUID()}`;
  const encoder = new TextEncoder();
  const parts = [];

  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(
      encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`
      )
    );
  }

  if (fileField) {
    const safeName = String(fileField.filename || 'file').replace(
      /["\r\n]/g,
      ''
    );
    parts.push(
      encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name}"; filename="${safeName}"\r\nContent-Type: ${fileField.contentType}\r\n\r\n`
      )
    );
    parts.push(fileField.bytes);
    parts.push(encoder.encode('\r\n'));
  }

  parts.push(encoder.encode(`--${boundary}--\r\n`));

  const totalLength = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const body = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
    contentLength: totalLength,
  };
}

function explainHttpError(status, data, headers, idempotencyKey) {
  const code = data?.error?.code || `http_${status}`;
  const message = data?.error?.message || `Request failed with HTTP ${status}.`;
  const extra = { http_status: status, charged: false };
  if (status === 401) {
    extra.next_step = `The API key is missing or invalid. Create a key at ${KEYS_URL}`;
  } else if (status === 403) {
    extra.next_step = `This key lacks required scopes (conversions:read and conversions:write). Create a key with both at ${KEYS_URL}`;
  } else if (status === 402) {
    extra.next_step = `Not enough credits. Buy credits at ${PRICING_URL}`;
  } else if (status === 409) {
    extra.next_step =
      'This Idempotency-Key was already used with a different file or outputs.';
  } else if (status === 429) {
    const retry = headers?.get?.('retry-after');
    if (retry) extra.retry_after_seconds = Number(retry);
    extra.next_step = `Rate limited. Retry after ${retry || 'a few'} seconds.`;
  } else if (status >= 500 && idempotencyKey) {
    extra.idempotency_key = idempotencyKey;
    extra.next_step = `Server unavailable. Retry with the same idempotency key (${idempotencyKey}) so you are not charged twice.`;
  }
  return new UnrasterApiError(
    code,
    `${message} No credits were charged.`,
    extra
  );
}

export function resolveOutputTarget(format, { inputPath, saveTo, multi }) {
  if (typeof saveTo === 'string' && saveTo.trim()) {
    const target = resolve(saveTo);
    const hasExt = Boolean(extname(target));
    if (!multi && extname(target).toLowerCase() === `.${format}`) {
      return target;
    }
    if (!multi && hasExt) {
      throw new UnrasterApiError(
        'invalid_arguments',
        `save_to "${saveTo}" does not end in .${format}. Pass a .${format} file path or a directory.`
      );
    }
    const stem = inputPath
      ? basename(inputPath, extname(inputPath))
      : 'unraster-output';
    return join(target, `${stem}.${format}`);
  }
  if (inputPath) {
    const abs = resolve(inputPath);
    return join(dirname(abs), `${basename(abs, extname(abs))}.${format}`);
  }
  return null;
}

export function createUnrasterClient({
  apiBase = getApiBase(),
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  clientHeader = 'mcp-stdio',
} = {}) {
  const baseOrigin = new URL(apiBase).origin;

  async function apiJson(
    method,
    path,
    { key, body, headers = {}, idempotencyKey } = {}
  ) {
    const reqHeaders = {
      'X-Unraster-Client': clientHeader,
      Accept: 'application/json',
      Authorization: `Bearer ${key}`,
      ...headers,
    };
    if (idempotencyKey) reqHeaders['Idempotency-Key'] = idempotencyKey;

    let res;
    try {
      res = await fetchImpl(`${apiBase}${path}`, {
        method,
        headers: reqHeaders,
        body,
      });
    } catch (err) {
      throw new UnrasterApiError(
        'network_error',
        `Could not reach Unraster API: ${err?.message || String(err)}. No credits were charged.`,
        idempotencyKey
          ? { idempotency_key: idempotencyKey, charged: false }
          : { charged: false }
      );
    }

    const raw = await res.text();
    let data;
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      data = { error: { message: raw.slice(0, 300) } };
    }
    if (!res.ok) {
      throw explainHttpError(res.status, data, res.headers, idempotencyKey);
    }
    return data;
  }

  async function downloadFile(urlStr, key, destPath) {
    const target = new URL(urlStr, apiBase);
    const headers = { 'X-Unraster-Client': clientHeader };
    if (target.origin === baseOrigin) {
      headers.Authorization = `Bearer ${key}`;
    }
    const res = await fetchImpl(target.toString(), { headers });
    if (!res.ok) {
      throw new UnrasterApiError(
        'download_failed',
        `Downloading output failed with HTTP ${res.status}.`
      );
    }
    const buf = Buffer.from(await res.arrayBuffer());
    mkdirSync(dirname(destPath), { recursive: true });
    writeFileSync(destPath, buf);
    return { path: destPath, bytes: buf.byteLength };
  }

  return {
    async quote(key) {
      return apiJson('GET', '/v1/conversions/quote', { key });
    },

    async getConversion({
      key,
      conversionId,
      waitSeconds = 0,
      saveTo,
      inputPath,
      initialTask = null,
    }) {
      const deadline =
        Date.now() + Math.max(0, Number(waitSeconds) || 0) * 1000;
      let task =
        initialTask ||
        (await apiJson(
          'GET',
          `/v1/conversions/${encodeURIComponent(conversionId)}`,
          { key }
        ));
      let delay = 3000;
      while (!TERMINAL_CONVERSION.has(task.status) && Date.now() < deadline) {
        await sleep(Math.min(delay, Math.max(100, deadline - Date.now())));
        task = await apiJson(
          'GET',
          `/v1/conversions/${encodeURIComponent(conversionId)}`,
          { key }
        );
        delay = Math.min(delay + 1000, 8000);
      }

      const savedFiles = [];
      const outputs = Array.isArray(task.outputs) ? task.outputs : [];
      const multi = outputs.length > 1;
      for (const output of outputs) {
        if (output.status === 'ready' && output.url) {
          const dest = resolveOutputTarget(output.format, {
            inputPath,
            saveTo,
            multi,
          });
          if (dest) {
            const downloaded = await downloadFile(output.url, key, dest);
            savedFiles.push({
              format: output.format,
              path: downloaded.path,
              bytes: downloaded.bytes,
              expires_at: output.expires_at,
            });
          }
        }
      }

      return { task, savedFiles };
    },

    async convertLocalBytes({
      key,
      bytes,
      filename,
      mediaType,
      outputs = 'pptx',
      idempotencyKey = `mcp_${randomUUID()}`,
      waitSeconds = 45,
      saveTo,
      inputPath,
    }) {
      const formats = normalizeOutputs(outputs);
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
        throw new UnrasterApiError(
          'upload_too_large',
          'Image must be between 1 byte and 25 MiB. No credits were charged.'
        );
      }
      const sniffed = sniffFileType(bytes);
      if (!sniffed || !sniffed.startsWith('image/')) {
        throw new UnrasterApiError(
          'unsupported_media_type',
          'File is not a valid static PNG, JPEG, or WebP image. No credits were charged.'
        );
      }
      const dims = readImageDimensions(bytes, sniffed);
      if (dims && dims.width * dims.height > 25_000_000) {
        throw new UnrasterApiError(
          'upload_too_large',
          `Image is ${dims.width}x${dims.height} (${(dims.width * dims.height).toLocaleString()} px), exceeding the 25,000,000 px limit. No credits were charged.`
        );
      }

      const mp = buildMultipartBody({
        fields: { outputs: formats.join(',') },
        fileField: {
          name: 'file',
          filename: filename || `image.${sniffed.split('/')[1]}`,
          contentType: mediaType || sniffed,
          bytes,
        },
      });

      let created;
      for (let attempt = 1; ; attempt++) {
        try {
          created = await apiJson('POST', '/v1/conversions', {
            key,
            body: mp.body,
            headers: {
              'Content-Type': mp.contentType,
              'Content-Length': String(mp.contentLength),
            },
            idempotencyKey,
          });
          break;
        } catch (err) {
          const transient =
            err instanceof UnrasterApiError &&
            (err.code === 'network_error' || err.extra?.http_status === 503);
          if (!transient || attempt >= 3) throw err;
          await sleep(2000 * attempt);
        }
      }

      if (waitSeconds <= 0 && !TERMINAL_CONVERSION.has(created.status)) {
        return {
          task: created,
          savedFiles: [],
          idempotencyKey,
        };
      }
      const polled = await this.getConversion({
        key,
        conversionId: created.id,
        waitSeconds,
        saveTo,
        inputPath,
        initialTask: created,
      });
      return { ...polled, idempotencyKey };
    },

    async convertFile({
      key,
      filePath,
      outputs = 'pptx',
      idempotencyKey,
      waitSeconds = 45,
      saveTo,
    }) {
      const absPath = resolve(filePath);
      const info = inspectLocalFile(absPath);
      if (!info.ok || !info.mediaType?.startsWith('image/')) {
        throw new UnrasterApiError(
          'invalid_image',
          `${info.reason || 'File must be a PNG, JPEG, or WebP image.'} No credits were charged.`
        );
      }
      const bytes = new Uint8Array(readFileSync(absPath));
      return this.convertLocalBytes({
        key,
        bytes,
        filename: basename(absPath),
        mediaType: info.mediaType,
        outputs,
        idempotencyKey,
        waitSeconds,
        saveTo,
        inputPath: absPath,
      });
    },

    async convertRemoteUrl({ key, imageUrl, outputs = 'pptx', saveTo }) {
      const validUrl = validatePublicHttpsUrl(imageUrl);
      const formatArg = outputs === 'svg,pptx' ? 'both' : outputs;
      const rpcRes = await fetchImpl(`${apiBase}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
          'X-Unraster-Client': clientHeader,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: randomUUID(),
          method: 'tools/call',
          params: {
            name: 'convert_image',
            arguments: { image_url: validUrl, outputs: formatArg },
          },
        }),
      });
      const payload = await rpcRes.json().catch(() => null);
      if (!rpcRes.ok || payload?.error) {
        throw new UnrasterApiError(
          'remote_mcp_error',
          payload?.error?.message ||
            `Remote MCP call failed with HTTP ${rpcRes.status}. No credits were charged.`
        );
      }
      const result = payload?.result ?? {};
      const structured = result?.structuredContent ?? {};
      const savedFiles = [];
      if (saveTo && Array.isArray(structured.outputs)) {
        const multi = structured.outputs.length > 1;
        for (const out of structured.outputs) {
          if (out.url) {
            const dest = resolveOutputTarget(out.format, { saveTo, multi });
            if (dest) {
              const dl = await downloadFile(out.url, key, dest);
              savedFiles.push({
                format: out.format,
                path: dl.path,
                bytes: dl.bytes,
                expires_at: out.expires_at,
              });
            }
          }
        }
      }
      return { result, savedFiles };
    },

    async convertPdfDeck({
      key,
      pdfPath,
      pages,
      idempotencyKey = `deck_${randomUUID()}`,
      waitSeconds = 60,
      saveTo,
    }) {
      const absPdf = resolve(pdfPath);
      const info = inspectLocalFile(absPdf);
      if (!info.ok || info.mediaType !== 'application/pdf') {
        throw new UnrasterApiError(
          'invalid_pdf',
          `${info.reason || 'File must be a valid PDF up to 20 MiB.'} No credits were charged.`
        );
      }
      let deckPages = null;
      if (
        pages !== undefined &&
        pages !== null &&
        String(pages).trim() !== ''
      ) {
        try {
          deckPages = parseDeckPageRange(pages, getPdfPageCount(absPdf));
        } catch (err) {
          throw new UnrasterApiError(
            'invalid_arguments',
            `${err.message} No credits were charged.`
          );
        }
      }
      const bytes = new Uint8Array(readFileSync(absPdf));
      const mp = buildMultipartBody({
        fields: deckPages ? { pages: deckPages.value } : {},
        fileField: {
          name: 'file',
          filename: basename(absPdf),
          contentType: 'application/pdf',
          bytes,
        },
      });
      const created = await apiJson('POST', '/v1/decks', {
        key,
        body: mp.body,
        headers: {
          'Content-Type': mp.contentType,
          'Content-Length': String(mp.contentLength),
        },
        idempotencyKey,
      });
      if (waitSeconds <= 0 && !TERMINAL_DECK.has(created.state)) {
        return { deck: created, savedFile: null, idempotencyKey };
      }
      return this.getDeck({
        key,
        deckId: created.id,
        waitSeconds,
        saveTo:
          saveTo ||
          join(dirname(absPdf), `${basename(absPdf, extname(absPdf))}.pptx`),
        idempotencyKey,
        initialDeck: created,
      });
    },

    async getDeck({
      key,
      deckId,
      waitSeconds = 0,
      saveTo,
      idempotencyKey,
      initialDeck = null,
    }) {
      const deadline =
        Date.now() + Math.max(0, Number(waitSeconds) || 0) * 1000;
      let deck =
        initialDeck ||
        (await apiJson('GET', `/v1/decks/${encodeURIComponent(deckId)}`, {
          key,
        }));
      let delay = 4000;
      while (!TERMINAL_DECK.has(deck.state) && Date.now() < deadline) {
        await sleep(Math.min(delay, Math.max(100, deadline - Date.now())));
        deck = await apiJson('GET', `/v1/decks/${encodeURIComponent(deckId)}`, {
          key,
        });
        delay = Math.min(delay + 1500, 10_000);
      }

      let savedFile = null;
      if (
        (deck.state === 'completed' || deck.state === 'partial') &&
        deck.counts?.done > 0 &&
        saveTo
      ) {
        const dest = resolveOutputTarget('pptx', { saveTo, multi: false });
        if (dest) {
          savedFile = await downloadFile(
            `/v1/decks/${encodeURIComponent(deckId)}/download`,
            key,
            dest
          );
        }
      }
      return { deck, savedFile, idempotencyKey };
    },
  };
}
