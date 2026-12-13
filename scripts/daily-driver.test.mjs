/** Check manifest-derived selection and fail-before-publication behavior without releasing. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { load as parseYaml } from 'js-yaml'
import { manifest, packageManager, plan, root, selections } from './daily-driver-plan.mjs'
import { artifactClosure, stageArtifactOverrides } from './daily-driver-artifacts.mjs'

test('artifact names follow individual manifests and a subset does not shrink the smoke closure', () => {
  const checks = plan('session-query', ['packages/session-query/session-query-sqlite'])
  assert.equal(checks.selected.length, 1)
  assert.equal(checks.packages.length, selections['session-query'].packages.length)
  for (const pkg of checks.packages) {
    assert.equal(pkg.version, manifest(pkg.directory).version)
    assert(checks.artifact(pkg).endsWith(`${pkg.version}.tgz`))
  }
  const requested = selections['session-query'].packages.slice(0, -1)
  const release = plan('session-query', requested)
  assert.deepEqual(new Set(release.selected.map(pkg => pkg.directory)), new Set(requested))
  assert(release.tests.includes('packages/core/session-store/tests'))
  assert.throws(() => plan('core', ['packages/client/connection']))
  assert.throws(() => plan('retired-batch'))
  const team = plan('team-model-selection', ['packages/subagent/tool-subagent'])
  assert.equal(team.selected.length, 1)
  assert.equal(team.packages.length, selections['team-model-selection'].packages.length)
  assert.throws(() => plan('team-model-selection', ['packages/client/connection']))
})

test('capability groups track owners and toolchain', async () => {
  const rootManifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal(packageManager, rootManifest.packageManager)
  const tools = plan('core', ['packages/core/tool-registry-ptc'])
  assert(tools.tests.includes('packages/core/tool-registry-ptc/tests'))
  assert(plan('core').tests.includes('packages/subagent/subagent/tests'))
  const runtime = plan('core', ['packages/ptc-runtime/ptc-runtime-node'])
  assert(runtime.tests.includes('packages/ptc-runtime/ptc-runtime-node/tests'))
  const search = plan('core', ['packages/fs/tool-fs-search'])
  const [plugin] = search.selected
  assert(search.tests.includes(`${plugin.directory}/tests`))
  const peers = artifactClosure(search.selected)
  for (const pkg of search.packages) {
    if (pkg.name in plugin.peerDependencies) assert(peers.some(peer => peer.name === pkg.name), pkg.name)
  }
  const closure = artifactClosure(plan('core').packages)

  assert(closure.some(pkg => pkg.directory === 'packages/core/session-store'))
  assert(closure.some(pkg => pkg.directory === 'packages/session-query/session-query'))
  assert.equal(new Set(closure.map(pkg => pkg.name)).size, closure.length)
  const team = plan('team-model-selection')
  assert(!team.packages.some(pkg => pkg.directory === 'packages/llm/llm-pi-ai'))
  const teamClosure = artifactClosure(team.packages)
  for (const pkg of team.packages) assert(teamClosure.some(candidate => candidate.name === pkg.name))
  assert.equal(new Set(teamClosure.map(pkg => pkg.name)).size, teamClosure.length)
  assert.throws(() => plan('access', ['packages/client/ui-settings']))
  assert.throws(() => plan('core', ['packages/core/agent', 'packages/core/agent']))
  for (const selection of Object.keys(selections)) {
    for (const path of [...plan(selection).packages.map(pkg => pkg.directory), ...selections[selection].tests]) {
      await access(join(root, path))
    }
  }
})

test('capability builds generate before compiling only their artifact closure and stop on generation failure', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'daily-driver-build-test-'))
  try {
    const log = join(temporary, 'commands.jsonl')
    await writeFile(join(temporary, 'pnpm'), `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(process.env.COMMAND_LOG, JSON.stringify(args) + '\\n')
if (process.env.FAIL_GENERATION && args.includes('scripts/generate-typert.ts')) process.exit(7)
`, { mode: 0o755 })
    const env = { ...process.env, PATH: `${temporary}:${process.env.PATH}`, COMMAND_LOG: log }
    for (const selection of Object.keys(selections)) {
      const checks = plan(selection)
      const packages = artifactClosure(checks.packages)
      for (const fail of [false, true]) {
        await writeFile(log, '')
        const result = spawnSync(process.execPath, ['scripts/daily-driver.mjs', 'build', selection], {
          cwd: root, env: { ...env, FAIL_GENERATION: fail ? '1' : '' }, encoding: 'utf8', timeout: 30_000,
        })
        assert.equal(result.signal, null)
        assert.equal(result.error, undefined)
        const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
        assert(calls[0].includes('scripts/generate-typert.ts'))
        if (fail) {
          assert.notEqual(result.status, 0)
          assert.equal(calls.length, 1, 'a failed generator must not compile, bundle or pack')
          continue
        }
        assert.equal(result.status, 0, result.stderr)
        const compilers = calls.filter(args => args.includes('tsc-compat'))
        assert.equal(compilers.length, 1)
        const compiler = compilers[0]
        assert.deepEqual(compiler.slice(compiler.indexOf('-b') + 1), [
          'packages/typert/generator/tsconfig.json', ...packages.map(pkg => `${pkg.directory}/tsconfig.json`),
        ])
        const bundles = calls.filter(args => args.includes('tsdown')).map(args => args[args.indexOf('--workspace') + 1])
        const prerequisites = bundles.slice(0, -packages.length)
        assert.deepEqual(bundles.slice(-packages.length), packages.map(pkg => pkg.directory))
        assert.equal(prerequisites.includes('vendor/cosmokit'), packages.some(pkg => pkg.dsh?.client))
        assert(prerequisites.every(path => path === 'vendor/cosmokit' || path.startsWith('packages/util/')))
        if (packages.some(pkg => pkg.directory === 'packages/api/session-controller')) {
          assert(prerequisites.includes('packages/util/error'), 'the browser must inline the Typert error library')
        }
        assert.deepEqual(calls.filter(args => args.includes('pack')).map(args => args[args.indexOf('--dir') + 1]),
          packages.map(pkg => pkg.directory))
      }
    }
    await writeFile(log, '')
    const prepared = spawnSync(process.execPath, ['scripts/daily-driver.mjs', 'prepare', 'access'], {
      cwd: root, env, encoding: 'utf8', timeout: 30_000,
    })
    assert.equal(prepared.signal, null)
    assert.equal(prepared.error, undefined)
    assert.equal(prepared.status, 0, prepared.stderr)
    const [install, ...extra] = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(extra.length, 0)
    assert(install.includes('install') && install.includes('--frozen-lockfile'))
    for (const pkg of plan('access').packages) assert(install.includes(`${pkg.name}...`))
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

test('release workflow exposes every capability selection in plan order', async () => {
  const workflow = parseYaml(await readFile(join(root, '.github/workflows/daily-driver-release.yml'), 'utf8'))
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.selection.options, Object.keys(selections))
})

test('isolated consumers resolve the staged artifact from their own workspace', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'daily-driver-overrides-test-'))
  try {
    const runtime = join(temporary, 'runtime')
    await mkdir(runtime)
    const asset = join(temporary, 'fixture.tgz')
    const contents = 'fixture archive bytes'
    await writeFile(asset, contents)
    const pkg = { name: 'fixture', version: 'fixture' }
    await stageArtifactOverrides(runtime, [pkg], [asset])
    const { overrides } = JSON.parse(await readFile(join(runtime, 'pnpm-workspace.yaml'), 'utf8'))
    assert.deepEqual(Object.keys(overrides), [pkg.name])
    const spec = overrides[pkg.name]
    assert.match(spec, /^file:\.\//)
    assert.equal(await readFile(join(runtime, spec.slice('file:'.length)), 'utf8'), contents)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

test('smokes reject incomplete artifact sets before installation', () => {
  for (const script of ['smoke-session-query.mjs', 'smoke-core-packages.mjs', 'smoke-team-model-selection.mjs', 'smoke-access-navigation.mjs']) {
    const args = script === 'smoke-session-query.mjs'
      ? ['query.tgz', 'jsonl.tgz', 'sqlite.tgz']
      : script === 'smoke-team-model-selection.mjs'
        ? ['subagent.tgz', 'tool-subagent.tgz', 'tool-subagent-control.tgz']
        : []
    const result = spawnSync(process.execPath, [join(root, 'scripts', script), ...args], { encoding: 'utf8', timeout: 10_000 })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Usage: node scripts\/smoke-/)
  }
})

for (const scenario of ['existing-release', 'failed-prepare']) {
  test(`${scenario} never creates or edits a release`, async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'daily-driver-release-test-'))
    try {
      const log = join(temporary, 'commands')
      for (const [name, body] of [
        ['git', 'echo fixture'],
        ['gh', `printf '%s\\n' "$*" >> "$COMMAND_LOG"\nif [ "$1" = api ]; then echo fixture; exit 0; fi\nif [ "$1 $2" = 'release view' ]; then exit ${scenario === 'existing-release' ? 0 : 1}; fi\nexit 0`],
        ['pnpm', 'echo prepare-failed >&2; exit 7'],
      ]) await writeFile(join(temporary, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
      const result = spawnSync(process.execPath, ['scripts/daily-driver.mjs', 'release', 'core'], {
        cwd: root, encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, PATH: `${temporary}:${process.env.PATH}`, COMMAND_LOG: log,
          GH_REPO: 'fixture/repository', RELEASE_TAG: 'daily-driver-test' },
      })
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, scenario === 'existing-release' ? /never overwrite/ : /prepare-failed/)
      const commands = await readFile(log, 'utf8')
      assert(!commands.includes('release create'))
      assert(!commands.includes('release edit'))
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  })
}
