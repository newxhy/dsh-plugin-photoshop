/**
 * dsh-plugin-photoshop — prompt assets for the SenseNova (日日新) generation flow.
 *
 * These strings are not decoration: they were tuned over a dozen releases of
 * the Photoshop bridge and they are what makes the model return something
 * usable. They are kept verbatim and in Chinese because the model is prompted
 * in Chinese upstream; translating them would change the output.
 *
 * The module is pure data and pure functions — no network, no filesystem, no
 * Photoshop. Callers assemble the request; `lib/sensenova.js` sends it.
 *
 * Provenance: ps-sensenova-bridge v0.15.0 (MIT), files `panel.js` and
 * `styles.js`. The layer-planning contract follows SenseNova-Skills'
 * `sn-image-to-layers`, which is where the "split a flat image into
 * independently editable layers" idea comes from.
 */

/**
 * The six prompt chips the panel offers. `text` keeps its `<placeholder>`
 * markers so a caller can substitute before sending.
 * @type {Array<{label: string, text: string}>}
 */
export const PRESETS = [
  { label: '只改文字', text: '只修改画面中的文字：把「<原文字>」改为「<新文字>」，字号、字体、排版位置、光影、材质、背景完全不变，不重绘其他内容。' },
  { label: '换纯白底', text: '保持产品主体、角度、标签文字完全不变，背景换成纯白无缝底，柔光棚拍，底部保留极浅的接触阴影。' },
  { label: '换场景打光', text: '保持产品主体、标签文字和比例不变，背景换成<场景描述>，光线改成<光位与色温>，产品光影与新环境自然融合。' },
  { label: '去杂物补背景', text: '去掉画面里的杂物和多余元素，用周围背景自然补齐，保留产品与文字，构图、光影和色调不变。' },
  { label: '风格迁移', text: '把这张照片转换成<风格>：保留主体、构图、姿态和画幅比例不变，只改变画风与材质表现。' },
  { label: '产品入场景', text: '把第一张图里的产品放进当前场景：保持产品外观、标签文字和比例不变，光影与场景透视匹配。' },
]

/**
 * System prompt for reverse-engineering a prompt out of an existing image.
 * Five bracketed sections, no preamble, no invented detail.
 * @type {string}
 */
export const REVERSE_PROMPT_SYSTEM = [
  '你是资深图像提示词工程师，服务对象是 Photoshop 里的商汤日日新图像模型（生成 + 编辑一体）。',
  '看一张图，写一段可以直接投喂给这个模型的中文提示词。',
  '',
  '输出规则：',
  '1. 只输出提示词正文：不要开场白、不要解释、不要 Markdown 代码块。',
  '2. 固定五段，每段以方括号开头，各 1–3 句：',
  '   [主体与构图] 主体是什么、位置与占比、视角与景深、画面结构',
  '   [光线与色彩] 光源方向与软硬、色调倾向、明暗对比、氛围',
  '   [质感与细节] 材质、笔触或颗粒、边缘处理、值得保留的细节',
  '   [文字] 画面里清晰可读的文字逐条用「」原样抄下；看不清或没有就写「无可读文字」',
  '   [保持] 如果要基于这张图改图，必须保留的 2–3 个要点',
  '3. 只描述画面里真实存在的东西，不要脑补；不确定的细节写「约」或直接省略。',
  '4. 不要写「高清、8K、大师作品、获奖」这类空话，也不要写负面提示词。',
  '5. 画面是插画/手绘就用画种和笔触描述（水彩、蜡笔、厚涂、纸雕等），不要当成照片。',
].join('\n')

/**
 * System prompt for expanding a one-line request into a production prompt.
 * Facts the user stated are never replaced; only the gaps are filled.
 * @type {string}
 */
