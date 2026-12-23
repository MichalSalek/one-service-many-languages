// Builds the images of every implementation from the commit named in implementations.json.
//
//   npm run images              clone the repositories into .cache
//   npm run images -- --local   use the checkouts next to this repository, at the same commits
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dockerWithOutput } from './docker.ts'
import { type Implementation, implementations, migrateImage, serviceImage } from './implementations.ts'

const local = process.argv.includes('--local')
const cache = fileURLToPath(new URL('../.cache/', import.meta.url))
const git = (...args: string[]) => execFileSync('git', args, { stdio: 'inherit' })

function checkout(i: Implementation): string {
  const folder = `${cache}${i.id}`
  const origin = local ? fileURLToPath(new URL(`../../${basename(i.repository)}`, import.meta.url)) : i.repository
  if (!existsSync(folder)) git('clone', '--quiet', origin, folder)
  git('-C', folder, 'fetch', '--quiet', origin, i.commit)
  git('-C', folder, 'checkout', '--quiet', '--detach', i.commit)
  return folder
}

function build(context: string, tag: string, { target, args = {} }: Implementation['service']): void {
  dockerWithOutput(
    'build',
    '--quiet',
    '--tag',
    tag,
    ...(target ? ['--target', target] : []),
    ...Object.entries(args).flatMap(([name, value]) => ['--build-arg', `${name}=${value}`]),
    context,
  )
}

for (const i of implementations) {
  const context = checkout(i)
  console.log(`${i.title}: ${serviceImage(i)}`)
  build(context, serviceImage(i), i.service)
  if (i.migrate.target) build(context, migrateImage(i), i.migrate)
}
