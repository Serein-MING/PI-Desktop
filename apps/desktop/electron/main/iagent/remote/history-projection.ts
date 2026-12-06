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
type MediaRecord = { path: string; mimeType: string; name: string };
const MAX_MEDIA_REFS = 2_000;

export function createRemoteHistoryProjection(seed: Buffer = randomBytes(32), deviceId = "") {
  const imageId = (chat: string, name: string) =>
    createHmac("sha256", seed).update(JSON.stringify([chat, name])).digest("base64url");
  const imagePreview = (chat: string, mediaId: string) => {
    const reference = Buffer.from(JSON.stringify({ deviceId, chat, mediaId })).toString("base64url");
    return `${IAGENT_ORIGIN}/app/coding#pi-image=${reference}`;
  };
  const generated = new Map<string, { chat: string; image: MediaRecord }>();

  function projectImages(chat: string, row: UiMessage) {
    if (row.toolName !== "GenerateImages" || !row.toolResult || typeof row.toolResult !== "object") return [];
    let result = row.toolResult as Record<string, unknown>;
    if (result.content && typeof result.content === "object") result = result.content as Record<string, unknown>;
    if (result.kind !== "generated-images" || !Array.isArray(result.results)) return [];
    return result.results.slice(0, 20).flatMap((value: Partial<MediaRecord> & { status?: string }) => {
      if (!value || value.status !== "succeeded" || typeof value.path !== "string" ||
          typeof value.mimeType !== "string" || !IMAGE_MIMES.has(value.mimeType)) return [];
      const name = basename(value.path.replaceAll("\\", "/"));
      if (!/^generated-[a-z0-9-]+\.(?:png|jpe?g|webp|gif)$/i.test(name)) return [];
      const mediaId = imageId(chat, name);
      generated.set(mediaId, { chat, image: { path: value.path, mimeType: value.mimeType, name } });
      while (generated.size > MAX_MEDIA_REFS) generated.delete(generated.keys().next().value!);
      return [{ mediaId, name, mimeType: value.mimeType, previewUrl: imagePreview(chat, mediaId) }];
    });
  }

  function projectMessage(chat: string, row: UiMessage, seq: number) {
    if (row.parentToolCallId || row.modelSystem || !["assistant", "user", "tool"].includes(row.role)) return [];
    const toolName = row.role === "tool" && typeof row.toolName === "string" ? row.toolName : undefined;
    const images = projectImages(chat, row);
    const model = row.responseModelId ?? row.modelId;
    const groupId = typeof row.providerId === "string" ? row.providerId.match(/^iagent:[^:]+:(\d+)$/)?.[1] : undefined;
    const durationMs = row.responseDurationMs;
    const attachments = row.attachments?.filter(({ kind }) => kind !== "session").slice(0, 20).map(({ name, kind, size }) => ({
      name: projectRemoteText(name.split(/[\\/]/).at(-1) ?? "").slice(0, 255),
      kind,
      ...(Number.isSafeInteger(size) ? { size } : {}),
    }));
    return [{
      seq,
      id: row.id,
      role: row.role,
      text: images.length ? JSON.stringify({ kind: "generated-images", images })
        : toolName ? projectRemoteText(toolName).slice(0, 256) : projectRemoteText(typeof row.content === "string" ? row.content : "").slice(0, 16_384),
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
