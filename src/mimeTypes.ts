import { DEFAULT_CONTENT_TYPE } from "./baseTypes";

const EXT_TO_CONTENT_TYPE: Record<string, string> = {
  // Notes, text & structured data
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  canvas: "application/json; charset=utf-8",
  json: "application/json; charset=utf-8",
  jsonl: "application/json; charset=utf-8",
  excalidraw: "application/json; charset=utf-8",
  yaml: "text/yaml; charset=utf-8",
  yml: "text/yaml; charset=utf-8",
  toml: "application/toml; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  scss: "text/x-scss; charset=utf-8",
  js: "application/javascript; charset=utf-8",
  mjs: "application/javascript; charset=utf-8",
  cjs: "application/javascript; charset=utf-8",
  ts: "text/typescript; charset=utf-8",
  tsx: "text/typescript; charset=utf-8",
  jsx: "text/jsx; charset=utf-8",
  py: "text/x-python; charset=utf-8",
  sh: "application/x-sh; charset=utf-8",
  sql: "application/sql; charset=utf-8",
  ini: "text/plain; charset=utf-8",
  conf: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  tex: "application/x-tex; charset=utf-8",
  bib: "application/x-bibtex; charset=utf-8",
  org: "text/org; charset=utf-8",
  rst: "text/x-rst; charset=utf-8",
  rtf: "application/rtf",
  ics: "text/calendar; charset=utf-8",
  vcf: "text/vcard; charset=utf-8",

  // Images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  psd: "image/vnd.adobe.photoshop",

  // Audio & Video
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  aac: "audio/aac",
  opus: "audio/opus",
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",

  // Documents & Archives
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  epub: "application/epub+zip",
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
  "7z": "application/x-7z-compressed",
  rar: "application/vnd.rar",
  bz2: "application/x-bzip2",
  xz: "application/x-xz",
  wasm: "application/wasm",

  // Fonts
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",
};

/**
 * Lightweight extension-based Content-Type lookup replacing the 137 KB mime-db package.
 */
export function lookupContentType(
  filePath: string,
  fallback = DEFAULT_CONTENT_TYPE
): string {
  if (!filePath || filePath.endsWith("/")) {
    return fallback;
  }
  const slashIdx = filePath.lastIndexOf("/");
  const baseName = slashIdx >= 0 ? filePath.slice(slashIdx + 1) : filePath;
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === baseName.length - 1) {
    return fallback;
  }
  const ext = baseName.slice(dotIdx + 1).toLowerCase();
  return EXT_TO_CONTENT_TYPE[ext] ?? fallback;
}
