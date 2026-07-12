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

## 実装上のハマりどころ

- **入力プロンプトと許可プロンプトの競合** — SDK は入力ジェネレータを先読みするため、ターン完了(`result` メッセージ)を待たずに次の `rl.question` を呼ぶと、`canUseTool` の y/n 確認と衝突する。Promise でターン完了を待つ握手を入れて解決している
- **`allowedTools` は `canUseTool` を無効化する** — `allowedTools` に載せたツールは自動承認され、コールバックが呼ばれない(SDK が起動時に `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` 警告を出す)。この警告を避けるため、`todo_scan` の自動承認は `allowedTools` ではなく `canUseTool` 内の分岐で行っている
- **カスタムツールの命名規則** — `mcp__<サーバー名>__<ツール名>` 形式になる(例: `mcp__helper__todo_scan`)

## スコープ外(次の学習候補)

hooks (PreToolUse)、subagent 定義、カスタム system prompt は意図的に含めていない。コアが動いてから足す。
