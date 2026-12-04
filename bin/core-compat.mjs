#!/usr/bin/env node
/**
 * 新しい WordPress コアに対するプラグインの互換テストを、指定したバージョンで実行する.
 *
 * CI(.github/workflows/plugin-core-compat.yml)と手元の両方から同じこのファイルを呼ぶ.
 * 実行環境は @wordpress/env(wp-env)で、依存パッケージは無い(Node 標準のみ).
 *
 * 使い方(プラグインのルートで実行する):
 *   node core-compat.mjs <command> <wp_version> [--config .core-compat.json]
 *
 * command:
 *   prepare      .wp-env.override.json を書く(コアのバージョン・依存プラグイン・デバッグ設定).
 *   start        prepare のあと wp-env start を実行し、起動したコアの版を表示・照合する.
 *                前回とコアの指定が違うときは、起動後にデータベースを初期化する(wp-env clean all).
 *   integration  tests-cli で統合テスト(PHPUnit)を実行する.
 *   smoke        管理画面とフロントを巡回し、HTTP エラーと debug.log の PHP エラーを検知する.
 *   stop         wp-env stop を実行する.
 *   all          start → integration → smoke → stop を順に実行する(手元用. 失敗しても stop する).
 *
 * wp_version の書式(2026-11-19 に実測で確認した範囲):
 *   7.2-RC2 / 7.2-beta1 / 7.1.5 / 7.1 → https://wordpress.org/wordpress-<版>.zip を core に指定する.
 *   trunk                              → WordPress/WordPress#master を core に指定する.
 *   latest                             → core を指定しない(wp-env の既定=最新の正式版).
 *
 * 設定ファイル .core-compat.json のスキーマは docs/core-compat.md を参照.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

// ---------------------------------------------------------------------------
// 定数
// ---------------------------------------------------------------------------

/** wp-env が起動する開発サイトの URL. wp-env の既定ポート 8888 を使う. */
const SITE_URL = process.env.CORE_COMPAT_SITE_URL || 'http://localhost:8888';

/** wp-env の開発サイトの管理者. wp-env の既定値(admin / password). */
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'password';

/** debug.log の中で「問題」とみなす行のパターン. */
const LOG_PROBLEM_PATTERN =
	/PHP (Fatal error|Parse error|Warning|Deprecated|Notice)|WordPress database error|Uncaught /;

/** ページの本文に出ていたら失敗とみなす文字列(WP_DEBUG_DISPLAY が false でも出るもの). */
const BODY_FATAL_MARKERS = [
	'There has been a critical error',
	'Fatal error:',
	'Parse error:',
];

// ---------------------------------------------------------------------------
// 共通のユーティリティ
// ---------------------------------------------------------------------------

/** GitHub Actions のログに出すアノテーション付きのエラー出力. */
function logError( message ) {
	console.error( process.env.GITHUB_ACTIONS ? `::error::${ message }` : `ERROR: ${ message }` );
}

/** 失敗として終了する. */
function fail( message ) {
	logError( message );
	process.exit( 1 );
}

/**
 * wp-env を実行する.
 * wp-env が PATH に無ければ npx 経由で呼ぶ(プラグインの devDependencies に入れる運用の手元用).
 *
 * @param {string[]} args  wp-env への引数.
 * @param {object}   opts  { capture: true なら標準出力を返す }.
 * @return {{status:number, stdout:string}} 終了コードと標準出力(capture 時).
 */
function wpEnv( args, { capture = false } = {} ) {
	const hasGlobal = spawnSync( 'wp-env', [ '--version' ], { stdio: 'ignore' } ).status === 0;
	const cmd = hasGlobal ? 'wp-env' : 'npx';
	const fullArgs = hasGlobal ? args : [ '--no-install', 'wp-env', ...args ];

	const result = spawnSync( cmd, fullArgs, {
		encoding: 'utf8',
		stdio: capture ? [ 'ignore', 'pipe', 'inherit' ] : 'inherit',
	} );
	return { status: result.status ?? 1, stdout: result.stdout || '' };
}

