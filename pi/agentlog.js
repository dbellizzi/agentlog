// agentlog for pi: puts the shared board's messages into the agent's
// context and keeps its presence and claims current, through the same
// `agentlog hook` entry point the other harnesses call.
//
// Install as a Pi package (bundles this extension and the agentlog skill):
//   pi install git:github.com/dbellizzi/agentlog
// Or copy this file standalone to ~/.pi/agent/extensions/agentlog.js.
//
// pi events map onto agentlog's hook events:
//   session_start      -> SessionStart (records presence, buffers intro/unread)
//   before_agent_start -> UserPromptSubmit (flushes buffered intro + new unread)
//   tool_result        -> PostToolUse (claim warnings for edits + new unread)
//   session_shutdown   -> SessionEnd (releases claims, unless reason === "reload")

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT = "pi";

/** The agentlog script to run. */
function agentlogPath() {
  if (process.env.AGENTLOG_BIN) return process.env.AGENTLOG_BIN;
  const bundled = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "agentlog");
  if (existsSync(bundled)) return bundled;
  const installed = join(homedir(), ".local", "bin", "agentlog");
  if (existsSync(installed)) return installed;
  return "agentlog";
}

/**
 * Runs `agentlog hook pi` with Claude-style hook JSON and returns the
 * text to inject, or "". Never throws: the board must not break a session.
 */
function runHook(event, sessionId, cwd, extra = {}) {
  const payload = JSON.stringify({
    session_id: sessionId,
    hook_event_name: event,
    cwd,
    ...extra,
  });

  return new Promise((resolve) => {
    const child = execFile(
      agentlogPath(),
      ["hook", AGENT],
      {
        cwd,
        encoding: "utf8",
        timeout: 15_000,
        env: { ...process.env, AGENTLOG_AGENT: AGENT, AGENTLOG_SESSION: sessionId },
      },
      (err, stdout) => {
        if (err || !stdout) {
          resolve("");
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          resolve(parsed?.hookSpecificOutput?.additionalContext ?? "");
        } catch {
          resolve("");
        }
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(payload);
  });
}

/** Pi's tool arguments in the shape agentlog reads edited paths from. */
function normalizeToolInput(input) {
  if (typeof input !== "object" || input === null) return {};
  const record = { ...input };
  if (typeof record.filePath === "string" && typeof record.file_path !== "string") {
    record.file_path = record.filePath;
  }
  return record;
}

export default function (pi) {
  let activeSessionId;
  let activeCwd;
  let started = false;
  let pendingContext = "";

  // Remember whether AGENTLOG_* came from the outer environment so we only
  // manage values we set ourselves and clean them up on shutdown.
  let savedEnvSession;
  let savedEnvAgent;
  let managedEnv = false;

  function resolveSessionId(ctx) {
    return (
      (!managedEnv && process.env.AGENTLOG_SESSION) ||
      ctx?.sessionManager?.getSessionId?.() ||
      process.env.PI_SESSION_ID ||
      `pi-${process.pid}`
    );
  }

  function setManagedEnv(sessionId) {
    if (!managedEnv) {
      savedEnvSession = process.env.AGENTLOG_SESSION;
      savedEnvAgent = process.env.AGENTLOG_AGENT;
      managedEnv = true;
    }
    if (!savedEnvSession) process.env.AGENTLOG_SESSION = sessionId;
    if (!savedEnvAgent) process.env.AGENTLOG_AGENT = AGENT;
  }

  function restoreManagedEnv() {
    if (!managedEnv) return;
    if (savedEnvSession === undefined) delete process.env.AGENTLOG_SESSION;
    else process.env.AGENTLOG_SESSION = savedEnvSession;
    if (savedEnvAgent === undefined) delete process.env.AGENTLOG_AGENT;
    else process.env.AGENTLOG_AGENT = savedEnvAgent;
    managedEnv = false;
  }

  pi.on("session_start", async (_event, ctx) => {
    activeSessionId = resolveSessionId(ctx);
    activeCwd = ctx?.cwd || process.cwd();
    setManagedEnv(activeSessionId);
    started = true;
    const text = await runHook("SessionStart", activeSessionId, activeCwd);
    if (text) {
      pendingContext = pendingContext ? `${pendingContext}\n\n${text}` : text;
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (event?.messageType !== "user") return;
    const sessionId = activeSessionId ?? resolveSessionId(ctx);
    const cwd = ctx?.cwd || activeCwd || process.cwd();
    activeSessionId = sessionId;
    activeCwd = cwd;
    setManagedEnv(sessionId);

    const hookEvent = started ? "UserPromptSubmit" : "SessionStart";
    started = true;
    const fresh = await runHook(hookEvent, sessionId, cwd);

    const parts = [pendingContext, fresh].filter(Boolean);
    pendingContext = "";
    if (parts.length === 0) return;

    return {
      message: {
        customType: "agentlog",
        content: parts.join("\n\n"),
        display: false,
      },
    };
  });

  pi.on("tool_result", async (event, ctx) => {
    if (!started) return;
    const sessionId = activeSessionId ?? resolveSessionId(ctx);
    const cwd = ctx?.cwd || activeCwd || process.cwd();
    const text = await runHook("PostToolUse", sessionId, cwd, {
      tool_name: event?.toolName,
      tool_input: event?.isError ? {} : normalizeToolInput(event?.input),
    });
    if (!text) return;

    const content = Array.isArray(event?.content)
      ? [...event.content, { type: "text", text: `\n\n${text}` }]
      : [{ type: "text", text }];

    return {
      content,
      ...(event?.structuredContent !== undefined
        ? { structuredContent: event.structuredContent }
        : {}),
    };
  });

  pi.on("session_shutdown", async (event, ctx) => {
    const sessionId = activeSessionId ?? resolveSessionId(ctx);
    const cwd = ctx?.cwd || activeCwd || process.cwd();
    restoreManagedEnv();
    pendingContext = "";

    // Don't release claims or mark the session ended on /reload.
    if (started && event?.reason !== "reload") {
      started = false;
      await runHook("SessionEnd", sessionId, cwd);
    }
  });
}
