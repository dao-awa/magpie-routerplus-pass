// Hardcoded RouterPlus Pass model catalog.
//
// Verified against https://app.routerplus.com/pass, /api/models.json, and
// https://api.routerplus.com/v1/models on 2026-12-29.
// Pass currently includes DeepSeek V4.1 Flash 1214 (1M context, text+image
// input, text output, reasoning_effort: none/low/medium/high/xhigh/max).

export const PASS_MODEL_SPECS = Object.freeze([
  Object.freeze({
    id: 'deepseek/deepseek-v4.1-flash-1214',
    name: 'DeepSeek V4.1 Flash 1214',
    context: 1_040_000,
    output: 943_718,
    reasoning: true,
    image: true,
    tool_call: true,
    release_date: '2026-12-14',
    // Pass allowance is metered at DeepSeek's peak list price per /pass FAQ:
    // $0.30 input, $0.006 cached input, $1.20 output per 1M tokens.
    cost: Object.freeze({
      input: 0.3,
      output: 1.2,
      cache: Object.freeze({ read: 0.006, write: 0 }),
    }),
    variants: Object.freeze({
      none: Object.freeze({}),
      low: Object.freeze({}),
      medium: Object.freeze({}),
      high: Object.freeze({}),
      xhigh: Object.freeze({}),
      max: Object.freeze({}),
    }),
    tag: 'Pass',
  }),
])

function toOpenCodeModel(spec) {
  const image = spec.image === true
  const reasoning = spec.reasoning === true
  const toolcall = spec.tool_call !== false
  return {
    name: spec.name,
    limit: {
      context: spec.context,
      output: spec.output,
    },
    tool_call: toolcall,
    attachment: image,
    reasoning,
    temperature: true,
    modalities: {
      input: image ? ['text', 'image'] : ['text'],
      output: ['text'],
    },
    capabilities: {
      temperature: true,
      reasoning,
      attachment: image,
      toolcall,
      input: { text: true, image, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    ...(spec.cost ? { cost: { ...spec.cost, cache: { ...spec.cost.cache } } } : {}),
    ...(spec.release_date ? { release_date: spec.release_date } : {}),
    ...(spec.variants ? { variants: structuredClone(spec.variants) } : {}),
    ...(spec.tag ? { tag: spec.tag } : {}),
  }
}

export const STATIC_PASS_MODELS = Object.freeze(
  Object.fromEntries(PASS_MODEL_SPECS.map((spec) => [spec.id, toOpenCodeModel(spec)])),
)

export function clonePassModels() {
  return structuredClone(STATIC_PASS_MODELS)
}
