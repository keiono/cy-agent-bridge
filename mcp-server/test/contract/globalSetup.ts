import type { TestProject } from 'vitest/node'
import { prepareHost, serveHost } from './host.js'

declare module 'vitest' {
  export interface ProvidedContext {
    /** Where the pinned host is served. */
    hostUrl: string
    /** Checkout of the pinned host, for its test fixtures. */
    hostDir: string
  }
}

export default async function setup(project: TestProject): Promise<() => void> {
  const hostDir = prepareHost()
  const host = await serveHost(hostDir)
  project.provide('hostUrl', host.url)
  project.provide('hostDir', hostDir)
  return host.stop
}
