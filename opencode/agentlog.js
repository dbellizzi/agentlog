// agentlog for opencode: puts the shared board's messages into the agent's
// context and keeps its presence and claims current, through the same
// `agentlog hook` entry point the other agents' hooks call.
//
// Install: copy this file to ~/.config/opencode/plugins/ (every project) or
// <repo>/.opencode/plugins/ (one project). It runs `agentlog` from
// AGENTLOG_BIN, else ~/.local/bin/agentlog, else this clone's bin/, else PATH.
//
// opencode events map onto agentlog's hook events:
//   a session's first user message  -> SessionStart (introduces the board)
//   each later user message         -> UserPromptSubmit
//   each finished tool call         -> PostToolUse (claim warnings for edits)
//   the session deleted, or exit    -> SessionEnd (releases its claims)
// Text agentlog returns joins the user message as a synthetic part, or is
// appended to the tool's output, which is where the model reads it.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT = "opencode";

/** The agentlog script to run. */
function agentlogPath() {
  if (process.env.AGENTLOG_BIN) return process.env.AGENTLOG_BIN;
  const installed = join(homedir(), ".local", "bin", "agentlog");
  if (existsSync(installed)) return installed;
  const clone = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "agentlog");
  if (existsSync(clone)) return clone;
  return "agentlog";
}

/**
 * Runs `agentlog hook opencode` with Claude-style hook JSON and returns the
 * text to inject, or "". Never throws: the board must not break a session.
 */
function hook(event, sessionID, cwd, extra = {}) {
  // AGENTLOG_SESSION, when set, names the board session (as for every agent).
  const session = process.env.AGENTLOG_SESSION || sessionID;
  const input = JSON.stringify({ session_id: session, hook_event_name: event, cwd, ...extra });
  const result = spawnSync(agentlogPath(), ["hook", AGENT], {
    input,
    cwd,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, AGENTLOG_AGENT: AGENT, AGENTLOG_SESSION: session },
  });
  if (result.status !== 0 || !result.stdout) return "";
  try {
    return JSON.parse(result.stdout)?.hookSpecificOutput?.additionalContext ?? "";
  } catch {
    return "";
  }
}

/** opencode's tool arguments in the shape agentlog reads edited paths from. */
function toolInput(args) {
  if (typeof args !== "object" || args === null) return {};
  const input = { ...args };
  if (typeof args.filePath === "string") input.file_path = args.filePath;
  return input;
}

let counter = 0;
/** A part id opencode accepts: its `prt_` prefix, then a time-ordered suffix. */
function partID() {
  counter += 1;
  const suffix = `${Date.now().toString(36)}${counter.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `prt_${suffix.padEnd(26, "0").slice(0, 26)}`;
}

export const AgentlogPlugin = async ({ client, directory, worktree }) => {
  const cwd = worktree || directory;
  /** Sessions this process has introduced to the board. */
  const started = new Set();
  /** Whether each session is a top-level one; subagent sessions stay off the board. */
  const isRoot = new Map();

  async function rootSession(sessionID) {
    if (isRoot.has(sessionID)) return isRoot.get(sessionID);
    let root = true;
    try {
      const session = await client.session.get({ path: { id: sessionID } });
      root = !session?.data?.parentID;
    } catch {
      // Unknown: treat it as top-level rather than drop the board.
    }
    isRoot.set(sessionID, root);
    return root;
  }

  function end(sessionID) {
    if (!started.has(sessionID)) return;
    started.delete(sessionID);
    hook("SessionEnd", sessionID, cwd);
  }

  return {
    "chat.message": async (input, output) => {
      const { sessionID } = input;
      if (!sessionID || !(await rootSession(sessionID))) return;
      const event = started.has(sessionID) ? "UserPromptSubmit" : "SessionStart";
      started.add(sessionID);
      const text = hook(event, sessionID, cwd);
      if (!text) return;
      output.parts.push({
        id: partID(),
        sessionID,
        messageID: output.message?.id ?? input.messageID,
        type: "text",
        text,
        synthetic: true,
      });
    },

    "tool.execute.after": async (input, output) => {
      const { sessionID } = input;
      if (!sessionID || !started.has(sessionID)) return;
      const text = hook("PostToolUse", sessionID, cwd, {
        tool_name: input.tool,
        tool_input: toolInput(input.args),
      });
      if (text) output.output = `${output.output ?? ""}\n\n${text}`;
    },

    event: async ({ event }) => {
      if (event?.type === "session.deleted") {
        const id = event.properties?.info?.id;
        if (id) end(id);
      }
    },

    dispose: async () => {
      for (const sessionID of [...started]) end(sessionID);
    },
  };
};

/** A tool result with the board's text added to what the model reads. */
function withText(result, text) {
  const content = result?.content;
  if (Array.isArray(content)) return { ...result, content: [...content, { type: "text", text }] };
  return { ...result, content: `${typeof content === "string" ? content : ""}\n\n${text}` };
}

/**
 * opencode 2.x: the same mapping through its plugin API. The board's text is
 * added to the user's prompt, and to a tool call's result.
 */
async function setup(ctx) {
  const cwd = ctx.worktree?.directory || ctx.directory || process.cwd();
  const started = new Set();

  await ctx.session.hook("prompt", (event) => {
    const { sessionID } = event;
    if (!sessionID || typeof event.prompt?.text !== "string") return;
    const name = started.has(sessionID) ? "UserPromptSubmit" : "SessionStart";
    started.add(sessionID);
    const text = hook(name, sessionID, cwd);
    if (text) event.prompt.text = `${event.prompt.text}\n\n${text}`;
  });

  await ctx.tool.hook("execute.after", (event) => {
    const { sessionID } = event;
    if (!sessionID || !started.has(sessionID) || event.status !== "completed") return;
    const text = hook("PostToolUse", sessionID, cwd, {
      tool_name: event.tool,
      tool_input: toolInput(event.input),
    });
    if (text) event.result = withText(event.result, text);
  });

  return () => {
    for (const sessionID of started) hook("SessionEnd", sessionID, cwd);
    started.clear();
  };
}

// opencode 1.x loads the named export above; 2.x loads this definition and
// calls `setup`.
export default {
  id: "agentlog.opencode",
  server: AgentlogPlugin,
  setup,
};
