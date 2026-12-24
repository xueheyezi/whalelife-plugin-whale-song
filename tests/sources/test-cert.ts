/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
import { createSign, generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let value = length;
  while (value > 0) { bytes.unshift(value & 0xff); value >>>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}
const sequence = (...parts: Buffer[]) => tlv(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]) => tlv(0x31, Buffer.concat(parts));
const integer = (value: number | Buffer) => {
  let bytes = typeof value === "number" ? Buffer.from([value]) : Buffer.from(value);
  while (bytes.length > 1 && bytes[0] === 0) bytes = bytes.subarray(1);
  if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return tlv(0x02, bytes);
};
const oid = (parts: number[]) => {
  const first = 40 * parts[0]! + parts[1]!;
  const encoded = [first];
  for (const part of parts.slice(2)) {
    if (part < 0x80) encoded.push(part);
    else {
      const stack = [part & 0x7f];
      let rest = part >>> 7;
      while (rest > 0) { stack.unshift(0x80 | (rest & 0x7f)); rest >>>= 7; }
      encoded.push(...stack);
    }
  }
  return tlv(0x06, Buffer.from(encoded));
};
const nullValue = () => Buffer.from([0x05, 0x00]);
const utf8 = (text: string) => tlv(0x0c, Buffer.from(text, "utf8"));
const printable = (text: string) => tlv(0x13, Buffer.from(text, "ascii"));
const context = (tag: number, content: Buffer) => tlv(0xa0 | tag, content);
const pem = (label: string, der: Buffer) => {
  const body = der.toString("base64").match(/.{1,64}/g)!.join("\n") + "\n";
  return `-----BEGIN ${label}-----\n${body}-----END ${label}-----\n`;
};

/** Self-signed test certificate generated with Node crypto only (no openssl binary needed). */
export function createSelfSignedTestCert(commonName = "127.0.0.1", extraIps: string[] = []): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicDer = publicKey.export({ type: "spki", format: "der" });
  const algorithm = sequence(oid([1, 2, 840, 113549, 1, 1, 11]), nullValue());
  const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(commonName) || commonName.includes(":");
  const name = sequence(set(sequence(oid([2, 5, 4, 3]), isIp ? utf8(commonName) : printable(commonName))));
  const now = new Date();
  const time = (date: Date) => tlv(0x18, Buffer.from(date.toISOString().replace(/\.\d{3}Z$/, "").replace(/\D/g, "") + "Z", "ascii"));
  const sanEntries: Buffer[] = [];
  if (!isIp) sanEntries.push(tlv(0x82, Buffer.from(commonName, "ascii")));
  const ips = isIp ? [commonName, ...extraIps] : ["127.0.0.1", ...extraIps];
  for (const ip of ips) {
    if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) sanEntries.push(tlv(0x87, Buffer.from(ip.split(".").map(Number))));
  }
  const extensions = sequence(
    sequence(oid([2, 5, 29, 19]), tlv(0x01, Buffer.from([0xff])), tlv(0x04, sequence(tlv(0x01, Buffer.from([0xff]))))),
    sequence(oid([2, 5, 29, 17]), tlv(0x04, sequence(...sanEntries))),
  );
  const tbs = sequence(
    context(0, integer(2)),
    integer(randomBytes(12)),
    algorithm,
    name,
    sequence(time(new Date(now.getTime() - 60_000)), time(new Date(now.getTime() + 86_400_000))),
    name,
    publicDer,
    context(3, extensions),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(tbs);
  signer.end();
  const signature = signer.sign(privateKey);
  const certDer = sequence(tbs, algorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const cert = pem("CERTIFICATE", certDer);
  new X509Certificate(cert);
  return { key, cert };
}
