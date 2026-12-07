import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { LAN_ATTACHMENT_LIMITS, probeImageDimensions } from "@pi-desktop/shared";
import { saveLanAttachmentBatch, type LanAttachmentBatch } from "../../lan-webui/attachments";
import { BridgeRpcError } from "./ipc-server.ts";
import type { createRemoteHistoryProjection } from "./history-projection.ts";

export const IMAGE_CHUNK_BYTES = 512 * 1024;
const IMAGE_MAX_BYTES = 16 * 1024 * 1024;
const UPLOAD_TTL = 5 * 60_000;
const UPLOAD_TOTAL_BYTES = 32 * 1024 * 1024;
const IMAGE_NAME = /^generated-[a-z0-9-]+\.(?:png|jpe?g|webp|gif)$/i;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

type Upload = {
  chat: string; peer: string; name: string; bytes: number; offset: number; expiresAt: number;
  chunks: Buffer[]; finishing?: true;
};
type Attachment = { chat: string; peer: string; batch: LanAttachmentBatch; bytes: number; expiresAt: number };

export function createRemoteUploads(dataDir: string, warn: (message: string) => void) {
  const uploads = new Map<string, Upload>();
  const attachments = new Map<string, Attachment>();
  let disposed = false;
  const sweep = () => {
    const now = Date.now();
    for (const [id, upload] of uploads) if (upload.expiresAt <= now) uploads.delete(id);
    for (const [id, attachment] of attachments) {
      if (attachment.expiresAt > now) continue;
      attachments.delete(id);
      void attachment.batch.discard();
    }
  };
  const interval = setInterval(sweep, 60_000).unref();

  function uploadFor(chat: string, peer: string, id: string) {
    const upload = uploads.get(id);
    if (!upload || upload.chat !== chat || upload.peer !== peer || upload.expiresAt <= Date.now()) {
      throw new BridgeRpcError("NOT_FOUND", "Upload is unavailable");
    }
    return upload;
  }

  return {
    begin(chat: string, peer: string, name: string, bytes: number) {
      sweep();
      const pending = [...uploads.values(), ...attachments.values()];
      if (pending.length >= 32 || pending.reduce((sum, upload) => sum + upload.bytes, bytes) > UPLOAD_TOTAL_BYTES) {
        throw new BridgeRpcError("BUSY", "The device upload limit has been reached");
      }
      if (!name.trim() || /[\\/\p{Cc}]/u.test(name) ||
        !Number.isSafeInteger(bytes) || bytes < 1 || bytes > LAN_ATTACHMENT_LIMITS.fileBytes) {
        throw new BridgeRpcError("INVALID_ARGUMENT", "Invalid attachment name or size");
      }
      const id = randomUUID();
      uploads.set(id, { chat, peer, name, bytes, chunks: [], offset: 0, expiresAt: Date.now() + UPLOAD_TTL });
      return { uploadId: id };
    },
    chunk(chat: string, peer: string, id: string, offset: number, data: string) {
      const upload = uploadFor(chat, peer, id);
      if (upload.finishing || offset !== upload.offset) {
        throw new BridgeRpcError("CONFLICT", "Upload offset is stale");
      }
      if (!data || data.length > Math.ceil(IMAGE_CHUNK_BYTES / 3) * 4 || data.length % 4 || !BASE64.test(data)) {
        throw new BridgeRpcError("INVALID_ARGUMENT", "Invalid attachment chunk");
      }
      const chunk = Buffer.from(data, "base64");
      if (chunk.toString("base64") !== data || chunk.length > IMAGE_CHUNK_BYTES || offset + chunk.length > upload.bytes) {
        throw new BridgeRpcError("INVALID_ARGUMENT", "Attachment chunk exceeds its declared size");
      }
      upload.chunks.push(chunk);
      upload.offset += chunk.length;
      upload.expiresAt = Date.now() + UPLOAD_TTL;
      return { offset: upload.offset };
    },
    async finish(chat: string, peer: string, id: string, assertCurrent: () => void) {
      const upload = uploadFor(chat, peer, id);
      if (upload.finishing || upload.offset !== upload.bytes) throw new BridgeRpcError("CONFLICT", "Upload is incomplete");
      upload.finishing = true;
      let batch: LanAttachmentBatch | undefined;
      try {
        batch = await saveLanAttachmentBatch(dataDir, chat, [{ name: upload.name, data: Buffer.concat(upload.chunks) }], warn);
        assertCurrent();
        if (disposed || uploads.get(id) !== upload) throw new BridgeRpcError("STALE", "Upload was canceled");
        const attachmentId = randomUUID();
        uploads.delete(id);
        attachments.set(attachmentId, { chat, peer, batch, bytes: upload.bytes, expiresAt: Date.now() + UPLOAD_TTL });
        return { attachmentId };
      } catch (error) {
        uploads.delete(id);
        await batch?.discard();
        throw error;
      }
    },
    abort(chat: string, peer: string, id: string) {
      const upload = uploads.get(id);
      if (upload?.chat === chat && upload.peer === peer) uploads.delete(id);
      return null;
    },
    take(chat: string, peer: string, ids: string[]) {
      if (ids.length > LAN_ATTACHMENT_LIMITS.count || new Set(ids).size !== ids.length) {
        throw new BridgeRpcError("INVALID_ARGUMENT", "Invalid attachment IDs");
      }
      const selected = ids.map((id) => {
        const attachment = attachments.get(id);
        if (!attachment || attachment.chat !== chat || attachment.peer !== peer || attachment.expiresAt <= Date.now()) {
          throw new BridgeRpcError("NOT_FOUND", "Attachment is unavailable for this session");
        }
        return attachment;
      });
      if (selected.reduce((total, entry) => total + entry.bytes, 0) > LAN_ATTACHMENT_LIMITS.totalBytes) {
        throw new BridgeRpcError("INVALID_ARGUMENT", "Combined attachments exceed the session upload limit");
      }
      for (const id of ids) attachments.delete(id);
      return {
        files: selected.flatMap(({ batch }) => batch.attachments),
        discard: () => Promise.all(selected.map(({ batch }) => batch.discard())),
      };
    },
    async dispose() {
      disposed = true;
      clearInterval(interval);
      uploads.clear();
      const pending = [...attachments.values()];
      attachments.clear();
      await Promise.all(pending.map(({ batch }) => batch.discard()));
    },
  };
}

