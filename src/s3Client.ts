import type { RequestUrlParam } from "obsidian";
import PQueue from "p-queue";
import type { S3Config } from "./baseTypes";

function getObsidianRequestUrl():
  | ((param: RequestUrlParam) => Promise<any>)
  | undefined {
  try {
    const obs = require("obsidian") as typeof import("obsidian");
    const { VALID_REQURL } =
      require("./baseTypesObs") as typeof import("./baseTypesObs");
    if (VALID_REQURL && typeof obs?.requestUrl === "function") {
      return obs.requestUrl;
    }
  } catch {
    // Running outside Obsidian (e.g. Node unit tests)
  }
  return undefined;
}

const EMPTY_SHA256_HEX =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export const DEFAULT_METADATA_TIMEOUT_MS = 30_000;
export const DEFAULT_TRANSFER_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_RETRY_BASE_MS = 300;
export const DEFAULT_RETRY_MAX_MS = 10_000;
export const MULTIPART_THRESHOLD_BYTES = 5 * 1024 * 1024; // 5 MiB

export type S3ProviderId =
  | "cloudflare-r2"
  | "aliyun-oss"
  | "tencent-cos"
  | "backblaze-b2"
  | "minio"
  | "aws"
  | "generic";

export interface S3ProviderPreset {
  id: S3ProviderId;
  defaultRegion: string;
  supportsDeleteObjects: boolean;
  supportsConditionalPut: boolean;
  requireContentMd5OnDeleteObjects: boolean;
}

export function detectS3ProviderPreset(endpoint: string): S3ProviderPreset {
  const lower = (endpoint || "").toLowerCase();
  if (lower.includes("r2.cloudflarestorage.com")) {
    return {
      id: "cloudflare-r2",
      defaultRegion: "auto",
      supportsDeleteObjects: true,
      supportsConditionalPut: true,
      requireContentMd5OnDeleteObjects: true,
    };
  }
  if (lower.includes("aliyuncs.com")) {
    return {
      id: "aliyun-oss",
      defaultRegion: "oss-cn-hangzhou",
      supportsDeleteObjects: true,
      supportsConditionalPut: false,
      requireContentMd5OnDeleteObjects: true,
    };
  }
  if (lower.includes("myqcloud.com")) {
    return {
      id: "tencent-cos",
      defaultRegion: "ap-guangzhou",
      supportsDeleteObjects: true,
      supportsConditionalPut: false,
      requireContentMd5OnDeleteObjects: true,
    };
  }
  if (lower.includes("backblazeb2.com")) {
    return {
      id: "backblaze-b2",
      defaultRegion: "us-west-004",
      supportsDeleteObjects: true,
      supportsConditionalPut: false,
      requireContentMd5OnDeleteObjects: true,
    };
  }
  if (
    lower.includes("localhost") ||
    lower.includes("127.0.0.1") ||
    lower.includes(":9000") ||
    lower.includes("minio")
  ) {
    return {
      id: "minio",
      defaultRegion: "us-east-1",
      supportsDeleteObjects: true,
      supportsConditionalPut: true,
      requireContentMd5OnDeleteObjects: true,
    };
  }
  if (lower.includes("amazonaws.com")) {
    return {
      id: "aws",
      defaultRegion: "us-east-1",
      supportsDeleteObjects: true,
      supportsConditionalPut: true,
      requireContentMd5OnDeleteObjects: true,
    };
  }
  return {
    id: "generic",
    defaultRegion: "us-east-1",
    supportsDeleteObjects: true,
    supportsConditionalPut: true,
    requireContentMd5OnDeleteObjects: true,
  };
}

export interface S3TransportRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: ArrayBuffer | string;
  contentType?: string;
}

export interface S3TransportResponse {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
  text?: string;
}

export type S3TransportFn = (
  req: S3TransportRequest
) => Promise<S3TransportResponse>;

export class S3HttpError extends Error {
  status: number;
  code?: string;
  headers: Record<string, string>;
  bodyText?: string;

  constructor(
    message: string,
    status: number,
    headers: Record<string, string> = {},
    code?: string,
    bodyText?: string
  ) {
    super(message);
    this.name = "S3HttpError";
    this.status = status;
    this.headers = headers;
    this.code = code;
    this.bodyText = bodyText;
  }
}

export interface S3ObjectEntry {
  key: string;
  lastModified: Date;
  etag?: string;
  size: number;
}

export interface S3ListObjectsV2Result {
  status: number;
  contents: S3ObjectEntry[];
  isTruncated: boolean;
  nextContinuationToken?: string;
}

export interface S3HeadObjectResult {
  status: number;
  contentLength: number;
  lastModified: Date;
  etag?: string;
  metadata: Record<string, string>;
}

export interface S3CopyObjectResult {
  status: number;
  etag?: string;
  lastModified: Date;
}

export interface S3PutObjectOptions {
  contentType?: string;
  metadata?: Record<string, string>;
  ifMatch?: string;
  ifNoneMatch?: string;
  abortSignal?: AbortSignal;
}

export interface S3PutObjectResult {
  status: number;
  etag?: string;
  dateMs: number;
}

export interface S3DeleteObjectsErrorItem {
  key: string;
  code: string;
  message: string;
}

export interface S3DeleteObjectsResult {
  deleted: string[];
  errors: S3DeleteObjectsErrorItem[];
}

