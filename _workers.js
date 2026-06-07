// ==================== 配置信息 ====================
let api_key = "sk-oooooooo";
let cf_account_array = [
  { account_id: "xxxxx", token: "workersAI api token value" },
];
let cf_account_id = "";
let cf_api_token = "";
// 每日 Neurons 限额 (默认 10000，即 CF 免费额度)
let NEURON_LIMIT_PER_DAY = 10000;

// ==================== 新增：CF 原生模型列表相关配置 ====================
const CF_MODELS_API = {
  official: "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/models/search",
  community: "https://ai-cloudflare-com.pages.dev/api/models",
  fallback: [
    // 静态 fallback 列表（当网络或 API 出问题时兜底）
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "@cf/meta/llama-3.1-8b-instruct",
    "@cf/mistral/mistral-7b-instruct-v0.1",
    "@cf/qwen/qwen1.5-0.5b-chat",
    "@cf/microsoft/phi-2",
    "@cf/baai/bge-small-en-v1.5",
    "@cf/baai/bge-large-en-v1.5",
    "@cf/stabilityai/stable-diffusion-xl-base-1.0",
    "@cf/openai/whisper",
    "@cf/myshell-ai/melotts",
  ],
};

const CF_MODELS_CACHE_KEY = "cf_models_list";
const MODEL_MAPPING_CACHE_KEY = "model_mapping_cache";
const CF_MODELS_CACHE_TTL = 3600;      // 模型列表缓存 1 小时
const MODEL_MAPPING_CACHE_TTL = 86400;  // 映射表缓存 24 小时

// ==================== 统一模型映射表 ====================
const MODEL_MAPPING = {
  // ==================== 文本生成 ====================
  "deepseek-coder-6.7b-base-awq": "@hf/thebloke/deepseek-coder-6.7b-base-awq",
  "deepseek-coder-6.7b-instruct-awq": "@hf/thebloke/deepseek-coder-6.7b-instruct-awq",
  "deepseek-math-7b-instruct": "@cf/deepseek-ai/deepseek-math-7b-instruct",
  "deepseek-r1-distill-qwen-32b": "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b",
  "llama-3.1-8b-instruct": "@cf/meta/llama-3.1-8b-instruct",
  "llama-3.3-70b-instruct-fp8-fast": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "llama-4-scout-17b-16e-instruct": "@cf/meta/llama-4-scout-17b-16e-instruct",
  "kimi-k2.5": "@cf/moonshotai/kimi-k2.5",
  "kimi-k2.6": "@cf/moonshotai/kimi-k2.6",
  "qwen1.5-0.5b-chat": "@cf/qwen/qwen1.5-0.5b-chat",
  "phi-2": "@cf/microsoft/phi-2",
  // ... (其他文本模型按需保留) ...

  // ==================== Embeddings ====================
  "text-embedding-3-small": "@cf/baai/bge-small-en-v1.5",
  "text-embedding-3-large": "@cf/baai/bge-large-en-v1.5",

  // ==================== 图像生成 ====================
  "dall-e-3": "@cf/stabilityai/stable-diffusion-xl-base-1.0",
  "flux-2-klein-9b": "@cf/blackforestlabs/flux-2-klein-9b",

  // ==================== 语音合成 ====================
  "tts-1": "@cf/myshell-ai/melotts",
  "tts-1-hd": "@cf/myshell-ai/melotts",
  "speech-2.8-turbo": "@cf/minimax/speech-2.8-turbo",

  // ==================== 语音识别 ====================
  "whisper-1": "@cf/openai/whisper",
  "whisper-large-v3-turbo": "@cf/openai/whisper-large-v3-turbo",
};

const DEFAULT_MODEL = "kimi-k2.5";

