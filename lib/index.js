/**
 * dsh-plugin-photoshop — the Cordis plugin.
 *
 * Registers three model-facing tools that give an agent the local Adobe
 * Photoshop installation as a capability:
 *
 *   photoshop_status    what is installed, what is open, what is scriptable
 *   photoshop_inspect   what is on screen: documents, selection, layer tree
 *   photoshop_cutout    batch Select Subject / Remove Background to alpha PNGs
 *   photoshop_apply     run a plan of named operations against open documents
 *   photoshop_reference the operation vocabulary, on demand
 *   photoshop_run_jsx   run arbitrary ExtendScript (the escape hatch)
 *
 * The plugin is deliberately host-only and dependency-free: it imports nothing
 * outside Node's standard library, so it cannot fail to load because a
 * framework package resolved differently in someone else's profile. It reads
 * services with `ctx.get` and contributes a prompt section only when the
 * system-prompt registry is present.
 *
 * Environment overrides:
 *   DSH_PHOTOSHOP_TIMEOUT_MS   default per-call budget (default 900000)
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'

import { cutoutScript, inspectScript, rawScript, statusScript } from './jsx.js'
import { applyScript, batchScript, dryRunScript } from './ops-jsx.js'
import { alignedRect, estimateAlign } from './align.js'
import { describeEdge, readPngStats } from './png.js'
import {
  EXPAND_PROMPT_SYSTEM, LAYER_PLAN_SYSTEM, PRESETS, REBUILD_SYSTEM, REVERSE_PROMPT_SYSTEM,
  TEXT_BOX_SYSTEM, buildExpandContext, buildRemovePrompt, legalApiSize, parseLayerPlan,
  parseRebuildPlan, parseTextBox, toPixelRects,
} from './prompts.js'
import { REPORT_ITEM_LIMIT, formatApplyReport, formatBatchReport, formatDryRunReport, formatInspectReport } from './report.js'
import { MODELS, chat, describeClient, generateImage, resolveApiKey, writeImage, workDir } from './sensenova.js'
import { collectImages, createSession, describeFailure, isPhotoshopRunning, readJsonFile } from './ps.js'
import { SKILL } from './skill.js'
import { STYLES, listStyles, matchStyle, styleById } from './styles.js'
import { defineTool } from './tool.js'
import { OPERATION_NAME_SET, VOCABULARY, formatReference, suggestOperations } from './vocabulary.js'

export const name = 'tool-photoshop'

/** `tools` is required; the prompt registry is optional and read with `ctx.get`. */
export const inject = ['tools']

/** Ordered by the same convention the shipped tool plugins use. */
const PROMPT_SECTION_ORDER = 120

/** Guard rail: a batch bigger than this is almost certainly a mistaken path. */
const MAX_BATCH_FILES = 2000

/** How many layers an inspection reports before it stops descending. */
const MAX_INSPECTED_LAYERS = 400

/**
 * Operations that make no sense inside a batch, because the batch itself opens,
 * saves and closes each file. Letting them through would either do nothing or
 * write every input to the same path, which is exactly the kind of accident the
 * vocabulary is supposed to make impossible.
 */
const BATCH_FORBIDDEN_OPS = new Map([
  ['open', 'the batch opens each file itself'],
  ['new_document', 'the batch works on the files you give it'],
  ['close', 'the batch closes each file itself'],
  ['save_as', 'use output_dir and output_format instead, so each file gets its own name'],
])

/** Output formats a batch can write. */
const BATCH_FORMATS = ['png', 'jpeg', 'psd', 'tiff']

/**
 * Capabilities this plugin has established as unavailable on the Photoshop it
 * was probed against — by running them, not by reading a reference. Reported by
 * `photoshop_status` so the agent does not promise the user something the tool
 * cannot deliver, and so a failure has an explanation before it happens.
 *
 * Every entry is reproducible with `test/probe-operations.mjs`; re-run it after
 * a Photoshop upgrade, because this list is a finding, not a constant.
 */
const VERIFIED_UNAVAILABLE = [
  'Select Focus Area — the command exists by name and refuses to run',
  'Camera Raw as a filter — not invocable, with or without a descriptor',
  'Neural Filters and Generative Fill — the commands are not available here',
  'The Layer > Matting menu: Defringe, Remove White Matte, Remove Black Matte, and colour decontamination',
  'Select and Mask / Refine Edge — a modal workspace, so use feather, contract and refine_mask instead',
  'Playing a recorded Action — it can raise a dialog that DialogModes.NO does not suppress and that blocks every later call',
  'Contact Sheet II — app.makeContactSheet always opens its dialog, whatever options it is given',
]

/**
 * The extension Photoshop actually writes for each format. It normalises what it
 * is given — asking for "jpeg" produces ".jpg" — so naming the output from this
 * table keeps the path we predict and the path on disk the same file.
 */
const FORMAT_EXTENSION = { png: 'png', jpeg: 'jpg', psd: 'psd', tiff: 'tif' }

/** Default cooperative budget for one Photoshop round trip. */
function defaultTimeoutMs() {
  const configured = Number(process.env.DSH_PHOTOSHOP_TIMEOUT_MS)
  return Number.isFinite(configured) && configured > 0 ? configured : 900000
}

/** Photoshop's scripting API wants forward slashes in file paths. */
function toPosix(path) {
  return path.replace(/\\/g, '/')
}

/**
 * Pair every input image with the file it should produce, refusing to clobber
 * existing files unless asked and disambiguating same-named inputs from
 * different directories.
 * @param files - resolved input image paths.
 * @param outputDir - absolute output directory.
 * @param suffix - text inserted before the extension.
 * @param overwrite - whether an existing output may be replaced.
 * @param extension - output extension without the dot.
 * @returns the work list plus the entries that were skipped.
 */
function planOutputs(files, outputDir, suffix, overwrite, extension = 'png') {
  const taken = new Set()
  const pairs = []
  const skipped = []
  for (const input of files) {
    const stem = basename(input, extname(input)) + suffix
    let candidate = join(outputDir, `${stem}.${extension}`)
    if (existsSync(candidate) && !overwrite) {
      skipped.push({ input, output: candidate, reason: 'output already exists (pass overwrite: true to replace)' })
      continue
    }
    let counter = 2
    while (taken.has(candidate.toLowerCase()) || (existsSync(candidate) && !overwrite)) {
      candidate = join(outputDir, `${stem}-${counter}.${extension}`)
      counter += 1
      if (counter > 9999) break
    }
    taken.add(candidate.toLowerCase())
    pairs.push({ input: toPosix(input), output: toPosix(candidate) })
  }
  return { pairs, skipped }
}

/**
 * Create the output directories a plan will write into.
 *
 * ExtendScript's Folder does not reliably offer a way to create a directory, so
 * the Node side does it before Photoshop is involved. Two shapes are covered: an
 * operation that declares an `output_dir` gets that directory, and `save_as`,
 * which names a single file, gets its parent. Missing the second one is not
 * obvious at the time — Photoshop reports it as "the Save command's parameters
 * are currently invalid", which says nothing about a missing directory.
 * @param plan - the operations about to run.
 */
function ensureOpDirectories(plan) {
  for (const op of plan) {
    if (op === null || typeof op !== 'object') continue
    if (typeof op.output_dir === 'string' && op.output_dir.trim() !== '') {
      try {
        mkdirSync(resolve(op.output_dir), { recursive: true })
      } catch {
        /* let the operation report the failure with its own message */
      }
    }
    if (op.op === 'save_as' && typeof op.path === 'string' && op.path.trim() !== '') {
      try {
        mkdirSync(dirname(resolve(op.path)), { recursive: true })
      } catch {
        /* as above */
      }
    }
  }
}

/**
 * Check a plan before Photoshop is involved, so a typo costs a sentence instead
 * of an aborted round trip.
 * @param plan - the operations the caller sent.
 * @returns an explanation, or '' when the plan is well formed.
 */
function validatePlan(plan) {
  if (!Array.isArray(plan) || plan.length === 0) {
    return 'Pass a non-empty `ops` array. Call photoshop_reference to see the available operations.'
  }
  for (let index = 0; index < plan.length; index += 1) {
    const op = plan[index]
    if (op === null || typeof op !== 'object' || Array.isArray(op)) {
      return `Operation ${index + 1} is not an object.`
    }
    if (typeof op.op !== 'string' || op.op === '') {
      return `Operation ${index + 1} has no "op" field naming the operation.`
    }
    if (!OPERATION_NAME_SET.has(op.op)) {
      const suggestions = suggestOperations(op.op)
      const hint = suggestions.length > 0 ? ` Did you mean ${suggestions.join(', ')}?` : ''
      return `Unknown operation "${op.op}" (operation ${index + 1}).${hint} Call photoshop_reference for the full list.`
    }
  }
  return ''
}

