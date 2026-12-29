// Pure core module: optional length limit of returned message bodies. No
// XPCOM, no imports; see attachment-source.sys.mjs.
//
// The window is cut from the finished body, after every check that decides
// whether the content may be returned at all.

export function parseBodyWindow({ maxBodyChars, bodyOffset } = {}) {
  const limit = maxBodyChars ?? null;
  const offset = bodyOffset ?? 0;
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) {
    return { error: `Invalid maxBodyChars: ${limit}. Must be a positive integer` };
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return { error: `Invalid bodyOffset: ${offset}. Must be 0 or a positive integer` };
  }
  return { limit, offset };
}

const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

// Cuts response.body in place of the whole text; offsets count UTF-16 units
// and never split a surrogate pair. Without limit and offset the response
// keeps its previous shape.
export function applyBodyWindow(response, { limit, offset }) {
  if ((limit === null && offset === 0) || typeof response?.body !== "string") return response;
  const body = response.body;
  const splitsPair = (index) => index > 0 && index < body.length &&
    isHighSurrogate(body.charCodeAt(index - 1)) && isLowSurrogate(body.charCodeAt(index));
  let start = Math.min(offset, body.length);
  if (splitsPair(start)) start--;
  let end = limit === null ? body.length : Math.min(start + limit, body.length);
  // A window always advances, even when the limit is one half of a pair.
  if (splitsPair(end)) end = end - 1 > start ? end - 1 : end + 1;
  response.body = body.slice(start, end);
  response.bodyLength = body.length;
  if (start > 0) response.bodyOffset = start;
  if (end < body.length) {
    response.bodyTruncated = true;
    response.nextBodyOffset = end;
  }
  return response;
}
