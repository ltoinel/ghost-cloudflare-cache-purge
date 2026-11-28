import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import worker from '../src/index.js'

const ZONE = 'a'.repeat(32)
const SECRET = 'webhook-secret'
const ENV = { CF_API_TOKEN: 'cf-token', GHOST_WEBHOOK_SECRET: SECRET }

const realFetch = globalThis.fetch
const realConsole = { log: console.log, error: console.error }
let calls
let cloudflare

beforeEach(() => {
  calls = []
  cloudflare = () => new Response('{"success":true}', { status: 200 })
  globalThis.fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    return cloudflare()
  }
  console.log = () => {}
  console.error = () => {}
})

afterEach(() => {
  globalThis.fetch = realFetch
  Object.assign(console, realConsole)
})

function sign(body, { secret = SECRET, timestamp = Date.now() } = {}) {
  const data = timestamp === null ? body : `${body}${timestamp}`
  const hmac = createHmac('sha256', secret).update(data).digest('hex')
  return timestamp === null
    ? `sha256=${hmac}`
    : `sha256=${hmac}, t=${timestamp}`
}

function send(payload, options = {}) {
  const {
    path = `/${ZONE}/postUpdated`,
    method = 'POST',
    contentType = 'application/json',
    env = ENV,
    body = JSON.stringify(payload),
    signature = sign(body),
  } = options

  const headers = { 'content-type': contentType }
  if (signature) headers['x-ghost-signature'] = signature

  return worker.fetch(
    new Request(`https://worker.example${path}`, {
      method,
      headers,
      body: method === 'POST' ? body : undefined,
    }),
    env,
  )
}

const post = (current, previous = {}) => ({ post: { current, previous } })
const purgedFiles = () => calls.flatMap((call) => call.body.files)

test('rejects non-POST requests', async () => {
  const response = await send({}, { method: 'GET' })
  assert.equal(response.status, 405)
})

test('rejects non-JSON content types', async () => {
  const response = await send({}, { contentType: 'text/plain' })
  assert.equal(response.status, 400)
})

test('rejects invalid zone IDs and actions', async () => {
  assert.equal((await send({}, { path: '/' })).status, 400)
  assert.equal((await send({}, { path: '/nope/postUpdated' })).status, 400)
  assert.equal((await send({}, { path: `/${ZONE}` })).status, 400)
  assert.equal((await send({}, { path: `/${ZONE}/nope` })).status, 400)
  assert.equal(calls.length, 0)
})

test('fails without leaking details when the worker is misconfigured', async () => {
  for (const env of [{ CF_API_TOKEN: 'x' }, { GHOST_WEBHOOK_SECRET: 'x' }]) {
    const response = await send(post({ url: 'https://example.com/a/' }), {
      env,
    })
    assert.equal(response.status, 500)
    assert.equal(await response.text(), 'Internal error.')
  }
  assert.equal(calls.length, 0)
})

test('rejects missing or invalid signatures', async () => {
  const payload = post({ url: 'https://example.com/a/' })
  const body = JSON.stringify(payload)

  const signatures = [
    null,
    'garbage',
    sign(body, { secret: 'wrong-secret' }),
    sign(`${body} `),
  ]
  for (const signature of signatures) {
    const response = await send(payload, { signature })
    assert.equal(response.status, 401)
  }
  assert.equal(calls.length, 0)
})

test('accepts signatures with and without timestamp', async () => {
  const payload = post({ url: 'https://example.com/a/' })
  const body = JSON.stringify(payload)

  for (const timestamp of [Date.now(), null]) {
    const response = await send(payload, {
      signature: sign(body, { timestamp }),
    })
    assert.equal(response.status, 200)
  }
})

test('rejects invalid payloads', async () => {
  const payloads = [
    {},
    post({}),
    post({ url: 'not a url' }),
    post({ url: { a: 1 } }),
    post({ url: 'ftp://example.com/a/' }),
  ]
  for (const payload of payloads) {
    assert.equal((await send(payload)).status, 400)
  }
  assert.equal((await send(null, { body: '{oops' })).status, 400)
  assert.equal(calls.length, 0)
})

test('purges the homepage, the post and the common files for both actions', async () => {
  for (const action of ['postPublished', 'postUpdated']) {
    calls = []
    const response = await send(post({ url: 'https://example.com/my-post/' }), {
      path: `/${ZONE}/${action}`,
    })

    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    assert.equal(
      calls[0].url,
      `https://api.cloudflare.com/client/v4/zones/${ZONE}/purge_cache`,
    )
    assert.equal(calls[0].headers.Authorization, 'Bearer cf-token')
    assert.deepEqual(calls[0].body.files, [
      'https://example.com/',
      'https://example.com/my-post/',
      'https://example.com/sitemap.xml',
      'https://example.com/sitemap-posts.xml',
      'https://example.com/sitemap-pages.xml',
      'https://example.com/sitemap-tags.xml',
      'https://example.com/sitemap-authors.xml',
      'https://example.com/sitemap-news/',
      'https://example.com/rss/',
    ])
  }
})

test('purges the former URL when the slug has changed', async () => {
  await send(
    post(
      { url: 'https://example.com/2026/new-slug/', slug: 'new-slug' },
      { slug: 'old-slug' },
    ),
  )
  assert.ok(purgedFiles().includes('https://example.com/2026/old-slug/'))
})

