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

test("ClamAV scanner aborts oversized clamd responses above 8 KiB", async () => {
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    socket.on("data", () => {
      socket.write("A".repeat(16 * 1024));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const scanner = new ClamAvScanner("127.0.0.1", port, 2000);
    const verdict = await scanner.scan(Buffer.from("small"));
    assert.equal(verdict.status, "unavailable");
    assert.equal(verdict.signature, "response_too_large");
  } finally {
    server.close();
    for (const socket of sockets) socket.destroy();
  }
});

test("ClamAV scanner scans 8-10 MiB attachments and rejects >10 MiB without connecting", async () => {
  const sockets: Socket[] = [];
  let connections = 0;
  const server: Server = createServer((socket) => {
    connections += 1;
    sockets.push(socket);
    let tail = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      const combined = Buffer.concat([tail, chunk]);
      tail = combined.subarray(Math.max(0, combined.length - 4));
      if (tail.equals(Buffer.alloc(4))) {
        socket.end("stream: OK\0");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const scanner = new ClamAvScanner("127.0.0.1", port, 5000);
    const nineMib = await scanner.scan(Buffer.alloc(9 * 1024 * 1024, 0x61));
    assert.deepEqual(nineMib, { status: "clean", engine: "clamav" });
    const exactLimit = await scanner.scan(Buffer.alloc(10 * 1024 * 1024, 0x62));
    assert.deepEqual(exactLimit, { status: "clean", engine: "clamav" });
    assert.equal(connections, 2);

    const overLimit = await scanner.scan(Buffer.alloc(10 * 1024 * 1024 + 1, 0x63));
    assert.deepEqual(overLimit, {
      status: "unavailable",
      engine: "clamav",
      signature: "too_large",
    });
    assert.equal(connections, 2);
  } finally {
    server.close();
    for (const socket of sockets) socket.destroy();
  }
});

after(() => {
  delete process.env.CLAMAV_HOST;
  delete process.env.CLAMAV_PORT;
});
