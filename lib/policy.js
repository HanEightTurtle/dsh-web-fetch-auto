/**
 * URL, media-type and text policy shared by both tiers. Kept separate from the
 * transport so the rules are unit-testable without a network or a browser.
 * @module dsh-web-fetch-auto/lib/policy
 */

import { WebError } from '@deepseek-ai/dsh-web'

/** Fixed URL ceiling, matching the built-in HTTP provider. */
export const MAX_URL_LENGTH = 2048

/**
 * Validate one model-supplied URL before any transport is chosen.
 * @param {string} input - the raw URL.
 * @returns {URL} the parsed URL.
 */
export function validateFetchUrl(input) {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new WebError('url must be a non-empty string', 'WEB_INVALID_URL')
  }
  if (input.length > MAX_URL_LENGTH) {
    throw new WebError(`URL exceeds the maximum of ${MAX_URL_LENGTH} characters`, 'WEB_INVALID_URL')
  }
  let url
  try {
    url = new URL(input)
  } catch (error) {
    throw new WebError(`invalid URL "${input}"`, 'WEB_INVALID_URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(`unsupported URL scheme "${url.protocol}"`, 'WEB_INVALID_URL')
  }
  if (url.username !== '' || url.password !== '') {
    throw new WebError('URLs with embedded credentials are not fetched', 'WEB_BLOCKED_URL')
  }
  return url
}

/**
 * Classify a response media type into the seam's body kinds.
 * @param {string|null|undefined} contentType - the raw `Content-Type` header.
 * @returns {'html'|'text'|undefined} the body kind, or `undefined` when unsupported.
 */
export function classifyContentType(contentType) {
  if (contentType === null || contentType === undefined || contentType.trim() === '') return undefined
  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase()
  if (mediaType === 'text/html' || mediaType === 'application/xhtml+xml') return 'html'
  if (mediaType.startsWith('text/')) return 'text'
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) return 'text'
  if (mediaType === 'application/xml' || mediaType.endsWith('+xml')) return 'text'
  return undefined
}

/**
 * Extract the declared charset from a `Content-Type` header.
 * @param {string|null|undefined} contentType - the raw header.
 * @returns {string|undefined} the lower-cased charset parameter.
 */
export function parseCharset(contentType) {
  const match = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType ?? '')
  return match?.[1]?.trim().toLowerCase()
}

/** Whether a label names UTF-8, including its standard aliases. */
function isUtf8Label(label) {
  try {
    return new TextDecoder(label).encoding === 'utf-8'
  } catch {
    return false
  }
}

/**
 * Validate the declared charset and return a decoder bound to its mode.
 * Unknown declarations are rejected before any body bytes are read, matching
 * the built-in HTTP provider. A malformed comma- or whitespace-joined
 * declaration containing a UTF-8 label uses strict UTF-8 recovery.
 * @param {string|null|undefined} contentType - the raw `Content-Type` header.
 * @returns {(bytes: Uint8Array, options?: { truncatedByBytes?: boolean }) => string} the decoder.
 */
export function decoderForCharset(contentType) {
  const declared = parseCharset(contentType) ?? 'utf-8'
  try {
    const decoder = new TextDecoder(declared)
    return (bytes) => decoder.decode(bytes)
  } catch (error) {
    const labels = declared.split(/[\s,]+/).filter(Boolean)
    if (labels.some(isUtf8Label)) {
      const strict = new TextDecoder('utf-8', { fatal: true })
      return (bytes, options = {}) => {
        try {
          return strict.decode(bytes, { stream: options.truncatedByBytes === true })
        } catch (strictError) {
          throw new WebError(
            'response body is not valid UTF-8 for the malformed charset declaration',
            'WEB_UNSUPPORTED_CONTENT_TYPE',
            { cause: strictError },
          )
        }
      }
    }
    throw new WebError(`unsupported charset "${declared}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE', { cause: error })
  }
}

/**
 * Decode bytes with the declared charset, defaulting to UTF-8 when absent.
 * @param {Uint8Array} bytes - the collected body bytes.
 * @param {string|null|undefined} contentType - the raw `Content-Type` header.
 * @param {{ truncatedByBytes?: boolean }} [options] - whether the byte cap cut the body.
 * @returns {string} the decoded text.
 */
export function decodeBody(bytes, contentType, options = {}) {
  return decoderForCharset(contentType)(bytes, options)
}

/**
 * Cut text to a character cap.
 * @param {string} text - the source text.
 * @param {number} maxChars - the cap.
 * @returns {{ text: string, truncated: boolean }} the bounded text and whether it was cut.
 */
export function truncateChars(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false }
  return { text: text.slice(0, maxChars), truncated: true }
}

/**
 * Reject a body the seam cannot represent as text.
 * @param {string|null|undefined} contentType - the raw header.
 * @returns {'html'|'text'} the supported kind.
 */
export function requireContentType(contentType) {
  const kind = classifyContentType(contentType)
  if (kind === undefined) {
    throw new WebError(`unsupported content type "${contentType ?? 'unknown'}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE')
  }
  return kind
}
