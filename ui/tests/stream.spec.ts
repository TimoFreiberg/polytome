import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import type { StreamFrame } from "../src/bridge-contract";

interface StreamApi {
  subscribeStream: (
    stream: string,
    onFrame: (frame: StreamFrame) => void,
  ) => { unsubscribe: () => void };
  decodeStreamBytes: (dataBase64: string) => Uint8Array;
  getConnectionState?: () => "connected" | "reconnecting" | "disconnected";
}

type TestWin = Window & {
  __ptHeadlessStreamTest?: StreamApi;
  __unsubState?: { received: StreamFrame[]; sub: { unsubscribe: () => void } };
  __disconnectFrames?: StreamFrame[];
  __dupFrames?: { a: StreamFrame[]; b: StreamFrame[] };
  __disconnectIsolation?: {
    firstFrames: StreamFrame[];
    firstThrew: boolean;
    secondFrames: StreamFrame[];
  };
};

test("StreamHub delivers 1 MB burst in order over headless WS with clean unsubscribe and close", async ({
  page,
  request,
}) => {
  const binary = process.env.PT_HOST;
  test.skip(!binary, "Set PT_HOST to the built pt-headless-host executable");
  const dir = await mkdtemp(join(tmpdir(), "pt-stream-"));
  const state = join(dir, "state");
  const data = join(dir, "data");
  await Promise.all([mkdir(state), mkdir(data)]);
  const child = spawn(
    resolve(binary!),
    ["--state-dir", state, "--data-dir", data, "--dist", resolve("dist")],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    const lines = createInterface({ input: child.stdout });
    const [url] = await Promise.race([
      once(lines, "line"),
      once(child, "exit").then(() => {
        throw Error("Host exited early");
      }),
    ]);
    const bootUrl = String(url);
    const { origin, searchParams } = new URL(bootUrl);
    const token = searchParams.get("token")!;
    const burstUrl = `${origin}/__pt_test_stream_burst?token=${token}`;

    expect(
      (
        await request.post(`${origin}/__pt_test_stream_burst`, {
          data: { stream: "test:unauth", bytes: 16 },
        })
      ).status(),
    ).toBe(403);

    await page.goto(bootUrl);
    await expect(page.locator(".sidebar")).toBeVisible();

    // 1. 1 MiB ordered byte burst + close.
    const totalBytes = 1024 * 1024;
    const burstPromise = page.evaluate(
      () =>
        new Promise<{
          totalBytes: number;
          byteFrames: number;
          overflowFrames: number;
          closedReason: string | null;
          orderOk: boolean;
          contentOk: boolean;
        }>((res, rej) => {
          const api = (window as TestWin).__ptHeadlessStreamTest;
          if (!api) return rej(new Error("Missing headless stream test hook"));
          let offset = 0,
            lastSeq = 0,
            byteFrames = 0,
            overflowFrames = 0,
            orderOk = true,
            contentOk = true;
          api.subscribeStream("test:burst-1mb", (frame) => {
            if (frame.seq <= lastSeq) orderOk = false;
            lastSeq = frame.seq;
            if (frame.kind === "bytes") {
              byteFrames++;
              const bytes = api.decodeStreamBytes(frame.data_base64);
              for (let i = 0; i < bytes.length; i++) {
                if (bytes[i] !== (offset + i) % 251) {
                  contentOk = false;
                  break;
                }
              }
              offset += bytes.length;
            } else if (frame.kind === "overflow") overflowFrames++;
            else if (frame.kind === "closed") {
              res({
                totalBytes: offset,
                byteFrames,
                overflowFrames,
                closedReason: frame.reason ?? null,
                orderOk,
                contentOk,
              });
            }
          });
        }),
    );

    const burstRes = await request.post(burstUrl, {
      data: {
        stream: "test:burst-1mb",
        bytes: totalBytes,
        chunk_bytes: 16 * 1024,
        close: true,
        wait_for_subscriber: true,
      },
    });
    expect(burstRes.status()).toBe(200);
    expect(await burstPromise).toEqual({
      totalBytes,
      byteFrames: 64,
      overflowFrames: 0,
      closedReason: "burst_complete",
      orderOk: true,
      contentOk: true,
    });
    await expect(page.locator(".toast.error")).toHaveCount(0);

    // 2. Ordered JSON frames + close.
    const jsonPromise = page.evaluate(
      () =>
        new Promise<{ indices: number[]; closed: boolean }>((res, rej) => {
          const api = (window as TestWin).__ptHeadlessStreamTest;
          if (!api) return rej(new Error("Missing hook"));
          const indices: number[] = [];
          api.subscribeStream("test:json", (frame) => {
            if (frame.kind === "json")
              indices.push((frame.data as { index: number }).index);
            else if (frame.kind === "closed") res({ indices, closed: true });
          });
        }),
    );
    expect(
      (
        await request.post(burstUrl, {
          data: {
            stream: "test:json",
            json_frames: 5,
            close: true,
            wait_for_subscriber: true,
          },
        })
      ).status(),
    ).toBe(200);
    expect(await jsonPromise).toEqual({ indices: [0, 1, 2, 3, 4], closed: true });

    // 3. Clean unsubscribe stops delivery and removes server-side subscriber.
    await page.evaluate(() => {
      const api = (window as TestWin).__ptHeadlessStreamTest!;
      const received: StreamFrame[] = [];
      const sub = api.subscribeStream("test:unsub", (f) => received.push(f));
      (window as TestWin).__unsubState = { received, sub };
    });
    expect(
      (
        await request.post(burstUrl, {
          data: {
            stream: "test:unsub",
            json_frames: 2,
            wait_for_subscriber: true,
          },
        })
      ).status(),
    ).toBe(200);
    await expect
      .poll(() =>
        page.evaluate(() => (window as TestWin).__unsubState?.received.length),
      )
      .toBe(2);

    await page.evaluate(() => (window as TestWin).__unsubState?.sub.unsubscribe());
    await expect
      .poll(async () => {
        const res = await request.post(burstUrl, {
          data: {
            stream: "test:unsub",
            json_frames: 1,
            wait_for_subscriber: false,
          },
        });
        return ((await res.json()) as { subscribers: number }).subscribers;
      })
      .toBe(0);
    expect(
      await page.evaluate(
        () => (window as TestWin).__unsubState?.received.length,
      ),
    ).toBe(2);
  } finally {
    child.kill();
    if (child.exitCode === null && !child.signalCode) await once(child, "exit");
    await rm(dir, { recursive: true, force: true });
  }
});

