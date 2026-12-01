# SillyTavern Token Analytics

過去の会話ファイルと生成ごとの記録を読み込み、**入力コンテキスト**と**出力**のトークン数を集計して、平均・合計・推移をひと目で見られるようにする SillyTavern の UI 拡張機能です。サーバープラグインは使わず、ブラウザ側だけで動きます。

*English summary below.*

## 主な機能

| 機能 | 内容 |
| --- | --- |
| 会話のスキャン | 今の会話／今のキャラ（グループ）の全会話／全キャラの全会話を読み込み（同時4件・中止可・変更のない会話はキャッシュ） |
| 出力・ユーザー発言の集計 | 平均・中央値・90パーセンタイル・最大・最小・合計 |
| 生成ログ | 導入後の生成ごとに入力コンテキスト量・出力量・モデル名・時刻・コンテキスト上限を記録 |
| 過去の入力コンテキスト復元 | このブラウザに残っているプロンプト内訳（itemized prompts）から取り込み |
| 内訳 | 入力をシステム・キャラ設定・World Info・会話例・履歴・その他に分けて平均を表示 |
| 推移 | 会話の進行順（メッセージ番号）と日付で入力・出力をグラフ表示。日別の料金目安も |
| 比較 | キャラ別・モデル別・会話別の表（列クリックで並べ替え） |
| キャッシュヒット率 | API が返す使用量（usage）から計算。Claude / OpenAI 互換 / Gemini に対応 |
| 料金の目安 | 同梱の価格表（公式定価）で換算。モデルごとに上書き可 |
| 書き出し | CSV・JSON |
| `/tokenstats` | 現在の会話の要約を表示（`scope=character` / `scope=all`、`quiet=true` で表示せず値だけ返す） |

## インストール

SillyTavern の「拡張機能」→「Install extension」に、このリポジトリの URL を入力します。

```
https://github.com/GenesisOmniarch/SillyTavern-Token-Analytics
```

拡張機能パネルの **Token Analytics** から「ダッシュボードを開く」を押すと集計画面が開きます。

## データの取り方と制約

出力トークンは過去の会話ファイルから必ず取れますが、入力コンテキストは会話ファイルに残っていません。そのため入力は次のどちらかからだけ取れます。概要タブの入力カードには、入力が分かる生成の割合（**網羅率**）を必ず表示します。

| データ源 | 取れるもの | 制約 |
| --- | --- | --- |
| 会話ファイル（`/api/characters/chats`・`/api/chats/get`・`/api/chats/group/get`） | 全メッセージ、日時、モデル名、スワイプ | 入力コンテキストは入っていない |
| プロンプト内訳（IndexedDB `SillyTavern_Prompts`） | 生成ごとの入力の内訳 | そのブラウザで生成した分だけ。サイトデータ削除で消える |
| 生成時の記録（この拡張機能） | 入力コンテキスト、出力、モデル、時刻、コンテキスト上限、API の使用量 | 拡張機能を入れた後の分だけ |

- 入力の値には取得元を付けて表示します：`API`（API が返した実数）／`≈`（送信時に現在のトークナイザーで計測）／`IP`（プロンプト内訳から復元）。
- メッセージに保存済みのトークン数（`extra.token_count`、SillyTavern の「メッセージのトークン数を表示」設定が有効な場合）を優先し、無ければ現在のトークナイザーで数え直します。数え直した値には `≈` を付けます。
- 入力が不明な生成は入力の指標から外します（0 として扱いません）。
- キャラの最初の挨拶（first_mes）は生成ではないので数えません。システム・非表示・ナレーターのメッセージは標準では除外します（設定で変更可）。
- スワイプは標準では選択中のものだけ数えます（設定で全スワイプに切り替え可）。

### キャッシュヒット率について

`window.fetch` を包み、SillyTavern の生成リクエストの応答の**コピー**を読んで使用量を取り出します。本体の動作やリクエストには手を加えません。

- Claude：ストリーミングでは `message_start` / `message_delta` の usage を読みます。SillyTavern サーバーは**ストリーミングなしの応答から usage を取り除く**ため、Claude で使用量を取るにはストリーミングをオンにしてください。
- Gemini（AI Studio / Vertex）：同上（ストリーミング時のみ `usageMetadata` が届きます）。
- OpenAI 互換：ストリーミングなしは常に取得できます。ストリーミングでは提供元が最後のチャンクに usage を付けた場合のみ取得できます（OpenRouter などは付けます）。
- 使用量が返ってこない生成は「記録なし」として扱い、0% にはしません。

### 料金の目安について

