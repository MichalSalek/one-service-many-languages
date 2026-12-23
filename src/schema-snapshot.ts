// Writes spec/schema.json from the implementation that owns the schema of the platform.
import { writeFileSync } from 'node:fs'
import { implementation } from './implementations.ts'
import { describeSchema } from './schema.ts'
import { Stack } from './stack.ts'

const stack = new Stack()
try {
  await stack.start()
  await stack.migrate(implementation('typescript'))
  writeFileSync(
    new URL('../spec/schema.json', import.meta.url),
    `${JSON.stringify(await describeSchema(stack.db), null, 2)}\n`,
  )
} finally {
  await stack.stop()
}
