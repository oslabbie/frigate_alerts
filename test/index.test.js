// node --test: index.js's alert flow with Telegram and Frigate stubbed and the timers mocked.
const path = require("node:path");
process.env.CONFIG_PATH = path.join(__dirname, "fixtures", "test-config.json");
const test = require("node:test");
const assert = require("node:assert/strict");
const { mock } = test;

// ---- stubs, put in the require cache before index.js loads them ----
const calls = [];
let videoFails = false;
let nextId = 100;
const telegram = {
    async sendMediaAlertToGroups(event, buf, message, fileName) {
        const handles = [{ chatId: "-1", messageId: ++nextId }];
        calls.push({ op: "send", id: event.id, fileName, messageId: handles[0].messageId });
        return handles;
    },
    async editMediaAlertInGroups(handles, buf, message, fileName) {
        calls.push({ op: "edit", messageId: handles[0].messageId, fileName, message });
        return true;
    },
    async editCaptionInGroups(handles, message) {
        calls.push({ op: "caption", messageId: handles[0].messageId, message });
        return true;
    },
    async sendTextAlertToGroups(event) {
        calls.push({ op: "text", id: event.id });
        return [];
    },
};
const still = (label) => ({ fileName: `${label.toLowerCase()}.jpg`, label, download: async () => {
    calls.push({ op: "download", label });
    return Buffer.alloc(2048);
} });
const frigate = {
    fetchEvents: async () => [],
    triggerWebhook: (event) => calls.push({ op: "webhook", id: event.id }),
    getFirstLookDownloaders: () => [still("Snapshot")],
    getMediaDownloaders: (event) => [
        { fileName: "video.mp4", label: "Video", download: async () => {
            calls.push({ op: "download", label: "Video", start: event.start_time, end: event.end_time });
            if (videoFails) throw new Error("no clip");
            return Buffer.alloc(4096);
        } },
        still("Snapshot"),
        still("Thumbnail"),
    ],
};
// snooze.js and server.js start intervals when loaded, which would keep the test running
const snooze = { shouldSnooze: () => false, getActiveSnoozes: () => ({}) };
const server = { startServer: () => {}, setReloadConfigFn: () => {} };
for (const [name, exports] of [["../telegram", telegram], ["../frigate", frigate], ["../snooze", snooze], ["../server", server]]) {
    const file = require.resolve(name);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
const { processEvent, handleMqttReview } = require("../index");

const ops = (...wanted) => calls.filter((c) => wanted.includes(c.op));
const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
const review = (id, start, end, detections) => ({
    id, camera: "01-STN06-D22-Cam1", start_time: start, end_time: end, severity: "alert",
    data: { objects: ["person"], detections, zones: [] },
});
const reset = () => {
    calls.length = 0;
    videoFails = false;
};

test("clipOnly: the clip alone is tried, no webhook, and a failure leaves the clip so far", async () => {
    reset();
    videoFails = true;
    const handles = [{ chatId: "-1", messageId: 7 }];
    const out = await processEvent({ id: "x", camera: "c", start_time: 1, end_time: 2 }, { handles, clipOnly: true });
    assert.deepEqual(out, handles);
    assert.deepEqual(ops("download").map((c) => c.label), ["Video"]);
    assert.deepEqual(ops("webhook", "edit", "caption", "send", "text"), []);
});

test("clipOnly: a clip that downloads replaces the one on those messages", async () => {
    reset();
    const handles = [{ chatId: "-1", messageId: 8 }];
    await processEvent({ id: "y", camera: "c", start_time: 1, end_time: 2 }, { handles, clipOnly: true });
    assert.deepEqual(ops("edit").map((c) => [c.messageId, c.fileName]), [[8, "video.mp4"]]);
    assert.deepEqual(ops("webhook"), []);
});

test("normal: the webhook once, and with no clip the still that went out says so", async () => {
    reset();
    videoFails = true;
    // no first look for this id: nothing known, so the first media that works is sent
    const out = await processEvent({ id: "z", camera: "c", start_time: 1, end_time: 2 });
    assert.equal(ops("webhook").length, 1);
    assert.deepEqual(ops("send").map((c) => c.fileName), ["snapshot.jpg"]);
    assert.equal(out.length, 1);
});

test("STN06 through handleMqttReview: clip so far at 60 s, whole clip on the same message at the late end", async () => {
    reset();
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 * 1000 });
    try {
        const t0 = 1_000_000;
        handleMqttReview({ type: "new", after: review("p41xrh", t0, null, ["d1"]) });
        await flush();
        assert.deepEqual(ops("send").map((c) => c.fileName), ["snapshot.jpg"]);
        const msg = ops("send")[0].messageId;

        mock.timers.tick(25_000);
        handleMqttReview({ type: "update", after: review("p41xrh", t0, null, ["d1", "d2"]) });
        await flush();
        assert.deepEqual(ops("edit"), []);

        mock.timers.tick(35_000); // 60 s: the wait runs out
        await flush();
        const soFar = ops("download").filter((c) => c.label === "Video");
        assert.equal(soFar.length, 1);
        assert.equal(soFar[0].end, t0 + 60); // up to now, not start + 10
        assert.deepEqual(ops("edit").map((c) => c.messageId), [msg]);
        assert.match(ops("edit")[0].message, /2 detections/); // captioned from the latest update

        mock.timers.tick(1_000);
        handleMqttReview({ type: "end", after: review("p41xrh", t0, t0 + 32, ["d1", "d2"]) });
        await flush();
        mock.timers.tick(5_000); // media_ready_delay_seconds
        await flush();
        const videos = ops("download").filter((c) => c.label === "Video");
        assert.deepEqual(videos.map((c) => c.end), [t0 + 60, t0 + 32]);
        assert.deepEqual(ops("edit").map((c) => c.messageId), [msg, msg]);
        assert.equal(ops("webhook").length, 1); // not again for the replacement
        assert.deepEqual(ops("send").length, 1); // still one message

        // a repeated "end" changes nothing
        handleMqttReview({ type: "end", after: review("p41xrh", t0, t0 + 32, ["d1", "d2"]) });
        await flush();
        mock.timers.tick(10_000);
        await flush();
        assert.equal(ops("edit").length, 2);
    } finally {
        mock.timers.reset();
    }
});

test("normal path: an end inside 60 s sends the whole clip once, as before", async () => {
    reset();
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 2_000_000 * 1000 });
    try {
        const t0 = 2_000_000;
        handleMqttReview({ type: "new", after: review("short", t0, null, ["s1"]) });
        await flush();
        mock.timers.tick(10_000);
        handleMqttReview({ type: "end", after: review("short", t0, t0 + 4, ["s1"]) });
        await flush();
        mock.timers.tick(5_000);
        await flush();
        mock.timers.tick(120_000); // past any wait: nothing more happens
        await flush();
        assert.deepEqual(ops("download").filter((c) => c.label === "Video").map((c) => c.end), [t0 + 4]);
        assert.equal(ops("edit").length, 1);
        assert.equal(ops("webhook").length, 1);
    } finally {
        mock.timers.reset();
    }
});
