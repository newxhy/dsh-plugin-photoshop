# Changelog

## 1.9.0

Two new levels of fidelity for `photoshop_relayer`, plus the reason the v1.8
object cutouts were partial.

- **`photoshop_relayer mode: "rebuild"`** — the bridge's "AI restructure" route.
  `REBUILD_SYSTEM` / `parseRebuildPlan` list only the later-added overlays
  (product, logo, copy, decorations; the scene is forced first);
  `buildRemovePrompt` drives one `images/edits` call that repaints the scene
  without them (verified on the Pepsi poster: bottle, script logo, slogan,
  icons and captions gone; giant 3D letters and reflections kept). The result
  is placed as a bottom smart object, the overlays are extracted from the
  original pixels above it (text from the plan's wording/style — no OCR pass),
  everything is stacked in plan order in the group, and the original flat layer
  is hidden. Costs one image generation (~26 s).
- **splitAdapter fixes** — Object Selection reads the ACTIVE layer; creating
  text first (v1.8) switched it to the text layer, which is why the bottle
  became its label and the logo a contour. Objects are now extracted before
  text, `select_object` takes `target` (the relayer passes the flat source
  every time), and a failed box is retried at ×1.15 and ×1.3. Pepsi poster:
  bottle bounds 497,343–831,1399 (was 543,548–820,884), logo 56,38–317,123,
  icon bar 68,1466–361,1562, all via objectSelection.
- **Text fidelity** — `add_text_in_box` accepts `italic` (Arial italic faces
  are probed from `app.fonts`; CJK without an italic face falls back to
  `fauxItalic`), picks the nearest available face for the script
  (MicrosoftYaHei / Noto Sans SC / AdobeHeiti / Arial), honours `align`
  (Justification + ink placement left/centre/right) and defaults `valign` to
  middle so a wide, short box no longer pins the type to its bottom edge.
  `TEXT_BOX_SYSTEM` / `parseTextBox` now report `italic`, and both relayer
  modes pass italic + align through.
- **Pixel-mode background fix** — `hide_source` used to hide the very layer
  that was the background, leaving white. A full-canvas `B · 背景（原图）` copy
  is now the bottom layer of the group before the source is hidden, and the
  group is moved in plan order (bottom → top) so stacking is preserved.
- `select_object` records the winning mode and pixel count as a note;
  `add_text_in_box` records the chosen font, style and size.

## 1.8.0

- **Auto-align** — `photoshop_generate` now estimates how far the model
  rescaled or shifted the content and places the image into the corrected
  rectangle (`lib/align.js`, on by default as `align: true`).
  How: both images are downsampled to ~223px of grayscale, bright-textured
  24px patches are matched by normalised cross-correlation, and a RANSAC +
  three-round least-squares fit recovers `generated = s * reference + (tx, ty)`.
  The placement rectangle becomes `x - tx/s, y - ty/s, w/s, h/s`. Verified on a
  synthetic 1.02x / (-3, 2) drift (recovered 1.0207, -3.22, 1.96 in 90ms) and on
  a real selection edit (`s=1.0259 tx=0.8 ty=-2.4`). Zero dependencies: the
  PNG pixels are read by the new `readPngPixels` in `lib/png.js`
  (`test/align-check.mjs`).
- **`photoshop_relayer`** — split a flat image into editable layers. A vision
  model writes the plan (`LAYER_PLAN_SYSTEM`, 3-8 layers with boxes and kinds);
  text becomes a real editable type layer (OCR gives wording, colour and
  weight; the size is fitted to the box over three measurement passes), objects
  are cut with Photoshop Object Selection and a mask, the background is kept
  as the original, and everything lands in a group. `hide_source` (default
  true) hides the original flat layer. **Experimental**: in the Pepsi poster
  test the plan was sensible, three text layers and two object layers were
  created, but Object Selection only cut part of the bottle and the logo, and
  the text fit is approximate. It is a starting point for a human/agent to
  inspect and fix, not a finished decomposition.
- New operations: `export_region` gained `mode: "rect"` (an explicit rectangle),
  and `add_text_in_box` creates and fits a text layer to a rectangle.
  `lib/prompts.js` gained `TEXT_BOX_SYSTEM` / `parseTextBox`.

Costs: the relayer spends one planning vision call plus one small vision call
per text box — no image generation.

## 1.7.0

**The SenseNova (日日新) edition.** Photoshop's own Generative Fill and Neural
Filters do not exist on the installation this plugin targets (23.5.0), so the AI
side now comes from the SenseNova open platform — the same models and prompt
craft as ps-sensenova-bridge v0.15.0, rebuilt as agent-facing tools.

New tools:

- **`photoshop_generate`** — the generative fill this Photoshop does not have.
  Exports the current layer (or selection, or canvas) as a reference image,
  calls SenseNova (`images/edits` with a reference, `images/generations`
  without), then places the answer exactly over the region it came from as a
  smart object. `size: auto` snaps the region to the closest legal API size
  (32-multiples, 512–4096, ratio ≤3:1, at most 6× the area). Options:
  `feather`, `match_texture` (0.5px blur + 1.5% noise, a smart filter),
  `stretch`, `above`, `variants` (1–3), `style`, extra `reference(s)`.
- **`photoshop_prompt`** — the text half: `reverse` reads an image (a file, or
  the open document through the vision model) and writes the five-section
  prompt; `expand` turns a one-line request into a production prompt; `styles`
  searches the **58 built-in styles** (电商主图 18 / 海报 4 / 图片编辑 36, with
  Chinese and English prompts); `presets` lists the six instruction chips.

New operations (group `ai`):

- **`export_region`** — write a layer / selection / document region to PNG or
  JPEG and a sidecar JSON with its document coordinates.
- **`place_at`** — place an image as a smart object exactly into a rectangle,
  with optional edge feathering, texture matching and insertion above a named
  layer inside its group.
- **`select_object`** — Photoshop's Object Selection (box hint) with an
  auto-cutout fallback. Verified on 23.5.0: the returned selection hugged the
  subject's bounds exactly.

New modules: `lib/sensenova.js` (zero-dependency https client, proxy tunnel,
retry, key resolution), `lib/prompts.js` (prompt system texts + size solver),
`lib/styles.js` (the style library, from the SenseNova-Skills catalogue).

`photoshop_status` now reports the SenseNova surface: models, base URL, and
whether an API key is present.

**Key resolution**: the explicit `api_key` argument, then `SENSENOVA_API_KEY`,
then `~/.dsh/.credentials.yaml`. No key is stored by the plugin.

**Costs and limits, stated on the tool itself**: every image is a charge on the
platform (20–60 s), so `variants` defaults to 1 and there is no batch
generation; the model redraws the whole region and will not keep small text
bit-perfect; output is RGB, no alpha.

**Not in this release**: automatic alignment of the generated image
(`estimateAlign` from the CEP bridge was canvas-based and is not ported — a
feathered selection edit can show a rim where the model rescaled content by
1–2%; try `feather: 0` first), and the layer-decomposition tool (the planner
prompt and `parseLayerPlan` are in `lib/prompts.js`, the tool is next).

## 1.6.1

Three defects found by running the plugin for real against real material, rather
than by testing its internals:

- **The skill failed to load.** `source` was an object, and the registry validates
  it as a plain string — the mismatch surfaced as `loaded skill "photoshop" source
  must be a string`, so the skill silently never appeared. It is a string now.
- **`save_as` into a directory that does not exist failed.** Only operations
  declaring `output_dir` had their directory created; `save_as` names a file, so
  its parent was left missing, and Photoshop reports that as *"the Save command's
  parameters are currently invalid"*, which says nothing about a directory. Plans
  now pre-create both shapes, and `test/e2e.mjs` carries a regression test.
- **A dry run misjudged any plan that opens its own document.** Every operation
  after `open` was reported as failing because nothing was open *yet*. Those steps
  now report as `skip` with the reason, and the summary says that only running the
  plan can check them.

Validated against the user's own material, 80 frames across two scenes: every
cutout came out **pixel-identical** to the reference output that already sat
alongside those frames — 37.5 million pixels compared, zero differing — and both
`select-subject` and `remove-background` agree on this illustration style. Outputs
were written to a separate working directory, never into the material tree.

## 1.6.0

- **Dry runs.** `photoshop_apply` accepts `dry_run: true`, which resolves every
  operation against the live state — each `document`, `target` and `into` — and
  reports what it would touch without touching it. It catches the failure that
  actually happens in practice: a layer name that was guessed rather than read
  from `photoshop_inspect`. Verified with the strongest evidence available: the
  document's history state count is identical before and after.
- **`photoshop_status` now reports what this installation cannot do**, so the
  agent knows before it promises the user something. The list is a finding from
  running the commands, not a constant, and says so, naming
  `test/probe-operations.mjs` as how to re-establish it after an upgrade.
- **Contact sheets were investigated and rejected.** `app.makeContactSheet` opens
  the Contact Sheet II dialog whatever options object it is given, and it blocks
  every later call until a human dismisses it. The same is true of playing a
  recorded action, and `app.featureEnabled` turned out to answer `false` for every
  candidate feature name in 0 ms, so it carries no usable signal here. All three
  are recorded in `docs/ROADMAP.md` with their evidence.

The pattern behind all three, worth stating plainly: **a timed-out call does not
stop Photoshop.** The client is killed, the script keeps running, and every later
call is refused until a human clears whatever dialog is up.

## 1.5.0

- **Edge quality can be measured now.** `lib/png.js` decodes a PNG far enough to
  count its alpha structure — fully transparent, fully opaque, and *partly*
  transparent pixels — by inflating the data with Node's zlib and undoing the
  per-scanline filters. The partial count is the width of the soft band along the
  outline, so "the edges look better" is a number rather than an opinion. Still
  zero dependencies.
- **Cutout refinement.** The `select-subject` path now builds a layer mask instead
  of inverting and clearing the selection, because a mask keeps the selection's
  anti-aliasing and can be refined afterwards. `photoshop_cutout` gained
  `contract_px` (shrink the selection to drop the rim of background the subject
  sat on — the stand-in for Photoshop's Matting menu, which is not scriptable
  here) and `mask_blur_px` (blur the mask itself). On the same input,
  `feather_px: 2, contract_px: 1, mask_blur_px: 1` takes the soft band from 1,271
  partial pixels (0.75%) to 12,637 (7.36%).
- **`refine_mask`** — soften a layer mask, through the mask channel. This is the
  only controllable headless edge tool this Photoshop offers: blurring a mask
  works while the mask is the active channel, but `adjustLevels` on a selected
  mask channel fails, so the usual "blur then re-tighten with Levels" step is not
  available.
- Cutout and batch reports now say whether each output has a hard or soft edge,
  and how many partial pixels make it up.

Unavailable on this build, established by execution and therefore **not**
promised: `defringe`, `removeWhiteMatte`, `removeBlackMatte` and
`colorDecontaminate` — the whole Layer > Matting menu plus Select and Mask's
colour decontamination.

## 1.4.0

- **`export_layers`** — write every layer of a document to its own file. Each
  layer is revealed on its own and saved, so the outputs keep the full canvas and
  line up with each other, and every layer's original visibility is restored
  afterwards, including when something fails.
- **`list_actions`** — read the Actions panel: the sets, and the actions in the
  currently targeted one. Photoshop exposes sets by index and one set's actions by
  a reference chained through that index, but the chained form answers with a
  synthesised label rather than the action's real name, so the usable names come
  from the unchained form.
- **Playing an action is deliberately not offered**, and the reason is recorded in
  `docs/ROADMAP.md`. A recorded action can open a dialog, `DialogModes.NO` does
  not suppress it, and a call blocked behind a modal cannot be cancelled from the
  plugin's side — every later call is refused until a human clicks. `list_actions`
  documents this in its own summary, and the `photoshop` skill tells the agent to
  ask the user to run the action instead.
- **The bridge now retries on `RPC_E_SERVERCALL_RETRYLATER` for two minutes.**
  Photoshop refuses COM calls with that while it is busy — mid-filter, with a
  dialog up, or because the user is working in it — and it means "ask again
  shortly", not "failed". The `PHOTOSHOP_BUSY` message now names the real cause
  and the real remedy rather than looking like a plugin defect.
- Operation plans pre-create any directory an operation declares through
  `output_dir`, because ExtendScript's `Folder` does not reliably offer a way to
  create one.
- Plans can report notes now (`export_layers` says what it wrote and where), and
  those notes appear in the report.

## 1.3.0

- **`photoshop_batch`** — apply one operation plan to many files inside a single
  Photoshop session. Each file is opened, run through the plan, saved to the
  batch output directory and closed without saving, so inputs are never written
  to. A failure on one file is recorded and the batch carries on. Plans may not
  contain `open`, `new_document`, `close` or `save_as`, because the batch owns
  those steps; including one is refused with the reason, and `save_as` especially
  so, since it would make every input write to the same path.
- **The `photoshop` skill** — registered with `ctx.skills.register`, so the
  working knowledge (call order, layer addressing, the safety rules, and this
  installation's quirks) is loaded on demand instead of inflating every session's
  prompt. The standing prompt section now just points at it.
- Batch output formats: png (default, the only one that keeps transparency),
  jpeg, psd and tiff. Photoshop normalises some extensions — asking for "jpeg"
  produces ".jpg" — so output names are derived from the extension it actually
  writes, and the save verification accepts either spelling.
- `save_as` and batch auto-save now share one implementation, so both accept the
  same formats and refuse the same things.

## 1.2.0

- **`photoshop_apply`** — run a plan of named operations against the open
  documents: 89 operations across document, layer, adjust, filter, select, paint,
  history and metadata. One Photoshop session per plan, wrapped in a single undo
  step when a document is already open, with the plan validated locally before
  Photoshop is touched and a failure report that names the failing operation,
  what was already applied, and whether one undo reverts all of it.
- **`photoshop_reference`** — return the operation vocabulary on demand, so the
  standing prompt stays small while the model can still learn every operation.
- `photoshop_cutout`'s recipe now also backs `select_subject`, `select_sky` and
  `remove_background` as individual operations.
- `test/e2e.mjs` verifies the whole vocabulary: it asks Photoshop for its compiled
  handler list and asserts it matches the documentation, then applies 102
  operations across seven plans, and runs a fixture check that every fact
  `photoshop_inspect` reports is real.

Findings from this build, all of which shaped the handlers:

- Photoshop's DOM layer methods act on the **selected** layer rather than the
  object they were called on, so every targeted operation selects its target
  first. Targeting a layer therefore makes it active.
- `eval` does not see Photoshop's global host objects inside the script string
  `suspendHistory` evaluates; enum tables are resolved once at load time instead.
- `RGB` exists in both `ChangeMode` and `NewDocumentMode` and they are not
  interchangeable — passing one for the other is a bare "invalid enumeration
  value".
- Fill's `preserve transparency` defaults to **off**: on a new transparent layer,
  preserving transparency fills nothing, which reads as success until a later
  operation reports "the current layer is empty".
- ActionManager cannot create a content or adjustment layer on this build, so
  `add_color_layer` produces the same pixels through the DOM instead of promising
  a live fill layer.
- Releasing a clipping mask has no working command; the layer's own read-write
  `grouped` property does it.
- `applySmartBlur` requires four arguments, and radial blur and smart blur have
  separate, non-interchangeable quality enumerations.
- A failure raised inside `suspendHistory` originally left the plan reported as
  successful with nothing applied; the recorded current operation now
  distinguishes an operation failure from grouping being unavailable.

## 1.1.0

- **`photoshop_inspect`** — read what is on screen before changing it. Reports every
  open document plus one document's size, resolution, colour mode, bit depth,
  colour profile, path, unsaved state, active layer, selection bounds, history
  position and channel/path/guide counts, then the complete layer tree with each
  layer's index path, name path, kind, visibility, opacity, fill opacity, blend
  mode, clipping, mask, vector mask, layer effects, background flag, bounds — and
  text content, size, font and justification for text layers. Read-only.

  Mask and layer-effect presence have no DOM property, so they come from an
  `executeActionGet` lookup keyed by layer id; building the reference from an id
  never changes the active layer, which is what keeps the inspection passive.

- `docs/ROADMAP.md` — the capability inventory and phased plan, grounded in two
  probes run against the installed Photoshop rather than a reference manual:
  - `test/probe-capabilities.mjs` uses ExtendScript reflection to enumerate the
    real API surface (`app` 29/44, `document` 42/26, `layer` 28/70,
    `selection` 5/25) and resolves an ActionManager catalogue. All 186 catalogue
    names resolve, which proves resolution is not a capability signal:
    `selectSubject` resolves and then refuses to execute, while `autoCutout` works.
  - `test/probe-operations.mjs` attempts every candidate operation for real, one
    scratch document each. `test/probe-operations-fix.mjs` re-attempts the
    failures with corrected recipes and confirms 14 more, which established that
    most first-round failures were our recipes rather than Photoshop's limits.

- Recipe findings now encoded in the roadmap: layer masks need `UsrM`=`RvlA`
  (reveal all, no selection) or `RvlS` (reveal selection, which requires one);
  layer styles and masks require an unlocked background layer; `LayerKind` may
  only be set to `TEXT` or `NORMAL`, so adjustment and fill layers must be built
  with ActionManager; `applyCustomFilter` wants a 5×5 kernel.

## 1.0.0

First release.

- `photoshop_status` — read-only report of the local Photoshop installation: version, build, open documents, and whether Select Subject / Remove Background exist in that version.
- `photoshop_cutout` — batch cutout through a single Photoshop session, with `select-subject` and `remove-background` modes, optional transparent-margin trim, feathering, max-side downscale, and per-output alpha verification from the PNG header.
- `photoshop_run_jsx` — run arbitrary ExtendScript and return its value, so Photoshop work without a dedicated tool is still reachable.

Implementation notes:

- Windows-only bridge: Node → `powershell.exe` → `New-Object -ComObject Photoshop.Application` → `DoJavaScript`.
- Zero runtime dependencies; nothing outside Node's standard library is imported.
- Parameters cross into ExtendScript as a JSON object literal (JSON being a subset of JavaScript literals), and results cross back through a UTF-8 file rather than the console.
- `app.displayDialogs` is forced to `DialogModes.NO` for the duration of every script and restored afterwards, so a modal alert can never block automation and the user's preference is left untouched.
- Only documents the plugin opened itself are closed, always without saving; inputs are never written to.
