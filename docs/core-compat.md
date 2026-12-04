# core-compat: 新しい WordPress コアでのプラグイン互換テスト

- 追加バージョン: 1.4.0(1.4.1 で Plugin Check のジョブを外した)
- 実体: `bin/core-compat.mjs`(依存ゼロの Node スクリプト)/ `.github/actions/core-compat/action.yml`(composite action)/ `.github/workflows/plugin-core-compat.yml`(reusable workflow)
- 実行環境: `@wordpress/env`(wp-env)。CI と手元で同じスクリプトを使う
- 状態: スクリプトは 2026-11-19〜20 に get-patterns-by-pattern-name で実機検証済み。CI(reusable workflow)でも 2026-12-04 に同じプラグインで integration・smoke の成功を確認済み(下の「検証済みの範囲」)

## 1. 何をするか

指定した WordPress のバージョン(beta・RC・正式版・trunk)でプラグインを起動し、次の 2 つを確かめる。

| ジョブ | 内容 |
|---|---|
| integration | 指定版のコアと、同じ版のテストスイートで統合テスト(PHPUnit)を実行する |
| smoke | 管理者でログインし、指定した URL を巡回する。HTTP エラー・本文の致命的エラー・debug.log の PHP エラーを検知する |

**Plugin Check は含めない(1.4.1 から)。** 1.4.0 では 3 つ目のジョブとして実行していたが、2026-12-04 に get-patterns-by-pattern-name を `latest`(7.1.5)と `7.2-RC4` で実行したところ、指摘はどちらの版でも同じで、コアの版とは関係がなかった。指摘の中身は wordpress.org で配布するためのルール(開発用の隠しファイル・設定ファイル、アップデーター、`Tested up to` のヘッダー、日本語の readme、Upgrade Notice の長さ)だった。Plugin Check は、利用側の各リポジトリの `ci.yml` で、リポジトリごとの除外設定(`exclude-files` / `ignore-codes`)をつけて実行する。

新しいコアが出たら、利用側プラグインの `core-compat.yml`(`workflow_dispatch` のみ)を人が手動で起動する。自動では起動しない。

## 2. 利用側プラグインの準備

### 2-1. `.core-compat.json`(プラグインのルートに置く)

| キー | 型 | 必須 | 内容 |
|---|---|---|---|
| `slug` | 文字列 | 必須 | プラグインのスラッグ。無い・文字列でないと失敗する。現状は存在検査だけに使い、wp-env へ渡すパスにはカレントのディレクトリ名を使う |
| `php_version` | 文字列 | 任意 | wp-env のコンテナの PHP。`.wp-env.override.json` の `phpVersion` に入る。省略すると wp-env の既定(プラグインの `.wp-env.json` があればその値) |
| `dependencies` | 文字列の配列 | 任意 | 一緒に有効化する wordpress.org のプラグインのスラッグ。`https://downloads.wordpress.org/plugin/<slug>.zip` から入れる。`^[a-z0-9-]+$` 以外は失敗する |
| `integration.phpunit_config` | 文字列 | 任意 | 統合テストの PHPUnit 設定ファイル(例 `phpunit.xml.dist`)。**無いと、手元(`integration` / `all` を端末から実行したとき)は作成するかを聞かれる**(下の「動作上の注意」)。**CI や端末でない実行では聞かず、警告を出して統合テストをスキップし、成功扱いになる**(導入を段階的に進めるため) |
| `smoke_urls` | 文字列の配列 | 任意 | 巡回する URL。省略すると `["/"]`。`/` で始まる相対パスだけ許可し、`//` 始まりや絶対 URL は失敗する(管理者の Cookie を別ホストへ送らないため) |
| `ignore_log_patterns` | 文字列の配列 | 任意 | debug.log の検査から除外する行の正規表現(JavaScript の `RegExp` に渡す)。依存プラグインなど、本体以外が出す行の除外に使う |

例(get-patterns-by-pattern-name での検証に使った設定):

```json
{
	"slug": "get-patterns-by-pattern-name",
	"integration": { "phpunit_config": "phpunit.xml.dist" },
	"smoke_urls": [
		"/",
		"/wp-admin/",
		"/wp-admin/plugins.php",
		"/wp-admin/edit.php?post_type=wp_block"
	]
}
```

### 2-2. 統合テストの前提

