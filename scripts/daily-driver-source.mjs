/** Frozen source installation and focused Host/Client builds for selected workspace packages. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const [command, ...directories] = process.argv.slice(2)
assert(['install', 'build'].includes(command) && directories.length,
  'Usage: node scripts/daily-driver-source.mjs install|build <workspace-directory>...')
const targets = directories.map(directory => {
  const path = relative(root, resolve(root, directory)).replaceAll('\\', '/')
  assert(/^(packages\/[^/]+\/[^/]+|vendor\/[^/]+|apps\/[^/]+)$/.test(path),
    `Expected a workspace package directory: ${directory}`)
  return { path, ...JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8')) }
})
const run = args => execFileSync('pnpm', ['--config.verify-deps-before-run=false', ...args], { cwd: root, stdio: 'inherit', timeout: 600_000 })
if (command === 'install') {
  // Select the root importer, not its workspace dependency closure.
  const names = ['@deepseek-ai/dsh-typert-generator', '@deepseek-ai/node-addon-system-workspace', ...targets.map(target => target.name)]
  // Fork-source tests also exercise the SQLite persistence backend outside the release set.
  if (targets.some(target => target.path === 'packages/session/session-persistence-jsonl' || target.path === 'packages/api/session-controller')) {
    names.push('@deepseek-ai/dsh-session-persistence-sqlite')
  }
  // The tool catalog imports the IM integration through the shipped tool set.
  if (targets.some(target => target.path === 'packages/core/tools')) names.push('@deepseek-ai/cordis-plugin-im-core')
  run(['--filter', '@deepseek-ai/dsh-root', ...names.flatMap(name => ['--filter', `${name}...`]),
    'install', '--frozen-lockfile'])
} else {
  // Source-only Typert emits /remote projections before any Client project consumes them.
  run(['exec', 'tsx', 'scripts/generate-typert.ts'])
  run(['exec', 'tsc-compat', '-b', 'packages/typert/generator/tsconfig.json',
    ...targets.map(target => `${target.path}/tsconfig.json`)])
  if (targets.some(target => target.dsh?.client)) {
    // Browser bundles resolve inline libraries through their published JavaScript entries.
    if (targets.some(target => target.path === 'packages/api/session-controller' || target.path === 'packages/client/remote-connection')) {
      for (const directory of ['brand', 'values', 'crypto', 'error']) {
        const path = 'packages/util/' + directory
        const { name } = JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8'))
        run(['exec', 'tsdown', '--config-loader', 'native', '--workspace', path, '-F', name, '--env.DSH_BUILD_FACE', 'host'])
      }
    }
    run(['exec', 'tsdown', '--config-loader', 'native', '--workspace', 'vendor/cosmokit',
      '-F', '@deepseek-ai/cosmokit', '--env.DSH_BUILD_FACE', 'host'])
  }
  mkdirSync(join(root, 'dist/daily-driver'), { recursive: true })
  for (const target of targets) {
    // The unqualified Client preset emits both entries; its Host-only pass may intentionally be empty.
    run(['exec', 'tsdown', '--config-loader', 'native', '--workspace', target.path,
      ...(target.dsh?.client ? [] : ['-F', target.name, '--env.DSH_BUILD_FACE', 'host'])])
    run(['--dir', target.path, 'pack', '--pack-destination', join(root, 'dist/daily-driver')])
  }
}
