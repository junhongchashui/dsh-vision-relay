// =============================================================
// vision-relay — 零修改、零切换的图片中转插件
// DeepSeek Harness (dsh) 持久插件（经 cordis.patch.yml 挂载）
//
// 做什么：
//   1. 注册包装 provider「opencode-go-vision」：模型能力声明支持图片
//      → DSH 准入放行，用户无需切换模型选择器（默认模型直接指向它）
//   2. 请求时把消息里的图片块转换为「本地路径 + 调用 vision_analyze」
//      的文本，委托给上游 opencode-go 路由 → 主模型不接触图片
//      → 主模型调用 vision_analyze 工具读取图片
//   3. 注册 vision_analyze 工具：复用 webtools/vision_bridge.js
//      （内网 OpenAI 兼容 API + 本地 Ollama 双后端）
//
// 不修改任何 dsh 核心代码；日志保留原生图片块（仅 wire 消息转换）。
// =============================================================

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const name = 'vision-relay'
export const inject = ['tools', 'llm', 'attachments']

// —— 配置 ——
const CONFIG = {
  // 上游 provider 路由（被包装的真实模型路由）
  upstream: 'opencode-go',
  // 包装 provider 的 id（默认模型指向它）
  providerId: 'opencode-go-vision',
  // vision_bridge.js 绝对路径（内网 API + Ollama 双后端）
  bridgeDir: 'D:/DeepSeekharness/deepseek工作文件夹/webtools',
  // Node 可执行文件
  nodePath: 'node',
}

const BRIDGE = CONFIG.bridgeDir.replace(/\\+$/, '') + '/vision_bridge.js'
const ATTACH_ROOT = resolve(join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'attachments', 'v1'))

// —— 图片块 → 本地路径 ——
function imagePathOf(block) {
  const ref = block && block.attachment
  if (!ref) return undefined
  const sha = String(ref.attachmentId || '').replace(/^sha256:/, '')
  if (!/^[0-9a-f]{64}$/i.test(sha)) return undefined
  const p = resolve(join(ATTACH_ROOT, 'objects', sha.slice(0, 2), sha))
  return existsSync(p) ? p : undefined
}

// —— 请求时转换：图片块 → 文本引用 ——
function convertMessages(messages) {
  let changed = false
  const out = []
  for (const message of messages) {
    if (!Array.isArray(message.content) || !message.content.some((b) => b && b.type === 'image')) {
      out.push(message)
      continue
    }
    const content = message.content.map((block) => {
      if (!block || block.type !== 'image') return block
      changed = true
      const p = imagePathOf(block)
      if (!p) {
        return {
          type: 'text',
          text: '[图片附件] 用户发来一张图片，但附件文件未能解析。请告知用户重新发送图片。',
        }
      }
      return {
        type: 'text',
        text:
          `[图片附件] 用户发来一张图片，已保存为本地文件：${p}。` +
          `你使用的模型不能直接查看图片，请调用 vision_analyze 工具` +
          `（image_path 参数传 "${p}"）查看并分析这张图片，再结合图片内容回答用户。`,
      }
    })
    out.push({ ...message, content })
  }
  return changed ? out : messages
}

// —— vision_analyze 工具执行（spawn vision_bridge.js）——
function runBridge(input, signal, stdoutCap) {
  return new Promise((resolvePromise, rejectPromise) => {
    const node = CONFIG.nodePath && CONFIG.nodePath !== 'node'
      ? CONFIG.nodePath
      : process.execPath
    const child = spawn(node, [BRIDGE], {
      cwd: CONFIG.bridgeDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
      if (stdout.length > stdoutCap) stdout = stdout.slice(-stdoutCap)
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
      if (stderr.length > 65536) stderr = stderr.slice(-65536)
    })
    child.on('error', (error) => finish(rejectPromise, error))
    child.on('close', (code) => {
      if (code !== 0) {
        finish(rejectPromise, new Error(`vision bridge exited ${code}: ${(stderr || stdout).trim().slice(0, 500)}`))
        return
      }
      const start = stdout.indexOf('{')
      const end = stdout.lastIndexOf('}')
      if (start < 0 || end < 0) {
        finish(rejectPromise, new Error(`vision bridge produced no JSON: ${stdout.trim().slice(0, 300)}`))
        return
      }
      try {
        finish(resolvePromise, JSON.parse(stdout.slice(start, end + 1)))
      } catch (error) {
        finish(rejectPromise, error)
      }
    })
    if (signal) {
      const onAbort = () => child.kill()
      signal.addEventListener('abort', onAbort, { once: true })
      child.on('close', () => signal.removeEventListener('abort', onAbort))
    }
    child.stdin.end(JSON.stringify(input))
  })
}

