// The listener on 127.0.0.1:47811 with its four checks (docs/architecture.md, "The agent endpoint").
// The worker only ever listens here: it never connects to this port, so nothing of Tandem's reaches
// whoever else might hold it.
import { createServer as createHttp, type IncomingMessage, type Server as HttpServer } from 'node:http'
import type { Json } from '../core/deps.ts'

export const PORT = 47811
export const HOST = `127.0.0.1:${PORT}`
export const MAX_BODY = 1024 * 1024

export type Handle = (message: unknown) => Promise<Json | null>

// The four checks, on the headers alone: a bare status, or null to read the body.
export function checkHeaders(req: Pick<IncomingMessage, 'method' | 'url' | 'headers'>): 403 | 404 | 405 | 415 | null {
  if (req.headers.host !== HOST) return 403 // DNS rebinding
  if (req.headers.origin !== undefined) return 403 // every cross-site browser POST has one
  if (req.url !== '/mcp') return 404
  if (req.method !== 'POST') return 405
  // A page cannot send this media type without a preflight, which is never answered. Parameters
  // (`; charset=utf-8`) are allowed: they do not change that.
  if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) return 415
  return null
}

export function createListener(handle: Handle): HttpServer {
  return createHttp((req, res) => {
    const bare = (status: number) => res.writeHead(status).end()
    const status = checkHeaders(req)
    if (status !== null) return void (bare(status), req.resume())
    const chunks: Buffer[] = []
    let size = Number(req.headers['content-length'] ?? 0) // a declared size over the limit is refused before reading
    // 413; the rest of the body is read and dropped, since closing mid-upload resets the socket and the
    // client never sees the answer. Node's request timeout bounds a body that never ends.
    const tooBig = () => res.writeHead(413).end()
    if (size >= MAX_BODY) tooBig()
    else size = 0
    req.on('data', (chunk: Buffer) => {
      if (size >= MAX_BODY) return
      size += chunk.length
      if (size >= MAX_BODY) tooBig()
      else chunks.push(chunk)
    })
    req.on('end', () => {
      if (size >= MAX_BODY) return
      let message: unknown
      try {
        message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return bare(400)
      }
      if (Array.isArray(message)) return bare(400) // one message, never a batch
      handle(message).then(
        (answer) => (answer === null ? bare(202) : res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer))),
        () => bare(500)
      )
    })
  })
}

// Listen on loopback only, exclusive. onState('listening'), or the error's code ('EADDRINUSE' when another
// program holds the port, else what it is, such as 'EACCES' for a reserved port); any error is tried again every minute.
export function listen(server: HttpServer, onState: (state: string) => void, retryMs = 60_000, port = PORT): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  // unref: the server lives as long as the worker, and never alone keeps a process (or a test run) open.
  const attempt = () => server.listen({ port, host: '127.0.0.1', exclusive: true }).unref()
  server.on('listening', () => onState('listening'))
  server.on('error', (error: NodeJS.ErrnoException) => {
    onState(error.code ?? 'error')
    if (!stopped) timer = setTimeout(attempt, retryMs).unref()
  })
  attempt()
  return () => {
    stopped = true
    clearTimeout(timer)
    server.close()
  }
}