export const EXPAND_PROMPT_SYSTEM = [
  '你是图像提示词工程师，服务对象是 Photoshop 里的商汤日日新图像模型（生成 + 编辑一体）。',
  '用户会给一句话需求（有时附一段已有描述）。把它改写成一段可直接投喂给图像模型的中文提示词。',
  '',
  '规则：',
  '1. 只输出提示词正文：不要解释、不要寒暄、不要 Markdown 代码块。',
  '2. 保留用户的核心诉求和所有具体信息（产品、颜色、数量、要保留的文字），不要替换或编造具体事实。',
  '3. 用户没说的地方按品类常识补全：主体位置与占比、视角、背景、光线方向、色调、材质质感、画面风格。',
  '4. 用 3–5 个短段组织，每段以方括号开头（如 [主体与场景] [构图与视角] [光线与色彩] [材质与细节] [风格]），全文 200–350 字。',
  '5. 如果用户已给出较完整的描述，保留其结构，只补缺项、删冗余，不要推翻重写。',
  '6. 不写负面提示词，不写「高清、8K、大师作品」这类空话。',
].join('\n')

/**
 * System prompt for the layer planner: a flat image in, a machine-readable
 * `[{name, kind, box}]` array out, bottom layer first, normalised coordinates.
 * @type {string}
 */
export const LAYER_PLAN_SYSTEM = [
  '你是图像分层工程师。看一张海报或设计稿，把它拆成 3–8 个可独立编辑的图层。',
  '只输出一个 JSON 数组，不要解释、不要 Markdown 代码块。每项字段：',
  '{"name":"中文层名，不超过 8 字","kind":"background|text|object","box":[x,y,w,h]}',
  'box 是归一化坐标（0–1，相对整张图），按元素实际占据的矩形给，宁可略大不要漏边。',
  '顺序从底到顶；第一层必须是 background，覆盖整张图 [0,0,1,1]。',
  '文字一层一行，用内容命名（例如「标题·捞柏杏」）；不要拆得过碎。',
].join('\n')

/**
 * System prompt for the "rebuild" planner: instead of cutting every visual
 * element, it identifies what was *added on top* of an AI-generated scene — the
 * product shot, brand logo, copy — because the scene is rebuilt as one image
 * and the overlays are extracted from the original afterwards.
 * Ported from ps-sensenova-bridge v0.15.0 (REBUILD_SYSTEM) with one addition:
 * `align` lets the text layer honour the same field the box reader returns.
 * @type {string}
 */
export const REBUILD_SYSTEM = [
  '你是电商海报逆向分层师。这类海报通常是 AI 先生成一整块场景底图（背景、立体字、光影、地面反射、装饰物都在同一张场景里），再后期叠加商品、品牌 logo、文案。',
  '你的任务是识别「后期叠加层」，不要把所有视觉元素都拆成层。',
  '只输出一个 JSON 数组，不要解释、不要 Markdown 代码块。每项字段：',
  '{"name":"中文层名不超过8字","kind":"scene|object|logo|text|decoration","box":[x,y,w,h],"en":"英文简短名词短语，供图像编辑模型理解这一层是什么","text":"若是文字层写出准确内容，否则空字符串","color":"文字颜色十六进制如 #FFFFFF","style":"文字风格如 bold_italic / bold / regular","align":"left|center|right"}',
  'kind=text 的层会由 Photoshop 直接建立可编辑文字图层，所以 text 必填、多行用 \\n 换行、同行多列用多个空格分隔；color、style、align 也必填。',
  '纯图标、装饰线条、分隔竖线不是文字，必须单独列为 kind:"decoration" 的叠加层（en 写清图标内容），不要标成 text，也不要和文字合并；漏列会被场景底重建抹掉。',
  'box 是归一化坐标 0–1（小数，例如 [0.58,0.25,0.39,0.70]），x/y 是左上角、w/h 是宽高；不要用 0–1000 或像素值。',
  'box 宁可略大不要漏边，各叠加层的 box 之间尽量不要重叠。',
  '规则：第一项必须是 {"name":"场景底","kind":"scene","box":[0,0,1,1],"en":"","text":""}。',
  '后面只列最可能后期叠加的 1-7 个元素：真实商品（瓶/盒/袋）、品牌 logo、各处独立文案（包括底部系列署名）、图标/分隔线。',
  '场景里的立体字母、墙面、光束、地面反射、冰块、阴影属于场景底，绝对不要列为叠加层。',
  '拿不准是不是后期叠加的元素，宁可不列。按从底到顶排序。',
].join('\n')

