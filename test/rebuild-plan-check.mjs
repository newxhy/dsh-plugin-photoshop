/**
 * Unit checks for the rebuild planner parser / remove-prompt builder and the
 * extra italic field of the text-box parser. No Photoshop, no network.
 */
import assert from 'node:assert/strict'
import { buildRemovePrompt, parseRebuildPlan, parseTextBox, toPixelRects } from '../lib/prompts.js'

// A normal reply: bbox alias, a text without wording (must degrade to
// decoration), a scene entry the model slipped in (must be skipped), and a
// box clamped to the canvas.
const reply = '```json\n' + JSON.stringify([
  { name: 'scene', kind: 'scene', box: [0, 0, 1, 1] },
  { name: '瓶', kind: 'object', box: [0.5, 0.2, 0.35, 0.6], en: 'soda bottle', text: '' },
  { name: '标语', kind: 'text', box: [0.1, 0.7, 0.4, 0.1], en: 'slogan', text: 'POP', color: '#FFFFFF', style: 'bold_italic', align: 'center' },
  { name: '空文字', kind: 'text', box: [0.05, 0.05, 0.1, 0.08], en: 'icon' },
  { name: '越界', kind: 'object', box: [0.9, 0.9, 0.3, 0.3], en: 'badge' },
  { name: '坏框', kind: 'object', box: [0.1] },
]) + '\n```'
const plan = parseRebuildPlan(reply)
assert.equal(plan.ok, true)
assert.equal(plan.layers[0].kind, 'scene')
assert.deepEqual(plan.layers[0].box, [0, 0, 1, 1])
assert.equal(plan.layers.filter((layer) => layer.kind === 'scene').length, 1)
assert.equal(plan.layers[1].name, '瓶')
assert.equal(plan.layers[2].kind, 'text')
assert.equal(plan.layers[2].style, 'bold_italic')
assert.equal(plan.layers[2].align, 'center')
assert.equal(plan.layers[3].kind, 'decoration')
assert.ok(Math.abs(plan.layers[4].box[2] - 0.1) < 1e-9)
assert.ok(plan.layers[4].box[0] + plan.layers[4].box[2] <= 1)
assert.equal(plan.layers.length, 5)

// Per-mille coordinates.
const milli = parseRebuildPlan(JSON.stringify([
  { name: '瓶', kind: 'object', box: [500, 200, 350, 600], en: 'bottle' },
]))
assert.equal(milli.ok, true)
assert.ok(Math.abs(milli.layers[1].box[0] - 0.5) < 1e-9)
assert.ok(Math.abs(milli.layers[1].box[3] - 0.6) < 1e-9)

// Nothing but a scene → not a usable rebuild plan.
assert.equal(parseRebuildPlan('[{"kind":"scene","box":[0,0,1,1]}]').ok, false)
assert.equal(parseRebuildPlan('no json here').ok, false)

const prompt = buildRemovePrompt(plan.layers)
assert.ok(prompt.includes('soda bottle, slogan, icon, badge'))
assert.ok(prompt.includes('KEEP EVERYTHING ELSE EXACTLY AS IS'))
assert.ok(!prompt.includes('POP'))

const empty = buildRemovePrompt([{ en: '' }])
assert.ok(empty.includes('the product, logo and text overlays'))

const pixels = toPixelRects(plan.layers, 1000, 2000)
assert.deepEqual(pixels[2].rect, { x: 100, y: 1400, w: 400, h: 200 })

const box = parseTextBox('{"text":"POP","color":"#fff","bold":true,"italic":true,"align":"center"}')
assert.equal(box.italic, true)
assert.equal(box.align, 'center')
assert.equal(parseTextBox('nonsense').italic, false)

console.log('rebuild plan check passed')
