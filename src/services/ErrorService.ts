import { createHash } from 'crypto'
import Rollbar from 'rollbar'

import { isProdEnv } from '../utils/governanceEnvs'
import logger from '../utils/logger'
import { PERSONAL_KEY_NAME, SECRET_KEY_NAME, redactSecrets } from '../utils/redactSecrets'

const FILTERED_ERRORS = ['FETCH_ERROR', 'ACTION_REJECTED']

// Per process, and the only limit in effect: rollbar's server build drops any `maxItems` setting.
const ITEMS_PER_MINUTE = 10

// reportOncePerWindow sends a message to Rollbar this often at most, per process.
export const REPORT_WINDOW_MS = 60 * 60 * 1000
// Messages are code constants, so there are only a few. The cap is for a caller that builds one from data.
const MAX_THROTTLED_MESSAGES = 200

// Per process: when each message last went to Rollbar, and how many reports of it were only logged since.
const throttledReports = new Map<string, { sentAt: number; skipped: number }>()

// Reports held back because the map was full, which no entry can count. The next report that is sent says so.
let untrackedReports = 0

// For tests, which report the same message many times in one process.
export function resetThrottledReports() {
  throttledReports.clear()
  untrackedReports = 0
}

// Whether a report made now goes to Rollbar, and how many were held back since the last one that did.
function takeThrottledSlot(message: string, now: number): { send: boolean; skipped: number } {
  const previous = throttledReports.get(message)
  if (previous && now - previous.sentAt < REPORT_WINDOW_MS) {
    previous.skipped += 1
    return { send: false, skipped: previous.skipped }
  }
  if (!previous && throttledReports.size >= MAX_THROTTLED_MESSAGES) {
    for (const [key, { sentAt }] of throttledReports) {
      if (now - sentAt >= REPORT_WINDOW_MS) {
        throttledReports.delete(key)
      }
    }
    // Still full of messages inside their window: send none of the new ones rather than grow without bound.
    if (throttledReports.size >= MAX_THROTTLED_MESSAGES) {
      untrackedReports += 1
      return { send: false, skipped: 0 }
    }
  }
  throttledReports.set(message, { sentAt: now, skipped: 0 })
  return { send: true, skipped: previous?.skipped ?? 0 }
}

// How deep serialization goes, through causes and nested extra info alike: enough for an error wrapped a few
// times over. One budget for both is what also stops anything cyclic, even an error nested in its own cause.
const MAX_DEPTH = 5

// Texts are cut to this before they are redacted and sent. A stack or an error body is far shorter; what is
// longer is data (calldata, an HTML page, whatever a client of the public report endpoint sends), and scanning
// it costs time on the request path.
export const MAX_TEXT_LENGTH = 10_000

// Bounded before it is redacted, so redaction never runs over more than this. It runs a little past the cut and
// the result is cut again: a key or an address the cut lands in is still whole when it is matched, and none of
// those is anywhere near as long as the margin.
const REDACTION_MARGIN = 1_000

function redactText(text: string): string {
  if (text.length <= MAX_TEXT_LENGTH) {
    return redactSecrets(text)
  }
  const kept = redactSecrets(text.slice(0, MAX_TEXT_LENGTH + REDACTION_MARGIN)).slice(0, MAX_TEXT_LENGTH)
  return `${kept}… [${text.length - MAX_TEXT_LENGTH} more characters]`
}

// The payload rollbar sends wraps the extra info a few levels down, so its redaction goes a little deeper.
const MAX_PAYLOAD_DEPTH = 10

// An AggregateError, like the cause of undici's "fetch failed", holds one error per address it tried.
const MAX_AGGREGATED_ERRORS = 5

// Kept besides the name, message and stack: what tells one failure from another. Nothing that carries a URL,
// headers or a request body, since a Discord error's url can hold a webhook token.
const ERROR_DETAILS = ['code', 'errno', 'syscall', 'status', 'statusCode', 'method', 'waitSeconds'] as const

export type SerializedError = {
  name: string
  message: string
  stack?: string
  cause?: unknown
  errors?: unknown[]
} & Partial<Record<typeof ERROR_DETAILS[number], unknown>>

type LinkedErrors = { cause?: unknown; nested?: unknown; errors?: unknown }

type TraceLike = { exception?: { message?: unknown; description?: unknown } }
type PayloadBody = { message?: { body?: unknown }; trace?: TraceLike; trace_chain?: TraceLike[] }
type PayloadNotifier = { diagnostic?: { raw_error?: { message?: unknown; stack?: unknown } } }