export interface NativeS3ClientOptions {
  transport?: S3TransportFn;
  metadataTimeoutMs?: number;
  transferTimeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  now?: () => number;
  random?: () => number;
}

////////////////////////////////////////////////////////////////////////////////
// Encoding & Crypto Primitives (Web Crypto + compact pure-JS MD5 for DeleteObjects)
////////////////////////////////////////////////////////////////////////////////

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

/**
 * RFC 3986 percent-encoding required by AWS Signature Version 4.
 * Encodes everything except unreserved characters: A-Z a-z 0-9 - _ . ~
 */
export function encodeSigV4Component(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * Encode S3 object key / URI path preserving '/' separators.
 */
export function encodeS3UriPath(key: string): string {
  if (!key) {
    return "/";
  }
  const normalized = key.startsWith("/") ? key.slice(1) : key;
  if (!normalized) {
    return "/";
  }
  return `/${normalized.split("/").map(encodeSigV4Component).join("/")}`;
}

export function buildCanonicalQueryString(
  query?: Record<string, string | undefined>
): string {
  if (!query) {
    return "";
  }
  const pairs: [string, string][] = [];
  for (const k of Object.keys(query)) {
    const v = query[k];
    if (v === undefined) {
      continue;
    }
    pairs.push([encodeSigV4Component(k), encodeSigV4Component(v)]);
  }
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) {
      return a[0] < b[0] ? -1 : 1;
    }
    return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  if (typeof btoa === "function") {
    return btoa(binary);
  }
  return Buffer.from(bytes).toString("base64");
}

async function sha256Hex(
  data: ArrayBuffer | Uint8Array | string
): Promise<string> {
  if (typeof data === "string") {
    if (data.length === 0) {
      return EMPTY_SHA256_HEX;
    }
    const digest = await globalThis.crypto.subtle.digest(
      "SHA-256",
      textEncoder.encode(data)
    );
    return bytesToHex(new Uint8Array(digest));
  }
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (view.byteLength === 0) {
    return EMPTY_SHA256_HEX;
  }
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    view as BufferSource
  );
  return bytesToHex(new Uint8Array(digest));
}

async function hmacSha256Raw(
  key: Uint8Array | ArrayBuffer,
  message: string
): Promise<ArrayBuffer> {
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    key as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return await globalThis.crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    textEncoder.encode(message)
  );
}

/**
 * Compact RFC 1321 MD5 returning Base64 (used strictly for S3 DeleteObjects Content-MD5 header).
 */
export function md5Base64(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? textEncoder.encode(input) : input;
  const origLen = bytes.length;
  const bitLen = origLen * 8;
  const paddedLen = ((origLen + 8) >> 6) * 64 + 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[origLen] = 0x80;

  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, bitLen >>> 0, true);
  dv.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5,
    9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11,
    16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10,
    15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }

  const M = new Uint32Array(16);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let j = 0; j < 16; j++) {
      M[j] = dv.getUint32(offset + j * 4, true);
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const sum = (A + F + K[i] + M[g]) >>> 0;
      const rot = ((sum << s[i]) | (sum >>> (32 - s[i]))) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rot) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outDv = new DataView(out.buffer);
  outDv.setUint32(0, a0, true);
  outDv.setUint32(4, b0, true);
  outDv.setUint32(8, c0, true);
  outDv.setUint32(12, d0, true);
  return bytesToBase64(out);
}

export function formatAmzDate(date: Date): {
  amzDate: string;
  dateStamp: string;
} {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const amzDate = `${dateStamp}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return { amzDate, dateStamp };
}

////////////////////////////////////////////////////////////////////////////////
// Lightweight XML Parsing & Escaping for S3 Responses
////////////////////////////////////////////////////////////////////////////////

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(str: string): string {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) =>
      String.fromCodePoint(Number.parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, dec) =>
      String.fromCodePoint(Number.parseInt(dec, 10))
    )
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractFirstTagText(xml: string, tagName: string): string | undefined {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${tagName}>`
  );
  const m = re.exec(xml);
  if (!m) {
    return undefined;
  }
  const raw = m[1];
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(raw);
  return cdata ? cdata[1] : unescapeXml(raw);
}

