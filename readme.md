# Cloudflare Workers AI 网关

将 OpenAI 风格的 API 请求转发到 Cloudflare Workers AI，并提供 **Neurons 用量估算** + **每日限额限流**。

---

## 目录

1. [快速开始](#快速开始)
2. [详细配置说明](#详细配置说明)
   - [必须绑定的 KV](#必须绑定的-kv)
   - [环境变量列表](#环境变量列表)
   - [环境变量覆盖规则](#环境变量覆盖规则)
3. [部署步骤](#部署步骤)
4. [API 使用示例](#api-使用示例)
5. [模型映射表](#模型映射表)
6. [Neurons 限流算法](#neurons-限流算法)
7. [常见问题](#常见问题)

---

## 快速开始

1. 创建 Cloudflare Workers 项目
2. 创建 KV 命名空间（名称任意，但绑定标识必须为 `RATE_LIMIT_KV`）
3. 配置环境变量（至少 `API_KEY`、`ACCOUNT_ID`、`API_TOKEN`）
4. 部署代码

---

## 详细配置说明

### 必须绑定的 KV

> 如果不使用限流功能，可以不绑定 KV；但建议绑定。

- **KV 命名空间名称**：任意，例如 `ai-rate-limit-kv`
- **绑定标识（Binding）**：**必须为** `RATE_LIMIT_KV`（代码中固定使用此名称）

在 `wrangler.toml` 中绑定示例：
```toml
[[kv_namespaces]]
binding = "RATE_LIMIT_KV"
id = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
```

在 Cloudflare Dashboard 中绑定：
- 进入 Workers → 您的 Worker → 设置 → 变量 → KV 命名空间绑定
- 变量名称填写 `RATE_LIMIT_KV`，选择您创建的 KV 命名空间

### 环境变量列表

| 环境变量名 | 类型 | 说明 | 示例值 |
|-----------|------|------|------|--------|
| `API_KEY` | 文本  | 访问网关时 Bearer 认证使用的密钥（相当于“用户令牌”） | `sk-my-secret-gateway-key` |
| `ACCOUNT_ID` | 文本  | Cloudflare 账号 ID（单账号模式） | `abc123def456` |
| `API_TOKEN` | 密钥 | Cloudflare API Token（需具备 AI 权限） | `your_cf_api_token` |
| `CF_ACCOUNTS` | 文本  | 多账号轮询时的 JSON 配置，会覆盖 `ACCOUNT_ID`/`API_TOKEN` | `[{"account_id":"id1","token":"token1"}]` |
| `NEURON_LIMIT_PER_DAY` | 数值 | 每个 IP 每日允许的 Neurons 总额度 | `10000` |

> **密钥型变量**：在 Cloudflare Dashboard 中应设置为“加密”类型；在 `wrangler.toml` 中可使用 `secret` 或 `vars`。

### 环境变量覆盖规则

代码中的默认值会被环境变量**完全覆盖**，具体逻辑如下：

```javascript
// 1. 网关访问密钥（用户令牌）
if (env.API_KEY) api_key = env.API_KEY;   // 环境变量优先

// 2. 每日 Neurons 限额
if (env.NEURON_LIMIT_PER_DAY) NEURON_LIMIT_PER_DAY = parseInt(env.NEURON_LIMIT_PER_DAY, 10);

// 3. Cloudflare 账号配置（优先级从高到低）
if (env.ACCOUNT_ID && env.API_TOKEN) {
    // ① 单账号模式：直接使用 ACCOUNT_ID + API_TOKEN
    cf_account_id = env.ACCOUNT_ID;
    cf_api_token = env.API_TOKEN;
} else if (env.CF_ACCOUNTS) {
    // ② 多账号模式：解析 JSON，从中随机选择一个账号
    cf_account_array = JSON.parse(env.CF_ACCOUNTS);
    随机选择其中一个赋给 cf_account_id / cf_api_token;
} else {
    // ③ 使用代码中写死的 cf_account_array 默认值（不推荐）
    从 cf_account_array 中随机选择;
}
```

**重要提醒**：
- 建议至少配置 `API_KEY` + `ACCOUNT_ID` + `API_TOKEN`，避免使用代码内的默认值。
- 如果同时配置了 `CF_ACCOUNTS` 和 `ACCOUNT_ID`，`CF_ACCOUNTS` 优先级更高。
- `CF_ACCOUNTS` 的内容必须是合法的 JSON 数组，例如：
  ```json
  [{"account_id":"acc1","token":"token1"},{"account_id":"acc2","token":"token2"}]
  ```

---

## 部署步骤

### 方式一：Wrangler CLI

1. **安装 Wrangler**
   ```bash
   npm install -g wrangler
   ```

2. **登录 Cloudflare**
   ```bash
   wrangler login
   ```

3. **创建项目并编写 `wrangler.toml`**
   ```toml
   name = "ai-gateway"
   main = "src/worker.js"
   compatibility_date = "2025-01-01"

   # 环境变量（普通文本）
   [vars]
   API_KEY = "sk-my-secret-gateway-key"
   ACCOUNT_ID = "your_account_id"
   NEURON_LIMIT_PER_DAY = "10000"

   # 敏感变量应使用 secret，不能放在 toml 中，请使用命令行添加
   # wrangler secret put API_TOKEN

   # KV 绑定（限流用）
   [[kv_namespaces]]
   binding = "RATE_LIMIT_KV"
   id = "your-kv-namespace-id"
   ```

4. **设置 secret（API_TOKEN）**
   ```bash
   wrangler secret put API_TOKEN
   # 输入您的 Cloudflare API Token
   ```

5. **部署**
   ```bash
   wrangler deploy
   ```

### 方式二：Cloudflare Dashboard

1. 新建 Worker，将提供的代码粘贴到编辑器中。
2. 进入 **设置 → 变量**：
   - 添加 **环境变量**：`API_KEY`、`ACCOUNT_ID`、`NEURON_LIMIT_PER_DAY`（根据需要）
   - 添加 **加密变量**：`API_TOKEN`
   - 添加 **KV 命名空间绑定**：变量名 `RATE_LIMIT_KV`，选择已创建的 KV
3. 保存并部署。

---

## API 使用示例

> 假设 Worker 域名为 `https://ai-gateway.yourname.workers.dev`

### 获取可用模型列表
```bash
curl -H "Authorization: Bearer sk-my-secret-gateway-key" \
  https://ai-gateway.yourname.workers.dev/v1/models
```

### 文本生成
```bash
curl -X POST https://ai-gateway.yourname.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer sk-my-secret-gateway-key" \
  -H "Content-Type: application/json" \
  -d '{"model": "kimi-k2.5", "messages": [{"role": "user", "content": "你好"}]}'
```

### 图像生成
```bash
curl -X POST https://ai-gateway.yourname.workers.dev/v1/images/generations \
  -H "Authorization: Bearer sk-my-secret-gateway-key" \
  -H "Content-Type: application/json" \
  -d '{"model": "dall-e-3", "prompt": "a cute cat"}'
```

响应示例（OpenAI 兼容）：
```json
{
  "created": 1746000000,
  "data": [{ "b64_json": "iVBORw0KGgoAAAANS..." }]
}
```

### 语音识别（Whisper）
```bash
curl -X POST https://ai-gateway.yourname.workers.dev/v1/audio/transcriptions \
  -H "Authorization: Bearer sk-my-secret-gateway-key" \
  -F "model=whisper-1" \
  -F "file=@audio.mp3"
```

---

## 模型映射表

代码中的 `MODEL_MAPPING` 定义了 OpenAI 模型名 → Cloudflare 模型标识符的映射。以下为部分示例：

| OpenAI 模型名 | Cloudflare 标识符 |
|--------------|------------------|
| `kimi-k2.5` | `@cf/moonshotai/kimi-k2.5` |
| `llama-3.3-70b-instruct-fp8-fast` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` |
| `text-embedding-3-small` | `@cf/baai/bge-small-en-v1.5` |
| `dall-e-3` | `@cf/stabilityai/stable-diffusion-xl-base-1.0` |
| `whisper-1` | `@cf/openai/whisper` |

完整映射请查看代码中的 `MODEL_MAPPING`。如果请求的模型不在映射表中，网关会直接透传原始模型名（需确保 Cloudflare 支持该标识符）。

---

## Neurons 限流算法

Cloudflare Workers AI 使用 **Neurons** 作为计费单位。网关根据请求类型和模型大小估算消耗，并累加到 KV 中（按 IP + 日期）。

### 估算公式

| 任务类型 | 单价 / 每1K tokens | 备注 |
|----------|-------------------|------|
| Embeddings | 0.01 Neurons | 仅输入 token |
| 文本生成（小模型 <4B） | 0.05 Neurons | 输入+输出 token |
| 文本生成（中模型 7B~32B） | 0.25 Neurons | 默认档 |
| 文本生成（大模型 70B+） | 0.75 Neurons | |
| 图像生成 | 固定 1.0 Neurons/次 | |
| 语音合成 | 固定 0.5 Neurons/次 | |
| 语音识别 | 固定 1.0 Neurons/次 | |

**Token 估算**：输入文本长度 ÷ 3（粗略，非精确）。

### 限流响应示例
```json
{
  "error": {
    "message": "Daily Neuron limit exceeded. Limit: 10000, Used: 9876.54, Requested: 123.46.",
    "type": "rate_limit_error",
    "code": "rate_limit_exceeded"
  }
}
```
HTTP 状态码：`429`

---

## 常见问题

### Q1：必须绑定 KV 吗？如果不绑定会怎样？
- 如果不绑定且代码中尝试读取 `env.RATE_LIMIT_KV`，`checkRateLimit` 会直接返回成功（不限流）。因此 **不限流时可以不绑定**。

### Q2：如何生成 Cloudflare API Token？
1. 进入 Cloudflare Dashboard → 我的个人资料 → API 令牌
2. 创建令牌，选择 **编辑 Cloudflare Workers AI** 模板，或自定义权限：`Account` → `AI` → `Edit`
3. 复制生成的 Token 作为 `API_TOKEN`。

### Q3：如何获取 Account ID？
在 Cloudflare Dashboard 的 **概述** 页面右侧，“API” 区域可以找到 “账户 ID”。

### Q4：环境变量设置后不生效？
- 检查变量名是否大小写一致（代码中为 `API_KEY`、`ACCOUNT_ID` 等）。
- 如果使用 `wrangler secret put`，需要重新部署才能生效。
- 在 Dashboard 中修改变量后，需重新部署 Worker。

### Q5：代码中的 `api_key = "sk-oooooooo"` 会不会有安全风险？
- 这个默认值仅用于本地测试。**部署时务必设置环境变量 `API_KEY`**，它会覆盖该默认值。
- 如果不设置 `API_KEY`，任何人使用 `Bearer sk-oooooooo` 都可以访问，极不安全！

### Q6：能否不使用环境变量，直接修改代码中的 `cf_account_array`？
- 可以，但 **强烈不建议**，因为代码提交到 Git 后会泄露密钥。推荐始终使用环境变量。

---

## 许可证

MIT License
```