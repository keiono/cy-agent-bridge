/**
 * Tab MCP tools (2 tools).
 *
 * They act on the connection and not on a page, so they work before a tab has
 * been chosen — which is when they are needed.
 */
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import type { Connection } from '../connection.js'

export const tabToolDefs: Tool[] = [
  {
    name: 'cytoscape_list_tabs',
    description:
      'List the browser tabs that show Cytoscape Web. ' +
      'Returns { tabs: [{ tabId, url, currentNetwork, selected }] }. ' +
      'The other tools act on the selected one.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'cytoscape_select_tab',
    description:
      'Choose the browser tab that the other tools act on, until it is closed. ' +
      'Needed when a tool fails with TAB_AMBIGUOUS; ask the user which tab ' +
      'they mean. Returns the selected tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'string',
          description: 'A tabId from cytoscape_list_tabs or TAB_AMBIGUOUS',
        },
      },
      required: ['tabId'],
    },
  },
]

export async function handleTabTool(
  connection: Connection,
  toolName: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  return toolName === 'cytoscape_list_tabs'
    ? { tabs: await connection.tabs() }
    : connection.select(params.tabId as string)
}
