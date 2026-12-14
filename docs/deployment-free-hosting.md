# Free hosting deployment

This deployment uses GitHub Actions, Supabase Free PostgreSQL and Edge Functions,
and Cloudflare Pages. It is paper-only. No real-money trading or live order
endpoint is enabled.

The scheduled dashboard is polling-based. It does not provide continuous SSE or
real-time streaming. GitHub Actions runs a bounded batch every five minutes.

## 1. Supabase

1. Create a free Supabase project in the Supabase dashboard.
2. Open **Project Settings > Database** and copy the pooled PostgreSQL connection
   string. Prefer the transaction pooler URL for GitHub Actions.
3. Open **Project Settings > API** and record the project URL and service-role key.
   The service-role key is server-only and must never be put in Cloudflare Pages
   or repository files.
4. Open **Database > Tables** and confirm migrations are applied after the first
   GitHub Actions migration run.
5. Open **Edge Functions**, create a function named `api`, and deploy the contents
   of `supabase/functions/api/index.ts` from this repository using the dashboard
   editor. Enable the function without JWT verification.
6. Add Edge Function secrets:

| Secret | Required value |
|---|---|
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service-role key |
| `ALLOWED_ORIGINS` | Exact Cloudflare Pages HTTPS origin, for example `https://arbitrage.pages.dev` |
| `DATA_MODE` | `public` for real public market discovery or `demo` only for isolated demo data |
| `PUBLIC_READ_ENABLED` | `false` unless unauthenticated reads are intentionally desired |
| `TRADING_MODE` | `paper` |
| `LIVE_TRADING_ENABLED` | `false` |
| `ADMIN_PASSWORD_SHA256` | SHA-256 of the chosen operator password, with no extra newline |
| `BUILD_VERSION` | Deployment commit or release label |

Never set live execution flags to true. `EDGE_ADMIN_PASSWORD` is an alternative
for a temporary password, but `ADMIN_PASSWORD_SHA256` is recommended.

## 2. GitHub Actions secrets

Open **Repository > Settings > Secrets and variables > Actions** and add:

| Secret | Purpose |
|---|---|
| `SUPABASE_DATABASE_URL` | Pooled Supabase PostgreSQL URL, including password |
| `ADMIN_PASSWORD_HASH` | Existing Argon2id hash for API/worker settings compatibility |
| `SESSION_SECRET` | Random secret of at least 32 characters |
| `ALLOWED_ORIGINS` | Exact Cloudflare Pages origin |
| `KALSHI_API_KEY` | Optional read-only Kalshi API key |
| `KALSHI_PRIVATE_KEY` | Optional read-only Kalshi private key |
| `POLYMARKET_US_KEY_ID` | Optional read-only Polymarket US key ID |
| `POLYMARKET_US_SECRET_KEY` | Optional read-only Polymarket US secret |

Create secrets in the browser. Do not paste secrets into workflows or `.env`
files committed to Git. Optional venue credentials enable authenticated
GET-only market data and account evidence; they must never be order credentials.

Run **Free hosting scheduled scan** manually once. It runs migrations, a bounded
market-data batch, a bounded analysis/paper batch, and maintenance. The workflow
uses one non-overlapping concurrency group and is also scheduled every five
minutes.

## 3. Cloudflare Pages

1. Open Cloudflare dashboard > **Workers & Pages > Create**.
2. Select **Pages > Import an existing Git repository** and choose
   `arbitrage-engine`.
3. Use production branch `free-hosting`.
4. Set build directory `frontend/dist`.
5. Set build command `npm ci && npm run build`.
6. Set root directory `frontend`.
7. Set `VITE_API_BASE_URL` to the Supabase Edge Function API base, normally:

   `https://<project-ref>.supabase.co/functions/v1/api`

   Do not append `/api/v1`.
8. Deploy. Copy the resulting HTTPS Pages URL.
9. Update Supabase Edge `ALLOWED_ORIGINS` to the exact Pages URL.
10. Optionally add a custom Pages domain and update `ALLOWED_ORIGINS` again.

No Cloudflare Nginx proxy or paid Worker is required. The browser calls the
Supabase Edge Function directly.

## 4. Verification

After deployment:

- Open the Pages URL.
- Confirm `DEMO DATA` or `PUBLIC DATA` is expected.
- Open the Edge Function health URL:

  `https://<project-ref>.supabase.co/functions/v1/api/health/ready`

- Confirm `database == "healthy"` and `trading_mode == "paper"`.
- Log in only with the password corresponding to `ADMIN_PASSWORD_SHA256`.
- Confirm data refresh occurs approximately every five seconds, while noting
  that this is polling, not continuous streaming.
- Run the GitHub workflow manually and inspect its stage summaries and logs.

## 5. Troubleshooting

| Symptom | Check |
|---|---|
| CORS error | `ALLOWED_ORIGINS` exactly matches the Pages HTTPS origin, with no trailing slash |
| Session cookie missing | Pages and Supabase both use HTTPS; confirm Edge cookies are `Secure` and `SameSite=None` |
| Authentication required | Set `PUBLIC_READ_ENABLED=false` and log in; service-role key must remain server-only |
| Database unavailable | Verify pooled `SUPABASE_DATABASE_URL`, password, and network policy |
| Migration unavailable | Run migration job manually; confirm `alembic_version` advances to `93ad7c201b46` |
| No public venues | Verify GitHub secrets, public venue endpoints, and repository Actions logs |
| Worker unhealthy | Confirm workflow reached market-data, analysis, and maintenance stages |
| `LIVE_EXECUTION_NOT_IMPLEMENTED` | Remove live settings; keep paper and kill-switch values enforced |

The Supabase Free tier may impose database, Edge Function, or egress limits.
The GitHub Actions public-repository allowance, Supabase project limits, and
Cloudflare Pages free tier determine whether scheduled execution remains free.