/** Run one Photoshop round trip and hand back both the parsed recipe result and
 * the failure sentence, if any.
 * @param session - the bridge session.
 * @param jsx - generated ExtendScript.
 * @param options - timeout and abort signal.
 * @returns the recipe result and how the round trip ended.
 */
async function roundTrip(session, jsx, options) {
  const outcome = await session.run(jsx, options)
  const result = readJsonFile(session.resultPath)
  return { outcome, result, failure: describeFailure(outcome, result) }
}

/** Format one cutout record as a single report line. */
function formatRecord(record) {
  if (record.ok) {
    const size = record.width !== undefined ? `${record.width}x${record.height}` : '?'
    const source = record.sourceWidth !== undefined ? `${record.sourceWidth}x${record.sourceHeight} -> ` : ''
    const alpha = record.hasAlpha === true ? 'alpha' : record.hasAlpha === false ? 'NO ALPHA' : 'unchecked'
    const edge = typeof record.edge === 'string' && record.edge !== '' ? `, ${record.edge}` : ''
    const notes = []
    if (typeof record.warning === 'string') notes.push(`warning: ${record.warning}`)
    if (typeof record.trimWarning === 'string') notes.push(`trim warning: ${record.trimWarning}`)
    if (typeof record.featherWarning === 'string') notes.push(`feather warning: ${record.featherWarning}`)
    if (typeof record.contractWarning === 'string') notes.push(`contract warning: ${record.contractWarning}`)
    if (typeof record.maskBlurWarning === 'string') notes.push(`mask blur: ${record.maskBlurWarning}`)
    return `[ok]   ${basename(record.input)} -> ${basename(record.output)}  ${source}${size} (${alpha}${edge})${notes.length > 0 ? `  ${notes.join('; ')}` : ''}`
  }
  return `[FAIL] ${basename(record.input)}: ${record.error ?? 'unknown error'}`
}

/** A sortable stamp for the files a generation run writes. */
function stamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return [
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
    pad(now.getMilliseconds()),
  ].join('-')
}

/**
 * Read an image as the data URL the SenseNova API takes.
 *
 * The API accepts images up to 10MB and base64 inflates by about a third, so a
 * raw file above 7MB is refused here with a fix rather than by the server with a
 * status code.
 * @param path - the image file.
 * @returns the `data:` URL.
 */
function imageDataUrl(path) {
  const buffer = readFileSync(path)
  if (buffer.length > 7 * 1024 * 1024) {
    throw new Error(
      `${basename(path)} is ${(buffer.length / 1048576).toFixed(1)}MB, too large to send — `
      + 'export the reference at max_side 2048 or smaller',
    )
  }
  const mime = /\.jpe?g$/i.test(path) ? 'image/jpeg' : 'image/png'
  return `data:${mime};base64,${buffer.toString('base64')}`
}

/**
 * Work out the size to ask the image model for.
 *
 * `auto` (the default) snaps the exported region to the closest legal API size,
 * which keeps the generated pixels at 1:1 with the region and avoids the second
 * resample that shrinking a 2K image into a small selection would cause.
 * @param requested - the caller's size, if any.
 * @param region - the exported region record, or null.
 * @returns a legal size string.
 */
function resolveGenerateSize(requested, region) {
  const raw = typeof requested === 'string' ? requested.trim() : ''
  if (raw !== '' && raw.toLowerCase() !== 'auto') {
    const upper = raw.toUpperCase()
    if (upper === '2K' || upper === '4K') return upper
    const match = /^(\d{3,4})x(\d{3,4})$/i.exec(raw)
    if (match === null) throw new Error('size must be auto, 2K, 4K or WIDTHxHEIGHT')
    const width = Number(match[1])
    const height = Number(match[2])
    if (width % 32 !== 0 || height % 32 !== 0) {
      throw new Error(`size ${raw}: both sides must be multiples of 32 (e.g. 1888x3360)`)
    }
    if (width < 512 || height < 512 || width > 4096 || height > 4096) {
      throw new Error(`size ${raw}: both sides must be between 512 and 4096`)
    }
    if (Math.max(width, height) > 3 * Math.min(width, height)) {
      throw new Error(`size ${raw}: the API refuses an aspect ratio steeper than 3:1`)
    }
    return `${width}x${height}`
  }
  if (region !== null) return legalApiSize(region.regionWidth, region.regionHeight)
  return '2K'
}

/**
 * Run a plan this plugin built itself. No history grouping: the two halves of a
 * generation round trip are separate undo steps, and pretending otherwise would
 * make one Ctrl+Z revert an API call the user paid for.
 * @param session - the bridge session.
 * @param ops - the operations.
 * @param options - timeout and abort signal.
 * @returns the round trip, as `roundTrip` reports it.
 */
async function runInternalPlan(session, ops, options) {
  return roundTrip(session, applyScript({ resultPath: session.resultPath, ops, group: false }), options)
}

/**
 * Grow a pixel rectangle around its centre, clamped to the canvas. Used for the
 * automatic "try a slightly larger hint box" retries of object selection.
 * @param rect - {x, y, w, h} in pixels.
 * @param canvasWidth - document width.
 * @param canvasHeight - document height.
 * @param factor - e.g. 1.15.
 * @returns the grown rectangle.
 */
function growRect(rect, canvasWidth, canvasHeight, factor) {
  const width = Math.min(canvasWidth, Math.round(rect.w * factor))
  const height = Math.min(canvasHeight, Math.round(rect.h * factor))
  const centerX = rect.x + rect.w / 2
  const centerY = rect.y + rect.h / 2
  return {
    x: Math.max(0, Math.min(canvasWidth - width, Math.round(centerX - width / 2))),
    y: Math.max(0, Math.min(canvasHeight - height, Math.round(centerY - height / 2))),
    w: width,
    h: height,
  }
}