test("WebSocket disconnect transitions to reconnecting without synthetic stream closure and supports duplicate subscriptions with explicit server close", async ({
  page,
  request,
}) => {
  const binary = process.env.PT_HOST;
  test.skip(!binary, "Set PT_HOST to the built pt-headless-host executable");
  const dir = await mkdtemp(join(tmpdir(), "pt-stream-disconnect-"));
  const state = join(dir, "state");
  const data = join(dir, "data");
  await Promise.all([mkdir(state), mkdir(data)]);
  const child = spawn(
    resolve(binary!),
    ["--state-dir", state, "--data-dir", data, "--dist", resolve("dist")],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    const lines = createInterface({ input: child.stdout });
    const [url] = await Promise.race([
      once(lines, "line"),
      once(child, "exit").then(() => {
        throw Error("Host exited early");
      }),
    ]);
    const bootUrl = String(url);
    const { origin, searchParams } = new URL(bootUrl);
    const token = searchParams.get("token")!;
    const burstUrl = `${origin}/__pt_test_stream_burst?token=${token}`;

    await page.goto(bootUrl);
    await expect(page.locator(".sidebar")).toBeVisible();

    // 1. Duplicate subscriptions on the same stream both receive monotonic frames + explicit server closed frame.
    await page.evaluate(() => {
      const api = (window as TestWin).__ptHeadlessStreamTest;
      if (!api) throw new Error("Missing headless stream test hook");
      const dup = { a: [] as StreamFrame[], b: [] as StreamFrame[] };
      (window as TestWin).__dupFrames = dup;
      api.subscribeStream("test:dup", (frame) => dup.a.push(frame));
      api.subscribeStream("test:dup", (frame) => dup.b.push(frame));
    });

    expect(
      (
        await request.post(burstUrl, {
          data: {
            stream: "test:dup",
            json_frames: 3,
            close: true,
            wait_for_subscriber: true,
          },
        })
      ).status(),
    ).toBe(200);

    await expect
      .poll(() =>
        page.evaluate(() => {
          const dup = (window as TestWin).__dupFrames;
          return { a: dup?.a.length ?? 0, b: dup?.b.length ?? 0 };
        }),
      )
      .toEqual({ a: 4, b: 4 });

    const dupFrames = await page.evaluate(() => (window as TestWin).__dupFrames!);
    for (const list of [dupFrames.a, dupFrames.b]) {
      expect(list[list.length - 1].kind).toBe("closed");
      for (let i = 1; i < list.length; i++) {
        expect(list[i].seq).toBeGreaterThan(list[i - 1].seq);
      }
    }

    // 2. Transient WS disconnect enters "reconnecting" without emitting synthetic Closed frames or "Reload to reconnect" toast.
    await page.evaluate(() => {
      const api = (window as TestWin).__ptHeadlessStreamTest!;
      const received: StreamFrame[] = [];
      (window as TestWin).__disconnectFrames = received;
      api.subscribeStream("test:disconnect", (frame) => received.push(frame));
    });

    expect(
      (
        await request.post(burstUrl, {
          data: {
            stream: "test:disconnect",
            json_frames: 3,
            close: false,
            wait_for_subscriber: true,
          },
        })
      ).status(),
    ).toBe(200);

    await expect
      .poll(() =>
        page.evaluate(() => (window as TestWin).__disconnectFrames?.length ?? 0),
      )
      .toBe(3);

    child.kill();
    if (child.exitCode === null && !child.signalCode) await once(child, "exit");

    await expect
      .poll(() =>
        page.evaluate(() =>
          (window as TestWin).__ptHeadlessStreamTest?.getConnectionState?.(),
        ),
      )
      .toBe("reconnecting");

    const frames = await page.evaluate(
      () => (window as TestWin).__disconnectFrames ?? [],
    );
    expect(frames).toHaveLength(3);
    expect(frames.some((f) => f.kind === "closed")).toBe(false);
    for (let i = 1; i < frames.length; i++) {
      expect(frames[i].seq).toBeGreaterThan(frames[i - 1].seq);
    }
    await expect(page.locator(".toast.error")).toHaveCount(0);
  } finally {
    child.kill();
    if (child.exitCode === null && !child.signalCode) await once(child, "exit");
    await rm(dir, { recursive: true, force: true });
  }
});

