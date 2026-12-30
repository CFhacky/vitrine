import assert from "node:assert/strict";
import test from "node:test";
import { createChapterWorker, recognizeInWorker } from "./ocr-worker.ts";

const actions = ["load", "loadLanguage", "initialize", "setParameters", "recognize"];
const input = {
  code: "eng",
  corePath: "/local.js",
  langPath: "/model#local",
  gzip: true,
  image: new Uint8Array([1]),
};

test("cancel a deferred OCR job at each stage without waiting for a worker reply", async () => {
  for (const phase of actions) {
    const controller = new AbortController();
    const sent: string[] = [];
    let terminated = 0;
    const worker = {
      postMessage({ action, jobId }: { action: string; jobId: string }) {
        sent.push(action);
        if (action === phase) return controller.abort();
        worker.onmessage?.({ data: { action, jobId, status: "resolve" } });
      },
      onmessage: null as null | ((event: unknown) => void),
      terminate() {
        terminated++;
      },
    };
    const task = recognizeInWorker(
      worker as unknown as Worker,
      input,
      controller.signal,
      assert.fail,
    );
    await assert.rejects(task, { name: "AbortError" });
    assert.deepEqual(sent, actions.slice(0, actions.indexOf(phase) + 1));
    assert.equal(worker.onmessage, null);
    assert.equal(terminated, 1);
  }
});

test("a rejected OCR model terminates its owner and reports a local error", async () => {
  let stopped = 0;
  const worker = {
    postMessage({ action, jobId }: { action: string; jobId: string }) {
      const status = action === "loadLanguage" ? "reject" : "resolve";
      worker.onmessage?.({ data: { action, jobId, status } });
    },
    onmessage: null as null | ((event: unknown) => void),
    terminate() {
      stopped++;
    },
  };
  const task = recognizeInWorker(
    worker as unknown as Worker,
    input,
    new AbortController().signal,
    assert.fail,
  );
  await assert.rejects(task, /Local OCR failed/);
  assert.equal(stopped, 1);
});

test("review the local OCR worker protocol before upgrading Tesseract", async () => {
  const { readFile } = await import("node:fs/promises");
  const { packages } = JSON.parse(
    await readFile(new URL("../../package-lock.json", import.meta.url), "utf8"),
  );
  for (const name of ["tesseract.js", "tesseract.js-core"])
    assert.equal(packages["node_modules/" + name].version, "7.0.0", name);
});

test("worker errors, unreadable messages and failed sends stop OCR without exposing details", async () => {
  for (const fault of ["send", "messageerror", "error"]) {
    let stopped = 0;
    const failure = new Event(fault, { cancelable: true });
    const worker = {
      onerror: null as null | ((event: Event) => void),
      onmessageerror: null as null | ((event: Event) => void),
      onmessage: null,
      postMessage() {
        if (fault === "send") throw new DOMException("private fixture", "DataCloneError");
        if (fault === "error") worker.onerror?.(failure);
        else worker.onmessageerror?.(failure);
      },
      terminate() {
        stopped++;
      },
    };
    await assert.rejects(
      recognizeInWorker(worker as unknown as Worker, input, AbortSignal.timeout(1000), assert.fail),
      { message: "Local OCR failed." },
    );
    if (fault === "error") assert.equal(failure.defaultPrevented, true);
    assert.equal(stopped, 1);
    assert.equal(worker.onmessage, null);
    assert.equal(worker.onerror, null);
    assert.equal(worker.onmessageerror, null);
  }
});

