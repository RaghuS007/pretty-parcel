// R2Bucket-shaped adapter over local disk, for Hostinger deployment where no
// object storage service is configured. Content-type isn't a native
// filesystem attribute, so it's recorded in a small JSON sidecar per file.
//
// server/index.ts's SAFE_IMAGE_KEY_RE already restricts keys to
// products/<safe-chars>.(jpg|jpeg|png|webp) before any of these methods are
// called, so this adapter does not re-validate the key against path
// traversal itself.
import { createWriteStream, createReadStream, existsSync } from "node:fs";
import { mkdir, unlink, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ImageStore, ImageObject } from "./lib";

export class LocalImageStore implements ImageStore {
  constructor(private root: string) {}

  private filePath(key: string): string {
    return join(this.root, key);
  }

  private metaPath(key: string): string {
    return join(this.root, `${key}.meta.json`);
  }

  async put(key: string, stream: ReadableStream, opts: { httpMetadata?: { contentType?: string } }): Promise<void> {
    const filePath = this.filePath(key);
    await mkdir(dirname(filePath), { recursive: true });
    const nodeStream = Readable.fromWeb(stream as any);
    try {
      const out = createWriteStream(filePath);
      await pipeline(nodeStream, out);
    } catch (error) {
      // Clean up partially-written file on failure to prevent serving corrupt files
      try {
        await unlink(filePath);
      } catch {
        // Ignore cleanup errors (file may not exist)
      }
      throw error;
    }
    await writeFile(
      this.metaPath(key),
      JSON.stringify({ contentType: opts.httpMetadata?.contentType || "application/octet-stream" })
    );
  }

  async get(key: string): Promise<ImageObject | null> {
    const filePath = this.filePath(key);
    if (!existsSync(filePath)) return null;
    let contentType = "application/octet-stream";
    try {
      const meta = JSON.parse(await readFile(this.metaPath(key), "utf-8"));
      if (typeof meta.contentType === "string") contentType = meta.contentType;
    } catch {
      // No sidecar (shouldn't happen for files written via put()) — fall back to the default above.
    }
    const body = Readable.toWeb(createReadStream(filePath)) as ReadableStream;
    return { body, httpMetadata: { contentType } };
  }

  async delete(key: string): Promise<void> {
    const filePath = this.filePath(key);
    const metaPath = this.metaPath(key);
    if (existsSync(filePath)) await unlink(filePath);
    if (existsSync(metaPath)) await unlink(metaPath);
  }
}
