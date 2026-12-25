# Self-Hosting and Local Development

[日本語](self-hosting.ja.md) | [README](../README.md)

The server runs on Cloudflare Workers with one Durable Object. It uses no external database (D1 / R2): observations are held in a 60-minute SQLite ring in the Durable Object.

## Deploying to Your Cloudflare Account

`wrangler.jsonc` contains no Account ID, Zone ID, or custom domain route, and sets `"workers_dev": false`. Deploy in one of these ways:

- Custom domain: `CLOUDFLARE_ACCOUNT_ID=<account_id> pnpm exec wrangler deploy --domains <your-domain>`
- Enable `workers_dev` in your fork's `wrangler.jsonc` and run `pnpm exec wrangler deploy`.

Optional environment variables:

| Variable | Read by | Value | Default |
|---|---|---|---|
| `EMBERCLINE_MIN_SERIES_SAMPLES` | Server | Minimum number of observations for a model to be shown (positive integer) | `1` |
| `EMBERCLINE_DAILY_WRITE_CAP` | Server | SQLite rows written per UTC day (positive integer) | `90000` |
| `EMBERCLINE_MONTHLY_WRITE_CAP` | Server | SQLite rows written per UTC month (positive integer) | `27000000` |
| `VITE_GITHUB_REPO_URL` | Web build | `https:` or `http:` URL of the GitHub link button. `""` hides the button | `https://github.com/uyuris/embercline` |

After a write cap is reached, `POST` returns HTTP `503`, while `GET` continues.

## Local Development

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm dev:worker
```

To connect the CLI to the local server started by `pnpm dev:worker`:

```sh
sh client/install.sh --url "http://127.0.0.1:8787"
```

Server URLs require `https://`. `http://` is accepted only for the loopback hosts `127.0.0.1`, `localhost`, and `[::1]`.
