/**
 * Waiting for an event's or review's "end" message.
 *
 * The clip is sent when Frigate says an event or review has ended, so it covers
 * all of it. Frigate sends that "end" some time after the last activity: for a
 * review about 40 s, as its own inactivity window runs out. So an alert that
 * lasts more than ~20 s has its "end" arrive after the wait below, and it gets
 * its clip from the timeout instead.
 *
 * The timeout clip runs up to now, not to a guessed end. When the real "end"
 * comes after it, the alert's clip is replaced with the whole one, in the same
 * message. The two are done in order, so the shorter clip can never land last.
 */

/**
 * @param {Object} opts
 * @param {number} opts.timeoutMs - how long to wait for "end" before sending the clip so far
 * @param {number} opts.lateWindowMs - how long after that a late "end" still replaces the clip
 * @param {number} opts.mediaDelayMs - wait after "end" so the last recording segment is on disk
 * @param {(event: Object) => Promise<Array>} opts.onTimeout - sends the clip so far; resolves
 *   to the Telegram handles the clip went to (empty when nothing could be sent)
 * @param {(event: Object, handles: Array) => Promise<any>} opts.onLateEnd - replaces the clip on
 *   those handles with the whole event's
 * @param {(msg: string) => void} [opts.log]
 */
function createEndWaiter({ timeoutMs, lateWindowMs, mediaDelayMs, onTimeout, onLateEnd, log = console.log }) {
    // id -> { event, timer }: opened, waiting for "end"; event is the latest message's
    const waiting = new Map();
    // id -> { sent: Promise<handles>, expiry }: timed out, clip so far sent or on its way
    const timedOut = new Map();

    /**
     * Start waiting for this event's "end". A later call for the same id (an "update")
     * keeps the timer and only takes the newer event, so the clip so far is captioned
     * with what is known at the timeout (objects, detections).
     */
    function wait(event) {
        const already = waiting.get(event.id);
        if (already) {
            already.event = event;
            return;
        }
        if (timedOut.has(event.id)) return;
        const entry = { event, timer: null };
        entry.timer = setTimeout(() => {
            waiting.delete(event.id);
            const latest = entry.event;
            const sent = Promise.resolve()
                .then(() => onTimeout(latest))
                .catch((e) => {
                    log(`❌ Clip so far failed for ${event.id}: ${e.message}`);
                    return [];
                });
            const expiry = setTimeout(() => timedOut.delete(event.id), lateWindowMs);
            if (expiry.unref) expiry.unref();
            timedOut.set(event.id, { sent, expiry });
        }, timeoutMs);
        waiting.set(event.id, entry);
    }

    /**
     * An "end" arrived.
     * @returns {"late"|"waiting"|"unknown"} late: it timed out earlier and its clip is being
     *   replaced here (the caller does nothing more); waiting: it was waited for and the wait
     *   is cancelled (the caller sends the clip as usual); unknown: not waited for here.
     */
    function end(event) {
        const late = timedOut.get(event.id);
        if (late) {
            timedOut.delete(event.id);
            clearTimeout(late.expiry);
            // After the clip so far has gone out, so this one is always the last edit.
            late.sent
                .then((handles) => {
                    if (!handles || !handles.length) return;
                    log(`🏁 Late end for ${event.camera} [${event.id}]: replacing the clip with the whole event`);
                    return new Promise((r) => setTimeout(r, mediaDelayMs)).then(() => onLateEnd(event, handles));
                })
                .catch((e) => log(`❌ Replacing the clip failed for ${event.id}: ${e.message}`));
            return "late";
        }
        const pending = waiting.get(event.id);
        if (pending) {
            clearTimeout(pending.timer);
            waiting.delete(event.id);
            return "waiting";
        }
        return "unknown";
    }

    /** Stop every timer (shutdown). */
    function clear() {
        for (const { timer } of waiting.values()) clearTimeout(timer);
        for (const { expiry } of timedOut.values()) clearTimeout(expiry);
        waiting.clear();
        timedOut.clear();
    }

    return { wait, end, clear, isWaiting: (id) => waiting.has(id) };
}

module.exports = { createEndWaiter };
