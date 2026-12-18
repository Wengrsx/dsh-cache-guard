import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, resolve } from 'node:path'
import { z } from 'zod'

export const name = 'dsh-cache-guard'
export const inject = ['llm']

// cordis calls `Config.validate` on the row's config, so this must be a schema
// object, not a descriptor map.
export const Config = z.object({
  enabled: z.boolean().default(true).describe('Record cache-risk diagnostics.'),
  logFile: z.string().default('cache-guard.jsonl').describe('JSONL path, relative to $DSH_HOME or absolute.'),
  sessionSalt: z.string().default('cache-guard').describe('Salt mixed into prefix fingerprints.'),
  maxLanesPerSession: z
    .number()
    .int()
    .positive()
    .default(32)
    .describe('System-prompt lanes retained per session before the oldest is dropped.'),
  laneTtlMinutes: z
    .number()
    .positive()
    .default(120)
    .describe('Idle minutes after which a session lane set is discarded.'),
  toolDriftFile: z
    .string()
    .default('')
    .describe('Opt-in: JSONL path for tool-schema drift detail. Empty disables it. Store only names, digests and diff windows, never whole schemas.'),
  toolDriftContext: z
    .number()
    .int()
    .min(0)
    .default(80)
    .describe('Characters of context kept around each drift position.'),
  recordSessionId: z
    .boolean()
    .default(true)
    .describe('Include a short session fingerprint so a summary can tell conversations apart. Disable to omit it entirely.'),
})

const SEG_KEYS = ['system', 'tools', 'history']

/**
 * Report where two tool serialisations diverge, without keeping either in full.
 *
 * Only a window around the first and last differing characters is retained, and
 * that window is what a human needs to recognise the change ("description text
 * shifted", "a parameter was added"). Keeping whole schemas would turn a
 * privacy-conscious diagnostic into a prompt archive.
 */
function diffWindow(before, after, context) {
  if (before === after) return undefined
  const limit = Math.min(before.length, after.length)
  let head = 0
  while (head < limit && before[head] === after[head]) head += 1
  let tail = 0
  while (tail < limit - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1

  const from = Math.max(0, head - context)
  const beforeEnd = Math.min(before.length, before.length - tail + context)
  const afterEnd = Math.min(after.length, after.length - tail + context)
  return {
    at: head,
    beforeLen: before.length,
    afterLen: after.length,
    delta: after.length - before.length,
    before: before.slice(from, beforeEnd),
    after: after.slice(from, afterEnd),
    truncatedBefore: before.length - (beforeEnd - from),
  }
}

/**
 * Compare the tool list against the one this process last sent, and return a
 * record for every tool that appeared, vanished, or changed.
 */
function toolDrift(previousEntries, nextEntries, context) {
  const before = new Map(previousEntries.map((entry) => [entry.name, entry]))
  const after = new Map(nextEntries.map((entry) => [entry.name, entry]))
  const drifted = []
  for (const [name, entry] of after) {
    const previous = before.get(name)
    if (previous === undefined) {
      drifted.push({ tool: name, change: 'added', chars: entry.chars })
      continue
    }
    if (previous.text !== entry.text) {
      const diff = diffWindow(previous.text, entry.text, context)
      drifted.push({ tool: name, change: 'modified', chars: entry.chars, ...diff })
    }
  }
  for (const [name, entry] of before) {
    if (!after.has(name)) drifted.push({ tool: name, change: 'removed', chars: entry.chars })
  }
  return drifted
}

function resolveLogFile(config) {
  const file = typeof config.logFile === 'string' && config.logFile.length > 0 ? config.logFile : 'cache-guard.jsonl'
  if (isAbsolute(file)) return file
  // An empty or blank DSH_HOME is not a directory: resolving against it would
  // drop the log into whatever the process happens to have as its cwd.
  const configured = process.env.DSH_HOME
  const home = typeof configured === 'string' && configured.trim().length > 0
    ? configured
    : (process.env.USERPROFILE === undefined ? undefined : resolve(process.env.USERPROFILE, '.dsh'))
      ?? resolve(homedir(), '.dsh')
  return resolve(home, file)
}

/**
 * Append one line. A diagnostics sink must never fail a request: a missing
 * directory or a read-only volume degrades to silence, not to a broken stream.
 */
function appendRecord(file, record, logger) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
  } catch (error) {
    logger?.debug?.(`[cache-guard] log write failed: ${error?.message ?? error}`)
  }
}

