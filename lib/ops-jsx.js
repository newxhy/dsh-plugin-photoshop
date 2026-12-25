/**
 * dsh-plugin-photoshop — the operation handlers.
 *
 * One generated ExtendScript program carries the whole vocabulary as a registry
 * of `name: function (op, doc)` handlers plus a dispatcher. Node sends the plan
 * as JSON and Photoshop executes it, which means a plan of any length costs one
 * COM round trip and can be wrapped in a single undo step.
 *
 * Three rules hold throughout:
 *
 *  - **Every handler validates what it is given** and throws a message naming the
 *    operation, because a plan is written by a model and a silent no-op is worse
 *    than a refusal.
 *  - **Layers are addressed, never guessed.** `dshResolveLayer` accepts the index
 *    path and the name path that `photoshop_inspect` prints, so the two tools
 *    share one addressing scheme.
 *  - **Nothing is written to an input file.** The only op that touches disk is
 *    `save_as`, which writes a copy to a path the caller named.
 *
 * The handler names are the vocabulary. `test/e2e.mjs` asks Photoshop for this
 * list and asserts it matches `lib/vocabulary.js`, so documentation and
 * behaviour cannot drift apart unnoticed.
 */

import { prelude } from './jsx.js'

/** The handler registry and dispatcher, as ExtendScript source. */
const HANDLERS = `
var DSH_RESULT = { started: false, applied: [] };

/** Notes an operation wants the caller to see, e.g. the files it wrote. */
var DSH_NOTES = [];

function dshNote(text) {
  if (DSH_NOTES.length < 50) DSH_NOTES.push(String(text));
}

/**
 * Turn a layer name into something a filesystem will accept. Written as a loop
 * rather than a regular expression because the character class would need three
 * levels of backslash escaping across the JavaScript and ExtendScript layers,
 * and a silently wrong class is not worth the brevity.
 */
function dshSafeName(text) {
  var name = String(text);
  var out = '';
  for (var i = 0; i < name.length; i++) {
    var ch = name.charAt(i);
    if (ch === '/' || ch === '\\\\' || ch === ':' || ch === '*' || ch === '?' || ch === '"' || ch === '<' || ch === '>' || ch === '|') out += '_';
    else out += ch;
  }
  while (out.length > 0 && (out.charAt(out.length - 1) === ' ' || out.charAt(out.length - 1) === '.')) {
    out = out.substring(0, out.length - 1);
  }
  return out.length === 0 ? 'layer' : out;
}

/**
 * Build a name → enumeration-value table once, at load time.
 *
 * The values are resolved here rather than at call time on purpose: a plan can
 * run inside the script string that suspendHistory evaluates, and eval in
 * that nested scope does not reliably see Photoshop's global host objects — a
 * call-time lookup silently yields undefined, which Photoshop then rejects with
 * a bare "invalid enumeration value". Resolving eagerly also means a member this
 * version does not have simply never appears in the table, and dshEnum reports
 * which names are actually available.
 */
function dshEnumTable(typeName, members) {
  var table = {};
  for (var key in members) {
    if (!members.hasOwnProperty(key)) continue;
    try {
      var value = eval(typeName + '.' + members[key]);
      if (value !== undefined && value !== null) table[key] = value;
    } catch (error) { }
  }
  return table;
}

var BLEND_BY_NAME = dshEnumTable('BlendMode', {
  normal: 'NORMAL', dissolve: 'DISSOLVE', darken: 'DARKEN', multiply: 'MULTIPLY', colorburn: 'COLORBURN',
  linearburn: 'LINEARBURN', lighten: 'LIGHTEN', screen: 'SCREEN', colordodge: 'COLORDODGE',
  lineardodge: 'LINEARDODGE', overlay: 'OVERLAY', softlight: 'SOFTLIGHT', hardlight: 'HARDLIGHT',
  vividlight: 'VIVIDLIGHT', linearlight: 'LINEARLIGHT', pinlight: 'PINLIGHT', hardmix: 'HARDMIX',
  difference: 'DIFFERENCE', exclusion: 'EXCLUSION', subtract: 'SUBTRACT', divide: 'DIVIDE',
  hue: 'HUE', saturation: 'SATURATION', color: 'COLOR', luminosity: 'LUMINOSITY',
  darkercolor: 'DARKERCOLOR', lightercolor: 'LIGHTERCOLOR', passthrough: 'PASSTHROUGH'
});

var ANCHOR_BY_NAME = dshEnumTable('AnchorPosition', {
  top_left: 'TOPLEFT', top_center: 'TOPCENTER', top_right: 'TOPRIGHT',
  middle_left: 'MIDDLELEFT', center: 'MIDDLECENTER', middle_center: 'MIDDLECENTER',
  middle_right: 'MIDDLERIGHT', bottom_left: 'BOTTOMLEFT', bottom_center: 'BOTTOMCENTER',
  bottom_right: 'BOTTOMRIGHT'
});

var RESAMPLE_BY_NAME = dshEnumTable('ResampleMethod', {
  nearest: 'NEARESTNEIGHBOR', bilinear: 'BILINEAR', bicubic: 'BICUBIC',
  bicubic_smoother: 'BICUBICSMOOTHER', bicubic_sharper: 'BICUBICSHARPER'
});

var FILL_BY_NAME = dshEnumTable('DocumentFill', {
  white: 'WHITE', transparent: 'TRANSPARENT', background: 'BACKGROUNDCOLOR'
});

// Changing an existing document's mode and creating a new one take two different
// enumerations; passing one where the other belongs is an "invalid enumeration
// value" with no further explanation, so they are kept apart deliberately.
var MODE_BY_NAME = dshEnumTable('ChangeMode', {
  rgb: 'RGB', grayscale: 'GRAYSCALE', cmyk: 'CMYK', lab: 'LAB', bitmap: 'BITMAP',
  multichannel: 'MULTICHANNEL', indexed: 'INDEXEDCOLOR'
});

var NEW_DOCUMENT_MODE_BY_NAME = dshEnumTable('NewDocumentMode', {
  rgb: 'RGB', grayscale: 'GRAYSCALE', cmyk: 'CMYK', lab: 'LAB', bitmap: 'BITMAP'
});

var INTENT_BY_NAME = dshEnumTable('Intent', {
  perceptual: 'PERCEPTUAL', relative_colorimetric: 'RELATIVECOLORIMETRIC',
  saturation: 'SATURATION', absolute_colorimetric: 'ABSOLUTECOLORIMETRIC'
});

var JUSTIFY_BY_NAME = dshEnumTable('Justification', {
  left: 'LEFT', center: 'CENTER', right: 'RIGHT', justified: 'JUSTIFIEDLEFT'
});

var SMART_BLUR_MODE = dshEnumTable('SmartBlurMode', {
  normal: 'NORMAL', edge_only: 'EDGEONLY', overlay_edge_only: 'OVERLAYPEONLY'
});

var SMART_BLUR_QUALITY = dshEnumTable('SmartBlurQuality', {
  low: 'LOW', medium: 'MEDIUM', high: 'HIGH'
});

var RADIAL_BLUR_METHOD = dshEnumTable('RadialBlurMethod', { spin: 'SPIN', zoom: 'ZOOM' });

// Radial blur and smart blur each have their own quality enumeration; they are
// not interchangeable even though both are called "quality".
var RADIAL_BLUR_QUALITY = dshEnumTable('RadialBlurQuality', { draft: 'DRAFT', good: 'GOOD', best: 'BEST' });

var NOISE_DISTRIBUTION = dshEnumTable('NoiseDistribution', { uniform: 'UNIFORM', gaussian: 'GAUSSIAN' });

var OFFSET_WRAP = dshEnumTable('OffsetUndefinedAreas', {
  wraparound: 'WRAPAROUND', repeat_edge: 'REPEATEDGEPIXELS'
});

var SPHERIZE_MODE = dshEnumTable('SpherizeMode', {
  normal: 'NORMAL', horizontal_only: 'HORIZONTALONLY', vertical_only: 'VERTICALONLY'
});

function dshNumber(value, what, fallback) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(what + ' is required');
  }
  var number = Number(value);
  if (isNaN(number)) throw new Error(what + ' must be a number, got ' + String(value));
  return number;
}

function dshPx(value, what, fallback) {
  return UnitValue(dshNumber(value, what, fallback), 'px');
}

function dshBool(value, fallback) {
  if (value === undefined || value === null) return fallback;
  return value === true;
}

function dshColor(value, fallback) {
  if (value === undefined || value === null) {
    if (fallback === undefined) throw new Error('a colour is required — use "#rrggbb" or { r: 0-255, g: …, b: … }');
    return fallback;
  }
  var colour = new SolidColor();
  if (typeof value === 'string') {
    var hex = String(value).replace('#', '');
    if (hex.length !== 6) throw new Error('colour "' + value + '" must be a 6-digit hex value like "#ff8800"');
    colour.rgb.red = parseInt(hex.substring(0, 2), 16);
    colour.rgb.green = parseInt(hex.substring(2, 4), 16);
    colour.rgb.blue = parseInt(hex.substring(4, 6), 16);
    return colour;
  }
  colour.rgb.red = Math.round(dshNumber(value.r, 'colour.r'));
  colour.rgb.green = Math.round(dshNumber(value.g, 'colour.g'));
  colour.rgb.blue = Math.round(dshNumber(value.b, 'colour.b'));
  return colour;
}

function dshColorDescriptor(value) {
  var descriptor = new ActionDescriptor();
  if (typeof value === 'string') {
    var hex = String(value).replace('#', '');
    if (hex.length !== 6) throw new Error('colour "' + value + '" must be a 6-digit hex value like "#ff8800"');
    descriptor.putDouble(charIDToTypeID('Rd  '), parseInt(hex.substring(0, 2), 16));
    descriptor.putDouble(charIDToTypeID('Grn '), parseInt(hex.substring(2, 4), 16));
    descriptor.putDouble(charIDToTypeID('Bl  '), parseInt(hex.substring(4, 6), 16));
    return descriptor;
  }
  descriptor.putDouble(charIDToTypeID('Rd  '), dshNumber(value.r, 'colour.r'));
  descriptor.putDouble(charIDToTypeID('Grn '), dshNumber(value.g, 'colour.g'));
  descriptor.putDouble(charIDToTypeID('Bl  '), dshNumber(value.b, 'colour.b'));
  return descriptor;
}

/** Look up a name in an already-resolved enum table. */
function dshEnum(table, value, what) {
  var resolved = table[String(value).toLowerCase()];
  if (resolved === undefined) {
    var allowed = [];
    for (var key in table) { if (table.hasOwnProperty(key)) allowed.push(key); }
    throw new Error(what + ' must be one of ' + allowed.join(', ') + ' — got "' + String(value) + '"');
  }
  return resolved;
}

function dshDocumentFor(op) {
  if (op.document !== undefined && op.document !== null && String(op.document) !== '') {
    var wanted = String(op.document);
    for (var i = 0; i < app.documents.length; i++) {
      if (String(app.documents[i].name) === wanted) return app.documents[i];
    }
    throw new Error('no open document named "' + wanted + '"');
  }
  if (app.documents.length === 0) throw new Error('no document is open');
  return app.activeDocument;
}

function dshLayerNames(container, prefix, collected) {
  for (var i = 0; i < container.length; i++) {
    var layer = container[i];
    var path = prefix === '' ? String(i) : prefix + '.' + i;
    collected.push({ name: String(layer.name), path: path });
    if (String(layer.typename) === 'LayerSet') {
      try { dshLayerNames(layer.layers, path, collected); } catch (error) { }
    }
  }
  return collected;
}

function dshResolveLayer(doc, selector) {
  if (selector === undefined || selector === null || String(selector) === '') return doc.activeLayer;
  var text = String(selector);

  if (/^[0-9]+(\\.[0-9]+)*$/.test(text)) {
    var parts = text.split('.');
    var container = doc.layers;
    var found = null;
    for (var i = 0; i < parts.length; i++) {
      if (container === null) throw new Error('"' + text + '" descends into a layer that is not a group');
      found = container[parseInt(parts[i], 10)];
      if (found === undefined || found === null) throw new Error('no layer at index path "' + text + '"');
      container = String(found.typename) === 'LayerSet' ? found.layers : null;
    }
    return found;
  }

  var names = text.split('/');
  if (names.length === 1) {
    var matches = [];
    var all = dshLayerNames(doc.layers, '', []);
    for (var m = 0; m < all.length; m++) {
      if (all[m].name === names[0]) matches.push(all[m]);
    }
    if (matches.length === 0) throw new Error('no layer named "' + names[0] + '" — run photoshop_inspect to see the layer tree');
    if (matches.length > 1) {
      var paths = [];
      for (var p = 0; p < matches.length; p++) paths.push(matches[p].path);
      throw new Error('"' + names[0] + '" is ambiguous; address it by index path: ' + paths.join(' or '));
    }
    return dshResolveLayer(doc, matches[0].path);
  }

  var current = doc.layers;
  var layer = null;
  for (var n = 0; n < names.length; n++) {
    layer = null;
    for (var c = 0; c < current.length; c++) {
      if (String(current[c].name) === names[n]) { layer = current[c]; break; }
    }
    if (layer === null) throw new Error('no layer named "' + names[n] + '" inside "' + names.slice(0, n).join('/') + '"');
    current = String(layer.typename) === 'LayerSet' ? layer.layers : null;
  }
  return layer;
}

/** Make a layer the active one, which several ActionManager commands require. */
function dshSelectLayer(layer) {
  var ref = new ActionReference();
  ref.putIdentifier(charIDToTypeID('Lyr '), layer.id);
  var desc = new ActionDescriptor();
  desc.putReference(charIDToTypeID('null'), ref);
  desc.putBoolean(charIDToTypeID('MkVs'), false);
  executeAction(charIDToTypeID('slct'), desc, DialogModes.NO);
}

/**
 * Resolve an op's target layer and make it the active one.
 *
 * Many Photoshop DOM layer operations — the adjustment and filter methods above
 * all — are implemented over ActionManager and act on the layer that is
 * *selected*, not on the object they were called on. Skipping this is how a
 * targeted adjustment ends up applied to whatever happened to be active, or
 * fails with "the current layer is empty".
 */
function dshTargetLayer(doc, op) {
  var layer = dshResolveLayer(doc, op.target);
  dshSelectLayer(layer);
  return layer;
}

function dshRequireUnlocked(layer, what) {
  if (layer.isBackgroundLayer === true) {
    throw new Error('"' + layer.name + '" is a background layer, which cannot take ' + what + ' — run the unlock_background operation on it first');
  }
}

function dshHasSelection(doc) {
  try { return doc.selection.bounds !== undefined; } catch (error) { return false; }
}

/**
 * Write one document to disk. Shared by the save_as operation and the batch
 * auto-save so both accept exactly the same formats and refuse the same things.
 * Always a copy: the document keeps its own file reference, which is what makes
 * it impossible for this plugin to overwrite an input.
 */
function dshSaveAs(doc, path, format, quality, overwrite) {
  var kind = String(format === undefined || format === null ? 'png' : format).toLowerCase();
  var target = new File(String(path));
  if (target.exists) {
    if (overwrite !== true) throw new Error('output exists: ' + path + ' (pass overwrite: true to replace it)');
    target.remove();
  }
  var options = null;
  if (kind === 'png') { options = new PNGSaveOptions(); options.compression = 6; }
  else if (kind === 'jpeg' || kind === 'jpg') { options = new JPEGSaveOptions(); options.quality = quality; }
  else if (kind === 'psd') { options = new PhotoshopSaveOptions(); }
  else if (kind === 'tiff' || kind === 'tif') { options = new TiffSaveOptions(); }
  else throw new Error('format must be png, jpeg, psd or tiff — got "' + kind + '"');
  doc.saveAs(target, options, true, Extension.LOWERCASE);
  // Photoshop normalises some extensions ("jpeg" becomes ".jpg"), so the file it
  // wrote is not always the file we named. Report the one that exists.
  if (!target.exists) {
    var alternatives = kind === 'jpeg' || kind === 'jpg' ? ['jpg', 'jpeg'] : kind === 'tiff' || kind === 'tif' ? ['tif', 'tiff'] : [];
    var stem = target.fsName.replace(/\\.[^.]*$/, '');
    for (var a = 0; a < alternatives.length; a++) {
      var probe = new File(stem + '.' + alternatives[a]);
      if (probe.exists) return probe;
    }
    throw new Error('Photoshop reported success but wrote no file at ' + path);
  }
  return target;
}

function dshMaskReference() {
  var ref = new ActionReference();
  ref.putEnumerated(charIDToTypeID('Chnl'), charIDToTypeID('Chnl'), stringIDToTypeID('mask'));
  return ref;
}

/**
 * Apply the optional typography shared by add_text and set_text. Everything is
 * optional; sizes are pixels, tracking is in 1/1000 em, the two scales are
 * percentages and leading is a length or the literal "auto".
 */
function dshTextStyle(text, op) {
  if (op.size !== undefined) text.size = UnitValue(dshNumber(op.size, 'size'), 'px');
  if (op.color !== undefined) text.color = dshColor(op.color);
  if (op.font !== undefined) text.font = String(op.font);
  if (op.justification !== undefined) text.justification = dshEnum(JUSTIFY_BY_NAME, op.justification, 'justification');
  if (op.tracking !== undefined) text.tracking = dshNumber(op.tracking, 'tracking');
  if (op.leading !== undefined) {
    if (String(op.leading).toLowerCase() === 'auto') {
      text.useAutoLeading = true;
    } else {
      // The DOM property is useAutoLeading, not autoLeading; until it is off,
      // assigning leading leaves Photoshop reporting "no special leading value".
      text.useAutoLeading = false;
      text.leading = dshPx(op.leading, 'leading');
    }
  }
  if (op.horizontal_scale !== undefined) text.horizontalScale = dshNumber(op.horizontal_scale, 'horizontal_scale');
  if (op.vertical_scale !== undefined) text.verticalScale = dshNumber(op.vertical_scale, 'vertical_scale');
  if (op.baseline_shift !== undefined) text.baselineShift = dshPx(op.baseline_shift, 'baseline_shift');
}

/** Move a text layer to x/y. One coordinate on its own keeps the other axis. */
function dshPlaceText(text, op) {
  if (op.x === undefined && op.y === undefined) return;
  var position = text.position;
  text.position = [
    op.x === undefined ? position[0] : dshPx(op.x, 'x'),
    op.y === undefined ? position[1] : dshPx(op.y, 'y')
  ];
}

/**
 * The index path of a layer inside its document. Layer ids are not stable
 * across a duplicate, but positions are, so this is how the same layer is found
 * again in the copy that an export works on.
 * @param container - document or layer set to search.
 * @param id - the layer id to locate.
 * @returns the index path, or null when the layer is not in this container.
 */
function dshLayerPath(container, id) {
  for (var i = 0; i < container.layers.length; i++) {
    var layer = container.layers[i];
    if (layer.id === id) return [i];
    if (layer.typename === 'LayerSet') {
      var sub = dshLayerPath(layer, id);
      if (sub !== null) return [i].concat(sub);
    }
  }
  return null;
}

/**
 * Show exactly one layer path in a duplicate and hide every sibling, so the
 * export contains the target layer's own pixels and nothing on top of it.
 * @param container - document or layer set.
 * @param path - index path from dshLayerPath.
 * @param depth - current depth into the path.
 */
function dshShowOnlyPath(container, path, depth) {
  for (var i = 0; i < container.layers.length; i++) {
    var layer = container.layers[i];
    if (i === path[depth]) {
      layer.visible = true;
      if (depth + 1 < path.length && layer.typename === 'LayerSet') dshShowOnlyPath(layer, path, depth + 1);
    } else {
      layer.visible = false;
    }
  }
}

/**
 * Make a visible layer active. Photoshop flips a hidden active layer back to
 * visible as soon as it is merged or removed, which would leak it into an
 * export, so the export picks a visible one before merging.
 * @param doc - the document to fix up.
 */
function dshPickVisibleActive(doc) {
  for (var i = 0; i < doc.layers.length; i++) {
    if (doc.layers[i].visible) {
      try { doc.activeLayer = doc.layers[i]; } catch (error) { }
      return;
    }
  }
}

/**
 * How many pixels the current selection covers, or 0 when there is none.
 * Photoshop exposes this only through a channel histogram, so the selection is
 * stored into a temporary channel and thrown away again.
 * @param doc - the document to measure.
 * @returns the count of fully selected pixels.
 */
function dshSelectionPixels(doc) {
  var pixels = 0;
  var channel = null;
  try {
    channel = doc.channels.add();
    doc.selection.store(channel);
    pixels = channel.histogram[255];
  } catch (error) {
    pixels = 0;
  } finally {
    if (channel !== null) {
      try { channel.remove(); } catch (removeError) { }
    }
  }
  return pixels;
}

/**
 * Clip the current selection to a rectangle. Object Selection treats its box as
 * a hint and happily selects a neighbouring object, so the result always has to
 * be intersected with the box that was asked for.
 * @param doc - the document holding the selection.
 * @param box - {x, y, w, h} in pixels.
 * @param padRatio - how far beyond the box to keep, as a fraction of its long side.
 */
function dshIntersectBox(doc, box, padRatio) {
  var width = doc.width.as('px');
  var height = doc.height.as('px');
  var pad = padRatio * Math.max(box.w, box.h);
  var left = Math.max(0, box.x - pad);
  var top = Math.max(0, box.y - pad);
  var right = Math.min(width, box.x + box.w + pad);
  var bottom = Math.min(height, box.y + box.h + pad);
  if (right - left < 2 || bottom - top < 2) return;
  doc.selection.select([[left, top], [right, top], [right, bottom], [left, bottom]], SelectionType.INTERSECT, 0, false);
}

/**
 * Ask Photoshop's own object selection to select what is inside a box.
 *
 * Established against Photoshop 23.5.0 on this installation: autoCutout and
 * Object Selection (a "set" descriptor with a rectangle, deepSelect and
 * objectSelectionMode 0) both work; selectSubject and refineSelectionEdge
 * do not, as raw calls. A selection covering almost the whole canvas is treated
 * as a failure — that is what a refused command leaves behind.
 *
 * @param doc - the document to select in.
 * @param mode - 'objectSelection' or 'autoCutout'.
 * @param box - {x, y, w, h} the region of interest, in pixels.
 * @returns the number of selected pixels, or 0 when nothing usable was found.
 */
function dshTrySelectObject(doc, mode, box) {
  try { doc.selection.deselect(); } catch (error) { }
  var width = doc.width.as('px');
  var height = doc.height.as('px');
  if (mode === 'objectSelection') {
    var descriptor = new ActionDescriptor();
    var reference = new ActionReference();
    reference.putProperty(stringIDToTypeID('channel'), stringIDToTypeID('selection'));
    descriptor.putReference(stringIDToTypeID('null'), reference);
    var rect = new ActionDescriptor();
    var pad = 0.06 * Math.max(box.w, box.h);
    rect.putUnitDouble(stringIDToTypeID('top'), stringIDToTypeID('pixelsUnit'), Math.max(0, box.y - pad));
    rect.putUnitDouble(stringIDToTypeID('left'), stringIDToTypeID('pixelsUnit'), Math.max(0, box.x - pad));
    rect.putUnitDouble(stringIDToTypeID('bottom'), stringIDToTypeID('pixelsUnit'), Math.min(height, box.y + box.h + pad));
    rect.putUnitDouble(stringIDToTypeID('right'), stringIDToTypeID('pixelsUnit'), Math.min(width, box.x + box.w + pad));
    descriptor.putObject(stringIDToTypeID('to'), stringIDToTypeID('rectangle'), rect);
    descriptor.putBoolean(stringIDToTypeID('deepSelect'), true);
    descriptor.putInteger(stringIDToTypeID('objectSelectionMode'), 0);
    descriptor.putBoolean(stringIDToTypeID('magicLassoAutoEnhance'), true);
    descriptor.putBoolean(stringIDToTypeID('smartSubtract'), true);
    executeAction(stringIDToTypeID('set'), descriptor, DialogModes.NO);
  } else {
    executeAction(stringIDToTypeID('autoCutout'), undefined, DialogModes.NO);
  }
  var total = width * height;
  var before = dshSelectionPixels(doc);
  if (before < 32 || before > total * 0.96) return 0;
  dshIntersectBox(doc, box, 0.02);
  var after = dshSelectionPixels(doc);
  if (after < 32 || after > total * 0.96) return 0;
  return after;
}

/** Build a layer mask from the current selection (reveal selection). */
function dshMaskFromSelection() {
  var descriptor = new ActionDescriptor();
  descriptor.putClass(charIDToTypeID('Nw  '), charIDToTypeID('Chnl'));
  var reference = new ActionReference();
  reference.putEnumerated(charIDToTypeID('Chnl'), charIDToTypeID('Chnl'), charIDToTypeID('Msk '));
  descriptor.putReference(charIDToTypeID('At  '), reference);
  descriptor.putEnumerated(charIDToTypeID('Usng'), charIDToTypeID('UsrM'), charIDToTypeID('RvlS'));
  executeAction(charIDToTypeID('Mk  '), descriptor, DialogModes.NO);
}

/**
 * The PostScript names this Photoshop actually exposes. A text layer cannot
 * be given a face the machine does not have, so the fitter probes this list
 * (the "font detection" the bridge did with try/catch) instead of trusting a
 * hard-coded name. Cached for the life of one script run.
 * @returns {string[]} available postScriptNames.
 */
var DSH_FONT_NAMES = null;
function dshFontNames() {
  if (DSH_FONT_NAMES === null) {
    DSH_FONT_NAMES = [];
    try {
      for (var i = 0; i < app.fonts.length; i += 1) DSH_FONT_NAMES.push(String(app.fonts[i].postScriptName));
    } catch (error) { }
  }
  return DSH_FONT_NAMES;
}

/** @returns whether Photoshop reports this PostScript name. */
function dshHasFont(name) {
  var names = dshFontNames();
  for (var i = 0; i < names.length; i += 1) if (names[i] === name) return true;
  return false;
}

var HANDLERS = {

  // ── document ──────────────────────────────────────────────────────────────
  open: function (op) {
    var file = new File(String(op.path));
    if (!file.exists) throw new Error('file not found: ' + op.path);
    app.open(file);
  },

  new_document: function (op) {
    app.documents.add(
      dshNumber(op.width, 'width'),
      dshNumber(op.height, 'height'),
      dshNumber(op.resolution, 'resolution', 72),
      op.name === undefined ? 'Untitled' : String(op.name),
      dshEnum(NEW_DOCUMENT_MODE_BY_NAME, op.mode === undefined ? 'rgb' : op.mode, 'mode'),
      dshEnum(FILL_BY_NAME, op.fill === undefined ? 'white' : op.fill, 'fill')
    );
  },

  close: function (op) {
    var doc = dshDocumentFor(op);
    var isSaved = false;
    try { isSaved = doc.saved === true; } catch (error) { }
    var save = dshBool(op.save, false);
    if (!isSaved && !save && op.discard !== true) {
      throw new Error('"' + doc.name + '" has unsaved changes — pass discard: true to close without saving, or save: true to keep them');
    }
    doc.close(save ? SaveOptions.SAVECHANGES : SaveOptions.DONOTSAVECHANGES);
  },

  save_as: function (op, doc) {
    dshSaveAs(doc, op.path, op.format, dshNumber(op.quality, 'quality', 10), op.overwrite === true);
  },

  resize_image: function (op, doc) {
    var width = op.width === undefined ? null : dshNumber(op.width, 'width');
    var height = op.height === undefined ? null : dshNumber(op.height, 'height');
    if (op.max_side !== undefined) {
      var currentWidth = doc.width.value;
      var currentHeight = doc.height.value;
      var longest = currentWidth > currentHeight ? currentWidth : currentHeight;
      var limit = dshNumber(op.max_side, 'max_side');
      if (longest > limit) {
        var scale = limit / longest;
        width = Math.round(currentWidth * scale);
        height = Math.round(currentHeight * scale);
      } else {
        width = Math.round(currentWidth);
        height = Math.round(currentHeight);
      }
    }
    if (width === null || height === null) throw new Error('resize_image needs width and height, or max_side');
    doc.resizeImage(
      UnitValue(width, 'px'), UnitValue(height, 'px'),
      dshNumber(op.resolution, 'resolution', doc.resolution),
      dshEnum(RESAMPLE_BY_NAME, op.resample === undefined ? 'bicubic' : op.resample, 'resample')
    );
  },

  resize_canvas: function (op, doc) {
    doc.resizeCanvas(dshPx(op.width, 'width'), dshPx(op.height, 'height'),
      dshEnum(ANCHOR_BY_NAME, op.anchor === undefined ? 'center' : op.anchor, 'anchor'));
  },

  crop: function (op, doc) {
    doc.crop([dshPx(op.left, 'left'), dshPx(op.top, 'top'), dshPx(op.right, 'right'), dshPx(op.bottom, 'bottom')]);
  },

  rotate_canvas: function (op, doc) {
    doc.rotateCanvas(dshNumber(op.angle, 'angle'));
  },

  flip_canvas: function (op, doc) {
    var axis = String(op.axis === undefined ? '' : op.axis).toLowerCase();
    if (axis === 'horizontal') doc.flipCanvas(Direction.HORIZONTAL);
    else if (axis === 'vertical') doc.flipCanvas(Direction.VERTICAL);
    else throw new Error('axis must be "horizontal" or "vertical"');
  },

  trim: function (op, doc) {
    var based = String(op.based_on === undefined ? 'transparent' : op.based_on).toLowerCase();
    var type = TrimType.TRANSPARENT;
    if (based === 'top_left_pixel' || based === 'top_left') type = TrimType.TOPLEFTPIXEL;
    else if (based === 'bottom_right_pixel' || based === 'bottom_right') type = TrimType.BOTTOMRIGHTPIXEL;
    else if (based !== 'transparent') throw new Error('based_on must be transparent, top_left_pixel or bottom_right_pixel');
    doc.trim(type);
  },

  flatten: function (op, doc) { doc.flatten(); },

  merge_visible: function (op, doc) { doc.mergeVisibleLayers(); },

  duplicate: function (op, doc) {
    doc.duplicate(op.name === undefined ? String(doc.name) + ' copy' : String(op.name), false);
  },

  change_mode: function (op, doc) {
    doc.changeMode(dshEnum(MODE_BY_NAME, op.mode, 'mode'));
  },

  convert_profile: function (op, doc) {
    doc.convertProfile(
      String(op.profile),
      dshEnum(INTENT_BY_NAME, op.intent === undefined ? 'relative_colorimetric' : op.intent, 'intent'),
      dshBool(op.black_point, true),
      dshBool(op.dither, true)
    );
  },

  // ── layer ─────────────────────────────────────────────────────────────────
  add_layer: function (op, doc) {
    var layer = doc.artLayers.add();
    if (op.name !== undefined) layer.name = String(op.name);
    return layer;
  },

  add_group: function (op, doc) {
    var set = doc.layerSets.add();
    if (op.name !== undefined) set.name = String(op.name);
    return set;
  },

  unlock_background: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    if (layer.isBackgroundLayer !== true) throw new Error('"' + layer.name + '" is not a background layer');
    layer.isBackgroundLayer = false;
  },

  delete_layer: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    try { layer.remove(); }
    catch (removeError) {
      var ref = new ActionReference();
      ref.putIdentifier(charIDToTypeID('Lyr '), layer.id);
      var desc = new ActionDescriptor();
      desc.putReference(charIDToTypeID('null'), ref);
      executeAction(charIDToTypeID('Dlt '), desc, DialogModes.NO);
    }
  },

  duplicate_layer: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    var copy = layer.duplicate();
    if (op.name !== undefined) copy.name = String(op.name);
    return copy;
  },

  rename_layer: function (op, doc) {
    dshTargetLayer(doc, op).name = String(op.name);
  },

  set_opacity: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    var value = dshNumber(op.value, 'value');
    if (layer.isBackgroundLayer === true && value !== 100) {
      throw new Error('a background layer is always fully opaque — run unlock_background on it first');
    }
    layer.opacity = Math.max(0, Math.min(100, value));
  },

  set_fill_opacity: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    dshRequireUnlocked(layer, 'a fill opacity');
    layer.fillOpacity = Math.max(0, Math.min(100, dshNumber(op.value, 'value')));
  },

  set_blend_mode: function (op, doc) {
    dshTargetLayer(doc, op).blendMode = dshEnum(BLEND_BY_NAME, op.mode, 'mode');
  },

  set_visibility: function (op, doc) {
    dshTargetLayer(doc, op).visible = dshBool(op.visible, true);
  },

  set_lock: function (op, doc) {
    dshTargetLayer(doc, op).allLocked = dshBool(op.locked, true);
  },

  move_layer: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    var destination = dshResolveLayer(doc, op.into);
    if (layer.isBackgroundLayer === true) {
      throw new Error('a background layer cannot be moved — run unlock_background on it first');
    }
    var placement = String(op.placement === undefined ? 'inside' : op.placement).toLowerCase();
    var element = ElementPlacement.INSIDE;
    if (placement === 'before') element = ElementPlacement.PLACEBEFORE;
    else if (placement === 'after') element = ElementPlacement.PLACEAFTER;
    else if (placement !== 'inside') throw new Error('placement must be inside, before or after');
    if (placement === 'inside' && String(destination.typename) !== 'LayerSet') {
      throw new Error('placement "inside" needs a layer group, but "' + destination.name + '" is not one');
    }
    layer.move(destination, element);
  },

  ungroup: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    if (String(layer.typename) !== 'LayerSet') throw new Error('"' + layer.name + '" is not a group');
    // dshTargetLayer already selected it, so the Trgt reference names the group.
    var desc = new ActionDescriptor();
    var ref = new ActionReference();
    ref.putEnumerated(charIDToTypeID('Lyr '), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
    desc.putReference(charIDToTypeID('null'), ref);
    executeAction(stringIDToTypeID('ungroupLayersEvent'), desc, DialogModes.NO);
  },

  rasterize: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    var kind = null;
    try { kind = layer.kind; } catch (error) { }
    if (kind === LayerKind.NORMAL) throw new Error('"' + layer.name + '" is already a pixel layer — nothing to rasterize');
    layer.rasterize(RasterizeType.ENTIRELAYER);
  },

  to_smart_object: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    var desc = new ActionDescriptor();
    var ref = new ActionReference();
    ref.putClass(stringIDToTypeID('smartObject'));
    desc.putReference(charIDToTypeID('null'), ref);
    var target = new ActionReference();
    target.putIdentifier(charIDToTypeID('Lyr '), layer.id);
    desc.putReference(charIDToTypeID('Lyr '), target);
    executeAction(stringIDToTypeID('newPlacedLayer'), desc, DialogModes.NO);
  },

  merge_down: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    dshSelectLayer(layer);
    executeAction(stringIDToTypeID('mergeLayers'), new ActionDescriptor(), DialogModes.NO);
  },

  add_mask: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    dshRequireUnlocked(layer, 'a layer mask');
    var mode = String(op.mode === undefined ? 'reveal_all' : op.mode).toLowerCase();
    var userMask = charIDToTypeID('RvlA');
    if (mode === 'hide_all') userMask = charIDToTypeID('HdAl');
    else if (mode === 'from_selection') {
      if (!dshHasSelection(doc)) throw new Error('mode "from_selection" needs an active selection — make one first');
      userMask = charIDToTypeID('RvlS');
    } else if (mode !== 'reveal_all') throw new Error('mode must be reveal_all, hide_all or from_selection');
    dshSelectLayer(layer);
    var desc = new ActionDescriptor();
    desc.putClass(charIDToTypeID('Nw  '), charIDToTypeID('Chnl'));
    var at = new ActionReference();
    at.putEnumerated(charIDToTypeID('Chnl'), charIDToTypeID('Chnl'), charIDToTypeID('Msk '));
    desc.putReference(charIDToTypeID('At  '), at);
    desc.putEnumerated(charIDToTypeID('Usng'), charIDToTypeID('UsrM'), userMask);
    executeAction(charIDToTypeID('Mk  '), desc, DialogModes.NO);
  },

  delete_mask: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    dshSelectLayer(layer);
    var desc = new ActionDescriptor();
    desc.putReference(charIDToTypeID('null'), dshMaskReference());
    executeAction(charIDToTypeID('Dlt '), desc, DialogModes.NO);
  },

  apply_mask: function (op, doc) {
    dshSelectLayer(dshTargetLayer(doc, op));
    executeAction(stringIDToTypeID('applyLayerMask'), undefined, DialogModes.NO);
  },

  invert_mask: function (op, doc) {
    dshSelectLayer(dshTargetLayer(doc, op));
    var desc = new ActionDescriptor();
    desc.putReference(charIDToTypeID('null'), dshMaskReference());
    executeAction(stringIDToTypeID('inverse'), desc, DialogModes.NO);
  },

  /**
   * Soften a layer mask.
   *
   * Photoshop's own edge tools — Select and Mask, the Matting menu — cannot run
   * headless on this build, but a mask is an ordinary grey channel, so blurring
   * it gives a controllable falloff on the cut edge. The mask has to be the
   * active channel for the filter to land on it rather than on the pixels.
   */
  refine_mask: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    var blur = dshNumber(op.blur_px, 'blur_px', 0);
    if (blur <= 0) throw new Error('refine_mask needs blur_px greater than 0');
    if (!dshLayerHasMask(layer)) throw new Error('"' + layer.name + '" has no layer mask to refine');
    dshSelectMaskChannel();
    try { layer.applyGaussianBlur(blur); }
    finally { dshSelectCompositeChannel(); }
    dshNote('softened the mask of "' + layer.name + '" by ' + blur + 'px');
  },

  clipping_mask: function (op, doc) {    var layer = dshTargetLayer(doc, op);
    if (dshBool(op.enabled, true)) {
      var desc = new ActionDescriptor();
      var ref = new ActionReference();
      ref.putIdentifier(charIDToTypeID('Lyr '), layer.id);
      desc.putReference(charIDToTypeID('null'), ref);
      desc.putBoolean(stringIDToTypeID('group'), true);
      executeAction(stringIDToTypeID('groupEvent'), desc, DialogModes.NO);
    } else {
      // Releasing has no working ActionManager command on this build —
      // releaseClippingMask is not available and groupEvent with group=false is
      // rejected — but the layer's own read-write grouped property does it.
      layer.grouped = false;
    }
  },

  layer_style: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    dshRequireUnlocked(layer, 'a layer style');
    var style = String(op.style === undefined ? '' : op.style).toLowerCase();
    var effects = new ActionDescriptor();

    if (style === 'drop_shadow' || style === 'inner_shadow') {
      var shadow = new ActionDescriptor();
      shadow.putBoolean(stringIDToTypeID('enabled'), true);
      shadow.putUnitDouble(stringIDToTypeID('opacity'), stringIDToTypeID('percentUnit'), dshNumber(op.opacity, 'opacity', 60));
      shadow.putUnitDouble(stringIDToTypeID('distance'), stringIDToTypeID('pixelsUnit'), dshNumber(op.distance, 'distance', 6));
      shadow.putUnitDouble(stringIDToTypeID('size'), stringIDToTypeID('pixelsUnit'), dshNumber(op.size, 'size', 4));
      if (op.angle !== undefined) shadow.putUnitDouble(stringIDToTypeID('angle'), stringIDToTypeID('angleUnit'), dshNumber(op.angle, 'angle'));
      if (op.color !== undefined) shadow.putObject(charIDToTypeID('Clr '), stringIDToTypeID('RGBColor'), dshColorDescriptor(op.color));
      var shadowKey = style === 'drop_shadow' ? 'dropShadow' : 'innerShadow';
      effects.putObject(stringIDToTypeID(shadowKey), stringIDToTypeID(shadowKey), shadow);
    } else if (style === 'outer_glow' || style === 'inner_glow') {
      var glow = new ActionDescriptor();
      glow.putBoolean(stringIDToTypeID('enabled'), true);
      glow.putUnitDouble(stringIDToTypeID('opacity'), stringIDToTypeID('percentUnit'), dshNumber(op.opacity, 'opacity', 60));
      glow.putUnitDouble(stringIDToTypeID('size'), stringIDToTypeID('pixelsUnit'), dshNumber(op.size, 'size', 6));
      if (op.color !== undefined) glow.putObject(charIDToTypeID('Clr '), stringIDToTypeID('RGBColor'), dshColorDescriptor(op.color));
      var glowKey = style === 'outer_glow' ? 'outerGlow' : 'innerGlow';
      effects.putObject(stringIDToTypeID(glowKey), stringIDToTypeID(glowKey), glow);
    } else if (style === 'stroke') {
      var stroke = new ActionDescriptor();
      stroke.putBoolean(stringIDToTypeID('enabled'), true);
      stroke.putUnitDouble(stringIDToTypeID('size'), stringIDToTypeID('pixelsUnit'), dshNumber(op.width, 'width', dshNumber(op.size, 'size', 3)));
      stroke.putUnitDouble(stringIDToTypeID('opacity'), stringIDToTypeID('percentUnit'), dshNumber(op.opacity, 'opacity', 100));
      stroke.putObject(charIDToTypeID('Clr '), stringIDToTypeID('RGBColor'), dshColorDescriptor(op.color === undefined ? '#000000' : op.color));
      effects.putObject(stringIDToTypeID('frameFX'), stringIDToTypeID('frameFX'), stroke);
    } else {
      throw new Error('style must be drop_shadow, inner_shadow, outer_glow, inner_glow or stroke — got "' + style + '"');
    }

    dshSelectLayer(layer);
    var desc = new ActionDescriptor();
    var ref = new ActionReference();
    ref.putProperty(charIDToTypeID('Prpr'), stringIDToTypeID('layerEffects'));
    ref.putEnumerated(charIDToTypeID('Lyr '), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
    desc.putReference(charIDToTypeID('null'), ref);
    desc.putObject(charIDToTypeID('T   '), stringIDToTypeID('layerEffects'), effects);
    executeAction(charIDToTypeID('setd'), desc, DialogModes.NO);
  },

  // ── adjust ────────────────────────────────────────────────────────────────
  levels: function (op, doc) {
    dshTargetLayer(doc, op).adjustLevels(
      dshNumber(op.input_black, 'input_black', 0), dshNumber(op.input_white, 'input_white', 255),
      dshNumber(op.gamma, 'gamma', 1), dshNumber(op.output_black, 'output_black', 0),
      dshNumber(op.output_white, 'output_white', 255));
  },

  brightness_contrast: function (op, doc) {
    dshTargetLayer(doc, op).adjustBrightnessContrast(
      dshNumber(op.brightness, 'brightness', 0), dshNumber(op.contrast, 'contrast', 0));
  },

  hue_saturation: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    dshSelectLayer(layer);
    var desc = new ActionDescriptor();
    desc.putEnumerated(stringIDToTypeID('presetKind'), stringIDToTypeID('presetKindType'), stringIDToTypeID('presetKindCustom'));
    var list = new ActionList();
    var range = new ActionDescriptor();
    range.putInteger(stringIDToTypeID('hue'), Math.round(dshNumber(op.hue, 'hue', 0)));
    range.putInteger(stringIDToTypeID('saturation'), Math.round(dshNumber(op.saturation, 'saturation', 0)));
    range.putInteger(stringIDToTypeID('lightness'), Math.round(dshNumber(op.lightness, 'lightness', 0)));
    list.putObject(stringIDToTypeID('hueAdjustment'), range);
    desc.putList(stringIDToTypeID('adjustment'), list);
    var ref = new ActionReference();
    ref.putEnumerated(charIDToTypeID('Lyr '), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
    desc.putReference(charIDToTypeID('null'), ref);
    executeAction(stringIDToTypeID('hueSaturation'), desc, DialogModes.NO);
  },

  vibrance: function (op, doc) {
    dshSelectLayer(dshTargetLayer(doc, op));
    var desc = new ActionDescriptor();
    desc.putInteger(stringIDToTypeID('vibrance'), Math.round(dshNumber(op.vibrance, 'vibrance', 0)));
    desc.putInteger(stringIDToTypeID('saturation'), Math.round(dshNumber(op.saturation, 'saturation', 0)));
    var ref = new ActionReference();
    ref.putEnumerated(charIDToTypeID('Lyr '), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
    desc.putReference(charIDToTypeID('null'), ref);
    executeAction(stringIDToTypeID('vibrance'), desc, DialogModes.NO);
  },

  black_white: function (op, doc) {
    dshSelectLayer(dshTargetLayer(doc, op));
    var desc = new ActionDescriptor();
    desc.putEnumerated(stringIDToTypeID('presetKind'), stringIDToTypeID('presetKindType'), stringIDToTypeID('presetKindDefault'));
    var ref = new ActionReference();
    ref.putEnumerated(charIDToTypeID('Lyr '), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
    desc.putReference(charIDToTypeID('null'), ref);
    executeAction(stringIDToTypeID('blackAndWhite'), desc, DialogModes.NO);
  },

  desaturate: function (op, doc) { dshTargetLayer(doc, op).desaturate(); },
  invert: function (op, doc) { dshTargetLayer(doc, op).invert(); },
  equalize: function (op, doc) { dshTargetLayer(doc, op).equalize(); },

  threshold: function (op, doc) {
    dshTargetLayer(doc, op).threshold(dshNumber(op.level, 'level', 128));
  },

  posterize: function (op, doc) {
    dshTargetLayer(doc, op).posterize(dshNumber(op.levels, 'levels', 8));
  },

  auto_levels: function (op, doc) { dshTargetLayer(doc, op).autoLevels(); },
  auto_contrast: function (op, doc) { dshTargetLayer(doc, op).autoContrast(); },

  // ── filter ────────────────────────────────────────────────────────────────
  gaussian_blur: function (op, doc) {
    dshTargetLayer(doc, op).applyGaussianBlur(dshNumber(op.radius, 'radius'));
  },

  motion_blur: function (op, doc) {
    dshTargetLayer(doc, op).applyMotionBlur(dshNumber(op.angle, 'angle'), dshNumber(op.distance, 'distance'));
  },

  radial_blur: function (op, doc) {
    // applyRadialBlur(amount, method, quality)
    dshTargetLayer(doc, op).applyRadialBlur(
      dshNumber(op.amount, 'amount'),
      dshEnum(RADIAL_BLUR_METHOD, op.method === undefined ? 'spin' : op.method, 'method'),
      dshEnum(RADIAL_BLUR_QUALITY, 'good', 'quality'));
  },

  smart_blur: function (op, doc) {
    // applySmartBlur(radius, threshold, quality, mode) — all four are required.
    dshTargetLayer(doc, op).applySmartBlur(
      dshNumber(op.radius, 'radius'),
      dshNumber(op.threshold, 'threshold'),
      dshEnum(SMART_BLUR_QUALITY, op.quality === undefined ? 'high' : op.quality, 'quality'),
      dshEnum(SMART_BLUR_MODE, op.mode === undefined ? 'normal' : op.mode, 'mode'));
  },

  unsharp_mask: function (op, doc) {
    dshTargetLayer(doc, op).applyUnSharpMask(
      dshNumber(op.amount, 'amount'), dshNumber(op.radius, 'radius'), dshNumber(op.threshold, 'threshold'));
  },

  sharpen: function (op, doc) { dshTargetLayer(doc, op).applySharpen(); },
  sharpen_more: function (op, doc) { dshTargetLayer(doc, op).applySharpenMore(); },
  sharpen_edges: function (op, doc) { dshTargetLayer(doc, op).applySharpenEdges(); },

  add_noise: function (op, doc) {
    dshTargetLayer(doc, op).applyAddNoise(
      dshNumber(op.amount, 'amount'),
      dshEnum(NOISE_DISTRIBUTION, op.distribution === undefined ? 'uniform' : op.distribution, 'distribution'),
      dshBool(op.monochromatic, false));
  },

  dust_and_scratches: function (op, doc) {
    dshTargetLayer(doc, op).applyDustAndScratches(dshNumber(op.radius, 'radius'), dshNumber(op.threshold, 'threshold'));
  },

  median_noise: function (op, doc) {
    dshTargetLayer(doc, op).applyMedianNoise(dshNumber(op.radius, 'radius'));
  },

  despeckle: function (op, doc) { dshTargetLayer(doc, op).applyDespeckle(); },

  high_pass: function (op, doc) {
    dshTargetLayer(doc, op).applyHighPass(dshNumber(op.radius, 'radius'));
  },

  maximum: function (op, doc) { dshTargetLayer(doc, op).applyMaximum(dshNumber(op.radius, 'radius')); },
  minimum: function (op, doc) { dshTargetLayer(doc, op).applyMinimum(dshNumber(op.radius, 'radius')); },

  offset: function (op, doc) {
    dshTargetLayer(doc, op).applyOffset(
      dshNumber(op.horizontal, 'horizontal'),
      dshNumber(op.vertical, 'vertical'),
      dshEnum(OFFSET_WRAP, op.wrap === undefined ? 'wraparound' : op.wrap, 'wrap'));
  },

  custom_filter: function (op, doc) {
    var kernel = op.kernel;
    if (!(kernel instanceof Array) || kernel.length !== 25) {
      throw new Error('kernel must be an array of 25 numbers (a 5x5 convolution)');
    }
    for (var i = 0; i < 25; i++) {
      if (isNaN(Number(kernel[i]))) throw new Error('kernel[' + i + '] must be a number');
    }
    dshTargetLayer(doc, op).applyCustomFilter(kernel, dshNumber(op.scale, 'scale', 1), dshNumber(op.offset, 'offset', 0));
  },

  pinch: function (op, doc) { dshTargetLayer(doc, op).applyPinch(dshNumber(op.amount, 'amount')); },

  spherize: function (op, doc) {
    dshTargetLayer(doc, op).applySpherize(
      dshNumber(op.amount, 'amount'),
      dshEnum(SPHERIZE_MODE, op.mode === undefined ? 'normal' : op.mode, 'mode'));
  },

  twirl: function (op, doc) { dshTargetLayer(doc, op).applyTwirl(dshNumber(op.angle, 'angle')); },

  // ── select ────────────────────────────────────────────────────────────────
  select_all: function (op, doc) { doc.selection.selectAll(); },
  deselect: function (op, doc) { doc.selection.deselect(); },
  invert_selection: function (op, doc) { doc.selection.invert(); },

  clear_selection: function (op, doc) {
    if (!dshHasSelection(doc)) throw new Error('there is no selection to clear — make one first');
    doc.selection.clear();
  },

  select_subject: function (op, doc) {
    executeAction(stringIDToTypeID('autoCutout'), new ActionDescriptor(), DialogModes.NO);
  },

  select_sky: function (op, doc) {
    executeAction(stringIDToTypeID('selectSky'), new ActionDescriptor(), DialogModes.NO);
  },

  remove_background: function (op, doc) {
    executeAction(stringIDToTypeID('removeBackground'), new ActionDescriptor(), DialogModes.NO);
  },

  expand: function (op, doc) { doc.selection.expand(dshPx(op.pixels, 'pixels')); },
  contract: function (op, doc) { doc.selection.contract(dshPx(op.pixels, 'pixels')); },
  feather: function (op, doc) { doc.selection.feather(dshPx(op.pixels, 'pixels')); },
  smooth: function (op, doc) { doc.selection.smooth(dshPx(op.radius, 'radius')); },
  border: function (op, doc) { doc.selection.selectBorder(dshPx(op.pixels, 'pixels')); },

  save_selection: function (op, doc) {
    if (!dshHasSelection(doc)) throw new Error('there is no selection to save');
    var channel = doc.channels.add();
    channel.name = String(op.name);
    doc.selection.store(channel);
  },

  load_selection: function (op, doc) {
    var wanted = String(op.name);
    var available = [];
    for (var i = 0; i < doc.channels.length; i++) {
      var name = String(doc.channels[i].name);
      available.push(name);
      if (name === wanted) { doc.selection.load(doc.channels[i]); return; }
    }
    throw new Error('no channel named "' + wanted + '" — this document has: ' + available.join(', '));
  },

  // ── paint ─────────────────────────────────────────────────────────────────
  add_text: function (op, doc) {
    var layer = doc.artLayers.add();
    layer.kind = LayerKind.TEXT;
    if (op.name !== undefined) layer.name = String(op.name);
    var text = layer.textItem;
    text.contents = op.contents === undefined ? '' : String(op.contents);
    dshTextStyle(text, op);
    dshPlaceText(text, op);
  },

  set_text: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    var kind = null;
    try { kind = layer.kind; } catch (error) { }
    if (kind !== LayerKind.TEXT) throw new Error('"' + layer.name + '" is not a text layer');
    var text = layer.textItem;
    if (op.contents !== undefined) text.contents = String(op.contents);
    dshTextStyle(text, op);
    dshPlaceText(text, op);
  },

  fill: function (op, doc) {
    var layer = dshTargetLayer(doc, op);
    if (String(layer.typename) === 'LayerSet') {
      throw new Error('"' + layer.name + '" is a layer group, and a group cannot be filled — target a pixel layer');
    }
    var colour = dshColor(op.color);
    var hadSelection = dshHasSelection(doc);
    if (!hadSelection) doc.selection.selectAll();
    // preserve_transparency defaults to false: on a brand-new, fully transparent
    // layer "preserve transparency" fills nothing at all, which looks like a
    // successful no-op and only surfaces later as "the current layer is empty".
    doc.selection.fill(colour, ColorBlendMode.NORMAL, dshNumber(op.opacity, 'opacity', 100), dshBool(op.preserve_transparency, false));
    if (!hadSelection) doc.selection.deselect();
  },

  /**
   * A pixel layer filled with one colour. A live "Solid Color fill layer" would
   * be nicer — its colour stays editable — but creating a content layer through
   * ActionManager fails with a bare program error on this Photoshop build, so
   * this is the honest version of the same result.
   */
  add_color_layer: function (op, doc) {
    var layer = doc.artLayers.add();
    if (op.name !== undefined) layer.name = String(op.name);
    var colour = dshColor(op.color);
    var hadSelection = dshHasSelection(doc);
    if (!hadSelection) doc.selection.selectAll();
    doc.selection.fill(colour, ColorBlendMode.NORMAL, 100, false);
    if (!hadSelection) doc.selection.deselect();
  },

  /**
   * Place an image file as a new layer of this document — the way to bring a
   * logo, a watermark or a background photo in. Photoshop's scripted "place"
   * command goes through a modal dialog, so the reliable route is to open the
   * file, duplicate its active layer across and close the source again: same
   * pixels, no dialog, and nothing written to the source file.
   *
   * Sizing is a box: width and/or height fit the image inside while keeping its
   * proportions, or max_side caps the longest edge. x/y is the top-left corner
   * of the placed layer in pixels; center places it in the middle instead.
   */
  place_image: function (op, doc) {
    var path = op.path === undefined || op.path === null ? '' : String(op.path);
    if (path === '') throw new Error('path is required — the image file to place as a layer');
    var source = new File(path);
    if (!source.exists) throw new Error('no such file: ' + path);

    var target = doc;
    var openBefore = app.documents.length;
    var sourceDoc = app.open(source);
    // app.open hands back the document that was already open when the path is
    // open; closing that would throw away the user's own edits.
    var alreadyOpen = app.documents.length === openBefore;
    var placed = null;
    try {
      app.activeDocument = sourceDoc;
      if (sourceDoc.layers.length === 0) throw new Error('the file to place has no layers');
      placed = sourceDoc.activeLayer.duplicate(target, ElementPlacement.PLACEATBEGINNING);
    } finally {
      if (!alreadyOpen) {
        try { sourceDoc.close(SaveOptions.DONOTSAVECHANGES); } catch (closeError) { }
      }
      app.activeDocument = target;
    }
    if (placed === null) throw new Error('Photoshop duplicated no layer out of ' + path);
    if (placed.isBackgroundLayer === true) placed.isBackgroundLayer = false;
    placed.name = op.name === undefined
      ? String(source.name).replace(/\.[^.]+$/, '')
      : String(op.name);

    var bounds = placed.bounds;
    var width = bounds[2].value - bounds[0].value;
    var height = bounds[3].value - bounds[1].value;
    var scale = 1;
    if (op.width !== undefined && op.height !== undefined) {
      scale = Math.min(dshNumber(op.width, 'width') / width, dshNumber(op.height, 'height') / height);
    } else if (op.width !== undefined) {
      scale = dshNumber(op.width, 'width') / width;
    } else if (op.height !== undefined) {
      scale = dshNumber(op.height, 'height') / height;
    } else if (op.max_side !== undefined) {
      scale = dshNumber(op.max_side, 'max_side') / Math.max(width, height);
    }
    if (!isNaN(scale) && scale > 0 && scale !== 1) {
      placed.resize(scale * 100, scale * 100, AnchorPosition.TOPLEFT);
      bounds = placed.bounds;
    }
    if (op.opacity !== undefined) placed.opacity = dshNumber(op.opacity, 'opacity');
    var mode = op.blend_mode === undefined ? op.mode : op.blend_mode;
    if (mode !== undefined) placed.blendMode = dshEnum(BLEND_BY_NAME, mode, 'blend_mode');

    if (op.center === true) {
      var current = placed.bounds;
      var moveX = (doc.width.value - (current[2].value - current[0].value)) / 2 - current[0].value;
      var moveY = (doc.height.value - (current[3].value - current[1].value)) / 2 - current[1].value;
      if (moveX !== 0 || moveY !== 0) placed.translate(UnitValue(moveX, 'px'), UnitValue(moveY, 'px'));
    } else if (op.x !== undefined || op.y !== undefined) {
      var located = placed.bounds;
      var shiftX = op.x === undefined ? 0 : dshNumber(op.x, 'x') - located[0].value;
      var shiftY = op.y === undefined ? 0 : dshNumber(op.y, 'y') - located[1].value;
      if (shiftX !== 0 || shiftY !== 0) placed.translate(UnitValue(shiftX, 'px'), UnitValue(shiftY, 'px'));
    }
  },

  // ── history ───────────────────────────────────────────────────────────────
  step_backward: function (op, doc) {
    var steps = Math.round(dshNumber(op.steps, 'steps', 1));
    for (var i = 0; i < steps; i++) {
      var states = doc.historyStates;
      var index = -1;
      for (var h = 0; h < states.length; h++) {
        if (states[h] === doc.activeHistoryState) { index = h; break; }
      }
      if (index <= 0) throw new Error('there is nothing left to undo');
      doc.activeHistoryState = states[index - 1];
    }
  },

  step_forward: function (op, doc) {
    var steps = Math.round(dshNumber(op.steps, 'steps', 1));
    for (var i = 0; i < steps; i++) {
      var states = doc.historyStates;
      var index = -1;
      for (var h = 0; h < states.length; h++) {
        if (states[h] === doc.activeHistoryState) { index = h; break; }
      }
      if (index < 0 || index >= states.length - 1) throw new Error('there is nothing left to redo');
      doc.activeHistoryState = states[index + 1];
    }
  },

  // ── action ────────────────────────────────────────────────────────────────
  /**
   * Read the Actions panel. Photoshop exposes action sets by index, and the
   * actions of one set by a reference chained through that index — but the
   * chained form answers with a synthesised label rather than the action's real
   * name, so the usable names come from the unchained form, which enumerates
   * whichever set is currently targeted.
   *
   * Playing an action is deliberately not offered. A shipped action can open a
   * dialog, and a COM call blocked behind a modal cannot be cancelled from this
   * side: the timeout stops the caller while Photoshop keeps waiting. That is a
   * footgun, not a feature.
   */
  list_actions: function (op) {
    var sets = [];
    for (var s = 1; s <= 200; s++) {
      try {
        var setRef = new ActionReference();
        setRef.putIndex(stringIDToTypeID('actionSet'), s);
        var setDesc = executeActionGet(setRef);
        var setKey = stringIDToTypeID('name');
        sets.push(setDesc.hasKey(setKey) ? String(setDesc.getString(setKey)) : '(unnamed set)');
      } catch (error) { break; }
    }
    var actions = [];
    for (var a = 1; a <= 1000; a++) {
      try {
        var actionRef = new ActionReference();
        actionRef.putIndex(stringIDToTypeID('action'), a);
        var actionDesc = executeActionGet(actionRef);
        var actionKey = stringIDToTypeID('name');
        actions.push(actionDesc.hasKey(actionKey) ? String(actionDesc.getString(actionKey)) : '(unnamed action)');
      } catch (error) { break; }
    }
    dshNote(sets.length === 0
      ? 'no action sets are available in the Actions panel'
      : 'action sets (' + sets.length + '): ' + sets.join(', '));
    dshNote(actions.length === 0
      ? 'the currently targeted action set is empty'
      : 'actions in the currently targeted set (' + actions.length + '): ' + actions.join(', '));
  },

  // ── export ────────────────────────────────────────────────────────────────
  /**
   * Write every layer of the document to its own file.
   *
   * Each layer is revealed on its own — everything else is hidden — and saved,
   * so the outputs keep the full canvas and line up with each other, which is
   * what Photoshop's own "Export Layers to Files" does and what makes the
   * results usable as a set. Every layer's original visibility is restored
   * afterwards, including when something fails.
   */
  export_layers: function (op, doc) {
    var directory = new File(String(op.output_dir));
    if (!directory.exists) {
      // ExtendScript's Folder does not reliably offer create() here, so the
      // caller pre-creates the directory; this is the backstop with a clear
      // message rather than a silent failure to write anything.
      try { directory.create(); } catch (createError) { }
    }
    if (!directory.exists) {
      throw new Error('the output directory does not exist: ' + directory.fsName + ' — create it before calling export_layers');
    }
    var format = op.format === undefined ? 'png' : String(op.format);
    var suffix = op.suffix === undefined ? '' : String(op.suffix);
    var visibleOnly = dshBool(op.visible_only, false);
    var recurse = dshBool(op.recursive, true);

    var targets = [];
    function dshCollect(container, ancestors) {
      for (var i = 0; i < container.length; i++) {
        var layer = container[i];
        if (String(layer.typename) === 'LayerSet') {
          if (recurse) dshCollect(layer.layers, ancestors.concat([layer]));
          continue;
        }
        if (visibleOnly && layer.visible !== true) continue;
        var chain = ancestors.concat([layer]);
        var parts = [];
        for (var c = 0; c < chain.length; c++) parts.push(String(chain[c].name));
        targets.push({ chain: chain, name: parts.join('-') });
      }
    }
    dshCollect(doc.layers, []);
    if (targets.length === 0) throw new Error('this document has no layers to export');

    var visibility = [];
    function dshSnapshot(container) {
      for (var i = 0; i < container.length; i++) {
        var layer = container[i];
        visibility.push({ layer: layer, visible: layer.visible === true });
        if (String(layer.typename) === 'LayerSet') dshSnapshot(layer.layers);
      }
    }
    dshSnapshot(doc.layers);

    var written = [];
    var used = {};
    var extension = format === 'jpeg' || format === 'jpg' ? 'jpg' : format === 'tiff' || format === 'tif' ? 'tif' : format;
    var baseDirectory = directory.fsName.replace(/\\\\/g, '/');
    try {
      for (var t = 0; t < targets.length; t++) {
        for (var v = 0; v < visibility.length; v++) visibility[v].layer.visible = false;
        for (var k = 0; k < targets[t].chain.length; k++) targets[t].chain[k].visible = true;

        var base = dshSafeName(targets[t].name) + suffix;
        var unique = base;
        var counter = 2;
        while (used[unique.toLowerCase()] === true) {
          unique = base + '-' + counter;
          counter++;
        }
        used[unique.toLowerCase()] = true;

        var path = baseDirectory + '/' + unique + '.' + extension;
        dshSaveAs(doc, path, format, 10, true);
        written.push(unique + '.' + extension);
      }
    } finally {
      for (var r = 0; r < visibility.length; r++) {
        try { visibility[r].layer.visible = visibility[r].visible; } catch (restoreError) { }
      }
    }
    dshNote('exported ' + written.length + ' layer(s) to ' + baseDirectory);
    dshNote(written.length <= 12 ? written.join(', ') : written.slice(0, 12).join(', ') + ', …and ' + (written.length - 12) + ' more');
  },

  // ── metadata ──────────────────────────────────────────────────────────────
  set_metadata: function (op, doc) {
    var info = doc.info;
    var applied = 0;
    if (op.title !== undefined) { info.title = String(op.title); applied++; }
    if (op.author !== undefined) { info.author = String(op.author); applied++; }
    if (op.copyright !== undefined) { info.copyright = String(op.copyright); applied++; }
    if (op.description !== undefined) { info.description = String(op.description); applied++; }
    if (op.caption !== undefined) { info.caption = String(op.caption); applied++; }
    if (op.keywords !== undefined) { info.keywords = String(op.keywords); applied++; }
    if (applied === 0) throw new Error('set_metadata needs at least one of title, author, copyright, description, caption, keywords');
  },

  // ── generation: the two halves ExtendScript can do ────────────────────────
  // ExtendScript has no network, so the SenseNova call itself lives in Node
  // (lib/sensenova.js, driven by the photoshop_generate tool). These are the
  // Photoshop halves: pull a region out as a reference image, and put a
  // generated image back where the reference came from.

  /**
   * Export one region of the document as a PNG and describe it.
   *
   * A sidecar <path>.json is written next to the image, because the Node side
   * needs the region's document coordinates — not just the pixels — to place
   * the generated image back without guessing.
   */
  export_region: function (op, doc) {
    var path = op.path === undefined || op.path === null ? '' : String(op.path);
    if (path === '') throw new Error('path is required — the PNG file to write the region to');
    var mode = op.mode === undefined ? 'layer' : String(op.mode).toLowerCase();
    if (mode !== 'layer' && mode !== 'selection' && mode !== 'document' && mode !== 'rect') {
      throw new Error('mode must be layer, selection, document or rect, not "' + op.mode + '"');
    }
    var maxSide = op.max_side === undefined ? 2048 : dshNumber(op.max_side, 'max_side', 2048);
    // A reference image is uploaded, so its size matters more than its fidelity:
    // a 2048px JPEG is a few hundred kilobytes where the same PNG is several
    // megabytes, and the API bills image tokens by area, not by format.
    var format = op.format === undefined ? 'png' : String(op.format).toLowerCase();
    if (format !== 'png' && format !== 'jpeg') throw new Error('format must be png or jpeg');
    var quality = op.quality === undefined ? 92 : dshNumber(op.quality, 'quality', 92);
    var layer = dshTargetLayer(doc, op);
    var docWidth = Math.round(doc.width.as('px'));
    var docHeight = Math.round(doc.height.as('px'));
    var rect = null;

    if (mode === 'selection') {
      if (!dshHasSelection(doc)) throw new Error('mode "selection" needs an active selection — it found none');
      var bounds = doc.selection.bounds;
      rect = {
        x: Math.round(bounds[0].as('px')),
        y: Math.round(bounds[1].as('px')),
        w: Math.round(bounds[2].as('px')) - Math.round(bounds[0].as('px')),
        h: Math.round(bounds[3].as('px')) - Math.round(bounds[1].as('px'))
      };
    } else if (mode === 'layer') {
      var layerBounds = layer.bounds;
      var left = Math.max(0, Math.round(layerBounds[0].as('px')));
      var top = Math.max(0, Math.round(layerBounds[1].as('px')));
      var right = Math.min(docWidth, Math.round(layerBounds[2].as('px')));
      var bottom = Math.min(docHeight, Math.round(layerBounds[3].as('px')));
      rect = { x: left, y: top, w: right - left, h: bottom - top };
    } else if (mode === 'rect') {
      // An explicit rectangle in document pixels: the planner's boxes, an OCR
      // crop, or any other region that is not a layer or the current selection.
      var rectLeft = Math.max(0, Math.round(dshNumber(op.x, 'x', 0)));
      var rectTop = Math.max(0, Math.round(dshNumber(op.y, 'y', 0)));
      var rectRight = Math.min(docWidth, rectLeft + Math.round(dshNumber(op.width, 'width')));
      var rectBottom = Math.min(docHeight, rectTop + Math.round(dshNumber(op.height, 'height')));
      rect = { x: rectLeft, y: rectTop, w: rectRight - rectLeft, h: rectBottom - rectTop };
    }
    if (rect !== null && !(rect.w > 0 && rect.h > 0)) {
      throw new Error('the region to export is empty — the target layer has no pixels, or the selection is degenerate');
    }

    var record = {
      ok: true,
      path: path,
      mode: mode,
      document: String(doc.name),
      docWidth: docWidth,
      docHeight: docHeight,
      layerId: layer.id,
      layerName: String(layer.name),
      x: rect === null ? 0 : rect.x,
      y: rect === null ? 0 : rect.y,
      regionWidth: rect === null ? docWidth : rect.w,
      regionHeight: rect === null ? docHeight : rect.h
    };
    // The index path is what the above field takes: unambiguous, unlike a layer name
    // that could belong to several layers.
    var layerPath = dshLayerPath(doc, layer.id);
    record.layerPath = layerPath === null ? '' : layerPath.join('.');

    var duplicate = null;
    try {
      duplicate = doc.duplicate();
      // A duplicate inherits the selection, and crop would then be limited by it.
      try { duplicate.selection.deselect(); } catch (deselectError) { }
      if (rect !== null) duplicate.crop([rect.x, rect.y, rect.x + rect.w, rect.y + rect.h]);
      if (duplicate.mode !== DocumentMode.RGB) duplicate.changeMode(ChangeMode.RGB);

      // Isolate the wanted layer in the copy only; the source document keeps
      // every layer's visibility exactly as the user left it.
      if (mode === 'layer') {
        var layerPath = dshLayerPath(duplicate, layer.id);
        if (layerPath === null) throw new Error('the target layer vanished from the duplicate');
        dshShowOnlyPath(duplicate, layerPath, 0);
      }
      var hasVisible = false;
      for (var index = 0; index < duplicate.layers.length; index++) {
        if (duplicate.layers[index].visible) { hasVisible = true; break; }
      }
      if (duplicate.layers.length > 1) {
        if (hasVisible) {
          dshPickVisibleActive(duplicate);
          try { duplicate.mergeVisibleLayers(); } catch (mergeError) { try { duplicate.flatten(); } catch (flattenError) { } }
        } else {
          try { duplicate.flatten(); } catch (emptyError) { }
        }
      }

      var size = { w: Math.round(duplicate.width.as('px')), h: Math.round(duplicate.height.as('px')) };
      var longest = Math.max(size.w, size.h);
      if (maxSide > 0 && longest > maxSide) {
        var percent = (maxSide / longest) * 100;
        try {
          duplicate.resizeImage(UnitValue(percent, '%'), UnitValue(percent, '%'), null, ResampleMethod.BICUBIC);
        } catch (resizeError) { }
      }
      var output = { w: Math.round(duplicate.width.as('px')), h: Math.round(duplicate.height.as('px')) };

      var file = new File(path);
      try { file.parent.create(); } catch (parentError) { }
      var saveOptions;
      if (format === 'jpeg') {
        saveOptions = new JPEGSaveOptions();
        // Photoshop's JPEG quality is 0-12, not the 0-100 a caller would expect.
        saveOptions.quality = Math.max(0, Math.min(12, Math.round((quality / 100) * 12)));
        saveOptions.embedColorProfile = true;
        saveOptions.formatOptions = FormatOptions.STANDARDBASELINE;
      } else {
        saveOptions = new PNGSaveOptions();
        saveOptions.interlaced = false;
      }
      duplicate.saveAs(file, saveOptions, true, Extension.LOWERCASE);

      record.imageWidth = output.w;
      record.imageHeight = output.h;
      record.format = format;
      duplicate.close(SaveOptions.DONOTSAVECHANGES);
      duplicate = null;
      dshWrite(path + '.json', record);
      return;
    } finally {
      if (duplicate !== null) {
        try { duplicate.close(SaveOptions.DONOTSAVECHANGES); } catch (closeError) { }
      }
    }
  },

  /**
   * Place an image as a smart object and put it exactly into a rectangle.
   *
   * This is the write half of the generation flow. stretch fills the rectangle
   * (what a re-drawn region needs), otherwise the image is scaled to cover and
   * centred. feather builds a mask that fades the outer edge so a partial edit
   * blends into the surrounding pixels instead of ending in a visible rectangle.
   * match_texture adds the 0.5px blur and 1.5% monochrome noise that a
   * diffusion model never produces, so the paste does not look sharper than the
   * photograph it sits in.
   */
  place_at: function (op, doc) {
    var path = op.path === undefined || op.path === null ? '' : String(op.path);
    if (path === '') throw new Error('path is required — the image file to place');
    var source = new File(path);
    if (!source.exists) throw new Error('no such file: ' + path);
    var x = dshNumber(op.x, 'x');
    var y = dshNumber(op.y, 'y');
    var width = dshNumber(op.width, 'width');
    var height = dshNumber(op.height, 'height');
    if (!(width > 0 && height > 0)) throw new Error('width and height must be positive');
    var stretch = op.stretch === undefined ? true : dshBool(op.stretch, true);
    var feather = op.feather === undefined ? 0 : dshNumber(op.feather, 'feather', 0);
    var matchTexture = op.match_texture === true;
    var anchor = op.above === undefined || op.above === null ? null : dshResolveLayer(doc, op.above);

    var previousLayer = null;
    try { previousLayer = doc.activeLayer; } catch (previousError) { }
    var inserted = null;
    var changedSelection = false;

    try {
      var openBefore = app.documents.length;
      var sourceDocument = app.open(source);
      var alreadyOpen = app.documents.length === openBefore;
      var layer = null;
      try {
        app.activeDocument = sourceDocument;
        if (sourceDocument.layers.length === 0) throw new Error('the file to place has no layers');
        layer = sourceDocument.activeLayer.duplicate(doc, ElementPlacement.PLACEATBEGINNING);
        inserted = layer;
      } finally {
        if (!alreadyOpen) {
          try { sourceDocument.close(SaveOptions.DONOTSAVECHANGES); } catch (closeError) { }
        }
        app.activeDocument = doc;
      }
      if (layer === null) throw new Error('Photoshop duplicated no layer out of ' + path);
      if (layer.isBackgroundLayer === true) layer.isBackgroundLayer = false;
      doc.activeLayer = layer;

      // Smart object before scaling: destructive on nothing, re-editable later.
      executeAction(stringIDToTypeID('newPlacedLayer'), undefined, DialogModes.NO);
      var placed = doc.activeLayer;
      inserted = placed;
      if (op.name !== undefined) placed.name = String(op.name);

      var bounds = placed.bounds;
      var sourceWidth = bounds[2].as('px') - bounds[0].as('px');
      var sourceHeight = bounds[3].as('px') - bounds[1].as('px');
      if (!(sourceWidth > 0 && sourceHeight > 0)) throw new Error('the placed image has no usable bounds');
      var scaleX = width / sourceWidth;
      var scaleY = height / sourceHeight;
      var targetX = stretch ? scaleX : Math.max(scaleX, scaleY);
      var targetY = stretch ? scaleY : Math.max(scaleX, scaleY);
      placed.resize(targetX * 100, targetY * 100, AnchorPosition.TOPLEFT);

      var afterResize = placed.bounds;
      var placedWidth = afterResize[2].as('px') - afterResize[0].as('px');
      var placedHeight = afterResize[3].as('px') - afterResize[1].as('px');
      var translateX = stretch ? x : x + (width - placedWidth) / 2;
      var translateY = stretch ? y : y + (height - placedHeight) / 2;
      placed.translate(
        UnitValue(translateX - afterResize[0].as('px'), 'px'),
        UnitValue(translateY - afterResize[1].as('px'), 'px')
      );

      if (matchTexture) {
        try { placed.applyGaussianBlur(UnitValue(0.5, 'px')); } catch (blurError) { }
        try { placed.applyAddNoise(1.5, NoiseDistribution.GAUSSIAN, true); } catch (noiseError) { }
      }

      if (feather > 0) {
        var featheredBounds = placed.bounds;
        var canvas = { w: Math.round(doc.width.as('px')), h: Math.round(doc.height.as('px')) };
        var left = Math.max(0, featheredBounds[0].as('px'));
        var top = Math.max(0, featheredBounds[1].as('px'));
        var right = Math.min(canvas.w, featheredBounds[2].as('px'));
        var bottom = Math.min(canvas.h, featheredBounds[3].as('px'));
        if (right - left > 8 && bottom - top > 8) {
          // Contract and feather the selection itself. Photoshop 23.5 refuses to
          // contract a selection that already spans the whole canvas, which is
          // why the selection is rebuilt from the placed bounds here instead.
          var amount = Math.min(feather, Math.floor(Math.min(right - left, bottom - top) / 6));
          if (amount >= 1) {
            changedSelection = true;
            doc.selection.select(
              [[left + amount, top + amount], [right - amount, top + amount],
                [right - amount, bottom - amount], [left + amount, bottom - amount]]
            );
            doc.selection.feather(UnitValue(amount, 'px'));
            dshMaskFromSelection();
          }
        }
        try { doc.selection.deselect(); } catch (deselectError) { }
      }

      if (anchor !== null) placed.move(anchor, ElementPlacement.PLACEBEFORE);
      try { doc.activeLayer = placed; } catch (activeError) { }
    } catch (error) {
      if (changedSelection) {
        try { doc.selection.deselect(); } catch (deselectError) { }
      }
      if (inserted !== null) {
        try { inserted.remove(); } catch (removeError) { }
      }
      if (previousLayer !== null) {
        try { doc.activeLayer = previousLayer; } catch (restoreError) { }
      }
      throw error;
    }
  },

  /**
   * Run Photoshop's own object selection and leave the result selected.
   *
   * Useful on its own (mask out a product without a click), and as the split
   * step of the layer decomposition flow. Object Selection is tried first
   * because it respects a hint box; autoCutout is the fallback, and it selects
   * whatever the whole layer's dominant subject is.
   */
  select_object: function (op, doc) {
    var mode = op.mode === undefined ? 'object' : String(op.mode).toLowerCase();
    if (mode !== 'object' && mode !== 'auto') {
      throw new Error('mode must be object or auto, not "' + op.mode + '"');
    }
    // Object Selection reads the ACTIVE layer's pixels. Once a text layer or a
    // masked copy has been created, the flat source is no longer active, so
    // callers name the layer to analyse with op.target (the relayer passes the
    // original base layer before every attempt).
    if (op.target !== undefined && op.target !== null) dshTargetLayer(doc, op);
    var canvas = { w: Math.round(doc.width.as('px')), h: Math.round(doc.height.as('px')) };
    var box;
    if (op.width !== undefined && op.height !== undefined) {
      box = {
        x: dshNumber(op.x, 'x', 0),
        y: dshNumber(op.y, 'y', 0),
        w: dshNumber(op.width, 'width'),
        h: dshNumber(op.height, 'height')
      };
    } else {
      var layer = dshTargetLayer(doc, op);
      var bounds = layer.bounds;
      var left = Math.max(0, bounds[0].as('px'));
      var top = Math.max(0, bounds[1].as('px'));
      var right = Math.min(canvas.w, bounds[2].as('px'));
      var bottom = Math.min(canvas.h, bounds[3].as('px'));
      box = { x: left, y: top, w: right - left, h: bottom - top };
    }
    if (!(box.w > 0 && box.h > 0)) throw new Error('the box to select in is empty');

    var modes = mode === 'auto' ? ['autoCutout'] : ['objectSelection', 'autoCutout'];
    var selected = 0;
    var usedMode = '';
    for (var index = 0; index < modes.length; index++) {
      var pixels = 0;
      try { pixels = dshTrySelectObject(doc, modes[index], box); } catch (error) { pixels = 0; }
      if (pixels >= 32) { selected = pixels; usedMode = modes[index]; break; }
    }
    if (selected === 0) {
      throw new Error(
        'Photoshop selected no object here — try mode "auto", a larger box, or select subject / remove background instead'
      );
    }
    // The relayer reads these notes to report which mechanism actually won and
    // how much was selected, so a partial cutout is visible in its output.
    dshNote('select_object: ' + usedMode + ', ' + selected + ' px, box ' +
      Math.round(box.x) + ',' + Math.round(box.y) + ' ' + Math.round(box.w) + 'x' + Math.round(box.h));
  },

  /**
   * Create a real, editable text layer and fit it to a rectangle.
   *
   * The layer planner gives a box, not a font size. So the layer is created at
   * a rough size, its bounds are measured, and the type size and position are
   * adjusted a few times until the text sits inside the box. This is the
   * closed loop ps-sensenova-bridge used to turn OCR text into a layer that
   * lines up with the original lettering.
   *
   * bold / italic pick the nearest face Photoshop actually reports (CJK falls
   * back to faux italic, which is all this installation offers); align sets
   * the justification and places the measured ink left/centre/right in the
   * box; valign defaults to middle so a wide, short box does not leave the
   * type sitting on its floor.
   */
  add_text_in_box: function (op, doc) {
    var content = op.text === undefined ? '' : String(op.text);
    if (content === '') throw new Error('text is required — the wording for the text layer');
    var boxX = dshNumber(op.x, 'x');
    var boxY = dshNumber(op.y, 'y');
    var boxWidth = dshNumber(op.width, 'width');
    var boxHeight = dshNumber(op.height, 'height');
    if (!(boxWidth > 0 && boxHeight > 0)) throw new Error('width and height must be positive');

    var layer = doc.artLayers.add();
    layer.kind = LayerKind.TEXT;
    layer.name = op.name === undefined ? content.replace(/\s+/g, ' ').slice(0, 24) : String(op.name);
    var text = layer.textItem;
    // A literal backslash-n from JSON must become a real line break, and a
    // Photoshop text layer wants CR rather than LF (LF renders as a box).
    var carriageReturn = String.fromCharCode(13);
    text.contents = content
      .replace(/\\\\r\\\\n/g, carriageReturn).replace(/\\\\n/g, carriageReturn).replace(/\\\\r/g, carriageReturn)
      .replace(/\\r\\n/g, carriageReturn).replace(/\\n/g, carriageReturn).replace(/\\|/g, carriageReturn)
      .replace(/\\r{2,}/g, carriageReturn);

    var wantBold = op.bold === true;
    var wantItalic = op.italic === true;
    // CJK has no italics in the fonts this machine ships: select the upright
    // CJK face and let Photoshop's faux italic lean it, rather than falling
    // over to Arial and losing the glyphs entirely.
    var hasCjk = /[\u2e80-\u9fff\uf900-\ufaff]/.test(content);
    var candidates = [];
    if (op.font !== undefined && String(op.font).trim() !== '') candidates.push(String(op.font).trim());
    if (hasCjk) {
      if (wantBold) candidates.push('MicrosoftYaHei-Bold', 'NotoSansSC-Bold', 'AdobeHeitiStd-Regular', 'SimHei');
      else candidates.push('MicrosoftYaHei', 'NotoSansSC-Regular', 'AdobeHeitiStd-Regular', 'SimHei');
      candidates.push('MicrosoftYaHei', 'AdobeHeitiStd-Regular');
    } else if (wantItalic) {
      if (wantBold) candidates.push('Arial-BoldItalicMT', 'Arial-ItalicMT');
      else candidates.push('Arial-ItalicMT', 'Arial-BoldItalicMT');
      candidates.push(wantBold ? 'MicrosoftYaHei-Bold' : 'MicrosoftYaHei', 'AdobeHeitiStd-Regular');
    } else if (wantBold) {
      candidates.push('Arial-BoldMT', 'MicrosoftYaHei-Bold', 'AdobeHeitiStd-Regular');
    } else {
      candidates.push('ArialMT', 'MicrosoftYaHei', 'AdobeHeitiStd-Regular');
    }
    var chosenFont = '';
    for (var fontIndex = 0; fontIndex < candidates.length; fontIndex += 1) {
      var candidate = candidates[fontIndex];
      // An explicitly requested face is tried even when the probe cannot see it:
      // the font list can lag behind what app.fonts exposes.
      if (fontIndex > 0 && !dshHasFont(candidate)) continue;
      try { text.font = candidate; chosenFont = candidate; break; } catch (fontError) { }
    }
    if (chosenFont === '') {
      try { chosenFont = String(text.font); } catch (fontReadError) { chosenFont = ''; }
    }
    // Real italic faces were preferred above; everything else leans via faux italic.
    if (wantItalic && chosenFont !== '' && chosenFont.toLowerCase().indexOf('italic') < 0) {
      try { text.fauxItalic = true; } catch (italicError) { }
    }
    if (wantBold && chosenFont !== '' && chosenFont.toLowerCase().indexOf('bold') < 0) {
      // Weight-specific CJK faces exist and were preferred; if only a regular
      // face is available, faux bold still reads closer to the source than thin type.
      if (hasCjk) { try { text.fauxBold = true; } catch (boldError) { } }
    }
    if (op.color !== undefined) {
      var hex = String(op.color).replace('#', '');
      if (hex.length === 3) hex = hex.charAt(0) + hex.charAt(0) + hex.charAt(1) + hex.charAt(1) + hex.charAt(2) + hex.charAt(2);
      if (hex.length === 6) {
        try {
          var color = new SolidColor();
          color.rgb.red = parseInt(hex.substr(0, 2), 16);
          color.rgb.green = parseInt(hex.substr(2, 2), 16);
          color.rgb.blue = parseInt(hex.substr(4, 2), 16);
          text.color = color;
        } catch (colorError) { }
      }
    }

    var align = op.align === undefined ? 'left' : String(op.align).toLowerCase();
    if (align !== 'center' && align !== 'right') align = 'left';
    try {
      if (align === 'center') text.justification = Justification.CENTER;
      else if (align === 'right') text.justification = Justification.RIGHT;
      else text.justification = Justification.LEFT;
    } catch (justifyError) { }
    var valign = op.valign === undefined ? 'middle' : String(op.valign).toLowerCase();
    if (valign !== 'top' && valign !== 'bottom') valign = 'middle';

    function asPixels(value) { return (value && value.as) ? value.as('px') : Number(value); }
    text.size = UnitValue(Math.max(6, boxHeight * 0.8), 'px');
    text.position = [boxX, boxY + boxHeight * 0.8];
    for (var pass = 0; pass < 3; pass++) {
      var bounds = layer.bounds;
      var currentWidth = asPixels(bounds[2]) - asPixels(bounds[0]);
      var currentHeight = asPixels(bounds[3]) - asPixels(bounds[1]);
      if (currentWidth < 1 || currentHeight < 1) break;
      var factor = Math.min(boxWidth / currentWidth, boxHeight / currentHeight);
      if (factor < 0.05 || factor > 20) break;
      text.size = UnitValue(Math.max(4, asPixels(text.size) * factor), 'px');
      var after = layer.bounds;
      var left = asPixels(after[0]);
      var top = asPixels(after[1]);
      var drawnWidth = asPixels(after[2]) - left;
      var drawnHeight = asPixels(after[3]) - top;
      // Horizontal alignment chooses where the measured ink sits in the box;
      // vertical centring stops a wide, short box from leaving the text on
      // its floor. Both are applied as a translation of text.position, so the
      // loop stays valid whatever justification the layer uses.
      var targetX = boxX;
      if (align === 'center') targetX = boxX + (boxWidth - drawnWidth) / 2;
      else if (align === 'right') targetX = boxX + boxWidth - drawnWidth;
      var targetY = boxY + (boxHeight - drawnHeight) / 2;
      if (valign === 'top') targetY = boxY;
      else if (valign === 'bottom') targetY = boxY + boxHeight - drawnHeight;
      text.position = [
        asPixels(text.position[0]) + (targetX - left),
        asPixels(text.position[1]) + (targetY - top)
      ];
    }
    try {
      var finalSize = '';
      try { finalSize = String(Math.round(asPixels(text.size))); } catch (sizeReadError) { }
      dshNote('add_text_in_box: font=' + chosenFont + (wantItalic ? ' italic' : '') + (wantBold ? ' bold' : '') +
        ' align=' + align + ' valign=' + valign + ' size=' + finalSize + 'px ' + layer.name);
    } catch (noteError) { }
    return layer;
  }
};

/**
 * Handlers that do not need a document to exist yet. The dispatcher resolves the
 * target document before calling a handler, which would make it impossible to
 * open or create the very first document of a plan.
 */
HANDLERS.open.needsDocument = false;
HANDLERS.new_document.needsDocument = false;
HANDLERS.list_actions.needsDocument = false;

function dshHandlerNames() {
  var names = [];
  for (var key in HANDLERS) { if (HANDLERS.hasOwnProperty(key)) names.push(key); }
  names.sort();
  return names;
}

/**
 * Run one plan against one document, recording what ran into the applied list.
 *
 * The doc argument may be null, in which case each operation resolves its own target
 * document — that is what lets a plan start by opening or creating one. Batch
 * runs pass the document they just opened instead.
 */
function dshApplyPlan(doc, ops, applied) {
  for (var i = 0; i < ops.length; i++) {
    var op = ops[i];
    if (op === null || typeof op !== 'object') throw new Error('operation ' + (i + 1) + ' is not an object');
    var name = op.op === undefined ? null : String(op.op);
    if (name === null) throw new Error('operation ' + (i + 1) + ' has no "op" field');
    var handler = HANDLERS[name];
    if (handler === undefined) throw new Error('unknown operation "' + name + '" (operation ' + (i + 1) + ')');
    var previous = DSH_CURRENT_OP;
    DSH_CURRENT_OP = { index: i, name: name };
    // No finally here on purpose: if the handler throws, the failing operation
    // must stay recorded so the report can name it.
    handler(op, handler.needsDocument === false ? null : (doc === null ? dshDocumentFor(op) : doc));
    DSH_CURRENT_OP = previous;
    applied.push(name);
  }
  return applied.length;
}

/**
 * Run a plan. Declared at the top level so suspendHistory can call it by name
 * from the script string it evaluates — that is what makes a whole plan a
 * single undo step.
 *
 * The started flag is set before the first operation, not after the last, so a
 * plan that fails halfway is never re-run by the caller's fallback path.
 */
function dshRunOps(ops) {
  DSH_RESULT.started = true;
  DSH_RESULT.applied = [];
  dshApplyPlan(null, ops, DSH_RESULT.applied);
  return DSH_RESULT.applied.length;
}

/**
 * Run the plan inside suspendHistory, so the whole thing collapses into one
 * undo step. Only possible with a document already open; the caller falls back
 * to a direct run when this returns false.
 */
function dshGroupAndRun(stepName, ops) {
  var doc = app.activeDocument;
  doc.suspendHistory(stepName, 'dshRunOps(' + dshJson(ops) + ');');
  return true;
}

var DSH_CURRENT_OP = null;
`

