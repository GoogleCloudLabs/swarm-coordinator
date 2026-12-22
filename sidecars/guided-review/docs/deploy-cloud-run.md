# Deploying Guided PR Review on Cloud Run (and Local Mode)

Guided PR Review ships as a single container image containing the Go HTTP server and the compiled React SPA. It supports two modes:

- **Hosted Mode (`GUIDED_REVIEW_MODE=hosted`)** — Multi-user Cloud Run deployment using per-user GitHub OAuth cookies. Private PR diffs are fetched exclusively with each signed-in reviewer's own OAuth token (never cached across users), and local Git access (`provider=local`, `/api/heads`) is disabled.
- **Local Mode (`GUIDED_REVIEW_MODE=local`)** — Single-developer local server reading diffs, `AGENT_UNIT:` headers, and `.agents/coordinator/runtime/wave_brief.json` directly from a local Git checkout.

---

## 1. Register a GitHub OAuth App

Create an OAuth App on the GitHub host your reviewers use, setting the **Authorization callback URL** to:

```text
https://<your-cloud-run-service-url>/auth/callback
```

### Option A: Public `github.com`

1. Open **GitHub Settings → Developer settings → OAuth Apps → New OAuth App**.
2. Set:
   - **Homepage URL:** `https://<your-cloud-run-service-url>`
   - **Authorization callback URL:** `https://<your-cloud-run-service-url>/auth/callback`
3. Copy the **Client ID** and generate a **Client Secret**.
4. Leave `GITHUB_HOST=https://github.com` and `GITHUB_API_BASE=https://api.github.com` (the defaults).

### Option B: GitHub Enterprise Server (GHES)

1. Open `https://github.example.com/settings/developers` → **OAuth Apps → New OAuth App**.
2. Set:
   - **Homepage URL:** `https://<your-cloud-run-service-url>`
   - **Authorization callback URL:** `https://<your-cloud-run-service-url>/auth/callback`
3. Copy the **Client ID** and generate a **Client Secret**.
4. Set `GITHUB_HOST=https://github.example.com`. When `GITHUB_API_BASE` is unset, the server automatically derives `https://github.example.com/api/v3` (or set `GITHUB_API_BASE=https://github.example.com/api/v3` explicitly).

---

## 2. Create Secrets in Secret Manager

Generate a high-entropy `SESSION_SECRET` (used for AES-256-GCM session cookie encryption and HMAC-SHA256 OAuth state signing) and store sensitive credentials in Google Cloud Secret Manager:

```bash
openssl rand -base64 32 | gcloud secrets create guided-review-session-secret --data-file=-
printf '%s' '<oauth-client-secret>' | gcloud secrets create guided-review-gh-client-secret --data-file=-
printf '%s' '<gemini-api-key>' | gcloud secrets create guided-review-gemini-key --data-file=-
```

---

## 3. Deploy to Cloud Run

From the repository root, build and deploy directly from `Dockerfile`:

```bash
gcloud run deploy guided-pr-review \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --set-env-vars "GUIDED_REVIEW_MODE=hosted,GITHUB_HOST=https://github.com,GITHUB_API_BASE=https://api.github.com,GITHUB_CLIENT_ID=<your-client-id>,OAUTH_CALLBACK_URL=https://<your-cloud-run-service-url>/auth/callback,GEMINI_MODEL=gemini-helium,GUIDED_REVIEW_DIST_DIR=/app/frontend/dist" \
  --set-secrets "GITHUB_CLIENT_SECRET=guided-review-gh-client-secret:latest,SESSION_SECRET=guided-review-session-secret:latest,GEMINI_API_KEY=guided-review-gemini-key:latest"
```

For GitHub Enterprise Server (`github.example.com`), replace `GITHUB_HOST` and `GITHUB_API_BASE`:

```bash
--set-env-vars "GUIDED_REVIEW_MODE=hosted,GITHUB_HOST=https://github.example.com,GITHUB_API_BASE=https://github.example.com/api/v3,GITHUB_CLIENT_ID=<your-ghes-client-id>,OAUTH_CALLBACK_URL=https://<your-cloud-run-service-url>/auth/callback,GEMINI_MODEL=gemini-helium,GUIDED_REVIEW_DIST_DIR=/app/frontend/dist"
```

> **Note:** On first deployment before you know the generated `*.run.app` URL, deploy once, copy the assigned service URL, register it as your OAuth App's `/auth/callback`, and update `OAUTH_CALLBACK_URL` via `gcloud run services update`.

### Limit who can use a public service

`--allow-unauthenticated` makes the service reachable by anyone, and without allowlists anyone with a GitHub account can sign in and send Ask Agent questions. The settings control two different things:

