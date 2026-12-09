import * as fs from "fs";
import * as mrmime from "mrmime";
import * as path from "path";

export interface FederationFileRequest {
  url?: string;
}

export interface FederationFileResponse {
  writeHead: (status: number, headers: Record<string, string>) => void;
  end: (body: Buffer) => void;
}

export function createFederationFileMiddleware(
  outputPath: string,
  removeBaseHref: (req: FederationFileRequest) => string,
) {
  return (
    req: FederationFileRequest,
    res: FederationFileResponse,
    next: () => void,
  ) => {
    const rawUrl = removeBaseHref(req);
    const url = new URL(rawUrl || "/", "http://localhost").pathname;
    const fileName = path.join(outputPath, url);

    if (url === "/" || url === "" || !fs.existsSync(fileName)) {
      next();
      return;
    }

    const mimeType = mrmime.lookup(path.extname(fileName)) || "text/javascript";
    const body = fs.readFileSync(fileName);

    res.writeHead(200, {
      "Content-Type": mimeType,
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end(body);
  };
}