type MediaLocation = {
  dataDir?: string;
  scratchPath: string;
  chat: string;
};

async function resolveSessionScratch({ dataDir, scratchPath, chat }: MediaLocation) {
  const scratchRoot = dataDir && await realpath(join(dataDir, "scratch"));
  const scratch = await realpath(scratchPath);
  if (scratchRoot && relative(scratchRoot, scratch) !== chat) {
    throw new BridgeRpcError("FORBIDDEN", "This operation is outside the remote binding's authority");
  }
  return scratch;
}

async function resolveAttachmentImage(ref: string, options: MediaLocation) {
  const forbidden = () => new BridgeRpcError("FORBIDDEN", "Attachment is outside this session");
  const hash = /^attachments\/([a-f0-9]{64})$/.exec(ref)?.[1];
  if (hash) {
    // A stored attachment can belong to a session that has never created scratch.
    if (!options.dataDir) throw forbidden();
    const directory = join(await realpath(options.dataDir), "attachments");
    const root = await realpath(directory);
    if (root !== directory) throw forbidden();
    const path = join(root, hash);
    const inode = await lstat(path);
    if (!inode.isFile() || dirname(await realpath(path)) !== root) throw forbidden();
    return { path, inode };
  }

  const scratch = await resolveSessionScratch(options);
  const path = await realpath(isAbsolute(ref) ? ref : join(scratch, ref));
  const within = relative(scratch, path);
  if (!within || within.startsWith("..") || isAbsolute(within)) throw forbidden();
  const inode = await lstat(path);
  if (!inode.isFile() || await realpath(path) !== path) throw forbidden();
  return { path, inode };
}

