// HTTP Status Codes
const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_UNAUTHORIZED = 401
const HTTP_METHOD_NOT_ALLOWED = 405
const HTTP_INTERNAL_ERROR = 500
const HTTP_BAD_GATEWAY = 502

// Error Messages
const ERROR_METHOD_NOT_ALLOWED =
  'Method not allowed. Only POST requests are accepted.'
const ERROR_INVALID_CONTENT_TYPE =
  'Invalid content type. Only application/json is accepted.'
const ERROR_MISSING_ZONE_ID = 'Missing zone ID in URL path.'
const ERROR_INVALID_ZONE_FORMAT = 'Invalid zone ID format.'
const ERROR_MISSING_ACTION = 'Missing action in URL path.'
const ERROR_INVALID_ROOT = 'Invalid root parameter.'
const ERROR_INVALID_SIGNATURE = 'Invalid webhook signature.'
const ERROR_INVALID_WEBHOOK = 'Invalid webhook payload structure.'
const ERROR_PURGE_FAILED = 'Cache purge failed.'
const ERROR_INTERNAL = 'Internal error.'

// Webhook actions handled by the worker, mapped to the Ghost resource type
// and to the purge mode.
// - "urls": purge the URLs related to the resource
// - "everything": purge the whole zone, because once a resource is
//   unpublished or deleted Ghost no longer sends its public URL.
// "deleted" actions are also triggered for drafts, which were never cached:
// they are ignored when the resource was not published.
export const ACTIONS = {
  postPublished: { type: 'post', mode: 'urls' },
  postUpdated: { type: 'post', mode: 'urls' },
  postUnpublished: { type: 'post', mode: 'everything' },
  postDeleted: { type: 'post', mode: 'everything', onlyIfPublished: true },
  pagePublished: { type: 'page', mode: 'urls' },
  pageUpdated: { type: 'page', mode: 'urls' },
  pageUnpublished: { type: 'page', mode: 'everything' },
  pageDeleted: { type: 'page', mode: 'everything', onlyIfPublished: true },
}
const VALID_ACTIONS = Object.keys(ACTIONS)

const ERROR_INVALID_ACTION = `Invalid action. Allowed actions: ${VALID_ACTIONS.join(', ')}.`

// Files purged on every change, relative to the root of the Ghost site
const COMMON_PATHS = {
  post: [
    '/sitemap.xml',
    '/sitemap-posts.xml',
    '/sitemap-pages.xml',
    '/sitemap-tags.xml',
    '/sitemap-authors.xml',
    '/sitemap-news/', // Ghost Custom News sitemap index
    '/rss/',
  ],
  page: ['/sitemap.xml', '/sitemap-pages.xml'],
}

// Maximum number of files accepted by Cloudflare in a single purge call
export const PURGE_BATCH_SIZE = 30

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env)
    } catch (error) {
      console.error('Unexpected error:', error)
      return new Response(ERROR_INTERNAL, { status: HTTP_INTERNAL_ERROR })
    }
  },
}

/**
 * Validate HTTP request method and content type.
 *
 * @param {Request} request The HTTP request object
 * @returns {Response|null} Error response or null if valid
 */
export function validateRequest(request) {
  if (request.method !== 'POST') {
    return new Response(ERROR_METHOD_NOT_ALLOWED, {
      status: HTTP_METHOD_NOT_ALLOWED,
    })
  }

  const contentType = request.headers.get('content-type') || ''
  if (!contentType.includes('application/json')) {
    return new Response(ERROR_INVALID_CONTENT_TYPE, {
      status: HTTP_BAD_REQUEST,
    })
  }

  return null
}

/**
 * Validate the zone ID extracted from the URL path.
 *
 * @param {string} zoneID The zone ID to validate
 * @returns {Response|null} Error response or null if valid
 */
export function validateZoneID(zoneID) {
  if (!zoneID) {
    return new Response(ERROR_MISSING_ZONE_ID, { status: HTTP_BAD_REQUEST })
  }

  if (!/^[a-f0-9]{32}$/i.test(zoneID)) {
    return new Response(ERROR_INVALID_ZONE_FORMAT, { status: HTTP_BAD_REQUEST })
  }

  return null
}

/**
 * Validate action parameter.
 *
 * @param {string} action The action to validate
 * @returns {Response|null} Error response or null if valid
 */
export function validateAction(action) {
  if (!action) {
    return new Response(ERROR_MISSING_ACTION, { status: HTTP_BAD_REQUEST })
  }

  if (!Object.hasOwn(ACTIONS, action)) {
    return new Response(ERROR_INVALID_ACTION, { status: HTTP_BAD_REQUEST })
  }

  return null
}

