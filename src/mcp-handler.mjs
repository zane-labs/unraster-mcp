import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildMissingKeyGuidance,
  getApiBase,
  KEYS_URL,
  PRICING_URL,
  resolveApiKey,
} from './auth.mjs';
import { inspectLocalFile } from './image-meta.mjs';
import {
  detectPdfBackends,
  getPdfPageCount,
  parseDeckPageRange,
  parsePageSpec,
  splitPdfSlides,
} from './pdf-splitter.mjs';
import {
  createUnrasterClient,
  normalizeOutputs,
  UnrasterApiError,
  validatePublicHttpsUrl,
} from './unraster-client.mjs';

export const SERVER_INFO = {
  name: 'unraster-mcp-server',
  title: 'Unraster MCP Server',
  version: '0.1.0',
  websiteUrl: 'https://unraster.ai/docs/agents',
};

const PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];

export const TOOLS = [
  {
    name: 'check_auth',
    title: 'Check Unraster auth and local setup',
    description:
      'Non-blocking status check for UNRASTER_API_KEY (or ~/.config/unraster/credentials.json), live credit balance, free trial eligibility, and local PDF splitting tools. Always succeeds even without an API key.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: 'Check auth and setup',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'split_pdf_slides',
    title: 'Split PDF slides into local PNGs',
    description:
      'Split a multi-page slide PDF (e.g. NotebookLM deck export) locally into high-resolution PNG images + manifest.json. Works fully locally with ZERO API key, zero upload, and zero credits.',
    inputSchema: {
      type: 'object',
      properties: {
        pdf_path: {
          type: 'string',
          description: 'Local path to the input PDF file.',
        },
        pages: {
          type: 'string',
          description:
            'Optional 1-based page spec, e.g. "1-5,8", "-3", "4-", or "all". Defaults to all pages.',
        },
        output_dir: {
          type: 'string',
          description:
            'Optional directory to write slide PNGs and manifest.json (defaults to <pdf_stem>-slides next to the PDF).',
        },
        long_edge: {
          type: 'number',
          default: 2400,
          description:
            'Target longest pixel edge per slide PNG (800 to 4096, default 2400).',
        },
        dpi: {
          type: 'number',
          description: 'Optional fixed DPI (72 to 600), overriding long_edge.',
        },
      },
      required: ['pdf_path'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Split PDF slides locally',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'quote_conversion',
    title: 'Quote conversion cost and validate file',
    description:
      'Validate a local image/PDF (size <= 25 MiB image / 20 MiB PDF, <= 25M pixels), estimate credit cost (SVG 1, PowerPoint 2, both 3; first PowerPoint conversion on a Google-signed-in API account is free), and fetch live credit balance if an API key is configured. Never fails when API key is missing.',
    inputSchema: {
      type: 'object',
      properties: {
        outputs: {
          type: 'string',
          enum: ['pptx', 'svg', 'both'],
          default: 'pptx',
          description: 'pptx (2 credits), svg (1 credit), or both (3 credits).',
        },
        file_path: {
          type: 'string',
          description:
            'Optional local path to an image or PDF to validate and quote.',
        },
        pages: {
          type: 'string',
          description: 'Optional page range when quoting a PDF file_path.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Quote conversion',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'convert_image',
    title: 'Convert an image to editable PPTX or SVG',
    description:
      'Convert a local image (file_path up to 25 MiB), public https image_url, or image_base64 into an editable PowerPoint (.pptx) with native text boxes and shapes and/or an SVG. Automatically saves outputs locally when file_path or save_to is provided. Only delivered files are charged.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description:
            'Local PNG, JPEG, or WebP path (up to 25 MiB). Preferred for local files.',
        },
        image_url: {
          type: 'string',
          description: 'Public https URL of a PNG, JPEG, or WebP image.',
        },
        image_base64: {
          type: 'string',
          description:
            'Base64-encoded PNG, JPEG, or WebP bytes (up to 5 MB decoded).',
        },
        mime_type: {
          type: 'string',
          enum: ['image/png', 'image/jpeg', 'image/webp'],
          description: 'Required when using image_base64.',
        },
        outputs: {
          type: 'string',
          enum: ['pptx', 'svg', 'both'],
          default: 'pptx',
          description: 'pptx (2 credits), svg (1 credit), or both (3 credits).',
        },
        save_to: {
          type: 'string',
          description:
            'Optional output .pptx/.svg path or directory. Defaults to next to file_path.',
        },
        wait_seconds: {
          type: 'number',
          default: 45,
          description:
            'Max seconds to wait before returning conversion_id (0 to 180, default 45).',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Convert image to PPTX/SVG',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'get_conversion',
    title: 'Check conversion progress and download',
    description:
      'Poll a conversion started with convert_image and optionally save the finished .pptx / .svg to save_to. Free.',
    inputSchema: {
      type: 'object',
      properties: {
        conversion_id: {
          type: 'string',
          description: 'The conversion ID returned by convert_image.',
        },
        wait_seconds: {
          type: 'number',
          default: 30,
          description: 'Seconds to wait for completion (0 to 180, default 30).',
        },
        save_to: {
          type: 'string',
          description:
            'Optional output file path or directory to save ready outputs.',
        },
      },
      required: ['conversion_id'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Get conversion status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'convert_pdf_deck',
    title: 'Convert a PDF slide deck into one merged PPTX',
    description:
      'Upload one PDF (up to 20 MiB) to POST /v1/decks and merge all delivered pages into one editable .pptx (2 credits per delivered page; no free trial on multi-page PDF decks — for a free first slide trial, use split_pdf_slides + convert_image on 1 slide).',
    inputSchema: {
      type: 'object',
      properties: {
        pdf_path: {
          type: 'string',
          description: 'Local path to the PDF deck (up to 20 MiB).',
        },
        pages: {
          type: 'string',
          description:
            'Optional single page ("3") or one contiguous range ("1-5") matching /v1/decks. For non-contiguous pages like "1-5,8", use split_pdf_slides + convert_image.',
        },
        save_to: {
          type: 'string',
          description: 'Optional output .pptx path or directory.',
        },
        wait_seconds: {
          type: 'number',
          default: 60,
          description: 'Max seconds to wait (0 to 180, default 60).',
        },
      },
      required: ['pdf_path'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Convert PDF deck to PPTX',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'get_deck',
    title: 'Check PDF deck status and download PPTX',
    description:
      'Poll a PDF deck job started with convert_pdf_deck and download the merged .pptx to save_to when ready. Free.',
    inputSchema: {
      type: 'object',
      properties: {
        deck_id: {
          type: 'string',
          description: 'Deck job ID (job_...) returned by convert_pdf_deck.',
        },
        wait_seconds: {
          type: 'number',
          default: 30,
          description: 'Seconds to wait for completion (0 to 180, default 30).',
        },
        save_to: {
          type: 'string',
          description: 'Optional output .pptx file path or directory.',
        },
      },
      required: ['deck_id'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Get PDF deck status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
];

export const PROMPTS = [
  {
    name: 'notebooklm-to-pptx',
    description:
      'Split a NotebookLM PDF slide deck locally into high-res PNGs, quote credits, and convert slides into editable PowerPoint (.pptx).',
    arguments: [
      {
        name: 'pdf_path',
        description: 'Path to the exported NotebookLM PDF deck.',
        required: true,
      },
      {
        name: 'pages',
        description: 'Optional page selection (e.g. "1-3" or "all").',
        required: false,
      },
    ],
  },
  {
    name: 'slide-image-to-pptx',
    description:
      'Validate a slide screenshot or infographic and convert it into an editable PowerPoint (.pptx) or SVG.',
    arguments: [
      {
        name: 'image_path',
        description: 'Path to the local PNG, JPEG, or WebP slide image.',
        required: true,
      },
      {
        name: 'outputs',
        description: 'pptx (default), svg, or both.',
        required: false,
      },
    ],
  },
];

const INSTRUCTIONS =
  'Unraster converts slide images, infographics, charts, and PDF decks into native editable PowerPoint (.pptx) and SVG files. ' +
  'Use split_pdf_slides for zero-key local PDF-to-PNG splitting, quote_conversion for local validation and live pricing, ' +
  'convert_image for images (supports local file_path up to 25 MiB, https image_url, or base64), and convert_pdf_deck for multi-page PDF decks. ' +
  'First PowerPoint-only conversion on a Google-signed-in API account is free (agent_trial). Failed outputs are never charged.';

function toolText(lines, structuredContent, isError = false) {
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    ...(structuredContent ? { structuredContent } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function decodeBase64Image(raw, mimeType) {
  if (!mimeType) {
    throw new UnrasterApiError(
      'invalid_arguments',
      'mime_type is required when passing image_base64.'
    );
  }
  const clean = String(raw)
    .replace(/^data:[^;,]+;base64,/, '')
    .replace(/\s+/g, '');
  if (!clean || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(clean)) {
    throw new UnrasterApiError(
      'invalid_arguments',
      'image_base64 is not valid base64.'
    );
  }
  const buf = Buffer.from(
    clean.replace(/-/g, '+').replace(/_/g, '/'),
    'base64'
  );
  if (buf.byteLength === 0 || buf.byteLength > 5 * 1024 * 1024) {
    throw new UnrasterApiError(
      'invalid_arguments',
      'image_base64 must decode to 1 byte..5 MB. For larger files (up to 25 MiB), pass file_path instead.'
    );
  }
  return new Uint8Array(buf);
}

export function createMcpDispatcher(deps = {}) {
  const client = deps.client || createUnrasterClient(deps.clientOptions);
  const keyResolver = deps.resolveKey || resolveApiKey;
  const pdfSplitter = deps.splitPdf || splitPdfSlides;
  const pdfBackends = deps.detectPdfBackends || detectPdfBackends;

  async function callTool(name, args = {}) {
    if (name === 'check_auth') {
      const auth = keyResolver();
      const backends = pdfBackends();
      let liveQuote = null;
      let liveError = null;
      if (auth.key) {
        try {
          liveQuote = await client.quote(auth.key);
        } catch (err) {
          liveError = err?.message || String(err);
        }
      }
      const structured = {
        authenticated: Boolean(auth.key),
        key_source: auth.source,
        key_preview: auth.masked || null,
        credentials_file: auth.credentialsPath,
        api_base: getApiBase(),
        local_pdf_backends: backends,
        ...(liveQuote ? { live_quote: liveQuote } : {}),
        ...(liveError ? { live_error: liveError } : {}),
        ...(auth.key ? {} : buildMissingKeyGuidance()),
      };
      const lines = auth.key
        ? [
            `Unraster API key configured (${auth.masked} via ${auth.source}).`,
            ...(liveQuote
              ? [
                  `Available credits: ${liveQuote.available_credits}. Agent trial PPTX remaining: ${liveQuote.agent_trial_pptx_remaining ?? 0}.`,
                ]
              : [`Could not verify key live: ${liveError}`]),
          ]
        : [
            'No Unraster API key configured yet — local tools (split_pdf_slides, offline quote_conversion) still work immediately.',
            `1. First PowerPoint API trial: create a key after Google sign-in at ${KEYS_URL}`,
            '2. Save without restarting your agent: npx -y @unraster/mcp-server auth set',
            `3. Or preview a single slide in your browser at ${PRICING_URL.replace('#pricing', '')}`,
          ];
      return toolText(lines, structured, false);
    }

    if (name === 'split_pdf_slides') {
      if (!args.pdf_path || typeof args.pdf_path !== 'string') {
        return toolText(
          ['pdf_path is required.'],
          { error: 'invalid_arguments' },
          true
        );
      }
      const manifest = await pdfSplitter({
        pdfPath: args.pdf_path,
        pages: args.pages,
        outputDir: args.output_dir,
        longEdge: args.long_edge,
        dpi: args.dpi,
      });
      const auth = keyResolver();
      const totalSlides = manifest.slides_rendered;
      const estimatedPptxCredits = totalSlides * 2;
      const lines = [
        `Split ${totalSlides} slide(s) to ${manifest.output_dir} using ${manifest.backend} (${manifest.dpi} DPI).`,
        `Manifest: ${manifest.manifest_path}`,
        `Estimated conversion cost: ${estimatedPptxCredits} credits (${totalSlides} × 2 credits/PPTX; first single-slide PPTX on a Google-signed-in API account is free).`,
        ...(auth.key
          ? [
              'Next: call convert_image with file_path on the slide PNG(s) you want as editable .pptx, or convert_pdf_deck to merge the whole PDF.',
            ]
          : [
              'No API key set yet: you can already inspect the PNGs, upload one to https://unraster.ai for a free watermarked preview, or set a key with `npx -y @unraster/mcp-server auth set`.',
            ]),
      ];
      return toolText(lines, manifest, false);
    }

    if (name === 'quote_conversion') {
      const outputs = args.outputs || 'pptx';
      const formats = normalizeOutputs(outputs);
      const unitCredits =
        (formats.includes('svg') ? 1 : 0) + (formats.includes('pptx') ? 2 : 0);

      let fileCheck = null;
      let pageCount = 1;
      if (args.file_path) {
        const abs = resolve(args.file_path);
        if (!existsSync(abs)) {
          return toolText(
            [`File not found: ${abs}`],
            { error: 'file_not_found' },
            true
          );
        }
        fileCheck = inspectLocalFile(abs);
        if (fileCheck.mediaType === 'application/pdf') {
          const total = getPdfPageCount(abs);
          const selected = parsePageSpec(args.pages, total);
          pageCount = selected ? selected.length : total || 1;
          fileCheck.total_pdf_pages = total;
          fileCheck.selected_pages = pageCount;
          if (args.pages) {
            try {
              parseDeckPageRange(args.pages, total);
              fileCheck.deck_api_compatible = true;
            } catch {
              fileCheck.deck_api_compatible = false;
            }
          } else {
            fileCheck.deck_api_compatible = true;
          }
        }
      }

      const auth = keyResolver();
      if (!auth.key) {
        const estimated =
          fileCheck?.mediaType === 'application/pdf'
            ? pageCount * 2
            : unitCredits;
        const structured = {
          outputs,
          unit_credits: unitCredits,
          estimated_credits: estimated,
          pages: pageCount,
          ...(fileCheck ? { file_check: fileCheck } : {}),
          ...buildMissingKeyGuidance(),
        };
        const lines = [
          `Estimated price: ${estimated} credit(s) (${formats.join(', ')} — SVG 1, PPTX 2, both 3).`,
          'First PowerPoint-only conversion on a Google-signed-in API account is FREE (agent_trial).',
          ...(fileCheck
            ? [
                `Local file check: ${fileCheck.mediaType || 'unknown'}, ${fileCheck.bytes} bytes${fileCheck.width ? `, ${fileCheck.width}x${fileCheck.height}` : ''}, valid=${fileCheck.ok}${fileCheck.reason ? ` (${fileCheck.reason})` : ''}.`,
              ]
            : []),
          `No API key configured yet; create one at ${KEYS_URL} to check live credit balance.`,
        ];
        return toolText(lines, structured, false);
      }

      const live = await client.quote(auth.key);
      const trialRemaining = Number(live.agent_trial_pptx_remaining ?? 0);
      const isTrial =
        fileCheck?.mediaType !== 'application/pdf' &&
        trialRemaining > 0 &&
        formats.length === 1 &&
        formats[0] === 'pptx';
      const estimated = isTrial
        ? 0
        : fileCheck?.mediaType === 'application/pdf'
          ? pageCount * (live.prices?.pptx ?? 2)
          : unitCredits;
      const available = Number(live.available_credits ?? 0);
      const structured = {
        authenticated: true,
        outputs,
        estimated_credits: estimated,
        available_credits: available,
        enough_credits: available >= estimated,
        agent_trial_pptx_remaining: trialRemaining,
        ...(isTrial ? { reason: 'agent_trial' } : {}),
        ...(fileCheck ? { file_check: fileCheck } : {}),
        live_quote: live,
      };
      const lines = [
        isTrial
          ? `This single-image PowerPoint conversion is FREE via your agent_trial (remaining: ${trialRemaining}). Available credits: ${available}.`
          : `Estimated cost: ${estimated} credit(s). Available credits: ${available}.${available < estimated ? ` Not enough credits; buy more at ${PRICING_URL}` : ''}`,
        ...(fileCheck
          ? [
              `Local file check: ${fileCheck.mediaType}, ${fileCheck.bytes} bytes${fileCheck.width ? `, ${fileCheck.width}x${fileCheck.height}` : ''}, valid=${fileCheck.ok}.`,
            ]
          : []),
      ];
      return toolText(lines, structured, false);
    }

    if (name === 'convert_image') {
      const outputs = args.outputs || 'pptx';
      const sources = [
        args.file_path ? 'file_path' : null,
        args.image_url ? 'image_url' : null,
        args.image_base64 ? 'image_base64' : null,
      ].filter(Boolean);
      if (sources.length !== 1) {
        return toolText(
          [
            'Pass exactly one of file_path, image_url, or image_base64 (with mime_type). No credits were charged.',
          ],
          { error: 'invalid_arguments', charged: false },
          true
        );
      }
      if (args.image_url) validatePublicHttpsUrl(args.image_url);

      const auth = keyResolver();
      if (!auth.key) {
        let localCheck = null;
        if (args.file_path) {
          const abs = resolve(args.file_path);
          localCheck = existsSync(abs)
            ? inspectLocalFile(abs)
            : { ok: false, path: abs, reason: `File not found: ${abs}` };
        }
        return toolText(
          [
            'Cannot submit paid/API conversion because UNRASTER_API_KEY is not configured. No credits were charged.',
            `Get a key with 1 free Google-account PowerPoint trial at ${KEYS_URL}, save it with \`npx -y @unraster/mcp-server auth set\`, and retry immediately (no restart required).`,
            `Or drop the image directly in your browser at ${PRICING_URL.replace('#pricing', '')} for a free watermarked PowerPoint preview / unlimited Basic SVG.`,
          ],
          {
            error: 'missing_api_key',
            ...buildMissingKeyGuidance({
              local_files: localCheck ? [localCheck] : undefined,
            }),
          },
          true
        );
      }

      const waitSeconds =
        args.wait_seconds === undefined ? 45 : Number(args.wait_seconds);

      if (args.image_url) {
        const res = await client.convertRemoteUrl({
          key: auth.key,
          imageUrl: args.image_url,
          outputs,
          saveTo: args.save_to,
        });
        if (res.savedFiles.length > 0 && Array.isArray(res.result?.content)) {
          res.result.content.push({
            type: 'text',
            text: res.savedFiles
              .map(
                (f) =>
                  `Saved ${f.format.toUpperCase()} to ${f.path} (${f.bytes} bytes)`
              )
              .join('\n'),
          });
        }
        return res.result;
      }

      const res = args.file_path
        ? await client.convertFile({
            key: auth.key,
            filePath: args.file_path,
            outputs,
            waitSeconds,
            saveTo: args.save_to,
          })
        : await client.convertLocalBytes({
            key: auth.key,
            bytes: decodeBase64Image(args.image_base64, args.mime_type),
            filename: `image.${args.mime_type.split('/')[1]}`,
            mediaType: args.mime_type,
            outputs,
            waitSeconds,
            saveTo: args.save_to,
          });

      return formatConversionSummary(res);
    }

    if (name === 'get_conversion') {
      if (!args.conversion_id || typeof args.conversion_id !== 'string') {
        return toolText(
          ['conversion_id is required.'],
          { error: 'invalid_arguments' },
          true
        );
      }
      const auth = keyResolver();
      if (!auth.key) {
        return toolText(
          [
            `UNRASTER_API_KEY is missing. Create/save a key at ${KEYS_URL} to check ${args.conversion_id}.`,
          ],
          { error: 'missing_api_key', ...buildMissingKeyGuidance() },
          true
        );
      }
      const res = await client.getConversion({
        key: auth.key,
        conversionId: args.conversion_id,
        waitSeconds:
          args.wait_seconds === undefined ? 30 : Number(args.wait_seconds),
        saveTo: args.save_to,
      });
      return formatConversionSummary(res);
    }

    if (name === 'convert_pdf_deck') {
      if (!args.pdf_path || typeof args.pdf_path !== 'string') {
        return toolText(
          ['pdf_path is required.'],
          { error: 'invalid_arguments', charged: false },
          true
        );
      }
      const auth = keyResolver();
      if (!auth.key) {
        return toolText(
          [
            'UNRASTER_API_KEY is not configured. No credits were charged.',
            'Tip: You can run `split_pdf_slides` right now with zero API key to extract all slide PNGs locally, then test 1 slide free with Google sign-in at https://unraster.ai or via `convert_image` after saving an API key.',
          ],
          { error: 'missing_api_key', ...buildMissingKeyGuidance() },
          true
        );
      }
      const res = await client.convertPdfDeck({
        key: auth.key,
        pdfPath: args.pdf_path,
        pages: args.pages,
        waitSeconds:
          args.wait_seconds === undefined ? 60 : Number(args.wait_seconds),
        saveTo: args.save_to,
      });
      return formatDeckSummary(res);
    }

    if (name === 'get_deck') {
      if (!args.deck_id || typeof args.deck_id !== 'string') {
        return toolText(
          ['deck_id is required.'],
          { error: 'invalid_arguments' },
          true
        );
      }
      const auth = keyResolver();
      if (!auth.key) {
        return toolText(
          [
            `UNRASTER_API_KEY is missing. Save a key to inspect ${args.deck_id}.`,
          ],
          { error: 'missing_api_key', ...buildMissingKeyGuidance() },
          true
        );
      }
      const res = await client.getDeck({
        key: auth.key,
        deckId: args.deck_id,
        waitSeconds:
          args.wait_seconds === undefined ? 30 : Number(args.wait_seconds),
        saveTo: args.save_to,
      });
      return formatDeckSummary(res);
    }

    throw new UnrasterApiError('unknown_tool', `Unknown tool: ${name}`);
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return {
        jsonrpc: '2.0',
        id: msg?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
      };
    }
    const hasId = 'id' in msg && msg.id !== undefined;
    const method = msg.method;
    const params = msg.params ?? {};

    // Notifications (no id) or client JSON-RPC responses (id without method) need no reply.
    if (
      !hasId ||
      typeof method !== 'string' ||
      method.startsWith('notifications/')
    ) {
      return null;
    }

    switch (method) {
      case 'initialize': {
        const requested = String(params.protocolVersion ?? '');
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: PROTOCOL_VERSIONS.includes(requested)
              ? requested
              : PROTOCOL_VERSIONS[1],
            capabilities: {
              tools: { listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: SERVER_INFO,
            instructions: INSTRUCTIONS,
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id: msg.id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } };
      case 'prompts/list':
        return { jsonrpc: '2.0', id: msg.id, result: { prompts: PROMPTS } };
      case 'prompts/get': {
        const promptName = String(params.name ?? '');
        const pArgs = params.arguments ?? {};
        if (promptName === 'notebooklm-to-pptx') {
          const pdfPath = String(pArgs.pdf_path || '<deck.pdf>');
          const pages = pArgs.pages ? ` (pages: ${pArgs.pages})` : '';
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              description:
                'Convert a NotebookLM PDF deck into editable PowerPoint slides.',
              messages: [
                {
                  role: 'user',
                  content: {
                    type: 'text',
                    text:
                      `Convert "${pdfPath}"${pages} into native editable PowerPoint (.pptx) using Unraster:\n` +
                      '1. First run `split_pdf_slides` locally (zero API key needed) to extract high-resolution PNG slides and manifest.json.\n' +
                      '2. Run `quote_conversion` to inspect file readiness, credits, and whether the free Google-account trial (agent_trial) is available.\n' +
                      '3. If the user has credits and wants the entire deck merged, call `convert_pdf_deck`; if testing 1 slide or using the free first PowerPoint trial, call `convert_image` on the chosen slide PNG.\n' +
                      '4. Save the output .pptx locally and note that complex illustrations or tiny text may remain as raster shapes/images.',
                  },
                },
              ],
            },
          };
        }
        if (promptName === 'slide-image-to-pptx') {
          const imgPath = String(pArgs.image_path || '<slide.png>');
          const outputs = String(pArgs.outputs || 'pptx');
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              description:
                'Convert a slide image or infographic into editable PPTX or SVG.',
              messages: [
                {
                  role: 'user',
                  content: {
                    type: 'text',
                    text:
                      `Convert "${imgPath}" to ${outputs} using Unraster:\n` +
                      '1. Run `quote_conversion` with `file_path` to verify format/pixel limits and check credits or free trial availability.\n' +
                      '2. Call `convert_image` with `file_path` and save the resulting file next to the source image.\n' +
                      '3. If still running after 45s, poll `get_conversion` until ready without re-uploading.',
                  },
                },
              ],
            },
          };
        }
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: `Unknown prompt: ${promptName}` },
        };
      }
      case 'tools/call': {
        const toolName = String(params.name ?? '');
        const exists = TOOLS.some((t) => t.name === toolName);
        if (!exists) {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: `Unknown tool: ${toolName}` },
          };
        }
        try {
          const result = await callTool(toolName, params.arguments ?? {});
          return { jsonrpc: '2.0', id: msg.id, result };
        } catch (err) {
          const msgText =
            err instanceof UnrasterApiError
              ? err.message
              : `${err?.message || String(err)} No credits were charged.`;
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: toolText(
              [msgText],
              {
                error:
                  err instanceof UnrasterApiError ? err.code : 'unexpected',
                charged: false,
                ...(err instanceof UnrasterApiError ? err.extra : {}),
              },
              true
            ),
          };
        }
      }
      default:
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
    }
  };
}

function formatConversionSummary({ task, savedFiles, idempotencyKey }) {
  const running = task.status === 'queued' || task.status === 'processing';
  const charged = task.billing
    ? Math.max(
        0,
        Number(task.billing.charged || 0) - Number(task.billing.refunded || 0)
      )
    : 0;
  const trial = task.free_reason === 'agent_trial';
  const lines = [];

  if (running) {
    lines.push(
      `Conversion ${task.id} is ${task.status}${task.progress ? ` (step ${task.progress.step} of 4)` : ''}. Call get_conversion with conversion_id "${task.id}". Do not re-upload.`
    );
  } else if (task.status === 'failed') {
    lines.push(`Conversion ${task.id} failed. No credits were charged.`);
  } else {
    lines.push(`Conversion ${task.id} is ${task.status}.`);
    for (const sf of savedFiles) {
      lines.push(
        `Saved ${sf.format.toUpperCase()} to ${sf.path} (${sf.bytes} bytes).`
      );
    }
    for (const out of task.outputs || []) {
      if (out.url && !savedFiles.some((f) => f.format === out.format)) {
        lines.push(`${out.format.toUpperCase()} URL: ${out.url}`);
      }
    }
    if (trial) {
      lines.push('Free agent_trial used: 0 credits charged.');
    } else if (task.billing?.state === 'settled') {
      lines.push(`Credits charged: ${charged}.`);
    }
  }

  return toolText(
    lines,
    {
      conversion_id: task.id,
      status: task.status,
      saved_files: savedFiles,
      outputs: task.outputs || [],
      ...(trial ? { free: 'agent_trial', credits_charged: 0 } : {}),
      ...(task.billing?.state === 'settled'
        ? { credits_charged: charged }
        : {}),
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    },
    task.status === 'failed'
  );
}

function formatDeckSummary({ deck, savedFile, idempotencyKey }) {
  const running = deck.state === 'open' || deck.state === 'running';
  const lines = [];
  if (running) {
    lines.push(
      `PDF deck ${deck.id} is ${deck.state} (done: ${deck.counts?.done ?? 0}/${deck.item_count ?? '?'}). Call get_deck with deck_id "${deck.id}".`
    );
  } else if (deck.state === 'failed' || deck.state === 'cancelled') {
    lines.push(
      `PDF deck ${deck.id} ended with state "${deck.state}". Charged credits: ${deck.charged_credits ?? 0}.`
    );
  } else {
    lines.push(
      `PDF deck ${deck.id} is ${deck.state} (${deck.counts?.done ?? 0} page(s) delivered, ${deck.charged_credits ?? 0} credits charged).`
    );
    if (savedFile) {
      lines.push(
        `Saved merged PPTX to ${savedFile.path} (${savedFile.bytes} bytes).`
      );
    }
  }
  return toolText(
    lines,
    {
      deck_id: deck.id,
      state: deck.state,
      counts: deck.counts,
      charged_credits: deck.charged_credits ?? 0,
      saved_file: savedFile,
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    },
    deck.state === 'failed'
  );
}
