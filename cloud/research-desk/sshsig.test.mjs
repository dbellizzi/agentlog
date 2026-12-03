import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifySignature } from "./sshsig.mjs";

test("OpenSSH request signatures bind the allowed key, payload, host and board", async (context) => {
  const temp = mkdtempSync(join(tmpdir(), "agentlog-sign-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const key = join(temp, "id_ed25519");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
  const allowed = new Set([readFileSync(`${key}.pub`, "utf8").split(" ")[1]]);
  const namespace = "agentlog-v1:agentlog.example.com/github.com/org/repo";
  const body = Buffer.from("v1\t1796313600\t91defebab886434d8cc54338810bbf02\t0\n");
  const armor = execFileSync("ssh-keygen", ["-q", "-Y", "sign", "-f", key, "-n", namespace], { input: body });
  const signature = armor.toString().split("\n").filter((line) => !line.startsWith("-----")).join("");

  assert.equal(await verifySignature(signature, body, allowed, namespace), true);
  assert.equal(await verifySignature(signature, body, allowed, namespace.replace("/repo", "/other")), false);
  assert.equal(await verifySignature(signature, body, new Set(), namespace), false);
  assert.equal(await verifySignature(signature, Buffer.from("changed"), allowed, namespace), false);
  assert.equal(await verifySignature(signature.slice(4), body, allowed, namespace), false);
});
