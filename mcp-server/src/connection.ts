/**
 * The way to the browser: which tab the tools act on, and how to get back to
 * it after a reload, a closed tab or a lost connection.
 *
 * Nothing is set up in advance. Every tool call asks for `page()`, which
 * checks what is there and repairs what is not, so it does not matter in which
 * order Chrome, Cytoscape Web and this server start.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium, type Browser, type CDPSession, type Page } from 'playwright'
import type { BridgeError, BridgeErrorCode, TabInfo } from './types.js'

/** For Chrome to show that the connection still works. Normally milliseconds. */
const ALIVE_TIMEOUT_MS = 5_000
/** To attach to Chrome and all its tabs. */
const CONNECT_TIMEOUT_MS = 10_000
/** For a tab that is still loading to show whether it is Cytoscape Web. */
const IDENTIFY_TIMEOUT_MS = 10_000
/** For Cytoscape Web to load its workspace. */
const READY_TIMEOUT_MS = 30_000

export interface ConnectionOptions {
  /** Chrome's debugging endpoint. */
  cdpUrl: string
  /** Where the user runs Cytoscape Web. Allowed, and preferred to the rest. */
  hostUrl: string | null
  /** Origins on which a tab may be used. No other tab is ever looked into. */
  allowedOrigins: string[]
}

/** No tab can be used right now. Nothing has been called when this is thrown. */
export class ConnectionError extends Error implements BridgeError {
  constructor(
    readonly code: BridgeErrorCode,
    message: string,
    readonly tabs?: TabInfo[],
  ) {
    super(message)
  }
}

export class Connection {
  private readonly cdpUrl: string
  private readonly hostUrl: string | null
  private readonly origins: Set<string>

  private browser: Browser | null = null
  /** Talks to Chrome itself, so a busy tab does not hold it up. */
  private chrome: CDPSession | null = null

  /** The tab in use. Its id outlives reloads and lost connections. */
  private selectedId: string | null = null
  private readonly ids = new WeakMap<Page, string>()

  /** The page whose present document knows that the bridge is connected. */
  private announced: Page | null = null
  private opening: Promise<Page> | null = null
  private connecting: Promise<Browser> | null = null