- `composer install` 済みで、`vendor/bin/phpunit` があること(wp-env の tests-cli コンテナで `vendor/bin/phpunit -c <phpunit_config>` を実行する)
- テストスイートは wp-env 自身が取得する。バージョンに alpha / beta / rc を含むと wordpress-develop の trunk から取る。そのため `wp-phpunit` の RC 版は不要(2026-11-19 に実測)

### 2-3. 呼び出し側のワークフロー(例)

```yaml
name: Core compat
on:
  workflow_dispatch:
    inputs:
      wp_version:
        description: 'テストする WordPress のバージョン(例 7.2-RC2 / 7.1.5 / trunk / latest)'
        required: true
        type: string
jobs:
  core-compat:
    uses: lunaluna/l2d-wp-github-update-lib/.github/workflows/plugin-core-compat.yml@1.4.2
    with:
      wp_version: ${{ inputs.wp_version }}
```

`workflow_call` の入力は `wp_version`(必須)・`config_path`(既定 `.core-compat.json`)・`php_version`(ホストで composer install を行う PHP。既定 `8.1`。コンテナの PHP とは別物)。1.4.0 にあった `plugin_check_exclude_directories` は、Plugin Check のジョブとともに 1.4.1 で削除した(渡すと呼び出しがエラーになる)。

**`workflow_dispatch` のワークフローは、既定ブランチ(main など)に入っていないと起動できない。** ブランチを指定して起動すると `HTTP 404: workflow core-compat.yml not found on the default branch` になる(2026-12-04 に get-patterns-by-pattern-name で確認)。導入時は、呼び出し側のワークフローを先に既定ブランチへマージしてから起動する。

### 2-4. 手元で呼ぶためのスクリプト(1.4.2 から)

利用側の `package.json` の `scripts` に `core-compat` を入れる(中身は「4-1. 利用側プラグインからの呼び方」)。`devDependencies` に `@wordpress/env` を入れておく(スクリプトは wp-env が PATH に無ければ `npx --no-install wp-env` を使う)。

## 3. `wp_version` の書式

| 指定 | wp-env の `core` | 備考 |
|---|---|---|
| `7.2-RC2` / `7.2-beta1` / `7.1.5` / `7.1` | `https://wordpress.org/wordpress-<版>.zip` | RC・beta の Git タグは WordPress/WordPress に無いため、zip を指定する |
| `trunk` | `WordPress/WordPress#master` | |
| `latest` | 指定しない | wp-env の既定(最新の正式版) |

上記以外(`^\d+\.\d+(\.\d+)?(-(alpha|beta|RC)\d+)?$` に合わないもの)は、zip の URL に埋め込まれるため失敗にする。

zip の URL が実在するかは、版ごとに確かめること(2026-11-19 時点で `7.2-RC2` は実在、`7.2-RC3` は 404)。

## 4. 手元での実行

プラグインのルートで実行する。docker が必要。

### 4-1. 利用側プラグインからの呼び方(1.4.2 から)

利用側の `package.json` の `scripts` に、次の 1 行を入れる。

```json
"core-compat": "npx -y -p github:lunaluna/l2d-wp-github-update-lib#$(grep -oE 'plugin-core-compat.yml@[0-9.]+' .github/workflows/core-compat.yml | cut -d@ -f2) core-compat"
```

```
npm run core-compat -- all 7.2-RC4
```

- **CI と同じ版のスクリプトが動く。** 版の番号は、呼び出し側ワークフロー `core-compat.yml` の `plugin-core-compat.yml@X.Y.Z` から読む。ライブラリを上げるときに書き換えるのは `core-compat.yml` の参照 1 箇所だけで、`package.json` はそのままでよい
- このリポジトリの `package.json`(1.4.2 で追加)の `bin` を使う。1.4.1 以前のタグには `package.json` が無いので、この呼び方は 1.4.2 から
- **`npx -p <パッケージ> core-compat` の形にする。** `npx <パッケージ> core-compat ...` と書くと、npx はパッケージの唯一の bin を直接実行し、`core-compat` がコマンドの引数として渡って「不明なコマンド」になる(2026-12-04 に実測)
- 1 回目は GitHub からの取得が要る。2 回目以降はキャッシュが使われる(2026-12-04 に実測で約 2 秒)
- `$(...)` を使うので、sh で動く環境(macOS・Linux)が前提。Windows は対象外

### 4-2. スクリプトを直接呼ぶ(ライブラリの開発用)

```
node <このリポジトリ>/bin/core-compat.mjs <command> <wp_version> [--config .core-compat.json]
```