/**
 * Build the program that executes one plan.
 * @param params - `resultPath`, `ops`, optional `stepName`, `listOperations`.
 * @returns ExtendScript source.
 */
export function applyScript(params) {
  return `${prelude(params)}
${HANDLERS}
var out = { ok: true, tool: 'photoshop_apply' };
var previousDialogs = null;
try {
  previousDialogs = app.displayDialogs;
  app.displayDialogs = DialogModes.NO;

  if (DSH.listOperations === true) {
    out.operations = dshHandlerNames();
  } else {
    var ops = DSH.ops;
    if (!(ops instanceof Array) || ops.length === 0) throw new Error('no operations were given');
    var stepName = DSH.stepName === undefined || DSH.stepName === null ? 'DeepSeek Harness' : String(DSH.stepName);

    var grouped = false;
    var canGroup = false;
    if (DSH.group !== false) {
      try { canGroup = app.documents.length > 0; } catch (countError) { canGroup = false; }
    }
    if (canGroup) {
      try { grouped = dshGroupAndRun(stepName, ops); }
      catch (groupError) {
        // A failure while grouping is either "grouping is not possible here" or
        // "an operation failed inside the group". The recorded current operation
        // tells them apart, and an operation failure has to become the plan's
        // failure rather than a footnote — otherwise a plan that stopped at
        // operation one is reported as having succeeded.
        if (DSH_CURRENT_OP !== null) throw groupError;
        out.groupError = String(groupError.message ? groupError.message : groupError);
      }
    }
    if (DSH_RESULT.started !== true) {
      // Grouping needs a document to hang the history state on, so a plan that
      // starts by opening one runs directly. A plan that failed midway has
      // already set the started flag, which stops it being applied twice.
      dshRunOps(ops);
      grouped = false;
    }
    out.grouped = grouped;
    out.applied = DSH_RESULT.applied;
    out.appliedCount = DSH_RESULT.applied.length;
    out.notes = DSH_NOTES;

    try {
      var doc = app.activeDocument;
      out.document = {
        name: String(doc.name),
        width: Math.round(doc.width.value),
        height: Math.round(doc.height.value),
        layers: doc.layers.length,
        saved: doc.saved === true
      };
    } catch (summaryError) { }
  }
} catch (error) {
  out.ok = false;
  out.error = String(error.message ? error.message : error);
  out.failedOp = DSH_CURRENT_OP;
  out.applied = DSH_RESULT.applied;
} finally {
  if (previousDialogs !== null) {
    try { app.displayDialogs = previousDialogs; } catch (restoreError) { }
  }
}
dshWrite(DSH.resultPath, out);
'PHOTOSHOP_APPLY_DONE'
`
}

