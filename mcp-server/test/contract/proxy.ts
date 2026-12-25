import net from 'node:net'

export interface Proxy {
  /** CDP endpoint that reaches Chrome through the proxy. */
  url: string
  /** Break every open connection. New ones are accepted. */
  cut: () => void
  /** Stop forwarding on every open connection without closing any. */
  stall: () => void
  /** Stall once Chrome has sent this text, which still gets through. */
  stallAfter: (text: string) => void
  close: () => void
}

/** A TCP proxy in front of Chrome's CDP port, to break the connection with. */
export function startProxy(chromePort: number): Promise<Proxy> {
  const sockets = new Set<net.Socket>()
  const cut = (): void => sockets.forEach((socket) => socket.destroy())
  const stall = (): void =>
    sockets.forEach((socket) => {
      socket.unpipe()
      socket.pause()
    })
  let stallText: string | null = null
  const server = net.createServer((client) => {
    const chrome = net.connect(chromePort, '127.0.0.1')
    for (const [socket, peer] of [
      [client, chrome],
      [chrome, client],
    ]) {
      sockets.add(socket)
      socket.on('error', () => {})
      socket.on('close', () => {
        sockets.delete(socket)
        peer.destroy()
      })
    }
    client.once('data', (request) => {
      // Decline compression, or stallAfter() could not read the answers.
      const plain = request
        .toString('latin1')
        .replace('permessage-deflate', 'no-compression')
      chrome.write(plain, 'latin1')
      client.pipe(chrome)
    })
    chrome.pipe(client)
    // Runs after pipe() has passed the chunk on.
    chrome.on('data', (chunk) => {
      if (!stallText || !chunk.includes(stallText)) return
      stallText = null
      stall()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo
      resolve({
        url: `http://127.0.0.1:${port}`,
        cut,
        stall,
        stallAfter: (text) => (stallText = text),
        close: () => {
          cut()
          server.close()
        },
      })
    })
  })
}
