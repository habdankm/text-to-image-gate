// ===============================================================
// server.ts — Image Generator with multi-provider & multi-model support
// Providers: openai (default) | openrouter | maswerk
// ===============================================================

// ----- Configuration -----
let PROVIDER = "openrouter";
try {
  const configPath = import.meta.dir + "/server.json";
  const { existsSync, readFileSync } = require("fs");
  if (existsSync(configPath)) {
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    if (config.AI_PROVIDER && typeof config.AI_PROVIDER === "string") {
      PROVIDER = config.AI_PROVIDER.toLowerCase();
    }
  }
} catch (_) {}
// Bun loads .env into process.env: an explicit AI_PROVIDER in the environment wins over server.json.
if (process.env.AI_PROVIDER && process.env.AI_PROVIDER.trim() !== "") {
  PROVIDER = process.env.AI_PROVIDER.trim().toLowerCase();
}

const IS_OPENROUTER = PROVIDER === "openrouter";
const IS_MASWERK = PROVIDER === "maswerk";

// ----- Logging: one line per event to GATE_LOG (default gate.log beside server.ts), so a UI failure can be diagnosed after the fact -----
const LOG_PATH = process.env.GATE_LOG || (import.meta.dir + "/gate.log");
function logLine(kind: string, message: string) {
  const line = new Date().toISOString() + " [" + kind + "] " + message + "\n";
  try {
    require("fs").appendFileSync(LOG_PATH, line);
  } catch (_) {
    // logging must never break a request
  }
  console.log(line.trimEnd());
}

type ProviderConfig = {
  apiKey: string;
  baseUrl: string;
  describeModel: string;   // for /v1/chat/completions (vision)
  // Vision (describe/translate) may live on a DIFFERENT endpoint than image generation: maswerk has no vision model of its own,
  // so its descriptions go to DeepSeek's multimodal deepseek-flash (OpenAI-compatible, image_url content blocks).
  visionBaseUrl?: string;
  visionApiKey?: string;
  visionModel?: string;
  describeModels?: DescribeModelOption[];  // choices for the describe/translate model combobox
  defaultImageModel?: string;              // preselected image model (env only sets the DEFAULT; the combobox can pick any)
  defaultDescribeModel?: string;           // preselected describe/translate model (same rule)
  title: string;
  availableModels: ImageModelConfig[];
};

// Environment sets the DEFAULT of a combobox, never the only choice: DEFAULT_IMAGE_MODEL / DEFAULT_DESCRIBE_MODEL (generic)
// or the provider-scoped spelling (MASWERK_IMAGE_MODEL, OPENAI_IMAGE_MODEL, OPENROUTER_IMAGE_MODEL, ...).
function envDefault(provider: string, kind: "IMAGE_MODEL" | "DESCRIBE_MODEL"): string | undefined {
  const generic = process.env["DEFAULT_" + kind];
  if (generic && generic.trim() !== "") return generic.trim();
  const scoped = process.env[provider.toUpperCase().replace(/[^A-Z0-9]/g, "_") + "_" + kind];
  if (scoped && scoped.trim() !== "") return scoped.trim();
  return undefined;
}

// One choice of the describe/translate combobox. `baseUrl`/`apiKey`/`model` override the provider's vision endpoint,
// so one provider can offer models living on different servers (DeepSeek vision + the local qwen4 llama-server).
type DescribeModelOption = {
  id: string;        // value sent in the form/JSON and shown to the UI (apiKey is NEVER sent to the UI)
  label: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  provider?: string;
};

type ImageModelConfig = {
  id: string;        // model identifier sent from frontend
  label: string;     // display label in combobox
  model: string;     // actual model name for the API
  apiType: "openai-images" | "openrouter-chat" | "maswerk-images";
  provider?: "openai" | "openrouter" | "maswerk";  // which provider serves this model (all providers are in one combobox)
  modalities?: string[];  // only for openrouter-chat: ["image","text"] or ["image"]
  imageConfig?: Record<string, any>;  // extra body fields for specific models (e.g. riverflow font_inputs)
  sizes?: string[];  // available sizes like "1:1-512x512", "16:9-1792x1024"
  defaultSize?: string;  // default selected size (e.g. "512x512")
  qualities?: string[];  // available qualities like ["low", "high"]
  defaultQuality?: string;  // default quality (e.g. "low")
};

// EVERY configured provider contributes its models to ONE combobox; AI_PROVIDER / DEFAULT_* only choose the preselected item.
type ProviderConnection = { name: string; apiKey: string; baseUrl: string; title: string; openrouter: boolean };

// GENERIC OVERRIDES: API_KEY is the key ANY provider accepts when its own variable is empty; API_URI replaces the endpoint globally
// (the UI text field sends the same override per request). Empty => the provider's well-known URI.
function apiUriOverride(raw?: string | null): string | undefined {
  const chosen = raw != null ? String(raw).trim() : "";
  if (chosen !== "") return chosen;
  const fromEnv = (process.env.API_URI || "").trim();
  return fromEnv !== "" ? fromEnv : undefined;
}

function connections(): Record<string, ProviderConnection> {
  return {
    openai: {
      name: "openai",
      apiKey: process.env.OPENAI_API_KEY || process.env.API_KEY || "",
      baseUrl: "https://api.openai.com/v1",
      title: "Image Generator",
      openrouter: false,
    },
    openrouter: {
      name: "openrouter",
      apiKey: process.env.OPENROUTER_API_KEY || process.env.API_KEY || "",
      baseUrl: process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
      title: "Image Generator",
      openrouter: true,
    },
    maswerk: {
      name: "maswerk",
      apiKey: process.env.MASWERK_API_KEY || process.env.API_KEY || "",
      baseUrl: process.env.MASWERK_BASE_URL || "http://127.0.0.1:5054/v1",
      title: "Image Generator (maswerk)",
      openrouter: false,
    },
  };
}

const CONNS = connections();
function connectionFor(provider?: string, uriOverride?: string): ProviderConnection {
  const known = CONNS[provider || "openai"] || CONNS.openai;
  const override = apiUriOverride(uriOverride);
  return override ? { ...known, baseUrl: override } : known;
}
function missingKey(provider?: string): string | null {
  const name = provider || "openai";
  const conn = connectionFor(name);
  if ((name === "openai" || name === "openrouter") && !conn.apiKey) {
    return (name === "openai" ? "OPENAI_API_KEY" : "OPENROUTER_API_KEY") + " (or API_KEY) not set";
  }
  return null;
}

