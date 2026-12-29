import { strict as assert } from "assert";
import PQueue from "p-queue";
import { trackPQueueError } from "../src/misc";

describe("p-queue Electron renderer compatibility patch", () => {
  it("does not pass its EventTarget to node:events setMaxListeners", () => {
    const original = process.getBuiltinModule;
    let called = false;
    Object.defineProperty(process, "getBuiltinModule", {
      configurable: true,
      writable: true,
      value: (id: string) => {
        if (id === "node:events") {
          called = true;
          throw new TypeError(
            'The "eventTargets" argument must be an instance of EventEmitter or EventTarget.'
          );
        }
        return original.call(process, id);
      },
    });
    try {
      const queue = new PQueue({ concurrency: 1 });
      assert.ok(queue);
      assert.strictEqual(called, false);
    } finally {
      Object.defineProperty(process, "getBuiltinModule", {
        configurable: true,
        writable: true,
        value: original,
      });
    }
  });
});

describe("trackPQueueError", () => {
  it("captures the first queue error and stops queued tasks", async () => {
    const queue = new PQueue({ concurrency: 1 });
    const getQueueError = trackPQueueError(queue);
    const firstError = new Error("first");
    const secondError = new Error("second");
    let secondTaskRan = false;

    queue
      .add(async () => {
        throw firstError;
      })
      .catch(() => {});
    queue
      .add(async () => {
        secondTaskRan = true;
      })
      .catch(() => {});
    queue
      .add(async () => {
        throw secondError;
      })
      .catch(() => {});

    await queue.onIdle();

    assert.strictEqual(getQueueError(), firstError);
    assert.strictEqual(secondTaskRan, false);
    assert.strictEqual(queue.size, 0);
    assert.strictEqual(queue.pending, 0);
  });

  it("returns undefined when all queued tasks succeed", async () => {
    const queue = new PQueue({ concurrency: 1 });
    const getQueueError = trackPQueueError(queue);
    await queue.add(async () => "ok");
    await queue.onIdle();
    assert.strictEqual(getQueueError(), undefined);
  });
});
