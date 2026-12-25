/**
 * dsh-plugin-photoshop — SenseNova (日日新) client.
 *
 * Photoshop AI (Generative Fill, Neural Filters) is not available on the
 * installation this plugin targets, so the AI side of the plugin talks to the
 * SenseNova open platform instead: an OpenAI-shaped API at
 * `https://token.sensenova.cn/v1` that offers image generation, image editing
 * and a vision/chat endpoint.
 *
 * Three model roles are used, and they are not interchangeable:
 *
 *   image   a generation-and-edit model; `images/edits` needs it to accept a
 *           reference image, and it returns RGB only (never alpha), because
 *           diffusion models have no alpha channel.
 *   vision  a multimodal chat model, used to read an image (reverse-engineer a
 *           prompt, OCR a poster, plan layers).
 *   plan    a chat model with reasoning switched off, used where the reply must
 *           be machine-readable JSON rather than prose.
 *
 * Everything here is zero-dependency: `node:https`, `node:tls` and `node:net`
 * only, the same stance as the rest of the plugin. Network access from the DSH
 * host process is normally direct; `HTTPS_PROXY` (or `SENSENOVA_PROXY`) is
 * honoured when the machine sits behind one, which on Windows is common enough
 * that not supporting it would make the feature look broken.
 *
 * The API key is read from the environment or from the DSH credentials file,
 * never from the plugin's own files — see {@link resolveApiKey}.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as netConnect } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'

/** Host the SenseNova OpenAI-compatible API lives on. */
export const API_HOST = 'token.sensenova.cn'

/** Base URL including the version segment; override with `SENSENOVA_BASE_URL`. */
export const DEFAULT_BASE_URL = `https://${API_HOST}/v1`

/**
 * Model roles this plugin uses. `sensenova-u1.6-lite` generates and edits in
 * one model; the two chat models differ in whether reasoning is useful (it is
 * not, for either — but the vision one is also the faster of the two).
 */
export const MODELS = {
  image: 'sensenova-u1.6-lite',
  vision: 'sensenova-6.8-flash-lite',
  plan: 'sensenova-6.9-flash',
}

/** Longest single request the plugin will wait for; image edits are 20-60s. */
const REQUEST_TIMEOUT_MS = 240000

/** How many times a 429 / 5xx is retried before the failure is reported. */
const RETRY_LIMIT = 2

/**
 * Read the API key from, in order: the explicit argument, `SENSENOVA_API_KEY`,
 * then `~/.dsh/.credentials.yaml` (where the DSH runtime keeps provider keys).
 *
 * The credentials file is parsed line-wise rather than as YAML: the plugin has
 * no YAML dependency and the one key it needs is always a flat `NAME: "value"`
 * mapping. A missing file is not an error — it just means no key.
 *
 * @param {string} [explicit] - key already resolved by the caller, if any.
 * @returns {string|undefined} the key without quotes, or undefined.
 */
export function resolveApiKey(explicit) {
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim()
  const fromEnv = process.env.SENSENOVA_API_KEY
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  const file = join(homedir(), '.dsh', '.credentials.yaml')
  if (!existsSync(file)) return undefined
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    return undefined
  }
  const match = /^\s*SENSENOVA_API_KEY\s*:\s*(.+?)\s*$/m.exec(text)
  if (!match) return undefined
  const value = match[1].replace(/^['"]|['"]$/g, '').trim()
  return value === '' ? undefined : value
}

/**
 * Report whether the plugin can call the API at all, without making a request.
 * @returns {{ available: boolean, key: boolean, baseUrl: string, models: object }}
 */
export function describeClient() {
  return {
    available: resolveApiKey() !== undefined,
    key: resolveApiKey() !== undefined,
    baseUrl: baseUrl(),
    models: { ...MODELS },
  }
}

/**
 * The base URL in use, without a trailing slash.
 * @returns {string}
 */
export function baseUrl() {
  const configured = process.env.SENSENOVA_BASE_URL
  const raw = typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : DEFAULT_BASE_URL
  return raw.replace(/\/+$/, '')
}

/**
 * Resolve the proxy to tunnel through, if any. `SENSENOVA_PROXY` wins over the
 * generic variables so a single misconfigured shell cannot redirect the key.
 * @returns {{host: string, port: number}|null} proxy address, or null for direct.
 */
function resolveProxy() {
  const raw = process.env.SENSENOVA_PROXY
    || process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const url = new URL(raw.trim())
    const port = url.port === '' ? 8080 : Number(url.port)
    if (!Number.isFinite(port) || port <= 0) return null
    return { host: url.hostname, port }
  } catch (error) {
    return null
  }
}

