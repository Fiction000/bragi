# Generic `onFinish` Webhook

When an author clicks **Finish** (`確定`) on a draft, Bragi can send an asynchronous, non-blocking HTTP `POST` to a configured webhook URL (for example, Orca `webhook.call`, n8n, Zapier, or a custom server).

This feature is independent of the existing loopback-only legacy webhook (`BRAGI_WEBHOOK_URL` / `BRAGI_WEBHOOK_SECRET`) and the SQLite outbox v2 (`/api/webhooks`). Both existing mechanisms continue to work unchanged.

## Configuration

Configure the `onFinish` webhook via environment variables, `bragi.config.json`, or both. Environment variables override config file fields individually. If no URL is configured, the webhook is disabled and no outbound requests are made.

### Environment variables (highest precedence)

| Variable | Description | Default |
| --- | --- | --- |
| `BRAGI_ON_FINISH_WEBHOOK_URL` | Target webhook URL (`http:` or `https:`). Works even without a config file. | disabled |
| `BRAGI_ON_FINISH_WEBHOOK_SECRET` | Optional shared secret used to compute `X-Bragi-Signature-256`. | none |
| `BRAGI_ON_FINISH_WEBHOOK_AUTHORIZATION` | Optional `Authorization` header value (for example, `Bearer <token>`). | none |
| `BRAGI_ON_FINISH_WEBHOOK_TIMEOUT_MS` | Request timeout in milliseconds, clamped to `500..30000`. | `5000` |

### Config file (`bragi.config.json`)

```json
{
  "webhooks": {
    "onFinish": {
      "url": "https://hooks.example.com/bragi/finish",
      "secret": "<your-shared-secret>",
      "authorization": "Bearer <your-token>",
      "timeoutMs": 5000,
      "headers": {
        "X-Custom-Source": "bragi"
      }
    }
  }
}
```

- `url` (string, optional when `BRAGI_ON_FINISH_WEBHOOK_URL` is set in the environment): target `http:` or `https:` URL.
- `secret` (string, optional): HMAC-SHA256 signing secret.
- `authorization` (string, optional): explicit `Authorization` header value (Latin-1 only; takes precedence over any case-variant `authorization` entry in `headers`).
- `timeoutMs` (number, optional): clamped to `500..30000`, defaulting to `5000`.
- `headers` (object, optional): extra Latin-1 string headers. Reserved protocol headers (`Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Keep-Alive`, `TE`, `Trailer`, `Upgrade`, `Expect`, `Proxy-*`, `Content-Type`, `User-Agent`, `X-Bragi-Event`, `X-Bragi-Signature-256`) are ignored.

Inside `bragi.config.json`, fields are validated independently so desktop startup never resets the config file:

- An invalid `url` emits a redacted warning (naming only the setting key, never its value) and is ignored; the webhook stays disabled unless `BRAGI_ON_FINISH_WEBHOOK_URL` is set in the environment, in which case valid sibling fields still apply.
- Invalid optional fields (`secret`, `authorization`, `timeoutMs`, or individual `headers` entries, including control characters or non-Latin-1 header values) emit redacted warnings and are ignored.
- Changes to `webhooks.onFinish` in `bragi.config.json` take effect after restarting Bragi.
- When a webhook URL is configured, an invalid `BRAGI_ON_FINISH_WEBHOOK_URL` environment variable — or control characters in `BRAGI_ON_FINISH_WEBHOOK_SECRET` / `BRAGI_ON_FINISH_WEBHOOK_AUTHORIZATION`, or non-Latin-1 characters in `BRAGI_ON_FINISH_WEBHOOK_AUTHORIZATION` — fails server startup without echoing the value.

## Request Format

Bragi sends a `POST` request with:

- `Content-Type: application/json; charset=utf-8`
- `X-Bragi-Event: draft.finished`
- `User-Agent: bragi-webhook/1`
- `Authorization: <value>` (when configured)
- `X-Bragi-Signature-256: sha256=<hex>` (when `secret` is configured)

### Payload schema (`version: 1`)

```json
{
  "event": "draft.finished",
  "version": 1,
  "run": "<run key or folder name>",
  "draftId": "<target draft id>",
  "finishedAt": "<ISO-8601 timestamp>",
  "changedBlocks": 0,
  "notes": 0,
  "unchanged": 0,
  "judgmentCount": 0,
  "editorUrl": "<editor URL if known, else null>"
}
```

- `changedBlocks`: count of changed/added/removed blocks relative to source.
- `unchanged`: count of unchanged blocks from the same block diff.
- `notes`: count of editor margin notes on the draft.
- `judgmentCount`: count of active ledger judgments applicable to the draft at finish time (`0` when no ledger is configured).
- `editorUrl`: resolved from `BRAGI_EDITOR_URL` / `editorUrl`, `--public-host`, or the listening loopback origin (`<base>/r/<run>/` in dashboard mode, `<base>/` in single `--run` mode).

The payload never includes draft body text, note contents, or secrets.

### Verifying `X-Bragi-Signature-256`

When `secret` is configured, Bragi computes `HMAC-SHA256(secret, rawJsonBody)` as lowercase hexadecimal and prefixes it with `sha256=`. Verify against the exact raw UTF-8 request body using a constant-time comparison:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyBragiOnFinishSignature(rawBody, secret, headerValue) {
  if (typeof headerValue !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(headerValue)) {
    return false;
  }
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return timingSafeEqual(Buffer.from(headerValue), Buffer.from(expected));
}
```

## Reliability and Security Model

- **Trigger timing**: Fired only after `finished.json` is atomically written. Requests that return `409` (already finished or stale revision) never trigger the webhook.
- **Non-blocking**: The finish endpoint returns HTTP `200` without waiting for the remote server. Delivery runs in the background as best-effort without retries, with internal error handling so it never produces unhandled promise rejections or breaks `finish`. In-flight background requests can be lost if the process exits immediately after finish.
- **Short timeout**: Default `5000ms` via `AbortController`. Response bodies are cancelled immediately without unbounded buffering.
- **No redirects**: `fetch` runs with `redirect: 'manual'`. Any `3xx` response is logged as a `redirect` failure and never followed.
- **URL validation and threat model**: Only `http:` and `https:` URLs are allowed. `file:`, `ftp:`, `javascript:`, `data:`, malformed URLs, control characters, embedded credentials (`username:password@`), and fragments are rejected. Loopback (`127.0.0.1`, `localhost`, `[::1]`), Tailscale (`100.x.x.x`), private LAN, and public hosts are allowed because this URL is configured by the local/self-hosted Bragi owner (not untrusted end-user input).
- **Redacted logging**: Failures emit a single structured line via `console.warn` containing `[onFinish-webhook] {...}` with `outcome`, `status`, sanitized `errorCode`, `durationMs`, `run`, `draftId`, and the URL redacted to `protocol//host[redacted]`. Secrets, `Authorization`, custom headers, URL paths, query strings, and raw error messages are never logged.