/**
 * Register the Photoshop tools and, when the registry exists, the prompt
 * section that tells the model how to sequence them.
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
  const tools = ctx.tools

  tools.register(
    defineTool({
      name: 'photoshop_status',
      description:
        'Report the local Adobe Photoshop installation and whether it can be scripted: version and build, how many documents are open, whether the Select Subject and Remove Background commands exist in this version, and whether Photoshop is currently running. Read-only; call it first when a Photoshop task fails for an unexplained reason.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      timeoutMs: 300000,
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        const session = createSession()
        try {
          const running = isPhotoshopRunning()
          // A stopped Photoshop has to be launched by the COM attach, which
          // takes far longer than attaching to a running one.
          const budget = running === 'running' ? 180000 : 420000
          const { outcome, result, failure } = await roundTrip(session, statusScript({ resultPath: session.resultPath }), {
            timeoutMs: budget,
            signal: exec.signal,
          })
          if (failure !== '') return `Photoshop status unavailable.\n${failure}`
          const lines = []
          lines.push(`Adobe Photoshop ${result.photoshop.version} (build ${result.photoshop.build})`)
          lines.push(`engine: ${result.photoshop.engine}`)
          lines.push(`process: ${running === 'running' ? 'already running' : running === 'stopped' ? 'was not running (this call started it)' : 'running state unknown'}`)
          lines.push(`documents open: ${result.documentsOpen}${result.openDocuments?.length > 0 ? ` (${result.openDocuments.join(', ')})` : ''}`)
          lines.push(`select subject available: ${result.capabilities.selectSubject === true ? 'yes' : 'NO'}`)
          lines.push(`remove background available: ${result.capabilities.removeBackground === true ? 'yes' : 'NO'}`)
          lines.push(`recipes: ${(result.recipes ?? []).join(', ')}`)
          const client = describeClient()
          lines.push('')
          lines.push('Generative fill, by way of SenseNova (日日新) — not Photoshop’s own:')
          lines.push(`  image model: ${MODELS.image}`)
          lines.push(`  chat models: ${MODELS.vision} (vision), ${MODELS.plan} (planning)`)
          lines.push(`  base url: ${client.baseUrl}`)
          if (client.key) {
            lines.push('  api key: found — photoshop_generate and photoshop_prompt are usable')
          } else {
            lines.push('  api key: MISSING — set SENSENOVA_API_KEY or add it to ~/.dsh/.credentials.yaml')
            lines.push('           (keys come from https://platform.sensenova.cn; the platform bills by credit)')
          }
          lines.push('')
          lines.push('Not available on this installation, established by running them:')
          for (const entry of VERIFIED_UNAVAILABLE) lines.push(`  - ${entry}`)
          lines.push('  (re-run test/probe-operations.mjs after a Photoshop upgrade; this is a finding, not a constant)')
          if (result.documentsOpen > 0) {
            lines.push('note: open documents are never touched — this plugin only closes documents it opened itself, and never saves over an input file.')
          }
          return lines.join('\n')
        } finally {
          session.cleanup()
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'photoshop_inspect',
      description:
        'Report what is currently open in Photoshop: every open document, and for one of them its size, resolution, colour mode, profile, unsaved state, current selection, history position, and the complete layer tree — each layer’s kind, name, visibility, opacity, blend mode, mask, layer effects, clipping and bounds, plus text content for text layers. Read-only. Call this before any operation that has to name a layer or check the current state, instead of guessing at layer names.',
      parameters: {
        document: {
          type: 'string',
          description: 'Exact name of the open document to inspect. Omit it to inspect the active document.',
        },
        max_layers: {
          type: 'number',
          description: `Stop after this many layers (default ${MAX_INSPECTED_LAYERS}).`,
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      timeoutMs: 300000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const session = createSession()
        try {
          const running = isPhotoshopRunning()
          const budget = running === 'running' ? 180000 : 420000
          const { result, failure } = await roundTrip(
            session,
            inspectScript({
              resultPath: session.resultPath,
              documentName: typeof args.document === 'string' && args.document.trim() !== '' ? args.document.trim() : undefined,
              maxLayers:
                Number.isFinite(args.max_layers) && args.max_layers > 0
                  ? Math.floor(args.max_layers)
                  : MAX_INSPECTED_LAYERS,
            }),
            { timeoutMs: budget, signal: exec.signal },
          )
          if (failure !== '') return `Photoshop inspection unavailable.\n${failure}`
          return formatInspectReport(result)
        } finally {
          session.cleanup()
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'photoshop_cutout',
      description:
        'Cut the subject out of images with the local Photoshop and write transparent PNGs. Accepts files and/or directories, runs the whole batch inside one Photoshop session, and verifies that every output really carries an alpha channel. mode "select-subject" runs Photoshop\'s Select Subject (best for people, products, animals); "remove-background" runs Remove Background and keeps its mask. Optionally trims the transparent margin and caps the longest side.',
      parameters: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description: 'Input image files and/or directories to scan for images. Directories are read one level deep unless recursive is true.',
        },
        output_dir: {
          type: 'string',
          required: true,
          description: 'Directory the transparent PNGs are written to. Created when missing.',
        },
        mode: {
          type: 'string',
          enum: ['select-subject', 'remove-background'],
          description: 'Which Photoshop command performs the cutout. Defaults to select-subject.',
        },
        recursive: { type: 'boolean', description: 'Walk input directories to any depth. Defaults to false.' },
        trim: {
          type: 'boolean',
          description: 'Trim the transparent margin so each PNG hugs its subject. Defaults to true.',
        },
        feather_px: {
          type: 'number',
          description:
            'Soften the cut edge by this many pixels. 0 (default) keeps the selection\'s own anti-aliasing, which Select Subject already provides.',
        },
        contract_px: {
          type: 'number',
          description:
            'Shrink the selection by this many pixels before the cutout, which drops the rim of background the subject was sitting on — the usual fix for a coloured halo, and the stand-in for Photoshop\'s Matting menu, which cannot be scripted here. 0 (default).',
        },
        mask_blur_px: {
          type: 'number',
          description:
            'Blur the layer mask by this many pixels after the cutout, to soften the outline further. 0 (default). The headless stand-in for Select and Mask, which cannot run without its workspace.',
        },
        max_side: {
          type: 'number',
          description: 'Downscale so the longest side is at most this many pixels. 0 (default) keeps the original size.',
        },
        suffix: { type: 'string', description: 'Text inserted before ".png" in each output name.' },
        overwrite: { type: 'boolean', description: 'Replace existing output files. Defaults to false, which skips them and says so.' },
        limit: {
          type: 'number',
          description: `Process at most this many images in one call (hard cap ${MAX_BATCH_FILES}). Use it to try a batch on a few frames first.`,
        },
        timeout_ms: {
          type: 'number',
          description: 'Cooperative time budget for the whole batch in milliseconds. Raise it for hundreds of images.',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      timeoutMs: defaultTimeoutMs(),
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const outputDir = resolve(args.output_dir)
        const { files, missing } = collectImages(args.paths, args.recursive === true)
        const mode = args.mode ?? 'select-subject'
        const limit = Math.min(Number.isFinite(args.limit) && args.limit > 0 ? Math.floor(args.limit) : MAX_BATCH_FILES, MAX_BATCH_FILES)

        if (files.length === 0) {
          const detail = missing.length > 0 ? ` Paths not found: ${missing.join(', ')}.` : ''
          return `No input images found.${detail} Supported extensions include .jpg .jpeg .png .tif .tiff .bmp .psd .webp.`
        }
        const selected = files.slice(0, limit)
        try {
          mkdirSync(outputDir, { recursive: true })
        } catch (error) {
          return `Could not create the output directory ${outputDir}: ${error?.message ?? String(error)}`
        }

        const { pairs, skipped } = planOutputs(selected, outputDir, args.suffix ?? '', args.overwrite === true)
        if (pairs.length === 0) {
          return `Nothing to do: all ${skipped.length} output file(s) already exist in ${outputDir}. Pass overwrite: true to replace them.`
        }

        const session = createSession()
        try {
          const jsx = cutoutScript({
            mode,
            pairs,
            trim: args.trim !== false,
            featherPx: Number.isFinite(args.feather_px) && args.feather_px > 0 ? args.feather_px : 0,
            contractPx: Number.isFinite(args.contract_px) && args.contract_px > 0 ? args.contract_px : 0,
            maskBlurPx: Number.isFinite(args.mask_blur_px) && args.mask_blur_px > 0 ? args.mask_blur_px : 0,
            maxSide: Number.isFinite(args.max_side) && args.max_side > 0 ? args.max_side : 0,
            resultPath: session.resultPath,
            progressPath: session.progressPath,
            cancelPath: session.cancelPath,
          })
          const { outcome, result, failure } = await roundTrip(session, jsx, {
            timeoutMs: Number.isFinite(args.timeout_ms) && args.timeout_ms > 0 ? args.timeout_ms : defaultTimeoutMs(),
            signal: exec.signal,
            gracefulCancel: true,
          })

          const records = result?.results ?? []
          // The recipe verifies nothing about transparency or edge quality; the
          // PNG itself does, down to the alpha samples.
          for (const record of records) {
            if (record.ok === true && typeof record.output === 'string') {
              const stats = readPngStats(record.output)
              if (stats !== undefined) {
                record.hasAlpha = stats.hasAlpha
                record.width = stats.width
                record.height = stats.height
                record.edge = describeEdge(stats)
              }
            }
          }

          const lines = [`Photoshop cutout — mode ${mode}, ${pairs.length} image(s) queued`]
          if (failure !== '') lines.push(`bridge: ${failure}`)
          if (result?.cancelled === true) lines.push('cancelled early; the images listed below were already finished')
          if (records.length < pairs.length) {
            lines.push(`only ${records.length} of ${pairs.length} image(s) were reached — Photoshop stopped early`)
          }

          const succeeded = records.filter((record) => record.ok === true)
          const failed = records.filter((record) => record.ok !== true)
          const opaque = succeeded.filter((record) => record.hasAlpha === false)
          lines.push(`succeeded ${succeeded.length}, failed ${failed.length}, skipped ${skipped.length}`)
          lines.push(`output: ${outputDir}`)

          for (const record of records.slice(0, REPORT_ITEM_LIMIT)) lines.push(formatRecord(record))
          if (records.length > REPORT_ITEM_LIMIT) lines.push(`...and ${records.length - REPORT_ITEM_LIMIT} more`)
          for (const entry of skipped.slice(0, REPORT_ITEM_LIMIT)) {
            lines.push(`[skip] ${basename(entry.input)}: ${entry.reason}`)
          }
          if (opaque.length > 0) {
            lines.push(
              `warning: ${opaque.length} output(s) have no alpha channel — the cutout did not take effect for those images. Try mode "remove-background" for them.`,
            )
          }
          if (missing.length > 0) lines.push(`note: these input paths did not exist: ${missing.join(', ')}`)
          return lines.join('\n')
        } finally {
          session.cleanup()
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'photoshop_batch',
      description:
        'Apply the same list of operations to many image files, inside one Photoshop session. Each file is opened, run through the plan, saved to the batch output directory and closed without saving, so input files are never modified. A failure on one file is reported and the batch carries on. Use this rather than calling photoshop_apply once per file: the whole batch is one Photoshop session instead of one round trip per image, and a batch of a few hundred frames is common. The plan may not contain open, new_document, close or save_as — the batch handles those itself.',
      parameters: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description: 'Input image files and/or directories. Directories are read one level deep unless recursive is true.',
        },
        ops: {
          type: 'array',
          items: { type: 'json' },
          required: true,
          description:
            'The operations applied to every file, in order — the same vocabulary photoshop_apply accepts, minus open, new_document, close and save_as.',
        },
        output_dir: {
          type: 'string',
          required: true,
          description: 'Directory the results are written to. Created when missing. Never the input directory unless you mean it.',
        },
        output_format: {
          type: 'string',
          enum: BATCH_FORMATS,
          description: 'Format for every result. Defaults to png, the only one of these that keeps transparency.',
        },
        suffix: { type: 'string', description: 'Text inserted before the extension in each output name.' },
        overwrite: { type: 'boolean', description: 'Replace existing outputs. Defaults to false, which skips them and says so.' },
        recursive: { type: 'boolean', description: 'Walk input directories to any depth. Defaults to false.' },
        limit: { type: 'number', description: `Process at most this many files (hard cap ${MAX_BATCH_FILES}).` },
        timeout_ms: { type: 'number', description: 'Cooperative budget for the whole batch. Raise it for hundreds of files.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      timeoutMs: defaultTimeoutMs(),
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const requested = Array.isArray(args.ops) ? args.ops : []
        const problem = validatePlan(requested)
        if (problem !== '') return problem
        const forbidden = requested.find((op) => BATCH_FORBIDDEN_OPS.has(op.op))
        if (forbidden !== undefined) {
          return `"${forbidden.op}" cannot appear in a batch plan — ${BATCH_FORBIDDEN_OPS.get(forbidden.op)}.`
        }

        const outputDir = resolve(args.output_dir)
        const format = BATCH_FORMATS.includes(args.output_format) ? args.output_format : 'png'
        const overwrite = args.overwrite === true
        const { files, missing } = collectImages(args.paths, args.recursive === true)
        if (files.length === 0) {
          const detail = missing.length > 0 ? ` Paths not found: ${missing.join(', ')}.` : ''
          return `No input images found.${detail} Supported extensions include .jpg .jpeg .png .tif .tiff .bmp .psd .webp.`
        }
        const limit = Math.min(
          Number.isFinite(args.limit) && args.limit > 0 ? Math.floor(args.limit) : MAX_BATCH_FILES,
          MAX_BATCH_FILES,
        )
        const selected = files.slice(0, limit)
        try {
          mkdirSync(outputDir, { recursive: true })
        } catch (error) {
          return `Could not create the output directory ${outputDir}: ${error?.message ?? String(error)}`
        }

        // save_as is refused above, so a plan never saves; ask for overwrite only
        // when the plan itself would otherwise be blocked by an existing file.
        const { pairs, skipped } = planOutputs(selected, outputDir, args.suffix ?? '', overwrite, FORMAT_EXTENSION[format] ?? 'png')
        if (pairs.length === 0) {
          return `Nothing to do: all ${skipped.length} output file(s) already exist in ${outputDir}. Pass overwrite: true to replace them.`
        }

        const session = createSession()
        try {
          const { result, failure } = await roundTrip(
            session,
            batchScript({
              items: pairs,
              ops: requested,
              outputFormat: format,
              outputQuality: 10,
              overwrite: true,
              resultPath: session.resultPath,
              progressPath: session.progressPath,
              cancelPath: session.cancelPath,
            }),
            {
              timeoutMs: Number.isFinite(args.timeout_ms) && args.timeout_ms > 0 ? args.timeout_ms : defaultTimeoutMs(),
              signal: exec.signal,
              gracefulCancel: true,
            },
          )
          if (result === undefined) return `Photoshop did not return a batch result.\n${failure}`

          const records = result.results ?? []
          for (const record of records) {
            if (record.ok === true && typeof record.output === 'string' && format === 'png') {
              const stats = readPngStats(record.output)
              if (stats !== undefined) {
                record.hasAlpha = stats.hasAlpha
                record.width = stats.width
                record.height = stats.height
                record.edge = describeEdge(stats)
              }
            }
          }
          return formatBatchReport(result, requested, {
            queued: pairs.length,
            skipped: skipped.length,
            skippedItems: skipped,
            missing,
            outputDir,
            format,
          })
        } finally {
          session.cleanup()
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'photoshop_apply',
      description:
        'Run a plan of named operations against the open Photoshop documents, in order. This is the general-purpose Photoshop tool: document setup and resizing, layer creation, naming, ordering, grouping, masks, opacity, blend modes and layer styles, tonal and colour adjustments, filters, text, fills, selections and history. The whole plan runs inside one Photoshop session and, when a document is already open, collapses into a single undo step. Each operation names the document and layer it applies to, or works on the active ones. Call photoshop_reference for the full list of operations and their fields, and photoshop_inspect first when the plan has to name a layer.',
      parameters: {
        ops: {
          type: 'array',
          items: { type: 'json' },
          required: true,
          description:
            'The operations, in execution order. Each is an object with an "op" field naming the operation plus its fields, e.g. [{ "op": "resize_image", "max_side": 1600 }, { "op": "save_as", "path": "D:/out.png" }].',
        },
        document: {
          type: 'string',
          description:
            'Default document name for every operation that does not name one itself. Omit it to work on the active document. Ignored by "open" and "new_document", which choose their own.',
        },
        step_name: {
          type: 'string',
          description: 'Label for the undo step this plan becomes, so the user sees what a single undo will revert.',
        },
        single_undo_step: {
          type: 'boolean',
          description:
            'Wrap the whole plan in one undo step (default true). Set false when the plan itself works with history — step_backward, step_forward — or when each operation should be separately undoable.',
        },
        dry_run: {
          type: 'boolean',
          description:
            'Resolve every operation against the current state and report what it would touch, without applying anything. Use it when the plan names layers, to catch a wrong name before the document is modified. It checks references, not every field.',
        },
        timeout_ms: { type: 'number', description: 'Cooperative time budget for the plan in milliseconds.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      timeoutMs: defaultTimeoutMs(),
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const requested = Array.isArray(args.ops) ? args.ops : []
        const problem = validatePlan(requested)
        if (problem !== '') return problem

        const fallbackDocument =
          typeof args.document === 'string' && args.document.trim() !== '' ? args.document.trim() : undefined
        const plan = requested.map((op) =>
          fallbackDocument !== undefined && op.document === undefined && op.op !== 'open' && op.op !== 'new_document'
            ? { ...op, document: fallbackDocument }
            : op,
        )
        ensureOpDirectories(plan)

        const session = createSession()
        try {
          if (args.dry_run === true) {
            const { result: dryResult, failure: dryFailure } = await roundTrip(
              session,
              dryRunScript({ resultPath: session.resultPath, ops: plan }),
              {
                timeoutMs: Number.isFinite(args.timeout_ms) && args.timeout_ms > 0 ? args.timeout_ms : defaultTimeoutMs(),
                signal: exec.signal,
              },
            )
            if (dryResult === undefined) return `Photoshop could not examine this plan.\n${dryFailure}`
            return formatDryRunReport(dryResult, plan)
          }
          const { result, failure } = await roundTrip(
            session,
            applyScript({
              resultPath: session.resultPath,
              ops: plan,
              stepName:
                typeof args.step_name === 'string' && args.step_name.trim() !== '' ? args.step_name.trim() : undefined,
              group: args.single_undo_step !== false,
            }),
            {
              timeoutMs: Number.isFinite(args.timeout_ms) && args.timeout_ms > 0 ? args.timeout_ms : defaultTimeoutMs(),
              signal: exec.signal,
            },
          )
          if (result === undefined) return `Photoshop did not return a result for this plan.\n${failure}`
          return formatApplyReport(result, plan)
        } finally {
          session.cleanup()
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'photoshop_generate',
      description:
        'Redraw a region of the open document with SenseNova (日日新), then put the result back into Photoshop as a smart object. It exports the current layer (or the selection, or the whole canvas) as a reference image, calls the SenseNova image model — editing the reference when there is one, text-to-image when there is not — and places the answer exactly over the region it came from, feathered into its surroundings. This is the plugin\'s generative fill: the local Photoshop on this machine has no Generative Fill, so the model call is an API call that spends platform credit. Treat the result as a proof or a draft when the image contains small text, signatures or fine texture: the model redraws the whole region and does not preserve glyphs pixel for pixel. Returns paths, sizes and what was placed; nothing is saved over your file.',
      parameters: {
        prompt: { type: 'string', required: true, description: 'What the region should become, in Chinese or English. Be specific about subject, lighting and what must not change.' },
        source: {
          type: 'string',
          enum: ['layer', 'selection', 'document', 'none'],
          description: 'What to send as the reference image. layer (default): only the current layer\'s own pixels, nothing above it, so the result can be inserted above that layer inside its group. selection: the current selection. document: the visible composite. none: no reference — pure text to image, and then nothing can be placed back.',
        },
        target: { type: 'string', description: 'The layer to use as the reference, when it is not the active one. A name, a group path like "Group/Layer", or an index path like "0.1".' },
        style: { type: 'string', description: 'Apply one of the built-in styles by id or name (see photoshop_prompt action "styles"). Its prompt is prefixed to yours.' },
        reference: { type: 'string', description: 'An extra image file to send after the region, for image-to-image work that needs more than the canvas for guidance.' },
        references: { type: 'array', items: { type: 'string' }, description: 'More reference images, up to three more, sent in order after the region.' },
        size: { type: 'string', description: 'auto (default) snaps the region to the closest legal API size, which keeps the generated pixels 1:1 with the region. Or 2K, 4K, or WIDTHxHEIGHT with both sides multiples of 32 between 512 and 4096.' },
        place: { type: 'boolean', description: 'Place the result back into the document (default true). Set false to only generate a file.' },
        above: { type: 'string', description: 'The layer to insert the result directly above, inside its group. Defaults to the layer the reference was taken from.' },
        feather: { type: 'number', description: 'Fade the edge of the placed layer by this many pixels so a partial edit blends in instead of ending in a visible rectangle. Default 0, which is right when the whole region is being replaced.' },
        stretch: { type: 'boolean', description: 'Stretch the generated image to fill the region exactly (default true). Set false to cover and centre it instead.' },
        match_texture: { type: 'boolean', description: 'Add a 0.5px blur and 1.5% monochrome noise to the placed layer, as a re-editable smart filter, so the model\'s over-sharp output matches a photograph. Default true.' },
        align: { type: 'boolean', description: 'Estimate how far the model rescaled or shifted the content (1-2% is normal) and place the image into the corrected rectangle so a feathered edge does not show a rim. Default true. Costs one extra small PNG export and about 100ms.' },
        variants: { type: 'number', description: 'How many images to ask for, 1 to 3 (default 1). Each one is a separate charge on the platform, and each is placed as its own layer.' },
        api_key: { type: 'string', description: 'SenseNova API key for this call. Omit to use SENSENOVA_API_KEY or the DSH credentials file.' },
        timeout_ms: { type: 'number', description: 'Cooperative time budget for the whole round trip. A single edit takes 20 to 60 seconds.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      timeoutMs: 900000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const requested = typeof args.prompt === 'string' ? args.prompt.trim() : ''
        if (requested === '') return 'pass a non-empty `prompt`: what the region should become.'
        const key = resolveApiKey(args.api_key)
        if (key === undefined) {
          return [
            'No SenseNova (日日新) API key, so nothing was generated.',
            '',
            'Provide one by either:',
            '  - adding SENSENOVA_API_KEY to ~/.dsh/.credentials.yaml',
            '  - setting the SENSENOVA_API_KEY environment variable',
            '  - passing api_key on this call',
            '',
            'Keys are created at https://platform.sensenova.cn (console → API Keys). The platform bills by credit, and a free tier exists on some accounts.',
          ].join('\n')
        }
        const source = typeof args.source === 'string' ? args.source.trim().toLowerCase() : 'layer'
        if (!['layer', 'selection', 'document', 'none'].includes(source)) {
          return 'source must be layer, selection, document or none.'
        }
        const variants = Number.isFinite(args.variants) ? Math.max(1, Math.min(3, Math.trunc(args.variants))) : 1

        let prompt = requested
        let styleLine = ''
        if (typeof args.style === 'string' && args.style.trim() !== '') {
          const wanted = args.style.trim()
          const hit = styleById(wanted) ?? matchStyle(wanted)[0]
          if (hit === undefined) {
            const known = listStyles().slice(0, 8).map((style) => style.id).join(', ')
            return `no style matches "${wanted}". Try photoshop_prompt action "styles" to search. Some ids: ${known} …`
          }
          prompt = `${hit.prompt ?? hit.style}\n\n用户需求：${requested}`
          styleLine = `style: ${hit.id} — ${hit.name} (${hit.category})`
        }

        const session = createSession()
        const startedAt = Date.now()
        try {
          const directory = workDir()
          let region = null
          let referencePath = null
          if (source !== 'none') {
            referencePath = join(directory, `ref-${stamp()}.jpg`)
            const exportOp = {
              op: 'export_region',
              path: referencePath,
              mode: source,
              format: 'jpeg',
              quality: 92,
              max_side: 2048,
            }
            if (typeof args.target === 'string' && args.target.trim() !== '') exportOp.target = args.target.trim()
            const { failure } = await runInternalPlan(session, [exportOp], {
              timeoutMs: 180000,
              signal: exec.signal,
            })
            const sidecar = `${referencePath}.json`
            if (!existsSync(sidecar)) {
              return `Photoshop could not export the reference region.\n${failure || 'export_region wrote no sidecar file'}`
            }
            region = JSON.parse(readFileSync(sidecar, 'utf8'))
          }

          // Alignment needs real pixels in a lossless format: the upload
          // reference is a JPEG, and decoding JPEG in zero-dependency Node is
          // not worth doing when Photoshop can write a 512px PNG in a moment.
          const alignEnabled = args.align !== false && region !== null
          let alignReferencePath = null
          if (alignEnabled) {
            alignReferencePath = join(directory, `align-ref-${stamp()}.png`)
            const alignOp = { op: 'export_region', path: alignReferencePath, mode: source, format: 'png', max_side: 512 }
            if (typeof region.layerPath === 'string' && region.layerPath !== '') alignOp.target = region.layerPath
            const { failure: alignFailure } = await runInternalPlan(session, [alignOp], {
              timeoutMs: 120000,
              signal: exec.signal,
            })
            if (!existsSync(`${alignReferencePath}.json`)) alignReferencePath = null
          }

          const images = []
          if (referencePath !== null) images.push(imageDataUrl(referencePath))
          const extra = Array.isArray(args.references) ? args.references.slice(0, 3) : []
          if (typeof args.reference === 'string' && args.reference.trim() !== '') extra.unshift(args.reference.trim())
          for (const path of extra) {
            if (!existsSync(path)) return `reference image not found: ${path}`
            images.push(imageDataUrl(path))
          }

          const size = resolveGenerateSize(args.size, region)
          const files = []
          const placed = []
          const alignNotes = []
          for (let index = 0; index < variants; index += 1) {
            const generated = await generateImage({
              prompt,
              images,
              size,
              apiKey: key,
              timeoutMs: Number.isFinite(args.timeout_ms) && args.timeout_ms > 0 ? args.timeout_ms : undefined,
            })
            const outputPath = join(directory, `gen-${stamp()}-${index + 1}.png`)
            writeImage(generated.b64, outputPath)
            files.push(outputPath)

            let placement = { x: region?.x, y: region?.y, w: region?.regionWidth, h: region?.regionHeight }
            if (alignEnabled && alignReferencePath !== null) {
              const alignment = estimateAlign(
                alignReferencePath, outputPath, region.regionWidth, region.regionHeight,
              )
              if (alignment.ok) {
                placement = alignedRect(placement, alignment)
                alignNotes.push(`align: s=${alignment.s.toFixed(4)} tx=${alignment.tx.toFixed(1)} ty=${alignment.ty.toFixed(1)} inliers=${alignment.inliers}/${alignment.matches} → place at ${Math.round(placement.x)},${Math.round(placement.y)} ${Math.round(placement.w)}x${Math.round(placement.h)}`)
              } else {
                alignNotes.push(`align: not applied — ${alignment.reason}; original rectangle used`)
              }
            }

            if (args.place !== false && region !== null) {
              const placeOp = {
                op: 'place_at',
                path: outputPath,
                x: placement.x,
                y: placement.y,
                width: placement.w,
                height: placement.h,
                stretch: args.stretch !== false,
                feather: Number.isFinite(args.feather) ? Math.max(0, args.feather) : 0,
                match_texture: args.match_texture !== false,
                name: `AI ${variants > 1 ? `${index + 1}/${variants} ` : ''}${stamp()}`,
              }
              const above = typeof args.above === 'string' && args.above.trim() !== '' ? args.above.trim() : region.layerPath
              if (above !== undefined && above !== null && above !== '') placeOp.above = above
              const { result: placedResult, failure: placeFailure } = await runInternalPlan(session, [placeOp], {
                timeoutMs: 180000,
                signal: exec.signal,
              })
              placed.push(placedResult?.ok === true
                ? `placed above "${region.layerName}"`
                : `NOT placed: ${placeFailure || placedResult?.error || 'unknown error'}`)
            } else if (args.place !== false) {
              placed.push('not placed: there was no region to place into')
            }
          }

          const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
          const lines = []
          lines.push(`generated ${files.length} image${files.length === 1 ? '' : 's'} with ${MODELS.image} in ${seconds}s`)
          if (styleLine !== '') lines.push(styleLine)
          if (region !== null) {
            lines.push(`region: ${source} "${region.layerName}" at ${region.x},${region.y} ${region.regionWidth}x${region.regionHeight} (of ${region.docWidth}x${region.docHeight})`)
            lines.push(`reference: ${basename(referencePath)} ${region.imageWidth}x${region.imageHeight}`)
          } else {
            lines.push('region: none — text to image, nothing to place back')
          }
          lines.push(`size: ${size}${region === null ? '' : ` (snapped from ${region.regionWidth}x${region.regionHeight})`}`)
          for (const file of files) lines.push(`file: ${file}`)
          for (const line of placed) lines.push(`photoshop: ${line}`)
          for (const line of alignNotes) lines.push(line)
          lines.push('')
          lines.push('The model redraws the whole region: small text, signatures and fine texture may change. Inspect before delivering, and keep the layer as a smart object so it can be swapped or hidden.')
          return lines.join('\n')
        } catch (error) {
          return `photoshop_generate failed: ${error.message ?? error}`
        } finally {
          session.cleanup()
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'photoshop_prompt',
      description:
        'The text half of the SenseNova (日日新) image flow, with no Photoshop document required for most actions. action "reverse" reads an image — the open document\'s region, or a file — and writes the five-section prompt that would reproduce it. action "expand" turns a one-line request into a production prompt. action "styles" searches the 58 built-in styles (e-commerce hero images, posters, photo edits) and returns their ids, which photoshop_generate accepts as `style`. action "presets" lists the six short instruction chips. Use this before generating when the prompt is vague or when you want a reference look; it costs one cheap text call, not an image.',
      parameters: {
        action: {
          type: 'string',
          enum: ['reverse', 'expand', 'styles', 'presets'],
          required: true,
          description: 'Which prompt job to do.',
        },
        prompt: { type: 'string', description: 'For action "expand": the one-line request to expand.' },
        path: { type: 'string', description: 'For action "reverse": an image file to read. Omit to read the open Photoshop document instead.' },
        source: {
          type: 'string',
          enum: ['layer', 'selection', 'document'],
          description: 'For action "reverse" reading from Photoshop: which region to read (default layer).',
        },
        target: { type: 'string', description: 'For action "reverse" reading from Photoshop: the layer to read, when it is not the active one.' },
        query: { type: 'string', description: 'For action "styles": a partial match on id, name, category or keywords. Omit to list them all.' },
        full: { type: 'boolean', description: 'For action "styles": include each style\'s full prompt text (long — 58 styles of it).' },
        api_key: { type: 'string', description: 'SenseNova API key for this call. Omit to use SENSENOVA_API_KEY or the DSH credentials file.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      timeoutMs: 300000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : ''
        if (!['reverse', 'expand', 'styles', 'presets'].includes(action)) {
          return 'action must be reverse, expand, styles or presets.'
        }

        if (action === 'presets') {
          const lines = ['Instruction presets — paste one into photoshop_generate and replace the <placeholders>:', '']
          for (const preset of PRESETS) lines.push(`- ${preset.label}: ${preset.text}`)
          return lines.join('\n')
        }

        if (action === 'styles') {
          const query = typeof args.query === 'string' ? args.query.trim() : ''
          const hits = query === '' ? listStyles() : matchStyle(query)
          if (hits.length === 0) return `no style matches "${query}". Try a category like 电商主图, 海报, 图片编辑, or a word like 白底.`
          const lines = [`${hits.length} of ${STYLES.length} styles${query === '' ? '' : ` matching "${query}"`}:`]
          for (const style of hits) {
            lines.push(`- ${style.id}  ${style.name}  [${style.category}/${style.mode}/${style.ratio}]`)
            if (args.full === true && typeof style.prompt === 'string') lines.push(`    ${style.prompt}`)
          }
          if (args.full !== true) lines.push('', 'Pass an id as `style` to photoshop_generate, or repeat with full: true to read the prompts.')
          return lines.join('\n')
        }

        const key = resolveApiKey(args.api_key)
        if (key === undefined) return 'No SenseNova API key: add SENSENOVA_API_KEY to ~/.dsh/.credentials.yaml, or pass api_key.'

        if (action === 'expand') {
          const wanted = typeof args.prompt === 'string' ? args.prompt.trim() : ''
          if (wanted === '') return 'pass `prompt`: the one-line request to expand.'
          const reply = await chat(
            [
              { role: 'system', content: EXPAND_PROMPT_SYSTEM },
              { role: 'user', content: `需求：${wanted}` },
            ],
            { model: MODELS.vision, maxTokens: 1200, apiKey: key },
          )
          if (reply.text === '') return `the model returned nothing (finish: ${reply.finish}). Try again, or write the prompt yourself.`
          return `${reply.text}\n\n(${reply.model}, ${reply.text.length} characters. Pass this to photoshop_generate as \`prompt\`.)`
        }

        // action === 'reverse'
        let imagePath = typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim() : null
        let contextLine = ''
        const session = imagePath === null ? createSession() : null
        try {
          if (session !== null) {
            const source = typeof args.source === 'string' ? args.source.trim().toLowerCase() : 'layer'
            if (!['layer', 'selection', 'document'].includes(source)) return 'source must be layer, selection or document.'
            imagePath = join(workDir(), `reverse-${stamp()}.jpg`)
            const exportOp = { op: 'export_region', path: imagePath, mode: source, format: 'jpeg', quality: 90, max_side: 1536 }
            if (typeof args.target === 'string' && args.target.trim() !== '') exportOp.target = args.target.trim()
            const { failure } = await runInternalPlan(session, [exportOp], { timeoutMs: 180000, signal: exec.signal })
            if (!existsSync(`${imagePath}.json`)) {
              return `Photoshop could not export an image to read.\n${failure || 'no document open?'}`
            }
            const sidecar = JSON.parse(readFileSync(`${imagePath}.json`, 'utf8'))
            contextLine = buildExpandContext({
              width: sidecar.regionWidth,
              height: sidecar.regionHeight,
              hasReference: true,
              layerName: sidecar.layerName,
            })
          } else if (!existsSync(imagePath)) {
            return `image not found: ${imagePath}`
          }

          const reply = await chat(
            [
              { role: 'system', content: REVERSE_PROMPT_SYSTEM },
              {
                role: 'user',
                content: [
                  { type: 'text', text: `${contextLine}看这张图，按规则写出提示词。` },
                  { type: 'image_url', image_url: { url: imageDataUrl(imagePath) } },
                ],
              },
            ],
            { model: MODELS.vision, maxTokens: 1200, apiKey: key },
          )
          if (reply.text === '') return `the model returned nothing (finish: ${reply.finish}).`
          return `${reply.text}\n\n(${reply.model}, read from ${basename(imagePath)}. Pass this to photoshop_generate as \`prompt\`.)`
        } catch (error) {
          return `photoshop_prompt failed: ${error.message ?? error}`
        } finally {
          if (session !== null) session.cleanup()
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'photoshop_relayer',
      description:
        'Split a flat image into independently editable Photoshop layers. A vision model reads the open document and writes a layer plan (3-8 layers with boxes and kinds); then each planned layer is rebuilt the way that suits it — text becomes a real editable type layer (wording, colour, weight, italic and alignment, size fitted to the box), objects are cut out with Photoshop\'s Object Selection and a mask, and the background stays the original. mode "rebuild" is the AI-restructuring route: the planner lists only the later-added overlays, and an image model repaints a scene bottom with those overlays removed (images/edits, one paid image generation); the overlays are then extracted from the original on top of it. Pieces that cannot be rebuilt are reported rather than dropped silently. Works best on a flat poster or a design with a clear structure; run it on a document that is one merged image, not one that is already layered.',
      parameters: {
        apply: { type: 'boolean', description: 'Create the layers (default true). Set false to only see the plan the vision model proposes (and, in rebuild mode, the prompt the image edit would use).' },
        mode: { type: 'string', enum: ['pixel', 'rebuild'], description: 'pixel (default): keep the original as the background and cut every planned layer out of it. rebuild: plan only the overlays that were later added on top, have SenseNova images/edits repaint the scene without them (spends one image generation), place that as the new bottom smart object, then extract the overlays from the original pixels.' },
        max_layers: { type: 'number', description: 'Stop after this many planned layers, 1 to 12 (default 8). The scene/background layer counts as one.' },
        text: { type: 'boolean', description: 'Rebuild text as real editable type layers (default true). Set false to treat text boxes as objects.' },
        hide_source: { type: 'boolean', description: 'Hide the original flat layer once the pieces exist. Default true: a full-canvas copy of it becomes the background inside the group in pixel mode, and in rebuild mode the repainted scene replaces it. Pass false to keep the original visible for comparison.' },
        api_key: { type: 'string', description: 'SenseNova API key for this call. Omit to use SENSENOVA_API_KEY or the DSH credentials file.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      timeoutMs: 900000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const key = resolveApiKey(args.api_key)
        if (key === undefined) return 'No SenseNova API key: add SENSENOVA_API_KEY to ~/.dsh/.credentials.yaml, or pass api_key.'
        const mode = args.mode === 'rebuild' ? 'rebuild' : 'pixel'
        const maxLayers = Number.isFinite(args.max_layers) ? Math.max(1, Math.min(12, Math.trunc(args.max_layers))) : 8
        const wantText = args.text !== false
        const session = createSession()
        try {
          const directory = workDir()
          const runTag = stamp()
          const overviewPath = join(directory, `relayer-${runTag}.jpg`)
          const { failure } = await runInternalPlan(session, [{
            op: 'export_region', path: overviewPath, mode: 'document', format: 'jpeg', quality: 90, max_side: 1536,
          }], { timeoutMs: 180000, signal: exec.signal })
          const overviewSidecar = `${overviewPath}.json`
          if (!existsSync(overviewSidecar)) {
            return `Photoshop could not export the document for planning.\n${failure || 'is a document open?'}`
          }
          const overview = JSON.parse(readFileSync(overviewSidecar, 'utf8'))
          const docWidth = overview.docWidth
          const docHeight = overview.docHeight
          const baseLayerName = overview.layerName

          const planReply = await chat(
            [
              { role: 'system', content: mode === 'rebuild' ? REBUILD_SYSTEM : LAYER_PLAN_SYSTEM },
              {
                role: 'user',
                content: [
                  { type: 'text', text: mode === 'rebuild' ? '判断哪些是后期叠加层，输出 JSON 数组。' : '把这张图拆成图层。' },
                  { type: 'image_url', image_url: { url: imageDataUrl(overviewPath) } },
                ],
              },
            ],
            { model: MODELS.plan, maxTokens: mode === 'rebuild' ? 2400 : 1200, apiKey: key },
          )
          const plan = mode === 'rebuild' ? parseRebuildPlan(planReply.text) : parseLayerPlan(planReply.text)
          if (!plan.ok) {
            const kind = mode === 'rebuild' ? 'rebuild' : 'layer'
            return `The planner (${planReply.model}) returned no usable ${kind} plan: ${plan.reason}\n---\n${planReply.text.slice(0, 400)}`
          }
          const planned = toPixelRects(plan.layers, docWidth, docHeight).slice(0, maxLayers)

          const lines = []
          lines.push(`plan from ${planReply.model}: ${planned.length} ${mode === 'rebuild' ? 'rebuild ' : ''}layer(s) on a ${docWidth}x${docHeight} canvas`)
          for (const layer of planned) {
            lines.push(`  ${String(layer.kind).padEnd(10)} ${layer.name}`
              + `  [x ${layer.rect.x} y ${layer.rect.y}  ${layer.rect.w}x${layer.rect.h}]`
              + (mode === 'rebuild' && layer.en ? `  en: ${layer.en}` : ''))
          }
          if (args.apply === false) {
            if (mode === 'rebuild') lines.push('', `remove prompt: ${buildRemovePrompt(planned)}`)
            lines.push('', '(apply: false — nothing was generated and no layer was created)')
            return lines.join('\n')
          }

          const created = []
          const notes = []
          let sceneName = ''
          let generationLine = ''

          // ── rebuild: repaint the scene without the overlays and place it at the bottom
          if (mode === 'rebuild') {
            const sourcePath = join(directory, `relayer-src-${runTag}.jpg`)
            await runInternalPlan(session, [{
              op: 'export_region', path: sourcePath, mode: 'document', format: 'jpeg', quality: 95, max_side: 2560,
            }], { timeoutMs: 180000, signal: exec.signal })
            if (!existsSync(sourcePath)) {
              return [...lines, '', 'The image edit needs a source export, but Photoshop could not write it — nothing was created.'].join('\n')
            }
            const removePrompt = buildRemovePrompt(planned)
            const size = legalApiSize(docWidth, docHeight)
            const startedAt = Date.now()
            lines.push('', `repainting the scene without the overlays (${MODELS.image}, ${size})…`)
            const generated = await generateImage({
              prompt: removePrompt, images: [imageDataUrl(sourcePath)], size, apiKey: key, timeoutMs: 240000,
            })
            const scenePath = join(directory, `relayer-scene-${runTag}.png`)
            writeImage(generated.b64, scenePath)
            generationLine = `scene repainted with ${generated.model} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s, size ${size} → ${basename(scenePath)}`
            sceneName = 'S · 场景底（AI 重构）'
            const placed = await runInternalPlan(session, [{
              op: 'place_at', path: scenePath, x: 0, y: 0, width: docWidth, height: docHeight,
              stretch: true, name: sceneName,
            }], { timeoutMs: 180000, signal: exec.signal })
            if (placed.result?.ok === true) {
              created.push({ index: 0, name: sceneName, kind: 'scene' })
            } else {
              const why = placed.failure || placed.result?.error || 'place_at failed'
              return [...lines, '', `The repainted scene could not be placed: ${why}`, ...notes.map((note) => `note: ${note}`)].join('\n')
            }
          }

          // ── objects first: Object Selection reads the ACTIVE layer's pixels, and
          // a text layer made earlier would steal that role. Every attempt also
          // names the flat source explicitly because each masked copy becomes
          // active as soon as it is made.
          const overlays = planned
            .map((layer, index) => ({ layer, index }))
            .filter(({ layer }) => layer.kind !== 'background' && layer.kind !== 'scene')
          const objectEntries = overlays.filter(({ layer }) => !(layer.kind === 'text' && wantText))
          const textEntries = overlays.filter(({ layer }) => layer.kind === 'text' && wantText)

          for (const { layer, index } of objectEntries) {
            const rect = layer.rect
            const safeName = `${layer.kind === 'text' ? 'T' : 'O'}${index + 1} · ${layer.name}`.slice(0, 40)
            try {
              const attempts = [
                { label: 'box', rect },
                { label: 'box ×1.15', rect: growRect(rect, docWidth, docHeight, 1.15) },
                { label: 'box ×1.3', rect: growRect(rect, docWidth, docHeight, 1.3) },
              ]
              let chosen = null
              let usedNote = ''
              let lastFailure = ''
              for (const attempt of attempts) {
                const box = attempt.rect
                const selected = await runInternalPlan(session, [{
                  op: 'select_object', mode: 'object', target: baseLayerName,
                  x: box.x, y: box.y, width: box.w, height: box.h,
                }], { timeoutMs: 180000, signal: exec.signal })
                if (selected.result?.ok === true) {
                  chosen = attempt
                  usedNote = (selected.result.notes ?? []).find((note) => typeof note === 'string' && note.startsWith('select_object:')) ?? ''
                  break
                }
                lastFailure = selected.failure || selected.result?.error || 'no selection'
              }
              if (chosen === null) {
                notes.push(`object "${layer.name}": ${lastFailure || 'no selection'} (tried the box and its ×1.15 / ×1.3 expansions)`)
                continue
              }
              const copied = await runInternalPlan(session, [
                { op: 'duplicate_layer', target: baseLayerName, name: safeName },
                { op: 'add_mask', target: safeName, mode: 'from_selection' },
                { op: 'deselect' },
              ], { timeoutMs: 180000, signal: exec.signal })
              if (copied.result?.ok === true) {
                created.push({ index, name: safeName, kind: layer.kind })
                const how = chosen.label + (usedNote === '' ? '' : ` (${usedNote.replace('select_object: ', '')})`)
                lines.push(`  cut ${layer.name} via ${how}`)
              } else {
                notes.push(`object "${layer.name}": ${copied.failure || copied.result?.error || 'cutout failed'}`)
                try { await runInternalPlan(session, [{ op: 'deselect' }], { timeoutMs: 60000, signal: exec.signal }) } catch (deselectError) { }
              }
            } catch (error) {
              notes.push(`"${layer.name}": ${error.message ?? error}`)
            }
          }

          // ── text: real type. Rebuild plans carry the wording/style already;
          // pixel plans read them off the crop with the vision model.
          for (const { layer, index } of textEntries) {
            const rect = layer.rect
            const safeName = `T${index + 1} · ${layer.name}`.slice(0, 40)
            try {
              let box = null
              if (mode === 'rebuild') {
                const style = String(layer.style ?? '').toLowerCase()
                box = {
                  text: layer.text ?? '',
                  color: layer.color ?? '#FFFFFF',
                  bold: style.includes('bold'),
                  italic: style.includes('italic'),
                  align: layer.align ?? 'left',
                }
              } else {
                const cropPath = join(directory, `relayer-text-${index}.jpg`)
                await runInternalPlan(session, [{
                  op: 'export_region', path: cropPath, mode: 'rect',
                  x: rect.x, y: rect.y, width: rect.w, height: rect.h,
                  format: 'jpeg', quality: 92, max_side: 640,
                }], { timeoutMs: 120000, signal: exec.signal })
                if (!existsSync(cropPath)) {
                  notes.push(`text "${layer.name}": could not export the crop`)
                  continue
                }
                const seen = await chat(
                  [
                    { role: 'system', content: TEXT_BOX_SYSTEM },
                    { role: 'user', content: [{ type: 'image_url', image_url: { url: imageDataUrl(cropPath) } }] },
                  ],
                  { model: MODELS.vision, maxTokens: 500, apiKey: key },
                )
                box = parseTextBox(seen.text)
              }
              if (String(box.text ?? '').trim() === '') {
                notes.push(`text "${layer.name}": no readable wording — skipped`)
                continue
              }
              const added = await runInternalPlan(session, [{
                op: 'add_text_in_box', text: box.text,
                x: rect.x, y: rect.y, width: rect.w, height: rect.h,
                name: safeName, color: box.color, bold: box.bold === true,
                italic: box.italic === true, align: box.align ?? 'left',
              }], { timeoutMs: 120000, signal: exec.signal })
              if (added.result?.ok === true) {
                const fontNote = (added.result.notes ?? []).find((note) => typeof note === 'string' && note.startsWith('add_text_in_box:'))
                created.push({ index, name: safeName, kind: 'text' })
                if (fontNote) lines.push(`  type ${layer.name}: ${fontNote.replace('add_text_in_box: ', '')}`)
              } else {
                notes.push(`text "${layer.name}": ${added.failure || added.result?.error || 'add_text_in_box failed'}`)
              }
            } catch (error) {
              notes.push(`"${layer.name}": ${error.message ?? error}`)
            }
          }

          // ── pixel route: a full-canvas copy of the original is the background
          // inside the group, so hiding the source does not erase the canvas.
          let backgroundCopy = ''
          const hideSource = args.hide_source !== false
          if (mode === 'pixel' && hideSource) {
            backgroundCopy = 'B · 背景（原图）'
            const copied = await runInternalPlan(session, [
              { op: 'duplicate_layer', target: baseLayerName, name: backgroundCopy },
            ], { timeoutMs: 120000, signal: exec.signal })
            if (copied.result?.ok === true) created.push({ index: -1, name: backgroundCopy, kind: 'background' })
            else notes.push(`background copy: ${copied.failure || copied.result?.error || 'duplicate_layer failed'}`)
          }

          if (created.length === 0) {
            return [...lines, '', 'Nothing was created.', ...notes.map((note) => `note: ${note}`)].join('\n')
          }
          const groupName = `拆层 · ${runTag}`
          // Move layers into the group bottom → top: an INSIDE move lands on
          // top of the group, so the plan's stacking order is preserved.
          const ordered = [...created].sort((left, right) => left.index - right.index)
          const grouped = await runInternalPlan(session, [
            { op: 'add_group', name: groupName },
            ...ordered.map((entry) => ({ op: 'move_layer', target: entry.name, into: groupName })),
          ], { timeoutMs: 180000, signal: exec.signal })
          const grouping = grouped.result?.ok === true ? '' : ` (grouping failed: ${grouped.failure || grouped.result?.error})`
          if (hideSource) {
            await runInternalPlan(session, [{ op: 'set_visibility', target: baseLayerName, visible: false }], {
              timeoutMs: 60000,
              signal: exec.signal,
            })
          }

          lines.push('', `created ${ordered.length} layer(s) in group "${groupName}"${grouping}:`)
          for (const entry of ordered) lines.push(`  - ${entry.name}`)
          for (const note of notes) lines.push(`note: ${note}`)
          lines.push('')
          if (mode === 'rebuild') {
            lines.push(generationLine)
            lines.push('The group bottom is an AI-repainted scene (a smart object) with the overlays removed; the layers above it are cut from the original pixels. The repaint is not pixel-faithful — inspect seams, edges and any lettering the scene itself carries.')
            if (hideSource) lines.push(`The original flat layer "${baseLayerName}" was hidden; it is still there to compare against the rebuild.`)
            else lines.push(`The original flat layer "${baseLayerName}" was left visible underneath the group.`)
          } else {
            lines.push('Text layers are real editable type. Object layers are copies of the source masked to Photoshop\'s object selection.')
            if (backgroundCopy !== '') {
              lines.push(`The group bottom "${backgroundCopy}" is a full-canvas copy of the original, so the group is self-contained and the source layer "${baseLayerName}" was hidden — one click away to compare.`)
            } else {
              lines.push(`The original flat layer "${baseLayerName}" is still visible underneath — the pieces are masked copies of it.`)
            }
          }
          return lines.join('\n')
        } catch (error) {
          return `photoshop_relayer failed: ${error.message ?? error}`
        } finally {
          session.cleanup()
        }
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'photoshop_reference',
      description:
        'List the operations that photoshop_apply accepts, with the fields each one takes and what it does. Call this when a Photoshop task needs an operation you are not certain about, or to discover what is possible. Returns the whole vocabulary, or one group of it. Requires no running Photoshop.',
      parameters: {
        group: {
          type: 'string',
          enum: VOCABULARY.map((section) => section.group),
          description: 'Return only this group. Omit for the complete vocabulary.',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      timeoutMs: 30000,
      isConcurrencySafe: () => true,
      async execute(args) {
        const group = typeof args.group === 'string' && args.group.trim() !== '' ? args.group.trim() : undefined
        return formatReference(group)
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'photoshop_run_jsx',
      description:
        'Run arbitrary ExtendScript inside the local Photoshop and return what the script evaluates to. This is the escape hatch for anything without a dedicated tool: batch actions, layer work, resizing, applying recorded actions, or inspecting the document. The script runs with Photoshop\'s scripting DOM (app, documents, executeAction) and its return value is reported as text, so end a script with the value you want back. Modal dialogs are suppressed and restored, and no document the script did not open is closed.',
      parameters: {
        script: { type: 'string', description: 'ExtendScript source to evaluate. Its result value is returned.' },
        path: { type: 'string', description: 'Path to a .jsx file to run instead of inline script. Ignored when script is given.' },
        timeout_ms: { type: 'number', description: 'Cooperative time budget in milliseconds.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      timeoutMs: defaultTimeoutMs(),
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        let code = typeof args.script === 'string' ? args.script : ''
        if (code.trim() === '' && typeof args.path === 'string' && args.path.trim() !== '') {
          const file = resolve(args.path)
          try {
            code = readFileSync(file, 'utf8')
          } catch (error) {
            return `Could not read ${file}: ${error?.message ?? String(error)}`
          }
        }
        if (code.trim() === '') return 'Nothing to run: pass either script (source) or path (a .jsx file).'

        const session = createSession()
        try {
          const { outcome, result, failure } = await roundTrip(session, rawScript({ code, resultPath: session.resultPath }), {
            timeoutMs: Number.isFinite(args.timeout_ms) && args.timeout_ms > 0 ? args.timeout_ms : defaultTimeoutMs(),
            signal: exec.signal,
          })
          if (failure !== '') return `Photoshop script failed.\n${failure}`
          const lines = []
          const value = result?.result
          if (result?.ok !== true) {
            lines.push('Photoshop reported a script error.')
            if (result?.error !== undefined) lines.push(String(result.error))
            if (result?.errorLine !== undefined) lines.push(`line ${result.errorLine}`)
            return lines.join('\n')
          }
          lines.push(value === null || value === undefined ? '(script returned no value)' : String(value))
          if (result?.documentsOpen !== undefined) lines.push(`documents open after the call: ${result.documentsOpen}`)
          return lines.join('\n')
        } finally {
          session.cleanup()
        }
      },
    }),
  )

  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt !== undefined) {
    systemPrompt.section({
      name: 'tool:photoshop',
      order: PROMPT_SECTION_ORDER,
      text:
        'The photoshop_* tools drive the user\'s own Adobe Photoshop (Windows, COM automation). photoshop_inspect reads what is open; photoshop_apply runs a plan of named operations; photoshop_batch applies one plan to many files in a single session; photoshop_cutout extracts subjects as transparent PNGs and beats any open-source matting model; photoshop_generate redraws a region with the SenseNova (日日新) image model and places the result back as a smart object (it spends platform credit, and auto-aligns the result); photoshop_prompt reverse-engineers or expands prompts and searches the built-in styles; photoshop_relayer splits a flat image into editable layers (experimental); photoshop_reference lists the operations; photoshop_run_jsx is the escape hatch. Inspect before naming a layer, and pass many files to photoshop_batch in one call rather than one call per file. When a Photoshop call fails for a non-obvious reason, run photoshop_status. Load the "photoshop" skill before non-trivial Photoshop work: it documents the workflow and the quirks of this installation.',
    })
  }

  const skills = ctx.get('skills')
  if (skills !== undefined) {
    skills.register(SKILL)
  }
}
