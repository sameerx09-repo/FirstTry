import { unzipSync } from "fflate";
import { createHash } from "node:crypto";
import { manifestSchema } from "./index.js";
const sha = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");
// Every absolute URL in the text must be https/wss to a declared host. Matching the whole host
// (up to / ? # : whitespace or a quote) rejects look-alikes such as api.x.co.evil.com or x.co@evil.com.
function onlyAllowedUrls(content: string, allowed: Set<string>) {
  for (const m of content.matchAll(
    /\b([a-z][a-z0-9+.-]*):\/\/([^/?#:\s"'`<>)]*)/gi,
  )) {
    const scheme = m[1].toLowerCase();
    if (!["http", "https", "ws", "wss"].includes(scheme)) continue;
    if (scheme !== "https" && scheme !== "wss") return false;
    if (!allowed.has(m[2].toLowerCase())) return false;
  }
  return true;
}
export function validateBundle(zip: Uint8Array) {
  if (zip.length > 2 * 1024 * 1024)
    throw new Error("Bundle exceeds 2 MB compressed");
  let expanded = 0,
    count = 0;
  const files = unzipSync(zip, {
    filter(info) {
      count++;
      expanded += info.originalSize;
      if (
        count > 64 ||
        expanded > 6 * 1024 * 1024 ||
        info.originalSize > 2 * 1024 * 1024
      )
        throw new Error("Archive expansion limits exceeded");
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(info.name) ||
        info.name.includes("..") ||
        info.name.includes("\\") ||
        info.name.split("/").length > 5 ||
        !/\.(html|js|css|json|png|webp|jpg|svg)$/.test(info.name)
      )
        throw new Error("Unsafe archive path or unsupported file");
      return true;
    },
  });
  const names = Object.keys(files);
  if (
    names.length !== count ||
    new Set(names.map((n) => n.toLowerCase())).size !== names.length
  )
    throw new Error("Duplicate archive paths");
  if (!files["manifest.json"] || !files["index.html"])
    throw new Error("Missing manifest.json or index.html");
  const manifest = manifestSchema.parse(
    JSON.parse(Buffer.from(files["manifest.json"]).toString()),
  );
  const allowed = new Set(manifest.network.allowedDomains);
  for (const [name, bytes] of Object.entries(files))
    if (/\.(html|js|css|svg)$/.test(name)) {
      const content = Buffer.from(bytes).toString();
      // fetch/WebSocket and links to the declared hosts are allowed only when the manifest lists
      // domains (whether the plan permits that is the API's check). This scan is best effort: the
      // runtime CSP and the host's request filter are what actually stop anything not on the list.
      if (
        allowed.size
          ? /\beval\s*\(|new\s+Function\b|\bimport\s*\(|\b(?:XMLHttpRequest|Worker|importScripts)\s*\(|\son\w+\s*=|<\s*(?:iframe|object|embed|base)\b|javascript:/i.test(
              content,
            ) || !onlyAllowedUrls(content, allowed)
          : /\beval\s*\(|new\s+Function\b|\bimport\s*\(|https?:\/\/|\b(?:fetch|WebSocket|XMLHttpRequest|Worker|importScripts)\s*\(|\son\w+\s*=|<\s*(?:iframe|object|embed|base)\b|javascript:/i.test(
              content,
            )
      )
        throw new Error(`Disallowed code or network reference in ${name}`);
      if (
        name.endsWith(".html") &&
        /<script\b(?![^>]*\bsrc\s*=)[^>]*>/i.test(content)
      )
        throw new Error("Scripts must be bundled external files");
    }
  const inventory = Object.fromEntries(
    Object.entries(files).map(([name, b]) => [
      name,
      { hash: sha(b), size: b.length },
    ]),
  );
  return { manifest, files, inventory, hash: sha(zip) };
}
