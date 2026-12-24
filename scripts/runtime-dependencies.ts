/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export type RuntimeDependencyFile = {
  path: string;
  target: string;
  size: number;
};

const PARSE5_ROOT = "node_modules/parse5";
const ENTITIES_ROOT = "node_modules/entities";
const PLAYWRIGHT_ROOT = "node_modules/playwright-core";

const ALLOWED_DIRECTORIES = new Set([
  "node_modules",
  PARSE5_ROOT,
  `${PARSE5_ROOT}/dist`,
  ENTITIES_ROOT,
  `${ENTITIES_ROOT}/dist`,
  `${ENTITIES_ROOT}/dist/esm`,
  PLAYWRIGHT_ROOT,
  `${PLAYWRIGHT_ROOT}/lib`,
]);

const EXACT_FILES = new Set([
  `${PARSE5_ROOT}/LICENSE`,
  `${PARSE5_ROOT}/package.json`,
  `${PARSE5_ROOT}/README.md`,
  `${ENTITIES_ROOT}/LICENSE`,
  `${ENTITIES_ROOT}/package.json`,
  `${ENTITIES_ROOT}/readme.md`,
  `${PLAYWRIGHT_ROOT}/LICENSE`,
  `${PLAYWRIGHT_ROOT}/NOTICE`,
  `${PLAYWRIGHT_ROOT}/README.md`,
  `${PLAYWRIGHT_ROOT}/ThirdPartyNotices.txt`,
  `${PLAYWRIGHT_ROOT}/browsers.json`,
  `${PLAYWRIGHT_ROOT}/index.js`,
  `${PLAYWRIGHT_ROOT}/index.mjs`,
  `${PLAYWRIGHT_ROOT}/package.json`,
  `${PLAYWRIGHT_ROOT}/lib/bootstrap.js`,
  `${PLAYWRIGHT_ROOT}/lib/coreBundle.js`,
  `${PLAYWRIGHT_ROOT}/lib/package.js`,
  `${PLAYWRIGHT_ROOT}/lib/serverRegistry.js`,
  `${PLAYWRIGHT_ROOT}/lib/serverRegistry.js.LICENSE`,
  `${PLAYWRIGHT_ROOT}/lib/utilsBundle.js`,
  `${PLAYWRIGHT_ROOT}/lib/utilsBundle.js.LICENSE`,
]);

const REQUIRED_FILES = [
  `${PARSE5_ROOT}/LICENSE`,
  `${PARSE5_ROOT}/package.json`,
  `${PARSE5_ROOT}/dist/index.js`,
  `${ENTITIES_ROOT}/LICENSE`,
  `${ENTITIES_ROOT}/package.json`,
  `${ENTITIES_ROOT}/dist/esm/index.js`,
  `${PLAYWRIGHT_ROOT}/LICENSE`,
  `${PLAYWRIGHT_ROOT}/NOTICE`,
  `${PLAYWRIGHT_ROOT}/ThirdPartyNotices.txt`,
  `${PLAYWRIGHT_ROOT}/package.json`,
  `${PLAYWRIGHT_ROOT}/index.mjs`,
  `${PLAYWRIGHT_ROOT}/lib/coreBundle.js`,
  `${PLAYWRIGHT_ROOT}/lib/serverRegistry.js`,
  `${PLAYWRIGHT_ROOT}/lib/utilsBundle.js`,
];

export function isRuntimeDependencyDirectory(path: string): boolean {
  if (ALLOWED_DIRECTORIES.has(path)) return true;
  return (
    (path.startsWith(`${PARSE5_ROOT}/dist/`) && !path.split("/").includes("cjs")) ||
    path.startsWith(`${ENTITIES_ROOT}/dist/esm/`)
  );
}

export function isRuntimeDependencyFile(path: string): boolean {
  if (EXACT_FILES.has(path)) return true;
  if (
    path.startsWith(`${PARSE5_ROOT}/dist/`) &&
    !path.split("/").includes("cjs") &&
    path.endsWith(".js")
  ) {
    return true;
  }
  return path.startsWith(`${ENTITIES_ROOT}/dist/esm/`) && path.endsWith(".js");
}

export function isRuntimeDependencyPath(path: string): boolean {
  return path === "node_modules" || path.startsWith("node_modules/");
}

export async function collectRuntimeDependencyFiles(root: string): Promise<RuntimeDependencyFile[]> {
  const files: RuntimeDependencyFile[] = [];
  for (const packageRoot of [PARSE5_ROOT, ENTITIES_ROOT, PLAYWRIGHT_ROOT]) {
    await collectAllowed(root, packageRoot, files);
  }
  const byPath = new Map(files.map((file) => [file.path, file]));
  const missing = REQUIRED_FILES.filter((path) => !byPath.has(path));
  if (missing.length) {
    throw new Error(`运行依赖缺少文件：${missing.join("、")}`);
  }
  files.sort((left, right) => left.path.localeCompare(right.path, "en"));
  return files;
}

async function collectAllowed(
  root: string,
  relativePath: string,
  files: RuntimeDependencyFile[],
): Promise<void> {
  const target = join(root, ...relativePath.split("/"));
  const info = await lstat(target);
  if (info.isSymbolicLink()) throw new Error(`运行依赖包含符号链接：${relativePath}`);
  if (info.isFile()) {
    if (isRuntimeDependencyFile(relativePath)) {
      files.push({ path: relativePath, target, size: info.size });
    }
    return;
  }
  if (!info.isDirectory() || !isRuntimeDependencyDirectory(relativePath)) {
    throw new Error(`运行依赖目录无效：${relativePath}`);
  }
  const entries = await readdir(target, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
  for (const entry of entries) {
    const path = `${relativePath}/${entry.name}`;
    const pathTarget = join(root, ...path.split("/"));
    const pathInfo = await lstat(pathTarget);
    if (pathInfo.isSymbolicLink()) {
      if (isRuntimeDependencyDirectory(path) || isRuntimeDependencyFile(path)) {
        throw new Error(`运行依赖包含符号链接：${path}`);
      }
      continue;
    }
    if (pathInfo.isDirectory()) {
      if (isRuntimeDependencyDirectory(path)) await collectAllowed(root, path, files);
      continue;
    }
    if (pathInfo.isFile() && isRuntimeDependencyFile(path)) {
      files.push({ path, target: pathTarget, size: pathInfo.size });
    }
  }
}
