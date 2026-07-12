# with

Claude Agent SDK (TypeScript) の学習用に作った、ターミナルで動くミニコーディングエージェント。Claude Code のコア体験(対話ループ・ツール実行・許可確認)を約130行で再現している。

```
$ pnpm start

> src/main.ts のバグを直して
⏺ Read
⏺ Edit

⚠ Edit {"file_path":"...","old_string":"..."}
  実行しますか? [y/n] y
直しました。off-by-one が原因でした。
── 2 turns / 12.3s / $0.21
```

## 目的

完成度より仕組みの理解を優先する。以下の SDK の概念を、それぞれ最小の実装で1つずつ触ることがゴール。

| SDK の概念 | この実装での対応箇所 |
|---|---|
| agent loop / メッセージストリーム | REPL のメッセージ表示 (`for await (const msg of q)`) |
| streaming input 方式のセッション管理 | `query()` に渡す AsyncGenerator (`userInput()`) |
| カスタムツール定義 / in-process MCP server | `tool()` + `createSdkMcpServer()` による `todo_scan` |
| permission フロー | `canUseTool` コールバックの y/n 確認 |

## 構成

- **対話型 REPL** — 1つの `query()` にユーザー入力を AsyncGenerator で流し込む streaming input 方式。応答テキストは `includePartialMessages: true` の `stream_event` で逐次表示する
- **ツール** — Read/Write/Edit/Bash/Glob/Grep などの組み込みツールをそのまま利用。カスタムツールは `todo_scan`(プロジェクト内の TODO/FIXME コメント収集)の1個だけ
- **許可制御** — Write/Edit/Bash などの実行前に `canUseTool` で「実行しますか? [y/n]」を確認。`todo_scan` は副作用がないので `canUseTool` 内で自動承認
- **認証** — マシンにログイン済みの Claude サブスクリプション認証を SDK が自動で使う(`ANTHROPIC_API_KEY` 不要)

## 実行

```bash
pnpm install
pnpm start   # = tsx src/main.ts (ビルド不要)
```

`exit` または `quit` で終了。

## コード解説

ソースは `src/main.ts` の1ファイルだけ。上から順に5つのブロックでできている。

```
1. バナー表示と readline の準備
2. カスタムツール todo_scan の定義
3. ユーザー入力を流し込む AsyncGenerator (userInput)
4. query() の起動と設定 (エージェント本体)
5. メッセージ表示ループ (for await)
```

全体の流れを図にするとこう。

```
あなた                    with (main.ts)                Claude Agent SDK
  │                           │                              │
  │ "> " に入力 ──────────▶ userInput() が yield ────────▶ query() に届く
  │                           │                              │ Claudeが考える
  │                           │      ◀── stream_event ────── │ (文字を少しずつ)
  │  画面に文字が流れる ◀──── │                              │
  │                           │      ◀── canUseTool ──────── │ ツールを使いたい!
  │ [y/n] に答える ──────▶  allow / deny ────────────────▶ │
  │                           │      ◀── result ──────────── │ ターン完了
  │                           │ endTurn() で次の入力へ        │
```

### 1. バナーと readline

起動時にピンクの「WITH」を表示して、`node:readline/promises` で対話の入り口を作る。`\x1b[38;5;205m` はターミナルの色指定(256色パレットの205番=ピンク)で、`\x1b[0m` が色のリセット。

### 2. カスタムツール `todo_scan`

SDKの `tool()` に4つ渡すとツールが1個できる。

```typescript
const todoScan = tool(
  "todo_scan",                 // ① ツール名
  "TODO/FIXMEコメントを...",    // ② 説明文 — Claudeはこれを読んで「いつ使うか」を判断する
  { dir: z.string().optional()... },  // ③ 引数の型 (zod) — Claudeが正しい形で呼べるように
  async ({ dir }) => ({ ... }),        // ④ 実際の処理 — 普通のTypeScript関数
);
```

中身の `scanTodos()` はただの再帰的なファイル走査で、SDKとは無関係の普通のコード。つまり **「ツールを作る」= 「普通の関数を書いて、名前・説明・引数の型を添えてClaudeに渡す」** ということ。

これを `createSdkMcpServer()` で包んで `query()` に渡すと、プロセス内MCPサーバーとして登録され、Claudeから `mcp__helper__todo_scan` という名前で見えるようになる(`mcp__<サーバー名>__<ツール名>` の命名規則)。

