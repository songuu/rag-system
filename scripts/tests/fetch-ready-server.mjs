export async function closeLoopbackServer(server) {
  if (!server.listening) return;
  const closed = new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
  server.closeAllConnections();
  await closed;
}

export async function listenOnFetchReadyLoopback(server, probe) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await new Promise((resolve, reject) => {
        const failed = error => { server.off('listening', ready); reject(error); };
        const ready = () => { server.off('error', failed); resolve(); };
        server.once('error', failed);
        server.once('listening', ready);
        server.listen(0, '127.0.0.1');
      });
      const origin = `http://127.0.0.1:${server.address().port}`;
      await probe(origin, AbortSignal.timeout(2000));
      return origin;
    } catch (error) {
      await closeLoopbackServer(server);
      // An OS-assigned TCP port can be forbidden by fetch. Replace only this
      // unusable fixture address; never retry a provider or SDK request.
      const disallowed = error instanceof TypeError && error.message === 'fetch failed'
        && error.cause instanceof Error && error.cause.message === 'bad port';
      if (disallowed && attempt < 2) continue;
      throw error;
    }
  }
}