function getConfig(): ProviderConfig {
  const openaiModels: ImageModelConfig[] = [
    { id: "gpt-image-2.6-sunburst", label: "GPT-Image-2.6 Sunburst (OpenAI)", model: "gpt-image-2.6-sunburst", apiType: "openai-images", provider: "openai", sizes: ["1:1-1024x1024", "16:9-1536x1024", "9:16-1024x1536", "1:1-2048x2048", "16:9-2048x1152"], defaultSize: "1:1-1024x1024", qualities: ["low", "medium", "high"], defaultQuality: "low" },
  ];
  const openrouterModels: ImageModelConfig[] = [
    { id: "or-gpt-image-2",   label: "GPT-5.4 Image 2 (OpenRouter)", model: "openai/gpt-5.4-image-2", apiType: "openrouter-chat", provider: "openrouter", modalities: ["image", "text"], sizes: ["1:1-1024x1024", "16:9-1536x1024", "9:16-1024x1536", "1:1-2048x2048", "16:9-2048x1152"], defaultSize: "1:1-1024x1024", qualities: ["low", "medium", "high"], defaultQuality: "low" },
    { id: "seedream-4.5",     label: "Seedream 4.5 (OpenRouter)", model: "bytedance-seed/seedream-4.5", apiType: "openrouter-chat", provider: "openrouter", modalities: ["image"], sizes: ["1:1-512x512", "1:1-1024x1024"], defaultSize: "1:1-512x512", qualities: ["low", "medium", "high"], defaultQuality: "low" },
    { id: "gemini-3-pro-image", label: "Nano Banana Pro (OpenRouter)", model: "google/gemini-3-pro-image-preview", apiType: "openrouter-chat", provider: "openrouter", modalities: ["image", "text"], sizes: ["1:1-1024x1024", "16:9-1536x1024", "9:16-1024x1536", "1:1-2048x2048", "16:9-2048x1152"], defaultSize: "1:1-1024x1024", qualities: ["low", "medium", "high"], defaultQuality: "low" },
    { id: "recraft-v4.1-pro", label: "Recraft v4.1 Pro (OpenRouter)", model: "recraft/recraft-v4.1-pro", apiType: "openrouter-chat", provider: "openrouter", modalities: ["image"], sizes: ["1:1-512x512", "1:1-1024x1024"], defaultSize: "1:1-512x512", qualities: ["low", "medium", "high"], defaultQuality: "low" },
    { id: "flux-2-max",       label: "Flux 2 Max (OpenRouter)", model: "black-forest-labs/flux.2-max", apiType: "openrouter-chat", provider: "openrouter", modalities: ["image"], sizes: ["1:1-512x512", "1:1-1024x1024"], defaultSize: "1:1-512x512", qualities: ["low", "medium", "high"], defaultQuality: "low" },
    { id: "riverflow-v2-pro", label: "Riverflow v2 Pro (OpenRouter)", model: "sourceful/riverflow-v2-pro", apiType: "openrouter-chat", provider: "openrouter", modalities: ["image"], sizes: ["1:1-512x512", "1:1-1024x1024"], defaultSize: "1:1-512x512", qualities: ["low", "medium", "high"], defaultQuality: "low" },
    { id: "grok-imagine",     label: "Grok Imagine (OpenRouter)", model: "x-ai/grok-imagine-image-quality", apiType: "openrouter-chat", provider: "openrouter", modalities: ["image"], sizes: ["1:1-512x512", "1:1-1024x1024"], defaultSize: "1:1-512x512", qualities: ["low", "medium", "high"], defaultQuality: "low" },
  ];
  const maswerkModels: ImageModelConfig[] = [
    { id: "minimax-h3-image", label: "MiniMax H3 Image (maswerk)", model: "minimax-h3-image", apiType: "maswerk-images", provider: "maswerk",
      // MiniMax-H3-Image: working range ~4-20 MP, best ~16 MP (4096x4096); sizes multiples of 32; 2048x2048 is the first usable canvas.
      sizes: [
        "1:1-2048x2048", "4:3-2400x1792", "3:4-1792x2400", "16:9-2720x1536", "9:16-1536x2720", "3:2-2528x1696", "2:3-1696x2528",
        "1:1-3072x3072", "4:3-4096x3072", "3:4-3072x4096", "16:9-4096x2304", "9:16-2304x4096",
        "1:1-4096x4096",
      ],
      defaultSize: "1:1-2048x2048", qualities: ["low"], defaultQuality: "low" },
    { id: "qwen-image-2.1", label: "Qwen Image 2.1 (maswerk)", model: "qwen-image-2.1", apiType: "maswerk-images", provider: "maswerk",
      sizes: [
        "1:1-512x512", "4:3-512x384", "3:4-384x512", "3:2-576x384", "2:3-384x576", "16:9-512x288", "9:16-288x512",
        "1:1-768x768", "4:3-768x576", "3:4-576x768", "3:2-768x512", "2:3-512x768", "16:9-768x432", "9:16-432x768",
        "1:1-1024x1024", "4:3-1024x768", "3:4-768x1024", "3:2-1024x672", "2:3-672x1024", "16:9-1024x576", "9:16-576x1024",
        "1:1-1536x1536", "4:3-1536x1152", "3:4-1152x1536", "3:2-1536x1024", "2:3-1024x1536", "16:9-1536x864", "9:16-864x1536",
        "1:1-2048x2048", "4:3-2400x1792", "3:4-1792x2400", "3:2-2528x1696", "2:3-1696x2528", "16:9-2752x1536", "9:16-1536x2752",
      ],
      defaultSize: "1:1-1024x1024", qualities: ["low"], defaultQuality: "low" },
    { id: "flux2-dev", label: "FLUX.2 dev (maswerk)", model: "flux2-dev", apiType: "maswerk-images", provider: "maswerk",
      sizes: [
        "1:1-512x512", "4:3-512x384", "3:4-384x512",
        "1:1-1024x1024", "4:3-1024x768", "3:4-768x1024", "16:9-1024x576", "9:16-576x1024",
        "1:1-1536x1536", "4:3-1536x1152", "3:4-1152x1536", "16:9-1536x864", "9:16-864x1536",
        "1:1-2048x2048", "4:3-2048x1536", "3:4-1536x2048", "16:9-2048x1152", "9:16-1152x2048",
      ],
      defaultSize: "1:1-1024x1024", qualities: ["low"], defaultQuality: "low" },
    { id: "krea2-turbo", label: "Krea 2 Turbo (maswerk)", model: "krea2-turbo", apiType: "maswerk-images", provider: "maswerk",
      sizes: [
        "1:1-512x512", "4:3-512x384", "3:4-384x512",
        "1:1-1024x1024", "4:3-1024x768", "3:4-768x1024", "16:9-1024x576", "9:16-576x1024",
        "1:1-1536x1536", "4:3-1536x1152", "3:4-1152x1536", "16:9-1536x864", "9:16-864x1536",
        "1:1-2048x2048", "4:3-2048x1536", "3:4-1536x2048", "16:9-2048x1152", "9:16-1152x2048",
      ],
      defaultSize: "1:1-1024x1024", qualities: ["low"], defaultQuality: "low" },
  ];
  const dv = process.env.DEEPSEEK_VISION_MODEL || "deepseek-flash";
  const deepseekBase = process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1";
  const deepseekKey = process.env.DEEPSEEK_API_KEY || process.env.API_KEY || "";
  const qwen4Base = process.env.QWEN4_BASE_URL || "http://127.0.0.1:8010/v1";
  const qwen4Model = process.env.QWEN4_MODEL || "qwen4-35b-abliterated";
  return {
    apiKey: connectionFor(PROVIDER).apiKey,
    baseUrl: connectionFor(PROVIDER).baseUrl,
    describeModel: dv,
    visionBaseUrl: deepseekBase,
    visionApiKey: deepseekKey,
    visionModel: dv,
    describeModels: [
      { id: qwen4Model, label: "Qwen4 35B (" + qwen4Model + ")", baseUrl: qwen4Base, apiKey: process.env.QWEN4_API_KEY || process.env.API_KEY || "", model: qwen4Model, provider: "maswerk" },
      { id: dv, label: "DeepSeek vision (" + dv + ")", baseUrl: deepseekBase, apiKey: deepseekKey, model: dv, provider: "maswerk" },
      { id: "gpt-6-luna", label: "GPT-6 Luna (OpenAI)", baseUrl: CONNS.openai.baseUrl, apiKey: CONNS.openai.apiKey, model: "gpt-6-luna", provider: "openai" },
      { id: "openai/gpt-6-luna", label: "GPT-6 Luna (OpenRouter)", baseUrl: CONNS.openrouter.baseUrl, apiKey: CONNS.openrouter.apiKey, model: "openai/gpt-6-luna", provider: "openrouter" },
    ],
    defaultImageModel: envDefault(PROVIDER, "IMAGE_MODEL"),
    defaultDescribeModel: envDefault(PROVIDER, "DESCRIBE_MODEL"),
    title: "Image Generator",
    // maswerk first, then OpenAI, then OpenRouter; the default is still AI_PROVIDER's model (or DEFAULT_IMAGE_MODEL)
    availableModels: [...maswerkModels, ...openaiModels, ...openrouterModels],
  };
}

const CFG = getConfig();

// Preselected image model: DEFAULT_IMAGE_MODEL (or provider-scoped), else the active provider's first model, else the catalogue's first.
const PROVIDER_DEFAULT_IMAGE: Record<string, string> = { maswerk: "minimax-h3-image", openai: "gpt-image-2.6-sunburst", openrouter: "or-gpt-image-2" };

function resolveModel(modelId: string | null): ImageModelConfig {
  if (modelId) {
    const found = CFG.availableModels.find(m => m.id === modelId);
    if (found) return found;
  }
  if (CFG.defaultImageModel) {
    const preferred = CFG.availableModels.find(m => m.id === CFG.defaultImageModel);
    if (preferred) return preferred;
  }
  const providerDefault = PROVIDER_DEFAULT_IMAGE[PROVIDER];
  if (providerDefault) {
    const preferred = CFG.availableModels.find(m => m.id === providerDefault);
    if (preferred) return preferred;
  }
  return CFG.availableModels[0];
}

