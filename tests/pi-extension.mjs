// Drives pi/agentlog.js without pi, for tests/test.sh: loads the extension
// with a stand-in ExtensionAPI, runs a session through it, posts a note from
// another session between the first prompt and the tool call, checks that
// /reload keeps the session alive while quit ends it, and prints what reached
// the model as JSON:
//   { start: <prompt message text>, display: <bool>, read: <bool>, tool: <tool text added>,
//     envAgent: <string>, envSession: <string>, envRestored: <bool> }
// Usage: node pi-extension.mjs DIR SESSION NOTE-COMMAND...
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [directory, sessionId, ...note] = process.argv.slice(2);
const ext = await import(
  pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "pi", "agentlog.js")).href
);
const postNote = () => {
  const done = spawnSync(note[0], note.slice(1), { stdio: "ignore" });
  if (done.status !== 0) throw new Error(`note command failed: ${note.join(" ")}`);
};

const handlers = new Map();
ext.default({ on: (name, fn) => handlers.set(name, fn) });

const ctx = {
  cwd: directory,
  sessionManager: { getSessionId: () => sessionId },
};

const origAgent = process.env.AGENTLOG_AGENT;
const origSession = process.env.AGENTLOG_SESSION;

await handlers.get("session_start")({ reason: "startup" }, ctx);
const envAgent = process.env.AGENTLOG_AGENT ?? "";
const envSession = process.env.AGENTLOG_SESSION ?? "";

const before = await handlers.get("before_agent_start")(
  { messageType: "user", prompt: "hello" },
  ctx,
);
const readRes = await handlers.get("tool_result")(
  { toolName: "read", input: { path: "src/x.txt" }, content: [{ type: "text", text: "ok" }], isError: false },
  ctx,
);

postNote();
const editRes = await handlers.get("tool_result")(
  { toolName: "edit", input: { path: "src/x.txt" }, content: [{ type: "text", text: "edited" }], isError: false },
  ctx,
);

// Reload should NOT end the session; quit should.
await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
const reloadEnded =
  spawnSync("grep", ["-q", "^ended=", join(directory, "sessions", envSession)]).status === 0;

await handlers.get("session_start")({ reason: "reload" }, ctx);
await handlers.get("session_shutdown")({ reason: "quit" }, ctx);
const envRestored =
  process.env.AGENTLOG_AGENT === origAgent && process.env.AGENTLOG_SESSION === origSession;

console.log(
  JSON.stringify({
    start: before?.message?.content ?? "",
    display: before?.message?.display ?? null,
    readSilent: readRes === undefined,
    tool: editRes?.content?.[1]?.text ?? "",
    envAgent,
    envSession,
    reloadEnded,
    envRestored,
  }),
);
