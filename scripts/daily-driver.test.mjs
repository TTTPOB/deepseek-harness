/** Check manifest-derived selection and fail-before-publication behavior without releasing. */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { load as parseYaml } from 'js-yaml'
import { manifest, packageManager, plan, root, selections, vitestArgs } from './daily-driver-plan.mjs'
import { requireJobs, selectRun } from './daily-driver-verify.mjs'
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

test('hosted concurrency increases outside core without changing test scope', () => {
  const workers = args => Number(args.find(arg => arg.startsWith('--maxWorkers=')).split('=')[1])
  const local = vitestArgs('core', undefined)
  assert.deepEqual(vitestArgs('core', 'true'), local)
  for (const selection of Object.keys(selections)) {
    const hosted = vitestArgs(selection, 'true')
    const workstation = vitestArgs(selection, 'false')
    assert.equal(workers(workstation), workers(local))
    if (selection !== 'core') assert(workers(hosted) > workers(workstation))
    for (const path of plan(selection).tests) assert(hosted.includes(path) && workstation.includes(path), path)
  }
})

test('a subagent UI release verifies its session navigation providers with the Web app', () => {
  const directory = 'packages/client/ui-subagent'
  const checks = plan('access', [directory])
  assert.deepEqual(checks.selected.map(pkg => pkg.directory), [directory])
  const web = manifest('packages/bundle/web-app')
  for (const name of ['ui-session-status', 'ui-workspace', 'ui-subagent']) {
    const pkg = checks.packages.find(candidate => candidate.directory === 'packages/client/' + name)
    assert(pkg && pkg.name in web.dependencies, name)
    assert(vitestArgs('access', 'true').includes(`${pkg.directory}/tests`), name)
  }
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

const push = {
  id: 12, path: '.github/workflows/daily-driver-verify.yml', head_repository: { full_name: 'fixture/repository' },
  head_sha: 'fixture', head_branch: 'daily-driver', event: 'push', status: 'completed', conclusion: 'success',
}
const jobs = ['typecheck', ...Object.keys(selections).map(key => `verify (${key})`)].map(name => ({ name, conclusion: 'success' }))

test('a release requires a matching push with every capability and typecheck successful', () => {
  const select = runs => selectRun(runs, push.head_sha, push.head_repository.full_name)
  for (const patch of [{ head_sha: 'other' }, { path: 'other.yml' }, { head_repository: { full_name: 'other/repo' } },
    { head_branch: 'upgrade/test' }, { event: 'workflow_dispatch' }, { status: 'queued' }, { conclusion: 'failure' }]) {
    const other = { ...push, ...patch, id: 99 }
    assert.throws(() => select([other]))
    assert.equal(select([other, push]), push.id)
  }
  for (const job of jobs) {
    assert.throws(() => requireJobs(jobs.filter(item => item !== job)))
    assert.throws(() => requireJobs(jobs.map(item => item === job ? { ...item, conclusion: 'skipped' } : item)))
  }
})

test('dependency-free release finds a successful rerun, checks the entire download and publishes only selected bytes', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'daily-driver-publish-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const selection = 'access'
  const checks = plan(selection, [selections[selection].packages[0]])
  const packages = artifactClosure(checks.packages)
  await mkdir(join(cwd, 'scripts'))
  for (const file of ['daily-driver', 'daily-driver-plan', 'daily-driver-artifacts', 'daily-driver-verify']) {
    await copyFile(join(root, `scripts/${file}.mjs`), join(cwd, `scripts/${file}.mjs`))
  }
  for (const dir of ['.', 'apps/cli', ...Object.values(selections).flatMap(group => group.packages)]) {
    await mkdir(join(cwd, dir), { recursive: true })
    await copyFile(join(root, dir, 'package.json'), join(cwd, dir, 'package.json'))
  }
  await writeFile(join(cwd, 'git'), '#!/bin/sh\necho fixture\n', { mode: 0o755 })
  await writeFile(join(cwd, 'pnpm'), '#!/bin/sh\nexit 7\n', { mode: 0o755 })
  await writeFile(join(cwd, 'gh'), `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const [, , command, path, ...args] = process.argv
if (command === 'release' && path === 'view') process.exit(1)
if (command === 'release' && path === 'create') writeFileSync('published', JSON.stringify(args))
else if (path.includes('/git/ref/')) console.log('fixture')
else if (path.includes('/workflows/daily-driver-verify.yml/runs?')) {
  // GitHub can omit a successful rerun when filtering by the original conclusion.
  const filtered = new URL(path, 'https://api.github.com').searchParams.has('status')
  console.log(JSON.stringify({ workflow_runs: filtered ? [] : [{ ...${JSON.stringify(push)}, run_attempt: 2 }] }))
}
else if (path.endsWith('/runs/${push.id}/jobs')) console.log(JSON.stringify({ jobs: ${JSON.stringify(jobs)} }))
else if (path.endsWith('/runs/${push.id}/artifacts?name=daily-driver-verify-${selection}')) {
  const digest = 'sha256:' + createHash('sha256').update(readFileSync('bundle.zip')).digest('hex')
  const artifact = { id: 45, name: 'daily-driver-verify-${selection}', workflow_run: ${JSON.stringify(push)}, digest,
    ...JSON.parse(process.env.PATCH) }
  console.log(JSON.stringify({ artifacts: [artifact] }))
} else if (path.endsWith('/artifacts/45/zip')) process.stdout.write(readFileSync('bundle.zip'))
else process.exit(2)
`, { mode: 0o755 })
  const names = packages.map(pkg => checks.artifact(pkg).split('/').at(-1))
  const entries = packages.map(({ name, version }, i) => [names[i], { name, version }])
  const pack = patch => execFileSync('python3', ['-', JSON.stringify(entries), JSON.stringify(patch)], { cwd, input: `
import io, json, sys, tarfile, zipfile
entries = json.loads(sys.argv[1])
with zipfile.ZipFile('bundle.zip', 'w') as archive:
    for name, pkg in entries:
        patch = json.loads(sys.argv[2]) if name == entries[-1][0] else {}
        if patch.get('omit'): continue
        data = json.dumps({**pkg, **patch}).encode()
        with tarfile.open(name, 'w:gz') as tar:
            info = tarfile.TarInfo('package/package.json')
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        archive.write(name)
` })
  const release = patch => spawnSync(process.execPath, ['scripts/daily-driver.mjs', 'release', selection, checks.selected[0].directory], {
    cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, PATH: `${cwd}:${process.env.PATH}`,
      GH_REPO: push.head_repository.full_name, RELEASE_TAG: 'daily-driver-test', PATCH: JSON.stringify(patch) },
  })
  for (const patch of [{ name: 'wrong' }, { version: 'wrong' }, { omit: true }]) {
    pack(patch)
    assert.notEqual(release({}).status, 0)
    await assert.rejects(access(join(cwd, 'published')), { code: 'ENOENT' })
  }
  pack({})
  for (const patch of [{ digest: 'wrong' }, { expired: true }, { workflow_run: { ...push, id: 42 } }, { name: 'other' }]) {
    assert.notEqual(release(patch).status, 0)
    await assert.rejects(access(join(cwd, 'published')), { code: 'ENOENT' })
  }
  const result = release({})
  assert.equal(result.status, 0, result.stderr)
  const args = JSON.parse(await readFile(join(cwd, 'published'), 'utf8'))
  const output = join(cwd, 'dist/daily-driver-release')
  assert.deepEqual(args.slice(1, args.indexOf('--verify-tag')), [join(output, names[0]), join(output, 'SHA256SUMS')])
  assert.deepEqual(await readFile(join(output, names[0])), await readFile(join(cwd, names[0])))
  assert.equal(await readFile(join(output, 'SHA256SUMS'), 'utf8'), `${createHash('sha256').update(await readFile(join(cwd, names[0]))).digest('hex')}  ${names[0]}\n`)
})

