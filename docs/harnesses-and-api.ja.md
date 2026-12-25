# ハーネスと HTTP API

[English](harnesses-and-api.md) | [README](../README.ja.md)

スクリプトから集計を JSON で取得する方法と、CLI から `agy` のログを読めない環境から観測を送信する方法です。

| 環境 | 送信 | 取得 |
|---|---|---|
| `agy` を実行する環境に CLI を導入している | 実装は不要です。`Stop` フックか既定実行が送信します | [既定実行](#既定実行) |
| 取得だけをする | なし | [`--read-only` または `GET /api/v1/weather`](#送信なしの取得) |
| CLI から `agy` のログを読めない | [`POST /api/v1/observations`](#http-api-での送信) または [`--record`](#--record-での送信) | [`--read-only` または `GET /api/v1/weather`](#送信なしの取得) |

## 集計の取得

### 既定実行

モードのフラグを付けずに CLI を実行します。`agy` のログから未送信の観測を送信し、最新の `WeatherSnapshot` JSON を標準出力へ返します。

```sh
embercline --resolution 5 --window 60 --region self
```

直近 60 分以内に更新された `agy` トランスクリプト（または `--transcript <path>` 指定ファイル）を読み、未送信の有効観測があれば最大 64 件単位のバッチで `POST /api/v1/observations`（`{ "observations": [...] }`）へ送信します。最終チャンクのみ `query` を添えて最新 `WeatherSnapshot` JSON を標準出力へ返し、未送信が 0 件のときは `GET /api/v1/weather` で同一形式の JSON を返します。`state.json` のカーソルは HTTP `2xx` で受理されたチャンク末尾までのみ進むため、送信失敗分は次回実行時に再送対象として残ります。`Stop` フックと同じ `state.json` を参照し、標準入力は読みません。

`Stop` フックの登録の有無にかかわらず使えます。一方が送信した応答を、他方が再び送信することはありません。

### 送信なしの取得

```sh
EMBERCLINE_URL="https://embercline.uyuris.dev" \
  embercline --read-only --resolution 5 --window 60 --region self
```

`--read-only` はトランスクリプトや `state.json` を読み書きせず `GET` のみ実行します。HTTP API を直接呼ぶ場合:

```sh
curl -fsSL "https://embercline.uyuris.dev/api/v1/weather?resolution_minutes=5&window_minutes=60&region=self"
```

`region=self`（CLI では `--region self`）は、リクエストの接続元の地域を選びます。地域は観測を記録するときと同じ方法で判定し、応答の `filters.region` に判定後の地域名を返します。特定の地域を読むときは `APAC`・`NAM`・`EUR`・`OTHER` を指定します。

### 経過時間での絞り込み

前回リクエストからの経過秒（`0..3600` の整数）を指定すると、その秒数を含む区間だけを集計します。

```sh
curl -fsSL "https://embercline.uyuris.dev/api/v1/weather?model=gemini-4-neon&region=self&resolution_minutes=5&gap_seconds=420"
embercline --read-only --model gemini-4-neon --region self --resolution 5 --gap 420
```

`resolution_minutes=5` で `gap_seconds=420` を指定すると、`300..600` 秒の区間が対象になります。`gap_hit_rate` はその区間のヒット率です。`gap_hit_rate` は `total_samples` と合わせて読んでください。ヒットが 1 件だけでも `1` になります。区間に観測が無いときは、`total_samples: 0`・`gap_hit_rate: null`・`series: []` を返します。

`gap_seconds`（CLI では `--gap`）を指定しないとき、`gap_hit_rate` は `null` です。JavaScript では `null` と数値を比較してもエラーにならず、`null >= 0.8` は `false` になります。`gap_seconds` を指定し、`null` でないことを確認してから率を比較してください。

### WeatherSnapshot

`APAC` から接続して `--resolution 5 --window 60 --region self` を実行したときの返却例（抜粋）です。`buckets` には観測が 1 件以上ある経過時間の区間だけが昇順で入り、未観測の区間は省略されます。

```json
{
  "generated_at": "2026-12-22T03:00:00.000Z",
  "window_minutes": 60,
  "resolution_minutes": 5,
  "filters": {
    "model": null,
    "region": "APAC",
    "gap_seconds": null,
    "gap_bucket_seconds": null
  },
  "caller_region": "APAC",
  "available_models": ["gemini-4-neon", "gemini-4-carbon"],
  "available_regions": ["APAC", "NAM", "EUR"],
  "total_samples": 412,
  "evicted_samples": 0,
  "evicted_context_samples": 0,
  "gap_hit_rate": null,
  "series": [
    {
      "model": "gemini-4-neon",
      "region": "APAC",
      "total_samples": 268,
      "buckets": [
        {
          "gap_min_seconds": 0,
          "gap_max_seconds": 300,
          "hits": 91,
          "total": 96,
          "hit_rate": 0.9479
        },
        {
          "gap_min_seconds": 1800,
          "gap_max_seconds": 2100,
          "hits": 11,
          "total": 24,
          "hit_rate": 0.4583
        }
      ]
    }
  ],
  "context_series": [
    {
      "model": "gemini-4-neon",
      "context_tokens_band": "32k_128k",
      "total_samples": 183,
      "buckets": [
        {
          "gap_min_seconds": 0,
          "gap_max_seconds": 300,
          "hits": 72,
          "total": 75,
          "hit_rate": 0.96
        }
      ]
    }
  ]
}
```

- `window_minutes` — 集計対象の時間幅（分、`5..60`）。現在進行中の分スロットと直前 `window_minutes - 1` 分スロットの合計 `window_minutes` 個を対象とします。
- `resolution_minutes` — 経過時間バケットの幅（分、`1..10`）。
- `filters` — 適用した条件（未指定は `null`）。`gap_seconds` は指定した秒数、`gap_bucket_seconds` は対象になった区間 `[開始秒, 終了秒]` です。`region=self` のとき、`region` は判定後の地域名です。
- `caller_region` — リクエストの接続元の地域。`region` の絞り込みに関係なく返します。
- `evicted_samples` / `evicted_context_samples` — モデル数、または 60 分全体の集計キー数の上限に達したために、`series` / `context_series` の集計から取り除かれた、`window_minutes` 内の観測件数です。絞り込みの条件では変わりません。
- **最小表示サンプル数**: 既定 `1` 件（環境変数 `EMBERCLINE_MIN_SERIES_SAMPLES` で変更可能）未満のモデルは、`window_minutes` 内の集計結果（`available_models`・`available_regions`・`series`・`context_series`・`total_samples`・`gap_hit_rate`）に含まれません。
- `gap_hit_rate` — `gap_seconds` で選んだ区間のヒット率。`gap_seconds` を指定しないときと、区間に観測が無いときは `null` です。
- `series[]` — モデルと観測地域ごとの集計です。`total_samples`・`gap_hit_rate`・`available_models`・`available_regions` は、この集計から求めます。
- `context_series[]` — モデルと、直前の総入力トークン数の区分（`context_tokens_band`）ごとの集計です。`region` の絞り込みは働かず、全地域の合計を返します。ほかの絞り込みは `series` と同じです。区分が無い観測は含みません。
- `series[].buckets[]` / `context_series[].buckets[]`:
  - `gap_min_seconds` / `gap_max_seconds` — 前回リクエストからの経過秒区間。
  - `hits` / `total` / `hit_rate` — 時間幅全体のヒット数・総数・ヒット率。

## 観測の送信

この節の方法は、`agy` を実行する環境から分離したコンテナなど、CLI から `agy` のログファイルを読めない環境で使います。`state.json` に保存した読み取り位置は使いません。同じ応答のログを `Stop` フックや既定実行も読む環境では、1 回の応答が 2 件として集計されます。この環境に CLI を導入するときは、`--no-hook` を付けます。

アカウント登録と API キーは不要です。記録した観測は、最初の 1 件から `GET /api/v1/weather` と Web 画面に反映されます。

`"dry_run": true`（CLI では `--test-send`）を付けると、サーバーは観測を記録せずに解釈結果を返します。以下の例はこの形式です。

### 観測の項目

観測 1 件に使えるキーは次のとおりです。未知のキーと範囲外の値には、HTTP `400` を返します。

| キー | 値 |
|---|---|
| `model` | 必須。前後の空白を除いて小文字にし、末尾の `-(minimal\|low\|medium\|high\|xhigh)` を 1 回だけ除いた名前が、`^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$`（2〜64 文字）に一致すること |
| `gap_seconds` | 必須。`0..3600` の整数。同じ会話の前回のリクエストの開始から、今回のリクエストの開始までの秒数 |
| `age_seconds` | `0..3600` の整数。応答が送信の何秒前に起きたか。サーバーは該当する分に集計します。省略時は `0` |
| `cache_hit` | 真偽値。直前の総入力の過半をキャッシュから読めたかどうか |
| `context_tokens_band` | 任意。同じ会話の直前の応答の総入力トークン数の区分。`"0_32k"`（32,000 未満）・`"32k_128k"`（32,000 以上 128,000 未満）・`"128k_256k"`（128,000 以上 256,000 未満）・`"256k_plus"`（256,000 以上）のいずれか |
| `previous_total_input_tokens` | `4101` 以上の整数。同じ会話の直前の応答の総入力トークン数 |
| `total_input_tokens` | `previous_total_input_tokens` 以上の整数。その応答の総入力トークン数 |
| `cache_read_tokens` | `0` 以上 `total_input_tokens` 以下の整数。キャッシュから読み取った入力トークン数 |

`cache_hit` か、トークン数の 3 項目すべてのどちらかを指定します。トークン数を指定すると、サーバーは `cache_read_tokens` が `previous_total_input_tokens` の 50% を超える場合に `cache_hit` を `true` と判定します（50% ちょうどは `false`）。そのターンで新しく加えた入力の量は、結果に影響しません。

`cache_hit` を指定して `context_tokens_band` を省略した観測は、`series` だけに集計されます。トークン数を指定すると、サーバーが `previous_total_input_tokens` から区分を判定し、`series` と `context_series` の両方に集計します。このとき `context_tokens_band` も指定する場合は、同じ区分でなければ HTTP `400` を返します。サーバーはトークン数の値を保存しません。

どちらの総入力も、キャッシュの読取分と書込分を含みます。`agy` のトランスクリプトでは、応答の `input_tokens + cache_read_tokens` が総入力です。

`previous_total_input_tokens` は `4101` 以上を指定します。`agy`（Gemini 4）では、キャッシュが有効なときも、入力の末尾の約 2,048 トークンが毎回再計算されます。直前の総入力が 4,100 トークン以下だと、キャッシュから読んだ量が過半に届かず、キャッシュが残っていたかどうかを判定できないためです。

地域は、接続元の大陸コード（`cf.continent`）からサーバーが判定します。`AS`（アジア）と `OC`（オセアニア）は `APAC`、`NA`（北米）は `NAM`、`EU`（欧州）は `EUR`、`AF`（アフリカ）・`SA`（南米）・`AN`（南極）などそのほかは `OTHER` です。

### HTTP API での送信

導入は不要です。

**最短 3 項目:**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"dry_run":true,"observation":{"model":"gemini-4-neon","gap_seconds":420,"cache_hit":true}}'
```

**トークン数:**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"dry_run":true,"observation":{"model":"gemini-4-neon","gap_seconds":420,"previous_total_input_tokens":6000,"total_input_tokens":6500,"cache_read_tokens":4800}}'
```

**複数の観測（1 リクエスト 1〜64 件、ボディ上限 16 KiB）:**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"dry_run":true,"observations":[{"model":"gemini-4-neon","gap_seconds":120,"cache_hit":true},{"model":"gemini-4-neon","gap_seconds":600,"previous_total_input_tokens":5000,"total_input_tokens":9000,"cache_read_tokens":4000}]}'
```

**最初の例に対する応答:**

```json
{
  "accepted": true,
  "recorded": false,
  "accepted_count": 1,
  "normalized_model": "gemini-4-neon",
  "normalized_models": ["gemini-4-neon"],
  "region": "APAC",
  "interpreted": [
    {
      "model": "gemini-4-neon",
      "region": "APAC",
      "gap_seconds": 420,
      "gap_bucket_seconds": [420, 480],
      "cache_hit": true,
      "context_tokens_band": null
    }
  ]
}
```

- `recorded` — `dry_run` が `true` のときは `false`、観測を記録したときは `true` です。
- `interpreted[]` — 送信順に、観測 1 件につき 1 要素を返します。正規化後の `model`、接続元から判定した `region`、`gap_seconds` と該当する 1 分単位の集計区間（`gap_bucket_seconds`）、ヒット判定（`cache_hit`）、直前の総入力トークン数の区分（`context_tokens_band`、無ければ `null`）を含みます。

**記録を開始するには**、`"dry_run": true` を外して実測値を送信します。応答の項目は同じで、`"recorded": true` になります。

トップレベルに `"query": {}`（またはフィルタ条件）を添えると、同じ応答に現在の `snapshot` を含めて返します。`query` には `GET /api/v1/weather` と同じ 5 項目（`resolution_minutes`・`window_minutes`・`model`・`region`・`gap_seconds`）を指定できます。`dry_run` のとき、`snapshot` に送信した値は含まれません。

### HTTP 400 の応答

不正な観測が 1 件でもあると、そのリクエストの観測は 1 件も記録されません。`errors` には、不正な観測がすべて入ります。

```json
{
  "error": "invalid_request",
  "message": "Invalid observations: 2 of 3. First: index 1, gap_seconds: must be an integer between 0 and 3600",
  "errors": [
    {
      "index": 1,
      "field": "gap_seconds",
      "reason": "must be an integer between 0 and 3600"
    },
    {
      "index": 2,
      "field": "cache_read_tokens",
      "reason": "must not exceed total_input_tokens"
    }
  ]
}
```

- `errors[].index` — `observations` の中の位置（`0` 始まり。単件の `observation` では `0`）。
- `errors[].field` — 不正な項目。受け付けていないキーを含む場合は `"unknown"`、観測がオブジェクトでない場合は `"observation"` です。
- `errors[].reason` — その項目が満たす必要のある条件。1 件の観測に不正な項目が複数あれば、項目ごとに 1 要素になります。
- 不正な JSON、65 件以上の観測、不正な `query` など、観測の検証より前に拒否したときは、`errors` は空の配列です。理由は `message` に入ります。
- 送信された値と、受け付けていないキーの名前は、応答に含まれません。

### `--record` での送信

`--record` は、同じ会話の前回の応答と比べて、1 コマンドで観測を 1 件送信します。CLI が会話ごとに前回の応答を保存し、経過時間と直前の総入力を計算します。計算と除外を自分で行うときは、[HTTP API](#http-api-での送信) を使います。

`Stop` フックの登録中は、同じ応答をフックが送信するため、送信と保存の前にエラーで終了します。`--record --test-send` は登録中も使えます。

API のリクエストの直前に時刻を保存し、応答が終わるたびに 1 回実行します。1 ターンの中で API を複数回呼び出すときは、応答ごとに開始時刻を保存して実行します。

```sh
STARTED_AT=$(date +%s)
# ここで API のリクエストを送信し、応答の終了を待つ
embercline --record --conversation "$CONVERSATION_ID" \
  --started-at "$STARTED_AT" --model "$MODEL" --total-input-tokens "$TOTAL_INPUT_TOKENS" --cache-read-tokens "$CACHE_READ_TOKENS" --detach
```

次の例は、記録せずに判定だけを確認します。この会話で最初の応答なので、`first_turn` と表示されます。

```sh
embercline --record --conversation example --started-at "$(date +%s)" \
  --model gemini-4-neon --total-input-tokens 6500 --cache-read-tokens 4800 --test-send
```

- 送信する項目は、`model`・`gap_seconds`・`age_seconds`・`cache_hit`・`context_tokens_band` です。トークン数の値は送信しません。
- 並行する会話ごとに異なる名前を渡してください。名前もその SHA-256 も、サーバーへ送信しません。
- `--started-at` は必須です。リクエストの開始時刻を、整数の Unix 秒で指定します。未来の時刻と、3600 秒を超える過去の時刻はエラーになり、送信も保存もしません。
- 計測できない応答は送信しません。`--detach` を付けないときは `{"skipped": true, "reason": "<理由>"}` を出力し、終了コード 0 で終わります。理由は `first_turn`（今回の開始の前 60 分以内に始まった前回のリクエストが無い、または前回の送信に失敗した）・`model_mismatch`（effort の変更を含む）・`input_tokens_decreased`・`input_too_short`（直前の総入力が 4,100 トークン以下）・`gap_out_of_range`（前回のリクエストの開始が今回より後）です。
- `--total-input-tokens` と `--cache-read-tokens` には、[観測の項目](#観測の項目)の `total_input_tokens` と `cache_read_tokens` と同じ値を指定します。
- `--test-send` を付けると、記録せずに連続した応答の判定を確認できます。`--test-send` なしで保存した同じ会話の記録は変わりません。

`--detach` は応答を出力しないため、`--test-send` と同時に指定するとエラーになります。`--detach` で送った結果は、`--status` の `last_record` で確認できます。

### 独自フック

次の除外のうち、設定変更以外は `--record` が判定します。ほかの方法で送信する場合と、フックで設定変更を検知できる場合は、自分で除外してください。

- **自己起因ミスの除外**: 会話の初回応答、モデル・effort 変更直後、設定変更直後、および総入力トークン数（`total_input_tokens`）が直前の応答（`previous_total_input_tokens`）より減少したターンは送信対象から除外してください。
- **短い対話の除外**: 直前の総入力が 4,100 トークン以下のターンは送信対象から除外してください。`cache_hit` の形式ではサーバーがトークン数を確認できないため、この形式で送るときも同じです。
- **範囲外の観測を送信前に除外**: `gap_seconds` が `0..3600` の範囲外の観測（1 時間を超えて席を空けた後の最初の応答など）と、送信する時点で発生から 3600 秒を超えた観測（`age_seconds`）は、送信対象から除外してください。除外した分も読み取り位置を進めると、未送信の先頭に残りません。
- **ターン単位のバッチ送信またはデタッチ起動**: 1 ターン分の複数ステップを `{ "observations": [...] }` へまとめて送るか、`--detach` で独立セッションへ切り離して起動すると、フック終了時の通信中断を避けられます。未送信の観測は、1 リクエストあたり 64 件以内かつ 16 KiB 以内に分けて送信してください。
- **HTTP `2xx` 受理後のカーソル更新**: HTTP `2xx` を受け取るたびに、そのリクエストに含めた分だけローカルの読み取り位置を進めてください。
- **同じ内容で再送するのは一時的な失敗だけ**: HTTP `429`・`5xx`・通信エラーのときは、同じリクエストを再送できます。HTTP `400` は同じ内容で再送しても受理されないため、`errors[].index` が示す観測を除くか、送信を止めてください。
- **`User-Agent` の明示**: クライアントを識別できる `User-Agent`（例: `my-harness/1.0`）を付けて送信してください。Cloudflare でホストしたサーバーでは、Python の `urllib` など一部の HTTP ライブラリの既定値が、Browser Integrity Check により HTTP `403` で拒否されることがあります。同梱 CLI は、固定の値 `embercline-client` を送信します。

## エンドポイント

- `GET /api/v1/health` — `200 {"ok":true,"service":"embercline"}` を返します。
- `POST /api/v1/observations` — `Content-Type: application/json` を必須とし（ボディ上限 16 KiB、非 JSON は `415`、クロスオリジンブラウザヘッダ付きは `403`）、`{ observation, query?, dry_run? }` または `{ observations: [1..64], query?, dry_run? }` を受け取り、`{ accepted, recorded, accepted_count, normalized_model, normalized_models, region, interpreted }`（`query` 指定時は `snapshot` を同梱）を返します。`dry_run: true` のときは記録せずに `recorded: false` を返します。不正なリクエストには HTTP `400` と `{ error, message, errors: [{ index, field, reason }] }` を返します。クライアント単位のレート制限はどちらの形式にも適用されます。記録する送信は、接続元ごとに 60 分あたり 300 リクエストまで受け付けます。制限を超えると、HTTP `429` と、再送できるまでの秒数を示す `Retry-After` を返します。
- `GET /api/v1/weather` — `WeatherSnapshot` を返します（`?resolution_minutes=1..10&window_minutes=5..60&model=...&region=APAC|NAM|EUR|OTHER|self&gap_seconds=0..3600`、20 秒キャッシュ、クライアント単位の上限到達時は HTTP `429`＋`Retry-After`）。
- `OPTIONS /api/v1/{health,observations,weather}` — 読み取り用 CORS ヘッダ（`Access-Control-Allow-Origin: *`・`Access-Control-Allow-Methods: GET, HEAD, OPTIONS`）付きで `204` を返します。
- `/api/*` のすべての応答に、サーバーが配布している CLI のバージョンを示す `X-Embercline-Client-Version` ヘッダが付きます。
