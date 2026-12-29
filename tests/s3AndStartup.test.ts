import { strict as assert } from "assert";
import { isRemoteEntityEqualPrevSync } from "../pro/src/sync";
import type { Entity, S3Config } from "../src/baseTypes";
import { DEFAULT_S3_CONFIG } from "../src/defaultConfigs";
import { CipherRclone } from "../src/encryptRClone";
import { FakeFsS3 } from "../src/fsS3";
import { I18n } from "../src/i18n";
import {
  clearSyncTimeCache,
  createLazyInternalDBs,
  getLastSuccessSyncTimeByVault,
  type InternalDBs,
  upsertLastSuccessSyncTimeByVault,
} from "../src/localdb";
import { lookupContentType } from "../src/mimeTypes";
import { compileUnicodeRegex, normalizeEtag } from "../src/misc";
import {
  buildCanonicalQueryString,
  buildS3Target,
  detectS3ProviderPreset,
  encodeS3UriPath,
  encodeSigV4Component,
  MULTIPART_THRESHOLD_BYTES,
  md5Base64,
  NativeS3Client,
  parseDeleteObjectsXml,
  parseListObjectsV2Xml,
  S3HttpError,
  type S3TransportRequest,
  type S3TransportResponse,
} from "../src/s3Client";

const textEncoder = new TextEncoder();

function makeS3Config(overrides: Partial<S3Config> = {}): S3Config {
  return {
    ...DEFAULT_S3_CONFIG,
    s3Endpoint: "https://s3.us-east-1.amazonaws.com",
    s3Region: "us-east-1",
    s3AccessKeyID: "AKIAIOSFODNN7EXAMPLE",
    s3SecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    s3BucketName: "my-vault-bucket",
    forcePathStyle: false,
    remotePrefix: "",
    useAccurateMTime: false,
    generateFolderObject: false,
    partsConcurrency: 4,
    ...overrides,
  };
}

function xmlResponse(
  xml: string,
  status = 200,
  headers: Record<string, string> = {}
): S3TransportResponse {
  const bytes = textEncoder.encode(xml);
  return {
    status,
    headers: {
      "content-type": "application/xml",
      date: "Tue, 29 Dec 2026 01:00:00 GMT",
      ...headers,
    },
    arrayBuffer: bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    ),
    text: xml,
  };
}

