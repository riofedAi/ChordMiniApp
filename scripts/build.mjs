// Build wrapper: runs `next build` (Turbopack, the Next.js 16 default) with a
// raised V8 heap limit so the production build fits in memory-constrained
// hosts (~4 GB containers, e.g. Altare). The previous webpack build compiled
// the whole module graph in a single node process (> 3 GB RSS, OOM-killed);
// Turbopack compiles in Rust with a much smaller footprint.
// Works on any platform; set BUILD_MAX_OLD_SPACE_SIZE (in MB) to override.
//
// After a successful build, the symlinks Turbopack emits for server external
// packages (e.g. `.next/node_modules/@aws-sdk/client-s3-<hash>`) are replaced
// with real copies of their targets. With Next.js 16 + Turbopack, packages on
// the default server-external list (e.g. @aws-sdk/client-s3) are not bundled:
// Turbopack emits hashed alias SYMLINKS under .next/node_modules instead
// (vercel/next.js#87737 — still open as of 16.3.x). Deployment platforms that
// promote the build folder without preserving symlinks (e.g. Altare staging →
// /home/container) leave these aliases unresolvable at runtime:
//   Error: Failed to load external module @aws-sdk/client-s3-<hash>:
//          Error: Cannot find module '@aws-sdk/client-s3-<hash>'
// Materializing them makes .next self-contained no matter how the folder is
// transferred. Locally this is a no-op equivalent (a byte-identical copy of
// what the symlink resolves to). Remove this step once the upstream fix ships.
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { cp, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const heapSizeMb = process.env.BUILD_MAX_OLD_SPACE_SIZE || '2816';

const env = { ...process.env, NEXT_TELEMETRY_DISABLED: '1' };
if (!/(^|\s)--max-old-space-size=/.test(env.NODE_OPTIONS || '')) {
  env.NODE_OPTIONS = `${env.NODE_OPTIONS || ''} --max-old-space-size=${heapSizeMb}`.trim();
}

async function materializeExternalAliases(dir, counters) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const tempPath = `${entryPath}.materializing`;
      try {
        // Copy the symlink TARGET's content (dereference), then swap it in.
        await cp(entryPath, tempPath, { recursive: true, dereference: true, force: true });
        await rm(entryPath, { force: true });
        await rename(tempPath, entryPath);
        counters.replaced += 1;
      } catch (error) {
        counters.failed += 1;
        await rm(tempPath, { recursive: true, force: true }).catch(() => {});
        console.warn(
          `[build.mjs] ⚠️ failed to materialize external alias ${entryPath}: ${error?.message ?? error}`,
        );
      }
    } else if (entry.isDirectory()) {
      await materializeExternalAliases(entryPath, counters);
    }
  }
}

console.log(`> next build (turbopack) (NODE_OPTIONS=${env.NODE_OPTIONS})`);

const result = spawnSync('next', ['build'], {
  cwd: projectRoot,
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

if (result.status === 0) {
  // Turbopack emits hashed aliases directly under .next/node_modules (and the
  // standalone mirror, when output: 'standalone' is enabled).
  const aliasRoots = [
    path.join(projectRoot, '.next', 'node_modules'),
    path.join(projectRoot, '.next', 'standalone', '.next', 'node_modules'),
  ].filter(existsSync);

  const counters = { replaced: 0, failed: 0 };
  await Promise.all(aliasRoots.map((aliasRoot) => materializeExternalAliases(aliasRoot, counters)));
  console.log(
    `[build.mjs] materialized ${counters.replaced} external alias(es)` +
      (counters.failed ? `, ${counters.failed} FAILURE(S)` : ''),
  );

  if (counters.failed > 0) {
    // A broken alias means the deployed artifact would crash at runtime on
    // the affected routes; fail the build here, where it is visible.
    console.error('[build.mjs] unresolved external aliases would crash the deployed app');
    process.exit(1);
  }
}

console.error(`[build.mjs] next exited: status=${result.status} signal=${result.signal} error=${result.error?.message ?? 'none'}`);
process.exit(result.status ?? 1);