  constructor({ cdpUrl, hostUrl, allowedOrigins }: ConnectionOptions) {
    this.cdpUrl = cdpUrl
    this.hostUrl = hostUrl && new URL(hostUrl).href.replace(/\/*$/, '/')
    this.origins = new Set(
      [...allowedOrigins, ...(hostUrl ? [hostUrl] : [])].map(
        (url) => new URL(url).origin,
      ),
    )
  }

  /**
   * The tab to call, with its workspace loaded. Connects, chooses a tab and
   * waits as needed; calls made at the same time share the work.
   */
  page(): Promise<Page> {
    this.opening ??= this.open().finally(() => (this.opening = null))
    return this.opening
  }

  /** The tabs that can be used, for the user to choose from. */
  tabs(): Promise<TabInfo[]> {
    return this.inOneConnection(async (browser) =>
      this.describe(await this.findTabs(browser)),
    )
  }

  /** Use this tab from now on. */
  select(tabId: string): Promise<TabInfo> {
    return this.inOneConnection(async (browser) => {
      const pages = await this.findTabs(browser)
      for (const page of pages) {
        if ((await this.idOf(page)) !== tabId) continue
        this.selectedId = tabId
        return (await this.describe([page]))[0]
      }
      throw new ConnectionError(
        'TAB_NOT_FOUND',
        `No Cytoscape Web tab has the id ${tabId}.`,
        await this.describe(pages),
      )
    })
  }

  private async open(): Promise<Page> {
    for (;;) {
      const page = await this.inOneConnection(
        async (browser) =>
          (await this.selectedPage(browser)) ?? this.choose(browser),
      )
      const state = await waitForState(
        page,
        ['ready', 'manual'],
        READY_TIMEOUT_MS,
      )
      if (state === 'ready') {
        await this.announce(page)
        return page
      }
      // Closed while waiting, or shows something else by now: look again. A
      // slow Cytoscape Web looks like something else at first, so that takes
      // the full wait. Giving up early could act on the wrong tab.
      if (page.isClosed()) continue
      if (state === 'manual' || state === 'unknown') {
        this.selectedId = null
        continue
      }
      // Not one answer. In case it is the connection's fault, take a new one.
      if (state === null) this.disconnect()
      throw new ConnectionError(
        'NOT_READY',
        `Cytoscape Web did not finish loading within ${READY_TIMEOUT_MS / 1000} s. ` +
          `Nothing was done. Look at the tab at ${page.url()}, reload it if ` +
          'it is stuck, and call again.',
      )
    }
  }

  private connect(): Promise<Browser> {
    this.connecting ??= this.attach().finally(() => (this.connecting = null))
    return this.connecting
  }

  private async attach(): Promise<Browser> {
    const { browser, chrome } = this
    if (browser && chrome) {
      const alive = await within(
        ALIVE_TIMEOUT_MS,
        chrome.send('Browser.getVersion'),
      ).catch(() => null)
      if (alive && this.isConnected(browser)) return browser
      this.disconnect()
    }
    try {
      const browser = await chromium.connectOverCDP(
        // If this fails, let Playwright resolve the address itself.
        await resolveWsUrl(this.cdpUrl).catch(() => this.cdpUrl),
        { timeout: CONNECT_TIMEOUT_MS },
      )
      this.browser = browser
      this.chrome = await within(
        ALIVE_TIMEOUT_MS,
        browser.newBrowserCDPSession(),
      )
      process.stderr.write(`[claude-bridge] Attached to ${this.cdpUrl}\n`)
      return browser
    } catch (e) {
      this.disconnect()
      throw new ConnectionError(
        'TRANSPORT_ERROR',
        `Could not attach to Chrome at ${this.cdpUrl}. If it is not running, ` +
          'start it with --remote-debugging-port and --user-data-dir. If it ' +
          'is, reload or close any tab that has crashed or hangs. Then call ' +
          `again. (${firstLine(e)})`,
      )
    }
  }

  private isConnected(browser: Browser): boolean {
    return browser === this.browser && browser.isConnected()
  }

  /** Leaves Chrome running. The next call connects anew. */
  private disconnect(): void {
    // Not awaited: a connection that went silent does not close politely.
    void this.browser?.close().catch(() => {})
    this.browser = this.chrome = null
  }

  private async selectedPage(browser: Browser): Promise<Page | null> {
    const pages = this.allowedPages(browser)
    const ids = await Promise.all(pages.map((page) => this.idOf(page)))
    return pages.find((_, i) => ids[i] && ids[i] === this.selectedId) ?? null
  }

  /** Take the one tab there is, or ask. */
  private async choose(browser: Browser): Promise<Page> {
    const pages = await this.findTabs(browser)
    const { hostUrl } = this
    const preferred = pages.filter(
      (page) => hostUrl && page.url().startsWith(hostUrl),
    )
    const candidates = preferred.length > 0 ? preferred : pages
    if (candidates.length === 0) {
      throw new ConnectionError(
        'TAB_NOT_FOUND',
        `No tab shows Cytoscape Web on ${[...this.origins].join(' or ')}. ` +
          `Open it in the Chrome at ${this.cdpUrl} and call again. If it is ` +
          'served from somewhere else, start this server with --host-url <url>.',
      )
    }
    if (candidates.length > 1) {
      throw new ConnectionError(
        'TAB_AMBIGUOUS',
        `${candidates.length} tabs show Cytoscape Web. Nothing was done. Ask ` +
          'the user which one to use, then call cytoscape_select_tab.',
        await this.describe(candidates),
      )
    }
    const [page] = candidates
    this.selectedId = await this.idOf(page)
    return page
  }

  /**
   * Every tab that shows Cytoscape Web. One that does not answer counts: it
   * may be busy, and leaving it out would turn a question into a guess.
   */
  private async findTabs(browser: Browser): Promise<Page[]> {
    const pages = this.allowedPages(browser)
    const states = await Promise.all(
      pages.map((page) =>
        waitForState(page, ['manual', 'loading', 'ready'], IDENTIFY_TIMEOUT_MS),
      ),
    )
    return pages.filter(
      (page, i) =>
        !page.isClosed() && states[i] !== 'manual' && states[i] !== 'unknown',
    )
  }

  /**
   * Look for tabs, and look again if the connection was lost meanwhile. All
   * tabs seem closed then, although none is, so neither what was found nor
   * an error about it counts. A connection that does not answer is lost too.
   */
  private async inOneConnection<T>(
    look: (browser: Browser) => Promise<T>,
  ): Promise<T> {
    for (;;) {
      const browser = await this.connect()
      try {
        const found = await look(browser)
        if (this.isConnected(browser)) return found
      } catch (e) {
        if (e instanceof NoAnswer && browser === this.browser) this.disconnect()
        if (this.isConnected(browser)) throw e
      }
    }
  }

  private allowedPages(browser: Browser): Page[] {
    return browser
      .contexts()
      .flatMap((context) => context.pages())
      .filter((page) => {
        const url = page.url()
        return URL.canParse(url) && this.origins.has(new URL(url).origin)
      })
  }

  /**
   * Chrome's own id for the tab, or null if the tab is gone. Chrome answers
   * this itself, however busy the tab is. Throws NoAnswer if it does not.
   */
  private async idOf(page: Page): Promise<string | null> {
    const known = this.ids.get(page)
    if (known) return known
    try {
      const targetId = await within(ALIVE_TIMEOUT_MS, readTargetId(page))
      this.ids.set(page, targetId)
      // Playwright gives up on a crashed page for good. Only a new connection
      // sees the tab again once the user has reloaded it.
      page.once('crash', () => {
        if (targetId === this.selectedId) this.disconnect()
      })
      return targetId
    } catch (e) {
      if (e instanceof NoAnswer) throw e
      return null
    }
  }

  private async describe(pages: Page[]): Promise<TabInfo[]> {
    const tabs = await Promise.all(
      pages.map(async (page) => {
        const tabId = await this.idOf(page)
        return {
          tabId: tabId ?? '',
          url: page.url(),
          currentNetwork: await within(
            IDENTIFY_TIMEOUT_MS,
            page.evaluate(readCurrentNetwork),
          ).catch(() => null),
          selected: tabId === this.selectedId,
        }
      }),
    )
    return tabs.filter(({ tabId }) => tabId)
  }

  /** Tell the panel, once per document, that this tab is in use. */
  private async announce(page: Page): Promise<void> {
    const previous = this.announced
    if (previous === page) return
    if (previous) void dispatch(previous, 'claude:disconnected')
    this.announced = page
    page.once('domcontentloaded', () => {
      if (this.announced === page) this.announced = null
    })
    await dispatch(page, 'claude:connected')
  }
}

// ── In the page ─────────────────────────────────────────────────────────────

/**
 * - `unknown`: not Cytoscape Web, or not yet far enough to tell
 * - `manual`: its user manual, which has a CyWebApi that never becomes ready
 * - `loading`: Cytoscape Web, before its workspace has loaded
 * - `ready`: calls see the user's workspace
 */
type TabState = 'unknown' | 'manual' | 'loading' | 'ready'

function readState(): TabState {
  const { __CYWEB_HOST__: host, CyWebApi: api } = window as any
  if (!host) return 'unknown'
  const base = new URL('.', host.remoteEntry).pathname
  if (/^manual(\/|$)/i.test(location.pathname.slice(base.length))) {
    return 'manual'
  }
  return api?.isReady() ? 'ready' : 'loading'
}

function readCurrentNetwork(): string | null {
  const { workspace } = (window as any).CyWebApi
  const current = workspace.getCurrentNetworkId()
  if (!current.success) return null
  const summary = workspace.getNetworkSummary(current.data.networkId)
  return summary.success ? summary.data.name : null
}

/** The panel is optional, so a page that cannot be told is no failure. */
function dispatch(page: Page, type: string): Promise<void> {
  return within(
    ALIVE_TIMEOUT_MS,
    page.evaluate((type) => {
      window.dispatchEvent(new CustomEvent(type))
    }, type),
  ).catch(() => {})
}

// ── Helpers ─────────────────────────────────────────────────────────────────

async function readTargetId(page: Page): Promise<string> {
  const session = await page.context().newCDPSession(page)
  const { targetInfo } = await session.send('Target.getTargetInfo')
  void session.detach().catch(() => {})
  return targetInfo.targetId
}

/**
 * Ask a tab for its state until it is one of `wanted`. Otherwise returns the
 * last answer when time is up or the tab closes, or null if there was none.
 */
async function waitForState(
  page: Page,
  wanted: TabState[],
  timeoutMs: number,
): Promise<TabState | null> {
  const deadline = Date.now() + timeoutMs
  let state: TabState | null = null
  while (!page.isClosed() && Date.now() < deadline) {
    // Rejects when the page navigates meanwhile. The next document answers.
    state = await within(deadline - Date.now(), page.evaluate(readState)).catch(
      () => null,
    )
    if (state && wanted.includes(state)) break
    await sleep(100)
  }
  return state
}

class NoAnswer extends Error {}

/** Playwright's evaluate and send have no timeout of their own. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new NoAnswer(`No answer in ${ms} ms`)), ms)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

const firstLine = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).split('\n')[0]

/**
 * Resolve the WebSocket debugger URL from the CDP HTTP endpoint.
 * When connecting from WSL2 to Windows Chrome, the /json/version endpoint
 * returns ws://localhost:... but we need ws://<windows-ip>:...
 * This function fetches the WS URL and replaces the host if needed.
 */
async function resolveWsUrl(cdpUrl: string): Promise<string> {
  const url = new URL(cdpUrl)
  const res = await fetch(`${cdpUrl}/json/version`, {
    signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
  })
  const json = (await res.json()) as { webSocketDebuggerUrl?: string }
  const wsUrl = json.webSocketDebuggerUrl
  if (!wsUrl)
    throw new Error('No webSocketDebuggerUrl in /json/version response')
  // Replace host in WS URL with the host from the user-provided CDP URL
  // This handles the WSL2 case where Chrome reports ws://localhost but we
  // need ws://172.x.x.x
  const wsUrlObj = new URL(wsUrl)
  wsUrlObj.hostname = url.hostname
  wsUrlObj.port = url.port
  return wsUrlObj.toString()
}