実際に払った額ではなく、`prices.json` の公式定価（100万トークンあたりのドル）で換算した値です。基準日はダッシュボードに表示されます。

- 価格表は次の公式ページの標準価格（Standard）を 2026-12-01 に写したものです。推定値は入れていません。
  - Anthropic：https://platform.claude.com/docs/en/about-claude/pricing
  - OpenAI：https://developers.openai.com/api/docs/pricing
  - Google Gemini：https://ai.google.dev/gemini-api/docs/pricing
  - DeepSeek：https://api-docs.deepseek.com/quick_start/pricing
- バッチ・Flex・Priority・高速モード・データ所在地の割増、DeepSeek のオフピーク割引は使いません（DeepSeek は通常時間帯の価格）。
- キャッシュ書き込み単価は最短のもの（Anthropic は5分、OpenAI は30分）です。書き込み料金が別にない提供元では入力単価と同じにしています。
- 入力量で単価が変わるモデル（Claude Haiku 5.5 の10万超、OpenAI の27.2万超、Gemini 2.5 Pro / 3.1 Pro の20万超）は、1回の生成ごとの入力量で段階を選びます。
- 公式ページで告知されている日付つきの値上げ（Gemini 3.8 / 3.6 Flash の 2027-01-01 など）は、その日から自動で新しい単価になります。
- 価格表に無いモデル（公式の価格一覧から外れた旧モデルを含む）は推測で換算せず「価格不明」として件数を表示します。必要なら設定の「価格の上書き」で指定してください。
- キャッシュ情報がない生成は入力をすべて通常単価で計算します（実際より高めに出ます）。入力が不明な生成は出力分のみです。
- 換算額は保存せず、表示のたびに最新の価格表から計算し直します。
- モデル名はプロバイダー接頭辞（`anthropic/` など）、日付付きの版名、`:free` などを取り除き、`.` を `-` に置き換えてから**完全一致**で照合します。
- 価格は改定されることがあります。違いに気づいたら設定の「価格の上書き」に JSON で入力できます。

```json
{"my-model": {"input": 3, "output": 15, "cacheRead": 0.3, "cacheWrite": 3.75}}
```

## 保存先

すべてこのブラウザの中だけに保存されます。外部には送信しません。

- 生成ログ・スキャンのキャッシュ・トークン数のキャッシュ：IndexedDB の `TokenAnalytics`
- 設定：`extensionSettings['token-analytics']`（SillyTavern の設定としてサーバーに保存）

拡張機能パネルから生成ログの削除とキャッシュの削除ができます。

## ファイル構成

```text
SillyTavern-Token-Analytics/
├── manifest.json
├── index.js            起動、イベント登録、設定パネル、/tokenstats
├── prices.json         公式価格表
├── src/
│   ├── recorder.js     生成イベントの記録と API 使用量の読み取り
│   ├── scanner.js      会話ファイルのスキャン
│   ├── itemized.js     プロンプト内訳の取り込み
│   ├── store.js        IndexedDB への保存とキャッシュ
│   ├── tokens.js       トークン数え（キャッシュ付き）
│   ├── stats.js        集計（純粋関数）
│   ├── prices.js       価格の照合と料金計算（純粋関数）
│   ├── analytics.js    データ収集と Worker への受け渡し
│   ├── settings.js     設定
│   ├── util.js
│   └── worker.js       集計用 Web Worker
├── ui/
│   ├── settings.html
│   ├── dashboard.html
│   └── dashboard.js
├── lib/chart.umd.min.js  Chart.js 4.4.7（MIT、同梱。CDN からは読み込まない）
├── i18n/ja-jp.json
└── style.css
```

---

## English summary

Token Analytics scans past chat files and records new generations to show averages, totals and trends of **input context** and **output** tokens per chat, character, model and day — entirely in the browser (no server plugin).

- Output / user message tokens: from chat files (stored `token_count`, or re-tokenized and marked `≈`).
- Input context: from generations recorded after installation (API usage when returned, otherwise counted at send time) and from SillyTavern's prompt itemization stored in this browser. Coverage is always shown.
- Cache hit rate from API usage (Claude, OpenAI-compatible, Gemini). Claude and Gemini only return usage to the browser when streaming is on.
- Estimated cost at official list prices (`prices.json`, user-overridable). Not the amount actually paid.
- Dashboard tabs: Overview, Trend, Breakdown, Compare, Log (CSV / JSON export). Slash command `/tokenstats [scope=chat|character|all] [quiet=true]`.

Install via *Extensions → Install extension* with this repository URL.
