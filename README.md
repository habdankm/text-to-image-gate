# Image Generator — Bun + Multi-Provider (OpenAI / OpenRouter)

Generate images using **gpt-image-2** (OpenAI) or any of 7+ models via **OpenRouter**. Upload reference images, get them automatically described by a vision model, then send a prompt to generate a new combined image. Supports **multi-language** prompts, image descriptions, multiple image **sizes** and **quality** levels.

---

## Features

- **Multi-provider** — OpenAI (default) or OpenRouter, switch via `AI_PROVIDER` env var or `server.json`
- **7+ image models** — GPT-5.4 Image 2, Seedream 4.5, Nano Banana Pro, Recraft v4.1 Pro, Flux 2 Max, Riverflow v2 Pro, Grok Imagine — loaded dynamically from `/models` endpoint
- **Size & Quality** — per-model selectors for size (1024x1024 to 2048x1152) and quality (low/medium/high), default 1024x1024 low
- **Translate** — translate your prompt to any language before sending to the image model. Text inside double quotes `"..."` is never translated (those are image references)
- **Multi-language descriptions** — uploaded images are described in your chosen language
- **Auto-description** — each uploaded image is automatically named and described by AI
- **Iterative generation** — every generated image is auto-described and added to the file list, so you can keep refining
- **Session save/load** — export your entire workspace to a JSON file and reload later (includes language, size, quality)
- **Live prompt preview** — see the full injected prompt update in real-time

## Requirements

- **Bun** 1.3.13+
- **API key** — OpenAI (`OPENAI_API_KEY`) or OpenRouter (`OPENROUTER_API_KEY`)

## Setup

```bash
bun install
```

## Usage

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `AI_PROVIDER` | `openai` | Which provider's model is **preselected** (`openai`, `openrouter`, `maswerk`); every configured provider's models are always in the combobox |
| `API_KEY` | — | Generic key used by a provider whose own `*_API_KEY` is empty |
| `API_URI` | — | Generic base-URI override for requests (the UI's **API URI** field sends the same per-request override; empty = the provider's known URI) |
| `OPENAI_API_KEY` | — | Required when using OpenAI |
| `OPENROUTER_API_KEY` | — | Required when using OpenRouter |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | Custom base URL (optional) |
| `MASWERK_BASE_URL` | `http://127.0.0.1:5054/v1` | maswerk model tier OpenAI-compatible base URL |
| `DEFAULT_IMAGE_MODEL` | first model of the list | model id preselected in the **Image model** combobox (the combobox can still pick any other model from the list) |
| `DEFAULT_DESCRIBE_MODEL` | first describe model | model id preselected in the **Describe model** combobox (same rule) |
| `MASWERK_IMAGE_MODEL` / `OPENAI_IMAGE_MODEL` / `OPENROUTER_IMAGE_MODEL` | — | provider-scoped variants of `DEFAULT_IMAGE_MODEL` |
| `MASWERK_DESCRIBE_MODEL` / `OPENAI_DESCRIBE_MODEL` / `OPENROUTER_DESCRIBE_MODEL` | — | provider-scoped variants of `DEFAULT_DESCRIBE_MODEL` |
| `DEEPSEEK_API_KEY` | — | Required by the maswerk provider for image descriptions/translations (DeepSeek vision) |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com/v1` | DeepSeek OpenAI-compatible base URL |
| `DEEPSEEK_VISION_MODEL` | `deepseek-flash` | DeepSeek multimodal model (accepts `image_url` content blocks) |
| `QWEN4_BASE_URL` | `http://127.0.0.1:8010/v1` | llama-server hosting Qwen4 35B (multimodal, needs `--mmproj`) — the other describe-model choice |
| `QWEN4_MODEL` | `qwen4-35b-abliterated` | model name on that llama-server |
| `PORT` | `3000` | Server port |

### Start the server

```bash
# OpenAI (default)
export OPENAI_API_KEY="***"
bun server.ts

# OpenRouter
export AI_PROVIDER=openrouter
export OPENROUTER_API_KEY="***"
bun server.ts
```

Opens at **http://localhost:3000**

### From the browser

```
┌── Header ──────────────────────────────────────────────────────────────────┐
│  Image Generator  [model v]  [Translate]  [lang v]  [?]  [size v]  [qual v]│
├──────────────────────────────┬─────────────────────────────────────────────┤
│  Left panel                   │  Right panel                                │
│  Prompt textarea              │  Drop zone / file cards                     │
│  [Save] [Copy] [New]          │  Full prompt preview                        │
│  Generated image              │  [Save Session] [Load Session]              │
│                               │  Status                                     │
└───────────────────────────────┴─────────────────────────────────────────────┘
```

