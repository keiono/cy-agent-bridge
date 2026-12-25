/**
 * Claude Bridge MCP Server — stdio transport.
 *
 * Exposes MCP tools that call window.CyWebApi methods in a Chrome started with
 * --remote-debugging-port=9222. It attaches on the first tool call and again
 * whenever the connection was lost (connection.ts), so Chrome may start later
 * than this server.
 *
 * Usage:
 *   node dist/server.js [--cdp-url http://localhost:9222] [--host-url <url>]
 *                       [--launch <host-url>]
 *
 * --host-url says where Cytoscape Web runs. Only tabs on that origin, or on
 * one listed in CYWEB_ALLOWED_ORIGINS (default http://localhost:5500), are
 * used.
 * --launch is for automated tests: it first starts a headless Chrome on the
 * --cdp-url port and opens <host-url> in it.
 *
 * See design/README.md for architecture.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import type { Page } from 'playwright'
import { Connection, ConnectionError } from './connection.js'
import { launchBrowser } from './launch.js'
import { allToolDefs, handleTool } from './tools/index.js'
import { handleTabTool, tabToolDefs } from './tools/tabTools.js'
import type { BridgeError, BridgeResult } from './types.js'

// ── Options ─────────────────────────────────────────────────────────────────

const option = (name: string): string | null =>
  process.argv.includes(name)
    ? process.argv[process.argv.indexOf(name) + 1]
    : null

const CDP_URL = option('--cdp-url') ?? 'http://localhost:9222'
const LAUNCH_URL = option('--launch')

const connection = new Connection({
  cdpUrl: CDP_URL,
  hostUrl: LAUNCH_URL ?? option('--host-url'),
  allowedOrigins: (process.env.CYWEB_ALLOWED_ORIGINS ?? 'http://localhost:5500')
    .split(',')
    .filter((origin) => origin.trim()),
})

// ── MCP Server ──────────────────────────────────────────────────────────────

const server = new Server(
  {
    name: 'cytoscape-web-bridge',
    version: '0.1.0',
  },
  {
    capabilities: {
      tools: {},
    },
  },
)

// ── Tool registry ───────────────────────────────────────────────────────────

const pingTool = {
  name: 'cytoscape_ping',
  description:
    'Verify the bridge connection. Returns { connected, apiDomains }, or ' +
    '{ connected: false, error } with what to do about it.',
  inputSchema: { type: 'object' as const, properties: {} },
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [pingTool, ...tabToolDefs, ...allToolDefs],
}))

// ── Tool calls ──────────────────────────────────────────────────────────────

/** How long to go on with a page that keeps reloading. */
const RETRY_MS = 15_000
/**
 * How often to send a read in that time. Each reload cuts it off once at most.
 * One that is always cut off is itself the cause.
 */
const MAX_READS = 10

async function callTool(
  toolName: string,
  params: Record<string, unknown>,
): Promise<BridgeResult<unknown>> {
  if (tabToolDefs.some(({ name }) => name === toolName)) {
    const data = await handleTabTool(connection, toolName, params)
    return { success: true, data }
  }
  const deadline = Date.now() + RETRY_MS
  for (let sent = 1; ;) {
    const page = await connection.page()
    const result =
      toolName === 'cytoscape_ping'
        ? await ping(page)
        : await handleTool(page, toolName, params)
    if (result.success) return result
    // Repeat only what changed nothing. See callApi for who reports what.
    const { code } = result.error
    if (Date.now() > deadline) return result
    if (code === 'NOT_READY') continue
    if (code === 'TRANSPORT_ERROR' && sent++ < MAX_READS) continue
    return result
  }
}

async function ping(page: Page): Promise<BridgeResult<unknown>> {
  try {
    const apiDomains = await page.evaluate(() =>
      Object.keys((window as any).CyWebApi),
    )
    return { success: true, data: { connected: true, apiDomains } }
  } catch (e) {
    return {
      success: false,
      error: { code: 'TRANSPORT_ERROR', message: String(e) },
    }
  }
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name: toolName } = request.params
  const params = (request.params.arguments ?? {}) as Record<string, unknown>

  const result = await callTool(toolName, params).catch((e: unknown) => {
    if (!(e instanceof ConnectionError)) throw e
    const { code, message, tabs } = e
    return { success: false as const, error: { code, message, tabs } }
  })

  // Convert BridgeResult to MCP text content
  if (result.success) {
    return {
      content: [{ type: 'text', text: JSON.stringify(result.data ?? {}) }],
    }
  }
  const error: BridgeError = result.error
  // Being unable to connect is an answer to a ping, not a failure of it.
  if (toolName === 'cytoscape_ping') {
    const text = JSON.stringify({ connected: false, error })
    return { content: [{ type: 'text', text }] }
  }
  return {
    content: [{ type: 'text', text: JSON.stringify({ error }) }],
    isError: true,
  }
})

// ── Startup ─────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  if (LAUNCH_URL) await launchBrowser(LAUNCH_URL, CDP_URL)
  // The client closes stdin when it is done. The connection to Chrome would
  // keep this process alive. In launch mode the browser has to end first.
  else process.stdin.once('end', () => process.exit(0))

  const transport = new StdioServerTransport()
  await server.connect(transport)
  process.stderr.write('[claude-bridge] MCP server running on stdio\n')
}

main().catch((e) => {
  process.stderr.write(`[claude-bridge] Fatal: ${e}\n`)
  process.exit(1)
})
