import type { BrowserContext, Page } from 'playwright'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
} from 'vitest'
import {
  callHost,
  eventsIn,
  network,
  networkNames,
  openHost,
  recordEvents,
  startChrome,
  startServer,
  type Server,
} from './bridge.js'
import { freePort, serveHost } from './host.js'

/** The same Cytoscape Web on a second origin. */
let other: Awaited<ReturnType<typeof serveHost>>
let cdpUrl: string
let chrome: BrowserContext
let server: Server | undefined

beforeAll(async () => {
  other = await serveHost(inject('hostDir'))
})
afterAll(() => other?.stop())

beforeEach(async () => {
  const port = await freePort()
  cdpUrl = `http://127.0.0.1:${port}`
  chrome = await startChrome(port)
})
afterEach(async () => {
  await server?.close()
  server = undefined
  await chrome.close()
})

const hostUrl = () => inject('hostUrl')
const attach = async (env?: Record<string, string>) =>
  (server = await startServer(
    ['--cdp-url', cdpUrl, '--host-url', hostUrl()],
    env,
  ))
const workspaceIdOf = async (page: Page) =>
  (await callHost(page, 'workspace.getWorkspaceInfo', [])).workspaceId

it('uses the Cytoscape Web tab when another tab comes first', async () => {
  // Over CDP the newest tab comes first, so the blank one opens last.
  const page = await openHost(chrome)
  await chrome.newPage()
  await attach()

  expect(await server!.call('cytoscape_get_workspace')).toMatchObject({
    workspaceId: await workspaceIdOf(page),
  })
})

it('does not take the user manual for the application', async () => {
  // Help > User Manual opens it in a tab of its own. It has a CyWebApi too,
  // which never becomes ready and works on a database of its own.
  const page = await openHost(chrome)
  const manual = await chrome.newPage()
  await manual.goto(`${hostUrl()}manual/`)
  await manual.waitForFunction(() => 'CyWebApi' in window)
  await attach()

  expect(await server!.call('cytoscape_get_workspace')).toMatchObject({
    workspaceId: await workspaceIdOf(page),
  })
})

it('refuses a Cytoscape Web whose origin is not allowed', async () => {
  const page = await openHost(chrome, other.url)
  await attach()

  const error = await server!.callError(
    'cytoscape_create_network_from_edges',
    network('Refused'),
  )

  expect(error.code).toBe('TAB_NOT_FOUND')
  expect(error.message).toContain(new URL(hostUrl()).origin)
  // What else the user has open is not the agent's business.
  expect(JSON.stringify(error)).not.toContain(new URL(other.url).origin)
  expect(await networkNames(page)).toEqual([])
})

it('prefers the tab on --host-url to one on another allowed origin', async () => {
  const page = await openHost(chrome)
  const otherPage = await openHost(chrome, other.url)
  await attach({ CYWEB_ALLOWED_ORIGINS: other.url })

  expect(await server!.call('cytoscape_get_workspace')).toMatchObject({
    workspaceId: await workspaceIdOf(page),
  })

  await page.close()
  expect(await server!.call('cytoscape_get_workspace')).toMatchObject({
    workspaceId: await workspaceIdOf(otherPage),
  })
})

describe('with two Cytoscape Web tabs', () => {
  let first: Page
  let second: Page

  beforeEach(async () => {
    first = await openHost(chrome)
    second = await openHost(chrome)
    await recordEvents(first)
    await recordEvents(second)
    await attach()
  })

  it('asks which one to use, and changes nothing until told', async () => {
    const error = await server!.callError(
      'cytoscape_create_network_from_edges',
      network('Too early'),
    )

    expect(error.code).toBe('TAB_AMBIGUOUS')
    expect(error.tabs.map((tab: { url: string }) => tab.url).sort()).toEqual(
      [first.url(), second.url()].sort(),
    )
    expect(await eventsIn(first)).toEqual([])
    expect(await eventsIn(second)).toEqual([])
    expect(await networkNames(first)).toEqual([])
  })

  it('names the current network of each tab, to tell them apart', async () => {
    await showDifferentNetworks()

    const { tabs } = await server!.call('cytoscape_list_tabs')

    expect(
      tabs.map((tab: { currentNetwork: string }) => tab.currentNetwork).sort(),
    ).toEqual(['In first', 'In second'])
  })

  it('keeps to the selected tab, and tells the panels when it changes', async () => {
    const ids = await tabIds()
    await server!.call('cytoscape_select_tab', { tabId: ids.get(second) })
    await server!.call('cytoscape_get_networks')
    await openHost(chrome) // a third one makes no difference
    await server!.call('cytoscape_get_networks')

    const call = ['claude:command', 'claude:result']
    expect(await eventsIn(first)).toEqual([])
    expect(await eventsIn(second)).toEqual([
      'claude:connected',
      ...call,
      ...call,
    ])

    await server!.call('cytoscape_select_tab', { tabId: ids.get(first) })
    await server!.call('cytoscape_get_networks')

    expect(await eventsIn(first)).toEqual(['claude:connected', ...call])
    expect((await eventsIn(second)).at(-1)).toBe('claude:disconnected')
  })

  it('moves to the other tab when the selected one is closed', async () => {
    const ids = await tabIds()
    await server!.call('cytoscape_select_tab', { tabId: ids.get(second) })
    await second.close()

    await server!.call('cytoscape_get_networks')

    expect(await eventsIn(first)).toContain('claude:command')
  })

  it('refuses an unknown tab id and lists the tabs there are', async () => {
    const error = await server!.callError('cytoscape_select_tab', {
      tabId: 'nope',
    })

    expect(error.code).toBe('TAB_NOT_FOUND')
    expect(error.tabs).toHaveLength(2)
  })

  /**
   * Both tabs show one workspace, each with a current network of its own. The
   * host syncs the list of networks from tab to tab. Creating in the second
   * before it has the first one's network would drop that one from the list.
   */
  async function showDifferentNetworks(): Promise<void> {
    for (const [page, name] of [
      [first, 'In first'],
      [second, 'In second'],
    ] as const) {
      await callHost(page, 'network.createNetworkFromEdgeList', [
        { ...network(name), addToWorkspace: true },
      ])
      await expect.poll(() => networkNames(first)).toContain(name)
      await expect.poll(() => networkNames(second)).toContain(name)
    }
  }

  /** Which tab id belongs to which page, by the network only that tab shows. */
  async function tabIds(): Promise<Map<Page, string>> {
    await showDifferentNetworks()
    const { tabs } = await server!.call('cytoscape_list_tabs')
    const idOf = (name: string): string =>
      tabs.find(
        (tab: { currentNetwork: string }) => tab.currentNetwork === name,
      ).tabId
    return new Map([
      [first, idOf('In first')],
      [second, idOf('In second')],
    ])
  }
})
