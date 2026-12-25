/**
 * Shared dispatcher — single page.evaluate() per API call.
 *
 * Dispatches claude:command before and claude:result/claude:error after.
 * See design/README.md § Dispatcher Pattern.
 */
import type { Page } from 'playwright'
import type { BridgeError, BridgeResult } from './types.js'

let callCounter = 0

/** Host methods that change nothing. Any other name counts as a change. */
const isRead = (method: string): boolean => /\.(get|list|export)/.test(method)

/**
 * Execute a CyWebApi method via CDP page.evaluate() and dispatch
 * claude:* events for the observer panel.
 *
 * @param page - Playwright Page connected via CDP
 * @param method - Dot-notated method name, e.g. 'workspace.getCurrentNetworkId'
 * @param args - Positional arguments to spread into the API call
 * @param pick - Result fields to return, as output name → dotted path into
 *   the host's data. Applied in the page, so the rest never crosses CDP.
 * @returns BridgeResult with unwrapped host data on success. After
 *   `NOT_READY` nothing has been called. `TRANSPORT_ERROR` is only for reads:
 *   a change that was cut off is `MUTATION_OUTCOME_UNKNOWN`. So a caller may
 *   repeat a call after the first two, and must not after the third.
 */
export async function callApi(
  page: Page,
  method: string,
  args: unknown[] = [],
  pick?: Record<string, string>,
): Promise<BridgeResult<unknown>> {
  const id = ++callCounter

  try {
    return await page.evaluate(
      async ({
        id,
        method,
        args,
        pick,
      }: {
        id: number
        method: string
        args: unknown[]
        pick?: Record<string, string>
      }) => {
        const [domain, fn] = method.split('.')
        const api = (window as any).CyWebApi

        // Guard: a reload may have begun since the caller checked. Before the
        // workspace has loaded, the host answers as if it were empty.
        if (!api?.isReady()) {
          return {
            success: false as const,
            error: {
              code: 'NOT_READY' as const,
              message:
                'Cytoscape Web is loading. Nothing was done; call again.',
            },
          }
        }

        // Guard: method must exist
        if (!api?.[domain]?.[fn]) {
          const error = {
            code: 'METHOD_NOT_FOUND' as const,
            message: `${method} not found on CyWebApi`,
          }
          window.dispatchEvent(
            new CustomEvent('claude:error', { detail: { id, method, error } }),
          )
          return { success: false as const, error }
        }

        // 1. Notify panel: command incoming
        window.dispatchEvent(
          new CustomEvent('claude:command', {
            detail: { id, method, params: args },
          }),
        )

        // 2. Execute the API call (spread positional args; await for async APIs)
        // An exception is the host's failure, not the connection's.
        let result
        try {
          result = await api[domain][fn](...args)
        } catch (e) {
          result = { success: false, error: { message: String(e) } }
        }

        // 3. Check host result and normalise to BridgeResult
        if (result?.success === false) {
          const error = {
            code: 'API_ERROR' as const,
            message: result.error?.message ?? 'Host API call failed',
            originalError: result.error
              ? { code: result.error.code, message: result.error.message }
              : undefined,
          }
          window.dispatchEvent(
            new CustomEvent('claude:error', { detail: { id, method, error } }),
          )
          return { success: false as const, error }
        }

        // 4. Notify panel: success (unwrap host ApiSuccess envelope)
        const data = result?.success === true ? result.data : result
        const payload = pick
          ? Object.fromEntries(
              Object.entries(pick).map(([name, path]) => [
                name,
                path.split('.').reduce((value, key) => value?.[key], data),
              ]),
            )
          : data
        window.dispatchEvent(
          new CustomEvent('claude:result', {
            detail: { id, method, result: payload },
          }),
        )

        return { success: true as const, data: payload }
      },
      { id, method, args, pick },
    )
  } catch (e) {
    // CDP / transport failure — page.evaluate() itself rejected. The call may
    // have reached the page before that.
    const error: BridgeError = isRead(method)
      ? { code: 'TRANSPORT_ERROR', message: String(e) }
      : {
          code: 'MUTATION_OUTCOME_UNKNOWN',
          message:
            `The connection to the tab broke during ${method}. The change may ` +
            'or may not have been made, and was not repeated. Read the ' +
            `current state before trying again. (${e})`,
        }
    // Best-effort, and not awaited: the page may be gone.
    void page
      .evaluate(
        ({ id, method, error }) =>
          window.dispatchEvent(
            new CustomEvent('claude:error', { detail: { id, method, error } }),
          ),
        { id, method, error },
      )
      .catch(() => {})
    return { success: false, error }
  }
}
