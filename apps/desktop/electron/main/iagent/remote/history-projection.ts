import { createHmac, randomBytes } from "node:crypto";
import { basename } from "node:path";
import { IAGENT_ORIGIN, splitGenUiReferences, type SessionDetail, type UiMessage } from "@pi-desktop/shared";

const placeholders = new Map([
  ["gen-ui", "[Desktop visualization]"],
  ["browser-view", "[Desktop browser view]"],
  ["live-voice", "[Desktop live voice]"],
  ["plugin-view", "[Desktop plugin view]"],
  ["script", ""],
  ["style", ""],
]);
const privateSchemes = /\b(?:file:|pi-[\w-]+:|data:|javascript:|blob:|(?:https?|wss?):\/\/(?:localhost(?:\.localdomain)?(?=[/:?#\s]|$)|(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){1,3}(?=[/:?#\s]|$)|\[(?:::1?|f[cd][\da-f]{2}:[\da-f:]*|fe[89ab][\da-f]:[\da-f:]*)\]|[\w.-]+\.local(?=[/:?#\s]|$)))[^\s<>"'`\])}]*/gi;
const VISUALIZE_LINE = /^[ >\t]*(?:::visualize(?:\{|\s|$)|```gen-ui\s*$)/i;

function tagEnd(text: string, start: number) {
  let quote = "";
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === ">") return index;
  }
  return -1;
}

/** Strip desktop surfaces and markup without exposing attributes or unclosed bodies. */
function stripMarkup(text: string) {
  const output: string[] = [];
  const blocked: string[] = [];
  let position = 0;
  while (position < text.length) {
    const start = text.indexOf("<", position);
    if (start < 0) {
      if (!blocked.length) output.push(text.slice(position));
      break;
    }
    if (!blocked.length) output.push(text.slice(position, start));
    if (text.startsWith("<!--", start)) {
      const end = text.indexOf("-->", start + 4);
      if (end < 0) break;
      position = end + 3;
      continue;
    }
    const match = /^<\s*(\/?)\s*([a-z][\w:-]*)/i.exec(text.slice(start));
    if (!match) {
      if (!text.slice(start + 1).trim() || /^<\s*\/\s*$/.test(text.slice(start))) break;
      if (!blocked.length) output.push("<");
      position = start + 1;
      continue;
    }
    const name = match[2].toLowerCase();
    const end = tagEnd(text, start + match[0].length);
    if (end < 0) break;
    const label = placeholders.get(name);
    if (label !== undefined) {
      if (match[1]) {
        if (blocked.at(-1) === name) blocked.pop();
      } else {
        const standalone = /\/\s*$/.test(text.slice(start, end));
        if (!blocked.length && label) output.push(label);
        if (!standalone) blocked.push(name);
      }
    }
    position = end + 1;
  }
  return output.join("");
}

export function projectRemoteText(content: string, streaming = false): string {
  // Use the same standalone-reference parser as Desktop. Also remove
  // incomplete, malformed, and quoted reference lines that contain paths.
  const split = splitGenUiReferences(content);
  const lines = split.content.split("\n");
  const projected: string[] = [];
  let fenced = false;
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (/^```gen-ui(?:\s|$)/i.test(trimmed)) {
      projected.push("[Desktop visualization]");
      fenced = true;
    } else if (fenced) {
      if (/^```\s*$/.test(trimmed)) fenced = false;
    } else if (VISUALIZE_LINE.test(line)) {
      projected.push("[Desktop visualization]");
    } else if (!(streaming && index === lines.length - 1 && trimmed && "::visualize".startsWith(trimmed))) {
      projected.push(line);
    }
  }
  if (split.references.length) projected.push(...split.references.map(() => "[Desktop visualization]"));
  let text = stripMarkup(projected.join("\n")).replace(privateSchemes, "[Local content]");
  if (streaming) {
    // A token can still become a private URL. Do not publish until its host or
    // scheme is known. The subsequent snapshot or delta releases ordinary text.
    const pending = /[^\s<>"'`\[\](){}]+$/.exec(text);
    if (pending) text = text.slice(0, pending.index);
  }
  return text;
}

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
type MediaRecord = { path: string; mimeType: string; name: string; source: "generated" | "attachment" };
type AttachmentMarker = { name: string; target: string };
const MAX_MEDIA_REFS = 2_000;
const MAX_ATTACHMENTS = 20;
const MAX_ATTACHMENT_NAME = 255;
const MAX_HISTORY_TEXT = 16_384;

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : undefined;
}

function parseRecord(text: string) {
  try { return plainRecord(JSON.parse(text)); } catch { return undefined; }
}

function extractGeneratedImagesPayload(toolResult: unknown): Record<string, unknown> | undefined {
  const candidates: Array<Record<string, unknown> | undefined> = [];
  if (typeof toolResult === "string") {
    candidates.push(parseRecord(toolResult));
  } else {
    const result = plainRecord(toolResult);
    if (!result) return undefined;
    const { details, content } = result;
    candidates.push(plainRecord(details), plainRecord(content));
    if (Array.isArray(content)) {
      for (const item of content) {
        const part = plainRecord(item);
        if (part?.type === "text" && typeof part.text === "string") candidates.push(parseRecord(part.text));
      }
    }
    candidates.push(result);
  }
  return candidates.find((candidate) => candidate?.kind === "generated-images" && Array.isArray(candidate.results));
}

function appendAttachmentMarkers(text: string, attachments: AttachmentMarker[]) {
  if (!attachments.length) return text.slice(0, MAX_HISTORY_TEXT);
  const format = (nameLimit: number) => attachments.map(({ name, target }) => {
    // A persisted name or a UTF-16 slice can contain an unpaired surrogate.
    const label = encodeURIComponent(name.slice(0, nameLimit).replace(/[\uD800-\uDFFF]/gu, "\uFFFD"));
    return `[附件 · ${label}](${target})`;
  }).join("\n");
  let markers = format(MAX_ATTACHMENT_NAME);
  // At most 20 names of 80 UTF-16 units fit even with nine URI characters per unit.
  if (markers.length > MAX_HISTORY_TEXT) markers = format(80);
  const body = text.slice(0, Math.max(0, MAX_HISTORY_TEXT - markers.length - 2));
  return body ? `${body}\n\n${markers}` : markers;
}

export function createRemoteHistoryProjection(seed: Buffer = randomBytes(32), deviceId = "") {
  const imageId = (chat: string, name: string) =>
    createHmac("sha256", seed).update(JSON.stringify([chat, name])).digest("base64url");
  const imagePreview = (chat: string, mediaId: string) => {
    const reference = Buffer.from(JSON.stringify({ deviceId, chat, mediaId })).toString("base64url");
    return `${IAGENT_ORIGIN}/app/coding#pi-image=${reference}`;
  };
  const generated = new Map<string, { chat: string; image: MediaRecord }>();

  function rememberImage(chat: string, key: string, image: MediaRecord) {
    const mediaId = imageId(chat, key);
    generated.set(mediaId, { chat, image });
    while (generated.size > MAX_MEDIA_REFS) generated.delete(generated.keys().next().value!);
    return mediaId;
  }

  function projectImages(chat: string, row: UiMessage) {
    if (row.toolName !== "GenerateImages") return [];
    const result = extractGeneratedImagesPayload(row.toolResult);
    if (!Array.isArray(result?.results)) return [];
    return result.results.slice(0, 20).flatMap((value: Partial<MediaRecord> & { status?: string }) => {
      if (!value || value.status !== "succeeded" || typeof value.path !== "string" ||
          typeof value.mimeType !== "string" || !IMAGE_MIMES.has(value.mimeType)) return [];
      const name = basename(value.path.replaceAll("\\", "/"));
      if (!/^generated-[a-z0-9-]+\.(?:png|jpe?g|webp|gif)$/i.test(name)) return [];
      const mediaId = rememberImage(chat, name, { path: value.path, mimeType: value.mimeType, name, source: "generated" });
      return [{ mediaId, name, mimeType: value.mimeType, previewUrl: imagePreview(chat, mediaId) }];
    });
  }

  function projectMessage(chat: string, row: UiMessage, seq: number) {
    if (row.parentToolCallId || row.modelSystem || !["assistant", "user", "tool"].includes(row.role)) return [];
    const toolName = row.role === "tool" && typeof row.toolName === "string" ? row.toolName : undefined;
    const images = toolName ? projectImages(chat, row) : [];
    const tool = toolName ? projectRemoteText(toolName).slice(0, 256) : undefined;
    const model = row.responseModelId ?? row.modelId;
    const groupId = typeof row.providerId === "string" ? row.providerId.match(/^iagent:[^:]+:(\d+)$/)?.[1] : undefined;
    const durationMs = row.responseDurationMs;
    const markers: AttachmentMarker[] = [];
    const attachments = row.attachments?.filter(({ kind }) => kind !== "session").slice(0, MAX_ATTACHMENTS).map((attachment) => {
      const { kind, ref, mimeType, size } = attachment;
      const name = projectRemoteText(attachment.name.split(/[\\/]/).at(-1) ?? "").slice(0, MAX_ATTACHMENT_NAME) || "file";
      if (row.role === "user") {
        let target = `iagent-file-ref:${kind === "image" ? "image" : "file"}`;
        if (kind === "image" && typeof ref === "string" && ref.trim() && !ref.includes("\0") &&
            (!mimeType || IMAGE_MIMES.has(mimeType))) {
          const mediaId = rememberImage(chat, `att:${ref}`, {
            path: ref, mimeType: mimeType || "image/png", name, source: "attachment",
          });
          target = `iagent-media:${mediaId}`;
        }
        markers.push({ name, target });
      }
      return { name, kind, ...(Number.isSafeInteger(size) ? { size } : {}) };
    });
    return [{
      seq,
      id: row.id,
      role: row.role,
      text: images.length ? JSON.stringify({ kind: "generated-images", images })
        : tool ?? appendAttachmentMarkers(projectRemoteText(typeof row.content === "string" ? row.content : ""), markers),
      ...(tool === undefined ? {} : { tool: tool.slice(0, 128) }),
      ...(model || groupId || durationMs !== undefined ? { source: {
        ...(model ? { model: projectRemoteText(model).slice(0, 256) } : {}),
        ...(groupId ? { groupId } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      } } : {}),
      ...(images.length ? { images } : {}),
      ...(attachments?.length ? { attachments } : {}),
    }];
  }

  return {
    page(chat: string, detail: Pick<SessionDetail, "messages" | "messageStart" | "hasMoreBefore">) {
      const start = detail.messageStart ?? 0;
      return {
        more: detail.hasMoreBefore === true,
        ...(detail.hasMoreBefore && start > 0 ? { nextBefore: start } : {}),
        messages: detail.messages.flatMap((row, index) => projectMessage(chat, row, start + index + 1)),
      };
    },
    imageId,
    imagePreview,
    image(chat: string, mediaId: string): MediaRecord | undefined {
      const record = generated.get(mediaId);
      return record?.chat === chat ? record.image : undefined;
    },
  };
}

export function createRemoteDeltaProjection() {
  let raw = "";
  let last = "";
  return (content: string, append: boolean, streaming: boolean) => {
    raw = append ? (raw + content).slice(0, 64 * 1024) : content.slice(0, 64 * 1024);
    const text = projectRemoteText(raw, streaming);
    if (text === last) return undefined;
    const reset = !text.startsWith(last);
    const delta = reset ? text : text.slice(last.length);
    last = text;
    return { text, delta, reset };
  };
}
