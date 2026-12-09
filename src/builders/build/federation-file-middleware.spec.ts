import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFederationFileMiddleware } from "./federation-file-middleware.js";

let outputPath: string;

beforeEach(() => {
  outputPath = fs.mkdtempSync(path.join(os.tmpdir(), "nf-file-middleware-"));
});

afterEach(() => {
  fs.rmSync(outputPath, { recursive: true, force: true });
});

// Minimal stand-in for the node response: the middleware only calls writeHead and end.
function createResponse() {
  return { writeHead: vi.fn(), end: vi.fn() };
}

function serve(
  url: string,
  removeBaseHref = (req: { url?: string }) => req.url ?? "",
) {
  const middleware = createFederationFileMiddleware(outputPath, removeBaseHref);
  const res = createResponse();
  const next = vi.fn();

  middleware({ url }, res, next);

  return { res, next };
}

describe("createFederationFileMiddleware", () => {
  it("serves binary files byte for byte", () => {
    // PNG signature plus bytes that are invalid UTF-8 (0xff, 0xfe, lone continuation 0x80):
    // a utf-8 round trip would replace them with U+FFFD.
    const bytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x80, 0x00,
      0xc3,
    ]);
    fs.writeFileSync(path.join(outputPath, "logo.png"), bytes);

    const { res, next } = serve("/logo.png");

    expect(next).not.toHaveBeenCalled();
    expect(res.writeHead).toHaveBeenCalledWith(
      200,
      expect.objectContaining({ "Content-Type": "image/png" }),
    );
    const body = res.end.mock.calls[0][0] as Buffer;
    expect(Buffer.isBuffer(body)).toBe(true);
    expect(body.equals(bytes)).toBe(true);
  });

  it("serves a .js file with its content type and CORS headers", () => {
    fs.writeFileSync(
      path.join(outputPath, "remoteEntry.js"),
      "export const a = 'ä';",
    );

    const { res, next } = serve("/remoteEntry.js?v=1");

    expect(next).not.toHaveBeenCalled();
    expect(res.writeHead).toHaveBeenCalledWith(200, {
      "Content-Type": "text/javascript",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    expect(res.end.mock.calls[0][0].toString("utf-8")).toBe(
      "export const a = 'ä';",
    );
  });

  it("falls back to text/javascript for unknown extensions", () => {
    fs.writeFileSync(path.join(outputPath, "chunk"), "x");

    const { res } = serve("/chunk");

    expect(res.writeHead).toHaveBeenCalledWith(
      200,
      expect.objectContaining({ "Content-Type": "text/javascript" }),
    );
  });

  it("resolves the url after stripping the base href", () => {
    fs.writeFileSync(path.join(outputPath, "remoteEntry.json"), "{}");

    const { res, next } = serve("/app/remoteEntry.json", (req) =>
      (req.url ?? "").slice("/app".length),
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.writeHead).toHaveBeenCalledWith(
      200,
      expect.objectContaining({ "Content-Type": "application/json" }),
    );
  });

  it("passes missing files along", () => {
    const { res, next } = serve("/missing.js");

    expect(next).toHaveBeenCalled();
    expect(res.writeHead).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });

  it("passes the root along even though the output directory exists", () => {
    const { res, next } = serve("/");

    expect(next).toHaveBeenCalled();
    expect(res.writeHead).not.toHaveBeenCalled();
  });

  it("passes an empty url along", () => {
    const { next } = serve("");

    expect(next).toHaveBeenCalled();
  });
});
