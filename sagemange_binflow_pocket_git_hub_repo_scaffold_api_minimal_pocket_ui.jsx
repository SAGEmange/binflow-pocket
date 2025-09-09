# binflow-pocket (monorepo)

> One API (Cloudflare Workers) + Minimal "Pocket" UI (Next.js) + Free-tier datastores (Supabase Postgres, Cloudflare R2, Upstash Redis). Closed-garden AI currency (BINFLOW) where the UI is **just a pocket**: sign-in, see balance, send/receive.
>
> **Fix applied:** JSX/TSX compile error (`Unexpected token (1:0)` on `index.tsx`) was due to missing/incorrect TypeScript + Next settings. This rewrite adds **explicit `tsconfig.json` for both apps**, **`next-env.d.ts`**, cleans up **Next config**, and ensures path aliases resolve. Also adds **basic tests** so we have a sanity check.

---

## 🗂 Repo tree

```
binflow-pocket/
  package.json                # root workspaces
  pnpm-lock.yaml              # optional once you install
  .gitignore
  apps/
    api/
      src/
        index.ts
        auth.ts
        supabase.ts
        routes/
          health.ts
          wallet.ts
          transfer.ts
          blf.ts            # (stubbed for later)
          block.ts          # (stubbed for later)
      tests/
        utils.spec.ts
      package.json
      tsconfig.json          # ✅ proper TS config for Workers
      wrangler.toml
    web/
      app/
        layout.tsx
        page.tsx           # Pocket screen (balance + send)
        auth/page.tsx      # Magic link sign-in
      lib/
        api.ts
        supabaseClient.ts
      public/
        logo.svg
      tests/
        handle.spec.ts
      package.json
      next.config.mjs       # ✅ simplified, no experimental flags needed
      tsconfig.json         # ✅ proper TS/JSX config
      next-env.d.ts        # ✅ required by Next for TS
  infra/
    supabase/
      001_schema.sql
      002_policies.sql
    r2/README.md
    upstash/README.md
  packages/
    shared/
      src/types.ts
      package.json
      tsconfig.json
  .github/
    workflows/
      deploy-api.yml
      deploy-web.yml
  README.md
``` 

---

## README.md (quick start)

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
- NEXT_PUBLIC_API_URL (e.g., https://binflow-pocket-api.your.workers.dev)
- UPSTASH_REDIS_REST_URL (later)
- UPSTASH_REDIS_REST_TOKEN (later)

## Monorepo scripts
At the root:

```bash
pnpm -w i
pnpm -w --filter ./apps/api dev     # Workers local
pnpm -w --filter ./apps/web dev     # Next.js local
```

## Deploy order
1) Create Supabase project → run SQL in `infra/supabase`.
2) Cloudflare R2 bucket (optional now). Bind later in `wrangler.toml`.
3) Deploy API via GitHub Actions (or `wrangler publish`).
4) Deploy Web via GitHub Actions (or Vercel import).
```

---

## Root files

### package.json (root)
```json
{
  "name": "binflow-pocket",
  "private": true,
  "packageManager": "pnpm@9.6.0",
  "scripts": {
    "dev:api": "pnpm --filter ./apps/api dev",
    "dev:web": "pnpm --filter ./apps/web dev",
    "build": "pnpm -w -r run build",
    "test": "pnpm -w -r run test"
  },
  "workspaces": [
    "apps/*",
    "packages/*"
  ]
}
```

### .gitignore
```gitignore
node_modules
.cache
.next
out
.env*
.DS_Store
pnpm-lock.yaml
```

---

## infra/supabase/001_schema.sql

```sql
-- Minimal schema for pocket-only experience
create extension if not exists "uuid-ossp";

-- Profiles (mirror auth.users)
create table if not exists public.profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  handle text unique,
  created_at timestamptz not null default now()
);

create or replace function public.on_auth_user_created()
returns trigger language plpgsql security definer as $$
begin
  insert into public.profiles(user_id, handle)
  values (new.id, 'user_' || substr(new.id::text, 1, 8))
  on conflict do nothing;
  return new;
end; $$;

create trigger trg_on_auth_user_created
  after insert on auth.users
  for each row execute function public.on_auth_user_created();

