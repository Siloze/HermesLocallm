import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const execFileAsync = promisify(execFile);
const appRoot = path.resolve(__dirname, '..');
const outputFile = path.join(appRoot, 'src', 'app', 'generated', 'module-frontends.ts');
const generatedModulesRoot = path.join(appRoot, 'src', 'app', 'generated', 'hermes-modules');
const generatedLockFile = path.join(appRoot, 'src', 'app', 'generated', 'hermes-modules.lock.json');
const generatedCacheDir = path.join(appRoot, 'src', 'app', 'generated', '.cache');
const generatedCacheFile = path.join(generatedCacheDir, 'hermes-modules-state.json');
const moduleSyncMode = (process.env.HERMES_MODULES_SYNC_MODE || 'auto').trim().toLowerCase();
const backendAssetsBaseUrl = (process.env.HERMES_MODULES_ASSET_BASE_URL || 'http://hermes:7200/api').replace(/\/+$/, '');
const artifactBaseUrl = (process.env.HERMES_MODULES_ARTIFACT_BASE_URL || '').replace(/\/+$/, '');

function toImportName(moduleId) {
  return `${moduleId.replace(/[^a-zA-Z0-9]+/g, '_')}_frontend_manifest`;
}

function readJsonIfExists(filePath) {
  return fs.readFile(filePath, 'utf8')
    .then((raw) => JSON.parse(raw))
    .catch(() => null);
}

function extractFrontendSha(item) {
  return String(item?.frontend?.sha256 || item?.artifact?.sha256 || item?.sha256 || '').trim();
}

async function listLocalModuleIndex() {
  const entries = await fs.readdir(generatedModulesRoot, { withFileTypes: true }).catch(() => []);
  const modules = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const manifestPath = path.join(generatedModulesRoot, entry.name, 'manifest.ts');
    try {
      await fs.access(manifestPath);
      modules.push({
        moduleId: entry.name,
        manifestPath,
        downloadPath: '',
        kind: 'local',
        artifact: null,
      });
    } catch {
      continue;
    }
  }
  return modules.sort((a, b) => a.moduleId.localeCompare(b.moduleId));
}

async function loadRemoteModuleIndex() {
  const response = await fetch(`${backendAssetsBaseUrl}/modules/frontend`);
  if (!response.ok) {
    throw new Error(`Unable to fetch module frontend index: ${response.status} ${response.statusText}`);
  }
  const payload = await response.json();
  const modules = Array.isArray(payload?.modules) ? payload.modules : [];
  return modules
    .map((item) => ({
      moduleId: String(item?.module_id || '').trim(),
      downloadPath: String(item?.download_path || '').trim(),
      kind: String(item?.kind || item?.artifact?.kind || '').trim(),
      artifact: item?.artifact && typeof item.artifact === 'object' ? item.artifact : null,
      sourceSha256: String(item?.artifact?.sha256 || item?.frontend?.sha256 || item?.sha256 || '').trim(),
    }))
    .filter((item) => item.moduleId && (item.downloadPath || item.artifact))
    .sort((a, b) => a.moduleId.localeCompare(b.moduleId));
}

async function loadModuleIndex() {
  const localModules = await listLocalModuleIndex();
  if (moduleSyncMode === 'local') {
    if (localModules.length === 0) {
      throw new Error(`No local Hermes frontend modules found under ${generatedModulesRoot}`);
    }
    return localModules;
  }

  if (moduleSyncMode === 'remote') {
    return await loadRemoteModuleIndex();
  }

  try {
    const remoteModules = await loadRemoteModuleIndex();
    if (remoteModules.length > 0) {
      return remoteModules;
    }
  } catch {
    // Offline or Hermes not reachable: use local modules and cached assets.
  }

  if (localModules.length > 0) {
    return localModules;
  }
  return await loadRemoteModuleIndex();
}

