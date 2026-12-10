import { randomInt } from 'node:crypto';

/** An OS-assigned port can be Fetch/Chrome restricted (for example 6666).
 * Bind directly in the high private range; a probe followed by reopen races. */
export async function listenOnSafeLoopbackPort(server, { selectPort = () => randomInt(49152, 65536) } = {}) {
  let lastCollision;
  for (let attempt = 0; attempt < 8; attempt++) {
    const port = selectPort();
    if (!Number.isInteger(port) || port < 49152 || port > 65535) {
      throw Object.assign(Error('The isolated role fixture needs a high loopback port from 49152 to 65535.'), { code: 'T10C2_FIXTURE_PORT_INVALID' });
    }
    try {
      await new Promise((resolve, reject) => {
        const cleanup = () => { server.off('error', onError); server.off('listening', onListening); };
        const onError = error => { cleanup(); reject(error); };
        const onListening = () => { cleanup(); resolve(); };
        server.once('error', onError); server.once('listening', onListening);
        try { server.listen({ port, host: '127.0.0.1', exclusive: true }); }
        catch (error) { onError(error); }
      });
      return port;
    } catch (cause) {
      if (cause?.code === 'EADDRINUSE') { lastCollision = cause; continue; }
      throw Object.assign(Error(`Unable to bind the isolated role fixture to 127.0.0.1:${port}.`, { cause }), { code: 'T10C2_FIXTURE_LISTEN_FAILED' });
    }
  }
  throw Object.assign(Error('Unable to bind the isolated role fixture on 127.0.0.1:49152..65535 after 8 occupied ports.', { cause: lastCollision }), { code: 'T10C2_FIXTURE_PORTS_EXHAUSTED' });
}
