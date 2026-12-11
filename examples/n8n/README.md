# Unraster n8n Workflow Template (AI Slide Image or PDF → Editable `.pptx`)

Import [`unraster-slides-to-pptx.json`](./unraster-slides-to-pptx.json) into n8n to turn incoming AI slide images (`PNG` / `JPG` / `WebP`) or multi-page image-only PDFs into editable PowerPoint (`.pptx`) files, save them to Google Drive, and send them by email.

## 3-Step Import

1. **Import the JSON:** In n8n, open a workflow menu and select **Import from File** (upload `unraster-slides-to-pptx.json`) or **Import from URL** (`https://unraster.ai/examples/n8n/unraster-slides-to-pptx.json`).
2. **Add API key & credentials:** Set `UNRASTER_API_KEY` in your n8n environment (create a `ur_live_` key at [unraster.ai/developers/api-keys](https://unraster.ai/developers/api-keys) — new Google-linked accounts get 5 free single-image PPTX calls), then connect your **Google Drive** and **Email (SMTP)** credentials on the last two nodes.
3. **Trigger with a slide image or PDF:** Send a multipart `POST` with field `file` to the workflow's Webhook URL (or swap the Webhook trigger for Google Drive Watch, Slack, or Gmail).

```bash
curl -X POST https://your-n8n-host/webhook/unraster-slide-intake \
  -F "file=@slide.png"
```

## How It Works

1. **MIME Routing (`Is PDF?`):** PDFs submit to `POST https://unraster.ai/v1/decks`; PNG/JPG/WebP images submit to `POST https://unraster.ai/v1/convert` (`outputs=pptx`). Both send a unique `Idempotency-Key` (`n8n-*`).
2. **Unified Polling (`GET /v1/jobs/:id`):** Waits 10 seconds and polls until `status` is `completed` or `partial`. Failed or cancelled runs stop cleanly with no credits charged.
3. **Safe Download & Delivery:** PDF deck downloads from `unraster.ai` include `Authorization: Bearer ...`, while settled image downloads from `files.unraster.ai` omit the `Authorization` header so your API key is never sent to external storage.

## Switching Polling to Push Webhooks

To avoid polling, add your n8n Webhook URL in [Webhook settings](https://unraster.ai/developers/webhooks) and trigger on `conversion.completed` or `batch.finished`, verifying `webhook-signature` (`HMAC-SHA256`) against `timestamp + "." + webhook_id + "." + raw_body` as documented at [unraster.ai/docs/api](https://unraster.ai/docs/api#n8n).