/**
 * Resolve a plan's references without applying anything.
 *
 * Before a plan touches a real document it is worth knowing whether the layers
 * it names actually exist. This walks the plan and resolves every `document`,
 * `target` and `into` against the live state, reporting what each resolves to or
 * why it does not — which is the failure that actually happens in practice, a
 * layer name that was guessed rather than read from `photoshop_inspect`.
 *
 * It resolves references; it does not validate every field, because that lives in
 * the handlers and running them is the thing a dry run exists to avoid.
 * @param params - `resultPath` and `ops`.
 * @returns ExtendScript source.
 */
export function dryRunScript(params) {
  return `${prelude(params)}
${HANDLERS}
var out = { ok: true, tool: 'photoshop_dry_run', steps: [] };
try {
  var ops = DSH.ops;
  if (!(ops instanceof Array) || ops.length === 0) throw new Error('no operations were given');
  var opensDocument = false;
  for (var i = 0; i < ops.length; i++) {
    var op = ops[i];
    var step = { index: i, name: String(op === null || op === undefined ? '' : op.op), resolved: [], ok: false };
    try {
      var handler = HANDLERS[step.name];
      if (handler === undefined) throw new Error('unknown operation "' + step.name + '"');
      if (handler.needsDocument === false) {
        if (step.name === 'open' || step.name === 'new_document') opensDocument = true;
        step.note = step.name === 'open' || step.name === 'new_document'
          ? 'opens a document — later operations can only be checked once it exists'
          : 'does not need an open document';
      } else if (app.documents.length === 0 && opensDocument) {
        // The plan builds its own document, so its later references cannot be
        // checked against the current state. Saying they failed would be wrong.
        step.checkable = false;
        step.note = 'not checkable here — nothing is open yet and this plan opens a document';
      } else {
        var doc = dshDocumentFor(op);
        step.document = String(doc.name);
        if (op.target !== undefined && op.target !== null && String(op.target) !== '') {
          var target = null;
          try { target = dshResolveLayer(doc, op.target); }
          catch (targetError) { throw new Error('target "' + String(op.target) + '": ' + String(targetError.message)); }
          step.resolved.push('target "' + String(op.target) + '" -> "' + String(target.name) + '"');
        } else {
          step.resolved.push('target = the active layer, "' + String(doc.activeLayer.name) + '"');
        }
        if (op.into !== undefined && op.into !== null && String(op.into) !== '') {
          var into = null;
          try { into = dshResolveLayer(doc, op.into); }
          catch (intoError) { throw new Error('into "' + String(op.into) + '": ' + String(intoError.message)); }
          step.resolved.push('into "' + String(op.into) + '" -> "' + String(into.name) + '"');
        }
      }
      step.ok = true;
    } catch (error) {
      step.error = String(error.message ? error.message : error);
    }
    out.steps.push(step);
  }
} catch (error) {
  out.ok = false;
  out.error = String(error.message ? error.message : error);
}
dshWrite(DSH.resultPath, out);
'PHOTOSHOP_DRY_RUN_DONE'
`
}

