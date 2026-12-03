import { DurableObject } from "cloudflare:workers";
import { base64Bytes, verifySignature } from "./sshsig.mjs";

const BOARD = "github.com/irregular-machines/research-desk";
const retention = 7 * 86400 * 1000;
const maxBody = 2 * 1024 * 1024;
const maxRecord = 90_000;
const decoder = new TextDecoder("utf-8", { fatal: true });
const messageName = /^2\d{7}T\d{6}\.\d{6}Z-[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,95}\.msg$/;
const sessionName = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,95}$/;
const isoDate = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const safeText = (value, max) => typeof value === "string" && value.length > 0 &&
  value.length <= max && !/[\x00-\x1f\x7f]/.test(value);

function reply(body, status = 200) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

async function boundedBody(request, limit) {
  if (!request.body) throw new Error("missing request body");
  const reader = request.body.getReader();
  const parts = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error("request too large");
    }
    parts.push(value);
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function record(line) {
  const [kind, id, encoded, ...extra] = line.split("\t");
  if (extra.length || !encoded || encoded.length > maxRecord) throw new Error("invalid record");
  const text = decoder.decode(base64Bytes(encoded));
  if (kind === "m" && messageName.test(id)) {
    if (id.includes("Z-github-a-") || /^Agent: github-actions$/mi.test(text.split("\n\n", 1)[0])) {
      throw new Error("reserved GitHub identity");
    }
    const date = id.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)\..*/, "$1-$2-$3T$4:$5:$6Z");
    if (!text.startsWith(`Id: ${id.slice(0, -4)}\n`)) throw new Error("message id mismatch");
    return { kind, id, encoded, timestamp: Date.parse(date) };
  }
  if (kind === "s" && sessionName.test(id)) {
    const lines = text.split("\n");
    const seen = lines.find((line) => line.startsWith("seen="))?.slice(5);
    if (!lines.includes(`session=${id}`) || !isoDate.test(seen)) throw new Error("invalid session");
    const ended = lines.find((line) => line.startsWith("ended="))?.slice(6);
    const timestamp = Date.parse(seen) + Number(Boolean(ended && isoDate.test(ended)));
    return { kind, id, encoded, timestamp };
  }
  throw new Error("invalid record name");
}

function trainRecord(report, now) {
  const { id, attempt, branch, sha, conclusion, started, completed, failedJobs } = report;
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(attempt) || attempt < 1 ||
      !safeText(branch, 255) || !/^[a-f0-9]{40}$/.test(sha) ||
      !["success", "failure", "timed_out"].includes(conclusion) ||
      !isoDate.test(started) || !isoDate.test(completed) ||
      !Array.isArray(failedJobs) || failedJobs.length > 100 || failedJobs.some((job) => !safeText(job, 255))) {
    throw new Error("invalid train verdict");
  }
  const timestamp = Date.parse(completed);
  if (!Number.isFinite(timestamp) || timestamp < now - retention || timestamp > now + 120_000) {
    throw new Error("invalid completion time");
  }
  const verdict = { success: "passed", failure: "failed", timed_out: "timed out" }[conclusion];
  const key = `${started.replace(/[-:]/g, "").replace("Z", "")}.000000Z-github-a-${id}-${attempt}`;
  if (!messageName.test(`${key}.msg`)) throw new Error("invalid train start");
  const message = [
    `Id: ${key}`, `Date: ${completed}`, "Agent: github-actions", "Session: github-actions-train",
    `Branch: ${branch}`, "Worktree: ", "Kind: note", "To: *", "Host: github", "",
    `Main qualification train ${verdict} on ${branch} at ${sha} (attempt ${attempt}).`,
    ...(failedJobs.length ? [`Failed jobs: ${failedJobs.join(", ")}`] : []),
    `https://github.com/irregular-machines/research-desk/actions/runs/${id}/attempts/${attempt}`, "",
  ].join("\n");
  return { kind: "m", id: `${key}.msg`, encoded: toBase64(message), timestamp };
}

export class Board extends DurableObject {
  constructor(context, env) {
    super(context, env);
    this.storage = context.storage;
    this.sql = this.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS records (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, id TEXT NOT NULL,
      data TEXT NOT NULL, timestamp INTEGER NOT NULL, UNIQUE(kind, id)
    )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS records_age ON records(timestamp)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
  }

