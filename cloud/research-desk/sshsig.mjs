const encode = (value) => new TextEncoder().encode(value);
const decode = (value) => new TextDecoder().decode(value);
const magic = encode("SSHSIG");

export function base64Bytes(value) {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function join(...parts) {
  const output = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function wireString(bytes) {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, bytes.length);
  return join(length, bytes);
}

function fields(input) {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let offset = 0;
  return {
    number() {
      const number = view.getUint32(offset);
      offset += 4;
      return number;
    },
    bytes(length) {
      if (offset + length > input.length) throw new Error("truncated SSH field");
      const bytes = input.subarray(offset, offset + length);
      offset += length;
      return bytes;
    },
    string() {
      return this.bytes(this.number());
    },
    eof() {
      return offset === input.length;
    },
  };
}

export async function verifySignature(encodedSignature, message, allowedKeys, namespace) {
  if (!encodedSignature || encodedSignature.length > 1024) return false;
  try {
    const blob = fields(base64Bytes(encodedSignature));
    if (decode(blob.bytes(6)) !== "SSHSIG" || blob.number() !== 1) return false;
    const keyBlob = blob.string();
    if (!allowedKeys.has(btoa(String.fromCharCode(...keyBlob)))) return false;
    const namespaceBytes = blob.string();
    if (decode(namespaceBytes) !== namespace) return false;
    const reserved = blob.string();
    const algorithmBytes = blob.string();
    const algorithm = { sha256: "SHA-256", sha512: "SHA-512" }[decode(algorithmBytes)];
    const signature = fields(blob.string());
    const key = fields(keyBlob);
    if (decode(signature.string()) !== "ssh-ed25519" || decode(key.string()) !== "ssh-ed25519") return false;
    const signatureBytes = signature.string();
    const keyBytes = key.string();
    if (!blob.eof() || !signature.eof() || !key.eof() || !algorithm || reserved.length) return false;
    const digest = new Uint8Array(await crypto.subtle.digest(algorithm, message));
    const data = join(magic, wireString(namespaceBytes), wireString(reserved), wireString(algorithmBytes), wireString(digest));
    const publicKey = await crypto.subtle.importKey("raw", keyBytes, "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", publicKey, signatureBytes, data);
  } catch {
    return false;
  }
}