function messageOf(value: unknown): string {
  if (value instanceof Error) {
    return value.message
  }
  const message = (value as { message?: unknown } | null)?.message
  return typeof message === 'string' ? message : String(value)
}

/**
 * Makes a value safe to send and to log: Errors serialized, strings cut to MAX_TEXT_LENGTH and redacted (keys,
 * and email addresses), values under secret-looking keys (authorization, api_key…) or personal ones (email,
 * recipients, phone…) blanked, bigints (common in ethers values) turned into strings, objects with a `toJSON`
 * (dates, URLs, buffers) taken in their JSON form, and anything past `maxDepth` cut, so the JSON logger can never
 * throw on it.
 *
 * The personal-data part is a backstop for those keys and for email-shaped text, not a guarantee: a call site
 * that passes a whole proposal or a comment still sends what people wrote in it. Reports should carry ids.
 */
function serializeValue(value: unknown, depth = 0, maxDepth = MAX_DEPTH): unknown {
  if (typeof value === 'string') {
    return redactText(value)
  }
  if (typeof value === 'bigint') {
    return value.toString()
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (depth >= maxDepth) {
    return value instanceof Error ? `${value.name}: ${redactText(String(value.message))}` : '[Truncated]'
  }
  if (value instanceof Error) {
    return serializeError(value, depth)
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeValue(item, depth + 1, maxDepth))
  }
  const { toJSON } = value as { toJSON?: unknown }
  if (typeof toJSON === 'function') {
    try {
      return serializeValue(toJSON.call(value), depth + 1, maxDepth)
    } catch {
      return '[Unserializable]'
    }
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, serializeField(key, item, depth + 1, maxDepth)])
  )
}

// A value in the light of the key it sits under: blanked when the key names a secret or personal data.
function serializeField(key: string, value: unknown, depth = 0, maxDepth = MAX_DEPTH): unknown {
  if ((SECRET_KEY_NAME.test(key) || PERSONAL_KEY_NAME.test(key)) && value !== undefined && value !== null) {
    return '<redacted>'
  }
  return serializeValue(value, depth, maxDepth)
}

/**
 * An Error's own properties are not enumerable, so it reaches Rollbar's custom data, and the JSON logs, as `{}`.
 * Errors quote the URLs they called, so keys are redacted.
 */
export function serializeError(error: Error, depth = 0): SerializedError {
  const { cause, errors } = error as Error & LinkedErrors
  const serialized: SerializedError = { name: error.name, message: redactText(String(error.message ?? '')) }
  if (error.stack) {
    serialized.stack = redactText(error.stack)
  }
  for (const detail of ERROR_DETAILS) {
    const value = (error as unknown as Record<string, unknown>)[detail]
    if (value !== undefined) {
      serialized[detail] = serializeValue(value, depth + 1)
    }
  }
  if (cause !== undefined) {
    serialized.cause = serializeValue(cause, depth + 1)
  }
  if (Array.isArray(errors) && errors.length > 0) {
    serialized.errors = errors.slice(0, MAX_AGGREGATED_ERRORS).map((inner) => serializeValue(inner, depth + 1))
  }
  return serialized
}

/**
 * The copy of an error that rollbar parses, with keys redacted from its message and stack. rollbar follows
 * `nested || cause` with no limit or check, so a chain that loops back on itself would never end: the copy stops
 * at MAX_DEPTH and at the first error it has already seen.
 */
export function toReportableError(error: Error, depth = 0, seen = new Set<unknown>()): Error {
  seen.add(error)
  const copy = new Error(redactText(String(error.message ?? ''))) as Error & LinkedErrors
  copy.name = error.name
  copy.stack = error.stack ? redactText(error.stack) : `${copy.name}: ${copy.message}`
  const { cause, nested, errors } = error as Error & LinkedErrors
  const next = nested || cause
  if (next instanceof Error && depth < MAX_DEPTH && !seen.has(next)) {
    copy.cause = toReportableError(next, depth + 1, seen)
  }
  // rollbar takes the first one's message when the error's own is empty, as undici's AggregateError's is.
  if (Array.isArray(errors) && errors.length > 0) {
    copy.errors = errors.slice(0, MAX_AGGREGATED_ERRORS).map((inner) => ({ message: redactText(messageOf(inner)) }))
  }
  return copy
}

