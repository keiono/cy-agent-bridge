/**
 * Bridge-specific types — distinct from host ApiResult/ApiError.
 *
 * These model transport and dispatch failures, not domain-specific errors.
 * See design/README.md § Bridge-Specific Types.
 */

export type BridgeErrorCode =
  | 'METHOD_NOT_FOUND'
  | 'API_ERROR'
  | 'TRANSPORT_ERROR'
  | 'SHAPING_ERROR'
  /** No tab shows Cytoscape Web, or none has the requested id. */
  | 'TAB_NOT_FOUND'
  /** Several tabs could be meant. `tabs` lists them. */
  | 'TAB_AMBIGUOUS'
  /** The workspace has not loaded. The call was not made. */
  | 'NOT_READY'
  /** The connection broke during a change, which may or may not have happened. */
  | 'MUTATION_OUTCOME_UNKNOWN'
  /** Waiting for an event was interrupted, so events may have been missed. */
  | 'EVENT_GAP'

/** A tab that shows Cytoscape Web. */
export interface TabInfo {
  /** Stays the same for as long as the tab is open. */
  tabId: string
  url: string
  /** Name of the network the tab shows, which its URL does not tell. */
  currentNetwork: string | null
  /** Whether the tools act on this tab. */
  selected: boolean
}

export interface BridgeError {
  code: BridgeErrorCode
  message: string
  /** Present only when code === 'API_ERROR'. Contains the host ApiFailure. */
  originalError?: { code: string; message: string }
  /** The tabs to choose from, when the error is about choosing one. */
  tabs?: TabInfo[]
}

export interface BridgeSuccess<T> {
  success: true
  data: T
}

export interface BridgeFailure {
  success: false
  error: BridgeError
}

export type BridgeResult<T> = BridgeSuccess<T> | BridgeFailure
