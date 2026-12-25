/**
 * Launch mode — start a browser for automation instead of attaching to one.
 *
 * It only adds a step before the normal connection: Chrome is started
 * headless with the CDP port the server is about to attach to. Everything
 * after that is the path an interactive session takes (ADR-0002).
 */
import { chromium } from 'playwright'

/**
 * Start the installed Chrome on an empty temporary profile and open
 * `hostUrl` in it. The browser ends with this process, and this process ends
 * when the MCP client closes stdin, so neither outlives a test run.
 */
export async function launchBrowser(
  hostUrl: string,
  cdpUrl: string,
): Promise<void> {
  const { port } = new URL(cdpUrl)
  const context = await chromium.launchPersistentContext('', {
    channel: 'chrome',
    headless: true,
    args: [`--remote-debugging-port=${port}`],
  })
  process.stdin.once('end', () => {
    void context.close().finally(() => process.exit(0))
  })
  const page = context.pages()[0]
  await page.goto(hostUrl)
  // The API object appears before the workspace has loaded. A call in between
  // reads an empty workspace, so wait for readiness and not for the object.
  await page.waitForFunction(() => (window as any).CyWebApi?.isReady())
}