/** 引数を解釈する. */
function parseArgs( argv ) {
	const [ command, wpVersion, ...rest ] = argv;
	let config = '.core-compat.json';
	for ( let i = 0; i < rest.length; i++ ) {
		if ( rest[ i ] === '--config' && rest[ i + 1 ] ) {
			config = rest[ ++i ];
		}
	}
	return { command, wpVersion, config };
}

/** 設定ファイルを読む. 必須項目が無ければ失敗する. */
function loadConfig( path ) {
	if ( ! existsSync( path ) ) {
		fail( `設定ファイル ${ path } が見つかりません(プラグインのルートで実行してください).` );
	}
	let config;
	try {
		config = JSON.parse( readFileSync( path, 'utf8' ) );
	} catch ( e ) {
		fail( `${ path } の JSON が不正です: ${ e.message }` );
	}
	if ( ! config.slug || typeof config.slug !== 'string' ) {
		fail( `${ path } に slug(文字列)がありません.` );
	}
	return config;
}

/**
 * wp_version から wp-env の core 指定を作る.
 * 想定外の書式は、zip の URL に埋め込まれるため失敗にする(任意文字列を通さない).
 *
 * @param {string} wpVersion 例: 7.2-RC2.
 * @return {string|null} wp-env の core の値. null は wp-env の既定(最新の正式版).
 */
function coreSpec( wpVersion ) {
	if ( ! wpVersion ) {
		fail( 'wp_version を指定してください(例: 7.2-RC2).' );
	}
	if ( wpVersion === 'latest' ) {
		return null;
	}
	if ( wpVersion === 'trunk' ) {
		return 'WordPress/WordPress#master';
	}
	if ( ! /^\d+\.\d+(\.\d+)?(-(alpha|beta|RC)\d+)?$/.test( wpVersion ) ) {
		fail( `wp_version「${ wpVersion }」の書式が不正です(例: 7.2-RC2 / 7.1.5 / trunk / latest).` );
	}
	return `https://wordpress.org/wordpress-${ wpVersion }.zip`;
}

// ---------------------------------------------------------------------------
// prepare: .wp-env.override.json を書く
// ---------------------------------------------------------------------------

/**
 * 前回の .wp-env.override.json に書いた core の値を読む.
 *
 * @return {{found:boolean, core:(string|null)}} found が false なら前回の記録が無い(初回・CI・壊れた JSON).
 */
function readPreviousCore() {
	if ( ! existsSync( '.wp-env.override.json' ) ) {
		return { found: false, core: null };
	}
	try {
		const previous = JSON.parse( readFileSync( '.wp-env.override.json', 'utf8' ) );
		// latest は core: null で書いているので、キーが無い場合も null(既定)として扱う.
		return { found: true, core: previous.core ?? null };
	} catch {
		return { found: false, core: null };
	}
}

/**
 * .wp-env.override.json を書く.
 *
 * @return {{coreChanged:boolean, previousCore:(string|null)}} 前回の記録から core が変わったか(start で DB を初期化するかの判定に使う).
 */