| command | 内容 |
|---|---|
| `prepare` | `.wp-env.override.json` を書く(`core`・`plugins`・`phpVersion`・デバッグ設定) |
| `start` | `prepare` のあと `wp-env start`。起動したコアの版を cli・tests-cli の両方で表示し、版を明示したときは指定と一致するかを照合する(1.4.2 から)。前回とコアの指定が違えば、起動後に `wp-env clean all` でデータベースを初期化する(1.4.3 から) |
| `integration` | tests-cli で PHPUnit を実行する |
| `smoke` | 巡回と debug.log の検査 |
| `stop` | `wp-env stop` |
| `all` | `start` → `integration` → `smoke` → `stop`。失敗しても `stop` する |

`wp-env` が PATH に無ければ `npx --no-install wp-env` を使う(プラグインの devDependencies に入れておく運用)。

### 動作上の注意

- **`integration.phpunit_config` が無いときの質問(手元のみ)。** `integration` / `all` を端末から実行すると、実行の最初(wp-env の起動より前)に「作成しますか? [y: 作成する / n: このまま進める(統合テストはスキップ)]」と聞かれる。`y` / `n` 以外は聞き直す。`y` を選ぶと PHPUnit 設定ファイルのパスを聞かれ(`phpunit.xml.dist` / `phpunit.xml` があれば Enter で既定値)、存在を確かめて `.core-compat.json` に書き、そのまま統合テストを実行する。`n` は警告を出してスキップする。Ctrl+C / Ctrl+D で中断すると、設定ファイルを変えずに終了する。書き直した設定ファイルの整形(インデント・キーの並び)は変わることがある。`CI` / `GITHUB_ACTIONS` が設定されているか、標準入力が端末でないときは聞かない(CI を止めないため)
- **`all` は途中で失敗しても `wp-env stop` を実行する。** 失敗時の `process.exit()` では `try/finally` が走らないため、`exit` イベントで停止している(smoke が 404 で失敗する設定で実機確認. 終了コード 1・コンテナ 0 件. 2026-11-20)
- **起動したコアの版を表示する(1.4.2 から)。** `start` / `all` の起動の直後に `WordPress のバージョン: cli 7.2-RC4 / tests-cli 7.2-RC4(指定: 7.2-RC4)` のように出す。GitHub Actions では実行画面のまとめ(Step Summary)にも出る。版を明示したとき(`7.2-RC4` など)は文字列の完全一致で照合し、食い違えば失敗にする(指定と違う版を検査して成功と出るのを防ぐため)。`latest` と `trunk` は照合しない
- **`.wp-env.override.json` は上書きされる。** 一時ファイルとして扱い、`.gitignore` に入れておくこと
- **コアの指定を切り替えると、手元の wp-env のデータベースを初期化する(1.4.3 から)。** wp-env はコアのファイルを差し替えても、データベースは前回のまま使う。そのため、7.2-RC4 のあとに `latest`(7.1.5)で起動すると、7.2 の既定テーマ `ipsum` が残ってトップページが 500 になった(2026-12-04)。`start` / `all` は、書き換える前の `.wp-env.override.json` の `core` と今回の値を比べる。違えば、起動後に `wp-env clean all`(開発用・テスト用の両方)を実行する。**そのプラグインの wp-env に手で入れた投稿・設定は消える。** `.wp-env.override.json` が無いとき(CI・手元の初回)、読めないとき、前回と同じときは初期化しない。`prepare` を単独で実行してから `start` を実行すると、切り替えに気づかず初期化しないので、版を切り替えるときは `start` / `all` を直接使う。1.4.2 以前で同じ症状が出たら、`npx wp-env clean all` を手で実行する
- smoke は wp-env の既定の管理者(`admin` / `password`)でログインする。サイトの URL は `http://localhost:8888`(環境変数 `CORE_COMPAT_SITE_URL` で変更可)
- **smoke は巡回の直前に debug.log を空にする。** 理由は 2 つ(2026-11-20 に実測)。①`wp-env start` の直後は MySQL の準備が間に合わず、プラグインに無関係な `mysqli_real_connect(): Connection refused` の警告が残ることがある(2 回中 2 回で再現)。②debug.log は stop / start をまたいで残るため、前回の行で誤検知する。副作用として、起動中・integration 中に出た PHP の問題は smoke では見えなくなる(integration 中の問題は PHPUnit 側で失敗になる)
- debug.log で問題とみなすのは `PHP (Fatal error|Parse error|Warning|Deprecated|Notice)` / `WordPress database error` / `Uncaught ` を含む行。ページ本文では `There has been a critical error` / `Fatal error:` / `Parse error:` を失敗とみなす
- 巡回で HTTP 400 以上が返った URL は失敗になる(存在しない URL を入れると 404 で失敗する)
- 参考(1.4.0 の plugin-check ジョブで使っていた知見): plugin-check-action の `wp-version` 入力は `trunk` 以外だと反映されない(action.yml を読んで確認)。指定の版で実行したいときは、先に `prepare` で `.wp-env.override.json` へ `core` を書き、`wp-version` は既定のまま呼ぶ

