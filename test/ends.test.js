// node --test: the wait for an alert's "end" (ends.js), with short real timers.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEndWaiter } = require("../ends");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = () => {};

function waiter(overrides = {}) {
    const calls = [];
    const w = createEndWaiter({
        timeoutMs: 30,
        lateWindowMs: 300,
        mediaDelayMs: 5,
        log: quiet,
        onTimeout: async (event) => {
            calls.push(["timeout", event.id]);
            return [{ chatId: "-1", messageId: 9460 }];
        },
        onLateEnd: async (event, handles) => {
            calls.push(["late", event.id, event.end_time, handles]);
        },
        ...overrides,
    });
    return { w, calls };
}

test("an end before the timeout cancels the wait: the caller sends the clip", async () => {
    const { w, calls } = waiter();
    w.wait({ id: "a" });
    assert.equal(w.end({ id: "a", end_time: 10 }), "waiting");
    await sleep(60);
    assert.deepEqual(calls, []);
});

test("STN06 case: timeout sends the clip so far, the late end replaces it with the whole one", async () => {
    const { w, calls } = waiter();
    const opened = { id: "p41xrh", camera: "01-STN06-D22-Cam1", start_time: 100 };
    w.wait(opened);
    await sleep(45); // past the timeout
    assert.deepEqual(calls, [["timeout", "p41xrh"]]);

    const ended = { ...opened, end_time: 132 };
    assert.equal(w.end(ended), "late");
    await sleep(30);
    assert.deepEqual(calls[1], ["late", "p41xrh", 132, [{ chatId: "-1", messageId: 9460 }]]);
    assert.equal(calls.length, 2);
});

test("the whole clip waits for the clip so far: never edited out of order", async () => {
    const order = [];
    let release;
    const slow = new Promise((r) => (release = r));
    const { w } = waiter({
        onTimeout: async () => {
            await slow; // clip so far still uploading when the end comes
            order.push("clip so far");
            return [{ chatId: "-1", messageId: 1 }];
        },
        onLateEnd: async () => order.push("whole clip"),
    });
    w.wait({ id: "b" });
    await sleep(45);
    assert.equal(w.end({ id: "b", end_time: 9 }), "late");
    await sleep(20);
    assert.deepEqual(order, []); // nothing replaced while the first send is in flight
    release();
    await sleep(30);
    assert.deepEqual(order, ["clip so far", "whole clip"]);
});

test("nothing sent at the timeout: the late end has nothing to replace", async () => {
    const { w, calls } = waiter({ onTimeout: async () => [] });
    w.wait({ id: "c" });
    await sleep(45);
    assert.equal(w.end({ id: "c" }), "late");
    await sleep(20);
    assert.deepEqual(calls, []);
});

test("a failing timeout send is logged, and the late end does nothing", async () => {
    const logged = [];
    const { w, calls } = waiter({
        log: (m) => logged.push(m),
        onTimeout: async () => {
            throw new Error("boom");
        },
    });
    w.wait({ id: "d" });
    await sleep(45);
    assert.equal(w.end({ id: "d" }), "late");
    await sleep(20);
    assert.deepEqual(calls, []);
    assert.ok(logged.some((m) => m.includes("boom")));
});

test("an end after the late window is unknown here", async () => {
    const { w, calls } = waiter({ lateWindowMs: 20 });
    w.wait({ id: "e" });
    await sleep(70);
    assert.equal(w.end({ id: "e" }), "unknown");
    await sleep(20);
    assert.deepEqual(calls, [["timeout", "e"]]);
});

test("a second wait for the same id (an update) starts no second timer", async () => {
    const { w, calls } = waiter();
    w.wait({ id: "f" });
    await sleep(10);
    w.wait({ id: "f" });
    assert.equal(w.isWaiting("f"), true);
    await sleep(45);
    assert.deepEqual(calls, [["timeout", "f"]]);
    w.wait({ id: "f" }); // an update after the timeout: still no second clip
    await sleep(45);
    assert.deepEqual(calls, [["timeout", "f"]]);
});

test("an update before the timeout: the clip so far is made from the newer event", async () => {
    const seen = [];
    const { w } = waiter({
        onTimeout: async (event) => {
            seen.push(event.detection_count);
            return [];
        },
    });
    w.wait({ id: "h", detection_count: 1 });
    await sleep(10);
    w.wait({ id: "h", detection_count: 2 });
    await sleep(45);
    assert.deepEqual(seen, [2]);
});

test("an end for something never waited for is unknown", () => {
    const { w } = waiter();
    assert.equal(w.end({ id: "nope" }), "unknown");
});

test("clear stops every timer", async () => {
    const { w, calls } = waiter();
    w.wait({ id: "g" });
    w.clear();
    await sleep(45);
    assert.deepEqual(calls, []);
});