// ==================== 主处理函数 ====================
var worker_default = {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return handleCORS();

    const url = new URL(request.url);
    const path = url.pathname;

    // ---------- WebUI 路由（无需授权） ----------
    if (request.method === "GET" && (path === "/" || path === "/webui")) {
      return handleWebUI(request, env);
    }

    // ---------- 初始化配置 ----------
    if (env.API_KEY) api_key = env.API_KEY;
    if (env.NEURON_LIMIT_PER_DAY) NEURON_LIMIT_PER_DAY = parseInt(env.NEURON_LIMIT_PER_DAY, 10);

    // 支持环境变量配置多账号
    if (env.ACCOUNT_ID && env.API_TOKEN) {
      cf_account_id = env.ACCOUNT_ID;
      cf_api_token = env.API_TOKEN;
    } else if (env.CF_ACCOUNTS) {
      try {
        cf_account_array = JSON.parse(env.CF_ACCOUNTS);
      } catch (e) {}
      const randomIndex = Math.floor(Math.random() * cf_account_array.length);
      cf_account_id = cf_account_array[randomIndex].account_id;
      cf_api_token = cf_account_array[randomIndex].token;
    } else {
      const randomIndex = Math.floor(Math.random() * cf_account_array.length);
      cf_account_id = cf_account_array[randomIndex].account_id;
      cf_api_token = cf_account_array[randomIndex].token;
    }

    // ---------- 授权验证 ----------
    if (!isAuthorized(request)) return jsonResponse({ error: "Unauthorized" }, 401);

    // ---------- 原有端点：仅返回映射表中的模型 ----------
    if (request.method === "GET" && path.endsWith("/v1/models")) return handleModelsRequest();

    // ---------- 新增端点：返回 CF 原生全量模型列表 ----------
    if (request.method === "GET" && path.endsWith("/v1/models/cf")) {
      const models = await fetchCfModelsFromApi(env, ctx);
      const respData = buildCfModelsResponse(models);
      return jsonResponse(respData, 200);
    }

    // ---------- 新增管理端点：手动刷新模型列表 + 映射表缓存 ----------
    if (request.method === "POST" && path.endsWith("/v1/models/refresh")) {
      // 清除缓存，强制下次重新拉取
      if (env.RATE_LIMIT_KV) {
        ctx.waitUntil(env.RATE_LIMIT_KV.delete(CF_MODELS_CACHE_KEY));
        ctx.waitUntil(env.RATE_LIMIT_KV.delete(MODEL_MAPPING_CACHE_KEY));
      }
      // 立即重建一次
      const models = await fetchCfModelsFromApi(env, ctx, true);
      const mapping = await buildAutoModelMapping(env, ctx, models);
      return jsonResponse({
        message: "Model list and mapping cache refreshed.",
        models_count: models ? models.length : 0,
        mapping_count: Object.keys(mapping).length,
      }, 200);
    }

    // ---------- AI 请求代理 ----------
    const supportedEndpoints = [
      "/v1/chat/completions",
      "/v1/completions",
      "/v1/embeddings",
      "/v1/images/generations",
      "/v1/audio/speech",
      "/v1/audio/transcriptions",
    ];

    const endpoint = supportedEndpoints.find(ep => path.endsWith(ep));
    if (request.method === "POST" && endpoint) {
      return handleProxyRequest(request, endpoint, env, ctx);
    }

    return jsonResponse({ error: "Not Found" }, 404);
  },
};