/**
 * Open a CONNECT tunnel through the proxy and wrap it in TLS.
 * @param {{host: string, port: number}} proxy - the proxy to dial.
 * @param {string} host - the API host to reach through it.
 * @param {number} port - the API port.
 * @param {number} timeoutMs - give up after this long.
 * @returns {Promise<import('node:tls').TLSSocket>} a socket ready for http.request.
 */
function tunnel(proxy, host, port, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = netConnect({ host: proxy.host, port: proxy.port })
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      socket.destroy()
      rejectPromise(error)
    }
    socket.setTimeout(timeoutMs, () => fail(new Error(`proxy ${proxy.host}:${proxy.port} timed out`)))
    socket.on('error', (error) => fail(new Error(`proxy ${proxy.host}:${proxy.port} failed: ${error.message}`)))
    socket.on('connect', () => {
      socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`)
    })
    let head = Buffer.alloc(0)
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk])
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) return
      const status = head.subarray(0, end).toString('latin1')
      const code = Number(/^HTTP\/1\.[01] (\d{3})/.exec(status)?.[1] ?? 0)
      if (code !== 200) {
        fail(new Error(`proxy refused CONNECT (${status.split('\r\n')[0] || 'no status'})`))
        return
      }
      socket.removeListener('data', onData)
      socket.setTimeout(0)
      const secure = tlsConnect({ socket, servername: host })
      settled = true
      secure.once('error', rejectPromise)
      secure.once('secureConnect', () => {
        secure.removeListener('error', rejectPromise)
        resolvePromise(secure)
      })
    }
    socket.on('data', onData)
  })
}

/**
 * POST a JSON body to the API and parse the reply.
 *
 * Retries 429 and 5xx up to {@link RETRY_LIMIT} times with a short backoff,
 * because the platform's rate limiting is quota-based and a burst of edits
 * easily trips it. 4xx other than 429 is never retried: a bad key or a bad
 * size is not going to fix itself.
 *
 * @param {string} path - path below the base URL, e.g. `/images/edits`.
 * @param {object} body - JSON body.
 * @param {{key?: string, timeoutMs?: number}} [options] - overrides.
 * @returns {Promise<object>} the parsed JSON reply.
 */
export async function postJson(path, body, options = {}) {
  const key = resolveApiKey(options.key)
  if (key === undefined) {
    throw new Error(
      'no SenseNova API key: set SENSENOVA_API_KEY, add it to ~/.dsh/.credentials.yaml, '
      + 'or pass api_key. Get one at https://platform.sensenova.cn',
    )
  }
  const url = new URL(baseUrl() + path)
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  let lastError
  for (let attempt = 0; attempt <= RETRY_LIMIT; attempt += 1) {
    try {
      return await postOnce(url, body, key, timeoutMs)
    } catch (error) {
      lastError = error
      const status = error.status
      const retryable = status === 429 || (typeof status === 'number' && status >= 500)
      if (!retryable || attempt === RETRY_LIMIT) throw error
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)))
    }
  }
  throw lastError
}

/**
 * One request/response cycle, including the proxy tunnel when configured.
 * @param {URL} url - absolute endpoint.
 * @param {object} body - JSON body.
 * @param {string} key - bearer token.
 * @param {number} timeoutMs - request budget.
 * @returns {Promise<object>} parsed JSON.
 */
async function postOnce(url, body, key, timeoutMs) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  const proxy = resolveProxy()
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port)
  const secure = url.protocol === 'https:'
  const send = secure ? httpsRequest : httpRequest
  let socket
  if (proxy !== null) socket = await tunnel(proxy, url.hostname, port, timeoutMs)
  return new Promise((resolvePromise, rejectPromise) => {
    const request = send({
      protocol: url.protocol,
      hostname: url.hostname,
      port,
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        Authorization: `Bearer ${key}`,
      },
      agent: socket === undefined ? undefined : false,
      ...(socket === undefined ? {} : { createConnection: () => socket }),
    }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        const status = response.statusCode ?? 0
        if (status >= 200 && status < 300) {
          try {
            resolvePromise(JSON.parse(text))
          } catch (error) {
            rejectPromise(new Error(`the API returned non-JSON (${status}): ${text.slice(0, 160)}`))
          }
          return
        }
        const described = describeApiError(status, text)
        const error = new Error(described)
        error.status = status
        rejectPromise(error)
      })
    })
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`the request timed out after ${Math.round(timeoutMs / 1000)}s`))
    })
    request.on('error', (error) => {
      const code = error.code ? ` (${error.code})` : ''
      const proxyNote = proxy === null ? '' : ` — via proxy ${proxy.host}:${proxy.port}`
      const error2 = new Error(`${error.message}${code}${proxyNote}`)
      error2.status = error.status
      rejectPromise(error2)
    })
    request.write(payload)
    request.end()
  })
}

/**
 * Turn an API error body into something a human can act on.
 * @param {number} status - HTTP status.
 * @param {string} body - raw response text.
 * @returns {string} the message to throw.
 */
function describeApiError(status, body) {
  let detail = ''
  try {
    const parsed = JSON.parse(body)
    detail = parsed?.error?.message ?? parsed?.error?.code ?? parsed?.message ?? ''
  } catch (error) {
    detail = String(body ?? '').slice(0, 160)
  }
  if (status === 401 || status === 403) {
    return `the SenseNova API key was rejected (HTTP ${status})${detail === '' ? '' : `: ${detail}`}`
  }
  if (status === 429) {
    return `rate limited or out of credit (HTTP 429)${detail === '' ? '' : `: ${detail}`}`
  }
  return `HTTP ${status}${detail === '' ? '' : `: ${detail}`}`
}

/**
 * Pull the text out of a chat completion, tolerating the two shapes the
 * platform returns (a plain string, or an array of content blocks).
 * @param {object} response - the parsed completion.
 * @returns {string} the assistant text, '' when there is none.
 */
export function chatText(response) {
  const content = response?.choices?.[0]?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((block) => (block?.type === 'text' ? (block.text ?? '') : '')).join('')
  }
  return ''
}

/**
 * Call `/chat/completions` and return the assistant text.
 *
 * Reasoning is switched off by default: on this platform the reasoning tokens
 * are drawn from the same `max_completion_tokens` budget, so leaving it on is
 * how a planner returns an empty string with `finish_reason: length`. When the
 * gateway rejects the parameter the request is retried without it, and a
 * truncated reply is re-asked with a larger budget rather than being parsed
 * half-finished.
 *
 * @param {Array<{role: string, content: unknown}>} messages - the conversation.
 * @param {{model?: string, maxTokens?: number, noThink?: boolean, timeoutMs?: number,
 *   images?: string[]}} [options] - model and budget overrides.
 * @returns {Promise<{text: string, finish: string, model: string}>} the reply.
 */
export async function chat(messages, options = {}) {
  const model = options.model ?? MODELS.vision
  const key = options.apiKey
  const maxTokens = options.maxTokens
  let budget = maxTokens
  let body = { model, messages }
  if (budget !== undefined) body.max_completion_tokens = budget
  if (options.noThink !== false) body.reasoning_effort = 'none'

  const send = async () => {
    try {
      return await postJson('/chat/completions', body, { key, timeoutMs: options.timeoutMs })
    } catch (error) {
      const message = String(error.message ?? '')
      if (/reasoning_effort/i.test(message) && body.reasoning_effort !== undefined) {
        delete body.reasoning_effort
        body.thinking = { type: 'disabled' }
        return await postJson('/chat/completions', body, { key, timeoutMs: options.timeoutMs })
      }
      if (/thinking/i.test(message) && body.thinking !== undefined) {
        delete body.thinking
        return await postJson('/chat/completions', body, { key, timeoutMs: options.timeoutMs })
      }
      if (/max_completion_tokens|unknown|unsupported|invalid/i.test(message) && budget !== undefined) {
        delete body.max_completion_tokens
        budget = undefined
        return await postJson('/chat/completions', body, { key, timeoutMs: options.timeoutMs })
      }
      throw error
    }
  }

  let response = await send()
  let text = chatText(response)
  let finish = String(response?.choices?.[0]?.finish_reason ?? '')
  for (let attempt = 0; finish === 'length' && budget !== undefined && attempt < 2; attempt += 1) {
    budget = maxTokens * (attempt + 2)
    body.max_completion_tokens = budget
    response = await send()
    const retried = chatText(response)
    if (retried.length > text.length) text = retried
    finish = String(response?.choices?.[0]?.finish_reason ?? '')
  }
  return { text: text.trim(), finish, model }
}

/**
 * Ask for one image.
 *
 * With `images` the request goes to `images/edits` (the model redraws the
 * reference), without it to `images/generations` (text to image). `size` is
 * `2K`, `4K`, `auto` or an explicit `WxH` where both sides are multiples of 32
 * between 512 and 4096. The reply is requested as base64 so the plugin never
 * depends on a 24-hour temporary URL.
 *
 * @param {{prompt: string, images?: string[], size?: string, model?: string,
 *   watermark?: boolean, timeoutMs?: number}} request - the generation request.
 * @returns {Promise<{b64: string, mime: string, model: string, size: string}>}
 *   the image bytes as base64 plus what the API reported.
 */
export async function generateImage(request) {
  const model = request.model ?? MODELS.image
  const images = request.images ?? []
  const editing = images.length > 0
  const body = {
    model,
    prompt: request.prompt,
    n: 1,
    watermark: request.watermark === true,
    prompt_extend: false,
    response_format: 'b64_json',
  }
  if (editing) {
    body.images = images.map((url) => ({ image_url: url }))
    body.size = request.size ?? 'auto'
  } else {
    body.size = request.size ?? '2K'
  }
  const response = await postJson(editing ? '/images/edits' : '/images/generations', body, {
    key: request.apiKey,
    timeoutMs: request.timeoutMs,
  })
  const item = response?.data?.[0] ?? response?.images?.[0] ?? {}
  let b64 = item.b64_json ?? item.b64 ?? ''
  if (typeof b64 !== 'string' || b64 === '') {
    if (typeof item.url === 'string' && item.url !== '') {
      b64 = (await downloadBinary(item.url, request.timeoutMs)).toString('base64')
    } else {
      throw new Error('the API returned neither b64_json nor a url for the image')
    }
  }
  return {
    b64,
    mime: item.mime_type ?? 'image/png',
    model,
    size: body.size,
  }
}

/**
 * GET a binary resource (the temporary image URL, when that is all the API
 * returns) and hand back a Buffer.
 * @param {string} url - absolute URL to fetch.
 * @param {number} [timeoutMs] - request budget.
 * @returns {Promise<Buffer>} the response body.
 */
export function downloadBinary(url, timeoutMs = REQUEST_TIMEOUT_MS) {
  const target = new URL(url)
  const port = target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : Number(target.port)
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest
  const proxy = resolveProxy()
  return (async () => {
    let socket
    if (proxy !== null) socket = await tunnel(proxy, target.hostname, port, timeoutMs)
    return new Promise((resolvePromise, rejectPromise) => {
      const request = send({
        protocol: target.protocol,
        hostname: target.hostname,
        port,
        path: target.pathname + target.search,
        method: 'GET',
        agent: socket === undefined ? undefined : false,
        ...(socket === undefined ? {} : { createConnection: () => socket }),
      }, (response) => {
        if (response.statusCode !== 200) {
          rejectPromise(new Error(`downloading the generated image failed (HTTP ${response.statusCode})`))
          response.resume()
          return
        }
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => resolvePromise(Buffer.concat(chunks)))
      })
      request.setTimeout(timeoutMs, () => request.destroy(new Error('the image download timed out')))
      request.on('error', rejectPromise)
      request.end()
    })
  })()
}

/**
 * Write base64 image bytes to a file, creating the directory when needed.
 *
 * The write goes to `<name>.part` first and is renamed afterwards: a stream cut
 * off mid-response would otherwise leave a truncated PNG that Photoshop opens
 * as a broken layer.
 *
 * @param {string} b64 - base64 payload, with or without a data-URL prefix.
 * @param {string} path - destination file.
 * @returns {string} the path written.
 */
export function writeImage(b64, path) {
  const payload = b64.replace(/^data:[^;]+;base64,/, '')
  const buffer = Buffer.from(payload, 'base64')
  if (buffer.length < 8) throw new Error('the generated image is empty')
  mkdirSync(dirname(path), { recursive: true })
  const partial = `${path}.part`
  writeFileSync(partial, buffer)
  renameSync(partial, path)
  return path
}

/**
 * Remove a file, ignoring every failure: it is a temporary artefact and a
 * missing one is the normal case.
 * @param {string} path - file to remove.
 */
export function removeQuietly(path) {
  try {
    unlinkSync(path)
  } catch (error) { }
}

/**
 * A per-run working directory for reference images and generated output.
 * @param {string} [tag] - subdirectory name.
 * @returns {string} an existing directory path.
 */
export function workDir(tag = 'dsh-photoshop') {
  const dir = join(tmpdir(), tag)
  mkdirSync(dir, { recursive: true })
  return dir
}
