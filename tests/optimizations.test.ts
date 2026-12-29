import { strict as assert } from "assert";
import { codeVerifier2CodeChallenge } from "../pro/src/oauth2";
import { checkIsSkipItemOrNotByName } from "../pro/src/sync";
import type { Entity } from "../src/baseTypes";
import { copyFile, copyFolder } from "../src/copyLogic";
import { FakeFs } from "../src/fsAll";
import {
  type InternalDBs,
  clearSyncTimeCache,
  getAllPrevSyncRecordsByVaultAndProfile,
  getLastFailedSyncTimeByVault,
  getLastSuccessSyncTimeByVault,
  upsertLastFailedSyncTimeByVault,
  upsertLastSuccessSyncTimeByVault,
} from "../src/localdb";
import {
  buildMicrosoftAuthCodeUrl,
  compileUnicodeRegex,
  createSingleFlight,
  delay,
  generatePkceCodes,
  roughSizeOfObject,
  walkBreadthFirst,
} from "../src/misc";

class StubFs extends FakeFs {
  kind = "stub";
  statCalls = 0;
  mkdirCalls = 0;
  writeCalls = 0;
  lastWrittenMtime?: number;
  content = new TextEncoder().encode("hello world").buffer;

  async walk(): Promise<Entity[]> {
    return [];
  }
  async walkPartial(): Promise<Entity[]> {
    return [];
  }
  async stat(key: string): Promise<Entity> {
    this.statCalls += 1;
    return {
      key,
      keyRaw: key,
      size: this.content.byteLength,
      sizeRaw: this.content.byteLength,
      mtimeCli: 1700000000000,
      mtimeSvr: 1700000000000,
    };
  }
  async mkdir(key: string, mtime?: number): Promise<Entity> {
    this.mkdirCalls += 1;
    return {
      key,
      keyRaw: key,
      size: 0,
      sizeRaw: 0,
      mtimeCli: mtime,
      mtimeSvr: mtime,
    };
  }
  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number
  ): Promise<Entity> {
    this.writeCalls += 1;
    this.lastWrittenMtime = mtime;
    return {
      key,
      keyRaw: key,
      size: content.byteLength,
      sizeRaw: content.byteLength,
      mtimeCli: mtime,
      mtimeSvr: mtime,
    };
  }
  async readFile(): Promise<ArrayBuffer> {
    return this.content;
  }
  async rename(): Promise<void> {}
  async rm(): Promise<void> {}
  async checkConnect(): Promise<boolean> {
    return true;
  }
  async getUserDisplayName(): Promise<string> {
    return "stub";
  }
  async revokeAuth(): Promise<any> {}
  allowEmptyFile(): boolean {
    return true;
  }
}

describe("Optimizations: roughSizeOfObject", () => {
  it("handles primitives, null, and circular references in linear time", () => {
    const a: any = { s: "abc", n: 42, b: true, nil: null };
    a.self = a;
    assert.equal(roughSizeOfObject(a), 6 + 8 + 4);

    const large: Record<string, any> = {};
    for (let i = 0; i < 5000; ++i) {
      large[`k_${i}`] = { key: `path/to/file_${i}.md`, size: i };
    }
    const start = performance.now();
    const bytes = roughSizeOfObject(large);
    const elapsed = performance.now() - start;
    assert.ok(bytes > 0);
    assert.ok(elapsed < 500, `expected < 500ms, got ${elapsed}ms`);
  });
});

describe("Optimizations: pre-compiled regexes in checkIsSkipItemOrNotByName", () => {
  it("matches identically with pre-compiled RegExp arrays", () => {
    const ignoreCompiled = [compileUnicodeRegex("^secret/")];
    const allowCompiled = [compileUnicodeRegex("\\.md$")];

    assert.equal(
      checkIsSkipItemOrNotByName(
        "notes/hello.md",
        false,
        false,
        false,
        ".obsidian",
        ignoreCompiled,
        allowCompiled
      ).finalIsIgnored,
      false
    );
    assert.equal(
      checkIsSkipItemOrNotByName(
        "secret/hello.md",
        false,
        false,
        false,
        ".obsidian",
        ignoreCompiled,
        allowCompiled
      ).finalIsIgnored,
      true
    );
    assert.equal(
      checkIsSkipItemOrNotByName(
        "notes/image.png",
        false,
        false,
        false,
        ".obsidian",
        ignoreCompiled,
        allowCompiled
      ).finalIsIgnored,
      true
    );
  });
});

describe("Optimizations: copyFile/copyFolder avoid redundant stat", () => {
  it("skips left.stat when statsLeftOverride is provided", async () => {
    const left = new StubFs();
    const right = new StubFs();
    const override: Entity = {
      key: "note.md",
      keyRaw: "note.md",
      size: undefined,
      sizeRaw: 11,
      mtimeCli: 1700000123000,
    };

    await copyFile("note.md", left, right, override);
    assert.equal(left.statCalls, 0);
    assert.equal(right.writeCalls, 1);
    assert.equal(right.lastWrittenMtime, 1700000123000);
    assert.equal(override.size, undefined);

    await copyFolder("dir/", left, right, {
      key: "dir/",
      keyRaw: "dir/",
      size: 0,
      sizeRaw: 0,
      mtimeCli: 1700000123000,
    });
    assert.equal(left.statCalls, 0);
    assert.equal(right.mkdirCalls, 1);

    await copyFile("note.md", left, right);
    assert.equal(left.statCalls, 1);
  });
});