export async function readRemoteGeneratedImage(options: MediaLocation & {
  projection: ReturnType<typeof createRemoteHistoryProjection>;
  mediaId: string;
  offset: number;
  limit: number;
  assertCurrent(): void;
}) {
  const { projection, chat, mediaId, offset, limit, assertCurrent } = options;
  if (!/^[A-Za-z0-9_-]{43}$/.test(mediaId)) throw new BridgeRpcError("NOT_FOUND", "Generated image is unavailable");
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > IMAGE_CHUNK_BYTES) {
    throw new BridgeRpcError("INVALID_ARGUMENT", "Invalid image range");
  }

  const cached = projection.image(chat, mediaId);
  const attachment = cached?.source === "attachment" ? cached : undefined;
  let name: string;
  let path: string;
  let inode: Stats;
  if (attachment) {
    name = attachment.name;
    ({ path, inode } = await resolveAttachmentImage(attachment.path, options));
  } else {
    const scratch = await resolveSessionScratch(options);
    let generatedName = cached?.name;
    if (!generatedName) {
      // A link can outlive the bridge process. Its authenticated ID can be
      // recovered from this session's generated files without exposing paths.
      const entries = await opendir(scratch);
      for await (const entry of entries) {
        assertCurrent();
        if (entry.isFile() && IMAGE_NAME.test(entry.name) && projection.imageId(chat, entry.name) === mediaId) {
          generatedName = entry.name;
          break;
        }
      }
    }
    if (!generatedName || !IMAGE_NAME.test(generatedName)) throw new BridgeRpcError("NOT_FOUND", "Generated image is unavailable");
    name = generatedName;
    path = join(scratch, name);
    inode = await lstat(path);
    if (!inode.isFile() || dirname(await realpath(path)) !== scratch) {
      throw new BridgeRpcError("FORBIDDEN", "Generated image is outside this session");
    }
  }

  assertCurrent();
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.ino !== inode.ino || stat.dev !== inode.dev || !stat.size || stat.size > IMAGE_MAX_BYTES) {
      throw new BridgeRpcError("INVALID_ARGUMENT", `${attachment ? "Attachment image" : "Generated image"} is unavailable or exceeds 16 MiB`);
    }
    if (offset > stat.size) throw new BridgeRpcError("INVALID_ARGUMENT", "Invalid image offset");
    const header = Buffer.alloc(Math.min(stat.size, 64 * 1024));
    const head = await file.read(header, 0, header.length, 0);
    const bytes = header.subarray(0, head.bytesRead);
    if (!probeImageDimensions(bytes)) {
      throw new BridgeRpcError("INVALID_ARGUMENT", attachment ? "Unsupported attachment image" : "Unsupported generated image");
    }
    const mimeType = bytes[0] === 0x89 ? "image/png" : bytes[0] === 0xff ? "image/jpeg"
      : bytes[0] === 0x47 ? "image/gif" : "image/webp";
    const chunk = Buffer.alloc(Math.min(limit, stat.size - offset));
    let chunkBytes = 0;
    while (chunkBytes < chunk.length) {
      const read = await file.read(chunk, chunkBytes, chunk.length - chunkBytes, offset + chunkBytes);
      if (!read.bytesRead) throw new BridgeRpcError("STALE", `${attachment ? "Attachment image" : "Generated image"} changed during the read`);
      chunkBytes += read.bytesRead;
    }
    assertCurrent();
    return {
      name, mimeType, bytes: stat.size, data: chunk.toString("base64"), offset, chunkBytes,
      eof: offset + chunkBytes === stat.size, previewUrl: projection.imagePreview(chat, mediaId),
    };
  } finally {
    await file.close();
  }
}