/**
 * System prompt for reading text off an image, used when a layer is going to
 * become a real, editable Photoshop text layer.
 * @type {string}
 */
export const OCR_SYSTEM = [
  '你是图片文字转录员。只输出你确信能读出的文字，逐行一条，保留原文标点与大小写。',
  '不要翻译、不要解释、不要补全看不清的字；看不清就跳过这一条。',
  '完全读不出文字就只输出两个字：无',
].join('\n')

/**
 * System prompt for reading one cropped text box of a poster: the wording plus
 * the few style facts a Photoshop text layer needs to be born right — its
 * colour, weight and alignment. Replies with one JSON object.
 * @type {string}
 */
export const TEXT_BOX_SYSTEM = [
  '你在读一张从海报里裁出来的文字框。只输出一个 JSON 对象，不要解释、不要 Markdown 代码块：',
  '{"text":"框里的文字，逐行用 \\n 分隔","color":"#RRGGBB","bold":false,"italic":false,"align":"left|center|right"}',
  'color 是文字本身的主色，不是背景色；bold 是字重是否偏粗；italic 是字形是否右倾；align 是这段文字的排版对齐方式。',
  '看不清或框里没有文字：{"text":""}',
].join('\n')

/**
 * Parse the JSON object TEXT_BOX_SYSTEM asks for. Tolerates code fences and
 * leading prose the way parseLayerPlan does.
 * @param text - the model's raw reply.
 * @returns {{text: string, color: string, bold: boolean, italic: boolean, align: string}}
 */
export function parseTextBox(text) {
  const raw = stripCodeFence(String(text ?? ''))
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return { text: '', color: '#000000', bold: false, italic: false, align: 'left' }
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1))
    return {
      text: typeof parsed.text === 'string' ? parsed.text : '',
      color: typeof parsed.color === 'string' ? parsed.color : '#000000',
      bold: parsed.bold === true,
      italic: parsed.italic === true,
      align: typeof parsed.align === 'string' ? parsed.align : 'left',
    }
  } catch (error) {
    return { text: raw.trim().slice(0, 200), color: '#000000', bold: false, italic: false, align: 'left' }
  }
}

/** The aspect ratios the API accepts without complaint, as label → [w, h]. */
const RATIO_TABLE = [
  [1, 1, '1:1'], [4, 3, '4:3'], [3, 4, '3:4'], [16, 9, '16:9'], [9, 16, '9:16'],
  [3, 2, '3:2'], [2, 3, '2:3'], [8, 5, '8:5'], [4, 7, '4:7'],
]

/**
 * Name an aspect ratio the way a human would, for the prompt context block.
 * @param {number} width - region width in pixels.
 * @param {number} height - region height in pixels.
 * @returns {string} a label like `4:3`, or `1.37:1` when no standard ratio fits.
 */
export function aspectLabel(width, height) {
  if (!(width > 0 && height > 0)) return '未定'
  const ratio = width / height
  let best = ''
  let bestError = 9
  for (const [w, h, label] of RATIO_TABLE) {
    const error = Math.abs((w / h) / ratio - 1)
    if (error < bestError) {
      bestError = error
      best = label
    }
  }
  return bestError <= 0.06 ? best : `${ratio.toFixed(2)}:1`
}

/**
 * The little context line the expand step sends with the user's request.
 * @param {{width?: number, height?: number, hasReference?: boolean, layerName?: string}} facts
 *   what is being edited.
 * @returns {string} the context sentence.
 */
