// vision_bridge.js — analyze an image with a multimodal model.
// Supports two backends:
//   - Ollama (local, default): POST {ollama_url}/api/generate, images: [base64]
//   - OpenAI-compatible APIs (OpenAI / SiliconFlow / Zhipu / Moonshot / DashScope / Groq ...):
//       POST {base_url}/chat/completions with image_url data URL
//
// Input (stdin, one JSON line):
//   { image_path?, image_url?, prompt?, model?, provider?, base_url?, api_key?, timeout_ms?, num_predict?, structured? }
//   provider: 'auto' (default) | 'ollama' | 'openai'
//     auto = use OpenAI-compatible backend when an API key is available, else Ollama.
//   structured: true (default) = 输出结构化 JSON 证据（ModLens v2 风格：ocr/layout/semantics/visual/uncertainty）；
//               false = 自由文本描述。
//   Output adds: structured: true|false, warning? (结构化解析失败时的回退说明)
// Environment variables (read by the bridge, so keys never appear in plugin code):
//   VISION_API_KEY | OPENAI_API_KEY | SILICONFLOW_API_KEY — API key (VISION_API_KEY wins)
//   VISION_BASE_URL | OPENAI_BASE_URL — OpenAI-compatible base URL (default https://api.openai.com/v1)
//   VISION_MODEL — default OpenAI-compatible model (default gpt-4o-mini)
// Output (stdout, one JSON line): { ok, response, model, provider, total_ms?, prompt_tokens?, eval_tokens? } | { ok:false, error }
'use strict';

function fail(error) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(error) }));
  process.exit(0);
}

let input;
try {
  input = JSON.parse(require('fs').readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim());
} catch (e) {
  fail('cannot parse stdin JSON: ' + e.message);
}
if (!input || typeof input !== 'object') fail('no input');

const fs = require('fs');
const path = require('path');

function detectMime(filePath, buffer) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (buffer && buffer.length > 8) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
    if (buffer.toString('latin1', 0, 4) === 'RIFF') return 'image/webp';
    if (buffer.toString('latin1', 0, 6) === 'GIF89a') return 'image/gif';
  }
  return 'image/png';
}

// —— 结构化证据输出（ModLens v2 风格）——
const STRUCTURED_SCHEMA = `分析这张图片，只输出一个 JSON 对象（不要 markdown 代码块、不要任何多余文字），结构如下：

{
  "summary": "一句话总结图片内容",
  "ocr": {
    "full_text": "图中所有可见文字的完整逐字转录；没有文字则为空字符串",
    "lines": [{"text": "每一行/段文字", "language": "语言，可省略"}]
  },
  "layout": {
    "regions": [
      {"type": "title|subtitle|paragraph|list|table|chart|form|code|image|icon|other", "reading_order": 1, "text": "该区域包含的文字"}
    ]
  },
  "semantics": {
    "scene": "场景类型（如：软件界面截图 / 办公室照片 / 数据图表）",
    "intent": "图片的用途或页面意图，可省略",
    "entities": [{"name": "实体", "type": "类型（按钮/菜单/数字/人物/物体等）", "evidence": "依据，可省略"}],
    "relations": [{"subject": "主语", "predicate": "关系", "object": "宾语"}]
  },
  "visual": {
    "dominant_colors": ["主色"],
    "style": "视觉风格（如：深色 UI / 明亮照片 / 数据图表）",
    "notes": ["值得注意的视觉细节"]
  },
  "uncertainty": ["看不清或不确定的内容，如实列出；没有则为空数组"]
}

硬性要求：
1. 所有字段必须存在；没有内容就填 null 或空数组
2. OCR 必须逐字准确，不确定的字写进 uncertainty，绝不编造
3. 界面截图以 ocr 和 layout 为分析重点；照片以 semantics 和 visual 为重点
4. 这是给纯文本模型读的证据，宁可少写也不许编造`;

