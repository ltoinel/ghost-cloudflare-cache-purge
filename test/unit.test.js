import { describe, test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import {
  ACTIONS,
  PURGE_BATCH_SIZE,
  validateRequest,
  validateZoneID,
  validateAction,
  parseBasePath,
  verifySignature,
  getTaxonomyUrl,
  getUrlsToPurge,
  purgeCache,
  wasPublished,
} from '../src/index.js'

const ORIGIN = 'https://example.com'

describe('ACTIONS', () => {
  test('covers publication, update, unpublication and deletion of posts and pages', () => {
    assert.deepEqual(Object.keys(ACTIONS).sort(), [
      'pageDeleted',
      'pagePublished',
      'pageUnpublished',
      'pageUpdated',
      'postDeleted',
      'postPublished',
      'postUnpublished',
      'postUpdated',
    ])
  })

  test('purges whole zone only for unpublication and deletion', () => {
    for (const [name, { type, mode }] of Object.entries(ACTIONS)) {
      assert.equal(type, name.startsWith('page') ? 'page' : 'post')
      assert.equal(
        mode,
        /(Unpublished|Deleted)$/.test(name) ? 'everything' : 'urls',
      )
    }
  })

  test('PURGE_BATCH_SIZE matches the Cloudflare limit', () => {
    assert.equal(PURGE_BATCH_SIZE, 30)
  })
})

describe('validateRequest', () => {
  const request = (method, contentType) =>
    new Request('https://worker.example/', {
      method,
      headers: contentType ? { 'content-type': contentType } : {},
    })

  test('accepts POST with JSON content type', () => {
    assert.equal(validateRequest(request('POST', 'application/json')), null)
    assert.equal(
      validateRequest(request('POST', 'application/json; charset=utf-8')),
      null,
    )
  })

  test('rejects other methods with 405', () => {
    assert.equal(validateRequest(request('GET')).status, 405)
    assert.equal(
      validateRequest(request('PUT', 'application/json')).status,
      405,
    )
  })

  test('rejects missing or other content types with 400', () => {
    assert.equal(validateRequest(request('POST')).status, 400)
    assert.equal(validateRequest(request('POST', 'text/plain')).status, 400)
  })
})

describe('validateZoneID', () => {
  test('accepts 32 hexadecimal characters, case insensitive', () => {
    assert.equal(validateZoneID('0123456789abcdef0123456789abcdef'), null)
    assert.equal(validateZoneID('0123456789ABCDEF0123456789ABCDEF'), null)
  })

  test('rejects missing or malformed IDs', () => {
    for (const zone of [undefined, '', 'abc', 'g'.repeat(32), 'a'.repeat(33)]) {
      assert.equal(validateZoneID(zone).status, 400, String(zone))
    }
  })
})

describe('validateAction', () => {
  test('accepts every known action', () => {
    for (const action of Object.keys(ACTIONS)) {
      assert.equal(validateAction(action), null)
    }
  })

  test('rejects missing, unknown and prototype actions', () => {
    for (const action of [
      undefined,
      '',
      'postCreated',
      'toString',
      '__proto__',
    ]) {
      assert.equal(validateAction(action).status, 400, String(action))
    }
  })
})

describe('parseBasePath', () => {
  test('returns an empty base path for the site root', () => {
    for (const root of [null, '', '/']) assert.equal(parseBasePath(root), '')
  })

  test('normalizes subdirectories', () => {
    assert.equal(parseBasePath('/blog'), '/blog')
    assert.equal(parseBasePath('/blog/'), '/blog')
    assert.equal(parseBasePath('/my-site/blog/'), '/my-site/blog')
  })

  test('rejects invalid paths', () => {
    for (const root of ['blog', '/../x', '//evil.example', '/a b', '/a?b']) {
      assert.equal(parseBasePath(root), null, root)
    }
  })
})

describe('verifySignature', () => {
  const secret = 'secret'
  const body = '{"post":{}}'
  const hmac = (data, key = secret) =>
    createHmac('sha256', key).update(data).digest('hex')

  test('accepts the body+timestamp signature of recent Ghost versions', async () => {
    const header = `sha256=${hmac(body + '1700000000000')}, t=1700000000000`
    assert.equal(await verifySignature(body, header, secret), true)
  })

  test('accepts the body-only signature of older Ghost versions', async () => {
    assert.equal(
      await verifySignature(body, `sha256=${hmac(body)}`, secret),
      true,
    )
    assert.equal(
      await verifySignature(body, `sha256=${hmac(body)}, t=1`, secret),
      true,
    )
  })

  test('rejects wrong secrets, tampered bodies and malformed headers', async () => {
    const headers = [
      null,
      '',
      'sha256=xyz',
      hmac(body),
      `sha256=${hmac(body, 'other')}`,
      `sha256=${hmac(body + 'x')}`,
    ]
    for (const header of headers) {
      assert.equal(await verifySignature(body, header, secret), false, header)
    }
  })
})

describe('getTaxonomyUrl', () => {
  const root = `${ORIGIN}/blog`

  test('uses the URL from the payload when it belongs to the site', () => {
    assert.equal(
      getTaxonomyUrl(
        { slug: 'news', url: `${ORIGIN}/topics/news/` },
        'tag',
        ORIGIN,
        root,
      ),
      `${ORIGIN}/topics/news/`,
    )
  })

  test('falls back to the slug for foreign, unrouted or invalid URLs', () => {
    for (const url of [
      'https://other.example/tag/a/',
      `${ORIGIN}/404/`,
      'nope',
    ]) {
      assert.equal(
        getTaxonomyUrl({ slug: 'a', url }, 'tag', ORIGIN, root),
        `${root}/tag/a/`,
      )
    }
    assert.equal(
      getTaxonomyUrl({ slug: 'jane' }, 'author', ORIGIN, root),
      `${root}/author/jane/`,
    )
  })

  test('ignores internal tags, missing items and unsafe slugs', () => {
    assert.equal(
      getTaxonomyUrl(
        { slug: 'x', visibility: 'internal' },
        'tag',
        ORIGIN,
        root,
      ),
      null,
    )
    assert.equal(getTaxonomyUrl(null, 'tag', ORIGIN, root), null)
    assert.equal(getTaxonomyUrl({}, 'tag', ORIGIN, root), null)
    assert.equal(getTaxonomyUrl({ slug: '../x' }, 'tag', ORIGIN, root), null)
  })
})

describe('getUrlsToPurge', () => {
  test('returns null for invalid resources', () => {
    for (const resource of [
      undefined,
      {},
      { current: {} },
      { current: { url: 42 } },
      { current: { url: 'not a url' } },
      { current: { url: 'javascript:alert(1)' } },
    ]) {
      assert.equal(getUrlsToPurge('post', resource), null)
    }
  })

  test('purges homepage, post, sitemaps and RSS for a post', () => {
    assert.deepEqual(
      getUrlsToPurge('post', { current: { url: `${ORIGIN}/my-post/` } }),
      [
        `${ORIGIN}/`,
        `${ORIGIN}/my-post/`,
        `${ORIGIN}/sitemap.xml`,
        `${ORIGIN}/sitemap-posts.xml`,
        `${ORIGIN}/sitemap-pages.xml`,
        `${ORIGIN}/sitemap-tags.xml`,
        `${ORIGIN}/sitemap-authors.xml`,
        `${ORIGIN}/sitemap-news/`,
        `${ORIGIN}/rss/`,
      ],
    )
  })

  test('purges only the page and the page sitemaps for a page', () => {
    assert.deepEqual(
      getUrlsToPurge('page', {
        current: {
          url: `${ORIGIN}/about/`,
          tags: [{ slug: 'ignored' }],
          authors: [{ slug: 'ignored' }],
        },
      }),
      [
        `${ORIGIN}/about/`,
        `${ORIGIN}/sitemap.xml`,
        `${ORIGIN}/sitemap-pages.xml`,
      ],
    )
  })

  test('adds the former URL when the slug has changed', () => {
    for (const type of ['post', 'page']) {
      const urls = getUrlsToPurge(type, {
        current: { url: `${ORIGIN}/new/`, slug: 'new' },
        previous: { slug: 'old' },
      })
      assert.ok(urls.includes(`${ORIGIN}/old/`), type)
    }
  })

  test('does not guess the former URL when the permalink does not end with the slug', () => {
    const urls = getUrlsToPurge('post', {
      current: { url: `${ORIGIN}/p/123/`, slug: 'new' },
      previous: { slug: 'old' },
    })
    assert.ok(!urls.some((url) => url.includes('old')))
  })

  test('adds archives and their feeds without duplicates', () => {
    const urls = getUrlsToPurge('post', {
      current: {
        url: `${ORIGIN}/my-post/`,
        tags: [{ slug: 'a' }, { slug: 'a' }],
        authors: [{ slug: 'jane' }],
      },
      previous: { tags: [{ slug: 'a' }, { slug: 'b' }], authors: 'invalid' },
    })
    for (const expected of [
      `${ORIGIN}/tag/a/`,
      `${ORIGIN}/tag/a/rss/`,
      `${ORIGIN}/tag/b/`,
      `${ORIGIN}/author/jane/`,
    ]) {
      assert.ok(urls.includes(expected), expected)
    }
    assert.equal(urls.length, new Set(urls).size)
  })

  test('prefixes the common files with the base path', () => {
    const urls = getUrlsToPurge(
      'page',
      { current: { url: `${ORIGIN}/blog/about/` } },
      '/blog',
    )
    assert.deepEqual(urls, [
      `${ORIGIN}/blog/about/`,
      `${ORIGIN}/blog/sitemap.xml`,
      `${ORIGIN}/blog/sitemap-pages.xml`,
    ])
  })
})

describe('wasPublished', () => {
  test('returns true for published content', () => {
    assert.equal(wasPublished({ previous: { status: 'published' } }), true)
  })

  test('returns false for content that was never public', () => {
    for (const status of ['draft', 'scheduled', 'sent']) {
      assert.equal(wasPublished({ previous: { status } }), false, status)
    }
  })

  test('returns true when the status is unknown, to purge anyway', () => {
    for (const resource of [
      undefined,
      {},
      { previous: {} },
      { previous: null },
    ]) {
      assert.equal(wasPublished(resource), true)
    }
  })
})

describe('ACTIONS deletion filter', () => {
  test('only deleted actions are skipped for unpublished content', () => {
    for (const [name, { onlyIfPublished }] of Object.entries(ACTIONS)) {
      assert.equal(Boolean(onlyIfPublished), name.endsWith('Deleted'), name)
    }
  })
})

describe('purgeCache', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  const mockFetch = (handler) => {
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init })
      return handler()
    }
    return calls
  }

  test('calls the Cloudflare API and returns null on success', async () => {
    const calls = mockFetch(() => new Response('{"success":true}'))
    const zone = 'f'.repeat(32)

    assert.equal(await purgeCache({ files: ['a'] }, zone, 'token'), null)
    assert.equal(
      calls[0].url,
      `https://api.cloudflare.com/client/v4/zones/${zone}/purge_cache`,
    )
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.headers.Authorization, 'Bearer token')
    assert.deepEqual(JSON.parse(calls[0].init.body), { files: ['a'] })
  })

  test('accepts a 2xx response without JSON body', async () => {
    mockFetch(() => new Response(''))
    assert.equal(await purgeCache({}, 'z', 't'), null)
  })

  test('returns an error for HTTP errors, API errors and network errors', async () => {
    mockFetch(() => new Response('denied', { status: 403 }))
    assert.equal(await purgeCache({}, 'z', 't'), '403 denied')

    mockFetch(() => new Response('{"success":false}'))
    assert.equal(await purgeCache({}, 'z', 't'), '200 {"success":false}')

    mockFetch(() => {
      throw new Error('boom')
    })
    assert.equal(await purgeCache({}, 'z', 't'), 'network error: boom')
  })
})