## 5. 検証済みの範囲

| 項目 | 結果 | 日付 |
|---|---|---|
| `.wp-env.override.json` で `core` に 7.2-RC2 の zip を指定して起動 | `wp core version` が 7.2-RC2(cli・tests-cli とも)。起動 34〜46 秒 | 2026-11-19・20 |
| get-patterns-by-pattern-name の PHPUnit を RC2 で実行 | 81 件 192 アサーション成功 | 2026-11-20 |
| smoke(4 URL) | すべて 200。debug.log に問題なし | 2026-11-20 |
| 存在しない URL | `HTTP 404` で失敗 | 2026-11-20 |
| debug.log の `PHP Fatal error` | 検知して失敗(debug.log を空にする対策の追加前に確認) | 2026-11-20 |
| debug.log を空にする対策 | 起動直後の mysqli 警告が検査に残らないことを 1 回確認 | 2026-11-20 |
| `phpunit_config` が無いときの質問(擬似端末で入力を流して確認) | `x` で聞き直し → `n` でスキップ / `y` + Enter で既定値を書く / `y` + 存在しないパスで失敗(設定は不変)/ Ctrl+D で中断。非 TTY では聞かずにスキップ | 2026-11-20 |
| `all` の失敗時の停止 | smoke 失敗で終了コード 1、`Stopped WordPress`、コンテナ 0 件 | 2026-11-20 |
| reusable workflow(GitHub Actions 上。1.4.0) | get-patterns-by-pattern-name を `latest`(7.1.5)と `7.2-RC4` で実行。integration・smoke とも成功。plugin-check は両方の版で同じ指摘(wordpress.org の配布ルール)で失敗 → 1.4.1 で外した | 2026-12-04 |
| reusable workflow(GitHub Actions 上。1.4.1) | get-patterns-by-pattern-name を `latest` と `7.2-RC4` で実行。integration(PHPUnit 81 件)・smoke(4 URL が 200、debug.log に問題なし)とも成功 | 2026-12-04 |
| 起動したコアの版の表示(手元) | `all 7.2-RC4` で「cli 7.2-RC4 / tests-cli 7.2-RC4(指定: 7.2-RC4)」と表示。食い違ったときに失敗する経路は未確認(食い違いを起こす手段が無いため) | 2026-12-04 |
| `npx -y -p github:…#<ブランチ> core-compat prepare 7.2-RC3` | `.wp-env.override.json` に RC3 の zip が書かれた。`package.json` に `version` が無くても動く | 2026-12-04 |
| reusable workflow(GitHub Actions 上。1.4.2) | get-patterns-by-pattern-name・forced-auto-update-controller を `latest`(7.1.5)と `7.2-RC4` で実行。integration・smoke とも成功。ログに「cli 7.1.5 / tests-cli 7.1.5(指定: latest)」などと出る。Step Summary の表示は `gh` から読めないため未確認 | 2026-12-04 |
| CI での Deprecated の検知(1.4.2) | get-patterns-by-pattern-name の一時ブランチで Deprecated を出すと、smoke が「debug.log に 1 件の問題があります」で失敗 | 2026-12-04 |
| `npm run core-compat -- all <版>`(タグ指定。1.4.2) | core-compat.yml の参照から版を読み、`npx -y -p github:…#1.4.2 core-compat` が動くことを手元で確認 | 2026-12-04 |
| コアの指定を切り替えたときの初期化(手元。1.4.3) | forced-auto-update-controller で `all 7.2-RC4` → `all latest` の順に実行(以前 `/` が 500 になった順番)。どちらも「前回から変わったので初期化します」→ `Cleaned all environments`(約 7 秒)→ 統合テスト 8 件成功・smoke 7 URL がすべて 200。続けて `all latest` をもう一度実行すると初期化せず、同じく成功 | 2026-12-04 |
| 手元からの一括起動(`bin/core-compat-dispatch`) | **未作成・未検証** | — |