// —— 深度校验（ModLens v2 同款：结构 + 嵌套类型全部检查）——
function isStr(v) { return typeof v === 'string' }
function isArr(v) { return Array.isArray(v) }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }

function deepValidate(obj) {
  // 顶层六字段必须存在
  const required = ['summary', 'ocr', 'layout', 'semantics', 'visual', 'uncertainty']
  for (const key of required) {
    if (!(key in obj)) return false
  }
  // summary: string
  if (!isStr(obj.summary)) return false
  // ocr: { full_text: string, lines: [{ text: string, language?: string }] }
  if (!isObj(obj.ocr) || !isStr(obj.ocr.full_text) || !isArr(obj.ocr.lines)) return false
  if (!obj.ocr.lines.every((l) => isObj(l) && isStr(l.text))) return false
  // layout: { regions: [object] }（type/reading_order/text 不强校验，缺 regions 即失败）
  if (!isObj(obj.layout) || !isArr(obj.layout.regions)) return false
  if (!obj.layout.regions.every((r) => isObj(r))) return false
  // semantics: { scene: string, entities: [object], relations: [object] }
  if (!isObj(obj.semantics) || !isStr(obj.semantics.scene) ||
      !isArr(obj.semantics.entities) || !isArr(obj.semantics.relations)) return false
  if (!obj.semantics.entities.every((e) => isObj(e))) return false
  if (!obj.semantics.relations.every((r) => isObj(r))) return false
  // visual: { dominant_colors: [string], style: string, notes: [string] }
  if (!isObj(obj.visual) || !isArr(obj.visual.dominant_colors) ||
      !isStr(obj.visual.style) || !isArr(obj.visual.notes)) return false
  if (!obj.visual.dominant_colors.every((c) => isStr(c))) return false
  if (!obj.visual.notes.every((n) => isStr(n))) return false
  // uncertainty: [string]
  if (!isArr(obj.uncertainty)) return false
  if (!obj.uncertainty.every((u) => isStr(u))) return false
  return true
}

function parseStructured(raw) {
  let text = String(raw || '').trim()
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence) text = fence[1].trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < 0) return null
  let obj
  try {
    obj = JSON.parse(text.slice(start, end + 1))
  } catch (_) {
    return null
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  if (!deepValidate(obj)) return null
  return obj
}

function buildPrompt(input) {
  const structured = input.structured !== false
  const base = structured
    ? STRUCTURED_SCHEMA
    : '请详细描述这张图片的内容，包括画面主体、文字（OCR）、颜色、布局和任何值得注意的细节。'
  if (!input.prompt) return { text: base, structured }
  return { text: structured ? input.prompt + '\n\n' + base : input.prompt, structured }
}

function finalizeOutput(rawResponse, model, provider, meta, structured) {
  const out = Object.assign({ ok: true, model, provider }, meta)
  if (!structured) {
    out.response = rawResponse
    return out
  }
  const parsed = parseStructured(rawResponse)
  if (parsed) {
    out.structured = true
    out.response = JSON.stringify(parsed, null, 2)
  } else {
    out.structured = false
    out.response = rawResponse
    out.warning = '模型未返回合法结构化 JSON，已回退原始文本'
  }
  return out
}

