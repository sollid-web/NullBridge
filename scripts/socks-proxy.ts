// A minimal local SOCKS5 proxy (CONNECT, no auth) for tests and the offline demo.
// It exercises the same client code path as Nym or Tor but gives no anonymity.
import { connect, createServer, type AddressInfo, type Socket } from "node:net";

export async function startSocksProxy(port: number) {
  const destinations: string[] = [];
  const sockets = new Set<Socket>();
  const track = (s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s)).on("error", () => s.destroy());
  };
  const server = createServer((client) => {
    track(client);
    client.once("data", () => {
      client.write(Buffer.from([5, 0])); // version 5, no authentication
      client.once("data", (request) => {
        const byName = request[3] === 3;
        const end = byName ? 5 + request[4] : 8;
        const host = byName ? request.subarray(5, end).toString() : [...request.subarray(4, 8)].join(".");
        const target = request.readUInt16BE(end);
        destinations.push(`${host}:${target}`);
        const upstream = connect(target, host, () => {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          client.pipe(upstream).pipe(client);
        });
        track(upstream);
        upstream.on("close", () => client.destroy());
      });
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  return {
    url: `socks5h://127.0.0.1:${(server.address() as AddressInfo).port}`,
    destinations,
    close: () => { sockets.forEach((s) => s.destroy()); server.close(); },
  };
}