/**
 * Parse the optional "root" query parameter, used when Ghost is installed
 * in a subdirectory (e.g. "/blog").
 *
 * @param {string|null} root The raw query parameter
 * @returns {string|null} The base path without trailing slash, or null if invalid
 */
export function parseBasePath(root) {
  if (!root || root === '/') return ''
  if (!/^(\/[\w-]+)+\/?$/.test(root)) return null
  return root.replace(/\/$/, '')
}

/**
 * Verify the X-Ghost-Signature header of a webhook.
 *
 * Ghost signs the body concatenated with the timestamp; older versions only
 * signed the body. Both forms are accepted.
 *
 * @param {string} rawBody The raw request body
 * @param {string|null} header The X-Ghost-Signature header value
 * @param {string} secret The secret shared with the Ghost webhook
 * @returns {Promise<boolean>} True if the signature is valid
 */
export async function verifySignature(rawBody, header, secret) {
  const match = /^sha256=([a-f0-9]{64})(?:,\s*t=(\d+))?$/i.exec(
    (header || '').trim(),
  )
  if (!match) return false

  const [, hex, timestamp] = match
  const signature = Uint8Array.from(hex.match(/../g), (byte) =>
    parseInt(byte, 16),
  )

  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  )

  const candidates = timestamp ? [rawBody + timestamp, rawBody] : [rawBody]
  for (const candidate of candidates) {
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      signature,
      encoder.encode(candidate),
    )
    if (valid) return true
  }

  return false
}

/**
 * Get the URL of a tag or author archive page.
 *
 * @param {Object} item The tag or author from the webhook payload
 * @param {string} prefix The default Ghost route prefix ("tag" or "author")
 * @param {string} origin The origin of the site
 * @param {string} root The root URL of the Ghost site
 * @returns {string|null} The archive URL, or null if it can't be determined
 */
export function getTaxonomyUrl(item, prefix, origin, root) {
  if (!item || item.visibility === 'internal') return null

  if (typeof item.url === 'string') {
    try {
      const url = new URL(item.url)
      if (url.origin === origin && !url.pathname.endsWith('/404/')) {
        return url.href
      }
    } catch {
      // Fall back to the slug
    }
  }

  if (typeof item.slug === 'string' && /^[\w-]+$/.test(item.slug)) {
    return `${root}/${prefix}/${item.slug}/`
  }

  return null
}

/**
 * Determine which URLs to purge for a published or updated post or page.
 *
 * Posts: homepage, post, sitemaps, RSS feed, tag and author archives.
 * Pages: page, sitemaps (pages are not listed on the homepage, archives or RSS).
 *
 * @param {string} type The Ghost resource type ("post" or "page")
 * @param {Object} resource The "post" or "page" object of the webhook payload
 * @param {string} basePath The subdirectory of the Ghost site ('' if none)
 * @returns {Array<string>|null} List of URLs to purge, or null if the payload is invalid
 */
export function getUrlsToPurge(type, resource, basePath = '') {
  const current = resource?.current
  if (typeof current?.url !== 'string') return null

  let resourceURL
  try {
    resourceURL = new URL(current.url)
  } catch {
    return null
  }
  if (resourceURL.protocol !== 'https:' && resourceURL.protocol !== 'http:')
    return null

  const origin = resourceURL.origin
  const root = `${origin}${basePath}`
  const previous = resource.previous || {}

  // Resource and common files (and homepage for posts)
  const urls = new Set(
    type === 'post' ? [`${root}/`, resourceURL.href] : [resourceURL.href],
  )
  for (const path of COMMON_PATHS[type]) urls.add(`${root}${path}`)

  // Former URL when the slug has changed
  if (
    typeof previous.slug === 'string' &&
    typeof current.slug === 'string' &&
    previous.slug !== current.slug
  ) {
    const suffix = `/${current.slug}/`
    if (resourceURL.pathname.endsWith(suffix)) {
      const formerURL = new URL(resourceURL)
      formerURL.pathname = `${resourceURL.pathname.slice(0, -suffix.length)}/${previous.slug}/`
      urls.add(formerURL.href)
    }
  }

  if (type !== 'post') return [...urls]

  // Tag and author archives (current ones and those the post was removed from)
  const taxonomies = [
    ['tag', current.tags],
    ['tag', previous.tags],
    ['author', current.authors],
    ['author', previous.authors],
  ]
  for (const [prefix, items] of taxonomies) {
    if (!Array.isArray(items)) continue
    for (const item of items) {
      const url = getTaxonomyUrl(item, prefix, origin, root)
      if (url) {
        urls.add(url)
        urls.add(`${url}rss/`)
      }
    }
  }

  return [...urls]
}