function prepare( wpVersion, config ) {
	// 書き換える前に、前回の core を控えておく.
	const previous = readPreviousCore();

	// 依存プラグインは wp.org の zip で入れる. slug は URL に入るので書式を検査する.
	const deps = ( config.dependencies || [] ).map( ( slug ) => {
		if ( ! /^[a-z0-9-]+$/.test( slug ) ) {
			fail( `dependencies の「${ slug }」はプラグインのスラッグとして不正です.` );
		}
		return `https://downloads.wordpress.org/plugin/${ slug }.zip`;
	} );

	const override = {
		core: coreSpec( wpVersion ),
		// "." はカレント(= テスト対象のプラグイン). 依存を先に並べる必要は無い(wp-env が全て有効化する).
		plugins: [ '.', ...deps ],
		config: {
			// debug.log に出た PHP の問題を smoke で拾うための設定.
			// WP_DEBUG_DISPLAY を false にして、画面にエラーが混ざって HTML が壊れるのを避ける.
			WP_DEBUG: true,
			WP_DEBUG_LOG: true,
			WP_DEBUG_DISPLAY: false,
		},
	};
	if ( config.php_version ) {
		override.phpVersion = String( config.php_version );
	}

	// 手元で既に .wp-env.override.json を使っている場合は上書きされる(.gitignore 済みの一時ファイル扱い).
	writeFileSync( '.wp-env.override.json', JSON.stringify( override, null, '\t' ) + '\n' );
	console.log( `.wp-env.override.json を書きました(core: ${ override.core ?? '既定(latest)' }).` );

	return {
		coreChanged: previous.found && previous.core !== override.core,
		previousCore: previous.core,
	};
}

// ---------------------------------------------------------------------------
// start: wp-env の起動と、実際に起動したコアの版の確認
// ---------------------------------------------------------------------------

/**
 * 起動したコアの版を cli・tests-cli の両方で表示する.
 *
 * latest を指定したときに何の版で動いたかを、ログから確かめられるようにするため(1.4.2 で追加).
 * GitHub Actions では Step Summary(実行画面のまとめ)にも書く.
 *
 * 版を明示したとき(7.2-RC4 など)は、実際の版と一致しなければ失敗にする.
 * 指定と違う版を検査して「成功」と出るのを防ぐため.
 * 一致の判定は文字列の完全一致. zip の 7.2-RC2 を指定すると wp core version が 7.2-RC2 を返すことは
 * 2026-11-19 に実測で確認済み. latest と trunk は版を決めて指定していないので照合しない.
 *
 * @param {string} wpVersion 指定された wp_version.
 */
function reportCoreVersion( wpVersion ) {
	const actual = {};
	for ( const env of [ 'cli', 'tests-cli' ] ) {
		const { status, stdout } = wpEnv( [ 'run', env, 'wp', 'core', 'version' ], { capture: true } );
		// 標準出力の最後の空でない行を版とみなす(wp-env や WP-CLI の案内が前に混ざることがあるため).
		const lines = stdout.split( '\n' ).map( ( l ) => l.trim() ).filter( Boolean );
		actual[ env ] = status === 0 && lines.length > 0 ? lines[ lines.length - 1 ] : '(取得できませんでした)';
	}

	const message = `WordPress のバージョン: cli ${ actual.cli } / tests-cli ${ actual[ 'tests-cli' ] }(指定: ${ wpVersion })`;
	console.log( message );
	if ( process.env.GITHUB_STEP_SUMMARY ) {
		appendFileSync( process.env.GITHUB_STEP_SUMMARY, `- ${ message }\n` );
	}

	if ( wpVersion !== 'latest' && wpVersion !== 'trunk' ) {
		const mismatched = Object.entries( actual ).filter( ( [ , v ] ) => v !== wpVersion );
		if ( mismatched.length > 0 ) {
			fail(
				`起動したコアの版が指定(${ wpVersion })と一致しません: ` +
					mismatched.map( ( [ env, v ] ) => `${ env } ${ v }` ).join( ' / ' )
			);
		}
	}
}

