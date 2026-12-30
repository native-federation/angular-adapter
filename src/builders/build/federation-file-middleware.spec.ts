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
  ifNoneMatch?: string,
) {
  const middleware = createFederationFileMiddleware(outputPath, removeBaseHref);
  const res = createResponse();
  const next = vi.fn();

  middleware({ url, headers: { "if-none-match": ifNoneMatch } }, res, next);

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
      "Cache-Control": "no-cache",
      ETag: expect.any(String),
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

  it("stamps remoteEntry.json only, and takes the ETag from the stamped bytes", () => {
    for (const file of ["remoteEntry.json", "main.js"]) {
      fs.writeFileSync(path.join(outputPath, file), "{}");
    }
    let build = 1;
    const middleware = createFederationFileMiddleware(
      outputPath,
      (req) => req.url ?? "",
      () => Buffer.from(`build ${build}`),
    );
    const get = (url: string, ifNoneMatch?: string) => {
      const res = createResponse();
      middleware({ url, headers: { "if-none-match": ifNoneMatch } }, res, vi.fn());
      const [status, headers] = res.writeHead.mock.calls[0];
      return { status, etag: headers.ETag, body: String(res.end.mock.calls[0][0]) };
    };

    expect(get("/main.js").body).toBe("{}");
    const first = get("/remoteEntry.json");
    expect(first.body).toBe("build 1");

    // The file on disk stays the same: a 304 would leave the page on the old build.
    build = 2;
    expect(get("/remoteEntry.json", first.etag)).toMatchObject({
      status: 200,
      body: "build 2",
    });
  });

  describe("caching", () => {
    const etagOf = (res: ReturnType<typeof createResponse>) =>
      (res.writeHead.mock.calls[0][1] as Record<string, string>).ETag;

    beforeEach(() => {
      fs.writeFileSync(path.join(outputPath, "remoteEntry.json"), "{}");
    });

    it("sends no-cache and an ETag with a 200", () => {
      const { res } = serve("/remoteEntry.json");

      expect(res.writeHead).toHaveBeenCalledWith(
        200,
        expect.objectContaining({ "Cache-Control": "no-cache" }),
      );
      expect(etagOf(res)).toMatch(/^".+"$/);
    });

    it("answers a matching If-None-Match with an empty 304", () => {
      const etag = etagOf(serve("/remoteEntry.json").res);

      const { res, next } = serve("/remoteEntry.json", undefined, etag);

      expect(next).not.toHaveBeenCalled();
      // CORS headers must survive the 304 or cross-origin revalidation fails.
      expect(res.writeHead).toHaveBeenCalledWith(
        304,
        expect.objectContaining({
          ETag: etag,
          "Cache-Control": "no-cache",
          "Access-Control-Allow-Origin": "*",
        }),
      );
      expect(res.end).toHaveBeenCalledWith();
    });

    it("serves the new body when the file changed since the cached ETag", () => {
      const file = path.join(outputPath, "remoteEntry.json");
      // Same size and same whole-second mtime, as after a rebuild within a coarse (1-2 s)
      // mtime resolution: only the bytes differ, and the ETag still has to change.
      const mtime = new Date(1_700_000_000_000);
      fs.writeFileSync(file, '{"a":1}');
      fs.utimesSync(file, mtime, mtime);
      const staleEtag = etagOf(serve("/remoteEntry.json").res);
      fs.writeFileSync(file, '{"a":2}');
      fs.utimesSync(file, mtime, mtime);

      const { res } = serve("/remoteEntry.json", undefined, staleEtag);

      expect(etagOf(res)).not.toBe(staleEtag);
      expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
      expect(res.end.mock.calls[0][0].toString("utf-8")).toBe('{"a":2}');
    });

    it("passes a directory along instead of reading it", () => {
      fs.mkdirSync(path.join(outputPath, "assets"));

      const { res, next } = serve("/assets");

      expect(next).toHaveBeenCalled();
      expect(res.writeHead).not.toHaveBeenCalled();
    });

    it("serves a 200 for a non-matching If-None-Match", () => {
      const { res } = serve("/remoteEntry.json", undefined, 'W/"other"');

      expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
      expect(res.end.mock.calls[0][0].toString("utf-8")).toBe("{}");
    });
  });
});