/**
 * Tell whether a deleted resource was published, i.e. possibly cached.
 *
 * Ghost sends the deleted resource in "previous". When its status is unknown,
 * the resource is considered published so that the cache is purged anyway.
 *
 * @param {Object} resource The "post" or "page" object of the webhook payload
 * @returns {boolean} False only if the resource is known not to be published
 */
export function wasPublished(resource) {
  const status = resource?.previous?.status
  return typeof status !== 'string' || status === 'published'
}

/**
 * Send a purge request to the Cloudflare API.
 *
 * @param {Object} payload The purge payload ({ files } or { purge_everything })
 * @param {string} zoneID Cloudflare zone ID
 * @param {string} apiToken Cloudflare API token
 * @returns {Promise<string|null>} An error description, or null on success
 */
export async function purgeCache(payload, zoneID, apiToken) {
  let response
  try {
    response = await fetch(
      `https://api.cloudflare.com/client/v4/zones/${zoneID}/purge_cache`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiToken}`,
        },
        body: JSON.stringify(payload),
      },
    )
  } catch (error) {
    return `network error: ${error.message}`
  }

  const text = await response.text()
  let success = response.ok
  if (success) {
    try {
      success = JSON.parse(text).success !== false
    } catch {
      // A 2xx response without a JSON body is considered successful
    }
  }

  return success ? null : `${response.status} ${text}`
}

/**
 * Handle a request from a Ghost CMS webhook.
 *
 * @param {Request} request The HTTP request Object
 * @param {Object} env The environment variables
 * @returns {Promise<Response>} An HTTP Response
 */
async function handleRequest(request, env) {
  // Validate request
  const requestError = validateRequest(request)
  if (requestError) return requestError

  // Extract and validate path parameters
  const url = new URL(request.url)
  const [zoneID, action] = url.pathname.split('/').filter(Boolean)

  const zoneError = validateZoneID(zoneID)
  if (zoneError) return zoneError

  const actionError = validateAction(action)
  if (actionError) return actionError

  const basePath = parseBasePath(url.searchParams.get('root'))
  if (basePath === null) {
    return new Response(ERROR_INVALID_ROOT, { status: HTTP_BAD_REQUEST })
  }

  // Validate worker configuration
  if (!env.CF_API_TOKEN || !env.GHOST_WEBHOOK_SECRET) {
    console.error(
      'Missing CF_API_TOKEN or GHOST_WEBHOOK_SECRET in environment variables',
    )
    return new Response(ERROR_INTERNAL, { status: HTTP_INTERNAL_ERROR })
  }

  // Authenticate the webhook
  const rawBody = await request.text()
  const signed = await verifySignature(
    rawBody,
    request.headers.get('x-ghost-signature'),
    env.GHOST_WEBHOOK_SECRET,
  )
  if (!signed) {
    console.error('Invalid or missing X-Ghost-Signature header')
    return new Response(ERROR_INVALID_SIGNATURE, { status: HTTP_UNAUTHORIZED })
  }

  // Parse the webhook body
  let body
  try {
    body = JSON.parse(rawBody)
  } catch (error) {
    console.error('Failed to parse webhook body:', error.message)
    return new Response(ERROR_INVALID_WEBHOOK, { status: HTTP_BAD_REQUEST })
  }

  // Build the purge payloads
  const { type, mode, onlyIfPublished } = ACTIONS[action]
  const resource = body?.[type]

  if (onlyIfPublished && !wasPublished(resource)) {
    console.log(
      `🧹 Nothing to purge: Zone: ${zoneID} - ${action} on a ${resource.previous.status} ${type}`,
    )
    return new Response('OK', { status: HTTP_OK })
  }

  let payloads
  let description
  if (mode === 'everything') {
    payloads = [{ purge_everything: true }]
    description = 'everything'
  } else {
    const urls = getUrlsToPurge(type, resource, basePath)
    if (!urls) {
      console.error(`Invalid webhook payload: invalid ${type}.current.url`)
      return new Response(ERROR_INVALID_WEBHOOK, { status: HTTP_BAD_REQUEST })
    }

    payloads = []
    for (let i = 0; i < urls.length; i += PURGE_BATCH_SIZE) {
      payloads.push({ files: urls.slice(i, i + PURGE_BATCH_SIZE) })
    }
    description = urls.join(', ')
  }

  // Purge the Cloudflare cache
  for (const payload of payloads) {
    const error = await purgeCache(payload, zoneID, env.CF_API_TOKEN)
    if (error) {
      console.error(
        `🧹 Purge failed: Zone: ${zoneID} - Purged: ${description} - Error: ${error}`,
      )
      return new Response(ERROR_PURGE_FAILED, { status: HTTP_BAD_GATEWAY })
    }
  }

  console.log(
    `🧹 Successfully purged: Zone: ${zoneID} - Purged: ${description}`,
  )
  return new Response('OK', { status: HTTP_OK })
}