describe("Optimizations: localdb prefix filter and sync time cache", () => {
  it("fetches only keys matching vault and profile prefix", async () => {
    let requestedKeys: string[] | undefined;
    const mockDb = {
      prevSyncRecordsTbl: {
        keys: async () => [
          "v1\tp1\ta.md",
          "v1\tp2\tb.md",
          "v2\tp1\tc.md",
          "v1\tp1\td.md",
        ],
        getItems: async (keys?: string[]) => {
          requestedKeys = keys;
          return {
            "v1\tp1\ta.md": { key: "a.md", keyRaw: "a.md", sizeRaw: 1 },
            "v1\tp1\td.md": { key: "d.md", keyRaw: "d.md", sizeRaw: 2 },
          };
        },
      },
    } as unknown as InternalDBs;

    const records = await getAllPrevSyncRecordsByVaultAndProfile(
      mockDb,
      "v1",
      "p1"
    );
    assert.deepEqual(requestedKeys, ["v1\tp1\ta.md", "v1\tp1\td.md"]);
    assert.equal(records.length, 2);
  });

  it("caches last success/failed sync timestamps in memory", async () => {
    clearSyncTimeCache();
    let getCount = 0;
    const store = new Map<string, number>();
    const mockDb = {
      simpleKVForMiscTbl: {
        getItem: async (k: string) => {
          getCount += 1;
          return store.get(k) ?? null;
        },
        setItem: async (k: string, v: number) => {
          store.set(k, v);
        },
      },
    } as unknown as InternalDBs;

    assert.equal(await getLastSuccessSyncTimeByVault(mockDb, "vaultA"), null);
    assert.equal(await getLastSuccessSyncTimeByVault(mockDb, "vaultA"), null);
    assert.equal(getCount, 1);

    await upsertLastSuccessSyncTimeByVault(mockDb, "vaultA", 12345);
    assert.equal(await getLastSuccessSyncTimeByVault(mockDb, "vaultA"), 12345);
    assert.equal(getCount, 1);

    await upsertLastFailedSyncTimeByVault(mockDb, "vaultA", 67890);
    assert.equal(await getLastFailedSyncTimeByVault(mockDb, "vaultA"), 67890);
    assert.equal(getCount, 1);
  });
});

describe("Optimizations: createSingleFlight", () => {
  it("deduplicates concurrent async calls and resets afterwards", async () => {
    const sf = createSingleFlight<string>();
    let calls = 0;
    const work = async () => {
      calls += 1;
      await delay(20);
      return `token-${calls}`;
    };

    const results = await Promise.all(
      Array.from({ length: 8 }, () => sf(work))
    );
    assert.equal(calls, 1);
    assert.deepEqual(
      results,
      Array.from({ length: 8 }, () => "token-1")
    );

    const next = await sf(work);
    assert.equal(calls, 2);
    assert.equal(next, "token-2");
  });

  it("resets after rejection so subsequent calls can retry", async () => {
    const sf = createSingleFlight<string>();
    let attempt = 0;
    await assert.rejects(
      Promise.all([
        sf(async () => {
          attempt += 1;
          await delay(10);
          throw new Error("boom");
        }),
        sf(async () => {
          attempt += 1;
          return "unused";
        }),
      ]),
      /boom/
    );
    assert.equal(attempt, 1);

    const ok = await sf(async () => "recovered");
    assert.equal(ok, "recovered");
  });
});

describe("Optimizations: native PKCE and Microsoft auth URL", () => {
  it("generates RFC 7636 S256 PKCE verifier/challenge and valid authorize URL", async () => {
    const { verifier, challenge } = await generatePkceCodes();
    assert.ok(verifier.length >= 43 && verifier.length <= 128);
    assert.ok(/^[A-Za-z0-9_-]+$/.test(verifier));
    assert.equal(challenge, await codeVerifier2CodeChallenge(verifier));

    const url = new URL(
      buildMicrosoftAuthCodeUrl(
        "client-123",
        "https://login.microsoftonline.com/consumers/",
        "obsidian://remotely-save",
        ["User.Read", "Files.ReadWrite.AppFolder", "offline_access"],
        challenge
      )
    );
    assert.equal(
      `${url.origin}${url.pathname}`,
      "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize"
    );
    assert.equal(url.searchParams.get("client_id"), "client-123");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(
      url.searchParams.get("redirect_uri"),
      "obsidian://remotely-save"
    );
    assert.equal(url.searchParams.get("code_challenge"), challenge);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(
      url.searchParams.get("scope"),
      "User.Read Files.ReadWrite.AppFolder offline_access"
    );
  });
});

describe("Optimizations: walkBreadthFirst", () => {
  it("traverses tree concurrently and respects maxDepth", async () => {
    const tree: Record<string, string[]> = {
      root: ["a", "b"],
      a: ["a1", "a2"],
      b: ["b1"],
      a1: ["a1x"],
    };

    const all = await walkBreadthFirst<string>(["root"], 3, async (item) => ({
      results: [item],
      nextItems: tree[item] ?? [],
    }));
    assert.deepEqual(all.sort(), ["a", "a1", "a1x", "a2", "b", "b1", "root"]);

    const shallow = await walkBreadthFirst<string>(
      ["root"],
      3,
      async (item) => ({
        results: [item],
        nextItems: tree[item] ?? [],
      }),
      1
    );
    assert.deepEqual(shallow.sort(), ["a", "b", "root"]);
  });
});
