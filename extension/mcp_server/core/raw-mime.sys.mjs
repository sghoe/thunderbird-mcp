// Pure core module: raw MIME parsing (headers, parameters, part names,
// transfer and charset decoding, body and attachment selection). No XPCOM, no
// imports; see attachment-source.sys.mjs. Input is the stored message as a
// byte string (one character per byte) or Uint8Array; api.js reads it.

// Require canonical RFC 4648 base64: complete quartets with padding only in
// the final quartet. In particular, do not silently discard invalid bytes.
// Character-class-only pattern: a group quantifier like (?:[...]{4})* pushes a
// backtrack frame per quartet, and SpiderMonkey throws "InternalError: too
// much recursion" once the input exceeds a few hundred KB — which any real
// attachment does. Quartet alignment is enforced by the length % 4 check.
const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
export function isValidBase64(value) {
  return typeof value === "string"
    && value.length > 0
    && value.length % 4 === 0
    && STRICT_BASE64_PATTERN.test(value);
}

export function rawMimeToByteString(input) {
  if (typeof input === "string") return input;
  if (input instanceof Uint8Array) {
    let out = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < input.length; i += chunkSize) {
      out += String.fromCharCode(...input.subarray(i, i + chunkSize));
    }
    return out;
  }
  return "";
}

function rawMimeBytesFromByteString(s) {
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 0xFF;
  return bytes;
}

export function findRawMimeHeaderBodySplit(s) {
  // With no MIME headers, the first newline is the header terminator.
  const emptyHeaders = /^(?:\r\n|\n|\r)/.exec(s);
  if (emptyHeaders) return { header: "", body: s.slice(emptyHeaders[0].length) };
  const matches = [
    { idx: s.indexOf("\r\n\r\n"), len: 4 },
    { idx: s.indexOf("\n\n"), len: 2 },
    { idx: s.indexOf("\r\r"), len: 2 },
  ].filter(m => m.idx >= 0).sort((a, b) => a.idx - b.idx);
  if (matches.length === 0) return null;
  return {
    header: s.slice(0, matches[0].idx),
    body: s.slice(matches[0].idx + matches[0].len),
  };
}

export function parseRawMimeHeaders(headerBlock) {
  const headers = Object.create(null);
  const unfolded = String(headerBlock || "").replace(/(?:\r\n|\r|\n)[ \t]+/g, " ");
  for (const line of unfolded.split(/\r\n|\r|\n/)) {
    const colonIdx = line.indexOf(":");
    if (colonIdx < 0) continue;
    const name = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();
    if (!name) continue;
    if (!headers[name]) headers[name] = [];
    headers[name].push(value);
  }
  return headers;
}

export function splitRawMimeHeaderParameters(value) {
  const parts = [];
  let current = "";
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quoted && ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quoted) {
      current += ch;
      if (ch === "\"") quoted = false;
      continue;
    }
    if (ch === "\"") {
      current += ch;
      quoted = true;
      continue;
    }
    if (ch === ";") {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current.trim());
  return parts;
}

