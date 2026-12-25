import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { chromium } from 'playwright'
import { expect, inject, it } from 'vitest'
import {
  eventsIn,
  idOf,
  openHost,
  recordEvents,
  SERVER,
  startChrome,
  startServer,
} from './bridge.js'
import { freePort } from './host.js'

it('without --launch, the server attaches to a running Chrome and leaves it running', async () => {
  const port = await freePort()
  const context = await chromium.launchPersistentContext('', {
    channel: 'chrome',
    headless: true,
    args: [`--remote-debugging-port=${port}`],
  })
  try {
    const page = context.pages()[0]
    await page.goto(inject('hostUrl'))

    const server = await startServer([
      '--cdp-url',
      `http://127.0.0.1:${port}`,
      '--host-url',
      inject('hostUrl'),
    ])
    try {
      const { workspaceId } = await server.call('cytoscape_get_workspace')
      expect(
        await page.evaluate(
          () => (window as any).CyWebApi.workspace.getWorkspaceInfo().data,
        ),
      ).toMatchObject({ workspaceId, networkCount: 0 })
    } finally {
      await server.close()
    }

    expect(await page.evaluate(() => document.readyState)).toBe('complete')
  } finally {
    await context.close()
  }
})

it('the server exits when its client closes stdin, and Chrome does not', async () => {
  const port = await freePort()
  const chrome = await startChrome(port)
  const page = await openHost(chrome)
  const server = spawn(
    process.execPath,
    [
      SERVER,
      '--cdp-url',
      `http://127.0.0.1:${port}`,
      '--host-url',
      inject('hostUrl'),
    ],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  )
  try {
    // The SDK's client transport kills a server that does not exit by itself.
    // The one for servers only reads and writes, which works on this end too.
    const client = new Client({ name: 'contract-test', version: '0.0.0' })
    await client.connect(new StdioServerTransport(server.stdout, server.stdin))
    const reply = await client.callTool({ name: 'cytoscape_get_workspace' })
    expect(reply.isError).not.toBe(true)

    const exited = once(server, 'exit', { signal: AbortSignal.timeout(5_000) })
    server.stdin.end()

    expect(await exited).toEqual([0, null])
    expect(await page.evaluate(() => document.readyState)).toBe('complete')
  } finally {
    server.kill()
    await chrome.close()
  }
})

// Here and not with the other tests about tabs, because it takes 40 s, and
// only test files run in parallel.
it('moves to another tab when the selected one shows something else', async () => {
  const port = await freePort()
  const chrome = await startChrome(port)
  const page = await openHost(chrome)
  const selected = await openHost(chrome)
  await recordEvents(page)
  const server = await startServer([
    '--cdp-url',
    `http://127.0.0.1:${port}`,
    '--host-url',
    inject('hostUrl'),
  ])
  try {
    await server.call('cytoscape_select_tab', { tabId: await idOf(selected) })
    // Served by the same origin, but not Cytoscape Web.
    await selected.goto(`${inject('hostUrl')}silent-check-sso.html`)

    await server.call('cytoscape_get_networks')

    expect(await eventsIn(page)).toContain('claude:command')
  } finally {
    await server.close()
    await chrome.close()
  }
}, 90_000)