export function buildExpandContext(facts = {}) {
  const shape = aspectLabel(facts.width ?? 0, facts.height ?? 0)
  const mode = facts.hasReference === true ? '改图（有参考图）' : '文生图（无参考图）'
  const layer = typeof facts.layerName === 'string' && facts.layerName !== '' ? `；图层：${facts.layerName}` : ''
  return `画幅：${shape}；模式：${mode}${layer}。`
}

/**
 * Pick the legal API size whose aspect ratio is closest to a region's.
 *
 * The API takes sizes as `WxH` where both sides are multiples of 32 between 512
 * and 4096, with a ratio no steeper than 3:1. Clamping each side independently
 * is the mistake this function exists to avoid: a 446x684 region used to become
 * 512x672, which is 17% off in ratio, and the pasted result then looked
 * stretched sideways with everything shifted. Searching for the closest ratio
 * instead gives 960x1472 for that region (0.02% off), and 1888x3360 for
 * 944x1680 — an exact 2x, which scales back down with no resampling error.
 *
 * The area is capped at 6x the region (and at least 512 squared) so a small
 * selection does not ask for a 4096 image and spend a minute generating it.
 *
 * @param {number} width - region width in pixels.
 * @param {number} height - region height in pixels.
 * @param {object} [options] - `{minSide, maxSide, step, maxRatio, areaFactor}`.
 * @returns {string} a legal `WxH` size string, never null.
 */
export function legalApiSize(width, height, options = {}) {
  const minSide = options.minSide ?? 512
  const maxSide = options.maxSide ?? 4096
  const step = options.step ?? 32
  const maxRatio = options.maxRatio ?? 3
  const areaFactor = options.areaFactor ?? 6
  const safeWidth = width > 0 ? width : minSide
  const safeHeight = height > 0 ? height : minSide
  const wanted = safeWidth / safeHeight
  const maxArea = Math.max(minSide * minSide, safeWidth * safeHeight * areaFactor)

  let bestWidth = 0
  let bestHeight = 0
  let bestError = Number.POSITIVE_INFINITY
  let bestDiff = Number.POSITIVE_INFINITY
  for (let candidateWidth = minSide; candidateWidth <= maxSide; candidateWidth += step) {
    const candidateHeight = Math.round((candidateWidth * safeHeight) / safeWidth / step) * step
    if (candidateHeight < minSide || candidateHeight > maxSide) continue
    if (Math.max(candidateWidth, candidateHeight) > maxRatio * Math.min(candidateWidth, candidateHeight)) continue
    const area = candidateWidth * candidateHeight
    if (area > maxArea) continue
    const error = Math.abs(candidateWidth / candidateHeight / wanted - 1)
    const scaleDiff = Math.abs(Math.log(area / (safeWidth * safeHeight)))
    if (error < bestError - 1e-12 || (Math.abs(error - bestError) <= 1e-12 && scaleDiff < bestDiff)) {
      bestWidth = candidateWidth
      bestHeight = candidateHeight
      bestError = error
      bestDiff = scaleDiff
    }
  }
  if (bestWidth > 0) return `${bestWidth}x${bestHeight}`

  // Only reachable for a region steeper than 3:1; snapping each side is the
  // best that can be done, and the API's own error explains the rest.
  const width2 = Math.max(minSide, Math.min(maxSide, Math.round(safeWidth / step) * step))
  const height2 = Math.max(minSide, Math.min(maxSide, Math.round(safeHeight / step) * step))
  return `${width2}x${height2}`
}

/**
 * The size to ask for when the caller named an aspect ratio instead of a region.
 * @param {string} ratio - `1:1`, `4:3`, `16:9`, … .
 * @param {'2K'|'4K'} [sizeClass] - which long side to use.
 * @returns {string} a legal `WxH` size string.
 */
