import type { BrowserContext, Page } from 'playwright'
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest'
import {
  callHost,
  eventsIn,
  network,
  openHost,
  recordEvents,
  startChrome,
  startServer,
  type Server,
} from './bridge.js'
import { freePort } from './host.js'

let port: number
let chrome: BrowserContext | undefined
let server: Server | undefined

beforeEach(async () => {
  port = await freePort()
})
afterEach(async () => {
  await server?.close()
  await chrome?.close()
  server = chrome = undefined
})

const attach = async () =>
  (server = await startServer([
    '--cdp-url',
    `http://127.0.0.1:${port}`,
    '--host-url',
    inject('hostUrl'),
  ]))

it('works when the server starts before Chrome, and after Chrome restarts', async () => {
  await attach()
  expect(await server!.callError('cytoscape_get_workspace')).toMatchObject({
    code: 'TRANSPORT_ERROR',
  })
  expect(await server!.call('cytoscape_ping')).toMatchObject({
    connected: false,
  })

  for (const _ of ['start', 'restart']) {
    chrome = await startChrome(port)
    expect(await server!.callError('cytoscape_get_workspace')).toMatchObject({
      code: 'TAB_NOT_FOUND',
    })
    const page = await openHost(chrome)
    expect(await server!.call('cytoscape_get_workspace')).toMatchObject(
      await callHost(page, 'workspace.getWorkspaceInfo', []),
    )
    expect(await server!.call('cytoscape_ping')).toMatchObject({
      connected: true,
    })
    await chrome.close()
  }
})

describe('reload', () => {
  let page: Page

  beforeEach(async () => {
    chrome = await startChrome(port)
    page = await openHost(chrome)
    await recordEvents(page)
    await attach()
  })

  it('calls made while the page reloads see the loaded workspace', async () => {
    const { networkId } = await server!.call(
      'cytoscape_create_network_from_edges',
      network('Kept'),
    )
    // The host saves a change shortly after making it.
    await page.waitForTimeout(1_000)

    // Read without a pause, so that calls fall into every part of a reload.
    let reloading = true
    const read = async () => {
      while (reloading) {
        expect(await server!.call('cytoscape_get_networks')).toMatchObject({
          networks: [{ networkId, name: 'Kept' }],
        })
      }
    }
    const reload = async () => {
      for (let i = 0; i < 5; i++) {
        await page.reload()
        await page.waitForFunction(() => (window as any).CyWebApi?.isReady())
        // A different moment each time for the next one.
        await page.waitForTimeout(i * 60)
      }
      reloading = false
    }
    await Promise.all([reload(), read(), read(), read(), read()])
  })

  it('tells the panel of the new document that the bridge is connected', async () => {
    await server!.call('cytoscape_get_networks')
    await page.reload()
    await server!.call('cytoscape_get_networks')
    await server!.call('cytoscape_get_networks')

    const call = ['claude:command', 'claude:result']
    expect(await eventsIn(page)).toEqual(['claude:connected', ...call, ...call])
  })

  it('wait_for_event reports a gap when a reload interrupts it', async () => {
    await server!.call('cytoscape_get_networks')
    const waiting = server!.callError('cytoscape_wait_for_event', {
      eventType: 'network:created',
      timeoutMs: 10_000,
    })
    await page.waitForTimeout(500)
    await page.reload()

    expect(await waiting).toMatchObject({ code: 'EVENT_GAP' })
  })
})

it('finds the tab again after it was closed and reopened', async () => {
  chrome = await startChrome(port)
  const page = await openHost(chrome)
  await attach()
  await server!.call('cytoscape_get_workspace')

  await page.close()
  expect(await server!.callError('cytoscape_get_workspace')).toMatchObject({
    code: 'TAB_NOT_FOUND',
  })
  const reopened = await openHost(chrome)

  expect(await server!.call('cytoscape_get_workspace')).toMatchObject(
    await callHost(reopened, 'workspace.getWorkspaceInfo', []),
  )
})

it('asks for a reload after the tab crashed, and works after it', async () => {
  chrome = await startChrome(port)
  const page = await openHost(chrome)
  await attach()
  await server!.call('cytoscape_get_workspace')

  const session = await chrome.newCDPSession(page)
  // Chrome never answers this one.
  void session.send('Page.crash').catch(() => {})
  await page.waitForEvent('crash')
  expect(await server!.callError('cytoscape_get_workspace')).toMatchObject({
    code: 'TRANSPORT_ERROR',
    message: expect.stringContaining('crashed'),
  })
  await session.send('Page.reload')

  expect(await server!.call('cytoscape_get_workspace')).toHaveProperty(
    'workspaceId',
  )
})
