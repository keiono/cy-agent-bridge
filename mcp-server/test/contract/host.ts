/**
 * The host under test: Cytoscape Web at the pinned commit, built and served
 * locally.
 *
 * The checkout lives outside the repository on purpose. Inside it, the root
 * `vitest run` would collect the host's own unit tests.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import pin from './host-pin.json' with { type: 'json' }

const cacheRoot = path.join(os.homedir(), '.cache', 'cy-agent-bridge')

function run(command: string, args: string[], cwd: string): void {
  try {
    execFileSync(command, args, { cwd, stdio: 'pipe', encoding: 'utf8' })
  } catch (e) {
    const { stdout, stderr } = e as { stdout?: string; stderr?: string }
    throw new Error(
      `"${command} ${args.join(' ')}" failed in ${cwd}\n` +
        `${stdout ?? ''}\n${stderr ?? ''}`,
      { cause: e },
    )
  }
}

/**
 * Clone and build the pinned commit, or reuse an earlier build of it.
 * Returns the checkout directory.
 */
export function prepareHost(): string {
  const dir = path.join(cacheRoot, `cytoscape-web-${pin.commit}`)
  if (fs.existsSync(dir)) return dir

  process.stderr.write(`[contract] Building cytoscape-web@${pin.commit}\n`)
  fs.mkdirSync(cacheRoot, { recursive: true })
  // Built under a temporary name and renamed at the end, so an interrupted
  // build is never mistaken for a finished one.
  const partial = fs.mkdtempSync(path.join(cacheRoot, 'partial-'))
  try {
    run('git', ['init', '--quiet'], partial)
    run(
      'git',
      ['fetch', '--quiet', '--depth=1', pin.repository, pin.commit],
      partial,
    )
    run('git', ['checkout', '--quiet', '--detach', 'FETCH_HEAD'], partial)
    run('npm', ['ci', '--no-audit', '--no-fund'], partial)
    run('npm', ['run', 'build'], partial)
    fs.renameSync(partial, dir)
  } catch (e) {
    fs.rmSync(partial, { recursive: true, force: true })
    throw e
  }
  return dir
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo
      probe.close(() => resolve(port))
    })
  })
}

async function waitForHttp(url: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Host server exited with code ${child.exitCode}`)
    }
    try {
      if ((await fetch(url)).ok) return
    } catch {
      // Not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Host did not answer at ${url} within 30s`)
}

/** Serve a built checkout with the host's own `vite preview`. */
export async function serveHost(
  dir: string,
): Promise<{ url: string; stop: () => void }> {
  const port = await freePort()
  const child = spawn(
    process.execPath,
    [
      path.join(dir, 'node_modules/vite/bin/vite.js'),
      'preview',
      `--port=${port}`,
      '--strictPort',
    ],
    { cwd: dir, stdio: 'ignore' },
  )
  const url = `http://localhost:${port}/`
  try {
    await waitForHttp(url, child)
  } catch (e) {
    child.kill()
    throw e
  }
  return { url, stop: () => child.kill() }
}