async function fetchModuleAssets(downloadPath) {
  const response = await fetch(`${backendAssetsBaseUrl}${downloadPath}`);
  if (!response.ok) {
    throw new Error(`Unable to fetch module assets: ${response.status} ${response.statusText}`);
  }
  return await response.json();
}

function resolveArtifactUrl(artifact) {
  const key = String(artifact?.key || '').replace(/^\/+/, '');
  const bucket = String(artifact?.bucket || '').replace(/^\/+|\/+$/g, '');
  if (artifactBaseUrl && key) {
    return `${artifactBaseUrl}/${bucket ? `${bucket}/` : ''}${key}`;
  }
  const url = String(artifact?.url || '').trim();
  if (!url) {
    return '';
  }
  if (/^https?:\/\//i.test(url)) {
    return url;
  }
  const base = new URL(backendAssetsBaseUrl);
  return `${base.origin}${url.startsWith('/') ? url : `/${url}`}`;
}

async function fetchModuleArtifact(moduleId, artifact, targetFrontendDir) {
  const artifactUrl = resolveArtifactUrl(artifact);
  if (!artifactUrl) {
    throw new Error(`Module ${moduleId} has no downloadable frontend artifact URL`);
  }
  const response = await fetch(artifactUrl);
  if (!response.ok) {
    throw new Error(`Unable to fetch frontend artifact for ${moduleId}: ${response.status} ${response.statusText}`);
  }
  const archivePath = path.join(
    await fs.mkdtemp(path.join(tmpdir(), `hermes-module-${moduleId}-`)),
    `${String(artifact?.sha256 || moduleId)}.tar.gz`,
  );
  await fs.writeFile(archivePath, Buffer.from(await response.arrayBuffer()));
  await fs.rm(targetFrontendDir, { recursive: true, force: true });
  await fs.mkdir(targetFrontendDir, { recursive: true });
  await execFileAsync('tar', ['-xzf', archivePath, '-C', targetFrontendDir]);
}

function decodeFileContent(file) {
  if (!file || typeof file !== 'object') {
    return Buffer.from('');
  }
  if (file.encoding === 'base64') {
    return Buffer.from(String(file.content || ''), 'base64');
  }
  return Buffer.from(String(file.content || ''), 'utf8');
}

async function rewriteSassImports(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await rewriteSassImports(entryPath);
      continue;
    }
    if (!entry.name.endsWith('.scss')) {
      continue;
    }
    const original = await fs.readFile(entryPath, 'utf8');
    const rewritten = original
      .replace(
        /^@import\s+(['"])([^'"]+)\1\s*;$/gm,
        (_match, _quote, importPath) => `@use '${importPath}' as *;`,
      )
      .replaceAll('src/app/core/dashboard/', 'src/app/components/shared/styles/')
      .replaceAll('src/app/components/dashboard/', 'src/app/components/shared/styles/');
    if (rewritten !== original) {
      await fs.writeFile(entryPath, rewritten, 'utf8');
    }
  }
}

async function rewriteTypeScriptImports(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await rewriteTypeScriptImports(entryPath);
      continue;
    }
    if (!entry.name.endsWith('.ts')) {
      continue;
    }
    const original = await fs.readFile(entryPath, 'utf8');
    const rewritten = original
      .replaceAll('@platform-core/shared/', '@platform-components/shared/')
      .replaceAll('@platform-core/services/', '@platform-services/')
      .replaceAll('@platform-core/shared', '@platform-components/shared')
      .replaceAll('@platform-core/services', '@platform-services');
    if (rewritten !== original) {
      await fs.writeFile(entryPath, rewritten, 'utf8');
    }
  }
}

