// Drives opencode/agentlog.js without opencode, for tests/test.sh: loads the
// plugin with a stand-in host for opencode 1.x or 2.x, then runs a session
// through it, posting a note from another session between the first prompt
// and the tool call. Prints what reached the model as JSON:
//   { start: <prompt text added>, tool: <tool output added> }
// Usage: node opencode-plugin.mjs v1|v2 DIR SESSION NOTE-COMMAND...
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [version, directory, sessionID, ...note] = process.argv.slice(2);
const plugin = await import(
  pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "opencode", "agentlog.js")).href
);
const postNote = () => {
  const done = spawnSync(note[0], note.slice(1), { stdio: "ignore" });
  if (done.status !== 0) throw new Error(`note command failed: ${note.join(" ")}`);
};

if (version === "v1") {
  const hooks = await plugin.AgentlogPlugin({
    client: { session: { get: async () => ({ data: {} }) } },
    directory,
  });
  const prompt = { message: { id: "msg_1" }, parts: [] };
  await hooks["chat.message"]({ sessionID }, prompt);
  postNote();
  const tool = { title: "", output: "tool ran", metadata: {} };
  await hooks["tool.execute.after"](
    { tool: "edit", sessionID, callID: "call_1", args: { filePath: join(directory, "x.txt") } },
    tool,
  );
  await hooks.dispose();
  const part = prompt.parts[0];
  console.log(
    JSON.stringify({
      start: part?.type === "text" && part.synthetic && part.id.startsWith("prt_") ? part.text : "",
      tool: tool.output.replace(/^tool ran/, ""),
    }),
  );
} else {
  const registered = {};
  const ctx = {
    directory,
    session: { hook: async (name, fn) => void (registered[`session.${name}`] = fn) },
    tool: { hook: async (name, fn) => void (registered[`tool.${name}`] = fn) },
  };
  const cleanup = await plugin.default.setup(ctx);
  const prompt = { sessionID, messageID: "msg_1", prompt: { text: "hello" }, delivery: "immediate" };
  await registered["session.prompt"](prompt);
  postNote();
  const tool = {
    tool: "edit",
    sessionID,
    status: "completed",
    input: { filePath: join(directory, "x.txt") },
    result: { content: "tool ran" },
  };
  await registered["tool.execute.after"](tool);
  await cleanup();
  console.log(
    JSON.stringify({
      start: prompt.prompt.text.replace(/^hello/, ""),
      tool: String(tool.result.content).replace(/^tool ran/, ""),
    }),
  );
}
