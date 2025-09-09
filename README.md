# binflow-pocket
One API (Cloudflare Workers) + Minimal "Pocket" UI (Next.js) + Free-tier datastores (Supabase Postgres, Cloudflare R2, Upstash Redis). Closed-garden AI currency (BINFLOW) where the UI is **just a pocket**: sign-in, see balance, send/receive.
```md
# BINFLOW Pocket


Minimal wallet (“pocket”) for a closed-garden AI currency. UI only shows: balance, receive handle, send form. One public API (Cloudflare Workers). Free-tier stores: Supabase (auth/db), R2 (immutable blocks later), Upstash (rate limits/queues later).


## Stack
- API: Cloudflare Workers (Hono)
- DB/Auth: Supabase Postgres + RLS
- Storage: Cloudflare R2 (future: block archive)
- Cache/Queues: Upstash Redis (later)
- UI: Next.js (Vercel)


## Environment
Create these secrets in GitHub **and** Vercel/Cloudflare where needed:
- SUPABASE_URL
- SUPABASE_ANON_KEY
- SUPABASE_SERVICE_ROLE_KEY (Workers only)
- NEXT_PUBLIC_SUPABASE_URL
- NEXT_PUBLIC_SUPABASE_ANON_KEY
- UPSTASH_REDIS_REST_URL (later)
- UPSTASH_REDIS_REST_TOKEN (later)


## Deploy order
1) Create Supabase project → run SQL in `infra/supabase`.
2) Cloudflare R2 bucket (optional now). Bind later in `wrangler.toml`.
3) Deploy API via GitHub Actions (or `wrangler publish`).
4) Deploy Web via GitHub Actions (or Vercel import).


```