async function main() {
  const manifests = await loadModuleIndex();
  const outputDir = path.dirname(outputFile);
  await fs.mkdir(outputDir, { recursive: true });
  await fs.mkdir(generatedCacheDir, { recursive: true });
  await fs.mkdir(generatedModulesRoot, { recursive: true });
  const cacheState = await readJsonIfExists(generatedCacheFile);
  const cachedHashes = cacheState && typeof cacheState === 'object' && cacheState !== null
    ? new Map(Object.entries(cacheState.module_hashes || {}))
    : new Map();
  const lockHashes = new Map(manifests.map((item) => [item.moduleId, item.sourceSha256 || extractFrontendSha(item)]));
  const remoteModuleIds = new Set(manifests.map((item) => item.moduleId));

  for (const { moduleId, downloadPath, artifact, kind, sourceSha256 } of manifests) {
    const targetFrontendDir = path.join(generatedModulesRoot, moduleId);
    const remoteSha = sourceSha256 || extractFrontendSha(artifact);
    const cachedSha = cachedHashes.get(moduleId) || '';
    const localManifestExists = await fs.access(path.join(targetFrontendDir, 'manifest.ts')).then(() => true).catch(() => false);
    const isUpToDate = remoteSha && cachedSha && remoteSha === cachedSha && localManifestExists;

    if (kind === 'local' || kind === 'local-lock' || (moduleSyncMode !== 'remote' && isUpToDate)) {
      const manifestPath = path.join(targetFrontendDir, 'manifest.ts');
      await fs.access(manifestPath);
    } else if (artifact && (!isUpToDate || moduleSyncMode === 'remote')) {
      await fetchModuleArtifact(moduleId, artifact, targetFrontendDir);
    } else {
      const remoteAssets = await fetchModuleAssets(downloadPath);
      if (!remoteAssets || !Array.isArray(remoteAssets.files)) {
        throw new Error(`Invalid module asset payload for ${moduleId}`);
      }
      for (const file of remoteAssets.files) {
        const filePath = path.join(targetFrontendDir, String(file.path || ''));
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, decodeFileContent(file));
      }
    }
    await rewriteSassImports(path.join(targetFrontendDir, 'frontend'));
    await rewriteTypeScriptImports(path.join(targetFrontendDir, 'frontend'));
    if (remoteSha) {
      cachedHashes.set(moduleId, remoteSha);
    }
  }

  if (moduleSyncMode === 'remote') {
    const localEntries = await fs.readdir(generatedModulesRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of localEntries) {
      if (!entry.isDirectory() || remoteModuleIds.has(entry.name)) {
        continue;
      }
      await fs.rm(path.join(generatedModulesRoot, entry.name), { recursive: true, force: true });
    }
  }

  const imports = manifests
    .map(({ moduleId }) => {
      const importName = toImportName(moduleId);
      const relativePath = `./hermes-modules/${moduleId}/manifest`;
      return `import { frontendManifest as ${importName} } from '${relativePath}';`;
    })
    .join('\n');

  const exportNames = manifests.map(({ moduleId }) => toImportName(moduleId)).join(',\n  ');
  const content = `/* auto-generated by scripts/generate-module-frontends.mjs */\n` +
    `import type { FrontendModuleManifest } from '../core/module-registry/runtime-types';\n\n` +
    `${imports}\n\n` +
    `export const GENERATED_FRONTEND_MANIFESTS: FrontendModuleManifest[] = [\n  ${exportNames}\n];\n\n` +
    `export const GENERATED_FRONTEND_MANIFEST_MAP = new Map(\n` +
    `  GENERATED_FRONTEND_MANIFESTS.map((manifest) => [manifest.moduleId, manifest])\n` +
    `);\n`;

  await fs.writeFile(outputFile, content, 'utf8');

  const lockSnapshot = {
    schema_version: 1,
    module_hashes: Object.fromEntries(lockHashes),
    generated_at: new Date().toISOString(),
  };
  await fs.writeFile(generatedLockFile, `${JSON.stringify(lockSnapshot, null, 2)}\n`, 'utf8');
  await fs.writeFile(generatedCacheFile, `${JSON.stringify(lockSnapshot, null, 2)}\n`, 'utf8');
}

await main();
