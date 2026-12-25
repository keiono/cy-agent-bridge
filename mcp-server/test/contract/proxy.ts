import net from 'node:net'

export interface Proxy {
  /** CDP endpoint that reaches Chrome through the proxy. */
  url: string
  /** Break every open connection. New ones are accepted. */
  cut: () => void
  /** Stop forwarding on every open connection without closing any. */
  stall: () => void
  close: () => void
}

/** A TCP proxy in front of Chrome's CDP port, to break the connection with. */
export function startProxy(chromePort: number): Promise<Proxy> {
  const sockets = new Set<net.Socket>()
  const cut = (): void => sockets.forEach((socket) => socket.destroy())
  const server = net.createServer((client) => {
    const chrome = net.connect(chromePort, '127.0.0.1')
    for (const [socket, peer] of [
      [client, chrome],
      [chrome, client],
    ]) {
      sockets.add(socket)
      socket.pipe(peer)
      socket.on('error', () => {})
      socket.on('close', () => {
        sockets.delete(socket)
        peer.destroy()
      })
    }
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo
      resolve({
        url: `http://127.0.0.1:${port}`,
        cut,
        stall: () =>
          sockets.forEach((socket) => {
            socket.unpipe()
            socket.pause()
          }),
        close: () => {
          cut()
          server.close()
        },
      })
    })
  })
}
