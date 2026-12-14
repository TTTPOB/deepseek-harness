/** Current capability checks; package versions belong to their manifests. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const manifest = directory => JSON.parse(readFileSync(join(root, directory, 'package.json'), 'utf8'))
export const officialVersion = manifest('apps/cli').version
export const packageManager = manifest('.').packageManager
export const selections = {
  'session-query': {
    packages: ['packages/session-query/session-query', 'packages/session/session-persistence-jsonl', 'packages/session-query/session-query-sqlite', 'packages/core/session-store', 'packages/session/session-persistence'],
    tests: ['packages/core/session-store/tests', 'packages/session/session-persistence-jsonl/tests', 'packages/session-query/session-query/tests', 'packages/session-query/session-query-sqlite/tests', 'packages/experimental/tool-session-query/tests'],
    smoke: 'smoke-session-query.mjs',
  },
  core: {
    packages: ['packages/core/agent', 'packages/preset/agent-preset-registry', 'packages/subagent/subagent', 'packages/llm/llm-pi-ai', 'packages/mcp/mcp-client', 'packages/ptc-runtime/ptc-runtime-node', 'packages/core/tool-registry-ptc', 'packages/core/tools', 'packages/fs/tool-fs-search'],
    tests: ['packages/core/agent/tests', 'packages/preset/agent-preset-registry/tests', 'packages/subagent/subagent/tests', 'packages/llm/llm-pi-ai/tests', 'packages/mcp/mcp-client/tests', 'packages/ptc-runtime/ptc-runtime-node/tests', 'packages/core/tool-registry-ptc/tests', 'packages/core/tools/tests', 'packages/fs/tool-fs-search/tests'],
    smoke: 'smoke-core-packages.mjs',
  },
  'team-model-selection': {
    packages: ['packages/subagent/subagent', 'packages/subagent/tool-subagent', 'packages/subagent/tool-subagent-control', 'packages/jobs/jobs', 'packages/jobs/jobs-local', 'packages/jobs/tool-jobs'],
    tests: ['packages/subagent/subagent/tests', 'packages/subagent/tool-subagent/tests', 'packages/subagent/tool-subagent-control/tests', 'packages/client/ui-settings-subagent/tests', 'packages/jobs/jobs-local/tests', 'packages/jobs/jobs/tests', 'packages/jobs/tool-jobs/tests'],
    smoke: 'smoke-team-model-selection.mjs',
  },
  access: {
    packages: ['packages/client/connection', 'packages/host/frontend-static', 'packages/host/webserver', 'packages/client/ui-plugin-manager', 'packages/client/ui-sidebar-terminal', 'packages/host/authentication-token', 'packages/api/session-controller', 'packages/client/remote-connection', 'packages/client/ui-session-status', 'packages/client/ui-workspace', 'packages/client/ui-subagent', 'packages/client/ui-settings-general'],
    tests: ['packages/client/connection/tests', 'packages/host/frontend-static/tests', 'packages/api/gateway/tests', 'packages/api/session-controller/tests', 'packages/host/webserver/tests', 'packages/host/authentication-token/tests', 'packages/client/ui-plugin-manager/tests', 'packages/client/ui-sidebar-terminal/tests', 'packages/client/remote-connection/tests', 'packages/client/ui-session-status/tests', 'packages/client/ui-workspace/tests', 'packages/client/ui-subagent/tests', 'packages/client/ui-settings-general/tests'],
    smoke: 'smoke-access-navigation.mjs',
  },
}
/** Keep core's timing-sensitive tests at workstation concurrency on hosted runners. */
export function vitestArgs(selection, ci) {
  const workers = ci === 'true' && selection !== 'core' ? 4 : 2
  return ['exec', 'vitest', 'run', `--maxWorkers=${workers}`, ...selections[selection].tests]
}
export function plan(selection, directories = []) {
  const checks = selections[selection]
  assert(checks, `Unknown selection ${selection}; choose ${Object.keys(selections).join(', ')}`)
  const selected = directories.length ? directories : checks.packages
  assert(new Set(selected).size === selected.length, 'Duplicate package selection')
  for (const directory of selected) assert(checks.packages.includes(directory), `${directory} is not checked by ${selection}`)
  const packages = checks.packages.map(directory => ({ directory, ...manifest(directory) }))
  const artifact = pkg => join(root, 'dist/daily-driver', `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`)
  return { ...checks, packages, selected: packages.filter(pkg => selected.includes(pkg.directory)), artifact }
}