/**
 * Key-order-independent JSON so a re-serialization never looks like a cache break.
 *
 * `seen` guards against cyclic tool schemas: a self-referencing object would
 * otherwise recurse until the stack overflows, and that throw would escape into
 * the request pipeline from a listener that must only observe.
 */
function canonicalJson(value, seen = new WeakSet()) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'bigint') return `"${value.toString()}n"`
  if (typeof value === 'symbol' || typeof value === 'function') return ''
  if (typeof value !== 'object') {
    try {
      return JSON.stringify(value) ?? ''
    } catch {
      // Anything the platform refuses to serialize still has a string form, and
      // a fingerprint that degrades is better than a throw on the request path.
      return JSON.stringify(String(value))
    }
  }
  if (seen.has(value)) return '"[circular]"'
  seen.add(value)
  try {
    if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, seen)).join(',')}]`
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], seen)}`).join(',')}}`
  } catch {
    return '"[unserializable]"'
  } finally {
    seen.delete(value)
  }
}

/**
 * Flatten a message body to the text a provider would tokenize. String bodies
 * are accepted directly; array bodies concatenate their text blocks and keep a
 * marker for every non-text block so a changed image or tool block still
 * changes the fingerprint instead of collapsing to an empty string.
 */
function textOf(message) {
  const body = message?.content
  if (typeof body === 'string') return body
  if (!Array.isArray(body)) return body === undefined || body === null ? '' : String(body)
  return body
    .map((block) => {
      if (typeof block === 'string') return block
      if (block?.type === 'text') return String(block.text ?? '')
      // Non-text blocks still occupy tokens, so their whole shape is part of the
      // fingerprint. Hashing only the type would hide a changed image or file.
      return `\u0003${canonicalJson(block)}`
    })
    .join('')
}

/**
 * Canonical form of one message for fingerprinting.
 *
 * `content: 'hi'` and `content: [{ type: 'text', text: 'hi' }]` reach the model
 * as the same tokens, so they must fingerprint identically; otherwise a caller
 * that switches representation looks like a cache break that never happened.
 *
 * `isError` and the assistant's replay state are included because both reach
 * the wire: the DeepSeek adapter serialises `isError` as `is_error`, and turns
 * a reasoning block's signature from `source.replayState` into the `signature`
 * field of the thinking block. Changing either changes the prompt bytes.
 */
function stableStringifyMessage(message) {
  return canonicalJson({
    role: message?.role ?? '',
    text: textOf(message),
    toolCallId: message?.toolCallId,
    toolCalls: message?.toolCalls,
    isError: message?.isError,
    replayState: message?.source?.replayState,
  })
}

function digest(value, config) {
  return createHash('sha256').update(config.sessionSalt).update('\u0000').update(value).digest('hex').slice(0, 32)
}

/** Segments ordered the way the provider assembles the prompt prefix. */
function prefixOf(options, config) {
  const messages = Array.isArray(options.messages) ? options.messages : []
  const leading = messages.length > 0 && messages[0]?.role === 'system' ? messages[0] : undefined
  // The DeepSeek adapter joins both sources with a blank line:
  // `[options.system, historySystem].filter(Boolean).join('\n\n')`. Fingerprint
  // the joined text so an edit to either one — including a change to the
  // leading system message while `options.system` is also present — counts.
  const outerSystem = typeof options.system === 'string' ? options.system : ''
  const innerSystem = leading === undefined ? '' : textOf(leading)
  const systemText = [outerSystem, innerSystem].filter(Boolean).join('\n\n')

  // Tool schemas are serialised in array order, and the harness itself compares
  // them in order (`headerEquals` does an index-wise comparison). Reordering
  // tools therefore changes the prompt bytes and can break the cache, so the
  // order is part of the fingerprint. Only object keys are sorted, by
  // canonicalJson.
  const toolEntries = (Array.isArray(options.tools) ? options.tools : [])
    .map((tool) => ({
      name: typeof tool?.name === 'string' ? tool.name : '',
      text: canonicalJson(tool),
      chars: canonicalJson(tool).length,
    }))

  const toolsText = toolEntries
    .map((entry) => `${entry.name}\u0000${entry.text}`)
    .join('\u0001')

  // History is fingerprinted per message as well as per segment: the segment
  // digest answers "did it change", the message digests answer "was it only
  // appended to", which is the difference between free growth and a rewrite.
  const historyMessages = messages
    .slice(leading === undefined ? 0 : 1)
    .map((message) => {
      const text = stableStringifyMessage(message)
      return { digest: digest(text, config), chars: text.length }
    })

  const historyText = historyMessages.map((message) => message.digest).join('\u0002')

  return {
    system: { digest: digest(systemText, config), chars: systemText.length },
    tools: { digest: digest(toolsText, config), chars: toolsText.length, entries: toolEntries },
    history: {
      digest: digest(historyText, config),
      chars: historyMessages.reduce((total, message) => total + message.chars, 0),
      messages: historyMessages,
    },
    route: `${options?.provider ?? ''}:${options?.model ?? ''}`,
  }
}

function promptCharsOf(prefix) {
  return SEG_KEYS.reduce((total, key) => total + prefix[key].chars, 0)
}

/**
 * How many leading history messages the next request shares with the previous
 * one. A provider reuses a prefix byte-for-byte, so only this common head plus
 * everything above history can hit cache.
 */
function commonPrefixMessages(previous, next) {
  const limit = Math.min(previous.messages.length, next.messages.length)
  let shared = 0
  while (shared < limit && previous.messages[shared].digest === next.messages[shared].digest) shared += 1
  return shared
}

/**
 * Classify the delta between two prompts of the same lane.
 *
 * `reuseChars` is what can still hit cache, `invalidChars` is what cannot. The
 * split matters: appending to history keeps the whole earlier prefix, while
 * editing one character of the system prompt throws all of it away.
 */
function compare(previous, next) {
  if (SEG_KEYS.every((key) => previous[key].digest === next[key].digest)
    && previous.route === next.route) {
    return { kind: 'same', divergeAt: null, changed: null, reuseChars: promptCharsOf(next), invalidChars: 0, newChars: 0 }
  }

  // A different provider/model has no cached copy of this prefix even when the
  // bytes are identical, so the whole prompt is a cold read on the new route.
  if (previous.route !== next.route) {
    return { kind: 'model', divergeAt: -1, changed: 'model', reuseChars: 0, invalidChars: promptCharsOf(next), newChars: 0 }
  }

  // A rewritten system prompt invalidates every token after it, tools included.
  if (previous.system.digest !== next.system.digest) {
    return { kind: 'system', divergeAt: 0, changed: 'system', reuseChars: 0, invalidChars: promptCharsOf(next), newChars: 0 }
  }

  if (previous.tools.digest !== next.tools.digest) {
    return {
      kind: 'tools',
      divergeAt: 1,
      changed: 'tools',
      reuseChars: next.system.chars,
      invalidChars: next.tools.chars + next.history.chars,
      newChars: 0,
    }
  }

  const shared = commonPrefixMessages(previous.history, next.history)
  const sharedChars = next.history.messages.slice(0, shared).reduce((total, message) => total + message.chars, 0)
  const reuseChars = next.system.chars + next.tools.chars + sharedChars
  // An append keeps the previous history whole and adds to its tail. Anything
  // else — an edited, inserted, or dropped message — breaks the prefix at that
  // point, so no ratio-based leniency applies: partial survival is a rewrite.
  const appended = shared === previous.history.messages.length
    && next.history.messages.length > shared
  if (appended) {
    // The new messages were never in any cache, so their tokens are spent but
    // not wasted: only a prefix that should have hit and did not is damage.
    return {
      kind: 'append',
      divergeAt: 2,
      changed: 'history',
      reuseChars,
      invalidChars: 0,
      newChars: promptCharsOf(next) - reuseChars,
    }
  }
  return {
    kind: 'rewrite',
    divergeAt: 2,
    changed: 'history',
    reuseChars,
    invalidChars: promptCharsOf(next) - reuseChars,
    newChars: 0,
  }
}

function usageOf(chunk) {
  if (chunk?.type === 'usage') return chunk.usage ?? chunk
  if (chunk?.type === 'finish') return chunk.usage ?? undefined
  return undefined
}

/**
 * DeepSeek reports the three input counters as disjoint parts of one prompt:
 * `inputTokens` counts only the uncached remainder, and `totalTokens` equals
 * `inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens` on observed
 * traffic. So the sum of all three input counters is the whole prompt, and
 * dividing prompt characters by it gives this request's own
 * characters-per-token ratio.
 */
function metricsOf(usage, promptChars) {
  const read = Number(usage?.cacheReadTokens ?? 0)
  const uncached = Number(usage?.inputTokens ?? 0)
  const write = Number(usage?.cacheWriteTokens ?? 0)
  // A negative or NaN counter means the usage block is not describing a real
  // prompt. Deriving a ratio from it would report a hit rate above 100% or NaN.
  const valid = Number.isFinite(read) && Number.isFinite(uncached) && Number.isFinite(write)
    && read >= 0 && uncached >= 0 && write >= 0
  const billedInput = valid ? read + uncached + write : 0
  // A provider that served real tokens but did not report a cache counter is a
  // different story from a genuine miss: load-balanced free tiers route some
  // requests to instances without cache accounting, and reading that as 0% hit
  // rate would blame a healthy prefix. A present-but-null counter (or one set
  // to undefined) means the same thing as an absent field — the provider did
  // not fill it in — so validity is judged by the value, not by `in`.
  const hasCounter = usage != null && usage.cacheReadTokens != null
  const cacheDataMissing = valid
    && !hasCounter
    && uncached > 0
  // A real tokenizer lands near 1-10 characters per token. Anything outside
  // that band means the counters and the prompt do not describe each other
  // (a truncated stream, a proxied provider), so the ratio is not usable.
  const measured = billedInput > 0 && promptChars > 0 ? promptChars / billedInput : undefined
  const charsPerToken = measured !== undefined && measured >= 1 && measured <= 10 ? measured : undefined
  return {
    hitRate: billedInput > 0 ? read / billedInput : undefined,
    uncachedInputTokens: billedInput > 0 ? uncached : undefined,
    charsPerToken,
    cacheDataMissing,
  }
}

/** Characters to tokens is a division by the ratio, never a multiplication. */
function tokensFor(chars, charsPerToken) {
  if (typeof chars !== 'number' || charsPerToken === undefined) return undefined
  return Math.round(chars / charsPerToken)
}

/** Key one baseline lane: the same system text on the same provider route. */
function laneKeyOf(prefix) {
  // A prefix cache belongs to one provider route: identical bytes sent to a
  // different provider/model have no cached copy to hit. Keeping route in the
  // key preserves each route's own baseline, so switching away and back does
  // not lose the old comparison point.
  return `${prefix.system.digest}\u0000${prefix.route}`
}

/**
 * Pick what to compare against.
 *
 * Lanes are keyed by system fingerprint and provider route, because a rewritten
 * system prompt or a provider/model switch invalidates the whole prefix and must
 * be reported as such. Within one session the agent may also interleave small
 * side requests (titles, summaries) carrying a different system prompt; those
 * must not be blamed on the agent's prefix. An unknown lane is therefore
 * compared against:
 *
 * - first, a lane with the same system fingerprint whose history is a prefix
 *   of the new one: that is a provider/model switch, possibly with appended
 *   history, and `compare` reports it as `model`;
 * - otherwise, a lane with identical history: that is a system rewrite and
 *   `compare` reports it as `system`;
 * - otherwise there is no trustworthy baseline and the answer is `first`.
 */
function laneFor(lanes, sessionKey, prefix, config, now) {
  const bySession = lanes.get(sessionKey) ?? new Map()
  lanes.set(sessionKey, bySession)

  const exact = bySession.get(laneKeyOf(prefix))
  if (exact !== undefined) return { previous: exact.prefix }

  let sameSystem
  for (const candidate of bySession.values()) {
    if (candidate.prefix.system.digest !== prefix.system.digest) continue
    const shared = commonPrefixMessages(candidate.prefix.history, prefix.history)
    // The candidate's whole history must survive at its head; a same-system
    // lane whose history diverged is a different conversation state, not a
    // baseline for this request.
    if (shared !== candidate.prefix.history.messages.length) continue
    if (sameSystem === undefined || shared > sameSystem.shared) sameSystem = { shared, prefix: candidate.prefix }
  }
  if (sameSystem !== undefined) return { previous: sameSystem.prefix }

  let nearest
  for (const candidate of bySession.values()) {
    const overlap = commonPrefixMessages(candidate.prefix.history, prefix.history)
    const overlapChars = prefix.history.messages.slice(0, overlap).reduce((total, message) => total + message.chars, 0)
    if (nearest === undefined || overlapChars > nearest.overlapChars) {
      nearest = { overlapChars, prefix: candidate.prefix, historyDigest: candidate.prefix.history.digest }
    }
  }
  // A fallback baseline is only trustworthy when the whole history matches: then
  // the only difference is the system prompt, which is exactly a `system` break.
  // A merely similar history means the previous prompt for this system text was
  // evicted, so there is no baseline and the honest answer is `first`.
  const usable = nearest !== undefined
    && nearest.overlapChars > 0
    && nearest.historyDigest === prefix.history.digest
  return { previous: usable ? nearest.prefix : undefined }
}

/**
 * Remember one lane and keep the session's map bounded. Every distinct system
 * prompt (and provider route) starts a lane, so an agent that varies its system
 * text would otherwise grow this map without limit in a long-lived session.
 */
function rememberLane(bySession, prefix, config, now) {
  const key = laneKeyOf(prefix)
  bySession.set(key, { prefix, at: now })
  if (bySession.size <= config.maxLanesPerSession) return
  let oldestKey
  let oldestAt = Infinity
  for (const [entryKey, lane] of bySession) {
    if (lane.at < oldestAt) {
      oldestAt = lane.at
      oldestKey = entryKey
    }
  }
  if (oldestKey !== undefined && oldestKey !== key) bySession.delete(oldestKey)
}

/**
 * Drop session lane sets that have gone idle. A session may outlive its
 * `session/disposed` announcement (a process can serve sessions that were never
 * announced), so idle expiry is what keeps this map bounded.
 * Scanning every session on every request would cost more than it saves, so the
 * sweep runs at most once per TTL.
 */
function sweepIdle(lanes, config, now, state) {
  if (now - state.lastSweep < config.laneTtlMinutes * 60_000) return
  state.lastSweep = now
  const ttl = config.laneTtlMinutes * 60_000
  for (const [sessionKey, bySession] of lanes) {
    let newest = 0
    for (const lane of bySession.values()) {
      if (lane.at > newest) newest = lane.at
    }
    if (newest === 0 || now - newest > ttl) lanes.delete(sessionKey)
  }
}

/**
 * Compute everything the log line needs, or throw. The caller treats any throw
 * as "skip diagnosis for this request" rather than letting it reach the caller
 * of `llm/stream`.
 */
function observe(options, sessionKey, lanes, sweep, settings, now, toolState) {
  const prefix = prefixOf(options, settings)
  sweepIdle(lanes, settings, now, sweep)
  const resolved = laneFor(lanes, sessionKey, prefix, settings, now)
  // No comparable baseline in this process does not mean the provider lost the
  // cache: its prefix cache outlives our memory. Report the delta as unknown
  // instead of billing the whole prompt as waste.
  const delta = resolved.previous === undefined
    ? { kind: 'first', divergeAt: null, changed: null, reuseChars: null, invalidChars: null, newChars: null }
    : compare(resolved.previous, prefix)

  // Tool drift is tracked process-wide, not per session: the schema list comes
  // from the harness, so a change there breaks every session's prefix at once.
  //
  // An empty tool list is not a baseline. Side requests (titles, summaries,
  // health probes) are sent without the agent's tools, and treating that as
  // "every tool was removed" both pollutes the drift log and resets the
  // comparison point, so the next real request looks like a fresh addition.
  // The exception is a process that has never seen tools at all: there the empty
  // list is the true state and recording it costs nothing.
  const nextEntries = prefix.tools.entries
  const hasSeenTools = toolState?.entries !== undefined && toolState.entries.length > 0
  const isEmptyTools = nextEntries.length === 0
  let drift
  if (toolState !== undefined && hasSeenTools && isEmptyTools) {
    drift = [{ tool: null, change: 'side-request-without-tools', chars: 0 }]
  } else {
    if (toolState !== undefined && toolState.entries !== undefined) {
      drift = toolDrift(toolState.entries, nextEntries, settings.toolDriftContext)
    }
    if (toolState !== undefined) toolState.entries = nextEntries
  }

  const promptChars = promptCharsOf(prefix)
  const record = {
    at: new Date().toISOString(),
    provider: options?.provider,
    model: options?.model,
    reasoningEffort: options?.reasoningEffort,
    // Without a session marker a later summary string-chains unrelated
    // conversations, reads one conversation's smaller history as a rewrite of
    // another's larger one, and reports appends that never happened. The value
    // is a salted fingerprint, not the session id itself.
    session: settings.recordSessionId ? digest(`session:${sessionKey}`, settings).slice(0, 8) : undefined,
    kind: delta.kind,
    divergeAt: delta.divergeAt,
    changed: delta.changed,
    reuseChars: delta.reuseChars,
    invalidChars: delta.invalidChars,
    newChars: delta.newChars,
    chars: Object.fromEntries(SEG_KEYS.map((key) => [key, prefix[key].chars])),
    promptChars,
    usage: undefined,
    hitRate: undefined,
    uncachedInputTokens: undefined,
    estInvalidTokens: undefined,
    estNewTokens: undefined,
  }
  return { prefix, delta, promptChars, record, drift }
}

export function apply(ctx, config) {
  // Normalize through the schema so a caller that omits a field still gets its
  // default. `rememberLane` compares against `maxLanesPerSession`, and an
  // undefined bound would evict a lane on every request.
  const settings = Config.parse(config ?? {})
  if (!settings.enabled) return
  const lanes = new Map()
  const sweep = { lastSweep: 0 }
  const logFile = resolveLogFile(settings)
  const toolState = { entries: undefined }
  const driftFile = settings.toolDriftFile.length > 0 ? resolveLogFile({ logFile: settings.toolDriftFile }) : undefined

  // ctx.effect returns the disposer; returning it from apply is what makes the
  // registration actually live on the plugin's fiber.
  return ctx.effect(() => {
    const disposeStream = ctx.on('llm/stream', (options, next) => {
      const now = Date.now()
      const sessionKey = String(options?.sessionId ?? 'anonymous')
      // Diagnosis is strictly best-effort: any failure here must degrade to a
      // plain passthrough. A diagnostics listener that throws would break the
      // very request it was meant to observe.
      let observation
      try {
        observation = observe(options, sessionKey, lanes, sweep, settings, now, toolState)
      } catch (error) {
        ctx.logger?.debug?.(`[cache-guard] observe failed: ${error?.message ?? error}`)
        return next()
      }
      if (observation === undefined) return next()

      const { prefix, delta, promptChars, record, drift } = observation
      // Tool drift is written beside the main log, and only when opted in. It
      // carries short diff windows, never a whole schema.
      if (driftFile !== undefined && Array.isArray(drift) && drift.length > 0) {
        appendRecord(driftFile, {
          at: record.at,
          provider: record.provider,
          model: record.model,
          kind: record.kind,
          toolsChars: record.chars.tools,
          drift,
        }, ctx.logger)
      }
      const stream = next()
      // Observation only: wrap the async iterable and forward every chunk untouched.
      return (async function* observed() {
        try {
          for await (const chunk of stream) {
            const usage = usageOf(chunk)
            if (usage !== undefined) {
              record.usage = usage
              const metrics = metricsOf(usage, promptChars)
              record.hitRate = metrics.hitRate
              record.uncachedInputTokens = metrics.uncachedInputTokens
              record.cacheDataMissing = metrics.cacheDataMissing
              record.estInvalidTokens = tokensFor(delta.invalidChars, metrics.charsPerToken)
              record.estNewTokens = tokensFor(delta.newChars, metrics.charsPerToken)
            }
            yield chunk
          }
        } finally {
          // Bookkeeping must not turn a completed stream into a failed one, so
          // every step here is individually guarded.
          try {
            // The session may have ended while this stream was still running, in
            // which case its lane map is already gone and there is nothing to
            // remember. Re-creating it would leak a map nothing clears.
            const bySession = lanes.get(sessionKey)
            if (bySession !== undefined) rememberLane(bySession, prefix, settings, Date.now())
            appendRecord(logFile, record, ctx.logger)
            const hit = record.hitRate === undefined ? 'n/a' : `${(record.hitRate * 100).toFixed(1)}%`
            const wasted = record.estInvalidTokens === undefined ? 'n/a' : `${record.estInvalidTokens}tok`
            ctx.logger?.debug?.(
              `[cache-guard] ${record.model ?? '?'} divergeAt=${record.divergeAt ?? 'none'} `
              + `kind=${record.kind} hit=${hit} wasted=${wasted} promptChars=${record.promptChars}`,
            )
          } catch (error) {
            ctx.logger?.debug?.(`[cache-guard] finalize failed: ${error?.message ?? error}`)
          }
        }
      })()
    })

    // The host announces session teardown as `session/disposed` (dsh-session's
    // emitDisposed). `session/end` was never emitted by any harness package, so
    // listening to it left lane state alive until TTL expiry.
    const dropSession = (session) => {
      lanes.delete(String(session?.id ?? 'anonymous'))
    }
    const disposeSession = ctx.on('session/disposed', dropSession)
    const disposeLegacySession = ctx.on('session/end', dropSession)

    return () => {
      disposeStream?.()
      disposeSession?.()
      disposeLegacySession?.()
    }
  })
}
