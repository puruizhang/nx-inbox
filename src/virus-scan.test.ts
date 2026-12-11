import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { after, test } from "node:test";
import { ClamAvScanner, parseClamdResponse, verdictFor } from "./virus-scan.js";

test("parseClamdResponse distinguishes clean, infected and unknown", () => {
  assert.deepEqual(parseClamdResponse("stream: OK\0"), { status: "clean", engine: "clamav" });
  assert.deepEqual(parseClamdResponse("stream: Eicar-Test-Signature FOUND\0"), {
    status: "infected",
    engine: "clamav",
    signature: "Eicar-Test-Signature",
  });
  assert.equal(parseClamdResponse("").status, "unavailable");
});

test("without CLAMAV_HOST attachment bytes are not scanned", async () => {
  delete process.env.CLAMAV_HOST;
  assert.equal(await verdictFor(Buffer.from("hello")), undefined);
});

test("ClamAV INSTREAM reports infection and a dead scanner does not throw", async () => {
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    let raw = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      if (raw.length >= 4 && raw.subarray(raw.length - 4).equals(Buffer.alloc(4))) {
        socket.end("stream: Eicar-Test-Signature FOUND\0");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const scanner = new ClamAvScanner("127.0.0.1", port, 2000);
  const infected = await scanner.scan(Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR"));
  assert.equal(infected.status, "infected");
  assert.equal(infected.signature, "Eicar-Test-Signature");

  process.env.CLAMAV_HOST = "127.0.0.1";
  process.env.CLAMAV_PORT = String(port);
  const viaEnv = await verdictFor(Buffer.from("same-bytes"));
  assert.equal(viaEnv?.status, "infected");

  server.close();
  for (const socket of sockets) socket.destroy();
  const down = new ClamAvScanner("127.0.0.1", port, 300);
  const unavailable = await down.scan(Buffer.from("hello"));
  assert.equal(unavailable.status, "unavailable");
  delete process.env.CLAMAV_HOST;
  delete process.env.CLAMAV_PORT;
});

after(() => {
  delete process.env.CLAMAV_HOST;
  delete process.env.CLAMAV_PORT;
});
