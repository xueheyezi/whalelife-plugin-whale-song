import { deflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import { crc32Update } from "../../src/runtime/zip.ts";
import type { RuntimeProbe } from "../../src/runtime/health.ts";
import {
  RUNTIME_MANIFEST_FORMAT,
  validateRuntimeManifest,
} from "../../src/runtime/manifest.ts";
import type {
  RuntimePackageDefinition,
  RuntimePackageManifest,
} from "../../src/runtime/manifest.ts";

export interface TestZipEntry {
  name: string;
  data?: Buffer;
  method?: 0 | 8;
  directory?: boolean;
  mode?: number;
  crcOverride?: number;
  flags?: number;
}

/** Minimal deterministic ZIP writer used only by tests; supports store/deflate. */
export function createZip(entries: readonly TestZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const raw = entry.directory ? Buffer.alloc(0) : (entry.data ?? Buffer.alloc(0));
    const method = entry.method ?? 0;
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const crc = entry.crcOverride ?? crc32Update(0, raw);
    const flags = entry.flags ?? 0x0800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    if (entry.mode !== undefined) {
      central.writeUInt32LE(((entry.mode << 16) >>> 0), 38);
    }
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, name);
    localOffset += local.length + name.length + compressed.length;
  }
  const centralOffset = localOffset;
  const central = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([...localParts, central, end]);
}

export function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function testManifest(archive: Buffer): RuntimePackageManifest {
  return validateRuntimeManifest({
    format: RUNTIME_MANIFEST_FORMAT,
    generatedAt: "2026-12-18T00:00:00.000Z",
    packages: [
      {
        id: "test-python",
        component: "python",
        platform: "win32-x64",
        version: "3.11.9-test",
        license: "PSF-2.0",
        sourcePage: "https://example.test/release",
        sourceUrl: "https://example.test/python.zip",
        allowedOrigins: ["https://example.test", "https://cdn.example.test"],
        archive: "zip",
        maxArchiveBytes: 1024 * 1024,
        expectedArchiveBytes: archive.length,
        sha256: sha256(archive),
        installDirectory: "python-test",
        requiredFiles: ["python.exe", "python311._pth"],
        executableChecks: [{ file: "python.exe", args: ["--version"] }],
        maxEntries: 100,
        maxExtractedBytes: 2 * 1024 * 1024,
      },
    ],
  });
}

export function testArchive(extra: TestZipEntry[] = []): Buffer {
  return createZip([
    { name: "python.exe", data: Buffer.from("fake-python-v1") },
    { name: "python311._pth", data: Buffer.from("python311.zip\n.\n") },
    ...extra,
  ]);
}

export class FakeRuntimeProbe implements RuntimeProbe {
  readonly executables = new Set<string>();
  readonly files = new Set<string>();
  readonly pathNames = new Map<string, string>();
  readonly runResults = new Map<string, boolean>();
  readonly runPredicate?: (binary: string, args: string[]) => boolean;
  readonly runs: Array<{ binary: string; args: string[] }> = [];

  constructor(options: { runPredicate?: (binary: string, args: string[]) => boolean } = {}) {
    this.runPredicate = options.runPredicate;
  }

  async existsExecutable(path: string): Promise<boolean> {
    return this.executables.has(path);
  }
  async existsFile(path: string): Promise<boolean> {
    return this.files.has(path) || this.executables.has(path);
  }
  async findOnPath(name: string): Promise<string | undefined> {
    return this.pathNames.get(name);
  }
  async run(binary: string, args: string[]): Promise<boolean> {
    this.runs.push({ binary, args });
    if (this.runPredicate) return this.runPredicate(binary, args);
    return this.runResults.get(binary) ?? true;
  }
}

export function packageDefinition(manifest: RuntimePackageManifest): RuntimePackageDefinition {
  const item = manifest.packages[0];
  if (!item) throw new Error("test manifest has no package");
  return item;
}
