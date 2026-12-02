import { once } from "node:events";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Duplex } from "node:stream";
import type { Express } from "express";

// Exercise the real Express parsers and headers without binding a network port.
export async function request(app: Express, url: string, body?: object | Buffer, headers: Record<string, string> = {}) {
  const raw = body === undefined ? "" : Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const written: Buffer[] = [];
  const socket = new Duplex({read() {}, write(data, _enc, cb) { written.push(Buffer.from(data)); cb(); }});
  const req = new IncomingMessage(socket as Socket);
  req.complete = true;
  req.url = url;
  req.method = body === undefined ? "GET" : "POST";
  req.headers = { host: "localhost", ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(raw)) }), ...headers };
  const res = new ServerResponse(req);
  res.assignSocket(socket as Socket);
  const done = once(res, "finish");
  app(req, res);
  if (raw) req.push(Buffer.from(raw));
  req.push(null);
  await done;
  const output = Buffer.concat(written).toString("utf8").split("\r\n\r\n").slice(1).join("\r\n\r\n");
  socket.destroy();
  return { status: res.statusCode, headers: res.getHeaders(), body: output };
}