// ==================== WebUI 处理函数 ====================
async function handleWebUI(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const now = new Date();
  const dateStr = `${now.getUTCFullYear()}-${now.getUTCMonth() + 1}-${now.getUTCDate()}`;
  const key = `neuron_limit:${ip}:${dateStr}`;

  let currentUsage = 0;
  if (env.RATE_LIMIT_KV) {
    const usageStr = await env.RATE_LIMIT_KV.get(key);
    if (usageStr) currentUsage = parseFloat(usageStr);
  }

  const limit = NEURON_LIMIT_PER_DAY;
  const remaining = Math.max(0, limit - currentUsage);
  const usagePercent = Math.min(100, (currentUsage / limit) * 100);

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Neuron 用量监控</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: #f0f2f5;
      margin: 0;
      padding: 20px;
      display: flex;
      justify-content: center;
      align-items: center;
      min-height: 100vh;
    }
    .card {
      background: #fff;
      border-radius: 12px;
      box-shadow: 0 4px 20px rgba(0,0,0,0.05);
      padding: 30px;
      max-width: 500px;
      width: 100%;
    }
    h1 {
      margin-top: 0;
      color: #1a1a1a;
      font-size: 1.8rem;
      border-bottom: 1px solid #eee;
      padding-bottom: 10px;
    }
    .stat {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin: 15px 0;
    }
    .label { color: #555; font-size: 0.95rem; }
    .value { font-weight: 600; font-size: 1.2rem; }
    .progress-bar {
      background: #e9ecef;
      border-radius: 8px;
      height: 20px;
      margin: 20px 0;
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      border-radius: 8px;
      background: linear-gradient(90deg, #3b82f6, #60a5fa);
      width: ${usagePercent}%;
      transition: width 0.3s ease;
    }
    .remaining {
      font-size: 2rem;
      font-weight: 700;
      color: ${remaining > 1000 ? '#16a34a' : remaining > 100 ? '#f59e0b' : '#dc2626'};
    }
    .info {
      color: #777;
      font-size: 0.85rem;
      margin-top: 20px;
      text-align: center;
    }
    .reset-time { font-weight: 500; }
  </style>
</head>
<body>
  <div class="card">
    <h1>📊 Neuron 用量监控</h1>
    <div class="stat">
      <span class="label">你的 IP</span>
      <span class="value">${ip}</span>
    </div>
    <div class="stat">
      <span class="label">今日已用 Neurons</span>
      <span class="value">${currentUsage.toFixed(2)}</span>
    </div>
    <div class="stat">
      <span class="label">每日限额</span>
      <span class="value">${limit.toLocaleString()}</span>
    </div>
    <div class="progress-bar">
      <div class="progress-fill"></div>
    </div>
    <div style="text-align: center; margin: 20px 0;">
      <span style="font-size: 0.9rem; color: #666;">剩余</span>
      <div class="remaining">${remaining.toFixed(2)}</div>
    </div>
    <div class="info">
      重置时间：<span class="reset-time">明日 00:00 (UTC)</span>
    </div>
  </div>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", ...corsHeaders() },
  });
}