// An Error passed in place of the message is kept as `error`, unless the extra info already has one.
function serializeExtraInfo(errorOrMessage: unknown, extraInfo?: Record<string, unknown>) {
  const entries = Object.entries(extraInfo || {})
  if (errorOrMessage instanceof Error && !extraInfo?.error) {
    entries.unshift(['error', errorOrMessage])
  }
  if (entries.length === 0) {
    return extraInfo
  }
  return Object.fromEntries(entries.map(([key, value]) => [key, serializeField(key, value)]))
}

// Some callers hand over a caught error where a message is expected, despite the type.
function toMessage(errorOrMessage: unknown): string {
  if (typeof errorOrMessage === 'string') {
    return redactText(errorOrMessage)
  }
  if (errorOrMessage instanceof Error) {
    return redactText(errorOrMessage.message || errorOrMessage.name)
  }
  return redactText(String(errorOrMessage))
}

function findError(errorOrMessage: unknown, extraInfo?: Record<string, unknown>): Error | undefined {
  if (errorOrMessage instanceof Error) {
    return errorOrMessage
  }
  if (extraInfo?.error instanceof Error) {
    return extraInfo.error
  }
  return Object.values(extraInfo || {}).find((value): value is Error => value instanceof Error)
}

// A message item carries its text in body.message.body, never in body.message itself. A trace carries the
// error's own message and, as its description, the message it was reported with.
function getItemTexts(item: Rollbar.Dictionary): string[] {
  const body = item.body as PayloadBody | undefined
  if (!body) {
    return []
  }
  const traces = [...(body.trace_chain || []), ...(body.trace ? [body.trace] : [])]
  return [
    body.message?.body,
    ...traces.flatMap((trace) => [trace?.exception?.message, trace?.exception?.description]),
  ].filter((text): text is string => typeof text === 'string')
}

// Payloads redactPayload could neither redact nor replace. checkIgnore runs right after it, on the same object.
const unredactablePayloads = new WeakSet<object>()

// rollbar stops calling a checkIgnore that throws, so this never throws: what it cannot read, it drops.
export function shouldIgnoreItem(item: Rollbar.Dictionary): boolean {
  try {
    if (unredactablePayloads.has(item)) {
      return true
    }
    return getItemTexts(item).some((text) => FILTERED_ERRORS.some((filtered) => text.includes(filtered)))
  } catch {
    return true
  }
}

function redactFields<T extends Record<string, unknown>>(target: T | undefined, fields: (keyof T)[]) {
  for (const field of fields) {
    const value = target?.[field]
    if (target && typeof value === 'string') {
      target[field] = redactText(value) as T[keyof T]
    }
  }
}

/**
 * Runs on every payload just before it is sent, including what rollbar captures by itself (uncaught exceptions
 * and unhandled rejections), which never goes through report(). It has to be this late: rollbar copies the raw
 * error's message and stack into notifier.diagnostic after its `transform` hook has run.
 */
export function redactPayload(payload: Rollbar.Dictionary) {
  try {
    const body = payload.body as PayloadBody | undefined
    redactFields(body?.message, ['body'])
    for (const trace of [...(body?.trace_chain || []), ...(body?.trace ? [body.trace] : [])]) {
      redactFields(trace?.exception, ['message', 'description'])
    }
    redactFields((payload.notifier as PayloadNotifier | undefined)?.diagnostic?.raw_error, ['message', 'stack'])
    // A rejection reason that is a plain object goes into custom, which rollbar also copies to the top of the
    // payload, or into request when it has request-like keys.
    const custom = payload.custom as Record<string, unknown> | undefined
    for (const key of Object.keys(custom || {})) {
      if (key in payload) {
        payload[key] = serializeField(key, payload[key], 0, MAX_PAYLOAD_DEPTH)
      }
    }
    if (custom) {
      payload.custom = serializeValue(custom, 0, MAX_PAYLOAD_DEPTH)
    }
    if (payload.request) {
      payload.request = serializeValue(payload.request, 0, MAX_PAYLOAD_DEPTH)
    }
  } catch (error) {
    // rollbar stops calling a callback that throws, so this must not throw. What could not be redacted is not sent:
    // it is replaced, or if even that fails, dropped by checkIgnore.
    try {
      Object.defineProperty(payload, 'body', {
        value: { message: { body: `An error report was replaced because it could not be redacted: ${error}` } },
        writable: true,
        enumerable: true,
        configurable: true,
      })
      delete payload.custom
      delete payload.request
      delete (payload.notifier as PayloadNotifier | undefined)?.diagnostic?.raw_error
    } catch {
      unredactablePayloads.add(payload)
    }
  }
}