describe("Phase 2 Startup: I18n, RegExp, Lazy DB, Elastic Workers (S3/S4/S5)", () => {
  it("I18n resolves basic and pro keys lazily across en/zh_cn/zh_tw", async () => {
    let saved = "";
    const i18n = new I18n("zh_cn", async (lang) => {
      saved = lang;
    });
    assert.strictEqual(i18n._resolveLang(), "zh_cn");
    const zhText = i18n.t("settings_s3");
    assert.ok(zhText.length > 0 && zhText !== "settings_s3");

    await i18n.changeTo("en");
    assert.strictEqual(saved, "en");
    assert.strictEqual(i18n._resolveLang(), "en");
    const enText = i18n.t("settings_s3");
    assert.ok(enText.length > 0 && enText !== "settings_s3");
  });

  it("compileUnicodeRegex supports Unicode properties and legacy redundant escapes", () => {
    const unicodeRe = compileUnicodeRegex("^\\p{Script=Han}+\\.md$");
    assert.strictEqual(unicodeRe.test("笔记.md"), true);
    assert.strictEqual(unicodeRe.test("note.md"), false);

    // Redundant escape `\_` fails strict /u mode, should fall back cleanly
    const legacyRe = compileUnicodeRegex("^foo\\_bar\\.md$");
    assert.strictEqual(legacyRe.test("foo_bar.md"), true);
  });

  it("createLazyInternalDBs defines lazy getters rather than eager instances", () => {
    const db = createLazyInternalDBs();
    const desc = Object.getOwnPropertyDescriptor(db, "fileHistoryTbl");
    assert.ok(desc !== undefined);
    assert.strictEqual(typeof desc!.get, "function");
    assert.strictEqual("value" in desc!, false);
  });

  it("CipherRclone spawns 0 workers eagerly, scales elastically, and terminates cleanly", async () => {
    let spawned = 0;
    let terminated = 0;

    const fakeWorkerFactory = () => {
      spawned += 1;
      return {
        postMessage(msg: any, transfer?: any[]) {
          const port: MessagePort = transfer![0];
          if (msg.action === "prepare") {
            port.postMessage({ status: "ok" });
          } else if (msg.action === "encryptName") {
            port.postMessage({
              status: "ok",
              outputName: `enc:${msg.inputName}`,
            });
          } else if (msg.action === "encryptNames") {
            port.postMessage({
              status: "ok",
              outputNames: msg.inputNames.map((n: string) => `enc:${n}`),
            });
          }
          port.close();
        },
        terminate() {
          terminated += 1;
        },
      } as unknown as Worker;
    };

    const cipher = new CipherRclone("test-password", 5, fakeWorkerFactory);
    // 0 workers on construction
    assert.strictEqual(spawned, 0);
    assert.strictEqual(cipher.workers.length, 0);

    // Single name uses only 1 worker
    const one = await cipher.encryptNameByCallingWorker("a.md");
    assert.strictEqual(one, "enc:a.md");
    assert.strictEqual(spawned, 1);

    // Small batch (<= 10) still stays at 1 worker
    const small = await cipher.encryptNamesByCallingWorker([
      "1.md",
      "2.md",
      "3.md",
    ]);
    assert.deepStrictEqual(small, ["enc:1.md", "enc:2.md", "enc:3.md"]);
    assert.strictEqual(spawned, 1);

    // Larger batch (35 names) scales up to 4 workers (ceil(35/10)=4 <= 5)
    const many = Array.from({ length: 35 }, (_, i) => `f${i}.md`);
    const manyEnc = await cipher.encryptNamesByCallingWorker(many);
    assert.strictEqual(manyEnc.length, 35);
    assert.strictEqual(manyEnc[34], "enc:f34.md");
    assert.strictEqual(spawned, 4);

    // closeResources terminates all spawned workers
    cipher.closeResources();
    assert.strictEqual(terminated, 4);
    assert.strictEqual(cipher.workers.length, 0);
  });
});