/**
 * .wp-env.override.json を書いて wp-env を起動し、起動したコアの版を確かめる.
 *
 * 前回と core が違うときは、起動後に wp-env clean all でデータベースを初期化する(1.4.3 で追加).
 *
 * なぜ要るか: wp-env はコアのファイルを差し替えても、データベースは前回のまま使う.
 * 起動時の wp core install は、インストール済みのデータベースでは何もしない.
 * そのため、7.2-RC4 のあとに latest(7.1.5)で起動すると、7.2 の既定テーマ ipsum が
 * データベースに残り、7.1.5 にはそのテーマが無いのでトップページが 500 になった(2026-12-04 に手元で発生).
 * clean all は開発用・テスト用の両方のデータベースを空にして、wp core install と
 * プラグインの有効化をやり直す(wp-env 10.39.0 の lib/runtime/docker/index.js の clean で確認).
 *
 * | 前回の .wp-env.override.json | 前回と今回の core | 初期化 | 理由 |
 * | --- | --- | --- | --- |
 * | 無い(CI・初回) | - | しない | CI は毎回新しい環境. 手元の初回は、wp-env を手で使っていたデータを消さないため |
 * | 読めない(JSON が壊れている) | - | しない | 前回の版が分からないため. 消すより残す側に倒す |
 * | ある | 同じ(latest どうしも含む) | しない | 版が同じなら前回のデータベースのままで問題ない |
 * | ある | 違う(上げる・下げる・latest との切り替えのすべて) | する | 下げるときに壊れる. 上げるときも、前の版の状態を持ち越さないよう同じ扱いにする |
 *
 * 注意: prepare を単独で実行してから start を実行すると、start の時点では前回と同じに見えるため初期化しない.
 * 版を切り替えるときは start(または all)を直接使う.
 */
function start( wpVersion, config ) {
	const { coreChanged, previousCore } = prepare( wpVersion, config );
	if ( wpEnv( [ 'start' ] ).status !== 0 ) {
		fail( 'wp-env start が失敗しました.' );
	}
	if ( coreChanged ) {
		console.log(
			`コアの指定が前回(${ previousCore ?? '既定(latest)' })から変わったので、` +
				'wp-env clean all でデータベースを初期化します.'
		);
		// clean は内部の失敗を握りつぶして成功を返すことがある(wp-env の実装が .catch で無視している).
		// 初期化できていなければ、このあとの版の照合と smoke で検知する.
		if ( wpEnv( [ 'clean', 'all' ] ).status !== 0 ) {
			fail( 'wp-env clean all が失敗しました.' );
		}
	}
	reportCoreVersion( wpVersion );
}

// ---------------------------------------------------------------------------
// integration: tests-cli で PHPUnit
// ---------------------------------------------------------------------------

/**
 * integration.phpunit_config が無いとき、手元(対話できるとき)に限り、作成するかを聞く.
 *
 * - y: PHPUnit 設定ファイルのパスを聞き、設定ファイルへ書いて統合テストを実行する.
 * - n: 何も書かず、従来どおり警告を出して統合テストをスキップする.
 * - 対話できないとき(CI・標準入力が端末でないとき)は聞かない. 聞くと CI が止まってしまうため.
 * - 設定ファイルは JSON.stringify で書き直すので、整形(インデント・キーの並び)は変わることがある.
 *
 * `start` の後ではなく実行の最初に呼ぶ(起動に約 40 秒かかった後で聞かれるのを避けるため).
 *
 * @param {object} config     読み込み済みの設定(作成したら、この場でも更新する).
 * @param {string} configPath 設定ファイルのパス.
 */