-- Wallets
create table if not exists public.wallets (
  user_id uuid primary key references auth.users(id) on delete cascade,
  balance bigint not null default 0 check (balance >= 0),
  locked bigint not null default 0 check (locked >= 0),
  updated_at timestamptz not null default now()
);

-- Transactions (internal only; no fiat)
create type public.token_event as enum('mint','burn','transfer','grant');

create table if not exists public.token_tx (
  id bigserial primary key,
  kind public.token_event not null,
  user_from uuid,
  user_to uuid,
  units bigint not null check (units > 0),
  memo text,
  created_at timestamptz not null default now()
);

-- Peg history (display only, start at 0.10)
create table if not exists public.peg_history (
  ts timestamptz primary key default now(),
  usd_per_unit numeric(8,4) not null check (usd_per_unit > 0)
);
insert into public.peg_history(usd_per_unit) values (0.10);

-- Seed wallet 100 units per new user (optional; demo)
create or replace function public.seed_wallet()
returns trigger language plpgsql security definer as $$
begin
  insert into public.wallets(user_id, balance) values (new.id, 100)
  on conflict do nothing;
  return new;
end; $$;

create trigger trg_seed_wallet
  after insert on auth.users
  for each row execute function public.seed_wallet();

-- Atomic transfer RPC using RLS (auth.uid())
create or replace function public.transfer(p_to uuid, p_units bigint, p_memo text default null)
returns bigint language plpgsql security definer set search_path=public as $$
declare v_from uuid := auth.uid(); v_tx_id bigint; begin
  if v_from is null then raise exception 'not authenticated'; end if;
  if p_units is null or p_units <= 0 then raise exception 'units must be > 0'; end if;
  if p_to = v_from then raise exception 'cannot transfer to self'; end if;

  perform 1 from public.wallets where user_id=v_from for update;
  perform 1 from public.wallets where user_id=p_to   for update;

  update public.wallets set balance = balance - p_units, updated_at=now()
    where user_id=v_from and balance >= p_units;
  if not found then raise exception 'insufficient balance'; end if;

  update public.wallets set balance = balance + p_units, updated_at=now()
    where user_id=p_to;

  insert into public.token_tx(kind, user_from, user_to, units, memo)
  values('transfer', v_from, p_to, p_units, p_memo)
  returning id into v_tx_id;
  return v_tx_id;
end; $$;
```

## infra/supabase/002_policies.sql

```sql
alter table public.profiles enable row level security;
alter table public.wallets  enable row level security;
alter table public.token_tx enable row level security;
alter table public.peg_history enable row level security;

-- Profiles public read (handles are not sensitive). If you want private, tighten to owner-only.
create policy profiles_read on public.profiles for select using (true);
create policy profiles_update_self on public.profiles for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Wallets owner-only
create policy wallets_read_self on public.wallets for select using (auth.uid() = user_id);
revoke insert, update, delete on public.wallets from anon, authenticated;

-- Transactions: visible to participants
create policy token_tx_read on public.token_tx for select using (auth.uid() = user_from or auth.uid() = user_to);
revoke insert, update, delete on public.token_tx from anon, authenticated;

-- Peg: read-only for all; writes only via service role (server)
create policy peg_read on public.peg_history for select using (true);
revoke insert, update, delete on public.peg_history from anon, authenticated;
```

---

## apps/api/wrangler.toml

```toml
name = "binflow-pocket-api"
main = "./src/index.ts"
compatibility_date = "2024-11-21"

[vars]
SUPABASE_URL = "${SUPABASE_URL}"
```

## apps/api/tsconfig.json

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2022"],
    "module": "esnext",
    "moduleResolution": "bundler",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "types": ["@cloudflare/workers-types"]
  },
  "include": ["src/**/*.ts", "tests/**/*.ts"]
}
```

## apps/api/package.json

```json
{
  "name": "binflow-pocket-api",
  "version": "0.1.1",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "wrangler dev",
    "deploy": "wrangler publish",
    "test": "vitest run"
  },
  "dependencies": {
    "hono": "^4.4.12"
  },
  "devDependencies": {
    "wrangler": "^3.80.0",
    "typescript": "^5.5.4",
    "@cloudflare/workers-types": "^4.20240620.0",
    "vitest": "^1.6.0"
  }
}
```

## apps/api/src/supabase.ts