test("transfer only the prepared image and release the worker on a late crash or cancellation", async () => {
  for (const phase of ["success", "error", "abort", "slice"]) {
    const controller = new AbortController();
    const source = new Uint8Array([10, 20, 30, 40]);
    const image = phase === "slice" ? source.subarray(1, 3) : source;
    let received: Uint8Array | undefined;
    let stopped = 0;
    const worker = {
      onmessage: null as null | ((event: unknown) => void),
      onerror: null as null | ((event: Event) => void),
      postMessage(
        message: { action: string; jobId: string; payload: { image?: Uint8Array } },
        transfer: ArrayBuffer[] = [],
      ) {
        const { action, jobId, payload } = structuredClone(message, { transfer });
        if (action === "recognize") {
          received = payload.image;
          if (phase === "error") return worker.onerror?.(new Event("error"));
          if (phase === "abort") return controller.abort();
        }
        worker.onmessage?.({ data: { action, jobId, status: "resolve", data: { blocks: [] } } });
      },
      terminate() {
        stopped++;
      },
    };
    const result = recognizeInWorker(
      worker as unknown as Worker,
      { ...input, image },
      controller.signal,
      assert.fail,
    );
    if (phase === "abort") await assert.rejects(result, { name: "AbortError" });
    else if (phase === "error") await assert.rejects(result, { message: "Local OCR failed." });
    else assert.deepEqual((await result).blocks, []);
    assert.ok(received);
    if (phase === "slice") {
      assert.deepEqual([...source], [10, 20, 30, 40]);
      assert.deepEqual([...new Uint8Array(received.buffer)], [20, 30]);
    } else {
      assert.deepEqual([...received], [10, 20, 30, 40]);
      assert.equal(source.byteLength, 0);
    }
    assert.equal(stopped, 1);
    assert.equal(worker.onmessage, null);
  }
});

test("chapter workers reject overlapping calls and ignore the previous page's late reply", async () => {
  const sent: string[] = [];
  let stopped = 0;
  let starts = 0;
  const session = createChapterWorker(() => {
    starts++;
    const worker = {
      onmessage: null as null | ((event: unknown) => void),
      postMessage({ action, jobId }: { action: string; jobId: string }) {
        sent.push(action);
        const reply = (id: string) =>
          worker.onmessage?.({ data: { action, jobId: id, status: "resolve", data: { text: id } } });
        if (action === "recognize") reply("recognize-0");
        reply(jobId);
      },
      terminate() { stopped++; },
    };
    return worker as unknown as Worker;
  });
  const signal = new AbortController().signal;
  const run = () => session.recognize(input, signal, assert.fail);
  const first = run();
  await assert.rejects(run(), /already running/);
  assert.equal((await first).text, "recognize-0");
  await assert.rejects(session.recognize({ ...input, code: "fra" }, signal, assert.fail), /language changed/);
  for (let i = 1; i < 8; i++) assert.equal((await run()).text, "recognize-" + i);
  assert.equal(starts, 1);
  assert.equal(stopped, 1);
  assert.deepEqual(sent, [...actions, ...Array(7).fill("recognize")]);
  assert.equal((await run()).text, "recognize-0");
  assert.equal(starts, 2);
  session.close();
  session.close();
  await assert.rejects(run(), { name: "AbortError" });
  assert.equal(stopped, 2);
});

test("closing a chapter retires a stalled worker and settles its active page", async () => {
  let retired = 0;
  const session = createChapterWorker(() => ({
    postMessage() {},
    terminate() { retired++; },
  }) as unknown as Worker);
  const result = session.recognize(input, new AbortController().signal, assert.fail);
  session.close();
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(retired, 1);
});

test("a chapter discards idle worker faults between blank and short pages", async () => {
  for (const fault of ["error", "messageerror"]) {
    const calls: string[][] = [];
    let stopped = 0;
    let current!: Worker;
    const session = createChapterWorker(() => {
      const sent: string[] = [];
      calls.push(sent);
      const worker = {
        onmessage: null as null | ((event: unknown) => void),
        postMessage({ action, jobId }: { action: string; jobId: string }) {
          sent.push(action);
          const data = { text: calls.length === 1 ? "" : "A", blocks: [] };
          worker.onmessage?.({ data: { action, jobId, status: "resolve", data } });
        },
        terminate() {
          stopped++;
        },
      };
      current = worker as unknown as Worker;
      return current;
    });
    const run = () => session.recognize(input, new AbortController().signal, assert.fail);
    assert.equal((await run()).text, "");
    const failed = current;
    if (fault === "error") {
      const event = new Event("error", { cancelable: true }) as ErrorEvent;
      failed.onerror?.(event);
      assert.ok(event.defaultPrevented);
    } else {
      failed.onmessageerror?.(new MessageEvent("messageerror"));
    }
    assert.equal(stopped, 1);
    assert.equal(failed.onerror, null);
    assert.equal(failed.onmessageerror, null);
    assert.equal((await run()).text, "A");
    assert.deepEqual(calls, [actions, actions]);
    session.close();
    assert.equal(stopped, 2);
    assert.equal(current.onerror, null);
    assert.equal(current.onmessageerror, null);
  }
});