function defaultImageModelId(): string {
  return resolveModel(null).id;
}

function defaultDescribeModelId(): string {
  const wanted = CFG.defaultDescribeModel;
  if (wanted) {
    const found = describeModels().find((m) => m.id === wanted);
    if (found) return found.id;
  }
  const byProvider = describeModels().find((m) => m.provider === PROVIDER);
  if (byProvider) return byProvider.id;
  return describeModels()[0].id;
}

// ----- Helpers -----
function makeHeaders(extra: Record<string, string> = {}, provider?: string): Record<string, string> {
  const conn = connectionFor(provider);
  const headers: Record<string, string> = { ...extra };
  if (conn.apiKey) {
    headers.Authorization = `Bearer ${conn.apiKey}`;
  }
  if (conn.openrouter) {
    headers["HTTP-Referer"] = "http://localhost:3000";
    headers["X-Title"] = conn.title;
  }
  return headers;
}

// Headers for the vision (describe/translate) endpoint; the provider's own endpoint when no separate vision one is configured.
function makeVisionHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const key = CFG.visionApiKey !== undefined ? CFG.visionApiKey : CFG.apiKey;
  const headers: Record<string, string> = { ...extra };
  if (key) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

function visionBaseUrl(): string {
  return CFG.visionBaseUrl || CFG.baseUrl;
}

function visionModel(): string {
  return CFG.visionModel || CFG.describeModel;
}

function describeModels(): DescribeModelOption[] {
  if (CFG.describeModels && CFG.describeModels.length > 0) {
    return CFG.describeModels;
  }
  return [{ id: visionModel(), label: visionModel(), baseUrl: visionBaseUrl(), apiKey: CFG.visionApiKey, model: visionModel() }];
}

// What the UI may see: ids and labels, NEVER apiKey.
function publicDescribeModels(): { id: string; label: string }[] {
  return describeModels().map((m) => ({ id: m.id, label: m.label }));
}

// An omitted model means the provider's default; an unknown one is null, so the route can answer 400 naming the known ids.
function resolveDescribeModel(raw: any): DescribeModelOption | null {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    const wanted = CFG.defaultDescribeModel;
    if (wanted) {
      const preferred = describeModels().find((m) => m.id === wanted);
      if (preferred) return preferred;
    }
    const byProvider = describeModels().find((m) => m.provider === PROVIDER);
    if (byProvider) return byProvider;
    return describeModels()[0];
  }
  const wanted = String(raw).trim();
  const found = describeModels().find((m) => m.id === wanted);
  return found || null;
}

function describeEndpoint(option: DescribeModelOption, uriOverride?: string): { baseUrl: string; apiKey: string; model: string } {
  const key = option.apiKey !== undefined ? option.apiKey : (CFG.visionApiKey !== undefined ? CFG.visionApiKey : CFG.apiKey);
  const override = apiUriOverride(uriOverride);
  return {
    baseUrl: override || option.baseUrl || visionBaseUrl(),
    apiKey: key || "",
    model: option.model || option.id,
  };
}

function describeHeadersFor(apiKey: string, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function visionKeyProblem(option: DescribeModelOption): string | null {
  const ep = describeEndpoint(option);
  if (!ep.apiKey) {
    if (/api\.openai\.com/.test(ep.baseUrl)) return "OPENAI_API_KEY not set";
    if (/openrouter\.ai/.test(ep.baseUrl)) return "OPENROUTER_API_KEY not set";
    if (/deepseek\.com/.test(ep.baseUrl)) return "DEEPSEEK_API_KEY not set";
  }
  return null;
}

// Convert File to base64 data URI
async function fileToDataUri(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const b64 = Buffer.from(buf).toString("base64");
  return `data:${file.type};base64,${b64}`;
}

// ----- Provider: Describe an image (vision) -----
async function describeImage(imageFile: File, language: string = "English", option?: DescribeModelOption, apiUri?: string): Promise<{ name: string; description: string }> {
  const chosen = option || describeModels()[0];
  const endpoint = describeEndpoint(chosen, apiUri);
  const dataUri = await fileToDataUri(imageFile);

  const sysPrompt = `Describe this image in two short sentences in ${language}. Give it a short name (3 words) that best fits what it is. Return JSON: {"name":"...","description":"..."}`;

  const descRes = await fetch(`${endpoint.baseUrl}/chat/completions`, {
    method: "POST",
    headers: describeHeadersFor(endpoint.apiKey, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      model: endpoint.model,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: sysPrompt },
            { type: "image_url", image_url: { url: dataUri } },
          ],
        },
      ],
      response_format: { type: "json_object" },
    }),
  });

  if (!descRes.ok) {
    const errBody = await descRes.text();
    throw new Error(`Describe API error: ${errBody}`);
  }

  const descData = await descRes.json() as any;
  let name = "Unknown";
  let description = "(failed to describe)";
  try {
    const parsed = JSON.parse(descData.choices?.[0]?.message?.content || "{}");
    name = parsed.name || name;
    description = parsed.description || description;
  } catch (_) {}

  return { name, description };
}

// ----- Provider: Generate image -----
async function generateImage(
  prompt: string,
  images: File[],
  modelConfig: ImageModelConfig,
  size: string = "512x512",
  quality: string = "low",
  apiUri?: string
): Promise<string> {
  if (modelConfig.apiType === "openai-images") {
    return generateImageOpenAI(prompt, images, modelConfig.model, size, quality, modelConfig.provider || "openai", apiUri);
  }
  if (modelConfig.apiType === "maswerk-images") {
    return generateImageMaswerk(prompt, images, modelConfig.model, size, modelConfig.provider || "maswerk", apiUri);
  }
  // openrouter-chat
  return generateImageOpenRouter(prompt, images, modelConfig.model, modelConfig.modalities, modelConfig.imageConfig, size, quality, modelConfig.provider || "openrouter", apiUri);
}

async function generateImageOpenAI(
  prompt: string,
  images: File[],
  model: string,
  size: string = "512x512",
  quality: string = "low",
  provider: string = "openai",
  apiUri?: string
): Promise<string> {
  const conn = connectionFor(provider, apiUri);
  let openaiRes: Response;

  // Extract WIDTHxHEIGHT from labels like "1:1-1024x1024"
  const dims = size.includes("-") ? size.split("-").pop() || size : size;

  if (images.length === 0) {
    openaiRes = await fetch(`${conn.baseUrl}/images/generations`, {
      method: "POST",
      headers: {"Content-Type": "application/json", ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}), ...(conn.openrouter ? { "HTTP-Referer": "http://localhost:3000", "X-Title": conn.title } : {})},
      body: JSON.stringify({
        model,
        prompt,
        n: 1,
        size: dims,
        quality,
      }),
    });
  } else {
    const form = new FormData();
    for (const f of images) form.append("image[]", f);
    form.append("prompt", prompt);
    form.append("model", model);

    openaiRes = await fetch(`${conn.baseUrl}/images/edits`, {
      method: "POST",
      headers: {Accept: "application/json", ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}), ...(conn.openrouter ? { "HTTP-Referer": "http://localhost:3000", "X-Title": conn.title } : {})},
      body: form,
    });
  }

  if (!openaiRes.ok) {
    const errBody = await openaiRes.text().catch(() => "(failed to read)");
    throw new Error(`API error: ${errBody}`);
  }

  const openaiData = await openaiRes.json() as any;
  const b64 = openaiData.data?.[0]?.b64_json;

  if (!b64) {
    throw new Error("No image in API response");
  }

  return `data:image/png;base64,${b64}`;
}