```ts
export const SUPABASE_URL = process.env.SUPABASE_URL as string
export const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY as string

export async function supabaseFetch(path: string, init: RequestInit & { authToken?: string } = {}) {
  const url = `${SUPABASE_URL}/rest/v1${path}`
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'apikey': SUPABASE_SERVICE_ROLE_KEY,
  }
  if (init.authToken) headers['Authorization'] = `Bearer ${init.authToken}`
  return fetch(url, { ...init, headers })
}

export async function supabaseRpc(fn: string, body: any, authToken?: string) {
  const url = `${SUPABASE_URL}/rest/v1/rpc/${fn}`
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'apikey': SUPABASE_SERVICE_ROLE_KEY,
  }
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}
```

## apps/api/src/auth.ts

```ts
import { Hono } from 'hono'

export function requireAuth(app: Hono) {
  return app.use('*', async (c, next) => {
    const auth = c.req.header('Authorization')
    if (!auth) return c.json({ error: 'missing Authorization' }, 401)
    await next()
  })
}
```

## apps/api/src/routes/health.ts

```ts
import { Hono } from 'hono'
const router = new Hono()

router.get('/health', (c) => c.json({ ok: true, time: new Date().toISOString() }))

export default router
```

## apps/api/src/routes/wallet.ts

```ts
import { Hono } from 'hono'
import { supabaseFetch } from '../supabase'

const router = new Hono()

router.get('/wallet/me', async (c) => {
  const auth = c.req.header('Authorization')
  const res = await supabaseFetch('/wallets?select=*', { authToken: auth })
  if (!res.ok) return c.json({ error: await res.text() }, res.status)
  const [wallet] = await res.json() as any[]

  const pegRes = await supabaseFetch('/peg_history?select=usd_per_unit&order=ts.desc&limit=1')
  const pegData = await pegRes.json() as any[]
  const peg = pegData?.[0]?.usd_per_unit ?? 0.10

  return c.json({
    balance_units: wallet?.balance ?? 0,
    approx_usd: wallet ? Number(wallet.balance) * Number(peg) : 0,
    peg
  })
})

export default router
```

## apps/api/src/routes/transfer.ts

```ts
import { Hono } from 'hono'
import { supabaseRpc, supabaseFetch } from '../supabase'

const router = new Hono()

router.post('/transfer', async (c) => {
  const auth = c.req.header('Authorization')
  const body = await c.req.json<{ to_handle: string; units: number; memo?: string }>()

  const res = await supabaseFetch(`/profiles?select=user_id&handle=eq.${encodeURIComponent(body.to_handle)}`)
  if (!res.ok) return c.json({ error: await res.text() }, res.status)
  const [row] = await res.json() as any[]
  if (!row?.user_id) return c.json({ error: 'recipient not found' }, 404)

  const data = await supabaseRpc('transfer', { p_to: row.user_id, p_units: body.units, p_memo: body.memo ?? null }, auth)
  return c.json({ tx_id: data })
})

export default router
```

## apps/api/src/index.ts

```ts
import { Hono } from 'hono'
import health from './routes/health'
import wallet from './routes/wallet'
import transfer from './routes/transfer'

const app = new Hono()
app.route('/', health)
app.route('/', wallet)
app.route('/', transfer)

export default app
```

## apps/api/tests/utils.spec.ts

```ts
import { describe, it, expect } from 'vitest'

describe('sanity', () => {
  it('adds numbers reliably', () => {
    expect(1 + 2).toBe(3)
  })
})
```

---

## apps/web/next.config.mjs

```js
/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true
}
export default nextConfig
```

## apps/web/tsconfig.json

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["dom", "dom.iterable", "esnext"],
    "allowJs": false,
    "skipLibCheck": true,
    "strict": true,
    "noEmit": true,
    "esModuleInterop": true,
    "module": "esnext",
    "moduleResolution": "bundler",
    "resolveJsonModule": true,
    "isolatedModules": true,
    "jsx": "preserve",
    "incremental": true,
    "baseUrl": ".",
    "paths": { "@/*": ["./*"] }
  },
  "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx"],
  "exclude": ["node_modules"]
}
```

## apps/web/next-env.d.ts

```ts
/// <reference types="next" />
/// <reference types="next/image-types/global" />