### 3. `userInput()` — 入力を流し込むAsyncGenerator

このプログラムの心臓部。`query()` には文字列ではなく **AsyncGenerator** を渡していて、これが「1回の質問で終わりではなく、会話を続けられる」理由(streaming input方式)。

```typescript
async function* userInput(): AsyncGenerator<SDKUserMessage> {
  while (true) {
    const text = await rl.question("\n> ");   // ① 入力を待つ
    yield { type: "user", message: {...} };   // ② SDKに1メッセージ渡す
    await turnDone;                            // ③ ターン完了まで待つ ← 重要
  }
}
```

③がこのコードで一番非自明なところ。SDKはジェネレータを**先読み**するので、`yield` した直後に次のループへ進み、`rl.question("> ")` が始まってしまう。するとClaudeがツール許可を求めてきたとき、`canUseTool` 側の `rl.question("[y/n]")` と入力の奪い合いになる。

そこで `endTurn` という「合図用のPromise」を用意して、後述のメッセージ表示ループ(セクション5)が `result` メッセージ(ターン完了)を受け取ったら `endTurn?.()` を呼ぶ、という握手をしている。これで「Claudeの返事が終わるまで次の `> ` を出さない」が保証される。

### 4. `query()` — エージェント本体の起動

```typescript
const q = query({
  prompt: userInput(),   // 入力源 = さっきのジェネレータ
  options: { ... },
});
```

options の4つがそれぞれ設定していること:

| オプション | 何をしているか |
|---|---|
| `systemPrompt: { preset: "claude_code" }` | Claude Codeと同じsystem promptを使う。コーディングエージェントらしい振る舞いはここから来る |
| `mcpServers: { helper: ... }` | `todo_scan` を登録。Read/Edit/Bashなどの組み込みツールは何もしなくても最初から使える |
| `includePartialMessages: true` | 応答を「完成後に一括」ではなく「生成中に少しずつ」(`stream_event`)受け取る。逐次表示のため |
| `canUseTool: async (...) => ...` | Claudeがツールを使う**直前**に毎回呼ばれる関門。`allow` を返せば実行、`deny` なら中止 |

`canUseTool` の中では、副作用のない `todo_scan` だけ即 `allow` し、それ以外(Write/Bashなど)は `[y/n]` で人間に聞く。**エージェントに勝手にファイルを書き換えさせない安全装置**がこの1つのコールバックで実現できている。

### 5. メッセージ表示ループ

`query()` の戻り値は非同期イテレータで、SDKからのメッセージが順番に流れてくる。`for await` で受け取り、種類ごとに表示を変えるだけ。

| メッセージ | いつ来るか | このコードの反応 |
|---|---|---|
| `system` (init) | 起動時に1回 | モデル名を表示 |
| `stream_event` (text_delta) | Claudeが文字を生成するたび | そのまま画面に流す |
| `stream_event` (tool_use開始) | ツールを使い始めたとき | `⏺ ツール名` を表示 |
| `result` | ターン完了時 | 統計(ターン数/時間/コスト)を表示し、`endTurn?.()` で③を解放 |

まとめると、**withが自前で書いているのは「入出力とツール1個と許可確認」だけ**で、エージェントの本体(考える・ツールを選ぶ・ループする・コンテキストを管理する)は全部SDKの中にある。

## 実装上のハマりどころ

- **入力プロンプトと許可プロンプトの競合** — SDK は入力ジェネレータを先読みするため、ターン完了(`result` メッセージ)を待たずに次の `rl.question` を呼ぶと、`canUseTool` の y/n 確認と衝突する。Promise でターン完了を待つ握手を入れて解決している
- **`allowedTools` は `canUseTool` を無効化する** — `allowedTools` に載せたツールは自動承認され、コールバックが呼ばれない(SDK が起動時に `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` 警告を出す)。この警告を避けるため、`todo_scan` の自動承認は `allowedTools` ではなく `canUseTool` 内の分岐で行っている
- **カスタムツールの命名規則** — `mcp__<サーバー名>__<ツール名>` 形式になる(例: `mcp__helper__todo_scan`)

## スコープ外(次の学習候補)

hooks (PreToolUse)、subagent 定義、カスタム system prompt は意図的に含めていない。コアが動いてから足す。
