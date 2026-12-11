# Unraster MCP Server (`@unraster/mcp-server` & Remote HTTP)

Connect Claude Code, Cursor, Codex, Windsurf, or Cline to [Unraster](https://unraster.ai) to split slide PDFs locally and turn slide images, NotebookLM exports, charts, flowcharts, and screenshots into editable PowerPoint (`.pptx`) or SVG files.

Available in two forms:
1. **Local `stdio` MCP server** (`bin/unraster-mcp.mjs`, `@unraster/mcp-server`): zero dependencies (Node.js 18+ ESM), supports local `file_path` / `pdf_path` uploads up to 25 MiB (no 5 MB base64 cap), and runs `initialize`, `tools/list`, `check_auth`, `split_pdf_slides`, and `quote_conversion` with zero API key.
2. **Remote Streamable HTTP MCP server**: `https://unraster.ai/mcp` (stateless, authenticated with `Authorization: Bearer $UNRASTER_API_KEY`).

## What it does

- Splits multi-page PDFs locally into crisp PNG slides + `manifest.json` without uploading the PDF (`split_pdf_slides`).
- Converts local files (up to 25 MiB), https URLs, or base64 images (PNG, JPEG, WebP) and multi-page PDFs (`/v1/decks`, up to 20 MiB) into editable `.pptx` or `.svg`.
- PowerPoint output keeps text as native text boxes and graphics as separate shapes you can move and recolor.
- Real limits: it is not an exact copy of the pixels, fine lettering can stay as shapes, and charts come back as shapes rather than native PowerPoint charts. Check text and details before you use the result.
- Only delivered files are charged. A failed conversion is not charged.

## Quick start (Local `stdio` via `npx`)

Add to **Claude Desktop**, **Cursor** (`~/.cursor/mcp.json`), **Windsurf**, or **Cline**:

```json
{
  "mcpServers": {
    "unraster": {
      "command": "npx",
      "args": ["-y", "@unraster/mcp-server"],
      "env": {
        "UNRASTER_API_KEY": ""
      }
    }
  }
}
```

**Claude Code** (`stdio`):

```bash
claude mcp add unraster -- npx -y @unraster/mcp-server
```

**OpenAI Codex** (`~/.codex/config.toml` for `stdio`):

```toml
[mcp_servers.unraster]
command = "npx"
args = ["-y", "@unraster/mcp-server"]
env_vars = ["UNRASTER_API_KEY"]
```

Save your API key without restarting your IDE or agent (`0600` in `~/.config/unraster/credentials.json`):

```bash
npx -y @unraster/mcp-server auth set
npx -y @unraster/mcp-server doctor
```

## Quick start (Remote HTTP `https://unraster.ai/mcp`)

1. Create an API key at https://unraster.ai/developers/api-keys (sign in with Google; first single-image PowerPoint conversion is free). The key spends your account credits, so keep it secret.
2. Put it in an environment variable:

   ```bash
   export UNRASTER_API_KEY="your-api-key"
   ```

3. Connect your client to `https://unraster.ai/mcp` (Streamable HTTP, stateless), authenticated with `Authorization: Bearer $UNRASTER_API_KEY`.

### Claude Code

```bash
claude mcp add --transport http unraster https://unraster.ai/mcp \
  --header "Authorization: Bearer $UNRASTER_API_KEY"
```

Your shell fills in the key when you run the command, and Claude Code saves it in its own configuration. Also see [configs/claude-code.md](configs/claude-code.md).

### Cursor

Add this to `~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project). Cursor reads the key from your environment.

```json
{
  "mcpServers": {
    "unraster": {
      "url": "https://unraster.ai/mcp",
      "headers": {
        "Authorization": "Bearer ${env:UNRASTER_API_KEY}"
      }
    }
  }
}
```

### Codex

Add this to `~/.codex/config.toml`. Codex sends the value of `UNRASTER_API_KEY` as the Bearer token.

```toml
[mcp_servers.unraster]
url = "https://unraster.ai/mcp"
bearer_token_env_var = "UNRASTER_API_KEY"
```

### Other MCP clients

Use the same URL and `Authorization` header in any client that supports Streamable HTTP servers.

### Install the skill (Claude Code or Codex)

The Unraster skill ships as a plugin in [zane-labs/agent-skills](https://github.com/zane-labs/agent-skills). It adds the MCP server for you and tells the agent when to use it, what it costs and where to save the file:

```bash
claude plugin marketplace add zane-labs/agent-skills
claude plugin install unraster@zane-agent-skills
```

For Codex: `codex plugin marketplace add zane-labs/agent-skills`, then `codex plugin add unraster@zane-agent-skills`.

## Tools (`stdio` MCP Server & Remote HTTP)

| Tool | Auth required | Credits | What it does |
| --- | --- | --- | --- |
| `check_auth` | No (`stdio`) | 0 | Checks API key status, live credit balance, trial eligibility, and local PDF tools (`pdftoppm`, `notebooklm-slides`, `gs`). |
| `split_pdf_slides` | No (`stdio`) | 0 | Splits a multi-page PDF locally into high-res PNGs + `manifest.json`. Never uploads the PDF. |
| `quote_conversion` | Optional (`stdio`) / Yes (HTTP) | 0 | Validates local files / quotes credit price and live account balance. |
| `convert_image` | Yes | SVG 1 / PPTX 2 / both 3 (1st PPTX free) | Converts a local `file_path` (up to 25 MiB in `stdio`), `image_url`, or `image_base64` and returns/saves `.pptx` or `.svg`. |
| `get_conversion` | Yes | 0 | Polls conversion progress and downloads finished outputs. |
| `convert_pdf_deck` | Yes (`stdio`) | 2 / delivered page | Uploads a PDF (`POST /v1/decks`, up to 20 MiB) and merges delivered pages into one `.pptx`. |
| `get_deck` | Yes (`stdio`) | 0 | Polls a PDF deck job and downloads the merged `.pptx`. |

Example prompts:

- Convert https://example.com/slide.png into an editable PowerPoint and give me the link.
- Check how many credits converting ./chart.png to SVG and PPTX would cost.
- Turn this screenshot into an SVG and save it to assets/logo.svg.

## Pricing

- PowerPoint: 2 credits. Advanced SVG: 1 credit. Both: 3 credits.
- A new API account's first PowerPoint-only conversion (`outputs: pptx`) is free.
- Only delivered files are charged. Quotes, progress checks and downloads are free.
- Subscriptions and credit packs share one credit balance: https://unraster.ai/pricing

## Batch

For many images, use the Batches API: create a batch, upload each file, start it, poll until `finished_at` is set, then download one zip of every delivered file. Batches need a plan with batch access ($49.9/month and up, 50 or 100 files per batch); other plans return `403 plan_required`. Each file can be up to 20 MiB. Credits are reserved for the whole batch when it is created, and only delivered files are charged. The zip is kept for 7 days.

The bundled script does the whole flow with `curl` and `jq`:

```bash
bash scripts/batch.sh pptx results.zip slides/*.png
```

Documentation: https://unraster.ai/docs/api#batches

## Use the REST API directly

No MCP client needed. Two minimal examples (about 55 lines each, no dependencies) convert one image to an editable `.pptx`:

```bash
export UNRASTER_API_KEY="your-api-key"
python3 examples/convert.py slide.png   # Python 3, standard library only
node examples/convert.mjs slide.png     # Node 18+, built-in fetch
```

- `POST https://unraster.ai/v1/conversions` with `Authorization: Bearer <key>`, an `Idempotency-Key` header, and a multipart body (`file`, `outputs=pptx`). It returns a task `id` (HTTP 202, or 200 when you replay the same key).
- Poll `GET /v1/conversions/{id}` while `status` is `queued` or `processing`. On `completed` (or `needs_review`), download the output whose `status` is `ready` from its `url`.
- PowerPoint costs 2 credits and Advanced SVG 1 credit (`outputs=svg`). Only delivered files are charged. A rejected request (HTTP 4xx) or an undelivered file is not charged. On a timeout, a server error or a failed download the outcome is unknown, so the scripts print the task ID and tell you to re-run with the same `UNRASTER_IDEMPOTENCY_KEY`, which resumes the same task without a second charge.
- Set `UNRASTER_API` (the same variable as `scripts/batch.sh`) to use another API origin; it must be https, except for localhost.
- The result is not an exact copy of the pixels: fine lettering can stay as shapes, and charts come back as shapes rather than native PowerPoint charts. Check text and details before you use the file.

Full reference: https://unraster.ai/docs/api

## n8n Workflow Template

Import [`examples/n8n/unraster-slides-to-pptx.json`](examples/n8n/unraster-slides-to-pptx.json) ([setup guide](examples/n8n/README.md) · [live docs](https://unraster.ai/docs/api#n8n)) to receive a PNG/JPG/WebP or PDF via Webhook, call `POST /v1/convert` or `POST /v1/decks`, poll `GET /v1/jobs/:id`, and save the editable `.pptx` directly to Google Drive and Email.

## Limits

- PNG, JPEG and WebP only.
- Images fetched by URL: up to 25 MiB. Base64 images through MCP: up to 5 MB after decoding.
- Image URLs must use https and point to a public host.
- Download links are valid for 7 days, and anyone with a link can download the file. Do not share them publicly.

## Links

- Website: https://unraster.ai
- Agents and MCP guide: https://unraster.ai/docs/agents
- API documentation: https://unraster.ai/docs/api
- Image to editable PowerPoint: https://unraster.ai/image-to-editable-ppt
- API keys: https://unraster.ai/developers/api-keys
- Privacy: https://unraster.ai/privacy

## Glama MCP Directory

Listed on [Glama MCP Connectors (`ai.unraster/convert`)](https://glama.ai/mcp/connectors/ai.unraster/convert), where you can browse the server's tools, inspect its quality score and uptime, or test it online with [MCP Inspector](https://glama.ai/mcp/inspector).

## License

MIT. See [LICENSE](LICENSE).
