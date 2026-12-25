import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { readCx2Fixture, startBridge, type Bridge } from './bridge.js'

let bridge: Bridge

beforeAll(async () => {
  bridge = await startBridge()
})
afterAll(() => bridge?.close())

/** A -> B -> C. The host numbers the nodes 0, 1, 2 and the edges e0, e1. */
const createPath = () =>
  bridge.call('cytoscape_create_network_from_edges', {
    name: 'Path',
    edgeList: [
      ['A', 'B'],
      ['B', 'C'],
    ],
  })

describe('network creation', () => {
  it('create_network_from_edges returns the id and counts of the network it made', async () => {
    const created = await createPath()

    expect(
      await bridge.host('workspace.getNetworkSummary', created.networkId),
    ).toMatchObject({ name: 'Path', nodeCount: 3, edgeCount: 2 })
    expect(created).toEqual({
      networkId: expect.any(String),
      nodeCount: 3,
      edgeCount: 2,
    })
  })

  it('create_network_from_cx2 returns the id and counts of the network it made', async () => {
    const created = await bridge.call('cytoscape_create_network_from_cx2', {
      cxData: readCx2Fixture('small-network.valid.cx2'),
    })

    expect(
      await bridge.host('workspace.getNetworkSummary', created.networkId),
    ).toMatchObject({
      name: 'Test Network 20 nodes',
      nodeCount: 20,
      edgeCount: 30,
    })
    expect(created).toEqual({
      networkId: expect.any(String),
      nodeCount: 20,
      edgeCount: 30,
    })
  })
})

describe('tools on an existing network', () => {
  let networkId: string

  beforeEach(async () => {
    networkId = (await createPath()).networkId
  })

  it('select replaces the selection, and get_selection reads it', async () => {
    await bridge.call('cytoscape_select', { networkId, nodeIds: ['0'] })
    await bridge.call('cytoscape_select', {
      networkId,
      nodeIds: ['1', '2'],
      edgeIds: ['e1'],
    })

    const selection = { selectedNodes: ['1', '2'], selectedEdges: ['e1'] }
    expect(await bridge.host('selection.getSelection', networkId)).toEqual(
      selection,
    )
    expect(await bridge.call('cytoscape_get_selection', { networkId })).toEqual(
      selection,
    )
  })

  it('create_column, set_value and get_value agree with the node table', async () => {
    const table = { networkId, tableType: 'node' }
    await bridge.call('cytoscape_create_column', {
      ...table,
      columnName: 'score',
      dataType: 'double',
      defaultValue: 1.5,
    })
    await bridge.call('cytoscape_set_value', {
      ...table,
      elementId: '1',
      column: 'score',
      value: 7.25,
    })

    expect(
      await bridge.host('table.getTable', networkId, 'node'),
    ).toMatchObject({
      columns: expect.arrayContaining([{ name: 'score', type: 'double' }]),
      rows: [
        { id: '0', score: 1.5 },
        { id: '1', score: 7.25 },
        { id: '2', score: 1.5 },
      ],
    })
    expect(
      await bridge.call('cytoscape_get_value', {
        ...table,
        elementId: '1',
        column: 'score',
      }),
    ).toEqual({ value: 7.25 })
  })

  it('create_continuous_mapping installs the mapping in the host', async () => {
    await bridge.host(
      'table.createColumn',
      networkId,
      'node',
      'score',
      'double',
      0,
    )
    const vpName = 'nodeBackgroundColor'
    expect(
      await bridge.host('visualStyle.getMapping', networkId, vpName),
    ).toEqual({ mapping: undefined })

    await bridge.call('cytoscape_create_continuous_mapping', {
      networkId,
      vpName,
      vpType: 'color',
      attribute: 'score',
      attributeValues: [0, 10],
      attributeType: 'double',
    })

    expect(
      await bridge.host('visualStyle.getMapping', networkId, vpName),
    ).toMatchObject({
      mapping: {
        type: 'continuous',
        attribute: 'score',
        min: { value: 0 },
        max: { value: 10 },
      },
    })
  })
})
