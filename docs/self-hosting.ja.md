# セルフホストとローカル開発

[English](self-hosting.md) | [README](../README.ja.md)

サーバーは、Cloudflare Workers と 1 つの Durable Object で動作します。外部 DB（D1 / R2）は使わず、観測は Durable Object 内の SQLite に 60 分間だけ保持します。

## 自分の Cloudflare アカウントへのデプロイ

`wrangler.jsonc` には Account ID・Zone ID・独自ドメインのルートを含めておらず、`"workers_dev": false` を設定しています。次のいずれかの方法でデプロイします。

- 独自ドメインを使う: `CLOUDFLARE_ACCOUNT_ID=<account_id> pnpm exec wrangler deploy --domains <your-domain>`
- フォーク先の `wrangler.jsonc` で `workers_dev` を有効にし、`pnpm exec wrangler deploy` を実行する。

任意の環境変数:

| 変数 | 使用箇所 | 値 | 既定値 |
|---|---|---|---|
| `EMBERCLINE_MIN_SERIES_SAMPLES` | サーバー | モデルを表示する最小の観測件数（正の整数） | `1` |
| `EMBERCLINE_DAILY_WRITE_CAP` | サーバー | UTC の 1 日に SQLite へ書き込む行数の上限（正の整数） | `90000` |
| `EMBERCLINE_MONTHLY_WRITE_CAP` | サーバー | UTC の 1 か月に SQLite へ書き込む行数の上限（正の整数） | `27000000` |
| `VITE_GITHUB_REPO_URL` | Web のビルド | GitHub リンクボタンの `https:` / `http:` URL。`""` でボタンを非表示 | `https://github.com/uyuris/embercline` |

書き込みの上限に達すると、`POST` は HTTP `503` を返し、`GET` は継続します。

## ローカル開発

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm dev:worker
```

`pnpm dev:worker` で起動したローカルのサーバーに CLI を接続するとき:

```sh
sh client/install.sh --url "http://127.0.0.1:8787"
```

サーバーの URL には `https://` を指定します。`http://` は、ループバックの `127.0.0.1`・`localhost`・`[::1]` だけに使えます。
