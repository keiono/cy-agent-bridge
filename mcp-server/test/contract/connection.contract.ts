import { chromium } from 'playwright'
import { expect, inject, it } from 'vitest'
import { startServer } from './bridge.js'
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
    // Attaching waits for the API object only, not for the workspace to load.
    await page.waitForFunction(() => (window as any).CyWebApi?.isReady())

    const server = await startServer(['--cdp-url', `http://127.0.0.1:${port}`])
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
