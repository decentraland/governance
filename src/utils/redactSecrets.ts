// Names that only ever hold a secret. A bare "token" is left out: here it is usually a token symbol, like MANA.
const SECRET_NAMES = String.raw`api[_-]?key|apikey|secret|password|passwd|authorization|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key`

// Any prefix is allowed, so camelCase names like clientSecret or alchemyApiKey match as well as client_secret or
// x-api-key. Flags like isSecret or showPassword match too: their value is blanked, which loses nothing secret.
const SECRET_NAME = String.raw`[\w.-]*?(?:${SECRET_NAMES})`

/** An object key, like a header name, whose value is a secret whatever it looks like. */
export const SECRET_KEY_NAME = new RegExp(String.raw`^${SECRET_NAME}$`, 'i')

const SECRET_JSON_FIELD = new RegExp(String.raw`("${SECRET_NAME}"\s*:\s*")[^"]*`, 'gi')

// Names whose value says who a person is or how to reach them. Like secret names, any prefix is allowed, so
// userEmail, contact_email and to_recipients match. So do hasEmail, sendEmail, microphone and telephone: their
// value is blanked, which loses nothing personal. Wallet addresses are not here: they are public, on-chain
// identifiers, and most reports need one to be of any use.
const PERSONAL_NAMES = String.raw`e[_-]?mails?|e[_-]?mail[_-]?address(?:es)?|recipients?|phone(?:[_-]?numbers?)?`

/** An object key whose value is personal data whatever it looks like. */
export const PERSONAL_KEY_NAME = new RegExp(String.raw`^[\w.-]*?(?:${PERSONAL_NAMES})$`, 'i')

// Anything shaped like an email address, wherever it sits in a text, with its "@" as it is or URL-encoded. The
// last label must be letters, so a version like package@1.2.3 is not one. A URL's credentials are gone by the
// time this runs.
// This runs over text that callers of a public endpoint choose, so it must stay linear: a match can only start
// where a run of address characters starts, and every part is bounded. Without that, a long run with no "@" in
// it (calldata, a base64 body) is rescanned from each of its positions. A match can also start right after a
// %XX: in URL-encoded text the separators (%3D, %26) run into the address that follows them. For the same
// reason "%" is not taken as part of an address, or the match would swallow the encoded text before it.
const EMAIL_ADDRESS =
  /(?:(?<![A-Za-z0-9._%+-])|(?<=%[0-9A-Fa-f]{2}))[A-Za-z0-9._+-]{1,64}(?:@|%40)(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,63}/gi

const REDACTED_EMAIL = '<redacted email>'

/**
 * Strips API keys embedded in URLs so they do not leak into logs or error reports. Errors from ethers and fetch
 * quote the URL they called in their message. Covered: The Graph gateway's key segment, keyed RPC paths
 * (Alchemy's /v2/<key>, Infura's /v3/<key>, QuickNode's and Ankr's token segment), Discord webhook tokens,
 * credentials in the URL (a user:password pair, whose password may hold "?" or "#", or a bare token before the
 * path, query or fragment, so ?email=a@b.com keeps its host), query params whose name ends in key, token,
 * secret, auth or password, and secret fields in quoted JSON.
 *
 * Email addresses are blanked too. They are not secrets, but this runs over everything that is reported or
 * logged as an error, and that is where a person's address must not end up: third parties quote back the email
 * they were sent (a newsletter provider's "invalid email …"), and a caller may pass one along without noticing.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/(\/api\/)[^/\s]+(\/(?:subgraphs|deployments))/g, '$1<redacted>$2')
    .replace(/(\/v\d+\/)[A-Za-z0-9_-]{20,}/g, '$1<redacted>')
    .replace(/(\.quiknode\.pro\/)[A-Za-z0-9_-]+/g, '$1<redacted>')
    .replace(/(rpc\.ankr\.com\/[a-z0-9_]+\/)[A-Za-z0-9_-]{20,}/g, '$1<redacted>')
    .replace(/(\/api\/webhooks\/\d+\/)[A-Za-z0-9_-]+/g, '$1<redacted>')
    .replace(/(\/\/)(?:[^/?#\s@:]*:[^/\s@]*|[^/?#\s@]+)@/g, '$1<redacted>@')
    .replace(/([?&][\w.-]*?(?:key|token|secret|auth|password)=)[^&\s"']+/gi, '$1<redacted>')
    .replace(SECRET_JSON_FIELD, '$1<redacted>')
    .replace(EMAIL_ADDRESS, REDACTED_EMAIL)
}
