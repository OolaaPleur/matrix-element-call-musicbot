// Fake multi-room call worker speaking join_call.js's stdin/stdout protocol,
// for testing CallWorkerHost. Behaviour knobs via env:
//   FAKE_CRASH_AFTER_PLAYS=n   exit(1) on the n-th play overall (once per marker file)
//   FAKE_FAIL_JOIN=<room>      join of that room fails
//   FAKE_IGNORE_STOP_FILE=<file>  stop is ignored in the room named in this file (read per command)
//   FAKE_PARTICIPANTS_DIR=<dir>   <dir>/<room id> holds the number of other users in that
//                                 call (polled; no file = 1); reported as "participants"
//   FAKE_MARKER=<file>         crash only if this file doesn't exist (created on crash)
const fs = require("fs");
const readline = require("readline");

const emit = (e) => process.stdout.write(JSON.stringify(e) + "\n");
const rooms = new Map();
let plays = 0;
const crashAfter = Number(process.env.FAKE_CRASH_AFTER_PLAYS || 0);
const marker = process.env.FAKE_MARKER || "";
process.stderr.write(`fake worker pid=${process.pid} start\n`);

// what the host gave us (never the token itself)
if (process.env.FAKE_ENV_DUMP) {
    fs.appendFileSync(process.env.FAKE_ENV_DUMP, JSON.stringify({
        device: process.env.MATRIX_DEVICE_ID, user: process.env.MATRIX_USER_ID, homeserver: process.env.MATRIX_HOMESERVER,
        token: Boolean(process.env.MATRIX_ACCESS_TOKEN), e2ee: process.env.WORKER_E2EE, deviceFile: process.env.WORKER_DEVICE_FILE,
    }) + "\n");
}

setTimeout(() => emit({ event: "ready", device_id: "FAKEDEV", e2ee: false }), 100);

function participantsOf(r) {
    const dir = process.env.FAKE_PARTICIPANTS_DIR;
    if (!dir) return 1;
    try {
        return Number(fs.readFileSync(`${dir}/${r}`, "utf8").trim());
    } catch {
        return 1;
    }
}
function reportParticipants(r) {
    const st = rooms.get(r);
    if (!st) return;
    const n = participantsOf(r);
    if (n === st.others) return;
    st.others = n;
    emit({ event: "participants", room_id: r, count: n, users: Array.from({ length: n }, (_, i) => `@u${i}:x`) });
}
setInterval(() => { for (const r of rooms.keys()) reportParticipants(r); }, 100);

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
    const c = JSON.parse(line);
    process.stderr.write(`cmd ${c.type} ${c.room_id || ""}\n`);
    const r = c.room_id;
    if (c.type === "ping") return emit({ event: "pong", rooms: rooms.size });
    if (c.type === "shutdown") {
        for (const id of rooms.keys()) emit({ event: "left", room_id: id });
        emit({ event: "shutdown_complete" });
        setTimeout(() => process.exit(0), 20);
        return;
    }
    if (c.type === "join") {
        if (rooms.has(r)) return;
        setTimeout(() => {
            if (process.env.FAKE_FAIL_JOIN === r) return emit({ event: "join_failed", room_id: r, message: "nope" });
            rooms.set(r, { timer: null, source: null, others: null });
            emit({ event: "joined", room_id: r, mode: "legacy" });
            reportParticipants(r);
        }, 50);
        return;
    }
    if (c.type === "leave") {
        const st = rooms.get(r);
        if (st && st.timer) clearTimeout(st.timer);
        rooms.delete(r);
        setTimeout(() => emit({ event: "left", room_id: r }), 20);
        return;
    }
    const st = rooms.get(r);
    if (!st) return emit({ event: "error", room_id: r, message: `Not in the call of ${r}` });
    if (c.type === "play") {
        plays += 1;
        if (crashAfter && plays >= crashAfter && marker && !fs.existsSync(marker)) {
            fs.writeFileSync(marker, "x");
            process.stderr.write("fake worker crashing\n");
            process.exit(1);
        }
        if (st.timer) {
            clearTimeout(st.timer);
            emit({ event: "play_stopped", room_id: r, source: st.source });
        }
        const src = c.file || c.url;
        st.source = src;
        emit({ event: "play_started", room_id: r, source: src, title: c.title, start: c.start });
        const dur = (Number(String(src).split("_").pop().split(".")[0]) || 600) * 100 - (c.start || 0) * 1000; // cache files: 60 s
        st.timer = setTimeout(() => {
            st.timer = null;
            emit({ event: "play_ended", room_id: r, source: src });
        }, dur);
        return;
    }
    if (c.type === "stop") {
        const f = process.env.FAKE_IGNORE_STOP_FILE;
        if (f && fs.existsSync(f) && fs.readFileSync(f, "utf8").trim() === r) return;
        if (st.timer) {
            clearTimeout(st.timer);
            st.timer = null;
            emit({ event: "play_stopped", room_id: r, source: st.source });
        }
        return;
    }
    if (c.type === "set_audio") {
        st.audio = c;
        return emit({ event: "audio_settings_updated", room_id: r, volume_percent: c.volume_percent });
    }
    if (c.type === "pause" || c.type === "resume") return emit({ event: c.type === "pause" ? "paused" : "resumed", room_id: r, ok: true });
});