describe("Phase 2 S3 Core: SigV4, MIME, XML, Presets (S2/S10)", () => {
  it("encodes SigV4 URI paths with Unicode and RFC 3986 reserved chars", () => {
    assert.strictEqual(
      encodeSigV4Component("a!b'c(d)e*f "),
      "a%21b%27c%28d%29e%2Af%20"
    );
    assert.strictEqual(
      encodeS3UriPath("日记/2026 (测试)!.md"),
      "/%E6%97%A5%E8%AE%B0/2026%20%28%E6%B5%8B%E8%AF%95%29%21.md"
    );
    assert.strictEqual(
      buildCanonicalQueryString({
        prefix: "a/b",
        "list-type": "2",
        delete: "",
      }),
      "delete=&list-type=2&prefix=a%2Fb"
    );
  });

  it("computes RFC 1321 MD5 base64 accurately for DeleteObjects", () => {
    assert.strictEqual(md5Base64(""), "1B2M2Y8AsgTpgAmY7PhCfg==");
    assert.strictEqual(md5Base64("hello"), "XUFAKrxLKna5cZ2REBfFkg==");
  });

  it("builds virtual-host, path-style, and reverseProxyNoSignUrl targets accurately", async () => {
    const vhost = buildS3Target(
      makeS3Config({ forcePathStyle: false }),
      "notes/hello.md",
      { "list-type": "2" }
    );
    assert.strictEqual(
      vhost.signingHost,
      "my-vault-bucket.s3.us-east-1.amazonaws.com"
    );
    assert.strictEqual(
      vhost.requestUrl,
      "https://my-vault-bucket.s3.us-east-1.amazonaws.com/notes/hello.md?list-type=2"
    );

    const pathStyle = buildS3Target(
      makeS3Config({
        s3Endpoint: "http://127.0.0.1:9000",
        forcePathStyle: true,
      }),
      "notes/hello.md"
    );
    assert.strictEqual(pathStyle.signingHost, "127.0.0.1:9000");
    assert.strictEqual(
      pathStyle.requestUrl,
      "http://127.0.0.1:9000/my-vault-bucket/notes/hello.md"
    );

    // Reverse proxy must sign against real S3 host while sending request to proxy host
    const proxyClient = new NativeS3Client(
      makeS3Config({
        forcePathStyle: false,
        reverseProxyNoSignUrl: "cdn.example.com",
      })
    );
    const signed = await proxyClient.signRequest({
      method: "GET",
      objectKey: "中文/a (1).md",
      nowMs: Date.UTC(2026, 0, 1, 0, 0, 0),
    });
    assert.ok(signed.url.startsWith("https://cdn.example.com/"));
    assert.ok(
      signed.canonicalRequest.includes(
        "host:my-vault-bucket.s3.us-east-1.amazonaws.com\n"
      )
    );
    assert.ok(signed.authorization.startsWith("AWS4-HMAC-SHA256 Credential="));
    assert.strictEqual(signed.headers["host"], undefined);
  });

  it("parses ListObjectsV2 and DeleteObjects XML with escaped characters", () => {
    const listXml = `<?xml version="1.0" encoding="UTF-8"?>
      <ListBucketResult>
        <IsTruncated>true</IsTruncated>
        <NextContinuationToken>tok+123</NextContinuationToken>
        <Contents>
          <Key>folder/a &amp; b.md</Key>
          <LastModified>2026-12-29T00:00:00.000Z</LastModified>
          <ETag>&quot;abc123&quot;</ETag>
          <Size>42</Size>
        </Contents>
      </ListBucketResult>`;
    const parsed = parseListObjectsV2Xml(listXml);
    assert.strictEqual(parsed.isTruncated, true);
    assert.strictEqual(parsed.nextContinuationToken, "tok+123");
    assert.strictEqual(parsed.contents.length, 1);
    assert.strictEqual(parsed.contents[0].key, "folder/a & b.md");
    assert.strictEqual(parsed.contents[0].etag, '"abc123"');
    assert.strictEqual(parsed.contents[0].size, 42);

    const delXml = `<DeleteResult>
      <Deleted><Key>a.md</Key></Deleted>
      <Error><Key>b.md</Key><Code>AccessDenied</Code><Message>Denied</Message></Error>
    </DeleteResult>`;
    const delParsed = parseDeleteObjectsXml(delXml);
    assert.deepStrictEqual(delParsed.deleted, ["a.md"]);
    assert.strictEqual(delParsed.errors.length, 1);
    assert.strictEqual(delParsed.errors[0].key, "b.md");
    assert.strictEqual(delParsed.errors[0].code, "AccessDenied");
  });

  it("maps file extensions to MIME types without mime-db and detects S3 presets", () => {
    assert.strictEqual(
      lookupContentType("notes/test.md"),
      "text/markdown; charset=utf-8"
    );
    assert.strictEqual(lookupContentType("img/pic.PNG"), "image/png");
    assert.strictEqual(
      lookupContentType("bin/noext"),
      "application/octet-stream"
    );

    assert.strictEqual(
      detectS3ProviderPreset("https://abc.r2.cloudflarestorage.com").id,
      "cloudflare-r2"
    );
    assert.strictEqual(
      detectS3ProviderPreset("https://oss-cn-hangzhou.aliyuncs.com").id,
      "aliyun-oss"
    );
    assert.strictEqual(
      detectS3ProviderPreset("https://cos.ap-guangzhou.myqcloud.com").id,
      "tencent-cos"
    );
    assert.strictEqual(
      detectS3ProviderPreset("https://s3.us-west-004.backblazeb2.com").id,
      "backblaze-b2"
    );
    assert.strictEqual(
      detectS3ProviderPreset("http://127.0.0.1:9000").id,
      "minio"
    );
  });
});