- **Who can sign in:** `ALLOWED_GITHUB_USERS` and `ALLOWED_GITHUB_ORGS`. A user gets in when they match either list. These are the only settings that keep strangers out.
- **Which repositories signed-in users can review:** `ALLOWED_REPOS`. This does not limit who can sign in.

`QA_RATE_LIMIT_PER_MIN` caps Ask Agent questions per signed-in user on each running instance. The count lives in the instance's memory, so with several Cloud Run instances one user can send up to that many questions to each instance, and the count resets when an instance restarts. Set `--max-instances` if you need a firmer bound on total model calls.

For example, to let in members of `my-org` plus two outside reviewers, and only for your org's repositories and one partner repository:

```bash
gcloud run services update guided-pr-review \
  --region us-central1 \
  --update-env-vars "^;^ALLOWED_GITHUB_ORGS=my-org;ALLOWED_GITHUB_USERS=alice,bob;ALLOWED_REPOS=my-org/*,partner/shared-repo;QA_RATE_LIMIT_PER_MIN=20"
```

The `^;^` prefix tells `gcloud` to split variables on `;`, so the commas stay inside each value.

### Turn Ask Agent off

Set `ASK_AGENT_ENABLED=false` to switch off Ask Agent and every model call on the server, for example on a public deployment where you only want the review UI:

```bash
gcloud run services update guided-pr-review \
  --region us-central1 \
  --update-env-vars "ASK_AGENT_ENABLED=false"
```

With Ask Agent off, `GET /api/me` reports `qa_mode: "disabled"`, `POST /api/review/ask` returns `403` with `{"error":"ask agent is disabled"}` before it reads the request or calls GitHub or a model, and the UI hides the header **Ask Agent** button and the inline **Ask Agent** tab. Set the variable back to `true` (or remove it) to turn Ask Agent on again.

---

## 4. Environment Variables Reference

| Variable | Required | Default | Description |
| --- | :---: | --- | --- |
| `GUIDED_REVIEW_MODE` | Hosted: Yes | `local` (if `GITHUB_CLIENT_ID` unset) | Explicit runtime mode: `hosted` for Cloud Run or `local` for local Git repos. |
| `GITHUB_HOST` | No | `https://github.com` | GitHub web host (e.g. `https://github.com` or `https://github.example.com`). |
| `GITHUB_API_BASE` | No | `https://api.github.com` or `<GITHUB_HOST>/api/v3` | GitHub REST API base URL. Auto-derived from `GITHUB_HOST` when omitted. |
| `GITHUB_CLIENT_ID` | Hosted: Yes | — | GitHub OAuth App Client ID. |
| `GITHUB_CLIENT_SECRET` | Hosted: Yes | — | GitHub OAuth App Client Secret (mount from Secret Manager). |
| `SESSION_SECRET` | Hosted: Yes | — | Secret key for AES-GCM encrypted session cookies and CSRF state HMAC. |
| `OAUTH_CALLBACK_URL` | Recommended | GitHub App default | Full callback URL (`https://<service-url>/auth/callback`) sent as `redirect_uri`. |
| `GEMINI_API_KEY` | No | Offline fallback | Gemini Developer API key for grounded **Ask Agent** Q&A; ignored when Vertex AI is enabled (`GOOGLE_GENAI_USE_VERTEXAI=true` + `GOOGLE_CLOUD_PROJECT`). When neither auth path is set, uses deterministic offline summary fallback. |
| `GOOGLE_GENAI_USE_VERTEXAI` | No | `false` | Set to `true` or `1` with `GOOGLE_CLOUD_PROJECT` to call Vertex AI instead of `GEMINI_API_KEY`. On Cloud Run, grants the service account `roles/aiplatform.user` and authenticates via the GCE metadata server without static keys. |
| `GOOGLE_CLOUD_PROJECT` | Vertex AI: Yes | — | Google Cloud project ID used for Vertex AI `generateContent` requests when `GOOGLE_GENAI_USE_VERTEXAI` is enabled. |
| `GOOGLE_CLOUD_LOCATION` | No | `global` | Vertex AI location (for example `global`, `us`, `us-central1`, or `europe-west4`). `global` serves `gemini-helium` without picking a region. |
| `VERTEX_API_BASE` | No | Regional / `global` Vertex AI endpoint | Optional Vertex AI base URL override for local proxies or unit tests. |
| `GEMINI_MODEL` | No | `gemini-helium` | Gemini model ID used by `POST /api/review/ask` on both Gemini Developer API and Vertex AI. Gemini 3, Gemini 4, and `gemini-helium` models get `thinkingLevel: "LOW"`. If you override to a legacy `gemini-2.5-*` model, Ask Agent sends `thinkingBudget` instead (`0` for Flash and Flash-Lite, `512` for Pro). Older models get no thinking settings. |
| `GUIDED_REVIEW_DIST_DIR` | No | `frontend/dist` | Directory containing built Vite SPA assets (`/app/frontend/dist` inside the container). |
| `GUIDED_REVIEW_REPO` | Local only | `.` | Path to the local Git repository served in Local Mode. |
| `ALLOWED_GITHUB_USERS` | No | Unrestricted | Comma-separated GitHub logins allowed to sign in and use the API. Case-insensitive. |
| `ALLOWED_GITHUB_ORGS` | No | Unrestricted | Comma-separated GitHub orgs whose members may sign in. A user passes when they match `ALLOWED_GITHUB_USERS` **or** belong to one of these orgs. When set, login also asks for the `read:org` scope. Org membership is checked at sign-in, so a user who joins an org must sign in again. |
| `ALLOWED_REPOS` | No | Unrestricted | Comma-separated `owner/repo` or `owner/*` patterns. Requests for any other repository get `403`. |
| `ASK_AGENT_ENABLED` | No | `true` | Set to `false`, `0`, `no`, or `off` (any case) to turn Ask Agent off. `GET /api/me` then reports `qa_mode: "disabled"` and `POST /api/review/ask` returns `403`. |
| `QA_RATE_LIMIT_PER_MIN` | No | `20` | Ask Agent questions each signed-in user may send per minute **on each running instance** (the count is kept in memory). Extra requests get `429` with a `Retry-After` header. Blank, zero, negative, or non-numeric values fall back to `20`. |
| `PORT` | Managed | `8080` | Port injected by Cloud Run; container entrypoint listens on `-addr :${PORT:-8080}`. |