async function loadImage(input, timeoutMs) {
  if (input.image_path) {
    try {
      const buf = fs.readFileSync(input.image_path);
      return { buffer: buf, mime: detectMime(input.image_path, buf) };
    } catch (e) {
      return fail('cannot read image file "' + input.image_path + '": ' + e.message);
    }
  }
  if (input.image_url) {
    try {
      const res = await fetch(input.image_url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return fail('image download failed: HTTP ' + res.status);
      const maxBytes = 25 * 1024 * 1024;
      const contentLength = Number(res.headers.get('content-length') || 0);
      if (contentLength > maxBytes) return fail('image too large: ' + contentLength + ' bytes');
      const buf = Buffer.from(await res.arrayBuffer());
      return { buffer: buf, mime: detectMime(input.image_url, buf) };
    } catch (e) {
      return fail('image download failed: ' + e.message);
    }
  }
  return fail('provide image_path or image_url');
}

(async () => {
  const timeoutMs = input.timeout_ms || 300000;
  const { text: prompt, structured } = buildPrompt(input);

  // ---- resolve backend ----
  const envKey = process.env.VISION_API_KEY || process.env.OPENAI_API_KEY || process.env.SILICONFLOW_API_KEY || '';
  const key = input.api_key || envKey;
  let provider = input.provider || 'auto';
  if (provider === 'auto') provider = key ? 'openai' : 'ollama';

  const { buffer, mime } = await loadImage(input, timeoutMs);
  if (!buffer || buffer.length === 0) return fail('image is empty');
  if (buffer.length > 25 * 1024 * 1024) return fail('image too large: ' + buffer.length + ' bytes (max 25MB)');
  const base64 = buffer.toString('base64');

  // ---- Ollama backend (local, free) ----
  if (provider === 'ollama') {
    const model = input.model || 'qwen3.5:4b';
    const ollama = input.base_url || 'http://127.0.0.1:11434';
    let body;
    try {
      const res = await fetch(ollama + '/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          prompt,
          images: [base64],
          stream: false,
          think: false,
          format: structured ? 'json' : undefined,
          options: { num_predict: input.num_predict || 2048 },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        let detail = '';
        try { detail = (await res.text()).slice(0, 500); } catch (_) {}
        if (res.status === 404 && /model/i.test(detail)) {
          return fail('model "' + model + '" is not installed. Run: ollama pull ' + model);
        }
        return fail('ollama error HTTP ' + res.status + ': ' + detail);
      }
      body = await res.json();
    } catch (e) {
      return fail('ollama request failed (is "ollama serve" running?): ' + e.message);
    }
    const response = String(body.response || '').trim();
    if (!response && body.thinking) {
      return fail('model only produced thinking output; use a vision-capable model or enable think');
    }
    process.stdout.write(JSON.stringify(finalizeOutput(response, body.model || model, 'ollama', {
      total_ms: body.total_duration ? Math.round(body.total_duration / 1e6) : undefined,
      prompt_tokens: body.prompt_eval_count,
      eval_tokens: body.eval_count,
    }, structured)));
    return;
  }

  // ---- OpenAI-compatible backend (cloud vendors) ----
  if (!key) return fail('openai provider requires an API key: set VISION_API_KEY / OPENAI_API_KEY / SILICONFLOW_API_KEY, or pass api_key');
  const baseUrl = (input.base_url || process.env.VISION_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = input.model || process.env.VISION_MODEL || 'gpt-4o-mini';
  let body;
  const chatPayload = (withFormat) => ({
    model,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + base64 } },
      ],
    }],
    max_tokens: input.num_predict || 2048,
    ...(withFormat ? { response_format: { type: 'json_object' } } : {}),
  });
  const sendChat = async (payload) => {
    const res = await fetch(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + key,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 500); } catch (_) {}
      throw new Error('api error HTTP ' + res.status + ' at ' + baseUrl + ': ' + detail);
    }
    return res.json();
  };
  try {
    try {
      body = await sendChat(chatPayload(structured));
    } catch (e) {
      // 服务不支持 response_format（常见于 vLLM 旧版 / 部分内网网关）→ 重试一次不带
      if (structured && /HTTP 4\d\d/.test(String(e.message))) {
        body = await sendChat(chatPayload(false));
      } else {
        throw e;
      }
    }
  } catch (e) {
    return fail('api request failed (' + baseUrl + '): ' + e.message);
  }
  const content = body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
  const usage = body.usage || {};
  process.stdout.write(JSON.stringify(finalizeOutput(String(content || '').trim(), body.model || model, 'openai', {
    prompt_tokens: usage.prompt_tokens,
    eval_tokens: usage.completion_tokens,
  }, structured)));
})().catch((e) => fail(e && e.stack || String(e)));