function extractAllBlocks(xml: string, tagName: string): string[] {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${tagName}>`,
    "g"
  );
  const blocks: string[] = [];
  let m: RegExpExecArray | null = re.exec(xml);
  while (m !== null) {
    blocks.push(m[1]);
    m = re.exec(xml);
  }
  return blocks;
}

export function parseS3ErrorXml(xml: string): {
  code?: string;
  message?: string;
} {
  if (!xml) {
    return {};
  }
  return {
    code: extractFirstTagText(xml, "Code"),
    message: extractFirstTagText(xml, "Message"),
  };
}

export function parseListObjectsV2Xml(xml: string): {
  contents: S3ObjectEntry[];
  isTruncated: boolean;
  nextContinuationToken?: string;
} {
  if (typeof DOMParser !== "undefined") {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(xml, "application/xml");
      if (!doc.querySelector("parsererror")) {
        const isTruncatedText =
          doc.getElementsByTagName("IsTruncated")[0]?.textContent?.trim() ??
          "false";
        const nextToken =
          doc.getElementsByTagName("NextContinuationToken")[0]?.textContent ??
          undefined;
        const contentEls = doc.getElementsByTagName("Contents");
        const contents: S3ObjectEntry[] = [];
        for (let i = 0; i < contentEls.length; i++) {
          const el = contentEls[i];
          const key = el.getElementsByTagName("Key")[0]?.textContent ?? "";
          const lastModStr =
            el.getElementsByTagName("LastModified")[0]?.textContent ?? "";
          const etag =
            el.getElementsByTagName("ETag")[0]?.textContent ?? undefined;
          const sizeStr =
            el.getElementsByTagName("Size")[0]?.textContent ?? "0";
          if (key) {
            contents.push({
              key,
              lastModified: new Date(lastModStr),
              etag,
              size: Number.parseInt(sizeStr, 10) || 0,
            });
          }
        }
        return {
          contents,
          isTruncated: isTruncatedText.toLowerCase() === "true",
          nextContinuationToken: nextToken || undefined,
        };
      }
    } catch {
      // Fall through to pure-JS XML parser
    }
  }

  const isTruncatedText = extractFirstTagText(xml, "IsTruncated") ?? "false";
  const nextContinuationToken =
    extractFirstTagText(xml, "NextContinuationToken") || undefined;
  const blocks = extractAllBlocks(xml, "Contents");
  const contents: S3ObjectEntry[] = [];
  for (const block of blocks) {
    const key = extractFirstTagText(block, "Key");
    const lastModStr = extractFirstTagText(block, "LastModified");
    const etag = extractFirstTagText(block, "ETag");
    const sizeStr = extractFirstTagText(block, "Size") ?? "0";
    if (key !== undefined && lastModStr !== undefined) {
      contents.push({
        key,
        lastModified: new Date(lastModStr),
        etag,
        size: Number.parseInt(sizeStr, 10) || 0,
      });
    }
  }
  return {
    contents,
    isTruncated: isTruncatedText.trim().toLowerCase() === "true",
    nextContinuationToken,
  };
}

export function parseInitiateMultipartUploadXml(xml: string): string {
  const uploadId = extractFirstTagText(xml, "UploadId");
  if (!uploadId) {
    throw Error(`S3 CreateMultipartUpload response missing UploadId: ${xml}`);
  }
  return uploadId;
}

export function parseCompleteMultipartUploadXml(xml: string): {
  etag?: string;
} {
  return {
    etag: extractFirstTagText(xml, "ETag"),
  };
}

export function parseCopyObjectXml(xml: string): {
  etag?: string;
  lastModified?: Date;
} {
  const etag = extractFirstTagText(xml, "ETag");
  const lastModStr = extractFirstTagText(xml, "LastModified");
  const lastModified = lastModStr ? new Date(lastModStr) : undefined;
  return {
    etag,
    lastModified:
      lastModified && !Number.isNaN(lastModified.valueOf())
        ? lastModified
        : undefined,
  };
}

export function parseDeleteObjectsXml(xml: string): S3DeleteObjectsResult {
  const deleted: string[] = [];
  for (const block of extractAllBlocks(xml, "Deleted")) {
    const key = extractFirstTagText(block, "Key");
    if (key !== undefined) {
      deleted.push(key);
    }
  }
  const errors: S3DeleteObjectsErrorItem[] = [];
  for (const block of extractAllBlocks(xml, "Error")) {
    const key = extractFirstTagText(block, "Key") ?? "";
    const code = extractFirstTagText(block, "Code") ?? "UnknownError";
    const message = extractFirstTagText(block, "Message") ?? "";
    errors.push({ key, code, message });
  }
  return { deleted, errors };
}

////////////////////////////////////////////////////////////////////////////////
// URL Builder, SigV4 Signer & Resilient Native S3 Client
////////////////////////////////////////////////////////////////////////////////

export interface BuiltS3Target {
  signingHost: string;
  canonicalUri: string;
  canonicalQuery: string;
  requestUrl: string;
}

export function buildS3Target(
  s3Config: Pick<
    S3Config,
    "s3Endpoint" | "s3BucketName" | "forcePathStyle" | "reverseProxyNoSignUrl"
  >,
  objectKey: string,
  query?: Record<string, string | undefined>
): BuiltS3Target {
  let rawEndpoint = (s3Config.s3Endpoint || "").trim();
  if (
    !(rawEndpoint.startsWith("http://") || rawEndpoint.startsWith("https://"))
  ) {
    rawEndpoint = `https://${rawEndpoint}`;
  }
  const epUrl = new URL(rawEndpoint);
  const basePath =
    epUrl.pathname && epUrl.pathname !== "/"
      ? epUrl.pathname.replace(/\/+$/, "")
      : "";

  const encodedKeyPath = objectKey ? encodeS3UriPath(objectKey) : "/";

  let signingHost: string;
  let canonicalUri: string;

  if (s3Config.forcePathStyle) {
    signingHost = epUrl.host;
    const encodedBucket = encodeSigV4Component(s3Config.s3BucketName);
    canonicalUri =
      objectKey === ""
        ? `${basePath}/${encodedBucket}`
        : `${basePath}/${encodedBucket}${encodedKeyPath}`;
  } else {
    signingHost = `${s3Config.s3BucketName}.${epUrl.host}`;
    canonicalUri = `${basePath}${encodedKeyPath}`;
  }

  const canonicalQuery = buildCanonicalQueryString(query);
  const querySuffix = canonicalQuery ? `?${canonicalQuery}` : "";

  const transportHost =
    s3Config.reverseProxyNoSignUrl &&
    s3Config.reverseProxyNoSignUrl.trim() !== ""
      ? s3Config.reverseProxyNoSignUrl.trim()
      : signingHost;

  const finalUrl = `${epUrl.protocol}//${transportHost}${canonicalUri}${querySuffix}`;

  return {
    signingHost,
    canonicalUri,
    canonicalQuery,
    requestUrl: finalUrl,
  };
}