describe("Phase 2 S3 Performance & Reliability (S6/S7/S8/S9/S10)", () => {
  it("S6: uploads <5MiB with single PUT and >=5MiB with Multipart, zero post-upload HeadObject", async () => {
    const calls: { method: string; url: string }[] = [];
    const transport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      calls.push({ method: req.method, url: req.url });
      if (req.method === "PUT" && !req.url.includes("uploadId=")) {
        return {
          status: 200,
          headers: {
            etag: '"small-etag"',
            date: "Tue, 29 Dec 2026 01:02:03 GMT",
          },
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "POST" && req.url.includes("uploads=")) {
        return xmlResponse(
          `<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>`
        );
      }
      if (req.method === "PUT" && req.url.includes("partNumber=")) {
        const partNum = new URL(req.url).searchParams.get("partNumber");
        return {
          status: 200,
          headers: { etag: `"part-${partNum}"` },
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "POST" && req.url.includes("uploadId=up-1")) {
        return xmlResponse(
          `<CompleteMultipartUploadResult><ETag>"multi-etag-2"</ETag></CompleteMultipartUploadResult>`
        );
      }
      throw new Error(`Unexpected call: ${req.method} ${req.url}`);
    };

    const fs = new FakeFsS3(makeS3Config(), { transport });

    // Small file: exactly 1 PUT, 0 HEAD
    const smallBuf = textEncoder.encode("hello world").buffer;
    const smallEntity = await fs.writeFile(
      "note.md",
      smallBuf,
      1700000000000,
      1700000000000
    );
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].method, "PUT");
    assert.strictEqual(smallEntity.etag, '"small-etag"');
    assert.strictEqual(smallEntity.size, 11);

    // Large file (6 MiB): POST ?uploads -> 2x PUT part -> POST complete, 0 HEAD
    calls.length = 0;
    const bigBuf = new ArrayBuffer(MULTIPART_THRESHOLD_BYTES + 1024 * 1024);
    const bigEntity = await fs.writeFile(
      "big.bin",
      bigBuf,
      1700000000000,
      1700000000000
    );
    assert.strictEqual(calls.filter((c) => c.method === "HEAD").length, 0);
    assert.strictEqual(calls.length, 4);
    assert.strictEqual(bigEntity.etag, '"multi-etag-2"');
    assert.strictEqual(bigEntity.size, bigBuf.byteLength);
  });

  it("S7: merges walkPartial + walk first page and skips HeadObject on matching ETags", async () => {
    let listCalls = 0;
    const headKeys: string[] = [];

    const transport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      if (req.method === "GET" && req.url.includes("list-type=2")) {
        listCalls += 1;
        return xmlResponse(`
          <ListBucketResult>
            <IsTruncated>false</IsTruncated>
            <Contents>
              <Key>unchanged.md</Key>
              <LastModified>2026-12-29T00:00:00.000Z</LastModified>
              <ETag>"etag-same"</ETag>
              <Size>10</Size>
            </Contents>
            <Contents>
              <Key>changed.md</Key>
              <LastModified>2026-12-29T00:01:00.000Z</LastModified>
              <ETag>"etag-new"</ETag>
              <Size>20</Size>
            </Contents>
          </ListBucketResult>
        `);
      }
      if (req.method === "HEAD") {
        const key = decodeURIComponent(new URL(req.url).pathname.slice(1));
        headKeys.push(key);
        return {
          status: 200,
          headers: {
            "last-modified": "Tue, 29 Dec 2026 00:01:00 GMT",
            "content-length": "20",
            etag: '"etag-new"',
            "x-amz-meta-mtime": "1735430455",
          },
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const fs = new FakeFsS3(makeS3Config({ useAccurateMTime: true }), {
      transport,
    });
    fs.setPrevSyncHint([
      {
        key: "unchanged.md",
        keyRaw: "unchanged.md",
        sizeRaw: 10,
        etag: '"etag-same"',
        mtimeCli: 1700001234000,
      },
      {
        key: "changed.md",
        keyRaw: "changed.md",
        sizeRaw: 20,
        etag: '"etag-old"',
        mtimeCli: 1700000000000,
      },
    ]);

    // First walkPartial (like isPasswordOk)
    const partial = await fs.walkPartial();
    assert.strictEqual(partial.length, 2);
    assert.strictEqual(listCalls, 1);
    assert.strictEqual(headKeys.length, 0);

    // Subsequent walk reuses page 1 (still only 1 ListObjectsV2!) and only HEADs changed.md!
    const full = await fs.walk();
    assert.strictEqual(listCalls, 1);
    assert.deepStrictEqual(headKeys, ["changed.md"]);

    const unchanged = full.find((e) => e.key === "unchanged.md")!;
    const changed = full.find((e) => e.key === "changed.md")!;
    assert.strictEqual(unchanged.mtimeCli, 1700001234000);
    assert.strictEqual(changed.mtimeCli, 1735430455000);
  });

  it("S7b: walk rejects when HeadObject fails instead of deadlocking on a paused queue", async () => {
    let listCalls = 0;
    const transport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      if (req.method === "GET" && req.url.includes("list-type=2")) {
        listCalls += 1;
        const token = new URL(req.url).searchParams.get("continuation-token");
        if (token === "page-2") {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return xmlResponse(`
            <ListBucketResult>
              <IsTruncated>false</IsTruncated>
              <Contents>
                <Key>page2.md</Key>
                <LastModified>2026-12-29T00:02:00.000Z</LastModified>
                <ETag>"etag-page2"</ETag>
                <Size>10</Size>
              </Contents>
            </ListBucketResult>
          `);
        }
        return xmlResponse(`
          <ListBucketResult>
            <IsTruncated>true</IsTruncated>
            <NextContinuationToken>page-2</NextContinuationToken>
            <Contents>
              <Key>page1.md</Key>
              <LastModified>2026-12-29T00:01:00.000Z</LastModified>
              <ETag>"etag-page1"</ETag>
              <Size>10</Size>
            </Contents>
          </ListBucketResult>
        `);
      }
      if (req.method === "HEAD") {
        return {
          status: 500,
          headers: {
            date: "Tue, 29 Dec 2026 01:00:00 GMT",
            "content-length": "0",
          },
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const fs = new FakeFsS3(makeS3Config({ useAccurateMTime: true }), {
      transport,
      maxRetries: 0,
    });

    const outcome = await Promise.race([
      fs.walk().then(
        () => "resolved",
        (error) => error
      ),
      new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), 1500)
      ),
    ]);

    assert.notStrictEqual(outcome, "resolved");
    assert.notStrictEqual(outcome, "timeout");
    assert.ok(outcome instanceof Error);
    assert.ok(listCalls >= 1);
  });

  it("S8: rmBatch batches 1,500 keys into 2 POST ?delete requests and reports partial errors", async () => {
    const deleteBatches: number[] = [];
    const transport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      assert.strictEqual(req.method, "POST");
      assert.ok(req.url.includes("delete="));
      assert.ok(req.headers["content-md5"], "must include Content-MD5 header");
      const bodyStr = typeof req.body === "string" ? req.body : "";
      const keys = Array.from(bodyStr.matchAll(/<Key>(.*?)<\/Key>/g)).map(
        (m) => m[1]
      );
      deleteBatches.push(keys.length);
      const deletedXml = keys
        .filter((k) => k !== "file-10.md")
        .map((k) => `<Deleted><Key>${k}</Key></Deleted>`)
        .join("");
      const errorXml = keys.includes("file-10.md")
        ? `<Error><Key>file-10.md</Key><Code>AccessDenied</Code><Message>Forbidden</Message></Error>`
        : "";
      return xmlResponse(
        `<DeleteResult>${deletedXml}${errorXml}</DeleteResult>`
      );
    };

    const fs = new FakeFsS3(makeS3Config(), { transport });
    const keys = Array.from({ length: 1500 }, (_, i) => `file-${i}.md`);
    const result = await fs.rmBatch(keys);

    assert.deepStrictEqual(deleteBatches, [1000, 500]);
    assert.strictEqual(result.deleted.length, 1499);
    assert.strictEqual(result.errors.length, 1);
    assert.strictEqual(result.errors[0].key, "file-10.md");
  });

  it("S9: resets synthFoldersCache on repeated walk, detects ETag diff, and handles 412 conflict", async () => {
    let walkNum = 0;
    const transport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      if (req.method === "GET") {
        walkNum += 1;
        if (walkNum === 1) {
          return xmlResponse(`<ListBucketResult><IsTruncated>false</IsTruncated>
            <Contents><Key>olddir/a.md</Key><LastModified>2026-12-29T00:00:00.000Z</LastModified><ETag>"e1"</ETag><Size>5</Size></Contents>
          </ListBucketResult>`);
        }
        return xmlResponse(`<ListBucketResult><IsTruncated>false</IsTruncated>
          <Contents><Key>newdir/b.md</Key><LastModified>2026-12-29T00:01:00.000Z</LastModified><ETag>"e2"</ETag><Size>5</Size></Contents>
        </ListBucketResult>`);
      }
      if (req.method === "PUT") {
        assert.strictEqual(req.headers["if-match"], '"stale-etag"');
        return xmlResponse(
          `<Error><Code>PreconditionFailed</Code><Message>ETag mismatch</Message></Error>`,
          412
        );
      }
      throw new Error(`Unexpected: ${req.method}`);
    };

    const fs = new FakeFsS3(makeS3Config(), { transport });
    const w1 = await fs.walk();
    assert.ok(w1.some((e) => e.key === "olddir/"));

    const w2 = await fs.walk();
    assert.strictEqual(
      w2.some((e) => e.key === "olddir/"),
      false,
      "stale synthesized folder must not persist across walks"
    );
    assert.ok(w2.some((e) => e.key === "newdir/"));

    // ETag change detection even when mtimeSvr and sizeEnc match
    const prev: Entity = {
      key: "note.md",
      keyRaw: "note.md",
      mtimeSvr: 1700000000000,
      sizeRaw: 100,
      sizeEnc: 100,
      etag: '"etag-v1"',
    };
    const remoteChanged: Entity = {
      key: "note.md",
      keyRaw: "note.md",
      mtimeSvr: 1700000000000,
      sizeRaw: 100,
      sizeEnc: 100,
      etag: '"etag-v2"',
    };
    assert.strictEqual(isRemoteEntityEqualPrevSync(prev, remoteChanged), false);

    // Conditional PUT returning 412 throws typed S3HttpError(412)
    let caught: unknown;
    try {
      await fs.writeFile(
        "note.md",
        textEncoder.encode("data").buffer,
        1700000000000,
        1700000000000,
        { ifMatch: '"stale-etag"' }
      );
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof S3HttpError);
    assert.strictEqual((caught as S3HttpError).status, 412);
  });

  it("S10: retries 429/503, auto-calibrates clock skew, enforces timeout, and uses MaxKeys=1 on checkConnect", async () => {
    // 1. Retry on 429 + 503 then succeed
    let attempts = 0;
    const retryTransport = async (): Promise<S3TransportResponse> => {
      attempts += 1;
      if (attempts === 1) {
        return xmlResponse("<Error><Code>SlowDown</Code></Error>", 429, {
          "retry-after": "0",
        });
      }
      if (attempts === 2) {
        return xmlResponse(
          "<Error><Code>ServiceUnavailable</Code></Error>",
          503
        );
      }
      return xmlResponse(
        "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"
      );
    };
    const clientRetry = new NativeS3Client(makeS3Config(), {
      transport: retryTransport,
      retryBaseMs: 5,
      retryMaxMs: 20,
      random: () => 0.5,
    });
    const listRes = await clientRetry.listObjectsV2({ maxKeys: 1 });
    assert.strictEqual(listRes.status, 200);
    assert.strictEqual(attempts, 3);

    // 2. Clock skew auto-calibration on 403 RequestTimeTooSkewed
    let skewAttempts = 0;
    const skewDates: string[] = [];
    const serverTimeMs = Date.UTC(2026, 11, 29, 12, 0, 0);
    const localWrongTimeMs = serverTimeMs - 20 * 60 * 1000; // 20 min behind
    const skewTransport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      skewAttempts += 1;
      skewDates.push(req.headers["x-amz-date"]);
      if (skewAttempts === 1) {
        return xmlResponse(
          "<Error><Code>RequestTimeTooSkewed</Code><Message>Skewed</Message></Error>",
          403,
          { date: new Date(serverTimeMs).toUTCString() }
        );
      }
      return xmlResponse(
        "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
        200,
        { date: new Date(serverTimeMs).toUTCString() }
      );
    };
    const clientSkew = new NativeS3Client(makeS3Config(), {
      transport: skewTransport,
      now: () => localWrongTimeMs,
    });
    const skewRes = await clientSkew.listObjectsV2({ maxKeys: 1 });
    assert.strictEqual(skewRes.status, 200);
    assert.strictEqual(skewAttempts, 2);
    assert.strictEqual(clientSkew.clockOffsetMs, 20 * 60 * 1000);
    assert.notStrictEqual(skewDates[0], skewDates[1]);
    assert.strictEqual(skewDates[1], "20261229T120000Z");

    // 3. Timeout enforcement
    const slowTransport = () =>
      new Promise<S3TransportResponse>(() => {
        // intentionally never resolves
      });
    const clientTimeout = new NativeS3Client(makeS3Config(), {
      transport: slowTransport,
      metadataTimeoutMs: 30,
      maxRetries: 0,
    });
    let timeoutErr: unknown;
    try {
      await clientTimeout.headObject("x.md");
    } catch (e) {
      timeoutErr = e;
    }
    assert.ok(timeoutErr instanceof Error);
    assert.strictEqual((timeoutErr as Error).name, "TimeoutError");

    // 4. checkConnect sends max-keys=1
    let checkUrl = "";
    const fsCheck = new FakeFsS3(makeS3Config(), {
      transport: async (req) => {
        checkUrl = req.url;
        return xmlResponse(
          "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"
        );
      },
    });
    fsCheck.checkConnectCommonOps = async () => true;
    const ok = await fsCheck.checkConnect();
    assert.strictEqual(ok, true);
    assert.ok(
      checkUrl.includes("max-keys=1"),
      `expected max-keys=1 in ${checkUrl}`
    );
  });
});

