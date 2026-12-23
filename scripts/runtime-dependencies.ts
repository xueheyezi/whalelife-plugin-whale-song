/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

// No third-party npm modules are needed by the published plugin. Build-time
// tooling is separate; this whitelist remains empty by design.
export type RuntimeDependencyFile = {path:string;target:string;size:number};
export const isRuntimeDependencyPath = (_path:string) => false;
export const isRuntimeDependencyDirectory = (_path:string) => false;
export const isRuntimeDependencyFile = (_path:string) => false;
export async function collectRuntimeDependencyFiles(_root:string):Promise<RuntimeDependencyFile[]> {return [];}