async function ensurePhpunitConfig( config, configPath ) {
	if ( config.integration && config.integration.phpunit_config ) {
		return;
	}
	if ( ! process.stdin.isTTY || process.env.CI || process.env.GITHUB_ACTIONS ) {
		return;
	}

	const rl = createInterface( { input: process.stdin, output: process.stdout } );
	try {
		console.log( `${ configPath } に integration.phpunit_config がありません.` );

		// y / n 以外の入力は聞き直す(打ち間違いでスキップ扱いにしないため).
		let answer = '';
		while ( answer !== 'y' && answer !== 'n' ) {
			answer = ( await rl.question( '作成しますか? [y: 作成する / n: このまま進める(統合テストはスキップ)]: ' ) )
				.trim()
				.toLowerCase();
		}
		if ( answer === 'n' ) {
			return;
		}

		// プラグインのルートにある PHPUnit 設定ファイルを既定値の候補にする.
		const detected = [ 'phpunit.xml.dist', 'phpunit.xml' ].find( ( f ) => existsSync( f ) );
		const prompt = `PHPUnit 設定ファイルのパス${ detected ? `(Enter で ${ detected })` : '' }: `;
		const input = ( await rl.question( prompt ) ).trim() || detected;
		if ( ! input || ! existsSync( input ) ) {
			fail( `PHPUnit 設定ファイル「${ input || '' }」が見つかりません. 設定ファイルは変更していません.` );
		}

		config.integration = { ...( config.integration || {} ), phpunit_config: input };
		writeFileSync( configPath, JSON.stringify( config, null, '\t' ) + '\n' );
		console.log( `${ configPath } に integration.phpunit_config: "${ input }" を書きました.` );
	} catch ( e ) {
		// Ctrl+D / Ctrl+C で入力を中断したとき. スタックトレースを出さず、設定ファイルを変えずに終了する.
		if ( e && e.code === 'ABORT_ERR' ) {
			fail( '入力が中断されました. 設定ファイルは変更していません.' );
		}
		throw e;
	} finally {
		rl.close();
	}
}

function integration( config ) {
	const phpunitConfig = config.integration && config.integration.phpunit_config;
	if ( ! phpunitConfig ) {
		// 統合テストをまだ持たないプラグインは、警告だけ出して成功扱いにする(導入を段階的に進めるため).
		console.log( '::warning::.core-compat.json に integration.phpunit_config が無いため、統合テストをスキップします.' );
		return;
	}

	// wp-env はカレントのディレクトリ名で wp-content/plugins/<名前> に置く. slug ではなくディレクトリ名を使う.
	const pluginDir = basename( resolve( '.' ) );
	const { status } = wpEnv( [
		'run',
		'tests-cli',
		`--env-cwd=wp-content/plugins/${ pluginDir }`,
		'--',
		'vendor/bin/phpunit',
		'-c',
		phpunitConfig,
	] );
	if ( status !== 0 ) {
		fail( '統合テスト(PHPUnit)が失敗しました.' );
	}
}

// ---------------------------------------------------------------------------
// smoke: 巡回 + debug.log の検査
// ---------------------------------------------------------------------------

/** Set-Cookie ヘッダー群から Cookie ヘッダーの値を作る. */
function cookieHeader( cookies ) {
	return cookies.map( ( c ) => c.split( ';' )[ 0 ] ).join( '; ' );
}

/** 管理者としてログインし、Cookie ヘッダーの値を返す. */
async function login() {
	// WordPress はテスト用 Cookie が無いと「Cookie が無効」としてログインを拒否する.
	const res = await fetch( `${ SITE_URL }/wp-login.php`, {
		method: 'POST',
		redirect: 'manual',
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded',
			Cookie: 'wordpress_test_cookie=WP%20Cookie%20check',
		},
		body: new URLSearchParams( {
			log: ADMIN_USER,
			pwd: ADMIN_PASS,
			'wp-submit': 'Log In',
			testcookie: '1',
		} ),
	} );
	const cookies = res.headers.getSetCookie();
	if ( ! cookies.some( ( c ) => c.startsWith( 'wordpress_logged_in_' ) ) ) {
		fail( `管理画面へのログインに失敗しました(HTTP ${ res.status }).` );
	}
	return cookieHeader( cookies );
}

/** debug.log の全文をコンテナから取る. 無ければ空文字. */
function readDebugLog() {
	const { stdout } = wpEnv(
		[ 'run', 'cli', 'bash', '-c', 'cat /var/www/html/wp-content/debug.log 2>/dev/null || true' ],
		{ capture: true }
	);
	return stdout;
}

