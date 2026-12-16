import { connect as connectTcp, type Socket } from "node:net";

export type AttachmentScan = {
  status: "clean" | "infected" | "unavailable";
  engine: string;
  signature?: string;
};

export interface VirusScanner {
  readonly engine: string;
  scan(bytes: Buffer): Promise<AttachmentScan>;
}

const MAX_SCAN_BYTES = 10 * 1024 * 1024;
const MAX_CLAMD_RESPONSE_BYTES = 8 * 1024;

export class ClamAvScanner implements VirusScanner {
  readonly engine = "clamav";

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly timeoutMs = 8000,
  ) {}

  scan(bytes: Buffer): Promise<AttachmentScan> {
    if (bytes.length > MAX_SCAN_BYTES) {
      return Promise.resolve({ status: "unavailable", engine: this.engine, signature: "too_large" });
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (verdict: AttachmentScan) => {
        if (settled) return;
        settled = true;
        resolve(verdict);
      };
      const socket: Socket = connectTcp({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        socket.destroy();
        finish({ status: "unavailable", engine: this.engine });
      }, this.timeoutMs);
      let responseBytes = 0;
      let response = "";
      socket.on("error", () => {
        clearTimeout(timer);
        finish({ status: "unavailable", engine: this.engine });
      });
      socket.on("data", (chunk) => {
        responseBytes += chunk.length;
        if (responseBytes > MAX_CLAMD_RESPONSE_BYTES) {
          clearTimeout(timer);
          socket.destroy();
          finish({ status: "unavailable", engine: this.engine, signature: "response_too_large" });
          return;
        }
        response += chunk.toString("utf8");
      });
      socket.on("end", () => {
        clearTimeout(timer);
        finish(parseClamdResponse(response));
      });
      socket.write("zINSTREAM\0");
      const chunkSize = 64 * 1024;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
        const header = Buffer.alloc(4);
        header.writeUInt32BE(slice.length, 0);
        socket.write(header);
        socket.write(slice);
      }
      const end = Buffer.alloc(4);
      end.writeUInt32BE(0, 0);
      socket.write(end);
    });
  }
}

export function parseClamdResponse(response: string): AttachmentScan {
  const text = response.replace(/\0/g, "").trim();
  if (/:\s*OK$/i.test(text) && !/FOUND/i.test(text)) return { status: "clean", engine: "clamav" };
  const found = text.match(/:\s*(.+?)\s+FOUND\s*$/i);
  if (found) return { status: "infected", engine: "clamav", signature: found[1] };
  return { status: "unavailable", engine: "clamav" };
}

export function clamavScannerFromEnv(): VirusScanner | null {
  const host = (process.env.CLAMAV_HOST ?? "").trim();
  if (!host) return null;
  const port = Number(process.env.CLAMAV_PORT ?? 3310);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return new ClamAvScanner(host, port);
}

export async function verdictFor(bytes: Buffer | undefined): Promise<AttachmentScan | undefined> {
  const scanner = clamavScannerFromEnv();
  if (!scanner) return undefined;
  if (!bytes) return { status: "unavailable", engine: scanner.engine };
  try {
    return await scanner.scan(bytes);
  } catch {
    return { status: "unavailable", engine: scanner.engine };
  }
}