export function sizeForRatio(ratio, sizeClass = '2K') {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(ratio ?? '').trim())
  const long = sizeClass === '4K' ? 4096 : 2048
  if (!match) return `${long}x${long}`
  const width = Number(match[1])
  const height = Number(match[2])
  if (!(width > 0 && height > 0)) return `${long}x${long}`
  const snap = (value) => Math.max(512, Math.min(4096, Math.round(value / 32) * 32))
  if (width >= height) return `${snap(long)}x${snap((long * height) / width)}`
  return `${snap((long * width) / height)}x${snap(long)}`
}

/**
 * Strip the wrapping a chat model habitually adds: code fences, a leading
 * sentence, a trailing remark.
 * @param {string} text - raw model reply.
 * @returns {string} the fenced content, or the trimmed text.
 */
export function stripCodeFence(text) {
  const raw = String(text ?? '').trim()
  const fenced = /```[a-zA-Z]*\s*([\s\S]*?)```/.exec(raw)
  return (fenced === null ? raw : fenced[1]).trim()
}

/**
 * Parse the layer planner's reply into a plan this plugin can execute.
 *
 * The upstream planner returns a bare JSON array, but a chat model wraps it in
 * prose often enough that the array is located rather than assumed. Boxes are
 * normalised, clamped to the canvas, and dropped when they are degenerate — a
 * layer nobody can select is worse than one fewer layer.
 *
 * @param {string} text - the planner's raw reply.
 * @returns {{ok: boolean, layers: Array<{name: string, kind: string, box: number[]}>,
 *   reason: string}} the plan, or why there is none.
 */
export function parseLayerPlan(text) {
  const raw = String(text ?? '').trim()
  if (raw === '') return { ok: false, layers: [], reason: '正文为空（模型没输出内容）' }
  const fenced = stripCodeFence(raw)
  const start = fenced.indexOf('[')
  const end = fenced.lastIndexOf(']')
  if (start < 0 || end <= start) return { ok: false, layers: [], reason: '回复里没有 JSON 数组' }
  let parsed
  try {
    parsed = JSON.parse(fenced.slice(start, end + 1))
  } catch (error) {
    return { ok: false, layers: [], reason: `JSON 解析失败：${String(error.message ?? error)}` }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ok: false, layers: [], reason: '数组是空的' }
  }
  const layers = []
  for (const item of parsed) {
    if (layers.length >= 12) break
    const box = item?.box ?? item?.bbox ?? []
    if (!Array.isArray(box) || box.length !== 4) continue
    const clamp = (value) => Math.max(0, Math.min(1, Number(value) || 0))
    let [x, y, w, h] = box.map(clamp)
    if (!(w > 0.005 && h > 0.005)) continue
    if (x + w > 1) w = 1 - x
    if (y + h > 1) h = 1 - y
    layers.push({
      name: String(item?.name ?? `层${layers.length + 1}`).slice(0, 16),
      kind: String(item?.kind ?? 'object'),
      box: [x, y, w, h],
    })
  }
  if (layers.length === 0) return { ok: false, layers: [], reason: '数组里没有一个可用的 box' }
  return { ok: true, layers, reason: '' }
}

/**
 * Turn normalised boxes into pixel rectangles.
 * @param {Array<{box: number[]}>} layers - a parsed plan.
 * @param {number} width - canvas width in pixels.
 * @param {number} height - canvas height in pixels.
 * @returns {Array<object>} the same layers, with `rect` added in pixels.
 */
export function toPixelRects(layers, width, height) {
  return layers.map((layer) => {
    const [x, y, w, h] = layer.box
    return {
      ...layer,
      rect: {
        x: Math.round(x * width),
        y: Math.round(y * height),
        w: Math.max(1, Math.round(w * width)),
        h: Math.max(1, Math.round(h * height)),
      },
    }
  })
}

/**
 * Parse the "rebuild" planner's reply. Unlike the plain layer plan this one
 * always starts with a full-canvas scene layer, and each overlay carries what
 * the editor model needs to identify it (`en`), plus the wording/style of a
 * text overlay so no OCR pass is needed.
 *
 * @param {string} text - the planner's raw reply.
 * @returns {{ok: boolean, layers: Array<object>, reason: string}}
 */