test('purges tag and author archives, including removed ones', async () => {
  await send(
    post(
      {
        url: 'https://example.com/my-post/',
        tags: [
          { slug: 'news', url: 'https://example.com/topics/news/' },
          { slug: 'tech' },
          { slug: 'hash-internal', visibility: 'internal' },
          { slug: 'unrouted', url: 'https://example.com/404/' },
          { slug: 'foreign', url: 'https://other.example/tag/foreign/' },
        ],
        authors: [{ slug: 'ludovic' }],
      },
      { tags: [{ slug: 'removed' }] },
    ),
  )

  const files = purgedFiles()
  for (const expected of [
    'https://example.com/topics/news/',
    'https://example.com/topics/news/rss/',
    'https://example.com/tag/tech/',
    'https://example.com/tag/unrouted/',
    'https://example.com/tag/foreign/',
    'https://example.com/tag/removed/',
    'https://example.com/author/ludovic/',
    'https://example.com/author/ludovic/rss/',
  ]) {
    assert.ok(files.includes(expected), `missing ${expected}`)
  }
  assert.ok(!files.some((file) => file.includes('hash-internal')))
  assert.ok(!files.some((file) => file.includes('other.example')))
})

test('supports Ghost installed in a subdirectory', async () => {
  await send(
    post({
      url: 'https://example.com/blog/my-post/',
      tags: [{ slug: 'tech' }],
    }),
    { path: `/${ZONE}/postUpdated?root=/blog/` },
  )

  const files = purgedFiles()
  assert.ok(files.includes('https://example.com/blog/'))
  assert.ok(files.includes('https://example.com/blog/rss/'))
  assert.ok(files.includes('https://example.com/blog/sitemap.xml'))
  assert.ok(files.includes('https://example.com/blog/tag/tech/'))
  assert.ok(!files.includes('https://example.com/'))
})

test('rejects invalid root parameters', async () => {
  for (const root of ['blog', '/../x', '//evil.example', '/a b']) {
    const response = await send(post({ url: 'https://example.com/a/' }), {
      path: `/${ZONE}/postUpdated?root=${encodeURIComponent(root)}`,
    })
    assert.equal(response.status, 400, root)
  }
})

test('splits large purges into batches of 30 files', async () => {
  const tags = Array.from({ length: 40 }, (_, i) => ({ slug: `tag-${i}` }))
  const response = await send(
    post({ url: 'https://example.com/my-post/', tags }),
  )

  assert.equal(response.status, 200)
  assert.equal(calls.length, 3) // 9 common + 80 tag URLs
  assert.ok(calls.every((call) => call.body.files.length <= 30))
  assert.equal(new Set(purgedFiles()).size, 89)
})

test('ignores the deletion of drafts and scheduled content', async () => {
  for (const type of ['post', 'page']) {
    for (const status of ['draft', 'scheduled']) {
      const response = await send(
        { [type]: { current: {}, previous: { status } } },
        { path: `/${ZONE}/${type}Deleted` },
      )
      assert.equal(response.status, 200, `${type} ${status}`)
    }
  }
  assert.equal(calls.length, 0)
})

test('purges everything when the status of deleted content is unknown', async () => {
  const response = await send(
    { post: { current: {}, previous: {} } },
    { path: `/${ZONE}/postDeleted` },
  )
  assert.equal(response.status, 200)
  assert.deepEqual(
    calls.map((call) => call.body),
    [{ purge_everything: true }],
  )
})

test('rejects invalid JSON for zone-wide purges', async () => {
  const response = await send(null, {
    path: `/${ZONE}/postDeleted`,
    body: '{oops',
  })
  assert.equal(response.status, 400)
  assert.equal(calls.length, 0)
})

test('purges everything when a post is unpublished or deleted', async () => {
  for (const action of ['postUnpublished', 'postDeleted']) {
    calls = []
    const response = await send(
      { post: { current: {}, previous: { status: 'published' } } },
      { path: `/${ZONE}/${action}` },
    )
    assert.equal(response.status, 200)
    assert.deepEqual(
      calls.map((call) => call.body),
      [{ purge_everything: true }],
    )
  }
})

test('purges the page and the page sitemaps for page actions', async () => {
  for (const action of ['pagePublished', 'pageUpdated']) {
    calls = []
    const response = await send(
      {
        page: { current: { url: 'https://example.com/about/' }, previous: {} },
      },
      { path: `/${ZONE}/${action}` },
    )

    assert.equal(response.status, 200)
    assert.deepEqual(purgedFiles(), [
      'https://example.com/about/',
      'https://example.com/sitemap.xml',
      'https://example.com/sitemap-pages.xml',
    ])
  }
})

test('reads the payload matching the action type', async () => {
  // A post payload sent to a page action (and vice versa) is rejected
  const postPayload = post({ url: 'https://example.com/my-post/' })
  const pagePayload = { page: postPayload.post }

  assert.equal(
    (await send(postPayload, { path: `/${ZONE}/pageUpdated` })).status,
    400,
  )
  assert.equal(
    (await send(pagePayload, { path: `/${ZONE}/postUpdated` })).status,
    400,
  )
  assert.equal(calls.length, 0)
})

test('purges everything when a page is unpublished or deleted', async () => {
  for (const action of ['pageUnpublished', 'pageDeleted']) {
    calls = []
    const response = await send(
      { page: { current: {}, previous: {} } },
      { path: `/${ZONE}/${action}` },
    )
    assert.equal(response.status, 200)
    assert.deepEqual(
      calls.map((call) => call.body),
      [{ purge_everything: true }],
    )
  }
})

test('returns 502 when Cloudflare rejects the purge', async () => {
  const payload = post({ url: 'https://example.com/my-post/' })

  cloudflare = () => new Response('{"success":false}', { status: 403 })
  const response = await send(payload)
  assert.equal(response.status, 502)
  assert.equal(await response.text(), 'Cache purge failed.')

  cloudflare = () => new Response('{"success":false}', { status: 200 })
  assert.equal((await send(payload)).status, 502)

  cloudflare = () => {
    throw new Error('connection reset')
  }
  assert.equal((await send(payload)).status, 502)
})
