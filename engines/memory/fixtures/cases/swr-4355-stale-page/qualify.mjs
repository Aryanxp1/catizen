import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repository = process.argv[2]
assert.ok(repository, 'Usage: node fixtures/cases/swr-4355-stale-page/qualify.mjs <local swr clone>')
const caseDir = fileURLToPath(new URL('.', import.meta.url))
const manifest = JSON.parse(await readFile(join(caseDir, 'vaccine.json'), 'utf8'))
const testSource = await readFile(join(caseDir, 'replay.test.tsx'), 'utf8')
const { buggy_sha: buggy, fixed_sha: fixed } = manifest.provenance

function run(command, args, cwd, expected, label, timeout = 180_000) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, NODE_ENV: 'test' }
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  process.stdout.write(output)
  if (result.error) throw new Error(`${label}: ${result.error.message}`, { cause: result.error })
  assert.equal(result.status, expected, `${label}: unexpected exit status ${result.status}`)
  return output
}

for (const [revision, isFixed] of [[buggy, false], [fixed, true]]) {
  const dir = await mkdtemp(join(tmpdir(), 'catizen-swr-4355-'))
  try {
    const archive = spawnSync('git', ['-C', repository, 'archive', '--format=tar', revision], {
      encoding: null,
      maxBuffer: 128 * 1024 * 1024
    })
    assert.equal(archive.status, 0, `could not archive ${revision}: ${archive.error?.message ?? archive.stderr?.toString()}`)
    const unpack = spawnSync('tar', ['-x', '-C', dir], { input: archive.stdout })
    assert.equal(unpack.status, 0, `could not extract ${revision}`)
    await writeFile(join(dir, 'test', 'stale-completion.replay.test.tsx'), testSource)

    run('npm', ['exec', '--yes', '--package=pnpm@10.33.0', '--', 'pnpm', 'install', '--frozen-lockfile', '--ignore-scripts'], dir, 0, 'locked dependency install', 600_000)
    const jest = ['exec', 'jest', 'test/stale-completion.replay.test.tsx', '--runInBand', '--reporters=default']
    run('npm', ['exec', '--yes', '--package=pnpm@10.33.0', '--', 'pnpm', ...jest, '--testNamePattern=control'], dir, 0, `control at ${revision}`)
    const regression = run('npm', ['exec', '--yes', '--package=pnpm@10.33.0', '--', 'pnpm', ...jest, '--testNamePattern=superseded'], dir, isFixed ? 0 : 1, `regression at ${revision}`)
    if (!isFixed) assert.match(regression, /Received: "stale"/, 'buggy result must expose the stale page value')
    console.log(JSON.stringify({ revision, control: 'PASS', regression: isFixed ? 'PASS' : 'FAIL (page cache observed stale)' }))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