/**
 * Build the program that applies one plan to many files.
 *
 * Each file is opened, run through the plan, saved to the caller's output path
 * and closed without saving, so an input file is never written to. A failure in
 * one file is recorded and the batch continues: a batch that stops at the first
 * bad frame is far less useful than one that reports which frames were bad.
 *
 * Progress and partial results are flushed after every file, so a timeout or a
 * cancellation still reports what was actually produced.
 * @param params - `resultPath`, `items` (input/output pairs), `ops`, and the
 *   save settings, plus optional `progressPath` / `cancelPath`.
 * @returns ExtendScript source.
 */
export function batchScript(params) {
  return `${prelude(params)}
${HANDLERS}
var out = { ok: true, tool: 'photoshop_batch', results: [], cancelled: false };
var previousDialogs = null;

function dshBatchOne(item, index) {
  var record = { index: index, input: item.input, output: item.output, ok: false, applied: [] };
  var doc = null;
  try {
    var source = new File(String(item.input));
    if (!source.exists) { record.error = 'input file not found'; return record; }
    var dshDocsBefore = app.documents.length;
    doc = app.open(source);
    if (app.documents.length === dshDocsBefore) {
      // Photoshop handed back a document that was already open on this path, so
      // the close at the end would discard the user's own unsaved edits.
      doc = doc.duplicate('dsh-batch-temp');
    }
    record.sourceWidth = Math.round(doc.width.value);
    record.sourceHeight = Math.round(doc.height.value);

    dshApplyPlan(doc, DSH.ops, record.applied);
    record.appliedCount = record.applied.length;

    if (item.output !== null && item.output !== undefined) {
      var target = dshSaveAs(doc, item.output, DSH.outputFormat,
        dshNumber(DSH.outputQuality, 'outputQuality', 10), DSH.overwrite === true);
      record.output = target.fsName.replace(/\\\\/g, '/');
      record.outputBytes = target.length;
    }
    record.width = Math.round(doc.width.value);
    record.height = Math.round(doc.height.value);
    record.ok = true;
  } catch (error) {
    record.error = String(error.message ? error.message : error);
    record.failedOp = DSH_CURRENT_OP;
    record.appliedCount = record.applied.length;
  } finally {
    if (doc !== null) {
      try { doc.close(SaveOptions.DONOTSAVECHANGES); }
      catch (closeError) { record.closeWarning = String(closeError.message); }
    }
  }
  return record;
}

try {
  previousDialogs = app.displayDialogs;
  app.displayDialogs = DialogModes.NO;
  var total = DSH.items.length;
  for (var index = 0; index < total; index++) {
    if (dshCancelled()) { out.cancelled = true; break; }
    var record = dshBatchOne(DSH.items[index], index);
    out.results.push(record);
    if (DSH.progressPath) {
      dshWrite(DSH.progressPath, { done: index + 1, total: total, current: record.input, ok: record.ok });
    }
    dshWrite(DSH.resultPath, out);
  }
  out.total = out.results.length;
  out.notes = DSH_NOTES;
} catch (error) {
  out.ok = false;
  out.error = String(error.message ? error.message : error);
} finally {
  if (previousDialogs !== null) {
    try { app.displayDialogs = previousDialogs; } catch (restoreError) { }
  }
}
dshWrite(DSH.resultPath, out);
'PHOTOSHOP_BATCH_DONE'
`
}
