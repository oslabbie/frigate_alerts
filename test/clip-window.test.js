// node --test: the clip's time range (frigate.js clipWindow).
process.env.CONFIG_PATH = require("node:path").join(__dirname, "..", "config.example.json");
delete process.env.CLIP_PRE_SECONDS;
delete process.env.CLIP_POST_SECONDS;
delete process.env.CLIP_MAX_SECONDS;
const test = require("node:test");
const assert = require("node:assert/strict");
const { clipWindow } = require("../frigate");

test("padded 5 s either side of the event", () => {
    assert.deepEqual(clipWindow({ start_time: 1000, end_time: 1032 }), [995, 1037]);
});

test("no end yet: 10 s from the start, padded", () => {
    assert.deepEqual(clipWindow({ start_time: 1000 }), [995, 1015]);
});

test("a long review is cut at 180 s from the clip's start", () => {
    assert.deepEqual(clipWindow({ start_time: 1000, end_time: 1000 + 3 * 3600 }), [995, 1175]);
});

test("does not change the event", () => {
    const event = { start_time: 1000 };
    clipWindow(event);
    assert.deepEqual(event, { start_time: 1000 });
});