1. Open http://localhost:3000
2. Pick a model — sizes and qualities auto-update per model
3. Choose a language (or type your own) — default "English"
4. Click **?** for help on how Translate works
5. Drop images onto the dashed zone (or click to browse)
6. Wait for each image to be auto-described (spinner → name appears in chosen language)
7. Optionally click on a name or description to edit it
8. Type your prompt in Polish (or any language), then click **Translate** → the prompt is translated to the target language. Text in `"..."` stays untouched
9. Select size and quality from the combos
10. Click **Send** — the generated image appears on the left, and is automatically described and added as a new card on the right
11. Remove old cards with the **X** button, tweak the prompt, and click Send again to iterate
12. Click **Save** or **Copy** to export the generated image
13. Click **Save Session** to export everything to a `.json` file
14. Click **Load Session** to restore a previous session

### From the command line (curl)

```bash
# Generate an image
curl -s \
  -F "images=@photo1.jpg" \
  -F "images=@photo2.png" \
  -F "prompt=Combine these into a scene" \
  -F "model=gpt-image-2" \
  -F "size=1024x1024" \
  -F "quality=low" \
  http://localhost:3000/generate

# Describe an image in Polish
curl -s -F "image=@photo.jpg" -F "language=Polish" http://localhost:3000/describe

# Translate a prompt from Polish to English
curl -s -X POST http://localhost:3000/translate \
  -H "Content-Type: application/json" \
  -d '{"text":"smok na górze","language":"English"}'

# List available models (source of truth)
curl -s http://localhost:3000/models
```

---

## API

### `GET /models`

Returns the full array of available model configs (source of truth). Each entry contains `id`, `label`, `model`, `apiType`, `sizes`, `defaultSize`, `qualities`, `defaultQuality`.

### `GET /describe-models`

Returns the describe/translate combobox choices: `[{ id, label }]` (endpoints and keys stay on the server).

### `GET /defaults`

Returns `{ "imageModel": "...", "describeModel": "..." }` — the preselected ids from `DEFAULT_IMAGE_MODEL` / `DEFAULT_DESCRIBE_MODEL` (or provider-scoped names), falling back to the first model.

### `POST /generate`

Accepts `multipart/form-data`:

| Field | Type | Description |
|---|---|---|
| `images` | file(s) | One or more image files (JPEG, PNG, etc.) |
| `prompt` | text | Description of the desired output image |
| `model` | text | Model ID (optional, defaults to first available) |
| `size` | text | Size string like `"1:1-1024x1024"` (optional, defaults to model default) |
| `quality` | text | `"low"`, `"medium"`, or `"high"` (optional, defaults to `"low"`) |

**Response:** `{ "image": "data:image/png;base64,..." }`

**Errors:**
- `400` — missing images field
- `500` — API key not set
- `502` — upstream API error

### `POST /describe`

Accepts `multipart/form-data`:

| Field | Type | Description |
|---|---|---|
| `image` | file | A single image file |
| `language` | text | Language for the description (optional, default "English") |

Returns `{ "name", "description" }` from vision model.

### `POST /translate`

Accepts JSON body:

| Field | Type | Description |
|---|---|---|
| `text` | text | Text to translate |
| `language` | text | Target language (optional, default "English") |

Content inside double quotes `"..."` is never translated. Returns `{ "translated" }`.

---

## Models

All configured providers contribute to the same two comboboxes — **Image model** (9 models) and **Describe model** (4 models). `AI_PROVIDER` (or `server.json`) only chooses which provider's model is preselected; `DEFAULT_IMAGE_MODEL` / `DEFAULT_DESCRIBE_MODEL` (or provider-scoped names) override that default (`GET /defaults`). A model whose provider has no API key configured is still listed; selecting it answers `500 …_API_KEY not set`.

### maswerk (`AI_PROVIDER=maswerk`)

Image models (rendered by the maswerk model tier, `POST {MASWERK_BASE_URL}/images/generations`, or `/images/edits` when reference images are attached):

| id | label | sizes | notes |
|---|---|---|---|
| `minimax-h3-image` | MiniMax H3 Image (maswerk) | 13 sizes (multiples of 32, working range ~4–20 MP, best ~16 MP): 2048×2048 default, 2400×1792, 1792×2400, 2720×1536, 1536×2720, 2528×1696, 1696×2528, 3072×3072, 4096×3072, 3072×4096, 4096×2304, 2304×4096, 4096×4096 | MiniMax-H3-Image via maswerk (stable-diffusion.cpp, CUDA); 6 steps, CFG 1.0; text-to-image and editing with up to 16 reference images |