function normalizeHeadersLower(
  headers: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(headers)) {
    out[key.toLowerCase()] = headers[key];
  }
  return out;
}

function parseRetryAfterMs(
  retryAfterHeader: string | undefined,
  nowMs: number
): number | undefined {
  if (!retryAfterHeader) {
    return undefined;
  }
  const trimmed = retryAfterHeader.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10) * 1000;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return undefined;
}

function isRetryableStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.message === "Request aborted")
  );
}

async function sleepWithAbort(
  ms: number,
  abortSignal?: AbortSignal
): Promise<void> {
  if (ms <= 0) {
    return;
  }
  if (abortSignal?.aborted) {
    const err = new Error("Request aborted");
    err.name = "AbortError";
    throw err;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Request aborted");
      err.name = "AbortError";
      reject(err);
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createDefaultTransport(bypassCorsLocally: boolean): S3TransportFn {
  const obsRequestUrl = bypassCorsLocally ? getObsidianRequestUrl() : undefined;
  if (obsRequestUrl) {
    return async (req: S3TransportRequest): Promise<S3TransportResponse> => {
      const param: RequestUrlParam = {
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: req.body,
        contentType: req.contentType,
        throw: false,
      };
      const rsp = await obsRequestUrl(param);
      return {
        status: rsp.status,
        headers: normalizeHeadersLower(rsp.headers ?? {}),
        arrayBuffer: rsp.arrayBuffer ?? new ArrayBuffer(0),
        text: typeof rsp.text === "string" ? rsp.text : undefined,
      };
    };
  }

  return async (req: S3TransportRequest): Promise<S3TransportResponse> => {
    const headers = { ...req.headers };
    if (req.contentType && !headers["content-type"]) {
      headers["content-type"] = req.contentType;
    }
    const rsp = await fetch(req.url, {
      method: req.method,
      headers,
      body:
        req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
    });
    const resHeaders: Record<string, string> = {};
    rsp.headers.forEach((v, k) => {
      resHeaders[k.toLowerCase()] = v;
    });
    const buf = await rsp.arrayBuffer();
    return {
      status: rsp.status,
      headers: resHeaders,
      arrayBuffer: buf,
    };
  };
}

const unsignedPayloadRejectedTargets = new Set<string>();

export function clearUnsignedPayloadRejectionCache(): void {
  unsignedPayloadRejectedTargets.clear();
}

export class NativeS3Client {
  readonly config: S3Config;
  readonly preset: S3ProviderPreset;
  readonly transport: S3TransportFn;
  readonly metadataTimeoutMs: number;
  readonly transferTimeoutMs: number;
  readonly maxRetries: number;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
  readonly nowFn: () => number;
  readonly randomFn: () => number;

  clockOffsetMs = 0;
  unsignedPayloadRejected = false;
  private readonly unsignedTargetKey: string;
  private signingKeyCache?: { cacheKey: string; keyBytes: ArrayBuffer };

  constructor(config: S3Config, options: NativeS3ClientOptions = {}) {
    this.config = config;
    this.unsignedTargetKey = `${config.s3Endpoint}|${config.s3BucketName}`;
    this.unsignedPayloadRejected = unsignedPayloadRejectedTargets.has(
      this.unsignedTargetKey
    );
    this.preset = detectS3ProviderPreset(config.s3Endpoint);
    this.transport =
      options.transport ??
      createDefaultTransport(config.bypassCorsLocally ?? true);
    this.metadataTimeoutMs =
      options.metadataTimeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;
    this.transferTimeoutMs =
      options.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.retryMaxMs = options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
    this.nowFn = options.now ?? (() => Date.now());
    this.randomFn = options.random ?? (() => Math.random());
  }

  private getEffectiveRegion(): string {
    const r = (this.config.s3Region || "").trim();
    return r !== "" ? r : this.preset.defaultRegion;
  }

  private async getSigningKey(
    dateStamp: string,
    region: string
  ): Promise<ArrayBuffer> {
    const cacheKey = `${dateStamp}|${region}|${this.config.s3SecretAccessKey}`;
    if (this.signingKeyCache?.cacheKey === cacheKey) {
      return this.signingKeyCache.keyBytes;
    }
    const kDate = await hmacSha256Raw(
      textEncoder.encode(`AWS4${this.config.s3SecretAccessKey}`),
      dateStamp
    );
    const kRegion = await hmacSha256Raw(kDate, region);
    const kService = await hmacSha256Raw(kRegion, "s3");
    const kSigning = await hmacSha256Raw(kService, "aws4_request");
    this.signingKeyCache = { cacheKey, keyBytes: kSigning };
    return kSigning;
  }

  private _shouldUseUnsignedPayload(
    method: string,
    requestUrl: string,
    body: ArrayBuffer | string | undefined,
    forceSha256 = false
  ): boolean {
    if (
      forceSha256 ||
      this.unsignedPayloadRejected ||
      this.config.enableUnsignedPayload === false
    ) {
      return false;
    }
    if (method.toUpperCase() !== "PUT" || body === undefined) {
      return false;
    }
    return requestUrl.toLowerCase().startsWith("https://");
  }

  async signRequest(params: {
    method: string;
    objectKey: string;
    query?: Record<string, string | undefined>;
    headers?: Record<string, string>;
    body?: ArrayBuffer | string;
    nowMs?: number;
    forceSha256?: boolean;
  }): Promise<
    S3TransportRequest & {
      signedHeaders: string;
      authorization: string;
      canonicalRequest: string;
      usedUnsignedPayload: boolean;
    }
  > {
    const target = buildS3Target(this.config, params.objectKey, params.query);
    const region = this.getEffectiveRegion();
    const effectiveNow = (params.nowMs ?? this.nowFn()) + this.clockOffsetMs;
    const { amzDate, dateStamp } = formatAmzDate(new Date(effectiveNow));

    const usedUnsignedPayload = this._shouldUseUnsignedPayload(
      params.method,
      target.requestUrl,
      params.body,
      params.forceSha256 ?? false
    );
    const payloadHash = usedUnsignedPayload
      ? "UNSIGNED-PAYLOAD"
      : params.body === undefined
        ? EMPTY_SHA256_HEX
        : await sha256Hex(params.body);

    // Build headers to sign (lowercase keys, trimmed values)
    const signHeadersMap: Record<string, string> = {
      host: target.signingHost,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };

    const extraHeaders = params.headers ?? {};
    for (const rawKey of Object.keys(extraHeaders)) {
      const k = rawKey.toLowerCase();
      const v = extraHeaders[rawKey];
      if (v === undefined || k === "host" || k === "content-length") {
        continue;
      }
      signHeadersMap[k] = v.trim().replace(/\s+/g, " ");
    }

    const sortedHeaderKeys = Object.keys(signHeadersMap).sort();
    const canonicalHeaders = sortedHeaderKeys
      .map((k) => `${k}:${signHeadersMap[k]}\n`)
      .join("");
    const signedHeaders = sortedHeaderKeys.join(";");

    const canonicalRequest = [
      params.method.toUpperCase(),
      target.canonicalUri,
      target.canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const hashedCanonicalRequest = await sha256Hex(canonicalRequest);
    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      hashedCanonicalRequest,
    ].join("\n");

    const signingKey = await this.getSigningKey(dateStamp, region);
    const signatureRaw = await hmacSha256Raw(signingKey, stringToSign);
    const signatureHex = bytesToHex(new Uint8Array(signatureRaw));

    const authorization = `AWS4-HMAC-SHA256 Credential=${this.config.s3AccessKeyID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signatureHex}`;

    // Build wire headers (omit host & content-length for Obsidian requestUrl compatibility)
    const wireHeaders: Record<string, string> = {
      authorization,
      "cache-control": "no-cache",
    };
    let contentType: string | undefined;
    for (const k of sortedHeaderKeys) {
      if (k === "host" || k === "content-length") {
        continue;
      }
      if (k === "content-type") {
        contentType = signHeadersMap[k];
      }
      wireHeaders[k] = signHeadersMap[k];
    }

    return {
      method: params.method.toUpperCase(),
      url: target.requestUrl,
      headers: wireHeaders,
      body: params.body,
      contentType,
      signedHeaders,
      authorization,
      canonicalRequest,
      usedUnsignedPayload,
    };
  }

  private _updateClockOffsetFromHeaders(
    headers: Record<string, string>
  ): boolean {
    const dateHeader = headers["date"];
    if (!dateHeader) {
      return false;
    }
    const serverMs = Date.parse(dateHeader);
    if (Number.isNaN(serverMs)) {
      return false;
    }
    const localMs = this.nowFn();
    const delta = serverMs - localMs;
    if (Math.abs(delta) > 5_000) {
      this.clockOffsetMs = delta;
      return true;
    }
    return false;
  }

  private async _executeWithTimeout(
    req: S3TransportRequest,
    timeoutMs: number,
    abortSignal?: AbortSignal
  ): Promise<S3TransportResponse> {
    if (abortSignal?.aborted) {
      const err = new Error("Request aborted");
      err.name = "AbortError";
      throw err;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    try {
      const races: Promise<S3TransportResponse>[] = [this.transport(req)];

      if (timeoutMs > 0) {
        races.push(
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error(
                `S3 request timed out after ${timeoutMs}ms`
              );
              err.name = "TimeoutError";
              reject(err);
            }, timeoutMs);
          })
        );
      }

      if (abortSignal) {
        races.push(
          new Promise<never>((_, reject) => {
            onAbort = () => {
              const err = new Error("Request aborted");
              err.name = "AbortError";
              reject(err);
            };
            abortSignal.addEventListener("abort", onAbort, { once: true });
          })
        );
      }

      return await Promise.race(races);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (abortSignal && onAbort) {
        abortSignal.removeEventListener("abort", onAbort);
      }
    }
  }

  async sendRequest(params: {
    method: string;
    objectKey: string;
    query?: Record<string, string | undefined>;
    headers?: Record<string, string>;
    body?: ArrayBuffer | string;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
    isTransfer?: boolean;
    allowNotModified?: boolean;
  }): Promise<S3TransportResponse> {
    const timeoutMs =
      params.timeoutMs ??
      (params.isTransfer ? this.transferTimeoutMs : this.metadataTimeoutMs);

    let skewRetried = false;
    let unsignedFallbackRetried = false;
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (params.abortSignal?.aborted) {
        const err = new Error("Request aborted");
        err.name = "AbortError";
        throw err;
      }

      const signedReq = await this.signRequest({
        method: params.method,
        objectKey: params.objectKey,
        query: params.query,
        headers: params.headers,
        body: params.body,
        forceSha256: unsignedFallbackRetried,
      });

      let rsp: S3TransportResponse;
      try {
        rsp = await this._executeWithTimeout(
          signedReq,
          timeoutMs,
          params.abortSignal
        );
      } catch (err) {
        if (isAbortError(err)) {
          throw err;
        }
        lastError = err;
        if (attempt < this.maxRetries) {
          const backoff = Math.min(
            this.retryMaxMs,
            this.retryBaseMs * 2 ** attempt
          );
          const jittered = Math.floor(backoff * (0.5 + this.randomFn() * 0.5));
          await sleepWithAbort(jittered, params.abortSignal);
          continue;
        }
        throw err;
      }

      const headers = normalizeHeadersLower(rsp.headers);
      const clockUpdated = this._updateClockOffsetFromHeaders(headers);

      if (
        (rsp.status >= 200 && rsp.status < 300) ||
        (params.allowNotModified && rsp.status === 304)
      ) {
        return {
          ...rsp,
          headers,
        };
      }

      const bodyText =
        rsp.text ??
        (rsp.arrayBuffer.byteLength > 0
          ? textDecoder.decode(rsp.arrayBuffer)
          : "");
      const parsedErr = parseS3ErrorXml(bodyText);

      // Auto-recover from clock skew (403 RequestTimeTooSkewed)
      if (
        rsp.status === 403 &&
        !skewRetried &&
        (parsedErr.code === "RequestTimeTooSkewed" ||
          bodyText.includes("RequestTimeTooSkewed")) &&
        clockUpdated
      ) {
        skewRetried = true;
        attempt -= 1; // Don't consume a normal retry budget slot
        continue;
      }

      // Auto-fallback from UNSIGNED-PAYLOAD if a gateway rejects it, and cache downgrade state
      if (
        signedReq.usedUnsignedPayload &&
        !unsignedFallbackRetried &&
        (rsp.status === 400 || rsp.status === 403 || rsp.status === 501) &&
        (parsedErr.code === "InvalidPayload" ||
          parsedErr.code === "XAmzContentSHA256Mismatch" ||
          parsedErr.code === "SignatureDoesNotMatch" ||
          parsedErr.code === "InvalidArgument" ||
          bodyText.includes("UNSIGNED-PAYLOAD") ||
          bodyText.includes("x-amz-content-sha256"))
      ) {
        this.unsignedPayloadRejected = true;
        unsignedPayloadRejectedTargets.add(this.unsignedTargetKey);
        unsignedFallbackRetried = true;
        attempt -= 1;
        continue;
      }

      const httpErr = new S3HttpError(
        `S3 ${params.method} failed (${rsp.status}${parsedErr.code ? ` ${parsedErr.code}` : ""}): ${parsedErr.message || bodyText.slice(0, 200) || `HTTP ${rsp.status}`}`,
        rsp.status,
        headers,
        parsedErr.code,
        bodyText
      );
      lastError = httpErr;

      if (isRetryableStatus(rsp.status) && attempt < this.maxRetries) {
        const retryAfterMs = parseRetryAfterMs(
          headers["retry-after"],
          this.nowFn()
        );
        const backoff = Math.min(
          this.retryMaxMs,
          this.retryBaseMs * 2 ** attempt
        );
        const delayMs =
          retryAfterMs !== undefined
            ? Math.min(this.retryMaxMs * 3, retryAfterMs)
            : Math.floor(backoff * (0.5 + this.randomFn() * 0.5));
        await sleepWithAbort(delayMs, params.abortSignal);
        continue;
      }

      throw httpErr;
    }

    throw lastError ?? new Error("S3 request failed");
  }

  private _extractMetadataFromHeaders(
    headers: Record<string, string>
  ): Record<string, string> {
    const meta: Record<string, string> = {};
    for (const k of Object.keys(headers)) {
      if (k.startsWith("x-amz-meta-")) {
        meta[k.slice("x-amz-meta-".length)] = headers[k];
      }
    }
    return meta;
  }

  async listObjectsV2(params: {
    prefix?: string;
    maxKeys?: number;
    continuationToken?: string;
    abortSignal?: AbortSignal;
  }): Promise<S3ListObjectsV2Result> {
    const query: Record<string, string | undefined> = {
      "list-type": "2",
    };
    if (params.prefix !== undefined && params.prefix !== "") {
      query["prefix"] = params.prefix;
    }
    if (params.maxKeys !== undefined) {
      query["max-keys"] = `${params.maxKeys}`;
    }
    if (
      params.continuationToken !== undefined &&
      params.continuationToken !== ""
    ) {
      query["continuation-token"] = params.continuationToken;
    }

    const rsp = await this.sendRequest({
      method: "GET",
      objectKey: "",
      query,
      abortSignal: params.abortSignal,
      isTransfer: false,
    });

    const xml = rsp.text ?? textDecoder.decode(rsp.arrayBuffer);
    const parsed = parseListObjectsV2Xml(xml);
    return {
      status: rsp.status,
      contents: parsed.contents,
      isTruncated: parsed.isTruncated,
      nextContinuationToken: parsed.nextContinuationToken,
    };
  }

  async headObject(
    key: string,
    abortSignal?: AbortSignal
  ): Promise<S3HeadObjectResult> {
    const rsp = await this.sendRequest({
      method: "HEAD",
      objectKey: key,
      abortSignal,
      isTransfer: false,
    });

    const lastModStr = rsp.headers["last-modified"];
    const lastModified = lastModStr
      ? new Date(lastModStr)
      : new Date(this.nowFn());
    const contentLength =
      Number.parseInt(rsp.headers["content-length"] ?? "0", 10) || 0;

    return {
      status: rsp.status,
      contentLength,
      lastModified,
      etag: rsp.headers["etag"],
      metadata: this._extractMetadataFromHeaders(rsp.headers),
    };
  }

  async getObject(
    key: string,
    abortSignal?: AbortSignal,
    options?: { ifNoneMatch?: string }
  ): Promise<{
    body: ArrayBuffer;
    etag?: string;
    status: number;
    notModified?: boolean;
  }> {
    const headers: Record<string, string> = {};
    if (options?.ifNoneMatch) {
      headers["if-none-match"] = options.ifNoneMatch;
    }
    const rsp = await this.sendRequest({
      method: "GET",
      objectKey: key,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      abortSignal,
      isTransfer: true,
      allowNotModified: Boolean(options?.ifNoneMatch),
    });
    if (rsp.status === 304) {
      return {
        body: new ArrayBuffer(0),
        etag: rsp.headers["etag"] ?? options?.ifNoneMatch,
        status: 304,
        notModified: true,
      };
    }
    return {
      body: rsp.arrayBuffer,
      etag: rsp.headers["etag"],
      status: rsp.status,
    };
  }

  /**
   * Server-side zero-egress object copy (same bucket).
   * Properly RFC 3986 percent-encodes Unicode, spaces, and reserved chars in x-amz-copy-source.
   */
  async copyObject(
    srcKey: string,
    dstKey: string,
    options: {
      metadata?: Record<string, string>;
      metadataDirective?: "COPY" | "REPLACE";
      contentType?: string;
      abortSignal?: AbortSignal;
    } = {}
  ): Promise<S3CopyObjectResult> {
    const copySource = `/${encodeSigV4Component(this.config.s3BucketName)}${encodeS3UriPath(srcKey)}`;
    const directive =
      options.metadataDirective ?? (options.metadata ? "REPLACE" : "COPY");
    const headers: Record<string, string> = {
      "x-amz-copy-source": copySource,
      "x-amz-metadata-directive": directive,
    };
    if (directive === "REPLACE") {
      if (options.contentType) {
        headers["content-type"] = options.contentType;
      }
      if (options.metadata) {
        for (const mk of Object.keys(options.metadata)) {
          headers[`x-amz-meta-${mk.toLowerCase()}`] = options.metadata[mk];
        }
      }
    }

    const rsp = await this.sendRequest({
      method: "PUT",
      objectKey: dstKey,
      headers,
      abortSignal: options.abortSignal,
      isTransfer: false,
    });

    const respXml = rsp.text ?? textDecoder.decode(rsp.arrayBuffer);
    const copyErr = parseS3ErrorXml(respXml);
    if (copyErr.code) {
      throw new S3HttpError(
        `S3 CopyObject failed (${copyErr.code}): ${copyErr.message || respXml.slice(0, 200)}`,
        500,
        rsp.headers,
        copyErr.code,
        respXml
      );
    }

    const parsed = parseCopyObjectXml(respXml);
    const dateMs = rsp.headers["date"]
      ? Date.parse(rsp.headers["date"])
      : this.nowFn() + this.clockOffsetMs;
    const lastModified =
      parsed.lastModified ??
      new Date(Number.isNaN(dateMs) ? this.nowFn() : dateMs);

    return {
      status: rsp.status,
      etag: parsed.etag ?? rsp.headers["etag"],
      lastModified,
    };
  }

  async putObject(
    key: string,
    body: ArrayBuffer,
    options: S3PutObjectOptions = {}
  ): Promise<S3PutObjectResult> {
    const headers: Record<string, string> = {};
    if (options.contentType) {
      headers["content-type"] = options.contentType;
    }
    if (options.metadata) {
      for (const mk of Object.keys(options.metadata)) {
        headers[`x-amz-meta-${mk.toLowerCase()}`] = options.metadata[mk];
      }
    }
    if (options.ifMatch) {
      headers["if-match"] = options.ifMatch;
    }
    if (options.ifNoneMatch) {
      headers["if-none-match"] = options.ifNoneMatch;
    }

    const rsp = await this.sendRequest({
      method: "PUT",
      objectKey: key,
      headers,
      body,
      abortSignal: options.abortSignal,
      isTransfer: true,
    });

    const dateMs = rsp.headers["date"]
      ? Date.parse(rsp.headers["date"])
      : this.nowFn() + this.clockOffsetMs;

    return {
      status: rsp.status,
      etag: rsp.headers["etag"],
      dateMs: Number.isNaN(dateMs) ? this.nowFn() : dateMs,
    };
  }

  async multipartUpload(
    key: string,
    body: ArrayBuffer,
    options: S3PutObjectOptions & {
      partSize?: number;
      concurrency?: number;
    } = {}
  ): Promise<S3PutObjectResult> {
    const partSize = Math.max(
      MULTIPART_THRESHOLD_BYTES,
      options.partSize ?? MULTIPART_THRESHOLD_BYTES
    );
    const concurrency = Math.max(1, options.concurrency ?? 5);

    const initHeaders: Record<string, string> = {};
    if (options.contentType) {
      initHeaders["content-type"] = options.contentType;
    }
    if (options.metadata) {
      for (const mk of Object.keys(options.metadata)) {
        initHeaders[`x-amz-meta-${mk.toLowerCase()}`] = options.metadata[mk];
      }
    }

    const initRsp = await this.sendRequest({
      method: "POST",
      objectKey: key,
      query: { uploads: "" },
      headers: initHeaders,
      abortSignal: options.abortSignal,
      isTransfer: false,
    });
    const initXml = initRsp.text ?? textDecoder.decode(initRsp.arrayBuffer);
    const uploadId = parseInitiateMultipartUploadXml(initXml);

    const totalSize = body.byteLength;
    const partCount = Math.ceil(totalSize / partSize);
    const uploadedParts: { partNumber: number; etag: string }[] = new Array(
      partCount
    );

    try {
      const queue = new PQueue({ concurrency });
      const tasks: Promise<void>[] = [];

      for (let i = 0; i < partCount; i++) {
        const partNumber = i + 1;
        const start = i * partSize;
        const end = Math.min(totalSize, start + partSize);
        const chunk = body.slice(start, end);

        tasks.push(
          queue.add(async () => {
            const partRsp = await this.sendRequest({
              method: "PUT",
              objectKey: key,
              query: {
                partNumber: `${partNumber}`,
                uploadId,
              },
              body: chunk,
              abortSignal: options.abortSignal,
              isTransfer: true,
            });
            const partEtag = partRsp.headers["etag"];
            if (!partEtag) {
              throw Error(
                `S3 UploadPart ${partNumber} missing ETag response header`
              );
            }
            uploadedParts[i] = { partNumber, etag: partEtag };
          })
        );
      }

      await Promise.all(tasks);

      const completeXml =
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<CompleteMultipartUpload>` +
        uploadedParts
          .map(
            (p) =>
              `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`
          )
          .join("") +
        `</CompleteMultipartUpload>`;

      const completeHeaders: Record<string, string> = {
        "content-type": "application/xml",
      };
      if (options.ifMatch) {
        completeHeaders["if-match"] = options.ifMatch;
      }
      if (options.ifNoneMatch) {
        completeHeaders["if-none-match"] = options.ifNoneMatch;
      }

      const completeRsp = await this.sendRequest({
        method: "POST",
        objectKey: key,
        query: { uploadId },
        headers: completeHeaders,
        body: completeXml,
        abortSignal: options.abortSignal,
        isTransfer: false,
      });

      const respXml =
        completeRsp.text ?? textDecoder.decode(completeRsp.arrayBuffer);
      // S3 may return HTTP 200 with an XML <Error> body when multipart assembly fails.
      const completeErr = parseS3ErrorXml(respXml);
      if (completeErr.code) {
        throw new S3HttpError(
          `S3 CompleteMultipartUpload failed (${completeErr.code}): ${completeErr.message || respXml.slice(0, 200)}`,
          500,
          completeRsp.headers,
          completeErr.code,
          respXml
        );
      }
      const parsed = parseCompleteMultipartUploadXml(respXml);
      const dateMs = completeRsp.headers["date"]
        ? Date.parse(completeRsp.headers["date"])
        : this.nowFn() + this.clockOffsetMs;

      return {
        status: completeRsp.status,
        etag: parsed.etag ?? completeRsp.headers["etag"],
        dateMs: Number.isNaN(dateMs) ? this.nowFn() : dateMs,
      };
    } catch (err) {
      // Best-effort abort to avoid orphaned multipart uploads costing storage
      try {
        await this.sendRequest({
          method: "DELETE",
          objectKey: key,
          query: { uploadId },
          isTransfer: false,
        });
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }

  async deleteObject(
    key: string,
    abortSignal?: AbortSignal
  ): Promise<{ status: number }> {
    const rsp = await this.sendRequest({
      method: "DELETE",
      objectKey: key,
      abortSignal,
      isTransfer: false,
    });
    return { status: rsp.status };
  }

  async deleteObjects(
    keys: string[],
    abortSignal?: AbortSignal
  ): Promise<S3DeleteObjectsResult> {
    if (keys.length === 0) {
      return { deleted: [], errors: [] };
    }

    const allDeleted: string[] = [];
    const allErrors: S3DeleteObjectsErrorItem[] = [];
    const BATCH_LIMIT = 1000;

    for (let offset = 0; offset < keys.length; offset += BATCH_LIMIT) {
      const batch = keys.slice(offset, offset + BATCH_LIMIT);
      const xmlBody =
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
        `<Quiet>false</Quiet>` +
        batch
          .map((k) => `<Object><Key>${escapeXml(k)}</Key></Object>`)
          .join("") +
        `</Delete>`;

      const headers: Record<string, string> = {
        "content-type": "application/xml",
      };
      if (this.preset.requireContentMd5OnDeleteObjects) {
        headers["content-md5"] = md5Base64(xmlBody);
      }

      const rsp = await this.sendRequest({
        method: "POST",
        objectKey: "",
        query: { delete: "" },
        headers,
        body: xmlBody,
        abortSignal,
        isTransfer: false,
      });

      const respXml = rsp.text ?? textDecoder.decode(rsp.arrayBuffer);
      const parsed = parseDeleteObjectsXml(respXml);
      allDeleted.push(...parsed.deleted);
      allErrors.push(...parsed.errors);
    }

    return {
      deleted: allDeleted,
      errors: allErrors,
    };
  }
}
