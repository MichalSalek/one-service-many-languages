// Runs conformance/service.test.ts against every implementation, and the other two suites
// against every pair of them.
//
//   npm run conformance            all
//   npm run conformance -- go      one implementation, without the pairs
import { spawnSync } from 'node:child_process'
import { implementations } from './implementations.ts'

const only = process.argv[2]
let failed = false

function run(file: string, env: Record<string, string>): void {
  const { status } = spawnSync(process.execPath, ['--test', '--test-reporter=spec', `conformance/${file}`], {
    stdio: 'inherit',
    env: { ...process.env, ...env },
  })
  failed ||= status !== 0
}

for (const { id, title } of implementations) {
  if (only && only !== id) continue
  console.log(`\n${title}`)
  run('service.test.ts', { IMPLEMENTATION: id })
}
if (!only) {
  for (const [n, a] of implementations.entries())
    for (const b of implementations.slice(n + 1)) {
      console.log(`\n${a.title} and ${b.title} together`)
      run('agreement.test.ts', { IMPLEMENTATIONS: `${a.id},${b.id}` })
      run('mixed.test.ts', { IMPLEMENTATIONS: `${a.id},${b.id}` })
    }
}
process.exitCode = failed ? 1 : 0
