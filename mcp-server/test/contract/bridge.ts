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
import { chromium, type BrowserContext, type Page } from 'playwright'
import { inject } from 'vitest'
import { freePort } from './host.js'

/** The built MCP server. */
export const SERVER = fileURLToPath(
  new URL('../../dist/server.js', import.meta.url),
)

// Results are JSON whose shape is what these tests check.
type Json = any

export interface Server {
  /** Call a tool that must succeed; returns its parsed result. */
  call: (tool: string, args?: Record<string, unknown>) => Promise<Json>
  /** Call a tool that must fail; returns the error it reports. */
  callError: (tool: string, args?: Record<string, unknown>) => Promise<Json>
  close: () => Promise<void>
}

/** Start the built MCP server and connect a client to it. */
export async function startServer(
  args: string[],
  env: Record<string, string> = {},
): Promise<Server> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER, ...args],
    env,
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
  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await client.callTool({ name, arguments: args })
    const [{ text }] = reply.content as Array<{ text: string }>
    return { failed: reply.isError === true, text }
  }
  return {
    call: async (name, args) => {
      const { failed, text } = await callTool(name, args)
      if (failed) throw new Error(`${name} failed: ${text}\n${log}`)
      return JSON.parse(text)
    },
    callError: async (name, args) => {
      const { failed, text } = await callTool(name, args)
      if (!failed) throw new Error(`${name} did not fail: ${text}\n${log}`)
      return JSON.parse(text).error
    },
    close: () => client.close(),
  }
}

/** Start the installed Chrome the way a user does, for a server to attach to. */
export function startChrome(port: number): Promise<BrowserContext> {
  return chromium.launchPersistentContext('', {
    channel: 'chrome',
    headless: true,
    args: [`--remote-debugging-port=${port}`],
  })
}

/** Open Cytoscape Web in a new tab and wait until its workspace has loaded. */
export async function openHost(
  chrome: BrowserContext,
  url = inject('hostUrl'),
): Promise<Page> {
  const page = await chrome.newPage()
  await page.goto(url)
  await page.waitForFunction(() => (window as any).CyWebApi?.isReady())
  return page
}

/** Chrome's id for the tab, which is what the tools call its tabId. */
export async function idOf(page: Page): Promise<string> {
  const session = await page.context().newCDPSession(page)
  const { targetInfo } = await session.send('Target.getTargetInfo')
  return targetInfo.targetId
}

/** Arguments for creating a small network. */
export const network = (name: string) => ({ name, edgeList: [['A', 'B']] })

/** Names of the networks in the workspace, as the host lists them. */
export async function networkNames(page: Page): Promise<string[]> {
  const { networks } = await callHost(page, 'workspace.getNetworks', [])
  return networks.map(({ name }: { name: string }) => name)
}

const PANEL_EVENTS = [
  'claude:connected',
  'claude:disconnected',
  'claude:command',
  'claude:result',
  'claude:error',
]

/** Record what the bridge tells the panel in this tab, across reloads too. */
export async function recordEvents(page: Page): Promise<void> {
  const record = (types: string[]): void => {
    const seen: string[] = ((window as any).panelEvents = [])
    for (const type of types) {
      window.addEventListener(type, () => seen.push(type))
    }
  }
  await page.addInitScript(record, PANEL_EVENTS)
  await page.evaluate(record, PANEL_EVENTS)
}

/** Types of the panel events since the document loaded, in order. */
export const eventsIn = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as any).panelEvents)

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

export async function callHost(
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