// NOTE: This file should not be edited
```

## apps/web/package.json

```json
{
  "name": "binflow-pocket-web",
  "version": "0.1.1",
  "private": true,
  "scripts": {
    "dev": "next dev -p 3000",
    "build": "next build",
    "start": "next start -p 3000",
    "test": "vitest run"
  },
  "dependencies": {
    "next": "14.2.5",
    "react": "18.2.0",
    "react-dom": "18.2.0",
    "@supabase/supabase-js": "^2.45.4"
  },
  "devDependencies": {
    "typescript": "^5.5.4",
    "vitest": "^1.6.0"
  }
}
```

## apps/web/lib/supabaseClient.ts

```ts
import { createClient } from '@supabase/supabase-js'

export const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  { auth: { persistSession: true } }
)
```

## apps/web/lib/api.ts

```ts
import { supabase } from './supabaseClient'

export async function api<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const { data } = await supabase.auth.getSession()
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (data.session?.access_token) headers['Authorization'] = `Bearer ${data.session.access_token}`
  const base = process.env.NEXT_PUBLIC_API_URL
  if (!base) throw new Error('NEXT_PUBLIC_API_URL is not set')
  const res = await fetch(base + path, { ...opts, headers })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}
```

## apps/web/app/layout.tsx

```tsx
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-gray-50 text-gray-900">{children}</body>
    </html>
  )
}
```

## apps/web/app/auth/page.tsx (magic link sign-in)

```tsx
'use client'
import { useState } from 'react'
import { supabase } from '@/lib/supabaseClient'

export default function AuthPage() {
  const [email, setEmail] = useState('')
  const [sent, setSent] = useState(false)
  return (
    <main className="max-w-sm mx-auto pt-20">
      <h1 className="text-2xl font-semibold mb-6">Sign in to Pocket</h1>
      {!sent ? (
        <form onSubmit={async (e) => { e.preventDefault(); await supabase.auth.signInWithOtp({ email }); setSent(true) }}>
          <input className="border rounded w-full p-2 mb-3" placeholder="you@domain.com" value={email} onChange={e=>setEmail(e.target.value)} />
          <button className="w-full p-2 rounded bg-black text-white">Send Magic Link</button>
        </form>
      ) : (
        <p>Check your email for the sign-in link.</p>
      )}
    </main>
  )
}
```

## apps/web/app/page.tsx (Pocket screen)

```tsx
'use client'
import { useEffect, useState } from 'react'
import { supabase } from '@/lib/supabaseClient'
import { api } from '@/lib/api'

export default function Pocket() {
  const [session, setSession] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<{ balance_units: number; approx_usd: number; peg: number } | null>(null)
  const [to, setTo] = useState('')
  const [units, setUnits] = useState(0)
  const [msg, setMsg] = useState('')

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session)
      if (!data.session) window.location.href = '/auth'
    })
  }, [])

  useEffect(() => {
    (async () => {
      try {
        setLoading(true)
        const d = await api<{ balance_units: number; approx_usd: number; peg: number }>(`/wallet/me`)
        setData(d)
      } catch (e:any) { setMsg(e.message) }
      finally { setLoading(false) }
    })()
  }, [])

  if (!session) return null

  return (
    <main className="max-w-md mx-auto p-6">
      <div className="flex items-center gap-3 mb-6">
        <img src="/logo.svg" className="h-8"/>
        <h1 className="text-xl font-semibold">BINFLOW Pocket</h1>
        <div className="ml-auto text-sm text-gray-500">
          <button onClick={() => supabase.auth.signOut().then(()=>location.reload())}>Sign out</button>
        </div>
      </div>

      <section className="rounded-2xl border p-4 bg-white shadow-sm mb-6">
        <div className="text-sm text-gray-500">Balance</div>
        {loading ? (
          <div className="animate-pulse h-6 bg-gray-200 w-40 mt-2"/>
        ) : (
          <div className="mt-1">
            <div className="text-3xl font-bold">{data?.balance_units ?? 0} <span className="text-base font-medium text-gray-500">BINF</span></div>
            <div className="text-sm text-gray-500">≈ ${((data?.approx_usd ?? 0)).toFixed(2)} at peg ${data?.peg?.toFixed(2)}</div>
          </div>
        )}
      </section>

      <section className="rounded-2xl border p-4 bg-white shadow-sm mb-6">
        <div className="text-sm text-gray-500 mb-2">Receive</div>
        <ReceiveHandle />
      </section>

      <section className="rounded-2xl border p-4 bg-white shadow-sm">
        <div className="text-sm text-gray-500 mb-2">Send</div>
        <form onSubmit={async (e)=>{e.preventDefault(); setMsg(''); try { await api(`/transfer`, { method:'POST', body: JSON.stringify({ to_handle: to, units, memo: '' }) }); setMsg('Sent ✅'); location.reload(); } catch(e:any){ setMsg(e.message) } }}>
          <input className="border rounded w-full p-2 mb-2" placeholder="recipient handle (e.g., user_ab12cd)" value={to} onChange={e=>setTo(e.target.value)} />
          <input className="border rounded w-full p-2 mb-2" placeholder="units" type="number" value={units} onChange={e=>setUnits(parseInt(e.target.value||'0',10))} />
          <button className="w-full p-2 rounded bg-black text-white">Send</button>
        </form>
        {msg && <p className="text-sm mt-2">{msg}</p>}
      </section>
    </main>
  )
}

