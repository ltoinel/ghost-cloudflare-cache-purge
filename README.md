<p align="center">
  <img src="doc/logo.svg" alt="Ghost Cloudflare Cache Purge logo" width="128" height="128">
</p>

<h1 align="center">ghost-cloudflare-cache-purge</h1>

<p align="center">
  <strong>Purge the Cloudflare cache of your Ghost blogs as soon as you publish.</strong>
</p>

<div align="center">

[![CI](https://github.com/ltoinel/ghost-cloudflare-cache-purge/actions/workflows/ci.yml/badge.svg)](https://github.com/ltoinel/ghost-cloudflare-cache-purge/actions/workflows/ci.yml)
[![Version](https://img.shields.io/github/package-json/v/ltoinel/ghost-cloudflare-cache-purge?label=version)](package.json)
[![License: MIT](https://img.shields.io/github/license/ltoinel/ghost-cloudflare-cache-purge)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Ghost](https://img.shields.io/badge/Ghost-Webhooks-15171A?logo=ghost&logoColor=white)](https://ghost.org/docs/webhooks/)
[![Tests: node:test](https://img.shields.io/badge/tests-node%3Atest-339933?logo=nodedotjs&logoColor=white)](test/)
[![Linted with ESLint](https://img.shields.io/badge/lint-ESLint-4B32C3?logo=eslint&logoColor=white)](eslint.config.js)
[![Code style: Prettier](https://img.shields.io/badge/code_style-Prettier-F7B93E?logo=prettier&logoColor=black)](.prettierrc)

</div>

A simple Cloudflare Worker to purge cached pages when a post or a page is published, updated, unpublished or deleted from the Ghost CMS administration pages.

## 🗺️ Architecture

```mermaid
flowchart LR
    editor(["✍️ Editor"])
    visitors(["👥 Visitors"])

    subgraph origin["Your server"]
        ghost["👻 Ghost CMS"]
    end

    subgraph cloudflare["Cloudflare"]
        worker["⚙️ Purge Worker"]
        api["🔌 Cloudflare API"]
        cache[("🗄️ Edge cache")]
    end

    editor -- "1 · Publish / update<br/>unpublish / delete" --> ghost
    ghost -- "2 · Signed webhook<br/>POST /ZONE_ID/action" --> worker
    worker -- "3 · purge_cache" --> api
    api -- "4 · Invalidate URLs" --> cache
    visitors -- "5 · HTTP requests" --> cache
    cache -.->|Cache miss| ghost

    classDef cf fill:#F38020,stroke:#C25F0F,color:#FFFFFF
    classDef gh fill:#15171A,stroke:#15171A,color:#FFFFFF
    classDef person fill:#E8EAED,stroke:#5F6368,color:#202124
    class worker,api,cache cf
    class ghost gh
    class editor,visitors person
```

1. An editor publishes, updates, unpublishes or deletes a post or a page in Ghost.
2. Ghost calls the worker with a webhook signed with a shared secret (`X-Ghost-Signature`).
3. The worker checks the signature, computes the URLs to purge and calls the Cloudflare API.
4. Cloudflare removes these URLs from its edge cache.
5. The next visitor gets the fresh content from Ghost, which is then cached again.

<details>
<summary>Request lifecycle in the worker</summary>

```mermaid
sequenceDiagram
    autonumber
    participant G as 👻 Ghost
    participant W as ⚙️ Purge Worker
    participant C as 🔌 Cloudflare API

    G->>W: POST /ZONE_ID/action + X-Ghost-Signature
    W->>W: Validate method, content type, zone ID and action
    alt Invalid request
        W-->>G: 400 / 405
    end
    W->>W: Verify the HMAC-SHA256 signature
    alt Invalid signature
        W-->>G: 401
    end
    alt Published or updated
        W->>W: Compute the URLs (post, homepage, sitemaps, RSS, archives)
        loop Batches of 30 URLs
            W->>C: purge_cache (files)
        end
    else Unpublished or deleted
        W->>C: purge_cache (purge_everything)
    end
    alt Purge succeeded
        W-->>G: 200 OK
    else Cloudflare error
        W-->>G: 502
    end
```

</details>

## ❓ Why

With this worker you can run your Ghost blog with a `Cache Everything` Page Rule on Cloudflare and serve all content (including HTML pages) from Cloudflare's cache. This allows you to reduce the resources used on your server and deliver pages more quickly with more scalability.

When a post or a page changes, a Ghost webhook triggers this worker to purge the related URLs from the Cloudflare cache.

This project is a fork of 'milgradesec/ghost-cache-purge-worker'.

This fork **supports multiple Ghost sites** in different **Cloudflare Zones ID**. Useful if you manage multiple Ghost projects!

## 📙 Usage

### 🔑 Create an API token on Cloudflare

Go to your Cloudflare account and create an API token with the `Zone.Cache Purge` permission, limited to the zones of your Ghost sites.

### 📦 Install Wrangler

Install the dependencies (including the Wrangler command line):

```shell
npm install
```

Login for the first time with your Cloudflare account:

```shell
npx wrangler login
```

### 🚀 Deploy Worker

The worker needs two secrets:

| SECRET                 | VALUE                                                                        |
| ---------------------- | ---------------------------------------------------------------------------- |
| `CF_API_TOKEN`         | The Cloudflare API token created above                                       |
| `GHOST_WEBHOOK_SECRET` | A random secret shared with the Ghost webhooks (e.g. `openssl rand -hex 32`) |

```shell
npx wrangler secret put CF_API_TOKEN
npx wrangler secret put GHOST_WEBHOOK_SECRET
```

Publish the script to Cloudflare:

```shell
npm run deploy
```

### 🪝 Set up Ghost integration

Go to Ghost admin Settings --> Integrations and create a new custom integration named `Cloudflare Cache Purge`.

Add the following webhooks at the bottom of the custom integration page. For each webhook, set the **Secret** field to the value of `GHOST_WEBHOOK_SECRET`: the worker rejects any request without a valid `X-Ghost-Signature`.

| EVENT                  | URL                                                                            |
| ---------------------- | ------------------------------------------------------------------------------ |
| Post published         | `https://YOUR-WORKER-SUBDOMAIN.workers.dev/CLOUDFLARE_ZONE_ID/postPublished`   |
| Published post updated | `https://YOUR-WORKER-SUBDOMAIN.workers.dev/CLOUDFLARE_ZONE_ID/postUpdated`     |
| Post unpublished       | `https://YOUR-WORKER-SUBDOMAIN.workers.dev/CLOUDFLARE_ZONE_ID/postUnpublished` |
| Post deleted           | `https://YOUR-WORKER-SUBDOMAIN.workers.dev/CLOUDFLARE_ZONE_ID/postDeleted`     |
| Page published         | `https://YOUR-WORKER-SUBDOMAIN.workers.dev/CLOUDFLARE_ZONE_ID/pagePublished`   |
| Published page updated | `https://YOUR-WORKER-SUBDOMAIN.workers.dev/CLOUDFLARE_ZONE_ID/pageUpdated`     |
| Page unpublished       | `https://YOUR-WORKER-SUBDOMAIN.workers.dev/CLOUDFLARE_ZONE_ID/pageUnpublished` |
| Page deleted           | `https://YOUR-WORKER-SUBDOMAIN.workers.dev/CLOUDFLARE_ZONE_ID/pageDeleted`     |

What is purged:

- **Post published or updated**: the homepage, the post (and its former URL if the slug has changed), the sitemaps, the RSS feed, and the tag and author archives with their RSS feeds.
- **Page published or updated**: the page (and its former URL if the slug has changed), `sitemap.xml` and `sitemap-pages.xml`.
- **Post or page unpublished or deleted**: the whole zone, because Ghost no longer sends the public URL of the content. Deleting a draft or a scheduled post or page purges nothing, since it was never cached.

If Ghost is installed in a subdirectory (e.g. `https://example.com/blog/`), add the `root` parameter to the webhook URLs: `.../CLOUDFLARE_ZONE_ID/postUpdated?root=/blog`.

### ⚙️ Configure Ghost caching

By default Ghost doesn't send any caching header for the frontend pages and the content API.
You can override this default behaviour by adding a JSON configuration block in the configuration file of Ghost:

```json
"caching": {
    "contentAPI": {
      "maxAge": 86400
    },
    "frontend": {
      "maxAge": 86400
    }
}
```

### ✅ Check that everything works

Start by updating an existing post with new content. Check that the content appears on the web page.
If you have any issue, you can enable the logs with the "Begin log stream" button in the "Logs" tab of the worker.

## 🛠️ Development

```shell
npm install          # Also installs the Git pre-commit hook
npm test             # Unit and integration tests (node:test)
npm run lint         # ESLint
npm run format       # Prettier
```

The pre-commit hook (Husky + lint-staged) runs ESLint and Prettier on the staged files, then the tests. The GitHub Actions workflow runs the lint and the tests on every push to `main` and on pull requests. The worker is deployed manually with `npm run deploy`.

## 🔗 References

- https://www.geeek.org/ghost-cloudflare-integration/

## 📜 License

MIT License