  save(entry) {
    this.sql.exec(`INSERT INTO records(kind, id, data, timestamp) VALUES (?, ?, ?, ?)
      ON CONFLICT(kind, id) DO NOTHING`, entry.kind, entry.id, entry.encoded, entry.timestamp);
  }

  async keepExpiryRunning() {
    if (await this.storage.getAlarm() === null) await this.storage.setAlarm(Date.now() + 3600_000);
  }

  async alarm() {
    this.sql.exec("DELETE FROM records WHERE timestamp < ?", Date.now() - retention);
    this.sql.exec("DELETE FROM nonces WHERE expires < ?", Date.now());
    if (this.sql.exec("SELECT 1 FROM records LIMIT 1").toArray().length) {
      await this.storage.setAlarm(Date.now() + 3600_000);
    }
  }

  async sync(cursor, nonce, entries, now) {
    const fresh = this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM nonces WHERE expires < ?", now);
      const inserted = this.sql.exec("INSERT OR IGNORE INTO nonces VALUES (?, ?) RETURNING nonce", nonce, now + 240_000).toArray();
      if (!inserted.length) return false;
      for (const entry of entries) {
        if (entry.kind === "s") {
          this.sql.exec("DELETE FROM records WHERE kind = 's' AND id = ? AND timestamp < ?", entry.id, entry.timestamp);
        }
        this.save(entry);
      }
      return true;
    });
    if (!fresh) return reply("replayed sync request", 409);
    await this.keepExpiryRunning();
    const rows = this.sql.exec("SELECT seq, kind, id, data FROM records WHERE seq > ? AND timestamp >= ? ORDER BY seq LIMIT 16", cursor, now - retention).toArray();
    const next = rows.at(-1)?.seq ?? cursor;
    return reply(`${next}\n${rows.map((row) => `${row.kind}\t${row.id}\t${row.data}\n`).join("")}`);
  }

  async train(entry) {
    this.save(entry);
    await this.keepExpiryRunning();
    return reply("recorded", 202);
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/health") return reply("research-desk-agentlog");
    if (request.method !== "POST") return reply("not found", 404);
    const now = Date.now();
    const board = env.BOARD.getByName(BOARD);
    if (path === "/v1/train") {
      const token = request.headers.get("Authorization");
      if (!env.TRAIN_TOKEN || !token || token.length !== env.TRAIN_TOKEN.length + 7 ||
          !crypto.subtle.timingSafeEqual(new TextEncoder().encode(token), new TextEncoder().encode(`Bearer ${env.TRAIN_TOKEN}`))) {
        return reply("unauthorized", 401);
      }
      let entry;
      try {
        entry = trainRecord(JSON.parse(decoder.decode(await boundedBody(request, 48_000))), now);
      } catch {
        return reply("invalid train verdict", 400);
      }
      return board.train(entry);
    }

    if (path !== `/v1/sync/${BOARD}`) return reply("not found", 404);
    const allowedKeys = new Set((env.SSH_PUBLIC_KEYS ?? "").trim().split(/\s+/));
    const signature = request.headers.get("X-Agentlog-Signature");
    if (!signature || signature.length > 1024) return reply("unauthorized", 401);
    let bytes;
    try {
      bytes = await boundedBody(request, maxBody);
    } catch {
      return reply("invalid sync body", 400);
    }
    if (!await verifySignature(signature, bytes, allowedKeys, `agentlog-v1:${new URL(request.url).hostname}/${BOARD}`)) return reply("unauthorized", 401);
    let cursor, nonce, entries;
    try {
      const [first, ...lines] = decoder.decode(bytes).trimEnd().split("\n");
      const [version, unix, requestNonce, sequence, ...extra] = first.split("\t");
      if (extra.length || version !== "v1" || !/^\d{10}$/.test(unix) ||
          Math.abs(Number(unix) * 1000 - now) > 120_000 || !/^[a-f0-9]{32}$/.test(requestNonce) ||
          !/^\d{1,15}$/.test(sequence) || lines.length > 16) throw new Error("invalid sync envelope");
      cursor = Number(sequence);
      nonce = requestNonce;
      entries = lines.map(record).filter(({ timestamp }) =>
        Number.isFinite(timestamp) && timestamp >= now - retention && timestamp <= now + 120_000);
    } catch {
      return reply("invalid sync payload", 400);
    }
    return board.sync(cursor, nonce, entries, now);
  },
};
