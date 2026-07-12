import {
  createSdkMcpServer,
  query,
  tool,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { z } from "zod";

const BANNER = `
██     ██ ██ ████████ ██   ██
██     ██ ██    ██    ██   ██
██  █  ██ ██    ██    ███████
██ ███ ██ ██    ██    ██   ██
 ███ ███  ██    ██    ██   ██
`;

console.log(`\x1b[38;5;205m${BANNER}\x1b[0m`);

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build"]);
const MAX_RESULTS = 200;

function scanTodos(dir: string, results: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (results.length >= MAX_RESULTS) return;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) scanTodos(full, results);
      continue;
    }
    if (!entry.isFile() || fs.statSync(full).size > 1_000_000) continue;
    fs.readFileSync(full, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (/\b(TODO|FIXME)\b/.test(line)) {
          results.push(`${full}:${i + 1}: ${line.trim()}`);
        }
      });
  }
}

const todoScan = tool(
  "todo_scan",
  "プロジェクト内のソースコードからTODO/FIXMEコメントを収集して一覧で返す",
  {
    dir: z
      .string()
      .optional()
      .describe("走査を開始するディレクトリ。省略時はカレントディレクトリ"),
  },
  async ({ dir }) => {
    const results: string[] = [];
    scanTodos(path.resolve(dir ?? "."), results);
    return {
      content: [
        {
          type: "text",
          text: results.length
            ? results.join("\n")
            : "TODO/FIXMEは見つかりませんでした",
        },
      ],
    };
  },
);

let endTurn: (() => void) | undefined;

async function* userInput(): AsyncGenerator<SDKUserMessage> {
  while (true) {
    let text: string;
    try {
      text = (await rl.question("\n> ")).trim();
    } catch {
      break; // Ctrl+C/Ctrl+D でreadlineが閉じられた場合
    }
    if (text === "exit" || text === "quit") break;
    if (!text) continue;
    const turnDone = new Promise<void>((resolve) => {
      endTurn = resolve;
    });
    yield {
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
    };
    // SDKはジェネレータを先読みするため、待たずに次のrl.questionを呼ぶと
    // canUseToolのy/n確認プロンプトと入力が競合する
    await turnDone;
  }
}

const q = query({
  prompt: userInput(),
  options: {
    systemPrompt: { type: "preset", preset: "claude_code" },
    mcpServers: {
      helper: createSdkMcpServer({
        name: "helper",
        version: "1.0.0",
        tools: [todoScan],
      }),
    },
    includePartialMessages: true,
    // allowedToolsでの自動承認はcanUseToolを素通りしてしまい
    // CLAUDE_SDK_CAN_USE_TOOL_SHADOWED警告が出るため、ここで一括判断する
    canUseTool: async (toolName, input, { title }) => {
      if (toolName === "mcp__helper__todo_scan") {
        return { behavior: "allow", updatedInput: input };
      }
      const promptText =
        title ?? `${toolName} ${JSON.stringify(input).slice(0, 120)}`;
      const answer = await rl.question(
        `\n⚠ ${promptText}\n  実行しますか? [y/n] `,
      );
      return answer.trim().toLowerCase().startsWith("y")
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: "ユーザーが拒否しました" };
    },
  },
});

for await (const msg of q) {
  if (msg.type === "system" && msg.subtype === "init") {
    console.log(`with 起動 (model: ${msg.model}) — "exit" で終了`);
  } else if (msg.type === "stream_event") {
    const ev = msg.event;
    if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") {
      process.stdout.write(`\n⏺ ${ev.content_block.name}\n`);
    } else if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
      process.stdout.write(ev.delta.text);
    }
  } else if (msg.type === "result") {
    const stats =
      msg.subtype === "success"
        ? `${msg.num_turns} turns / ${(msg.duration_ms / 1000).toFixed(1)}s / $${msg.total_cost_usd.toFixed(4)}`
        : `エラー: ${msg.subtype}`;
    process.stdout.write(`\n── ${stats}\n`);
    endTurn?.();
  }
}

rl.close();