function unquoteRawMimeParameter(value) {
  let v = String(value || "").trim();
  if (v.startsWith("\"") && v.endsWith("\"")) {
    v = v.slice(1, -1).replace(/\\(["'\\])/g, "$1");
  }
  return v;
}

function decodeRawMimePercentBytes(s) {
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "%" && i + 2 < s.length && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(s.charCodeAt(i) & 0xFF);
    }
  }
  return new Uint8Array(bytes);
}

function decodeRawMimeExtendedParameter(value) {
  const raw = unquoteRawMimeParameter(value);
  const match = raw.match(/^([^']*)'[^']*'(.*)$/);
  if (!match) return raw;
  const charset = (match[1] || "utf-8").trim() || "utf-8";
  const encoded = match[2] || "";
  try {
    return new TextDecoder(charset, { fatal: false }).decode(decodeRawMimePercentBytes(encoded));
  } catch {
    try {
      return new TextDecoder("utf-8", { fatal: false }).decode(decodeRawMimePercentBytes(encoded));
    } catch {
      return raw;
    }
  }
}

export function parseRawMimeHeaderValue(value) {
  const pieces = splitRawMimeHeaderParameters(String(value || ""));
  const main = (pieces.shift() || "").trim().toLowerCase();
  const params = Object.create(null);
  for (const piece of pieces) {
    const eqIdx = piece.indexOf("=");
    if (eqIdx < 0) continue;
    const key = piece.slice(0, eqIdx).trim().toLowerCase();
    const val = piece.slice(eqIdx + 1).trim();
    if (!key) continue;
    params[key] = key.endsWith("*")
      ? decodeRawMimeExtendedParameter(val)
      : unquoteRawMimeParameter(val);
  }
  return { value: main, params };
}

export function getRawMimeHeader(headers, name) {
  return headers[name]?.[0] || "";
}

// Decodes bytes with a declared charset, or returns null when the
// charset is unknown or the bytes are not valid in it.
function decodeRawMimeNameBytes(bytes, charset) {
  try {
    return new TextDecoder(charset, { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

// RFC 2231 %xx decoding that rejects anything it cannot read exactly.
function decodeRawMimeStrictPercent(value, bytes) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (value[i] === "%") {
      const hex = value.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return false;
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else if (code > 0x7e || code < 0x21) {
      return false;
    } else {
      bytes.push(code);
    }
  }
  return true;
}

// RFC 2047 encoded words. Returns null when an encoded word, or
// something that looks like one, cannot be decoded with certainty.
function decodeRawMimeEncodedWords(value) {
  if (!value.includes("=?")) return value;
  const wordRe = /=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g;
  let failed = false;
  const decoded = value
    .replace(/(\?=)\s+(?==\?[^?\s]+\?[BbQq]\?)/g, "$1")
    .replace(wordRe, (_match, charsetSpec, encoding, text) => {
      const charset = charsetSpec.split("*")[0];
      let bytes = [];
      if (encoding.toUpperCase() === "B") {
        const padded = text + "=".repeat((4 - (text.length % 4)) % 4);
        if (text.length % 4 === 1 || !isValidBase64(padded)) {
          failed = true;
          return "";
        }
        bytes = Array.from(decodeRawMimeBase64ToBytes(padded, true));
      } else {
        for (let i = 0; i < text.length; i++) {
          if (text[i] === "_") {
            bytes.push(0x20);
          } else if (text[i] === "=") {
            const hex = text.slice(i + 1, i + 3);
            if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
              failed = true;
              return "";
            }
            bytes.push(parseInt(hex, 16));
            i += 2;
          } else {
            bytes.push(text.charCodeAt(i) & 0xFF);
          }
        }
      }
      const result = decodeRawMimeNameBytes(bytes, charset);
      if (result === null) failed = true;
      return result ?? "";
    });
  return failed || decoded.includes("=?") ? null : decoded;
}

// Name values of one parameter (RFC 2231 continuation or extended
// form, then the plain form) from a single header value.
export function collectRawMimeParameterNames(headerValue, base, out) {
  const segments = new Map();
  let single = null;
  let plain = null;
  let invalid = false;
  const keyRe = new RegExp(`^${base}(?:\\*(\\d+))?(\\*)?$`);
  for (const piece of splitRawMimeHeaderParameters(String(headerValue || "")).slice(1)) {
    const eqIdx = piece.indexOf("=");
    if (eqIdx < 0) continue;
    const match = keyRe.exec(piece.slice(0, eqIdx).trim().toLowerCase());
    if (!match) continue;
    const value = piece.slice(eqIdx + 1).trim();
    if (match[1] !== undefined) {
      // Continuation segment: base*N or base*N*.
      const index = Number(match[1]);
      if (segments.has(index) || /^0\d/.test(match[1])) invalid = true;
      segments.set(index, { value, extended: !!match[2] });
    } else if (match[2]) {
      if (single !== null) invalid = true;
      single = { value, extended: true }; // base* without an index
    } else {
      if (plain !== null) invalid = true;
      plain = value;
    }
  }
  if (single !== null) {
    if (segments.size) invalid = true;
    segments.set(0, single);
  }
  if (invalid) {
    out.undecodable = true;
    return;
  }
  if (segments.size) {
    const bytes = [];
    let charset = null;
    for (let i = 0; i < segments.size; i++) {
      const segment = segments.get(i);
      if (!segment) {
        out.undecodable = true;
        return;
      }
      let value = segment.value;
      if (segment.extended) {
        if (i === 0) {
          const match = /^([^']*)'[^']*'(.*)$/.exec(value);
          if (!match) {
            out.undecodable = true;
            return;
          }
          charset = match[1] || "us-ascii";
          value = match[2];
        } else if (charset === null) {
          out.undecodable = true;
          return;
        }
        if (!decodeRawMimeStrictPercent(value, bytes)) {
          out.undecodable = true;
          return;
        }
      } else {
        for (const ch of unquoteRawMimeParameter(value)) bytes.push(ch.charCodeAt(0) & 0xFF);
      }
    }
    const name = decodeRawMimeNameBytes(bytes, charset || "utf-8");
    if (name === null) out.undecodable = true;
    else out.names.push(name);
  }
  if (plain !== null) out.names.push(unquoteRawMimeParameter(plain));
}

// Name header syntax that Mozilla's parameter parser reads differently
// from ours: backslashes (dropped before any character), NUL, text
// after a closing quote, an unterminated quote, and for
// parameterized headers a comma or '=' before the first ';'.
function isAmbiguousRawMimeNameHeader(value, parameterized) {
  if (/[\\\0]/.test(value)) return true;
  const pieces = splitRawMimeHeaderParameters(value);
  if (parameterized && /[,=]/.test(pieces[0])) return true;
  const values = parameterized
    ? pieces.slice(1).map(piece => piece.slice(piece.indexOf("=") + 1))
    : [value];
  return values.some(raw => {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("\"")) return false;
    const close = trimmed.indexOf("\"", 1);
    return close < 0 || trimmed.slice(close + 1).trim() !== "";
  });
}

// Every name a part carries, in libmime's MimeHeaders_get_name order:
// Content-Disposition filename, Content-Type name, Content-Name,
// X-Sun-Data-Name, each RFC 2047-decoded. undecodable is true when a
// name is present but cannot be decoded with certainty.
export function getRawMimeNames(headers) {
  const out = { names: [], undecodable: false };
  const single = (name, parameterized = false) => {
    const values = headers[name] || [];
    if (values.length > 1 ||
        (values.length && isAmbiguousRawMimeNameHeader(values[0], parameterized))) {
      out.undecodable = true;
    }
    return values[0];
  };
  const disposition = single("content-disposition", true);
  if (disposition !== undefined) collectRawMimeParameterNames(disposition, "filename", out);
  const contentType = single("content-type", true);
  if (contentType !== undefined) collectRawMimeParameterNames(contentType, "name", out);
  for (const header of ["content-name", "x-sun-data-name"]) {
    const value = single(header);
    if (value !== undefined && value !== "") out.names.push(unquoteRawMimeParameter(value));
  }
  out.names = out.names.map(name => {
    const decoded = decodeRawMimeEncodedWords(name);
    if (decoded === null) out.undecodable = true;
    return decoded;
  }).filter(name => name);
  return out;
}

function getRawMimeFilename(headers) {
  return getRawMimeNames(headers).names[0] || "";
}

function normalizeRawMimeContentId(value) {
  return String(value || "").trim().replace(/^<|>$/g, "");
}

function normalizeRawMimeContentIdForMatch(value) {
  return String(value || "")
    .trim()
    .replace(/^<+|>+$/g, "")
    .trim()
    .toLowerCase();
}

function decodeRawMimeBase64ToBytes(body, strict = false) {
  const raw = String(body || "");
  const clean = strict
    ? raw.replace(/\s/g, "")
    : raw.replace(/[^A-Za-z0-9+/=]/g, "");
  if (!clean) return new Uint8Array(0);
  if (typeof atob === "function") {
    const binary = atob(clean);
    return rawMimeBytesFromByteString(binary);
  }
  if (strict && /[^A-Za-z0-9+/=]/.test(clean)) {
    throw new Error("invalid base64 body");
  }
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lookup = new Uint8Array(256);
  for (let i = 0; i < chars.length; i++) lookup[chars.charCodeAt(i)] = i;
  const out = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = clean[i];
    const b = clean[i + 1];
    const c = clean[i + 2];
    const d = clean[i + 3];
    if (!a || !b || a === "=" || b === "=") break;
    const av = lookup[a.charCodeAt(0)];
    const bv = lookup[b.charCodeAt(0)];
    out.push((av << 2) | (bv >> 4));
    if (c && c !== "=") {
      const cv = lookup[c.charCodeAt(0)];
      out.push(((bv & 15) << 4) | (cv >> 2));
      if (d && d !== "=") {
        const dv = lookup[d.charCodeAt(0)];
        out.push(((cv & 3) << 6) | dv);
      }
    }
  }
  return new Uint8Array(out);
}

function decodeRawMimeQuotedPrintableToBytes(body) {
  const qpBody = String(body || "").replace(/=(?:\r\n|\r|\n)/g, "");
  const decodedBytes = [];
  for (let i = 0; i < qpBody.length; i++) {
    if (qpBody[i] === "=" && i + 2 < qpBody.length) {
      const hex = qpBody.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        decodedBytes.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    decodedBytes.push(qpBody.charCodeAt(i) & 0xFF);
  }
  return new Uint8Array(decodedBytes);
}

export function decodeRawMimeTransferBody(body, transferEncoding, options = {}) {
  const cte = (transferEncoding || "7bit").split(";")[0].trim().toLowerCase() || "7bit";
  if (cte === "base64") {
    return decodeRawMimeBase64ToBytes(body, options.strictBase64 === true);
  }
  if (cte === "quoted-printable") return decodeRawMimeQuotedPrintableToBytes(body);
  if (cte === "7bit" || cte === "8bit" || cte === "binary") {
    return rawMimeBytesFromByteString(body || "");
  }
  return null;
}

export function escapeRawMimeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function splitRawMimeMultipartBody(body, boundary) {
  if (!boundary) return [];
  const markerRe = new RegExp(
    "(^|\\r\\n|\\n|\\r)--" + escapeRawMimeRegExp(boundary) +
      "(--)?[ \\t]*(?:\\r\\n|\\n|\\r|$)",
    "g"
  );
  const parts = [];
  let partStart = null;
  let match;
  while ((match = markerRe.exec(body)) !== null) {
    if (partStart !== null) parts.push(body.slice(partStart, match.index));
    if (match[2]) {
      partStart = null;
      break;
    }
    partStart = markerRe.lastIndex;
    if (match[0].length === 0) markerRe.lastIndex++;
  }
  // A missing terminal boundary is common in damaged/imported mbox
  // messages. Preserve the final open part instead of rejecting it.
  if (partStart !== null && partStart < body.length) {
    parts.push(body.slice(partStart));
  }
  return parts;
}

// libmime renders all of these with its message class, so their
// content is a whole embedded message.
export const RAW_MIME_EMBEDDED_MESSAGE_TYPES = new Set(["message/rfc822", "message/news", "message/global"]);

// RFC 2046 / mimemdig.cpp: digest children default to message/rfc822.
export function getRawMimeDefaultChildType(parentType) {
  return parentType === "multipart/digest" ? "message/rfc822" : "text/plain";
}

function isRawMimeEmbeddedMessage(entity) {
  return RAW_MIME_EMBEDDED_MESSAGE_TYPES.has(entity.contentType.value);
}

// libmime picks the class of an untyped or generic part from its file
// name, which can make it an embedded message or opaque S/MIME data.
export const RAW_MIME_NAME_TYPED_CONTENT_TYPES = new Set(["", "application/octet-stream", "application/x-unknown-content-type"]);
export const RAW_MIME_PROTECTED_NAME_RE = /\.(?:eml|mail|art|nws|mht|mhtml|msg|p7m|p7c|p7z|pgp|gpg|asc)\s*$/i;
// A message part is already rendered as a message, so only names of
// encrypted or signed data matter on it (fwd.eml is the normal case).
export const RAW_MIME_PROTECTED_DATA_NAME_RE = /\.(?:p7m|p7c|p7z|pgp|gpg|asc)\s*$/i;

function parseRawMimeEntity(rawBytes, options = {}) {
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0
    ? options.maxDepth
    : 32;
  const raw = rawMimeToByteString(rawBytes);

  function parseEntity(partRaw, depth, partName, defaultType = "text/plain") {
    const split = findRawMimeHeaderBodySplit(partRaw);
    if (!split) return null;
    const headers = parseRawMimeHeaders(split.header);
    const contentType = parseRawMimeHeaderValue(
      getRawMimeHeader(headers, "content-type") || defaultType
    );
    const contentDisposition = parseRawMimeHeaderValue(
      getRawMimeHeader(headers, "content-disposition") || ""
    );
    const entity = {
      headers,
      contentType,
      contentDisposition,
      body: split.body,
      parts: [],
      partName,
      depthLimitReached: false,
    };

    if (contentType.value.startsWith("multipart/")) {
      entity.body = "";
      if (depth >= maxDepth) {
        entity.depthLimitReached = true;
        return entity;
      }
      const children = splitRawMimeMultipartBody(
        split.body,
        contentType.params.boundary || ""
      );
      for (let index = 0; index < children.length; index++) {
        const child = parseEntity(
          children[index],
          depth + 1,
          `${partName}.${index + 1}`,
          getRawMimeDefaultChildType(contentType.value)
        );
        if (child) entity.parts.push(child);
      }
    }
    return entity;
  }

  return parseEntity(raw, 0, "1");
}

export function decodeRawMimeTextPart(entity) {
  const contentType = entity?.contentType?.value || "text/plain";
  if (contentType !== "text/plain" && contentType !== "text/html") return null;
  const transferEncoding = getRawMimeHeader(entity.headers, "content-transfer-encoding");
  const bodyBytes = decodeRawMimeTransferBody(entity.body, transferEncoding, {
    // Preserve the original singlepart fallback: whitespace is ignored,
    // but other non-base64 input makes atob reject the part.
    strictBase64: true,
  });
  if (!bodyBytes) return null;

  const contentTypeValue = getRawMimeHeader(entity.headers, "content-type") || "text/plain";
  const charsetMatch = contentTypeValue.match(
    /(?:^|;)\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i
  );
  const charset = (
    charsetMatch?.[1] || charsetMatch?.[2] || charsetMatch?.[3] || "utf-8"
  ).trim();
  try {
    return {
      text: new TextDecoder(charset, { fatal: false }).decode(bodyBytes),
      isHtml: contentType === "text/html",
      charset,
      charsetFallback: false,
    };
  } catch (e) {
    if (!(e instanceof RangeError) && e?.name !== "RangeError") throw e;
    return {
      text: new TextDecoder("utf-8", { fatal: false }).decode(bodyBytes),
      isHtml: contentType === "text/html",
      charset,
      charsetFallback: true,
    };
  }
}

export function extractBodyPartFromRawMime(rawBytes, bodyFormat, diagnostic = null) {
  // Body extraction runs synchronously on Thunderbird's main thread.
  // Ten MIME levels covers normal nesting while bounding adversarial input.
  const root = parseRawMimeEntity(rawBytes, { maxDepth: 10 });
  if (!root) {
    if (diagnostic) {
      diagnostic.bodyNote = "raw MIME body extraction could not parse message";
    }
    return null;
  }
  const preferHtml = bodyFormat === "html" || bodyFormat === "markdown";
  let depthLimitReached = false;

  function findBody(entity, isRoot = false) {
    const contentType = entity.contentType.value || "text/plain";
    // Attached messages are intentionally out of scope for this fallback.
    if (isRawMimeEmbeddedMessage(entity)) return null;
    if (!isRoot && entity.contentDisposition.value === "attachment") return null;

    if (contentType.startsWith("multipart/")) {
      if (entity.depthLimitReached) {
        depthLimitReached = true;
        return null;
      }
      if (contentType === "multipart/alternative") {
        let fallback = null;
        for (const child of entity.parts) {
          const candidate = findBody(child);
          if (!candidate) continue;
          if (candidate.isHtml === preferHtml) return candidate;
          if (!fallback) fallback = candidate;
        }
        return fallback;
      }

      if (contentType === "multipart/related") {
        const start = normalizeRawMimeContentIdForMatch(
          entity.contentType.params.start
        );
        const matchingRoot = start
          ? entity.parts.find(child => normalizeRawMimeContentIdForMatch(
            getRawMimeHeader(child.headers, "content-id")
          ) === start)
          : null;
        // RFC 2387 defines one related root. An absent or unmatched
        // start parameter falls back to the first child.
        const relatedRoot = matchingRoot || entity.parts[0];
        return relatedRoot ? findBody(relatedRoot) : null;
      }

      // mixed (and uncommon multipart subtypes) use the first suitable
      // text part in depth-first message order.
      for (const child of entity.parts) {
        const candidate = findBody(child);
        if (candidate) return candidate;
      }
      return null;
    }

    if (contentType !== "text/plain" && contentType !== "text/html") return null;
    try {
      const decoded = decodeRawMimeTextPart(entity);
      // Preserve the singlepart fallback's empty-body result shape;
      // empty multipart candidates are not suitable alternatives.
      return decoded && (isRoot || decoded.text) ? decoded : null;
    } catch {
      return null;
    }
  }

  const bodyPart = findBody(root, true);
  if (!bodyPart && diagnostic) {
    diagnostic.bodyNote = depthLimitReached
      ? "multipart body extraction hit depth cap"
      : root.contentType.value.startsWith("multipart/")
        ? "multipart body extraction found no suitable text part"
        : "raw MIME body extraction found no suitable text part";
  }
  return bodyPart;
}

export function attachmentSaveLooksWrong(declaredSize, actualSize) {
  if (typeof actualSize !== "number" || actualSize < 0) return true;
  if (actualSize === 0 && declaredSize !== 0) return true;
  if (typeof declaredSize !== "number" || declaredSize <= 0) return false;
  return Math.abs(actualSize - declaredSize) > Math.max(8, declaredSize * 0.05);
}

// True when a direct forward built from the raw message would drop
// content: an attached message, or any leaf other than the first body
// candidate that has an attachment disposition, a filename, or a
// Content-ID. Detached signatures do not count. Unparseable input
// counts, so the caller refuses instead of guessing.
export function rawMessageHasForwardableParts(rawBytes) {
  const root = parseRawMimeEntity(rawBytes, { maxDepth: 33 });
  if (!root) return true;
  const leaves = [];
  let incomplete = false;
  (function walk(entity) {
    const ct = entity.contentType.value || "text/plain";
    if (ct.startsWith("multipart/")) {
      if (entity.depthLimitReached) incomplete = true;
      const children = ct === "multipart/signed" ? entity.parts.slice(0, 1) : entity.parts;
      for (const child of children) walk(child);
      return;
    }
    leaves.push(entity);
  })(root);
  if (incomplete) return true;
  return leaves.some((leaf, index) => {
    if (isRawMimeEmbeddedMessage(leaf)) return true;
    const names = getRawMimeNames(leaf.headers);
    const hasAttachmentMarker = leaf.contentDisposition.value === "attachment" ||
      names.undecodable || names.names.length > 0;
    if (index === 0) return hasAttachmentMarker;
    return hasAttachmentMarker || !!normalizeRawMimeContentId(getRawMimeHeader(leaf.headers, "content-id"));
  });
}

export function parseAttachmentPartsFromRawMime(rawBytes, options = {}) {
  const includeInlineImages = options.includeInlineImages === true;
  // RFC 1847: the second part of multipart/signed is the detached
  // signature, which libmime never exposes as a user attachment.
  const skipDetachedSignatures = options.skipDetachedSignatures === true;
  // Lists attached messages as whole entries, as Gloda's
  // allUserAttachments does, without descending into them.
  const includeAttachedMessages = options.includeAttachedMessages === true;
  // Also lists images inside multipart/related, the rule the Gloda
  // path uses for isInline entries when inline images are not requested.
  const includeRelatedImages = options.includeRelatedImages === true;
  // Keep the attachment walk's historical depth allowance. Body
  // extraction uses the stricter main-thread cap in its own consumer.
  const top = parseRawMimeEntity(rawBytes, { maxDepth: 33 });
  if (!top || !top.contentType.value.startsWith("multipart/")) return [];

  const results = [];
  function walkPart(entity, insideRelated) {
    const contentType = entity.contentType;
    const contentDisposition = entity.contentDisposition;
    const ct = contentType.value || "text/plain";
    const disposition = contentDisposition.value || "";
    const isEmbeddedMessage = isRawMimeEmbeddedMessage(entity);
    if (isEmbeddedMessage && !includeAttachedMessages) return;
    if (ct.startsWith("multipart/")) {
      const childInsideRelated = insideRelated || ct === "multipart/related";
      const children = skipDetachedSignatures && ct === "multipart/signed"
        ? entity.parts.slice(0, 1)
        : entity.parts;
      for (const child of children) walkPart(child, childInsideRelated);
      return;
    }

    const filename = getRawMimeFilename(entity.headers);
    const contentId = normalizeRawMimeContentId(
      getRawMimeHeader(entity.headers, "content-id")
    );
    const hasAttachmentDisposition = disposition === "attachment";
    const hasInlineFilename = disposition === "inline" && !!filename;
    const hasNonTextFilename = !!filename && !ct.startsWith("text/");
    const isInlineImage = ct.startsWith("image/") && disposition !== "attachment" &&
      (insideRelated || disposition === "inline" || !!contentId);
    // Attached messages qualify like other attachments: by an
    // attachment disposition or a name, never as inline parts.
    const isAttachment = hasAttachmentDisposition || hasInlineFilename || hasNonTextFilename;
    if (!isAttachment && !(includeInlineImages && isInlineImage) &&
        !(includeRelatedImages && ct.startsWith("image/") && insideRelated)) return;

    let bytes;
    try {
      bytes = decodeRawMimeTransferBody(
        entity.body,
        getRawMimeHeader(entity.headers, "content-transfer-encoding")
      );
    } catch {
      bytes = null;
    }
    if (!bytes) return;
    results.push({
      filename,
      contentType: ct,
      contentId,
      disposition,
      partName: entity.partName,
      isInline: isInlineImage,
      isAttachment,
      insideRelated,
      // Detached/external parts only hold a notice locally; the
      // header names a location outside the message.
      external: !!getRawMimeHeader(entity.headers, "x-mozilla-external-attachment-url"),
      bytes,
    });
  }

  walkPart(top, false);
  return results;
}

const normalizeAttachmentName = (name) => String(name || "").trim().toLowerCase();
const normalizeAttachmentType = (type) => (String(type || "").split(";")[0] || "").trim().toLowerCase();
const normalizeAttachmentCid = (contentId) => String(contentId || "").trim().replace(/^<|>$/g, "").toLowerCase();

// The parsed part that best matches the metadata of a listed attachment
// (name, then Content-ID, then type; ties by size and disposition), or null.
export function selectRawMimeAttachment(parts, info, expectedSize) {
  const name = normalizeAttachmentName(info?.name);
  const type = normalizeAttachmentType(info?.contentType);
  const contentId = normalizeAttachmentCid(info?.contentId || info?.contentID || info?.cid);
  const hasName = (part) => normalizeAttachmentName(part.filename) === name;
  const hasContentId = (part) => normalizeAttachmentCid(part.contentId) === contentId;
  const hasType = (part) => normalizeAttachmentType(part.contentType) === type;

  let candidates = name ? parts.filter(hasName) : [];
  if (!candidates.length && contentId) candidates = parts.filter(hasContentId);
  if (!candidates.length && type) candidates = parts.filter(hasType);
  if (!candidates.length) return null;

  const sizeDelta = (part) => Math.abs((part.bytes?.length || 0) - expectedSize);
  const compareSize = typeof expectedSize === "number" && expectedSize > 0;
  return [...candidates].sort((a, b) =>
    hasName(b) - hasName(a) ||
    hasType(b) - hasType(a) ||
    hasContentId(b) - hasContentId(a) ||
    (compareSize ? sizeDelta(a) - sizeDelta(b) : 0) ||
    (b.disposition === "attachment") - (a.disposition === "attachment")
  )[0];
}