// —— 包装 provider：声明图片输入 + 请求时转换 ——
function registerVisionProvider(ctx) {
  if (typeof ctx.llm?.registerAdapter !== 'function' || typeof ctx.llm?.stream !== 'function') {
    console.error('[vision-relay] llm adapter registration surface unavailable; degrading to tool-only')
    return
  }
  const withVision = (info) => ({
    ...info,
    provider: CONFIG.providerId,
    inputModalities: ['text', 'image'],
  })
  try {
    ctx.llm.registerAdapter([CONFIG.providerId], {
      providerInfo(provider) {
        return { id: provider, name: CONFIG.upstream }
      },
      providerRetryPolicy() {
        return undefined
      },
      async listModels(_provider, signal) {
        try {
          const models = await ctx.llm.listModels(CONFIG.upstream, signal)
          return models.map((model) => withVision({ ...model, id: model.id }))
        } catch {
          return []
        }
      },
      async resolveModel(_provider, model, signal) {
        const info = await ctx.llm.resolveModelInfo(CONFIG.upstream, model, signal)
        return { ...withVision(info), id: model }
      },
      stream(options) {
        const messages = convertMessages(options.messages)
        return ctx.llm.stream({ ...options, provider: CONFIG.upstream, messages })
      },
    })
  } catch (error) {
    console.error(`[vision-relay] vision provider registration skipped: ${error}`)
  }
}

export function apply(ctx) {
  registerVisionProvider(ctx)

  // —— vision_analyze 工具 ——
  ctx.tools.register({
    name: 'vision_analyze',
    description:
      '识别并分析一张图片：支持本地图片路径或图片 URL，通过多模态模型分析图片。' +
      '默认返回结构化 JSON 证据（ModLens v2 风格）：summary 总结、ocr 逐字转录（full_text+lines）、layout 布局区域（title/table/chart 等+阅读顺序）、semantics 场景/实体/关系、visual 颜色/风格、uncertainty 不确定项。' +
      '当结构化解析失败时 structured=false 并返回原始文本。' +
      '后端自动切换：优先内网 OpenAI 兼容 API（qwen3.6-35b-a3b），无 key 回退本地 Ollama。' +
      '当用户发来图片、需要理解截图/照片/图表/表情包，或需要识别图片中的文字时使用。',
    parameters: {
      type: 'object',
      properties: {
        image_path: {
          type: 'string',
          description: '本地图片文件的绝对路径。与 image_url 二选一。',
        },
        image_url: {
          type: 'string',
          description: '图片的网络 URL（https/http）。与 image_path 二选一。',
        },
        prompt: {
          type: 'string',
          description: '对图片的具体问题或分析要求，如“这张图里有哪些文字？”。不填则默认详细描述。',
        },
        model: {
          type: 'string',
          description: '模型名。云端默认 qwen3.6-35b-a3b；本地默认 qwen3.5:4b。',
        },
        provider: {
          type: 'string',
          enum: ['auto', 'ollama', 'openai'],
          description: '后端：auto（默认）、ollama（本地）、openai（云端 OpenAI 兼容 API）。',
        },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    timeoutMs: 300000,
    async execute(args, exec) {
      if (!args || (!args.image_path && !args.image_url)) {
        throw new Error('vision_analyze needs image_path or image_url')
      }
      const result = await runBridge({
        image_path: args.image_path,
        image_url: args.image_url,
        prompt: args.prompt,
        model: args.model,
        provider: args.provider || 'auto',
      }, exec && exec.signal, 262144)
      return result
    },
  })

  // —— image-recognition 技能 ——
  const skills = ctx.get('skills')
  if (skills) {
    ctx.effect(() => skills.register({
      name: 'image-recognition',
      description: '图像识别技能：多模态模型分析图片，云端 OpenAI 兼容 API + 本地 Ollama 双后端自动切换。',
      whenToUse: '需要理解图片内容、识别图片文字、分析截图/照片/图表时。',
      source: 'runtime',
      content:
        '当你需要理解一张图片时（用户发来图片、图片路径、或图片 URL），调用 vision_analyze 工具。\n\n' +
        '- vision_analyze 接受 image_path（本地绝对路径）或 image_url（网络 URL）之一，可选 prompt 指定问题。\n' +
        '- 后端自动选择：默认走内网 OpenAI 兼容 API（qwen3.6-35b-a3b）；内网不可达时回退本地 Ollama（qwen3.5:4b）。\n' +
        '- 返回 { ok, response, structured, model, provider }。\n\n' +
        '【结构化证据消费指南】当 structured=true 时，response 是 JSON 证据，按以下方式使用：\n' +
        '1. summary —— 直接引用作为一句话总结。\n' +
        '2. ocr.full_text / ocr.lines —— 引用具体文字时逐字使用；需要回答"图里有什么字/按钮/菜单"时以它为准。\n' +
        '3. layout.regions —— 需要描述页面结构、阅读顺序、某区域内容时使用（type 表明区域类型）。\n' +
        '4. semantics.entities / relations —— 回答"图里有什么对象/数字/关系"时使用。\n' +
        '5. visual.dominant_colors / style / notes —— 回答"什么风格/颜色"时使用。\n' +
        '6. uncertainty —— 非空时必须如实转述"哪些内容看不清"，绝不替模型编造。\n' +
        '当 structured=false 时，response 是普通文本描述，直接使用。',
    }))
  }
}
