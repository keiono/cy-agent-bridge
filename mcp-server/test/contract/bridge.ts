/**
 * Test fixture: the real MCP server, driving the pinned host in headless
 * Chrome.
 *
 * Nothing here is mocked. Tools are called through an MCP client over stdio.
 * `host()` reads the host over a separate CDP connection, without the bridge,
 * so a tool is judged by what it did and not only by what it said.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { chromium, type Page } from 'playwright'
import { inject } from 'vitest'
import { freePort } from './host.js'

const SERVER = fileURLToPath(new URL('../../dist/server.js', import.meta.url))

// Results are JSON whose shape is what these tests check.
type Json = any

export interface Server {
  /** Call a tool that must succeed; returns its parsed result. */
  call: (tool: string, args?: Record<string, unknown>) => Promise<Json>
  close: () => Promise<void>
}

/** Start the built MCP server and connect a client to it. */
export async function startServer(args: string[]): Promise<Server> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER, ...args],
    stderr: 'pipe',
  })
  let log = ''
  transport.stderr?.on('data', (chunk) => (log += chunk))
  const client = new Client({ name: 'contract-test', version: '0.0.0' })
  try {
    await client.connect(transport)
  } catch (e) {
    throw new Error(`MCP server did not start:\n${log}`, { cause: e })
  }
  return {
    call: async (name, args = {}) => {
      const reply = await client.callTool({ name, arguments: args })
      const [{ text }] = reply.content as Array<{ text: string }>
      const body = JSON.parse(text)
      // The "not connected" reply carries no isError flag.
      if (reply.isError || body?.success === false) {
        throw new Error(`${name} failed: ${text}\n${log}`)
      }
      return body
    },
    close: () => client.close(),
  }
}

export interface Bridge {
  call: Server['call']
  /** Call the host's App API directly and unwrap the result. */
  host: (method: string, ...args: unknown[]) => Promise<Json>
  close: () => Promise<void>
}

/** Start the server in launch mode, with a second way into its browser. */
export async function startBridge(): Promise<Bridge> {
  const cdpUrl = `http://127.0.0.1:${await freePort()}`
  const server = await startServer([
    '--launch',
    inject('hostUrl'),
    '--cdp-url',
    cdpUrl,
  ])
  try {
    const browser = await chromium.connectOverCDP(cdpUrl)
    const page = browser.contexts()[0].pages()[0]
    return {
      call: server.call,
      host: (method, ...args) => callHost(page, method, args),
      close: async () => {
        await browser.close()
        await server.close()
      },
    }
  } catch (e) {
    await server.close()
    throw e
  }
}

async function callHost(
  page: Page,
  method: string,
  args: unknown[],
): Promise<Json> {
  const reply = await page.evaluate(
    async ({ method, args }) => {
      const api = await (window as any).CyWebApi.whenReady()
      const [domain, fn] = method.split('.')
      return api[domain][fn](...args)
    },
    { method, args },
  )
  if (!reply.success) {
    throw new Error(`${method} failed: ${JSON.stringify(reply.error)}`)
  }
  return reply.data
}

/** Read a CX2 document from the pinned host's own test fixtures. */
export function readCx2Fixture(name: string): unknown[] {
  return JSON.parse(
    fs.readFileSync(
      path.join(inject('hostDir'), 'test/fixtures/cx2/valid', name),
      'utf8',
    ),
  )
}