// ==================== CORS 和 授权验证 ====================
function handleCORS() {
  return new Response(null, { status: 204, headers: corsHeaders() });
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

function isAuthorized(request) {
  const authHeader = request.headers.get("Authorization");
  return authHeader && authHeader.startsWith("Bearer ") && authHeader.split(" ")[1] === api_key;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}

function handleModelsRequest() {
  const models = Object.keys(MODEL_MAPPING).map((id) => ({
    id,
    object: "model",
    created: Math.floor(Date.now() / 1000),
    owned_by: "cloudflare",
  }));
  return jsonResponse({ data: models, object: "list" });
}

// ==================== 新增：CF 原生模型列表获取与格式化 ====================

// 官方API获取（需要认证）
async function fetchOfficialModels(env) {
  if (!cf_account_id || !cf_api_token) return null;
  try {
    const url = CF_MODELS_API.official.replace("{account_id}", cf_account_id);
    const resp = await fetch(url, {
      headers: {
        Authorization: `Bearer ${cf_api_token}`,
        "Accept": "application/json",
      },
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data || !Array.isArray(data.result)) return null;
    // 官方 result 结构：每个元素至少包含 id / name / task 等字段
    return data.result.map(item => ({
      name: item.id,          // 官方 API 用 id 作为模型名
      description: item.description || "",
      task: item.task ? { name: item.task } : null,
      created_at: item.created || "",
      owned_by: "cloudflare",
    }));
  } catch (e) {
    console.error(`官方API获取失败: ${e.message}`);
    return null;
  }
}

// 社区API获取（无需认证）
async function fetchCommunityModels() {
  try {
    const resp = await fetch(CF_MODELS_API.community, {
      headers: { "Accept": "application/json" },
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data || !Array.isArray(data.models)) return null;
    return data.models; // { name, description, task, ... }
  } catch (e) {
    console.error(`社区API获取失败: ${e.message}`);
    return null;
  }
}

// 统一获取 CF 原生模型列表（带 KV 缓存 + 多源降级）
async function fetchCfModelsFromApi(env, ctx, forceRefresh = false) {
  // 1. 尝试从 KV 缓存读取
  if (!forceRefresh && env.RATE_LIMIT_KV) {
    const cached = await env.RATE_LIMIT_KV.get(CF_MODELS_CACHE_KEY, { type: "json" });
    if (cached && Array.isArray(cached) && cached.length > 0) {
      console.log("使用 KV 缓存的 CF 模型列表");
      return cached;
    }
  }

  // 2. 尝试官方 API（需要认证）
  let models = await fetchOfficialModels(env);

  // 3. 官方 API 失败，尝试社区 API
  if (!models) {
    models = await fetchCommunityModels();
  }

  // 4. 都失败，使用静态 fallback
  if (!models) {
    console.log("所有API失败，使用静态模型列表");
    models = CF_MODELS_API.fallback.map(name => ({
      name,
      description: "",
      task: null,
      owned_by: "cloudflare",
    }));
  }

  // 5. 写入 KV 缓存
  if (env.RATE_LIMIT_KV && models && models.length > 0) {
    ctx.waitUntil(
      env.RATE_LIMIT_KV.put(CF_MODELS_CACHE_KEY, JSON.stringify(models), {
        expirationTtl: CF_MODELS_CACHE_TTL,
      })
    );
  }

  return models;
}

// 将模型列表转为 OpenAI 兼容格式
function buildCfModelsResponse(models) {
  if (!models) {
    models = CF_MODELS_API.fallback.map(name => ({
      name,
      description: "",
      task: null,
    }));
  }

  const data = models.map((item) => ({
    id: item.name,                    // 例如 "@cf/openai/gpt-oss-120b"
    object: "model",
    created: Math.floor(Date.now() / 1000),
    owned_by: "cloudflare",
    description: item.description || "",
    task: item.task ? item.task.name : "",
  }));

  return { data, object: "list" };
}

// ==================== 新增：自动构建模型映射表 ====================

async function buildAutoModelMapping(env, ctx, models) {
  // 1. 获取 CF 原生模型列表（如果未传入）
  if (!models) {
    models = await fetchCfModelsFromApi(env, ctx);
  }

  // 2. 自动生成映射
  const autoMapping = {};
  (models || []).forEach(cfModel => {
    const cfName = cfModel.name;
    if (!cfName) return;

    // 为 CF 模型生成 OpenAI 兼容名称
    let openaiName = cfName
      .replace("@cf/", "")
      .replace("@hf/", "")
      .replace(/\//g, "-");

    // 特殊映射规则（可按需扩展）
    if (cfName.includes("llama-3.3-70b")) openaiName = "llama-3.3-70b-instruct";
    else if (cfName.includes("llama-3.1-8b")) openaiName = "llama-3.1-8b-instruct";
    else if (cfName.endsWith("whisper")) openaiName = "whisper-1";
    else if (cfName.includes("melotts")) openaiName = "tts-1";
    else if (cfName.includes("stable-diffusion")) openaiName = "dall-e-3";

    autoMapping[openaiName] = cfName;
  });

  // 3. 合并静态映射（覆盖自动生成的）
  const finalMapping = { ...autoMapping, ...MODEL_MAPPING };

  // 4. 缓存映射表
  if (env.RATE_LIMIT_KV) {
    ctx.waitUntil(
      env.RATE_LIMIT_KV.put(MODEL_MAPPING_CACHE_KEY, JSON.stringify(finalMapping), {
        expirationTtl: MODEL_MAPPING_CACHE_TTL,
      })
    );
  }

  return finalMapping;
}

// 在内存中维护一份自动映射表，避免每次请求都重建
let MODEL_MAPPING_AUTO = {};

async function getOrBuildModelMapping(env, ctx) {
  // 1. 尝试 KV 缓存
  if (env.RATE_LIMIT_KV && Object.keys(MODEL_MAPPING_AUTO).length === 0) {
    const cached = await env.RATE_LIMIT_KV.get(MODEL_MAPPING_CACHE_KEY, { type: "json" });
    if (cached && Object.keys(cached).length > 0) {
      MODEL_MAPPING_AUTO = cached;
    }
  }

  // 2. 如果缓存为空，则重新构建
  if (Object.keys(MODEL_MAPPING_AUTO).length === 0) {
    MODEL_MAPPING_AUTO = await buildAutoModelMapping(env, ctx);
  }

  return MODEL_MAPPING_AUTO;
}

// ==================== 优化后的 Neurons 估算逻辑（基于模型ID前缀） ====================

function estimateNeurons(cfModel, endpoint, body) {
  const modelStr = cfModel.toLowerCase();

  // 1. 固定消耗类 (图像、语音)
  if (endpoint === "/v1/images/generations") return 1.0;
  if (endpoint === "/v1/audio/speech") return 0.5;
  if (endpoint === "/v1/audio/transcriptions") return 1.0;

  // 2. Token 计费类 (文本、Embedding)
  let inputText = "";
  if (body.messages && Array.isArray(body.messages)) inputText = body.messages.map(m => m.content || "").join(" ");
  else if (body.prompt) inputText = body.prompt;
  else if (body.input) {
    if (Array.isArray(body.input)) inputText = body.input.join(" ");
    else inputText = String(body.input);
  }

  const inputTokens = Math.ceil(inputText.length / 3); // 粗略估算
  const maxTokens = body.max_tokens || 0;
  let totalTokens = 0;
  if (endpoint === "/v1/embeddings") {
    totalTokens = inputTokens;
  } else {
    totalTokens = inputTokens + maxTokens;
  }
  const tokensInK = totalTokens / 1000;

  // 3. 基于模型ID前缀的精准计费
  // Embeddings: 所有向量模型
  if (modelStr.startsWith("@cf/baai/")) return tokensInK * 0.01;

  // 大型模型: 70B+ 参数
  if (
    modelStr.startsWith("@cf/meta/llama-3.3-70b") ||
    modelStr.startsWith("@cf/meta/llama-4-scout") ||
    modelStr.startsWith("@cf/openai/gpt-oss")
  ) {
    return tokensInK * 0.75;
  }

  // 小型模型: <4B 参数
  if (
    modelStr.startsWith("@cf/qwen/qwen1.5-0.5b") ||
    modelStr.startsWith("@cf/microsoft/phi-2") ||
    modelStr.startsWith("@cf/tinyllama/")
  ) {
    return tokensInK * 0.05;
  }

  // 中型模型: 默认（包括 7b, 8b, 14b, 32b 等）
  return tokensInK * 0.25;
}

// ==================== 限流检查逻辑 (基于 Neurons) ====================

async function checkRateLimit(ip, neuronsToConsume, env, ctx) {
  if (!env.RATE_LIMIT_KV) return { success: true };

  const now = new Date();
  const dateStr = `${now.getUTCFullYear()}-${now.getUTCMonth() + 1}-${now.getUTCDate()}`;
  const key = `neuron_limit:${ip}:${dateStr}`;

  const currentUsageStr = await env.RATE_LIMIT_KV.get(key);
  const currentUsage = currentUsageStr ? parseFloat(currentUsageStr) : 0;

  if (currentUsage + neuronsToConsume > NEURON_LIMIT_PER_DAY) {
    return {
      success: false,
      message: `Daily Neuron limit exceeded. Limit: ${NEURON_LIMIT_PER_DAY}, Used: ${currentUsage.toFixed(2)}, Requested: ${neuronsToConsume.toFixed(2)}.`,
    };
  }

  // 异步更新 KV 中的 Neurons 用量
  ctx.waitUntil(env.RATE_LIMIT_KV.put(key, (currentUsage + neuronsToConsume).toFixed(4), { expirationTtl: 90000 }));
  return { success: true };
}

// ==================== 通用代理逻辑（增强错误处理 + 自动映射表） ====================

async function handleProxyRequest(request, endpoint, env, ctx) {
  try {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const contentType = request.headers.get("Content-Type") || "";
    let requestedModel = DEFAULT_MODEL;
    let cfModel = DEFAULT_MODEL;
    let cfUrl = "";
    let fetchOptions = {
      method: "POST",
      headers: { Authorization: `Bearer ${cf_api_token}` },
    };
    let estimatedNeurons = 0;

    // 使用自动映射表
    const currentMapping = await getOrBuildModelMapping(env, ctx);

    // ----------------- 路由与请求体转换逻辑 -----------------
    if (endpoint === "/v1/chat/completions" || endpoint === "/v1/completions" || endpoint === "/v1/embeddings") {
      cfUrl = `https://api.cloudflare.com/client/v4/accounts/${cf_account_id}/ai/v1${endpoint.replace("/v1", "")}`;
      if (!contentType.includes("application/json")) return jsonResponse({ error: "JSON required" }, 400);
      const body = await request.json();
      requestedModel = body.model || DEFAULT_MODEL;
      cfModel = currentMapping[requestedModel] || requestedModel;
      body.model = cfModel;
      estimatedNeurons = estimateNeurons(cfModel, endpoint, body);
      fetchOptions.headers["Content-Type"] = "application/json";
      fetchOptions.body = JSON.stringify(body);
    } else if (endpoint === "/v1/audio/transcriptions") {
      if (!contentType.includes("multipart/form-data")) return jsonResponse({ error: "multipart/form-data required" }, 400);
      const formData = await request.formData();
      requestedModel = formData.get("model") || "whisper-1";
      cfModel = currentMapping[requestedModel] || requestedModel;
      cfUrl = `https://api.cloudflare.com/client/v4/accounts/${cf_account_id}/ai/run/${cfModel}`;
      estimatedNeurons = estimateNeurons(cfModel, endpoint, null);
      // 老模型 @cf/openai/whisper 只认 multipart，新模型(large-v3-turbo等) 只认 JSON/base64
      if (cfModel === "@cf/openai/whisper") {
        fetchOptions.body = formData;
      } else {
        const audioFile = formData.get("file");
        if (!audioFile) return jsonResponse({ error: "file field is required" }, 400);
        const audioBuffer = await audioFile.arrayBuffer();
        const audioBytes = new Uint8Array(audioBuffer);
        let binary = '';
        for (let i = 0; i < audioBytes.length; i++) {
          binary += String.fromCharCode(audioBytes[i]);
        }
        const audioBase64 = btoa(binary);
        const cfBody = { audio: audioBase64 };
        if (formData.has("language")) cfBody.language = formData.get("language");
        if (formData.has("task")) cfBody.task = formData.get("task");
        fetchOptions.headers["Content-Type"] = "application/json";
        fetchOptions.body = JSON.stringify(cfBody);
      }
    } else if (endpoint === "/v1/audio/speech") {
      if (!contentType.includes("application/json")) return jsonResponse({ error: "JSON required" }, 400);
      const body = await request.json();
      requestedModel = body.model || "tts-1";
      cfModel = currentMapping[requestedModel] || requestedModel;
      cfUrl = `https://api.cloudflare.com/client/v4/accounts/${cf_account_id}/ai/run/${cfModel}`;
      estimatedNeurons = estimateNeurons(cfModel, endpoint, null);
      const cfBody = { prompt: body.input };
      fetchOptions.headers["Content-Type"] = "application/json";
      fetchOptions.body = JSON.stringify(cfBody);
    } else if (endpoint === "/v1/images/generations") {
      if (!contentType.includes("application/json")) return jsonResponse({ error: "JSON required" }, 400);
      const body = await request.json();
      requestedModel = body.model || "dall-e-3";
      cfModel = currentMapping[requestedModel] || requestedModel;
      cfUrl = `https://api.cloudflare.com/client/v4/accounts/${cf_account_id}/ai/run/${cfModel}`;
      estimatedNeurons = estimateNeurons(cfModel, endpoint, null);
      const cfBody = { prompt: body.prompt };
      fetchOptions.headers["Content-Type"] = "application/json";
      fetchOptions.body = JSON.stringify(cfBody);
    }

    // 限流检查
    const limitCheck = await checkRateLimit(ip, estimatedNeurons, env, ctx);
    if (!limitCheck.success) {
      return jsonResponse(
        {
          error: {
            message: limitCheck.message,
            type: "rate_limit_error",
            code: "rate_limit_exceeded",
          },
        },
        429
      );
    }

    console.log(`代理请求 -> IP: ${ip}, 端点: ${endpoint}, 模型: ${requestedModel} => ${cfModel}, 预估Neurons: ${estimatedNeurons.toFixed(2)}`);

    // ----------------- 发送请求 -----------------
    const cfResponse = await fetch(cfUrl, fetchOptions);

    if (!cfResponse.ok) {
      const errorText = await cfResponse.text();
      console.error(`Cloudflare API 错误: ${cfResponse.status} - ${errorText}`);

      // 根据错误类型采取不同策略
      if (cfResponse.status === 404) {
        // 模型不存在：清理缓存，重新拉取模型列表
        if (env.RATE_LIMIT_KV) {
          ctx.waitUntil(env.RATE_LIMIT_KV.delete(CF_MODELS_CACHE_KEY));
          ctx.waitUntil(env.RATE_LIMIT_KV.delete(MODEL_MAPPING_CACHE_KEY));
          console.log("检测到模型不存在，已清理所有模型缓存");
        }
      } else if (cfResponse.status === 429) {
        // 限流：返回更友好的错误信息
        return jsonResponse(
          {
            error: {
              message: "Cloudflare API rate limit exceeded. Please try again later.",
              type: "rate_limit_error",
              code: "cf_rate_limit_exceeded",
            },
          },
          429
        );
      } else if (cfResponse.status === 401) {
        // 认证失败：可能是Token过期
        return jsonResponse(
          {
            error: {
              message: "Cloudflare API authentication failed. Please check your API token.",
              type: "authentication_error",
              code: "cf_auth_failed",
            },
          },
          401
        );
      }

      return new Response(errorText, {
        status: cfResponse.status,
        headers: { "Content-Type": cfResponse.headers.get("Content-Type") || "application/json", ...corsHeaders() },
      });
    }

    // ----------------- 响应转换逻辑 -----------------
    const resContentType = cfResponse.headers.get("Content-Type");

    if (endpoint === "/v1/images/generations" && resContentType && resContentType.includes("application/json")) {
      const cfData = await cfResponse.json();
      if (cfData.image) {
        const openaiResponse = {
          created: Math.floor(Date.now() / 1000),
          data: [{ b64_json: cfData.image }],
        };
        return jsonResponse(openaiResponse, cfResponse.status);
      }
      return jsonResponse(cfData, cfResponse.status);
    }

    if (endpoint === "/v1/audio/transcriptions" && resContentType && resContentType.includes("application/json")) {
      const cfData = await cfResponse.json();
      const result = cfData.result || cfData;
      const openaiResponse = { text: result.text || "" };
      return jsonResponse(openaiResponse, cfResponse.status);
    }

    const responseHeaders = { ...corsHeaders() };
    if (resContentType) responseHeaders["Content-Type"] = resContentType;
    if (resContentType && (resContentType.includes("text/event-stream") || resContentType.includes("audio/"))) {
      responseHeaders["Cache-Control"] = "no-cache";
      responseHeaders["Connection"] = "keep-alive";
    }

    return new Response(cfResponse.body, {
      status: cfResponse.status,
      headers: responseHeaders,
    });
  } catch (error) {
    console.error(`处理请求失败: ${error.message}`);
    return jsonResponse(
      {
        error: {
          message: "Internal Server Error: " + error.message,
          type: "server_error",
        },
      },
      500
    );
  }
}

export { worker_default as default };