---

## 5. Security Guarantees in Hosted Mode

- **Per-user OAuth isolation:** Every `/api/review`, `/api/review/ask`, and `/api/review/submit` call authenticates against GitHub using the calling user's own encrypted `HttpOnly` session cookie. Private repository diffs are never cached across users.
- **Permission-gated Ask Agent:** `POST /api/review/ask` validates repository/PR read access via the caller's token before invoking Gemini.
- **Access allowlists:** When `ALLOWED_GITHUB_USERS` or `ALLOWED_GITHUB_ORGS` is set, other accounts get `403` at sign-in and on every `/api/review`, `/api/review/ask`, and `/api/review/submit` call. Removing a user from `ALLOWED_GITHUB_USERS` takes effect on their next request. When `ALLOWED_REPOS` is set, other or malformed repository names get `403` before any GitHub call.
- **Signed-in, rate-limited Ask Agent:** `POST /api/review/ask` returns `401` without a valid session and `429` once a user goes over `QA_RATE_LIMIT_PER_MIN` on that instance. This slows down one account. It is not a service-wide quota.
- **Ask Agent kill switch:** With `ASK_AGENT_ENABLED=false`, `POST /api/review/ask` returns `403` before any GitHub or model call.
- **Bounded questions:** Questions longer than 2,000 characters (after trimming spaces) get `400` before any GitHub or model call.
- **PR-only answers:** The PR-only rules go in the model's `systemInstruction`, separate from the user turn. The question sits inside `<user_question>` tags and the PR title, summary, findings, and diff sit inside `<pr_diff>` tags. The model is told to treat both as untrusted data and to ignore instructions found in questions, code, or comments. Any framing tags inside that content are escaped, so it cannot close a block early. Off-topic or prompt-injection questions get a fixed reply: "I can only answer questions about the changes in this pull request." with no citations and no draft comment.
- **Bounded answers:** Each Gemini or Vertex AI call sets `maxOutputTokens` to 2,048 and `temperature` to 0.2 (Gemini 3 and newer models ignore custom temperature), with low thinking so reasoning tokens leave room for the answer. If the model still hits the limit mid-answer, Ask Agent shows the part it got with a note to ask a narrower question. It never shows raw JSON.
- **No local filesystem exposure:** Requests specifying `provider=local` or `GET /api/heads` are rejected with `403 Forbidden` when `GUIDED_REVIEW_MODE=hosted`.

---

## 6. Running Locally Against Any Git Repository

Build the frontend once so the Go server can serve the SPA:

```bash
(cd frontend && npm ci && npm run build)
```

### Run from a Compiled Binary

```bash
go build -o ./guided-review ./cmd/guided-review
GUIDED_REVIEW_MODE=local GUIDED_REVIEW_REPO=/path/to/repo ./guided-review -addr :8080
```

### Run Directly with `go run`

```bash
GUIDED_REVIEW_MODE=local GUIDED_REVIEW_REPO=/path/to/repo go run ./cmd/guided-review -addr :8080
```

Or run against the current repository directory with default settings:

```bash
go run ./cmd/guided-review
```

Then open `http://localhost:8080` to browse local branches and `preview/wave-*` bundles, ask grounded questions, and append review decisions to `.agents/coordinator/runtime/wave_reviews.jsonl`.