/**
 * debug.log を空にする.
 * 理由(2026-11-20 に実測で確認した 2 点):
 *  1. wp-env start の直後は MySQL の準備が間に合わず、プラグインに関係無い
 *     "mysqli_real_connect(): Connection refused" の警告が debug.log に残ることがある(2 回中 2 回で再現).
 *  2. debug.log は wp-env の stop / start をまたいで残るため、手元で繰り返し実行すると前回の行で誤検知する.
 * 副作用: 起動中・integration 中に出た PHP の問題は smoke では見えなくなる(integration の問題は PHPUnit 側で失敗になる).
 */
function clearDebugLog() {
	wpEnv( [ 'run', 'cli', 'bash', '-c', ': > /var/www/html/wp-content/debug.log' ], { capture: true } );
}

async function smoke( config ) {
	const urls = config.smoke_urls || [ '/' ];
	// 起動時の一過性の警告と前回の残りを除くため、巡回の直前に空にする.
	clearDebugLog();
	const cookie = await login();
	let failed = false;

	for ( const path of urls ) {
		// 先頭が "/" の相対パスだけを許可する(別ホストへ管理者の Cookie を送らないため).
		if ( ! path.startsWith( '/' ) || path.startsWith( '//' ) ) {
			fail( `smoke_urls の「${ path }」は "/" で始まる相対パスにしてください.` );
		}
		const res = await fetch( SITE_URL + path, { headers: { Cookie: cookie } } );
		const body = await res.text();
		const marker = BODY_FATAL_MARKERS.find( ( m ) => body.includes( m ) );

		if ( res.status >= 400 || marker ) {
			failed = true;
			logError( `${ path }: HTTP ${ res.status }${ marker ? `, 本文に「${ marker }」` : '' }` );
		} else {
			console.log( `OK ${ res.status } ${ path }` );
		}
	}

	// debug.log の検査. 本体以外(依存プラグイン等)が出すものは ignore_log_patterns で除外する.
	const ignore = ( config.ignore_log_patterns || [] ).map( ( p ) => new RegExp( p ) );
	const problems = [ ...new Set(
		readDebugLog()
			.split( '\n' )
			.filter( ( line ) => LOG_PROBLEM_PATTERN.test( line ) )
			.filter( ( line ) => ! ignore.some( ( re ) => re.test( line ) ) )
	) ];

	if ( problems.length > 0 ) {
		failed = true;
		logError( `debug.log に ${ problems.length } 件の問題があります:` );
		problems.forEach( ( line ) => console.error( `  ${ line }` ) );
	} else {
		console.log( 'debug.log に問題はありません.' );
	}

	if ( failed ) {
		process.exit( 1 );
	}
}

// ---------------------------------------------------------------------------
// エントリーポイント
// ---------------------------------------------------------------------------

const { command, wpVersion, config: configPath } = parseArgs( process.argv.slice( 2 ) );
const config = loadConfig( configPath );

// 統合テストを実行するコマンドでは、実行の最初に phpunit_config の有無を確かめる(手元のみ対話する).
if ( command === 'integration' || command === 'all' ) {
	await ensurePhpunitConfig( config, configPath );
}

switch ( command ) {
	case 'prepare':
		prepare( wpVersion, config );
		break;
	case 'start':
		start( wpVersion, config );
		break;
	case 'integration':
		integration( config );
		break;
	case 'smoke':
		await smoke( config );
		break;
	case 'stop':
		wpEnv( [ 'stop' ] );
		break;
	case 'all': {
		// 手元用. どこで失敗しても環境は止める.
		// fail() / smoke() は process.exit() を直接呼ぶため、try/finally では stop が走らない.
		// そこで exit イベントで stop する(exit ハンドラ内でも spawnSync は使える).
		process.on( 'exit', () => {
			wpEnv( [ 'stop' ] );
		} );
		start( wpVersion, config );
		integration( config );
		await smoke( config );
		break;
	}
	default:
		fail( `不明なコマンド「${ command }」です(prepare / start / integration / smoke / stop / all).` );
}