Describe/translate models (`GET /describe-models`):

| id | label | endpoint |
|---|---|---|
| `qwen4-35b-abliterated` | Qwen4 35B (`QWEN4_MODEL`) | `QWEN4_BASE_URL` (default `http://127.0.0.1:8010/v1`) — llama-server with `--mmproj` |
| `deepseek-flash` | DeepSeek vision (`DEEPSEEK_VISION_MODEL`) | `https://api.deepseek.com/v1` with `DEEPSEEK_API_KEY` |

Default describe model: `qwen4-35b-abliterated` (first in the list); `DEFAULT_DESCRIBE_MODEL=deepseek-flash` switches the default back.

### OpenAI (`AI_PROVIDER=openai`)

| id | label | model | sizes / qualities |
|---|---|---|---|
| `gpt-image-2.6-sunburst` | GPT-Image-2.6 Sunburst (OpenAI) | `gpt-image-2.6-sunburst` | 1024x1024, 1536x1024, 1024x1536, 2048x2048, 2048x1152; low/medium/high |

Describe model: `gpt-6-luna` (`DEFAULT_DESCRIBE_MODEL`). Endpoint: `https://api.openai.com/v1`.

### OpenRouter (`AI_PROVIDER=openrouter`)

| id | label | model |
|---|---|---|
| `or-gpt-image-2` | GPT-5.4 Image 2 (OpenRouter) | `openai/gpt-5.4-image-2` |
| `seedream-4.5` | Seedream 4.5 | `bytedance-seed/seedream-4.5` |
| `gemini-3-pro-image` | Nano Banana Pro | `google/gemini-3-pro-image-preview` |
| `recraft-v4.1-pro` | Recraft v4.1 Pro | `recraft/recraft-v4.1-pro` |
| `flux-2-max` | Flux 2 Max | `black-forest-labs/flux.2-max` |
| `riverflow-v2-pro` | Riverflow v2 Pro | `sourceful/riverflow-v2-pro` |
| `grok-imagine` | Grok Imagine | `x-ai/grok-imagine-image-quality` |

Describe model: `openai/gpt-6-luna`. Endpoint: `https://openrouter.ai/api/v1`.

Models are loaded dynamically from `/models` (and `/describe-models`, `/defaults`) — no hardcoded options in HTML.

---

## Testing

Tests use **Playwright** and run against the live server (real API calls).

### Run all tests

```bash
# With OpenAI
AI_PROVIDER=openai OPENAI_API_KEY="***" bunx playwright test

# With OpenRouter
AI_PROVIDER=openrouter OPENROUTER_API_KEY="***" bunx playwright test
```

The server is started automatically (or reuses one on port 3000).

### What's tested (11 tests)

- **API:** sends two images + prompt → receives base64 image ✓
- **API:** text-to-image (prompt only) ✓
- **Describe:** red circle description ✓
- **Describe:** blue triangle description ✓
- **UI:** file picker upload shows 2 cards with descriptions ✓
- **UI:** error message when sending without files ✓
- **UI:** text-to-image flow (prompt only) ✓
- **UI:** New button clears files, prompt, and output ✓
- **UI:** full flow — upload → Send → see image → New ✓
- **UI:** prompt preview updates when files are added ✓
- **Session:** save and load session preserves images without re-describing ✓

---

## Project structure

```
.
├── server.ts              — single-file Bun HTTP server (backend + frontend + multi-provider)
├── playwright.config.ts   — Playwright test configuration
├── package.json           — dependencies (@playwright/test, bun-types)
├── bun.lock               — lockfile
├── LICENSE                — MIT license
├── tests/
│   └── image-gen.spec.ts  — Playwright test suite (11 tests)
├── red_circle.jpg         — generic test image (512×512, red circle)
├── blue_triangle.jpg      — generic test image (512×512, blue triangle)
├── green_square.jpg       — generic test image (512×512, green square)
├── .gitignore
├── CLAUDE.md
├── tsconfig.json
└── README.md              — this file
```

## Notes

- No API keys or secrets are stored in the repository — always use environment variables.
- `server.json` is gitignored — use it locally to set `AI_PROVIDER` without env vars
- Session files are self-contained (images embedded as base64), no external file references.
- Test images are generated programmatically — predictable shapes for reproducible test results.
- New models can be added by adding an entry to `availableModels[]` in `server.ts` — the `/models` endpoint and frontend pick them up automatically.
- Model configs (sizes, qualities, defaults) are defined per-model in `availableModels[]` — this is the single source of truth.