async function generateImageMaswerk(
  prompt: string,
  images: File[],
  model: string,
  size: string = "1024x1024",
  provider: string = "maswerk",
  apiUri?: string
): Promise<string> {
  const conn = connectionFor(provider, apiUri);
  // Extract WIDTHxHEIGHT from labels like "1:1-1024x1024"
  const dims = size.includes("-") ? size.split("-").pop() || size : size;

  // Reference images turn the call into an edit (Qwen-Image-2.1 accepts up to 10 references, in order); no references = text-to-image.
  const payload: Record<string, any> = {
    model,
    prompt,
    size: dims,
    n: 1,
    response_format: "b64_json",
  };
  let endpoint = "/images/generations";
  if (images.length > 0) {
    const references: string[] = [];
    for (const f of images) {
      const buf = await f.arrayBuffer();
      const b64 = Buffer.from(buf).toString("base64");
      references.push(`data:${f.type || "image/png"};base64,${b64}`);
    }
    payload.images = references;
    endpoint = "/images/edits";
  }

  const res = await fetch(`${conn.baseUrl}${endpoint}`, {
    method: "POST",
    headers: {"Content-Type": "application/json", ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}), ...(conn.openrouter ? { "HTTP-Referer": "http://localhost:3000", "X-Title": conn.title } : {})},
    body: JSON.stringify(payload),
    // A big edit on the model tier may take many minutes (2048² edit measured 314 s on cristal); wait up to 45 minutes instead of Bun's 300 s default.
    signal: AbortSignal.timeout(45 * 60 * 1000),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "(failed to read)");
    throw new Error(`API error: ${errBody}`);
  }

  const data = await res.json() as any;
  const b64 = data.data?.[0]?.b64_json;
  if (!b64) {
    throw new Error("No image in API response");
  }
  return `data:image/png;base64,${b64}`;
}

