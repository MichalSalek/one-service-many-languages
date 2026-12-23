// The implementations under test. Adding a language means adding an entry to implementations.json:
// everything else in this repository talks to a container and does not know what is inside.
import { readFileSync } from 'node:fs'

interface Build {
  target?: string
  args?: Record<string, string>
}

export interface Implementation {
  id: string
  title: string
  stack: string
  repository: string
  commit: string
  service: Build
  /** How the schema is created: an image of its own, or a command of the service. */
  migrate: Build & { workdir?: string; command?: string[] }
}

const manifest = JSON.parse(readFileSync(new URL('../implementations.json', import.meta.url), 'utf8')) as Record<
  string,
  Omit<Implementation, 'id'>
>

export const implementations: Implementation[] = Object.entries(manifest).map(([id, entry]) => ({ id, ...entry }))

export function implementation(id: string): Implementation {
  const found = implementations.find((i) => i.id === id)
  if (!found) throw new Error(`no implementation "${id}" in implementations.json`)
  return found
}

export const serviceImage = (i: Implementation) => `one-service/${i.id}:${i.commit.slice(0, 12)}`
export const migrateImage = (i: Implementation) =>
  i.migrate.target ? `one-service/${i.id}-migrate:${i.commit.slice(0, 12)}` : serviceImage(i)