export function getRollbarConfig(accessToken: string, codeVersion?: string): Rollbar.Configuration {
  return {
    accessToken,
    captureUncaught: true,
    captureUnhandledRejections: true,
    environment: 'production',
    codeVersion: codeVersion || undefined,
    itemsPerMinute: ITEMS_PER_MINUTE,
    captureIp: 'anonymize',
    ignoreDuplicateErrors: true,
    checkIgnore: (_isUncaught: boolean, _args: Rollbar.LogArgument[], item: Rollbar.Dictionary) =>
      shouldIgnoreItem(item),
    onSendCallback: (_isUncaught: boolean, _args: Rollbar.LogArgument[], payload: Rollbar.Dictionary) =>
      redactPayload(payload),
  }
}

/**
 * Rollbar groups an item with a stack trace by its frames. Errors thrown by async library code, like
 * "fetch failed", carry only the library's frames, so every caller would land in one item. Grouping by the
 * reported message keeps one item per report, as before. Rollbar fingerprints a message item by the SHA1 of its
 * text, so a message with nothing data-like in it gets the same fingerprint either way.
 */
export function getFingerprint(message: string): string {
  return createHash('sha1').update(message).digest('hex')
}

export class ErrorService {
  private static client: Rollbar | null

  private static getClient() {
    if (!this.client) {
      const { DAO_ROLLBAR_TOKEN, COMMIT_HASH } = require('../constants')
      this.client = new Rollbar(getRollbarConfig(DAO_ROLLBAR_TOKEN, COMMIT_HASH))
    }
    return this.client
  }

  // Reports are made from inside callers' catch blocks, so reporting must never throw itself.
  public static report(errorOrMessage: string | Error, extraInfo?: Record<string, unknown>) {
    this.handle(errorOrMessage, extraInfo, true)
  }

  /**
   * For failures of a third party on a request path, where an outage fails every request: the message goes to
   * Rollbar at most once per REPORT_WINDOW_MS per process, and every report is logged. The one that is sent says
   * how many were only logged since the previous one, so a single item still shows how widespread the failure is.
   */
  public static reportOncePerWindow(message: string, extraInfo?: Record<string, unknown>) {
    let slot = { send: true, skipped: 0 }
    try {
      slot = takeThrottledSlot(String(message), Date.now())
    } catch {
      // Reporting must never throw; when in doubt, report.
    }
    let sentExtraInfo = extraInfo
    if (slot.send && slot.skipped > 0) {
      sentExtraInfo = { ...sentExtraInfo, skippedSinceLastReport: slot.skipped }
    }
    if (slot.send && untrackedReports > 0) {
      sentExtraInfo = { ...sentExtraInfo, untrackedReportsSkipped: untrackedReports }
      untrackedReports = 0
    }
    this.handle(message, sentExtraInfo, slot.send)
  }

  private static handle(errorOrMessage: string | Error, extraInfo: Record<string, unknown> | undefined, send: boolean) {
    let message = 'Unserializable error report'
    let serializedExtraInfo: Record<string, unknown> | undefined
    try {
      message = toMessage(errorOrMessage)
      serializedExtraInfo = serializeExtraInfo(errorOrMessage, extraInfo)
    } catch (error) {
      serializedExtraInfo = { unserializable: `${error}` }
    }
    if (send && isProdEnv()) {
      try {
        this.sendToRollbar(message, findError(errorOrMessage, extraInfo), serializedExtraInfo)
      } catch (error) {
        console.error('Unable to report to Rollbar', `${error}`)
      }
    }
    try {
      logger.error(message, serializedExtraInfo)
    } catch (error) {
      console.error(message, `(could not log its details: ${error})`)
    }
  }

  private static sendToRollbar(message: string, error: Error | undefined, extraInfo?: Record<string, unknown>) {
    if (!require('../constants').DAO_ROLLBAR_TOKEN) {
      logger.error('Rollbar server access token not found')
      return
    }
    if (error) {
      // Sent as an Error so Rollbar gets the stack trace and the cause chain. rollbar copies the title and
      // fingerprint from the custom data to the top of the payload.
      this.getClient().error(message, toReportableError(error), {
        extraInfo,
        title: message,
        fingerprint: getFingerprint(message),
      })
    } else {
      this.getClient().error(message, { extraInfo })
    }
  }
}