for (const scenario of ['existing-release', 'missing-run']) {
  test(`${scenario} never creates or edits a release`, async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'daily-driver-release-test-'))
    try {
      const log = join(temporary, 'commands')
      for (const [name, body] of [
        ['git', 'echo fixture'],
        ['gh', `printf '%s\\n' "$*" >> "$COMMAND_LOG"\nif [ "$1" = api ]; then case "$2" in */actions/*) echo '{"workflow_runs":[]}' ;; *) echo fixture ;; esac; exit 0; fi\nif [ "$1 $2" = 'release view' ]; then exit ${scenario === 'existing-release' ? 0 : 1}; fi\nexit 0`],
        ['pnpm', 'echo prepare-failed >&2; exit 7'],
      ]) await writeFile(join(temporary, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
      const result = spawnSync(process.execPath, ['scripts/daily-driver.mjs', 'release', 'core'], {
        cwd: root, encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, PATH: `${temporary}:${process.env.PATH}`, COMMAND_LOG: log,
          GH_REPO: 'fixture/repository', RELEASE_TAG: 'daily-driver-test' },
      })
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, scenario === 'existing-release' ? /never overwrite/ : /No successful daily-driver push/)
      const commands = await readFile(log, 'utf8')
      assert(!commands.includes('release create'))
      assert(!commands.includes('release edit'))
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  })
}