describe("Review Regression Fixes (Items 1-9)", () => {
  it("Item 2: CompleteMultipartUpload HTTP 200 <Error> XML throws and aborts upload", async () => {
    let aborted = false;
    const transport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      if (req.method === "POST" && req.url.includes("uploads=")) {
        return xmlResponse(
          `<InitiateMultipartUploadResult><UploadId>up-err</UploadId></InitiateMultipartUploadResult>`
        );
      }
      if (req.method === "PUT" && req.url.includes("partNumber=")) {
        return {
          status: 200,
          headers: { etag: '"part-etag"' },
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (req.method === "POST" && req.url.includes("uploadId=up-err")) {
        return xmlResponse(
          `<Error><Code>InternalError</Code><Message>Assembly failed</Message></Error>`,
          200
        );
      }
      if (req.method === "DELETE" && req.url.includes("uploadId=up-err")) {
        aborted = true;
        return { status: 204, headers: {}, arrayBuffer: new ArrayBuffer(0) };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const fs = new FakeFsS3(makeS3Config(), { transport, maxRetries: 0 });
    const bigBuf = new ArrayBuffer(MULTIPART_THRESHOLD_BYTES + 1024);
    let caught: unknown;
    try {
      await fs.writeFile("big.bin", bigBuf, 1700000000000, 1700000000000);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof S3HttpError);
    assert.strictEqual((caught as S3HttpError).code, "InternalError");
    assert.strictEqual(aborted, true, "must abort failed multipart upload");
  });

  it("Item 4: CipherRclone rolls back concurrent worker init failures without index drift", async () => {
    let count = 0;
    let terminatedCount = 0;
    const factory = () => {
      const id = ++count;
      return {
        postMessage(msg: any, transfer?: any[]) {
          const port: MessagePort = transfer![0];
          if (msg.action === "prepare") {
            // Workers 1 and 2 fail out of order; worker 3 succeeds
            const delayMs = id === 1 ? 20 : id === 2 ? 5 : 10;
            setTimeout(() => {
              port.postMessage({ status: id <= 2 ? "error" : "ok" });
              port.close();
            }, delayMs);
          }
        },
        terminate() {
          terminatedCount += 1;
        },
      } as unknown as Worker;
    };

    const cipher = new CipherRclone("pw", 3, factory);
    await assert.rejects(cipher.ensureWorkers(3));
    assert.strictEqual(terminatedCount, 2);
    assert.strictEqual(cipher.workers.length, 1);
    cipher.closeResources();
    assert.strictEqual(terminatedCount, 3);
  });

  it("Item 5: rmBatch skips synthetic folders but deletes non-cached real S3 folder objects", async () => {
    const deletedOnRemote: string[] = [];
    const transport = async (
      req: S3TransportRequest
    ): Promise<S3TransportResponse> => {
      if (req.method === "POST" && req.url.includes("delete=")) {
        const bodyStr = typeof req.body === "string" ? req.body : "";
        const keys = Array.from(bodyStr.matchAll(/<Key>(.*?)<\/Key>/g)).map(
          (m) => m[1]
        );
        deletedOnRemote.push(...keys);
        return xmlResponse(
          `<DeleteResult>${keys.map((k) => `<Deleted><Key>${k}</Key></Deleted>`).join("")}</DeleteResult>`
        );
      }
      throw new Error(`Unexpected: ${req.method} ${req.url}`);
    };

    const fs = new FakeFsS3(makeS3Config({ generateFolderObject: false }), {
      transport,
    });
    // Mark synth/ as a synthetic folder; legacy-real/ is NOT in synthFoldersCache
    await fs.mkdir("synth/");
    const res = await fs.rmBatch(["synth/", "legacy-real/", "a.md"]);
    assert.deepStrictEqual(deletedOnRemote, ["legacy-real/", "a.md"]);
    assert.strictEqual(res.errors.length, 0);
    assert.strictEqual(res.deleted.length, 3);
  });

  it("Item 7 & 8 & 9: localdb sync-time cache is per-db, enableConditionalPut defaults false, normalizeEtag works", async () => {
    const makeMockDb = (initialVal: number | null) => {
      const store = new Map<string, number>();
      if (initialVal !== null) {
        store.set("v1-lastSuccessSyncMillis", initialVal);
      }
      return {
        simpleKVForMiscTbl: {
          getItem: async (k: string) => store.get(k) ?? null,
          setItem: async (k: string, v: number) => {
            store.set(k, v);
          },
        },
      } as unknown as InternalDBs;
    };

    const db1 = makeMockDb(1000);
    const db2 = makeMockDb(2000);
    await upsertLastSuccessSyncTimeByVault(db1, "v1", 9999);
    assert.strictEqual(await getLastSuccessSyncTimeByVault(db1, "v1"), 9999);
    // Separate InternalDBs instance must not observe db1's cached value
    assert.strictEqual(await getLastSuccessSyncTimeByVault(db2, "v1"), 2000);
    clearSyncTimeCache(db1);

    assert.strictEqual(DEFAULT_S3_CONFIG.enableConditionalPut, false);
    assert.strictEqual(normalizeEtag('W/"abc123"'), "abc123");
    assert.strictEqual(normalizeEtag(' "def" '), "def");
  });
});