test("Throwing stream subscriber is isolated so remaining streams still receive explicit close and transient disconnect enters reconnecting", async ({
  page,
  request,
}) => {
  const binary = process.env.PT_HOST;
  test.skip(!binary, "Set PT_HOST to the built pt-headless-host executable");
  const dir = await mkdtemp(join(tmpdir(), "pt-stream-disconnect-isolate-"));
  const state = join(dir, "state");
  const data = join(dir, "data");
  await Promise.all([mkdir(state), mkdir(data)]);
  const child = spawn(
    resolve(binary!),
    ["--state-dir", state, "--data-dir", data, "--dist", resolve("dist")],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    const lines = createInterface({ input: child.stdout });
    const [url] = await Promise.race([
      once(lines, "line"),
      once(child, "exit").then(() => {
        throw Error("Host exited early");
      }),
    ]);
    const bootUrl = String(url);
    const { origin, searchParams } = new URL(bootUrl);
    const token = searchParams.get("token")!;
    const burstUrl = `${origin}/__pt_test_stream_burst?token=${token}`;

    await page.goto(bootUrl);
    await expect(page.locator(".sidebar")).toBeVisible();

    await page.evaluate(() => {
      const api = (window as TestWin).__ptHeadlessStreamTest;
      if (!api) throw new Error("Missing headless stream test hook");
      const state = {
        firstFrames: [] as StreamFrame[],
        firstThrew: false,
        secondFrames: [] as StreamFrame[],
      };
      (window as TestWin).__disconnectIsolation = state;
      api.subscribeStream("test:isolate-throw-1", (frame) => {
        state.firstFrames.push(frame);
        if (frame.kind === "closed") {
          state.firstThrew = true;
          throw new Error("boom on explicit close");
        }
      });
      api.subscribeStream("test:isolate-throw-2", (frame) => {
        state.secondFrames.push(frame);
      });
    });

    expect(
      (
        await request.post(burstUrl, {
          data: {
            stream: "test:isolate-throw-1",
            json_frames: 2,
            close: true,
            wait_for_subscriber: true,
          },
        })
      ).status(),
    ).toBe(200);
    expect(
      (
        await request.post(burstUrl, {
          data: {
            stream: "test:isolate-throw-2",
            json_frames: 3,
            close: true,
            wait_for_subscriber: true,
          },
        })
      ).status(),
    ).toBe(200);

    await expect
      .poll(() =>
        page.evaluate(() => {
          const s = (window as TestWin).__disconnectIsolation;
          return {
            first: s?.firstFrames.length ?? 0,
            firstThrew: s?.firstThrew ?? false,
            second: s?.secondFrames.length ?? 0,
          };
        }),
      )
      .toEqual({ first: 3, firstThrew: true, second: 4 });

    const result = await page.evaluate(
      () => (window as TestWin).__disconnectIsolation,
    );
    const secondFrames = result?.secondFrames ?? [];
    expect(secondFrames[secondFrames.length - 1]?.kind).toBe("closed");
    for (let i = 1; i < secondFrames.length; i++) {
      expect(secondFrames[i].seq).toBeGreaterThan(secondFrames[i - 1].seq);
    }
    await expect(page.locator(".toast.error")).toContainText(
      "boom on explicit close",
    );

    // Subsequent host drop enters reconnecting rather than "Reload to reconnect".
    child.kill();
    if (child.exitCode === null && !child.signalCode) await once(child, "exit");

    await expect
      .poll(() =>
        page.evaluate(() =>
          (window as TestWin).__ptHeadlessStreamTest?.getConnectionState?.(),
        ),
      )
      .toBe("reconnecting");
    await expect(page.locator(".toast.error")).not.toContainText(
      "Reload to reconnect",
    );
  } finally {
    child.kill();
    if (child.exitCode === null && !child.signalCode) await once(child, "exit");
    await rm(dir, { recursive: true, force: true });
  }
});
