/** Download release inputs from the full push workflow without installing workspace dependencies. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, openSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { artifactClosure } from './daily-driver-artifacts.mjs'
import { selections } from './daily-driver-plan.mjs'

const recovery = 'Rerun the original push Verify while GitHub permits it. Otherwise push a new commit, ' +
  'wait for full verification and use a new tag; never move the old tag.'

/** Select only a completed push of the release commit in this repository. */
export function selectRun(runs, sha, repo) {
  const run = runs.find(item => item.path === '.github/workflows/daily-driver-verify.yml' &&
    item.head_repository?.full_name === repo && item.head_sha === sha && item.head_branch === 'daily-driver' &&
    item.event === 'push' && item.status === 'completed' && item.conclusion === 'success')
  assert(run, `No successful daily-driver push Verify for ${sha}. ${recovery}`)
  return run.id
}

/** Reject a narrowed matrix or a skipped job even when GitHub reports overall success. */
export function requireJobs(jobs) {
  for (const name of ['typecheck', ...Object.keys(selections).map(key => `verify (${key})`)]) {
    assert(jobs.some(job => job.name === name && job.conclusion === 'success'), `Missing successful Verify job: ${name}`)
  }
}

/** Check the download and all smoke prerequisites in a fresh directory; return the source run ID. */
export function verifiedArtifacts(repo, sha, selection, checks, directory) {
  const api = `repos/${repo}/actions`
  const get = path => JSON.parse(execFileSync('gh', ['api', `${api}/${path}`], { encoding: 'utf8' }))
  // Server-side status filtering can miss a successful rerun after a failed first attempt.
  const query = `branch=daily-driver&event=push&head_sha=${sha}`
  const runs = get(`workflows/daily-driver-verify.yml/runs?${query}`).workflow_runs
  const runId = selectRun(runs, sha, repo)
  requireJobs(get(`runs/${runId}/jobs`).jobs)
  const name = `daily-driver-verify-${selection}`
  const { artifacts } = get(`runs/${runId}/artifacts?name=${name}`)
  const [artifact] = artifacts
  assert(artifacts.length === 1 && artifact.name === name && !artifact.expired &&
    artifact.workflow_run.id === runId && artifact.workflow_run.head_sha === sha,
    `Expected one unexpired ${name} from Verify run ${runId}. ${recovery}`)

  const archive = join(directory, 'verify.zip')
  const fd = openSync(archive, 'w')
  try {
    execFileSync('gh', ['api', `${api}/artifacts/${artifact.id}/zip`], { stdio: ['ignore', fd, 'inherit'] })
  } finally {
    closeSync(fd)
  }
  assert.equal(`sha256:${createHash('sha256').update(readFileSync(archive)).digest('hex')}`, artifact.digest,
    `Verify artifact ${artifact.id} digest mismatch`)
  const files = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' }).trimEnd().split('\n')
  const packages = artifactClosure(checks.packages)
  assert.deepEqual(files.sort(), packages.map(pkg => basename(checks.artifact(pkg))).sort(), 'Unexpected Verify files')
  execFileSync('unzip', ['-q', archive, '-d', directory])
  for (const pkg of packages) {
    const path = join(directory, basename(checks.artifact(pkg)))
    const metadata = JSON.parse(execFileSync('tar', ['-xOf', path, 'package/package.json'], { encoding: 'utf8' }))
    assert.equal(metadata.name, pkg.name)
    assert.equal(metadata.version, pkg.version)
  }
  return runId
}
