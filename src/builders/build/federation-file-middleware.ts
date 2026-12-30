import { createHash } from "crypto";
import * as fs from "fs";
import * as mrmime from "mrmime";
import * as path from "path";

export interface FederationFileRequest {
  url?: string;
  headers: { "if-none-match"?: string };
}

export interface FederationFileResponse {
  writeHead: (status: number, headers: Record<string, string>) => void;
  end: (body?: Buffer) => void;
}

export function createFederationFileMiddleware(
  outputPath: string,
  removeBaseHref: (req: FederationFileRequest) => string,
  stampRemoteEntry: (remoteEntry: Buffer) => Buffer = (body) => body,
) {
  return (
    req: FederationFileRequest,
    res: FederationFileResponse,
    next: () => void,
  ) => {
    const rawUrl = removeBaseHref(req);
    const url = new URL(rawUrl || "/", "http://localhost").pathname;
    const fileName = path.join(outputPath, url);

    if (
      url === "/" ||
      url === "" ||
      !fs.statSync(fileName, { throwIfNoEntry: false })?.isFile()
    ) {
      next();
      return;
    }

    const file = fs.readFileSync(fileName);
    const body =
      path.basename(fileName) === "remoteEntry.json"
        ? stampRemoteEntry(file)
        : file;
    const headers = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE",
      "Access-Control-Allow-Headers": "Content-Type",
      // No max-age/immutable: dev file names aren't content-hashed (#223).
      "Cache-Control": "no-cache",
      // From the bytes: size+mtime misses a same-size rewrite within coarse mtime resolution.
      ETag: `"${createHash("sha1").update(body).digest("base64url")}"`,
    };

    if (req.headers["if-none-match"] === headers.ETag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }

    const mimeType = mrmime.lookup(path.extname(fileName)) || "text/javascript";

    res.writeHead(200, { "Content-Type": mimeType, ...headers });
    res.end(body);
  };
}