async function generateImageOpenRouter(
  prompt: string,
  images: File[],
  model: string,
  modalities?: string[],
  imageConfig?: Record<string, any>,
  size: string = "512x512",
  quality: string = "low",
  provider: string = "openrouter",
  apiUri?: string
): Promise<string> {
  const conn = connectionFor(provider, apiUri);
  const messages: any[] = [];

  if (images.length > 0) {
    const parts: any[] = [];

    parts.push({
      type: "text",
      text: prompt,
    });

    for (const f of images) {
      const buf = await f.arrayBuffer();
      const b64 = Buffer.from(buf).toString("base64");
      parts.push({
        type: "image_url",
        image_url: { url: `data:${f.type};base64,${b64}` },
      });
    }

    messages.push({ role: "user", content: parts });
  } else {
    messages.push({ role: "user", content: prompt });
  }

  // Extract WIDTHxHEIGHT from labels like "1:1-1024x1024"
  const dims = size.includes("-") ? size.split("-").pop() || size : size;

  const body: Record<string, any> = {
    model,
    messages,
    modalities: modalities || ["image", "text"],
    size: dims,
    quality,
  };

  if (imageConfig) {
    body.image_config = imageConfig;
  }

  const res = await fetch(`${conn.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {"Content-Type": "application/json", ...(conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {}), ...(conn.openrouter ? { "HTTP-Referer": "http://localhost:3000", "X-Title": conn.title } : {})},
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "(failed to read)");
    throw new Error(`API error: ${errBody}`);
  }

  const data = await res.json() as any;
  const imagesList = data.choices?.[0]?.message?.images;

  if (!imagesList || imagesList.length === 0) {
    throw new Error("No image in API response");
  }

  return imagesList[0].image_url.url;
}

// ===============================================================
// HTML frontend
// ===============================================================

const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Image Generator</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #0f0f13;
    color: #e0e0e0;
    min-height: 100vh;
    padding: 2rem;
    display: flex;
    justify-content: center;
  }

  /* Two-column grid */
  .container {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 1.5rem;
    max-width: 1100px;
    width: 100%;
    align-items: start;
  }
  @media (max-width: 768px) {
    .container { grid-template-columns: 1fr; }
    body { padding: 1rem; }
  }

  /* Header row: title + model select */
  .header-row {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    gap: 1rem;
    flex-wrap: wrap;
  }
  .header-row h1 {
    font-size: 1.6rem;
    font-weight: 600;
    color: #f0f0f0;
    margin: 0;
  }
  .header-row select {
    background: #1a1a24;
    color: #e0e0e0;
    border: 1px solid #2a2a3a;
    border-radius: 8px;
    padding: 0.4rem 0.7rem;
    font-size: 0.85rem;
    font-family: inherit;
    cursor: pointer;
    outline: none;
    transition: border-color 0.2s;
  }
  .header-row select:focus { border-color: #6c8cff; }
  .header-row select option { background: #1a1a24; color: #e0e0e0; }
  .hdr-label { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.78rem; color: #9aa0b0; }
  #apiUriInput {
    background: #1a1a24; color: #e0e0e0; border: 1px solid #2a2a3a; border-radius: 8px;
    padding: 0.4rem 0.7rem; font-size: 0.8rem; font-family: inherit; outline: none; width: 250px;
  }
  #apiUriInput:focus { border-color: #6c8cff; }

  /* Language input + translate */
  #langInput {
    background: #1a1a24; color: #e0e0e0; border: 1px solid #2a2a3a; border-radius: 8px;
    padding: 0.4rem 0.7rem; font-size: 0.85rem; font-family: inherit;
    outline: none; width: 100px; transition: border-color 0.2s;
  }
  #langInput:focus { border-color: #6c8cff; }
  #translateBtn { background: #3a5a2a; color: #cfc; padding: 0.4rem 0.8rem; font-size: 0.8rem; }
  #translateBtn:hover { background: #4a7a3a; }
  #helpIcon {
    display: inline-flex; align-items: center; justify-content: center;
    width: 22px; height: 22px; border-radius: 50%;
    background: #2a2a3a; color: #888; font-size: 0.8rem; font-weight: 700;
    cursor: help; transition: background 0.2s;
  }
  #helpIcon:hover { background: #3a3a4a; color: #ccc; }

  #sizeSelect {
    background: #1a1a24; color: #e0e0e0; border: 1px solid #2a2a3a; border-radius: 8px;
    padding: 0.4rem 0.7rem; font-size: 0.85rem; font-family: inherit; cursor: pointer;
    outline: none; transition: border-color 0.2s;
  }
  #sizeSelect:focus { border-color: #6c8cff; }
  #sizeSelect option { background: #1a1a24; color: #e0e0e0; }

  #qualitySelect {
    background: #1a1a24; color: #e0e0e0; border: 1px solid #2a2a3a; border-radius: 8px;
    padding: 0.4rem 0.7rem; font-size: 0.85rem; font-family: inherit; cursor: pointer;
    outline: none; transition: border-color 0.2s;
  }
  #qualitySelect:focus { border-color: #6c8cff; }
  #qualitySelect option { background: #1a1a24; color: #e0e0e0; }

  /* Left panel */
  #leftPanel { display: flex; flex-direction: column; gap: 0.75rem; }

  /* Right panel */
  #rightPanel { display: flex; flex-direction: column; gap: 0.75rem; }

  /* Prompt textarea */
  #promptInput {
    width: 100%; padding: 0.7rem 0.9rem; border-radius: 8px; border: 1px solid #2a2a3a;
    background: #1a1a24; color: #e0e0e0; font-size: 0.95rem; outline: none;
    resize: vertical; font-family: inherit; line-height: 1.4;
    transition: border-color 0.2s;
  }
  #promptInput:focus { border-color: #6c8cff; }
  #promptInput::placeholder { color: #555; }

  /* Button row */
  .button-row { display: flex; gap: 0.5rem; flex-wrap: wrap; }
  button {
    padding: 0.5rem 1rem; border: none; border-radius: 8px;
    font-size: 0.9rem; font-weight: 500; cursor: pointer;
    transition: background 0.2s, opacity 0.2s;
  }
  #sendBtn { background: #4a6cf7; color: #fff; flex: 1; min-width: 60px; }
  #sendBtn:hover { background: #5a7cff; }
  #sendBtn:disabled { opacity: 0.4; cursor: default; }
  #newBtn, #saveBtn, #copyBtn { background: #2a2a3a; color: #ccc; }
  #newBtn:hover, #saveBtn:hover, #copyBtn:hover { background: #3a3a4a; }

  /* Output image */
  #output { display: none; }
  #output.show { display: block; }
  #output img { max-width: 100%; border-radius: 12px; box-shadow: 0 4px 24px rgba(0,0,0,0.4); }

  /* Drop zone */
  #dropZone {
    border: 2px dashed #3a3a4a; border-radius: 10px; padding: 1rem 0.8rem;
    text-align: center; cursor: pointer; transition: border-color 0.2s, background 0.2s;
    background: #1a1a24;
  }
  #dropZone.drag-over { border-color: #6c8cff; background: #1e2240; }
  #dropZone p { color: #888; font-size: 0.85rem; }
  #dropZone .icon { font-size: 1.5rem; display: block; margin-bottom: 0.2rem; }

  /* Cards — stacked vertically */
  .file-card {
    display: flex; gap: 0.6rem; align-items: flex-start;
    background: #1a1a24; border: 1px solid #2a2a3a; border-radius: 10px;
    padding: 0.6rem; position: relative;
  }
  .file-card .thumb { width: 56px; height: 56px; object-fit: cover; border-radius: 6px; flex-shrink: 0; }
  .file-card .info { flex: 1; min-width: 0; }
  .file-card .name { font-size: 0.85rem; font-weight: 600; color: #ddd; margin-bottom: 0.15rem; outline: none; cursor: text; }
  .file-card .desc { font-size: 0.76rem; color: #888; margin-bottom: 0.2rem; outline: none; cursor: text; }
  .file-card .desc:empty::before { content: 'Click to edit description'; color: #555; }
  .status-badge { font-size: 0.7rem; color: #888; padding: 0.15rem 0.4rem; border-radius: 4px; display: inline-block; background: #2a2a3a; }
  .status-badge.done { background: #1a4a2a; color: #8f8; }
  .status-badge.failed { background: #4a1a1a; color: #f88; }
  .remove-btn {
    position: absolute; top: 4px; right: 4px;
    background: #4a1a1a; color: #f88; border: none; border-radius: 4px;
    font-size: 0.75rem; padding: 0.15rem 0.4rem; cursor: pointer; display: none;
  }
  .file-card:hover .remove-btn { display: block; }

  /* Prompt preview */
  #promptPreview { display: none; }
  #promptPreview.show { display: block; background: #1a1a24; border: 1px solid #2a2a3a; border-radius: 8px; padding: 0.6rem; max-height: 200px; overflow-y: auto; }
  .preview-label { font-size: 0.75rem; color: #6c8cff; margin-bottom: 0.3rem; font-weight: 500; }
  #promptPreviewContent { font-size: 0.78rem; color: #aaa; white-space: pre-wrap; word-break: break-word; }

  /* Status */
  #status { font-size: 0.85rem; min-height: 1.2em; padding: 0.2rem 0; }
  #status.error { color: #f88; }

  /* Session buttons */
  .session-buttons { display: flex; gap: 0.5rem; }
  .session-buttons button { flex: 1; background: #2a2a3a; color: #ccc; font-size: 0.8rem; padding: 0.4rem 0.5rem; }
  .session-buttons button:hover { background: #3a3a4a; }

  /* Spinner */
  .spinner {
    display: inline-block; width: 14px; height: 14px;
    border: 2px solid #444; border-top-color: #6c8cff; border-radius: 50%;
    animation: spin 0.7s linear infinite; vertical-align: middle; margin-right: 5px;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  #filePicker { display: none; }
  #loadSessionInput { display: none; }
</style>
</head>
<body>
<div class="container">

  <div class="header-row">
    <h1>Image Generator</h1>
    <label class="hdr-label" title="Model that renders the image">Image model <select id="modelSelect"></select></label>
    <label class="hdr-label" title="Model that describes uploaded images and translates the prompt">Describe model <select id="describeModelSelect"></select></label>
    <input id="apiUriInput" type="text" placeholder="API URI (optional; empty = provider URI)" title="Override the API base URI for this request; API_URI env sets the default. Known provider URIs are used when empty.">
    <button id="translateBtn">Translate</button>
    <input list="langList" id="langInput" value="English" placeholder="Language...">
    <datalist id="langList">
      <option value="English">
      <option value="Polish">
    </datalist>
    <span id="helpIcon" title="Prompt will be translated to the target language before sending to the image model. Text inside double quotes &quot;...&quot; will NOT be translated — those are image references.">?</span>
    <select id="sizeSelect"></select>
    <select id="qualitySelect"></select>
  </div>

  <div id="leftPanel">
    <textarea id="promptInput" rows="5" placeholder="Describe the image you want to generate..."></textarea>
    <div class="button-row">
      <button id="saveBtn">Save</button>
      <button id="copyBtn">Copy</button>
      <button id="sendBtn">Send</button>
      <button id="newBtn">New</button>
    </div>
    <div id="output">
      <img id="outputImg" alt="Generated image">
    </div>
  </div>

  <div id="rightPanel">
    <div id="dropZone">
      <span class="icon">&#128247;</span>
      <p>Drop images here or click to browse</p>
    </div>
    <input type="file" id="filePicker" multiple accept="image/*">

    <div id="cardRow"></div>

    <div id="promptPreview">
      <div class="preview-label">Full prompt to be sent:</div>
      <pre id="promptPreviewContent"></pre>
    </div>

    <div class="session-buttons">
      <button id="saveSessionBtn">Save Session</button>
      <button id="loadSessionBtn">Load Session</button>
      <input type="file" id="loadSessionInput" accept=".json">
    </div>

    <div id="status"></div>
  </div>
</div>

<script>
(function() {
  var MODELS = [];
  var DEFAULTS = { imageModel: null, describeModel: null, apiUri: "" };
  var files = [];
  var nextId = 0;

  // DOM refs
  var dropZone    = document.getElementById('dropZone');
  var filePicker  = document.getElementById('filePicker');
  var cardRow     = document.getElementById('cardRow');
  var promptInput = document.getElementById('promptInput');
  var sendBtn     = document.getElementById('sendBtn');
  var modelSelect = document.getElementById('modelSelect');
  var describeModelSelect = document.getElementById('describeModelSelect');
  var apiUriInput = document.getElementById('apiUriInput');
  var newBtn      = document.getElementById('newBtn');
  var statusEl    = document.getElementById('status');
  var outputDiv   = document.getElementById('output');
  var outputImg   = document.getElementById('outputImg');
  var saveBtn     = document.getElementById('saveBtn');
  var copyBtn     = document.getElementById('copyBtn');
  var saveSessionBtn = document.getElementById('saveSessionBtn');
  var loadSessionBtn = document.getElementById('loadSessionBtn');
  var loadSessionInput = document.getElementById('loadSessionInput');
  var previewDiv      = document.getElementById('promptPreview');
  var previewContent  = document.getElementById('promptPreviewContent');
  var translateBtn    = document.getElementById('translateBtn');
  var langInput       = document.getElementById('langInput');
  var sizeSelect      = document.getElementById('sizeSelect');
  var qualitySelect   = document.getElementById('qualitySelect');

  // Populate size + quality selects for current model
  function populateSizesAndQualities(modelId) {
    var model = MODELS.find(function(m) { return m.id === modelId; });
    if (!model) return;
    // Sizes
    sizeSelect.innerHTML = '';
    (model.sizes || ['1:1-1024x1024']).forEach(function(s) {
      var opt = document.createElement('option');
      opt.value = s;
      opt.textContent = s;
      if (s === (model.defaultSize || '1:1-1024x1024')) opt.selected = true;
      sizeSelect.appendChild(opt);
    });
    // Qualities
    qualitySelect.innerHTML = '';
    (model.qualities || ['low', 'high']).forEach(function(q) {
      var opt = document.createElement('option');
      opt.value = q;
      opt.textContent = q;
      if (q === (model.defaultQuality || 'low')) opt.selected = true;
      qualitySelect.appendChild(opt);
    });
  }
  // Fetch defaults first; both comboboxes wait for it so the preselected option is the env-configured default, not the first item.
  var defaultsReady = fetch('/defaults').then(function(r) { return r.json(); }).catch(function() { return DEFAULTS; });
  // Fetch models + defaults from backend, then build UI (env only sets which option is preselected)
  Promise.all([
    fetch('/models').then(function(r) { return r.json(); }),
    defaultsReady,
  ]).then(function(loaded) {
    var data = loaded[0];
    DEFAULTS = loaded[1] || DEFAULTS;
    if (apiUriInput && DEFAULTS.apiUri) apiUriInput.value = DEFAULTS.apiUri;
    MODELS = data;
    // Build model select
    modelSelect.innerHTML = '';
    MODELS.forEach(function(m, i) {
      var opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label;
      if ((DEFAULTS.imageModel && m.id === DEFAULTS.imageModel) || (!DEFAULTS.imageModel && i === 0)) opt.selected = true;
      modelSelect.appendChild(opt);
    });
    if (DEFAULTS.imageModel && MODELS.some(function(m) { return m.id === DEFAULTS.imageModel; })) {
      modelSelect.value = DEFAULTS.imageModel;
    }
    populateSizesAndQualities(modelSelect.value);
  }).catch(function(err) {
    setStatus('Failed to load models: ' + err.message, true);
  });
  // Re-populate on model change
  modelSelect.addEventListener('change', function() {
    populateSizesAndQualities(modelSelect.value);
  });

  // Describe/translate model combobox: choices come from /describe-models (provider's vision models).
  defaultsReady.then(function() { return fetch('/describe-models'); }).then(function(r) { return r.json(); }).then(function(list) {
    if (DEFAULTS.describeModel && list.some(function(m) { return m.id === DEFAULTS.describeModel; })) {
      describeModelSelect.dataset.default = DEFAULTS.describeModel;
    }
    describeModelSelect.innerHTML = '';
    list.forEach(function(m, i) {
      var opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label || m.id;
      if ((DEFAULTS.describeModel && m.id === DEFAULTS.describeModel) || (!DEFAULTS.describeModel && i === 0)) opt.selected = true;
      describeModelSelect.appendChild(opt);
    });
    if (DEFAULTS.describeModel && list.some(function(m) { return m.id === DEFAULTS.describeModel; })) {
      describeModelSelect.value = DEFAULTS.describeModel;
    }
  }).catch(function() {});

  function setStatus(msg, isError) {
    statusEl.textContent = msg;
    statusEl.className = isError ? 'error' : '';
  }

  function showLoading(msg) {
    statusEl.innerHTML = '<span class="spinner"></span>' + msg;
    statusEl.className = '';
  }

  // Build the injected prompt
  function buildInjectedPrompt(userPrompt, lang) {
    if (files.length === 0) return userPrompt;
    lang = lang || 'English';
    var descriptions = files.map(function(e) {
      return '- ' + (e.name || 'Unknown image') + ': ' + (e.description || '') + ' (file: ' + e.file.name + ')';
    }).join(String.fromCharCode(10));

    if (lang.toLowerCase() === 'english') {
      return 'I have uploaded multiple images. Here is what each contains:' + String.fromCharCode(10) + descriptions + String.fromCharCode(10) + String.fromCharCode(10) + 'Now, using these images as references, ' + userPrompt;
    }
    return 'Przesłałem wiele obrazków. Oto co każdy zawiera:' + String.fromCharCode(10) + descriptions + String.fromCharCode(10) + String.fromCharCode(10) + 'Teraz, używając tych obrazków jako odniesienia, ' + userPrompt;
  }

  // Update prompt preview
  function updatePreview() {
    var p = promptInput.value.trim() || 'Generate an image';
    var lang = document.getElementById('langInput').value || 'English';
    if (files.length > 0) {
      previewContent.textContent = buildInjectedPrompt(p, lang);
    } else {
      previewContent.textContent = p;
    }
    previewDiv.classList.add('show');
  }

  // Create a card element for a file entry
  function createCard(entry) {
    var card = document.createElement('div');
    card.className = 'file-card';
    card.dataset.id = entry.id;

    var img = document.createElement('img');
    img.className = 'thumb';
    img.src = URL.createObjectURL(entry.file);
    img.alt = entry.file.name;

    var info = document.createElement('div');
    info.className = 'info';

    var nameLine = document.createElement('div');
    nameLine.className = 'name';
    nameLine.textContent = '...';

    var descLine = document.createElement('div');
    descLine.className = 'desc';
    descLine.textContent = '';

    var badge = document.createElement('div');
    badge.className = 'status-badge';
    badge.innerHTML = '<span class="spinner"></span> Describing...';

    info.appendChild(nameLine);
    info.appendChild(descLine);
    info.appendChild(badge);
    card.appendChild(img);
    card.appendChild(info);

    // X remove button
    var removeBtn = document.createElement('button');
    removeBtn.className = 'remove-btn';
    removeBtn.textContent = 'X';
    removeBtn.addEventListener('click', function(e) {
      e.stopPropagation();
      removeEntry(entry.id);
    });
    card.appendChild(removeBtn);

    entry._nameLine = nameLine;
    entry._descLine = descLine;
    entry._badge = badge;
    entry._card = card;

    return card;
  }

  // Update a card with name + description
  function updateCard(entry) {
    entry._nameLine.textContent = entry.name || 'Unknown';
    entry._descLine.textContent = entry.description || '';
    entry._badge.className = 'status-badge done';
    entry._badge.textContent = 'Ready';
    makeEditable(entry);
    updatePreview();
  }

  // Mark card as failed
  function failCard(entry) {
    entry._nameLine.textContent = entry.name || 'Unknown';
    entry._descLine.textContent = entry.description || '(failed to describe)';
    entry._badge.className = 'status-badge failed';
    entry._badge.textContent = 'Failed';
    makeEditable(entry);
    updatePreview();
  }

  // Make name/description editable inline
  function makeEditable(entry) {
    entry._nameLine.contentEditable = true;
    entry._descLine.contentEditable = true;

    entry._nameLine.addEventListener('blur', function() {
      entry.name = this.textContent.trim() || 'Unknown';
      updatePreview();
    });
    entry._descLine.addEventListener('blur', function() {
      entry.description = this.textContent.trim() || '';
      updatePreview();
    });
    entry._nameLine.addEventListener('keydown', function(e) {
      if (e.key === 'Enter') { e.preventDefault(); this.blur(); }
    });
    entry._descLine.addEventListener('keydown', function(e) {
      if (e.key === 'Enter') { e.preventDefault(); this.blur(); }
    });
  }

  // Describe a single file via backend
  async function describeFile(entry) {
    var formData = new FormData();
    formData.append('image', entry.file);
    var lang = document.getElementById('langInput').value || 'English';
    formData.append('language', lang);
    if (describeModelSelect && describeModelSelect.value) {
      formData.append('model', describeModelSelect.value);
    }
    if (apiUriInput && apiUriInput.value.trim()) {
      formData.append('apiUri', apiUriInput.value.trim());
    }

    try {
      var res = await fetch('/describe', { method: 'POST', body: formData });
      if (!res.ok) throw new Error((await res.text().catch(function() { return ''; })) || ('HTTP ' + res.status));
      var data = await res.json();
      entry.name = data.name || 'Unknown';
      entry.description = data.description || '';
      entry.status = 'ready';
      updateCard(entry);
    } catch (err) {
      entry.name = 'Unknown';
      entry.description = '(failed to describe' + (err && err.message ? ': ' + err.message : '') + ')';
      entry.status = 'failed';
      failCard(entry);
    }
  }

  // Add files, create cards, fire descriptions
  async function addFiles(fileList) {
    var skipped = 0;
    var oversized = 0;
    var newEntries = [];

    for (var i = 0; i < fileList.length; i++) {
      var f = fileList[i];
      if (!f.type.startsWith('image/')) { skipped++; continue; }
      if (f.size > 20 * 1024 * 1024) { oversized++; continue; }
      var entry = { id: nextId++, file: f, name: '', description: '', status: 'describing' };
      files.push(entry);
      newEntries.push(entry);
      cardRow.appendChild(createCard(entry));
    }

    if (skipped > 0) {
      setStatus('Skipped ' + skipped + ' non-image file(s).', true);
      setTimeout(function() { if (!statusEl.className.includes('error')) setStatus(''); }, 3000);
    }
    if (oversized > 0) {
      setStatus('Skipped ' + oversized + ' file(s) over 20 MB limit.', true);
      setTimeout(function() { if (!statusEl.className.includes('error')) setStatus(''); }, 3000);
    }

    updatePreview();

    // Fire descriptions with concurrency cap of 3
    async function batchDescribe(entries, limit) {
      for (var i = 0; i < entries.length; i += limit) {
        var batch = entries.slice(i, i + limit);
        await Promise.allSettled(batch.map(function(e) { return describeFile(e); }));
      }
    }
    batchDescribe(newEntries, 3);
  }

  // Remove an entry
  function removeEntry(id) {
    for (var i = 0; i < files.length; i++) {
      if (files[i].id === id) {
        var card = files[i]._card;
        if (card) {
          var imgs = card.querySelectorAll('img');
          imgs.forEach(function(img) { URL.revokeObjectURL(img.src); });
          card.remove();
        }
        files.splice(i, 1);
        break;
      }
    }
    updatePreview();
  }

  function resetUI() {
    for (var i = 0; i < files.length; i++) {
      var entry = files[i];
      if (entry._card) {
        var imgs = entry._card.querySelectorAll('img');
        imgs.forEach(function(img) { URL.revokeObjectURL(img.src); });
      }
    }
    cardRow.innerHTML = '';
    files.length = 0;
    nextId = 0;
    promptInput.value = '';
    outputDiv.classList.remove('show');
    outputImg.src = '';
    dropZone.classList.remove('drag-over');
    updatePreview();
    setStatus('');
  }

  // Convert base64 data URL to a File object
  function dataUrlToFile(dataUrl, filename) {
    var parts = dataUrl.split(',');
    var b64 = parts[1];
    var meta = parts[0];
    var mime = meta.match(/:(.*?);/)[1];
    var byteStr = atob(b64);
    var arr = new Uint8Array(byteStr.length);
    for (var i = 0; i < byteStr.length; i++) arr[i] = byteStr.charCodeAt(i);
    return new File([arr], filename, { type: mime });
  }

  // File to base64 helper
  function fileToBase64(file) {
    return new Promise(function(resolve, reject) {
      var reader = new FileReader();
      reader.onload = function() { resolve(reader.result); };
      reader.onerror = function() { reject(reader.error); };
      reader.readAsDataURL(file);
    });
  }

  // Drop zone
  dropZone.addEventListener('click', function() { filePicker.click(); });
  dropZone.addEventListener('dragenter', function(e) { e.preventDefault(); dropZone.classList.add('drag-over'); });
  dropZone.addEventListener('dragover', function(e) { e.preventDefault(); dropZone.classList.add('drag-over'); });
  dropZone.addEventListener('dragleave', function() { dropZone.classList.remove('drag-over'); });
  dropZone.addEventListener('drop', function(e) {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.remove('drag-over');
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  });
  // BE FORGIVING ABOUT WHERE THE DROP LANDS: a file released a few pixels outside the dashed zone used to fall through to the browser
  // (which navigates away to the image). Any drop on the page is accepted, and dragover is cancelled everywhere so the browser never
  // treats the drag as navigation.
  document.addEventListener('dragover', function(e) { e.preventDefault(); });
  document.addEventListener('drop', function(e) {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      addFiles(e.dataTransfer.files);
    }
  });
  // Third way besides drop and the file picker: paste an image from the clipboard (Ctrl+V) - works where a sandboxed browser refuses OS drag&drop.
  document.addEventListener('paste', function(e) {
    var pasted = e.clipboardData && e.clipboardData.files;
    if (pasted && pasted.length) {
      e.preventDefault();
      addFiles(pasted);
    }
  });
  filePicker.addEventListener('change', function() {
    if (filePicker.files.length) addFiles(filePicker.files);
    filePicker.value = '';
  });

  // Live preview update as user types
  promptInput.addEventListener('input', updatePreview);

  // Re-describe every uploaded file (after a language or describe-model change)
  function redescribeAll() {
    for (var i = 0; i < files.length; i++) {
      var e = files[i];
      e.name = ''; e.description = ''; e.status = 'describing';
      if (e._badge) {
        e._badge.className = 'status-badge';
        e._badge.innerHTML = '<span class=\"spinner\"></span> Describing...';
      }
    }
    function batchDescribe(entries, limit) {
      for (var i = 0; i < entries.length; i += limit) {
        var batch = entries.slice(i, i + limit);
        Promise.allSettled(batch.map(function(e) { return describeFile(e); }));
      }
    }
    batchDescribe(files, 3);
  }

  // Language change → re-describe all files
  langInput.addEventListener('change', function() {
    updatePreview();
    redescribeAll();
  });
  // Describe-model change → re-describe all files with the newly chosen model
  if (describeModelSelect) {
    describeModelSelect.addEventListener('change', function() {
      redescribeAll();
    });
  }

  // Translate button
  translateBtn.addEventListener('click', async function() {
    var text = promptInput.value.trim();
    if (!text) { setStatus('Nothing to translate.', true); return; }
    var lang = langInput.value || 'English';
    translateBtn.disabled = true;
    showLoading('Translating to ' + lang + '...');
    try {
      var res = await fetch('/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: text, language: lang, model: describeModelSelect ? describeModelSelect.value : undefined, apiUri: apiUriInput ? (apiUriInput.value.trim() || undefined) : undefined }),
      });
      if (!res.ok) { throw new Error(await res.text()); }
      var data = await res.json();
      if (data.translated) { promptInput.value = data.translated; }
      setStatus('Translated to ' + lang + '.');
      updatePreview();
    } catch (err) {
      setStatus('Translate error: ' + err.message, true);
    } finally {
      translateBtn.disabled = false;
    }
  });

  // Send
  sendBtn.addEventListener('click', async function() {
    var userPrompt = promptInput.value.trim();
    if (!userPrompt && files.length === 0) {
      setStatus('Please enter a prompt or upload at least one image.', true);
      return;
    }
    userPrompt = userPrompt || 'Generate an image';
    var lang = document.getElementById('langInput').value || 'English';
    var fullPrompt = buildInjectedPrompt(userPrompt, lang);

    sendBtn.disabled = true;
    showLoading('Generating image...');

    var formData = new FormData();
    for (var i = 0; i < files.length; i++) formData.append('images', files[i].file);
    formData.append('prompt', fullPrompt);
    formData.append('model', modelSelect.value);
    if (apiUriInput && apiUriInput.value.trim()) {
      formData.append('apiUri', apiUriInput.value.trim());
    }
    formData.append('size', sizeSelect.value);
    formData.append('quality', qualitySelect.value);

    try {
      var res = await fetch('/generate', { method: 'POST', body: formData });
      if (!res.ok) {
        var err = await res.text();
        var short = err.length > 200 ? err.slice(0, 200) + '...' : err;
        throw new Error(short || 'Server error');
      }
      var data = await res.json();
      if (data.image) {
        outputImg.src = data.image;
        outputDiv.classList.add('show');
        setStatus('Done! Auto-describing generated image...');

        var genFile = dataUrlToFile(data.image, 'generated-' + nextId + '.png');
        var genEntry = { id: nextId++, file: genFile, name: '', description: '', status: 'describing' };
        files.push(genEntry);
        cardRow.appendChild(createCard(genEntry));
        describeFile(genEntry);
      } else {
        throw new Error('No image in response');
      }
    } catch (err) {
      if (err instanceof TypeError && err.message === 'Failed to fetch') {
        setStatus('Network error - is the server running?', true);
      } else {
        setStatus('Error: ' + err.message, true);
      }
    } finally {
      sendBtn.disabled = false;
    }
  });

  // Save
  saveBtn.addEventListener('click', function() {
    var link = document.createElement('a');
    link.href = outputImg.src;
    link.download = 'generated-image-' + Date.now() + '.png';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setStatus('Image saved!');
    setTimeout(function() { if (!statusEl.className.includes('error')) setStatus(''); }, 2000);
  });

  // Copy
  copyBtn.addEventListener('click', async function() {
    try {
      var response = await fetch(outputImg.src);
      var blob = await response.blob();
      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
      setStatus('Image copied to clipboard!');
      setTimeout(function() { if (!statusEl.className.includes('error')) setStatus(''); }, 2000);
    } catch (err) {
      setStatus('Failed to copy image: ' + err.message, true);
    }
  });

  // Save session
  saveSessionBtn.addEventListener('click', async function() {
    if (files.length === 0 && !promptInput.value.trim()) {
      setStatus('Nothing to save.', true);
      return;
    }
    setStatus('Saving session...');
    var session = { version: 3, prompt: promptInput.value, language: langInput.value, size: sizeSelect.value, quality: qualitySelect.value, images: [] };
    for (var i = 0; i < files.length; i++) {
      var entry = files[i];
      setStatus('Saving session... converting image ' + (i + 1) + ' of ' + files.length);
      var b64 = await fileToBase64(entry.file);
      session.images.push({
        name: entry.name,
        description: entry.description,
        filename: entry.file.name,
        data: b64,
      });
    }
    var json = JSON.stringify(session, null, 2);
    var blob = new Blob([json], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = 'session-' + Date.now() + '.json';
    link.click();
    URL.revokeObjectURL(url);
    setStatus('Session saved!');
    setTimeout(function() { if (!statusEl.className.includes('error')) setStatus(''); }, 3000);
  });

  // Load session
  loadSessionBtn.addEventListener('click', function() { loadSessionInput.click(); });
  loadSessionInput.addEventListener('change', async function() {
    var file = this.files[0];
    if (!file) return;
    try {
      var text = await file.text();
      var session = JSON.parse(text);
      if (!session.version || !session.images) throw new Error('Invalid session file');

      resetUI();

      promptInput.value = session.prompt || '';
      if (session.language) { langInput.value = session.language; }
      if (session.size) { sizeSelect.value = session.size; }
      if (session.quality) { qualitySelect.value = session.quality; }
      // If the model has changed since save, ensure size is valid
      if (!Array.from(sizeSelect.options).some(function(o) { return o.value === sizeSelect.value; })) {
        sizeSelect.selectedIndex = 0;
      }
      for (var i = 0; i < session.images.length; i++) {
        var imgData = session.images[i];
        var fileObj = dataUrlToFile(imgData.data, imgData.filename);
        var entry = { id: nextId++, file: fileObj, name: imgData.name, description: imgData.description, status: 'ready' };
        files.push(entry);
        cardRow.appendChild(createCard(entry));
        updateCard(entry);
      }
      updatePreview();
      setStatus('Session loaded (' + session.images.length + ' images).');
    } catch (err) {
      setStatus('Failed to load session: ' + err.message, true);
    }
    this.value = '';
  });

  // New
  newBtn.addEventListener('click', resetUI);
})();
</script>
</body>
</html>`;

// ===============================================================
// HTTP Server
// ===============================================================

const server = Bun.serve({
  port: process.env.PORT || 3000,
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/" || url.pathname === "") {
      return new Response(HTML, {
        headers: { "Content-Type": "text/html" },
      });
    }

    // POST /describe
    if (url.pathname === "/describe" && req.method === "POST") {
      const contentType = req.headers.get("Content-Type") || "";
      if (!contentType.includes("multipart/form-data")) {
        return new Response("Expected multipart/form-data", { status: 400 });
      }
      const formData = await req.formData();
      const imageFile = formData.get("image");
      const language = formData.get("language")?.toString() || "English";
      if (!imageFile || !(imageFile instanceof File) || !imageFile.type.startsWith("image/")) {
        return new Response("A single image file is required", { status: 400 });
      }
      const requestedDescribeModel = resolveDescribeModel(formData.get("model")?.toString());
      if (requestedDescribeModel === null) {
        return new Response("Unknown describe model; available: " + describeModels().map((m) => m.id).join(", "), { status: 400 });
      }
      const describeApiUri = formData.get("apiUri")?.toString();

      const visionProblem = visionKeyProblem(requestedDescribeModel);
      if (visionProblem) {
        return new Response(visionProblem, { status: 500 });
      }

      try {
        logLine("describe", "model=" + requestedDescribeModel.id + " language=" + language + " image=" + imageFile.name + " bytes=" + imageFile.size);
        const result = await describeImage(imageFile, language, requestedDescribeModel, describeApiUri);
        logLine("describe-ok", JSON.stringify(result));
        return new Response(JSON.stringify(result), {
          headers: { "Content-Type": "application/json" },
        });
      } catch (err: any) {
        console.error("Describe error:", err.message);
        logLine("describe-error", "model=" + requestedDescribeModel.id + " " + (err.message || String(err)));
        return new Response(err.message || "Internal error", { status: 502 });
      }
    }

    // POST /translate
    if (url.pathname === "/translate" && req.method === "POST") {
      const body = await req.json().catch(() => null);
      if (!body || !body.text) {
        return new Response(JSON.stringify({ error: "Missing 'text'" }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
      const text = body.text;
      const targetLang = body.language || "English";
      const translateApiUri = body.apiUri;
      const requestedDescribeModel = resolveDescribeModel(body.model);
      if (requestedDescribeModel === null) {
        return new Response(JSON.stringify({ error: "Unknown describe model; available: " + describeModels().map((m) => m.id).join(", ") }), { status: 400, headers: { "Content-Type": "application/json" } });
      }

      const visionProblem = visionKeyProblem(requestedDescribeModel);
      if (visionProblem) {
        return new Response(visionProblem, { status: 500 });
      }

      const translatePrompt = `Translate the following text to ${targetLang}. IMPORTANT: Never translate anything that is inside double quotes ". The content in quotes "" must stay exactly as written. Return ONLY the translated text, no commentary, no markdown formatting.

Text to translate:
${text}`;

      try {
        logLine("translate", "model=" + requestedDescribeModel.id + " language=" + targetLang + " chars=" + text.length);
        const translateEndpoint = describeEndpoint(requestedDescribeModel, translateApiUri);
        const res = await fetch(`${translateEndpoint.baseUrl}/chat/completions`, {
          method: "POST",
          headers: describeHeadersFor(translateEndpoint.apiKey, { "Content-Type": "application/json" }),
          body: JSON.stringify({
            model: translateEndpoint.model,
            messages: [{ role: "user", content: translatePrompt }],
            max_tokens: 2000,
          }),
        });
        if (!res.ok) {
          const errBody = await res.text().catch(() => "(failed to read)");
          throw new Error(`Translate API error: ${errBody}`);
        }
        const data = await res.json() as any;
        const translated = data.choices?.[0]?.message?.content || "";
        return new Response(JSON.stringify({ translated }), {
          headers: { "Content-Type": "application/json" },
        });
      } catch (err: any) {
        console.error("Translate error:", err.message);
        logLine("translate-error", "model=" + requestedDescribeModel.id + " " + (err.message || String(err)));
        return new Response(err.message || "Internal error", { status: 502 });
      }
    }

    // GET /models — return all model configs (source of truth)
    if (url.pathname === "/models" && req.method === "GET") {
      return new Response(JSON.stringify(CFG.availableModels), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // GET /describe-models — models offered in the describe/translate combobox
    if (url.pathname === "/describe-models" && req.method === "GET") {
      return new Response(JSON.stringify(publicDescribeModels()), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // GET /defaults — which options the comboboxes preselect (DEFAULT_IMAGE_MODEL / DEFAULT_DESCRIBE_MODEL or provider-scoped names)
    if (url.pathname === "/defaults" && req.method === "GET") {
      return new Response(JSON.stringify({ imageModel: defaultImageModelId(), describeModel: defaultDescribeModelId(), apiUri: (process.env.API_URI || "").trim() }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // POST /generate
    if (url.pathname === "/generate" && req.method === "POST") {
      const contentType = req.headers.get("Content-Type") || "";
      if (!contentType.includes("multipart/form-data")) {
        return new Response("Expected multipart/form-data", { status: 400 });
      }

      const formData = await req.formData();
      const prompt = formData.get("prompt")?.toString() || "";
      const modelId = formData.get("model")?.toString() || null;
      const sizeField = formData.get("size")?.toString() || "512x512";
      const qualityField = formData.get("quality")?.toString() || "low";
      const generateApiUri = formData.get("apiUri")?.toString();
      const imageFiles = formData.getAll("images").filter(
        (v) => v instanceof File
      ) as File[];

      const modelConfig = resolveModel(modelId);
      const keyProblem = missingKey(modelConfig.provider);
      if (keyProblem) {
        return new Response(keyProblem, { status: 500 });
      }

      try {
        const imageDataUri = await generateImage(prompt, imageFiles, modelConfig, sizeField, qualityField, generateApiUri);
        return new Response(JSON.stringify({ image: imageDataUri }), {
          headers: { "Content-Type": "application/json" },
        });
      } catch (err: any) {
        console.error("Generate error:", err.message);
        logLine("generate-error", "model=" + modelConfig.id + " " + (err.message || String(err)));
        return new Response(err.message || "Internal error", { status: 502 });
      }
    }

    return new Response("Not Found", { status: 404 });
  },
});

console.log(`Server running at http://localhost:${server.port}`);
console.log(`Provider default: ${PROVIDER} (image: ${defaultImageModelId()}, describe: ${defaultDescribeModelId()}); models: ${CFG.availableModels.length}, describe models: ${describeModels().length}`);
logLine("start", "provider=" + PROVIDER + " port=" + server.port + " defaultImage=" + defaultImageModelId() + " defaultDescribe=" + defaultDescribeModelId() + " models=" + CFG.availableModels.map((m) => m.id).join(",") + " describeModels=" + describeModels().map((m) => m.id).join(","));