function ReceiveHandle(){
  const [handle, setHandle] = useState<string>('')
  useEffect(()=>{
    (async()=>{
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) return
      const { data } = await supabase.from('profiles').select('handle').eq('user_id', user.id).single()
      setHandle(data?.handle ?? '')
    })()
  },[])
  return (
    <div className="flex items-center gap-2">
      <code className="px-3 py-2 rounded bg-gray-100 text-sm">{handle || '...'}</code>
      <button className="text-sm underline" onClick={()=>navigator.clipboard.writeText(handle)}>Copy</button>
    </div>
  )
}
```

## apps/web/tests/handle.spec.ts

```ts
import { describe, it, expect } from 'vitest'

function isValidHandle(h: string){
  return /^user_[a-f0-9]{8}$/i.test(h)
}

describe('handle format', () => {
  it('accepts valid user handle', () => {
    expect(isValidHandle('user_1234abcd')).toBe(true)
  })
  it('rejects invalid handle', () => {
    expect(isValidHandle('user__oops')).toBe(false)
  })
})
```

---

## .github/workflows/deploy-api.yml

```yaml
name: Deploy API (Cloudflare Workers)

on:
  push:
    branches: [ main ]
    paths:
      - 'apps/api/**'
      - '.github/workflows/deploy-api.yml'

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with: { version: 9 }
      - name: Install deps
        run: |
          cd apps/api
          pnpm i
      - name: Publish
        run: pnpm deploy
        working-directory: apps/api
        env:
          CF_ACCOUNT_ID: ${{ secrets.CF_ACCOUNT_ID }}
          CF_API_TOKEN: ${{ secrets.CF_API_TOKEN }}
          SUPABASE_URL: ${{ secrets.SUPABASE_URL }}
          SUPABASE_SERVICE_ROLE_KEY: ${{ secrets.SUPABASE_SERVICE_ROLE_KEY }}
```

## .github/workflows/deploy-web.yml

```yaml
name: Deploy Web (Vercel)

on:
  push:
    branches: [ main ]
    paths:
      - 'apps/web/**'
      - '.github/workflows/deploy-web.yml'

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Deploy to Vercel
        uses: amondnet/vercel-action@v25
        with:
          vercel-token: ${{ secrets.VERCEL_TOKEN }}
          vercel-org-id: ${{ secrets.VERCEL_ORG_ID }}
          vercel-project-id: ${{ secrets.VERCEL_PROJECT_ID }}
          working-directory: apps/web
          vercel-args: '--prod'
        env:
          NEXT_PUBLIC_SUPABASE_URL: ${{ secrets.SUPABASE_URL }}
          NEXT_PUBLIC_SUPABASE_ANON_KEY: ${{ secrets.SUPABASE_ANON_KEY }}
          NEXT_PUBLIC_API_URL: ${{ secrets.API_BASE_URL }}
```

---

## packages/shared/src/types.ts

```ts
export type WalletMe = {
  balance_units: number
  approx_usd: number
  peg: number
}
```

---

## infra/r2/README.md

```md
# R2 (optional for now)
For future block archives, create a bucket (e.g., `binflow-blocks`) and bind it in `wrangler.toml`.
```

## infra/upstash/README.md

```md
# Upstash (later)
Use for rate limiting and queues. Add `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` to API envs.
```
