/**
 * The connection between the server and Chrome breaks. A proxy between the
 * two breaks it; Chrome and its tabs are not touched.
 */
import type { BrowserContext, Page } from 'playwright'
import { afterEach, beforeEach, expect, inject, it } from 'vitest'
import {
  callHost,
  network,
  networkNames,
  openHost,
  startChrome,
  startServer,
  type Server,
} from './bridge.js'
import { freePort } from './host.js'
import { startProxy, type Proxy } from './proxy.js'

let chrome: BrowserContext
let page: Page
let proxy: Proxy
let server: Server

beforeEach(async () => {
  const port = await freePort()
  chrome = await startChrome(port)
  page = await openHost(chrome)
  proxy = await startProxy(port)
  server = await startServer([
    '--cdp-url',
    proxy.url,
    '--host-url',
    inject('hostUrl'),
  ])
})
afterEach(async () => {
  await server?.close()
  proxy?.close()
  await chrome?.close()
})

/**
 * Make the next call keep the page busy for a second. `started` resolves once
 * it does: the call has reached the page, and its answer is still to come.
 */
async function slowDownNextCall(): Promise<{ started: Promise<void> }> {
  let resolve: () => void
  const started = new Promise<void>((r) => (resolve = r))
  await page.exposeFunction('callStarted', () => resolve())
  await page.evaluate(() =>
    window.addEventListener(
      'claude:command',
      () => {
        ;(window as any).callStarted()
        const end = Date.now() + 1_000
        while (Date.now() < end);
      },
      { once: true },
    ),
  )
  return { started }
}

it('returns to the selected tab, not just to any', async () => {
  await openHost(chrome)
  const { tabs } = await server.call('cytoscape_list_tabs')
  const { tabId } = tabs[1]
  await server.call('cytoscape_select_tab', { tabId })

  proxy.cut()

  await server.call('cytoscape_get_workspace')
  expect(
    (await server.call('cytoscape_list_tabs')).tabs.filter(
      (tab: { selected: boolean }) => tab.selected,
    ),
  ).toMatchObject([{ tabId }])
})

it('repeats a read that was interrupted', async () => {
  await callHost(page, 'network.createNetworkFromEdgeList', [
    { ...network('Read me'), addToWorkspace: true },
  ])
  await server.call('cytoscape_get_workspace')
  const { started } = await slowDownNextCall()

  const reading = server.call('cytoscape_get_networks')
  await started
  proxy.cut()

  expect(await reading).toMatchObject({ networks: [{ name: 'Read me' }] })
})

it('does not repeat a change that was interrupted, and says so', async () => {
  await server.call('cytoscape_get_workspace')
  const { started } = await slowDownNextCall()

  const creating = server.callError(
    'cytoscape_create_network_from_edges',
    network('Once'),
  )
  await started
  proxy.cut()

  expect(await creating).toMatchObject({ code: 'MUTATION_OUTCOME_UNKNOWN' })
  // Here the change did reach the page. A second attempt would double it.
  await server.call('cytoscape_get_workspace')
  expect(await networkNames(page)).toEqual(['Once'])
})

it('reconnects when the connection goes silent without closing', async () => {
  await server.call('cytoscape_get_workspace')
  proxy.stall()

  expect(await server.call('cytoscape_get_workspace')).toHaveProperty(
    'workspaceId',
  )
})

it.each([
  ['cytoscape_get_workspace', { workspaceId: expect.any(String) }],
  ['cytoscape_list_tabs', { tabs: [{}, {}] }],
])(
  '%s reconnects when it goes silent during the call',
  async (tool, answer) => {
    await server.call('cytoscape_get_workspace')
    // A tab the server has yet to identify, so that it has something to ask
    // after the connection has shown that it works.
    await openHost(chrome)
    proxy.stallAfter('"protocolVersion"')

    expect(await server.call(tool)).toMatchObject(answer)
  },
  60_000,
)
