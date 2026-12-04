# l2d-wp-github-update-lib 向けの必須手順

## リリース手順(絶対のルール)

**このリポジトリでバージョンをリリースするときは、以下の手順を必ず順番通りに踏むこと。**

このリポジトリには、タグ push で発火する `release.yml`(`verify-loader-version` / `publish-dist` の2 job)がある。`plugin-release.yml` と `plugin-core-compat.yml`(新しい WP コアでの互換テスト。使い方は [docs/core-compat.md](docs/core-compat.md))はこれとは別物で、他リポジトリが `workflow_call` で使う reusable workflow である。

**タグ慣習**: タグに **v 接頭辞は付けない**(素の semver。利用側プラグインと同じ慣習)。`v1.0.4` 以前は v 付きだった歴史的経緯があるが、既存タグは利用側プラグインが現に参照しているため削除しない。

**配布物(dist)**: `git subtree pull` はリポジトリ全体を取り込むため、配布対象を `dist/` に集約している。リリース時に `release.yml` の `publish-dist` job が `git subtree split --prefix=dist` で配布専用の履歴(`dist` ブランチ・`dist-X.Y.Z` タグ)を自動生成する。ベンダーコピーは `loader.php` / `class-l2d-github-updater.php` / `LICENSE` / `bin/build-zip.sh` の4ファイルのみになり、`tests/` / `.github/` / `composer.*` / `README.md` / `CLAUDE.md` などの開発用ファイルは配布されない。

1. `dist/loader.php` の `l2dwpghul_updater_register()` 第一引数(自己申告バージョン、例 `'1.0.3'`)を新しいバージョンに手動で書き換える。他の変更と混ぜず、専用コミットにする
2. 横断検索して、他に現在バージョンを指す表記が残っていないか確認する(`grep -rn "<旧バージョン>" . --exclude-dir=vendor --exclude-dir=.git`)
3. **2 つの reusable workflow の composite action 参照タグを、どちらも新バージョンへ更新する。** reusable workflow 内の相対パス参照(`uses: ./.github/actions/...`)は呼び出し元リポジトリを指すため使えず、タグ固定運用が必須。忘れやすい箇所なので毎回チェックする
   - `plugin-release.yml`: `verify-version` / `build-zip` / `release-notes`(いずれも `@X.Y.Z`)
   - `plugin-core-compat.yml`(1.4.0 から): `core-compat`(`@X.Y.Z`、3 箇所: integration / smoke / plugin-check の各ジョブ)
   - 更新後は `grep -rn "l2d-wp-github-update-lib/.github/actions" .github/workflows` で、旧バージョンの参照が残っていないことを確認する
4. PR を作成し、CI(PHP 構文チェック・Node 構文チェック・PHPCS・PHPStan・PHPUnit・build-zip スモークテスト)を通してから `main` にマージする
5. タグを打って push する(**v 接頭辞なし**): `git tag X.Y.Z && git push origin X.Y.Z`
6. **`release.yml` の両 job(`verify-loader-version` / `publish-dist`)が成功することを確認する** — タグ push で自動起動し、`dist/loader.php` の自己申告バージョンとタグが一致しないと `verify-loader-version` が `::error::` で失敗する。このリポジトリでタグを打つ際の**唯一の自動ゲート**。ここで失敗したら Release を作らず先に修正する
7. `git ls-tree -r --name-only dist-X.Y.Z` が上記4ファイルのみを返すことを確認する
8. `gh release create X.Y.Z --title X.Y.Z --notes "..."` で GitHub Release を手動作成する(ライブラリであり配布用 ZIP は不要なので、ビルド・アセット添付は行わない)

**なぜこの手順が必須か**: `dist/loader.php` の自己申告バージョン文字列は、複数プラグインが異なる版のこのライブラリを同梱していても最新版だけが起動する、というバージョン交渉ロジック(`dist/loader.php` の `l2dwpghul_updater_boot()`)の判定基準そのもの。この文字列の更新を忘れてタグだけ打つと、古いライブラリコードが新しいと誤認識され続け、静かに古い版が勝ち続ける実害に直結する(2026-08-19、WPMAR の更新機構修正の横展開調査で発見・修正済み)。

**外部 Actions の固定と ZIP 検査(1.3.0 から)**: `ci.yml` / `release.yml` / `plugin-release.yml` / `plugin-core-compat.yml` / `.github/actions/core-compat/action.yml` の外部 Actions(`actions/checkout` など)はコミット SHA で固定している(行末の `# vX.Y.Z` は版のコメント)。更新は Dependabot(`.github/dependabot.yml`、週次)の PR で行い、SHA は `git ls-remote --tags <リポジトリ>` で確認する(注釈付きタグは `^{}` の行がコミット)。`build-zip` の composite action は、生成した ZIP に `{slug}/.git/` / `{slug}/.github/` / `{slug}/tests/` / `{slug}/node_modules/` や、`.env` で終わるファイルが入っていると失敗する(`vendor/` 配下の依存パッケージ由来のファイルは対象外)。失敗したら、利用側の `.distignore` を直してからリリースし直す。

## 利用側プラグインへの反映(絶対のルール)

**このライブラリをリリースしただけでは、同梱している各プラグイン(FAUC など)には自動反映されない。** 利用側プラグインへ反映する場合は、利用側プラグインのリポジトリで以下の2箇所を必ず更新すること。

- `release.yml` の `uses: lunaluna/l2d-wp-github-update-lib/.github/workflows/plugin-release.yml@X.Y.Z` の参照タグ
- `git subtree pull --prefix=lib/l2d-updater https://github.com/lunaluna/l2d-wp-github-update-lib.git dist-X.Y.Z --squash` でベンダーコピー(`lib/l2d-updater/`)を更新(**初回のみ**既存コピーの削除 + `subtree add` し直しが必要。詳細は [README.md](README.md) 参照)

この2つを両方更新しないと、ライブラリ本体は新しくなったのに利用側は古い版のまま、という不整合が生じる。

## この文書と README.md の関係

上記の手順は [README.md](README.md) の「リリース手順」節と同一内容。人間向けの詳細説明・背景は README.md 側を正とし、この CLAUDE.md は AI セッションが自動で読み込むための複製。**手順を変更するときは両方の文書を同時に更新すること**(どちらか一方だけ更新すると、今回のライブラリ自体の不具合と同じ「二重管理のドリフト」が起きる)。