export function parseRebuildPlan(text) {
  const raw = stripCodeFence(String(text ?? ''))
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start < 0 || end <= start) return { ok: false, layers: [], reason: '回复里没有 JSON 数组' }
  let parsed
  try {
    parsed = JSON.parse(raw.slice(start, end + 1))
  } catch (error) {
    return { ok: false, layers: [], reason: `JSON 解析失败：${String(error.message ?? error)}` }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return { ok: false, layers: [], reason: '数组是空的' }
  // Some replies use per-mille (0–1000) coordinates despite the instructions.
  let scale = 1
  for (const item of parsed) {
    const candidate = item?.box ?? item?.bbox ?? []
    if (!Array.isArray(candidate)) continue
    for (const value of candidate) if (Number(value) > 1.5) scale = 1000
  }
  const layers = [{
    name: '场景底', kind: 'scene', box: [0, 0, 1, 1], en: '', text: '',
    color: '#FFFFFF', style: 'regular', align: 'left',
  }]
  for (const item of parsed) {
    if (layers.length >= 12) break
    const kindRaw = String(item?.kind ?? 'object').toLowerCase()
    if (kindRaw === 'scene' || kindRaw === 'background') continue
    const box = item?.box ?? item?.bbox ?? []
    if (!Array.isArray(box) || box.length !== 4) continue
    const clamp = (value) => Math.max(0, Math.min(1, (Number(value) || 0) / scale))
    let [x, y, w, h] = box.map(clamp)
    if (!(w > 0.005 && h > 0.005)) continue
    if (x + w > 1) w = 1 - x
    if (y + h > 1) h = 1 - y
    const text = String(item?.text ?? '').slice(0, 200)
    let kind = ['text', 'object', 'logo', 'decoration'].includes(kindRaw) ? kindRaw : 'object'
    if (kind === 'text' && text.trim() === '') kind = 'decoration'
    const style = String(item?.style ?? 'regular').toLowerCase().slice(0, 32)
    const alignRaw = String(item?.align ?? 'left').toLowerCase()
    const align = ['left', 'center', 'right'].includes(alignRaw) ? alignRaw : 'left'
    layers.push({
      name: String(item?.name ?? `叠加${layers.length}`).slice(0, 16),
      kind,
      box: [x, y, w, h],
      en: String(item?.en ?? '').slice(0, 160),
      text,
      color: /^#?[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(String(item?.color ?? '').trim())
        ? String(item.color).trim()
        : '#FFFFFF',
      style,
      align,
    })
  }
  if (layers.length === 1) return { ok: false, layers: [], reason: '除了场景底没有可用的叠加层' }
  return { ok: true, layers, reason: '' }
}

/**
 * The prompt for `images/edits`: remove ONLY the identified overlays and
 * inpaint what was behind them, keeping the generated scene (giant letters,
 * beams, reflections) intact. Ported verbatim from the bridge's
 * buildRemovePrompt so the model sees the wording it was tuned on.
 *
 * @param {Array<{en?: string}>} layers - a parsed rebuild plan (scene first).
 * @returns {string} the edit prompt.
 */
export function buildRemovePrompt(layers) {
  const en = []
  for (let index = 1; index < layers.length; index += 1) {
    if (layers[index]?.en) en.push(layers[index].en)
  }
  const what = en.length > 0 ? en.join(', ') : 'the product, logo and text overlays'
  return 'Edit this image by removing ONLY these later-added overlay elements: ' + what + '. ' +
    'KEEP EVERYTHING ELSE EXACTLY AS IS: the entire AI-generated scene including the background, ' +
    'giant or 3D letters, walls, light beams, floor reflections, scene decorative objects and shadows. ' +
    'Seamlessly inpaint and complete any parts of the scene that were hidden behind the removed elements, ' +
    'matching the original perspective, lighting and texture. ' +
    'No removed overlay objects, no added text, no watermark.'
}
