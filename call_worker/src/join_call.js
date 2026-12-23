const path = require("path");
const readline = require("readline");
const { spawn } = require("child_process");
const fs = require("fs");

const { createClient, ClientEvent, MemoryStore } = require("matrix-js-sdk");
const { PersistentCryptoStore, UnreadableCryptoStoreError } = require("./crypto-store");
const { logger: rootLogger } = require("matrix-js-sdk/lib/logger");
const { MatrixRTCSessionManager, MatrixRTCSessionEvent } = require("matrix-js-sdk/lib/matrixrtc");
const {
    AudioFrame,
    AudioSource,
    LocalAudioTrack,
    Room,
    TrackPublishOptions,
    TrackSource,
    dispose,
} = require("@livekit/rtc-node");
const { MediaKeyBridge, e2eeRoomOptions, crossSignOwnDevice, rtcNodeSupportsKeyedE2ee } = require("./e2ee");

rootLogger.setLevel("WARN");

const SAMPLE_RATE = 48_000;
// 2 = stereo music; 1 = mono (what the worker always sent before).
const CHANNELS = process.env.WORKER_AUDIO_CHANNELS === "2" ? 2 : 1;
// Opus max bitrate in kbps; 0 leaves LiveKit's default (tuned for voice).
const AUDIO_BITRATE_KBPS = parseNonNegativeIntEnv("WORKER_AUDIO_BITRATE_KBPS", 0);
const FRAME_MS = 20;
const SAMPLES_PER_FRAME = (SAMPLE_RATE * FRAME_MS) / 1000;
const FRAME_BYTES = SAMPLES_PER_FRAME * CHANNELS * 2;

const REQUIRED_ENV = ["MATRIX_HOMESERVER", "MATRIX_USER_ID", "MATRIX_ACCESS_TOKEN"];
const MEMBERSHIP_MODES = new Set(["matrix2_auto", "matrix2", "legacy"]);
const STALL_TIMEOUT_MS = 10_000;
const STOP_GRACE_MS = 300;
const STOP_HARD_TIMEOUT_MS = 1200;
const VOLUME_RAMP_STEP_PER_SAMPLE = 0.0005;

function clampInt16(value) {
    if (value > 32767) return 32767;
    if (value < -32768) return -32768;
    return value;
}

function normalizeVolumePercent(value) {
    if (!Number.isFinite(value)) return 100;
    const bounded = Math.max(0, Math.min(200, Math.trunc(value)));
    return bounded;
}

// Volume percent -> linear gain. Loudness is heard logarithmically, so up to
// 100% the gain is the square of the fraction (50% = -12 dB, about "half as
// loud"; 10% = -40 dB): steps feel even and low volumes are easy to set.
// Above 100% it stays linear (200% = +6 dB), as louder would just clip.
function volumePercentToGain(percent) {
    const fraction = normalizeVolumePercent(percent) / 100;
    return fraction <= 1 ? fraction * fraction : fraction;
}

function parseBoolEnv(name, defaultValue) {
    const raw = process.env[name];
    if (!raw) return defaultValue;
    const value = String(raw).trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(value)) return true;
    if (["0", "false", "no", "off"].includes(value)) return false;
    return defaultValue;
}

function parseNonNegativeIntEnv(name, defaultValue) {
    const raw = process.env[name];
    if (!raw) return defaultValue;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < 0) return defaultValue;
    return parsed;
}

function parseMembershipModeEnv() {
    const raw = process.env.WORKER_MEMBERSHIP_MODE;
    if (!raw) return "legacy";

    const normalized = String(raw).trim().toLowerCase();
    if (normalized === "auto") {
        return "matrix2_auto";
    }
    if (MEMBERSHIP_MODES.has(normalized)) {
        return normalized;
    }
    return "legacy";
}

function useStickyMembershipEvents(membershipMode) {
    return membershipMode !== "legacy";
}

function shouldFallbackToLegacyAuth(error) {
    const status = error && typeof error.status === "number" ? error.status : null;
    return status === 404 || status === 405 || status === 501;
}

function shouldFallbackStickyJoin(mode, error) {
    if (mode === "legacy") return false;
    const message = error instanceof Error ? error.message : String(error || "");
    const normalized = message.toLowerCase();
    return normalized.includes("unsupportedstickyeventsendpointerror") || normalized.includes("sticky events");
}

function joinRtcSessionWithMode(session, { userId, deviceId, memberId }, livekitTransport, membershipMode, e2ee) {
    const joinConfig = {
        callIntent: "audio",
        // Without our own crypto we can't send or receive media keys; js-sdk defaults this to true.
        manageMediaKeys: Boolean(e2ee),
        ...(DECLARE_NO_RENDER ? { callCapabilities: [] } : {}),
        unstableSendStickyEvents: useStickyMembershipEvents(membershipMode),
    };
    // matrix-js-sdk >= 45: join(identity, publishedTransports, config); older: joinRTCSession(identity, foci, multiSfuFocus, config)
    if (typeof session.join === "function") {
        session.join({ userId, deviceId, memberId }, [livekitTransport], joinConfig);
    } else {
        session.joinRTCSession({ userId, deviceId, memberId }, [livekitTransport], livekitTransport, joinConfig);
    }
}

function leaveRtcSession(session, timeout) {
    // matrix-js-sdk >= 45 renamed leaveRoomSession() to leave()
    return typeof session.leave === "function" ? session.leave(timeout) : session.leaveRoomSession(timeout);
}

// Media E2EE (SFrame via LiveKit), keyed by matrix-js-sdk's MatrixRTC encryption
// manager. The keys travel as Olm-encrypted to-device messages, so the worker
// needs a Matrix device of its own (not the bot's: nio owns that one's Olm keys),
// created once by src/create_worker_device.ts, with a persistent rust crypto
// store. If anything is missing the worker plays unencrypted and says why.
const E2EE_REQUESTED = parseBoolEnv("WORKER_E2EE", false);
// JSON written by src/create_worker_device.ts: user_id, device_id, access_token, store_key.
const WORKER_DEVICE_FILE = process.env.WORKER_DEVICE_FILE || "";
// Snapshot of the worker device's rust crypto store (see crypto-store.js).
const WORKER_CRYPTO_STORE_FILE = process.env.WORKER_CRYPTO_STORE_FILE || "";
// Move our frame cryptors to the new key index by hand on every own-key change:
// works around livekit/rust-sdks#1676 until a release ships #1677.
const E2EE_SET_KEY_INDEX_WORKAROUND = parseBoolEnv("WORKER_E2EE_SET_KEY_INDEX", true);
// The bot's cross_signing_keys.json; if set, the worker device is signed with it on start.
const CROSS_SIGNING_KEYS_FILE = process.env.WORKER_CROSS_SIGNING_KEYS_FILE || "";
// Don't clear call memberships of other devices of this account (a test device
// must not kick the production bot out of a call).
const SKIP_GHOST_CLEANUP = parseBoolEnv("WORKER_SKIP_GHOST_CLEANUP", false);
const E2EE_DIAG_INTERVAL_MS = 30_000;
// Publish `capabilities: []` in our membership (MSC4196: "if capabilities is set,
// the absence of a value signals that the client doesn't support" it), i.e. we
// render neither audio nor video. Informational only: no client acts on it yet.
const DECLARE_NO_RENDER = parseBoolEnv("WORKER_DECLARE_NO_RENDER", false);

// Starting audio settings of every room's call; `set_audio` changes one room's.
function defaultAudioSettings() {
    return {
        normalizeAudio: parseBoolEnv("NORMALIZE_AUDIO", false),
        fadeInMs: parseNonNegativeIntEnv("FADE_IN_MS", 120),
        volumePercent: parseNonNegativeIntEnv("VOLUME_PERCENT", 100),
    };
}

const WORKER_LOG_MAX_BYTES = parseNonNegativeIntEnv("WORKER_LOG_MAX_BYTES", 2_000_000);
const WORKER_LOG_BACKUPS = parseNonNegativeIntEnv("WORKER_LOG_BACKUPS", 5);

const logFilePath = path.resolve(process.cwd(), "call_worker.log");

function rotateWorkerLogIfNeeded() {
    try {
        if (!fs.existsSync(logFilePath)) {
            return;
        }

        const stat = fs.statSync(logFilePath);
        if (!stat.isFile() || stat.size < WORKER_LOG_MAX_BYTES) {
            return;
        }

        for (let i = WORKER_LOG_BACKUPS - 1; i >= 1; i -= 1) {
            const src = `${logFilePath}.${i}`;
            const dst = `${logFilePath}.${i + 1}`;
            if (fs.existsSync(src)) {
                fs.renameSync(src, dst);
            }
        }
        fs.renameSync(logFilePath, `${logFilePath}.1`);
    } catch {
        // best effort rotation
    }
}

rotateWorkerLogIfNeeded();
const logStream = fs.createWriteStream(logFilePath, { flags: "a" });

// Signed YouTube stream links: a kilobyte each, and the query holds the server's IP address.
const STREAM_URL_RE = /(https?:\/\/[^\s"?]*googlevideo\.com\/[^\s"?]*)\?[^\s"]*/g;

function logLine(message) {
    const ts = new Date().toISOString();
    const formatted = `[${ts}] ${String(message).replace(STREAM_URL_RE, "$1?…")}`;
    logStream.write(`${formatted}\n`);
    process.stderr.write(`${formatted}\n`);
}

function emit(event) {
    logLine(`event ${JSON.stringify(event)}`);
    process.stdout.write(`${JSON.stringify(event)}\n`);
}

function decodeJwtPayload(jwt) {
    try {
        const parts = String(jwt).split(".");
        if (parts.length < 2) return null;
        const payload = Buffer.from(parts[1], "base64url").toString("utf-8");
        return JSON.parse(payload);
    } catch {
        return null;
    }
}

function parseArgs(argv) {
    const out = {};
    for (let i = 2; i < argv.length; i += 1) {
        const token = argv[i];
        if (token === "--room" && i + 1 < argv.length) {
            out.roomId = argv[i + 1];
            i += 1;
            continue;
        }
        if (token === "--help" || token === "-h") {
            out.help = true;
        }
    }
    return out;
}

function assertRequiredEnv() {
    const missing = REQUIRED_ENV.filter((name) => !process.env[name]);
    if (missing.length > 0) {
        throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
    }
}

function waitForPrepared(client, timeoutMs) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            client.off(ClientEvent.Sync, onSync);
            reject(new Error(`Timed out waiting for sync PREPARED after ${timeoutMs}ms`));
        }, timeoutMs);

        const onSync = (state) => {
            if (state === "PREPARED") {
                clearTimeout(timer);
                client.off(ClientEvent.Sync, onSync);
                resolve();
            }
        };

        client.on(ClientEvent.Sync, onSync);
    });
}

function waitForJoinState(session, timeoutMs) {
    if (session.isJoined()) {
        return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            session.off(MatrixRTCSessionEvent.JoinStateChanged, onState);
            reject(new Error(`Timed out waiting for MatrixRTC join state after ${timeoutMs}ms`));
        }, timeoutMs);

        const onState = (isJoined) => {
            if (isJoined) {
                clearTimeout(timer);
                session.off(MatrixRTCSessionEvent.JoinStateChanged, onState);
                resolve();
            }
        };

        session.on(MatrixRTCSessionEvent.JoinStateChanged, onState);
    });
}

function waitForJoinOutcome(session, userId, deviceId, timeoutMs) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error(`Timed out waiting for own RTC membership after ${timeoutMs}ms`));
        }, timeoutMs);

        const hasOwn = () => session.memberships.some((m) => m.userId === userId && m.deviceId === deviceId);

        const onMemberships = () => {
            if (hasOwn()) {
                cleanup();
                resolve();
            }
        };

        const onMembershipError = (error) => {
            const message = error instanceof Error ? error.message : String(error);
            cleanup();
            reject(new Error(message));
        };

        const cleanup = () => {
            clearTimeout(timer);
            session.off(MatrixRTCSessionEvent.MembershipsChanged, onMemberships);
            session.off(MatrixRTCSessionEvent.MembershipManagerError, onMembershipError);
        };

        session.on(MatrixRTCSessionEvent.MembershipsChanged, onMemberships);
        session.on(MatrixRTCSessionEvent.MembershipManagerError, onMembershipError);
        onMemberships();
    });
}

async function fetchWhoAmI(baseUrl, accessToken) {
    const response = await fetch(`${baseUrl}/_matrix/client/v3/account/whoami`, {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
        throw new Error(`whoami failed: ${response.status} ${response.statusText}`);
    }
    return response.json();
}


async function fetchJson(url) {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
    }
    return response.json();
}

async function resolveLivekitServiceUrl({ homeserver, userId }) {
    const fromMxid = userId.split(":")[1];
    const candidates = [];
    if (fromMxid) {
        candidates.push(`https://${fromMxid}/.well-known/matrix/client`);
    }
    try {
        const hsHost = new URL(homeserver).hostname;
        candidates.push(`https://${hsHost}/.well-known/matrix/client`);
    } catch {
        // ignore malformed URL candidate
    }

    const seen = new Set();
    for (const url of candidates) {
        if (seen.has(url)) continue;
        seen.add(url);
        try {
            const wk = await fetchJson(url);
            const foci = wk["org.matrix.msc4143.rtc_foci"];
            if (Array.isArray(foci)) {
                const livekit = foci.find((entry) => entry && entry.type === "livekit" && entry.livekit_service_url);
                if (livekit) {
                    return livekit.livekit_service_url;
                }
            }
        } catch {
            // try next candidate
        }
    }

    throw new Error("Could not discover livekit_service_url from .well-known (org.matrix.msc4143.rtc_foci)");
}

async function postJson(url, body) {
    const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) {
        const error = new Error(`HTTP ${response.status} from ${url}`);
        error.status = response.status;
        error.body = text;
        throw error;
    }
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`Invalid JSON from ${url}`);
    }
}

async function getLivekitConfig(client, livekitServiceUrl, roomId, membership, membershipMode) {
    const openid = await client.getOpenIdToken();

    if (membershipMode === "legacy") {
        logLine("livekit auth using legacy endpoint /sfu/get");
        const cfg = await postJson(`${livekitServiceUrl}/sfu/get`, {
            room: roomId,
            openid_token: openid,
            device_id: membership.deviceId,
        });
        cfg._auth_mode = "legacy_sfu_get";
        return cfg;
    }

    try {
        logLine("livekit auth using matrix2 endpoint /get_token");
        const cfg = await postJson(`${livekitServiceUrl}/get_token`, {
            room_id: roomId,
            slot_id: "m.call#ROOM",
            openid_token: openid,
            member: {
                id: membership.memberId,
                claimed_user_id: membership.userId,
                claimed_device_id: membership.deviceId,
            },
        });
        cfg._auth_mode = "matrix2_get_token";
        return cfg;
    } catch (error) {
        if (membershipMode === "matrix2") {
            throw error;
        }

        if (shouldFallbackToLegacyAuth(error)) {
            logLine("matrix2 endpoint unavailable, fallback to /sfu/get");
            const cfg = await postJson(`${livekitServiceUrl}/sfu/get`, {
                room: roomId,
                openid_token: openid,
                device_id: membership.deviceId,
            });
            cfg._auth_mode = "legacy_sfu_get_fallback";
            return cfg;
        }
        throw error;
    }
}

class CallWorker {
    constructor({ matrixClient, rtcSession, livekitServiceUrl, roomId, userId, deviceId, membershipMode, keyBridge, log, emit: emitFn, audio }) {
        this.matrixClient = matrixClient;
        // Per room: log lines carry the room, events its room_id, audio settings are its own.
        this.log = log;
        this.emit = emitFn;
        this.audio = audio;
        this.rtcSession = rtcSession;
        this.livekitServiceUrl = livekitServiceUrl;
        this.roomId = roomId;
        this.userId = userId;
        this.deviceId = deviceId;
        this.membershipMode = membershipMode;
        this.keyBridge = keyBridge || null;
        this.e2eeDiagTimer = null;

        this.livekitRoom = null;
        this.audioSource = null;
        this.audioTrack = null;
        this.currentPlaybackToken = 0;
        this.currentFfmpeg = null;
        this.playbackQueue = Promise.resolve();
        this.paused = false;
        this.resumeWaiters = [];
        // A play that has no ffmpeg yet: pause/resume meanwhile applies to it.
        this.starting = false;
        this.startPaused = false;
        this.currentVolumeGain = volumePercentToGain(this.audio.volumePercent);
        this.targetVolumeGain = this.currentVolumeGain;
    }

    setVolumePercent(value) {
        const normalizedPercent = normalizeVolumePercent(value);
        this.targetVolumeGain = volumePercentToGain(normalizedPercent);
        this.audio.volumePercent = normalizedPercent;
        this.log(`volume target updated percent=${normalizedPercent} gain=${this.targetVolumeGain.toFixed(3)}`);
    }

    // options: start = offset in seconds (seek / continue), paused = start paused.
    enqueuePlay(inputSource, title = null, sourceType = "file", options = {}) {
        this.starting = true;
        this.startPaused = Boolean(options.paused);
        const run = async () => {
            await this.playSource(inputSource, title, sourceType, options);
        };
        this.playbackQueue = this.playbackQueue.then(run, run);
        return this.playbackQueue;
    }

    async waitForFfmpegExit(timeoutMs = 6000) {
        const ffmpeg = this.currentFfmpeg;
        if (!ffmpeg) {
            return;
        }
        if (ffmpeg.exitCode !== null || ffmpeg.killed === true) {
            return;
        }

        await Promise.race([
            new Promise((resolve) => ffmpeg.once("close", resolve)),
            new Promise((_, reject) => setTimeout(() => reject(new Error("ffmpeg exit timeout")), timeoutMs)),
        ]);
    }

    async waitForProcessExit(ffmpeg, timeoutMs) {
        if (!ffmpeg) return;
        if (ffmpeg.exitCode !== null || ffmpeg.killed === true) return;
        await Promise.race([
            new Promise((resolve) => ffmpeg.once("close", resolve)),
            new Promise((_, reject) => setTimeout(() => reject(new Error("ffmpeg exit timeout")), timeoutMs)),
        ]);
    }

    async waitForCloseCode(ffmpeg) {
        if (!ffmpeg) {
            return -1;
        }
        if (ffmpeg.exitCode !== null) {
            return ffmpeg.exitCode;
        }
        const code = await new Promise((resolve) => ffmpeg.once("close", resolve));
        if (typeof code === "number") {
            return code;
        }
        return ffmpeg.exitCode ?? -1;
    }

    async connectLivekit() {
        if (this.livekitRoom) {
            return;
        }

        const membership = {
            userId: this.userId,
            deviceId: this.deviceId,
            memberId: `${this.userId}:${this.deviceId}`,
        };
        const config = await getLivekitConfig(
            this.matrixClient,
            this.livekitServiceUrl,
            this.roomId,
            membership,
            this.membershipMode,
        );
        if (!config || !config.url || !config.jwt) {
            throw new Error("Invalid LiveKit config returned by authorization service");
        }
        const jwtPayload = decodeJwtPayload(config.jwt);
        if (jwtPayload) {
            this.log(
                `livekit jwt identity=${jwtPayload.sub || "?"} room=${jwtPayload.video?.room || "?"} ` +
                    `canPublish=${jwtPayload.video?.canPublish}`,
            );
        }

        // The bot only publishes music; it never needs other participants' audio,
        // so don't receive their tracks at all.
        const roomOptions = { autoSubscribe: false, dynacast: true };
        if (this.keyBridge) {
            roomOptions.encryption = e2eeRoomOptions();
        }
        const room = new Room();
        if (this.keyBridge) {
            room.on("encryptionError", (err) => this.log(`e2ee encryptionError: ${err instanceof Error ? err.message : err}`));
            room.on("participantEncryptionStatusChanged", (isEncrypted, participant) => {
                this.log(`e2ee participant encryption status identity=${participant?.identity} encrypted=${isEncrypted}`);
            });
        }
        await room.connect(config.url, config.jwt, roomOptions);
        this.log(
            `livekit connected auth_mode=${config._auth_mode || "unknown"} e2ee=${this.keyBridge ? "on" : "off"} ` +
                `local_identity=${room.localParticipant?.identity}`,
        );
        if (this.keyBridge) {
            // Keys that arrived while we were joining the MatrixRTC session.
            this.keyBridge.attachRoom(room);
            this.rtcSession.reemitEncryptionKeys();
        }

        this.audioSource = new AudioSource(SAMPLE_RATE, CHANNELS);
        this.audioTrack = LocalAudioTrack.createAudioTrack("musicbot-audio", this.audioSource);
        // DTX (discontinuous transmission) is for speech: it thins out quiet
        // passages, which in music are part of the track.
        const options = new TrackPublishOptions({
            dtx: false,
            ...(AUDIO_BITRATE_KBPS > 0 ? { audioEncoding: { maxBitrate: BigInt(AUDIO_BITRATE_KBPS * 1000) } } : {}),
        });
        options.source = TrackSource.SOURCE_MICROPHONE;
        const publication = await room.localParticipant.publishTrack(this.audioTrack, options);
        this.log(
            `published local audio track sid=${publication?.trackSid || "unknown"} channels=${CHANNELS} ` +
                `bitrate=${AUDIO_BITRATE_KBPS ? `${AUDIO_BITRATE_KBPS}kbps` : "default"} dtx=off`,
        );
        if (this.keyBridge) {
            const bridge = this.keyBridge;
            bridge.logCryptors("after publish");
            if (E2EE_SET_KEY_INDEX_WORKAROUND && bridge.ownKeyIndex !== null) {
                bridge.moveOwnCryptors(bridge.ownKeyIndex);
            }
            this.e2eeDiagTimer = setInterval(() => bridge.logCryptors("periodic"), E2EE_DIAG_INTERVAL_MS);
        }

        try {
            await Promise.race([
                publication.waitForSubscription(),
                new Promise((_, reject) => setTimeout(() => reject(new Error("subscription timeout")), 12000)),
            ]);
            this.log("local audio track has at least one subscriber");
        } catch {
            this.log("local audio track subscription not observed within timeout");
        }

        this.livekitRoom = room;
        this.emit({ event: "livekit_connected", auth_mode: config._auth_mode || "unknown" });
    }

    async playSource(inputSource, title = null, sourceType = "file", options = {}) {
        await this.connectLivekit();
        await this.stopPlayback();
        try {
            await this.waitForFfmpegExit(6000);
        } catch {
            this.log("ffmpeg did not exit in time before new playback; continuing");
        }

        const playbackToken = this.currentPlaybackToken + 1;
        this.currentPlaybackToken = playbackToken;

        const sourceLabel = String(inputSource || "");
        const isStream = sourceType === "url";

        this.emit({
            event: "play_started",
            source: sourceLabel,
            file: isStream ? undefined : sourceLabel,
            url: isStream ? sourceLabel : undefined,
            title,
        });
        this.log(
            `play begin ${isStream ? "url" : "file"}=${sourceLabel} title=${title || ""} ` +
                `volume=${this.audio.volumePercent}% gain=${this.targetVolumeGain.toFixed(3)}`,
        );

        const audioFilters = [];
        if (this.audio.normalizeAudio) {
            audioFilters.push("loudnorm=I=-16:TP=-1.5:LRA=11");
        }
        if (this.audio.fadeInMs > 0) {
            audioFilters.push(`afade=t=in:st=0:d=${(this.audio.fadeInMs / 1000).toFixed(3)}`);
        }

        const ffmpegArgs = [
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
        ];
        if (isStream) {
            ffmpegArgs.push(
                "-reconnect",
                "1",
                "-reconnect_streamed",
                "1",
                "-reconnect_delay_max",
                "5",
            );
        }
        const start = Number(options.start);
        if (Number.isFinite(start) && start > 0) {
            // Before -i: input seeking, so timestamps (and the fade-in) start at 0.
            ffmpegArgs.push("-ss", start.toFixed(3));
        }
        // Radio: someone in the room chose the URL. Only public addresses (the bot's proxy checks every
        // connection, also redirects and HLS segments) and only web protocols.
        const env = { ...process.env };
        if (options.guardProxy) {
            env.http_proxy = options.guardProxy;
            delete env.no_proxy;
            delete env.NO_PROXY;
            ffmpegArgs.push("-protocol_whitelist", "http,https,tls,tcp,httpproxy,crypto");
        }
        ffmpegArgs.push("-i", sourceLabel);
        if (audioFilters.length > 0) {
            ffmpegArgs.push("-af", audioFilters.join(","));
            this.log(`ffmpeg audio filters=${audioFilters.join(",")}`);
        }
        ffmpegArgs.push("-f", "s16le", "-ac", String(CHANNELS), "-ar", String(SAMPLE_RATE), "pipe:1");

        const ffmpeg = spawn(
            "ffmpeg",
            ffmpegArgs,
            { stdio: ["ignore", "pipe", "pipe"], env },
        );
        this.currentFfmpeg = ffmpeg;
        this.paused = this.startPaused;
        this.starting = false;
        this.log(`ffmpeg spawned pid=${ffmpeg.pid || "unknown"}`);

        let ffmpegErr = "";
        ffmpeg.on("error", (err) => {
            this.log(`ffmpeg process error: ${err.message}`);
        });
        ffmpeg.stderr.on("data", (chunk) => {
            ffmpegErr += chunk.toString("utf-8");
        });

        let pending = Buffer.alloc(0);
        let sentFrames = 0;
        let maxAbs = 0;
        let firstNonSilentLogged = false;
        let firstChunkSeen = false;
        let lastFrameAt = Date.now();

        const stallInterval = setInterval(() => {
            if (this.currentPlaybackToken !== playbackToken) {
                return;
            }
            if (!firstChunkSeen || this.paused) {
                return;
            }
            const msSinceFrame = Date.now() - lastFrameAt;
            if (msSinceFrame > STALL_TIMEOUT_MS && this.currentFfmpeg && this.currentFfmpeg.exitCode === null) {
                this.log(`stall detected after ${msSinceFrame}ms without frame; terminating ffmpeg`);
                this.currentFfmpeg.kill("SIGTERM");
            }
        }, 2_000);

        try {
            for await (const chunk of ffmpeg.stdout) {
                if (this.currentPlaybackToken !== playbackToken) {
                    break;
                }
                if (!firstChunkSeen) {
                    firstChunkSeen = true;
                    this.log(`ffmpeg first stdout chunk bytes=${chunk.length}`);
                }
                pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);

                while (pending.length >= FRAME_BYTES) {
                    const frameBuffer = pending.subarray(0, FRAME_BYTES);
                    pending = pending.subarray(FRAME_BYTES);

                    const sourceSamples = new Int16Array(
                        frameBuffer.buffer,
                        frameBuffer.byteOffset,
                        SAMPLES_PER_FRAME * CHANNELS,
                    );
                    const frameData = new Int16Array(SAMPLES_PER_FRAME * CHANNELS);
                    frameData.set(sourceSamples);

                    let gain = this.currentVolumeGain;
                    const targetGain = this.targetVolumeGain;
                    for (let i = 0; i < frameData.length; i += 1) {
                        if (gain < targetGain) {
                            gain = Math.min(targetGain, gain + VOLUME_RAMP_STEP_PER_SAMPLE);
                        } else if (gain > targetGain) {
                            gain = Math.max(targetGain, gain - VOLUME_RAMP_STEP_PER_SAMPLE);
                        }
                        frameData[i] = clampInt16(Math.round(frameData[i] * gain));
                    }
                    this.currentVolumeGain = gain;

                    for (let i = 0; i < frameData.length; i += 1) {
                        const v = Math.abs(frameData[i]);
                        if (v > maxAbs) {
                            maxAbs = v;
                        }
                    }
                    if (!firstNonSilentLogged && maxAbs > 0) {
                        firstNonSilentLogged = true;
                        this.log(`first non-silent samples observed max_abs=${maxAbs}`);
                    }

                    if (this.paused) {
                        await this.waitWhilePaused(playbackToken);
                        lastFrameAt = Date.now();
                        if (this.currentPlaybackToken !== playbackToken) {
                            break;
                        }
                    }
                    const frame = new AudioFrame(frameData, SAMPLE_RATE, CHANNELS, SAMPLES_PER_FRAME);
                    await this.audioSource.captureFrame(frame);
                    sentFrames += 1;
                    lastFrameAt = Date.now();
                    if (sentFrames === 1) {
                        this.log("first audio frame captured");
                    }
                    if (sentFrames % 250 === 0) {
                        this.log(`audio progress frames=${sentFrames}`);
                    }
                }
            }

            if (this.currentPlaybackToken === playbackToken && pending.length > 0) {
                const padded = Buffer.alloc(FRAME_BYTES);
                pending.copy(padded, 0, 0, pending.length);
                const sourceSamples = new Int16Array(
                    padded.buffer,
                    padded.byteOffset,
                    SAMPLES_PER_FRAME * CHANNELS,
                );
                const frameData = new Int16Array(SAMPLES_PER_FRAME * CHANNELS);
                frameData.set(sourceSamples);

                let gain = this.currentVolumeGain;
                const targetGain = this.targetVolumeGain;
                for (let i = 0; i < frameData.length; i += 1) {
                    if (gain < targetGain) {
                        gain = Math.min(targetGain, gain + VOLUME_RAMP_STEP_PER_SAMPLE);
                    } else if (gain > targetGain) {
                        gain = Math.max(targetGain, gain - VOLUME_RAMP_STEP_PER_SAMPLE);
                    }
                    frameData[i] = clampInt16(Math.round(frameData[i] * gain));
                }
                this.currentVolumeGain = gain;

                const frame = new AudioFrame(frameData, SAMPLE_RATE, CHANNELS, SAMPLES_PER_FRAME);
                await this.audioSource.captureFrame(frame);
                sentFrames += 1;
                lastFrameAt = Date.now();
            }

            const exitCode = await this.waitForCloseCode(ffmpeg);
            this.currentFfmpeg = null;
            this.log(`ffmpeg closed code=${exitCode}`);

            if (this.currentPlaybackToken !== playbackToken) {
                this.emit({
                    event: "play_stopped",
                    source: sourceLabel,
                    file: isStream ? undefined : sourceLabel,
                    url: isStream ? sourceLabel : undefined,
                    title,
                });
                return;
            }
            if (exitCode !== 0) {
                throw new Error(`ffmpeg exited with code ${exitCode}: ${ffmpegErr.trim()}`);
            }
            if (sentFrames === 0) {
                throw new Error("No audio frames were captured from ffmpeg output");
            }

            await this.audioSource.waitForPlayout();
            this.log(
                `playback complete title=${title || ""} frames=${sentFrames} seconds=${(sentFrames * FRAME_MS) / 1000} max_abs=${maxAbs}`,
            );
            this.emit({
                event: "play_ended",
                source: sourceLabel,
                file: isStream ? undefined : sourceLabel,
                url: isStream ? sourceLabel : undefined,
                title,
            });
        } catch (error) {
            if (this.currentPlaybackToken !== playbackToken) {
                this.emit({
                    event: "play_stopped",
                    source: sourceLabel,
                    file: isStream ? undefined : sourceLabel,
                    url: isStream ? sourceLabel : undefined,
                    title,
                });
                return;
            }
            throw error;
        } finally {
            clearInterval(stallInterval);
        }
    }

    pausePlayback() {
        if (this.starting) {
            this.startPaused = true;
            return true;
        }
        if (!this.currentFfmpeg || this.paused) {
            return false;
        }
        this.paused = true;
        this.log("playback paused");
        return true;
    }

    resumePlayback() {
        if (this.starting) {
            this.startPaused = false;
            return true;
        }
        return this.releasePause();
    }

    releasePause() {
        if (!this.paused) {
            return false;
        }
        this.paused = false;
        const waiters = this.resumeWaiters;
        this.resumeWaiters = [];
        for (const resolve of waiters) {
            resolve();
        }
        this.log("playback resumed");
        return true;
    }

    async waitWhilePaused(playbackToken) {
        while (this.paused && this.currentPlaybackToken === playbackToken) {
            await new Promise((resolve) => this.resumeWaiters.push(resolve));
        }
    }

    async stopPlayback() {
        this.currentPlaybackToken += 1;
        this.releasePause();
        const ffmpeg = this.currentFfmpeg;
        if (!ffmpeg || ffmpeg.exitCode !== null || ffmpeg.killed === true) {
            return;
        }

        ffmpeg.kill("SIGTERM");
        try {
            await this.waitForProcessExit(ffmpeg, STOP_GRACE_MS);
            return;
        } catch {
            this.log(`ffmpeg did not exit within ${STOP_GRACE_MS}ms; escalating to SIGKILL`);
        }

        try {
            ffmpeg.kill("SIGKILL");
        } catch {
            // best effort
        }

        try {
            await this.waitForProcessExit(ffmpeg, STOP_HARD_TIMEOUT_MS);
        } catch {
            this.log(`ffmpeg did not exit after SIGKILL within ${STOP_HARD_TIMEOUT_MS}ms`);
        }
    }

    async shutdown() {
        await this.stopPlayback();
        if (this.e2eeDiagTimer) {
            clearInterval(this.e2eeDiagTimer);
            this.e2eeDiagTimer = null;
        }

        if (this.audioTrack) {
            await this.audioTrack.close();
            this.audioTrack = null;
        }
        this.audioSource = null;

        if (this.livekitRoom) {
            await this.livekitRoom.disconnect();
            this.livekitRoom = null;
        }

        await leaveRtcSession(this.rtcSession, 5_000);
    }
}

// Everything media E2EE needs, or null (with the reason logged and reported to
// the bot) so the worker joins unencrypted instead of not at all.
async function loadE2eeSetup(homeserver, userId) {
    const off = (reason) => {
        logLine(`e2ee OFF, playing unencrypted: ${reason}`);
        emit({ event: "e2ee_unavailable", reason });
        return null;
    };
    if (!rtcNodeSupportsKeyedE2ee()) {
        return off(
            "@livekit/rtc-node lacks livekit/node-sdks#768 (setKey with a key); " +
                "run `python3 patches/apply-pr768.py` in call_worker/ after installing dependencies",
        );
    }
    if (!WORKER_DEVICE_FILE || !fs.existsSync(WORKER_DEVICE_FILE)) {
        return off(`no worker device file (${WORKER_DEVICE_FILE || "WORKER_DEVICE_FILE unset"}); run node src/create_worker_device.ts`);
    }
    if (!WORKER_CRYPTO_STORE_FILE) return off("WORKER_CRYPTO_STORE_FILE unset");
    let device;
    try {
        device = JSON.parse(fs.readFileSync(WORKER_DEVICE_FILE, "utf-8"));
    } catch (err) {
        return off(`cannot read ${WORKER_DEVICE_FILE}: ${err instanceof Error ? err.message : err}`);
    }
    if (device.user_id !== userId) return off(`worker device belongs to ${device.user_id}, not ${userId}`);
    if (!/^[0-9a-f]{64}$/.test(device.store_key || "")) return off("worker device file has no valid store_key");
    // Only a dead token or another device means "no E2EE". A homeserver hiccup
    // must not drop a call that should be encrypted to plain audio: retry, then
    // fail the worker start (the bot retries it).
    for (const delayMs of [2_000, 5_000, 10_000, 0]) {
        try {
            const whoami = await fetchWhoAmI(homeserver, device.access_token);
            if (whoami.device_id !== device.device_id) {
                return off(`worker token is for device ${whoami.device_id}, file says ${device.device_id}`);
            }
            break;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (/whoami failed: 401/.test(message)) {
                return off(`worker device token rejected (${message}); recreate it with node src/create_worker_device.ts --replace`);
            }
            if (!delayMs) throw new Error(`worker device check failed: ${message}`);
            logLine(`worker device check failed (${message}), retrying in ${delayMs / 1000}s`);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    }

    const cryptoStore = new PersistentCryptoStore(WORKER_CRYPTO_STORE_FILE, logLine, device.device_id);
    let restored;
    try {
        restored = await cryptoStore.load();
    } catch (err) {
        if (!(err instanceof UnreadableCryptoStoreError)) throw err;
        return off(`${err.message}; recreate the device with node src/create_worker_device.ts --replace`);
    }
    activeCryptoStore = cryptoStore;
    // Until main() installs its own handlers: a stop during startup must not
    // lose a just-created Olm account.
    const earlyExit = () => {
        // Once the MatrixRTC session exists, leave it too (no ghost membership).
        const cleanup = fatalCleanup
            ? Promise.race([fatalCleanup(), new Promise((resolve) => setTimeout(resolve, 8_000))])
            : Promise.resolve();
        void cleanup
            .catch(() => {})
            .then(() => cryptoStore.flush())
            .catch(() => {})
            .finally(() => process.exit(0));
    };
    process.once("SIGTERM", earlyExit);
    process.once("SIGINT", earlyExit);
    return {
        deviceId: device.device_id,
        accessToken: device.access_token,
        storeKey: Buffer.from(device.store_key, "hex"),
        cryptoStore,
        restored,
        earlyExit,
    };
}

// js-sdk's MatrixRTC key handling logs into call_worker.log as well (it only went
// to stderr before): enough to see, per room, which keys arrived for which
// member and why one was held back. Must be set before any child logger exists.
const RTC_KEY_LOGGERS = /\[(EncryptionManager|ToDeviceKeyTransport)\]/;
function installSdkLogRouting() {
    rootLogger.methodFactory = function (methodName) {
        return function (...args) {
            const prefix = this.prefix || "";
            const keyLogger = RTC_KEY_LOGGERS.test(prefix);
            if (keyLogger || methodName === "warn" || methodName === "error") {
                const text = args
                    .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === "string" ? a : safeJson(a)))
                    .join(" ");
                logLine(`sdk ${methodName} ${prefix} ${text}`);
                return;
            }
            if (methodName === "trace") return; // console.trace prints a stack per line
            const consoleMethod = typeof console[methodName] === "function" ? console[methodName] : console.log;
            consoleMethod(prefix, ...args);
        };
    };
    rootLogger.rebuild();
}

function safeJson(value) {
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

// Media keys: log every to-device send (to which devices, which index) and every
// received key event, with the member id js-sdk matches it against. The
// 2026-12-04 silent-call case ("No matching RTC membership ... delaying key
// addition") had no trace of either.
function installKeyTrafficLogging(client) {
    const original = client.encryptAndSendToDevice?.bind(client);
    if (original) {
        client.encryptAndSendToDevice = async (eventType, targets, content) => {
            if (String(eventType).includes("encryption_keys")) {
                const to = (targets || []).map((t) => `${t.userId}:${t.deviceId}`).join(",");
                logLine(
                    `e2ee key send room=${content?.room_id} index=${content?.media_key?.index ?? content?.keys?.index} ` +
                        `member=${content?.member_id ?? content?.member?.id} to=[${to}]`,
                );
            }
            try {
                return await original(eventType, targets, content);
            } catch (err) {
                logLine(`e2ee key send FAILED: ${err instanceof Error ? err.message : err}`);
                throw err;
            }
        };
    }
    client.on(ClientEvent.ToDeviceEvent, (event) => {
        if (!String(event.getType()).includes("encryption_keys")) return;
        const c = event.getContent() || {};
        const key = c.media_key ?? c.keys;
        logLine(
            `e2ee key event from=${event.getSender()} room=${c.room_id} index=${key?.index} ` +
                `member_id=${c.member_id ?? c.member?.id ?? "-"} claimed_device=${c.member?.claimed_device_id ?? "-"} ` +
                `encrypted=${event.isEncrypted()}`,
        );
    });
}

function describeMemberships(session) {
    return session.memberships
        .map((m) => {
            let ids = "";
            try {
                ids = (m.backendIdentities || []).join("|");
            } catch {
                ids = "?";
            }
            return `${m.userId}:${m.deviceId} member_id=${m.memberId} backend=${ids}`;
        })
        .join(", ");
}

function shortRoom(roomId) {
    return String(roomId).split(":")[0].slice(0, 9);
}

/**
 * One room's call in the shared worker process: MatrixRTC session, LiveKit
 * room, playback. Commands for a room run one after another (`chain`);
 * different rooms don't wait for each other.
 */
class RoomCall {
    constructor(host, roomId) {
        this.host = host;
        this.roomId = roomId;
        this.tag = shortRoom(roomId);
        this.log = (message) => logLine(`[${this.tag}] ${message}`);
        this.emit = (event) => emit({ ...event, room_id: roomId });
        this.audio = defaultAudioSettings();
        this.session = null;
        this.worker = null;
        this.keyBridge = null;
        this.listeners = [];
        this.chain = Promise.resolve();
        this.closed = false;
        this.joined = false;
        this.lastParticipants = null;
    }

    run(task) {
        const next = this.chain.then(task, task);
        this.chain = next.catch(() => {});
        return next;
    }

    on(emitter, event, handler) {
        emitter.on(event, handler);
        this.listeners.push(() => emitter.off(event, handler));
    }

    async join() {
        const { client, sessionManager, userId, deviceId, livekitServiceUrl, membershipMode, e2ee } = this.host;
        const roomId = this.roomId;
        this.log(`join begin membership_mode=${membershipMode} e2ee=${e2ee ? "on" : "off"}`);
        const room = await client.joinRoom(roomId);
        // The client syncs with lazyLoadMembers, and the server sends a member event only
        // once per device: a room joined later in the same worker (or after a restart) can
        // miss the callers' member events, then js-sdk ignores their call memberships
        // ("who is not in the room"), sends them no key and the call stays silent.
        try {
            await room.loadMembersIfNeeded();
        } catch (err) {
            this.log(`warning: loading room members failed: ${err instanceof Error ? err.message : String(err)}`);
        }

        // Clear stale call memberships left by crashed sessions with other device IDs.
        // m.call.member state keys: legacy = `_${userId}_${deviceId}`, matrix2 = `${userId}:${deviceId}`
        if (SKIP_GHOST_CLEANUP) this.log("ghost cleanup skipped (WORKER_SKIP_GHOST_CLEANUP)");
        else try {
            const staleKeys = [];
            for (const evType of ["m.call.member", "org.matrix.msc3401.call.member"]) {
                const stateMap = room.currentState.events.get(evType);
                if (!stateMap) continue;
                for (const [stateKey, stateEvent] of stateMap) {
                    const content = stateEvent.getContent();
                    if (stateEvent.getSender() !== userId) continue;
                    // {} is what a cleared one holds: without this every start re-sent
                    // all of them and hit the homeserver rate limit
                    if (!content || Object.keys(content).length === 0) continue;
                    if (Array.isArray(content.memberships) && content.memberships.length === 0) continue;
                    if (stateKey === `_${userId}_${deviceId}` || stateKey === `${userId}:${deviceId}`) continue;
                    staleKeys.push({ evType, stateKey });
                }
            }
            for (const { evType, stateKey } of staleKeys) {
                this.log(`clearing stale call membership state_key=${stateKey}`);
                await client.sendStateEvent(roomId, evType, {}, stateKey);
            }
        } catch (err) {
            this.log(`warning: ghost cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
        }

        const session = sessionManager.getRoomSession(room);
        this.session = session;

        let effectiveMembershipMode = membershipMode;
        this.on(session, MatrixRTCSessionEvent.MembershipManagerError, (error) => {
            const message = error instanceof Error ? error.message : String(error);
            if (shouldFallbackStickyJoin(effectiveMembershipMode, message)) {
                this.log(`membership manager reported sticky-events incompatibility: ${message}`);
                return;
            }
            this.emit({ event: "error", message: `Membership manager error: ${message}` });
        });
        if (e2ee) {
            this.on(session, MatrixRTCSessionEvent.MembershipsChanged, () => {
                this.log(`rtc memberships: ${describeMemberships(session) || "none"}`);
            });
        }
        // Who else is in the call (for leaving an empty call). Reported once joined.
        this.on(session, MatrixRTCSessionEvent.MembershipsChanged, () => {
            if (this.joined) this.reportParticipants(userId);
        });

        const memberId = `${userId}:${deviceId}`;
        const livekitTransport = {
            type: "livekit",
            // The LiveKit room is named after the Matrix room (MSC4143); Element
            // assumes that when it's missing, other clients may not.
            livekit_alias: roomId,
            livekit_service_url: livekitServiceUrl,
        };

        if (e2ee) {
            // Backend identity js-sdk uses for livekit_service_url transports; it is
            // also the LiveKit identity the /sfu/get JWT carries. Same in every room;
            // each LiveKit room has its own key provider.
            this.keyBridge = new MediaKeyBridge({
                logLine: this.log,
                emit: this.emit,
                ownIdentity: memberId,
                setKeyIndexWorkaround: E2EE_SET_KEY_INDEX_WORKAROUND,
            });
            this.on(session, MatrixRTCSessionEvent.EncryptionKeyChanged, (key, index, membership, backendIdentity) => {
                this.keyBridge.onEncryptionKeyChanged(key, index, membership, backendIdentity);
            });
        }

        joinRtcSessionWithMode(session, { userId, deviceId, memberId }, livekitTransport, effectiveMembershipMode, e2ee);
        try {
            await waitForJoinState(session, 20_000);
            await waitForJoinOutcome(session, userId, deviceId, 20_000);
        } catch (error) {
            if (!shouldFallbackStickyJoin(effectiveMembershipMode, error)) throw error;
            const notice = "Server lacks sticky events; fell back to legacy compatibility mode. Require PL50 (Moderator).";
            this.emit({ event: "compatibility_notice", message: notice });
            this.log(notice);
            try {
                await leaveRtcSession(session, 5_000);
            } catch {
                // best effort cleanup before retry
            }
            effectiveMembershipMode = "legacy";
            joinRtcSessionWithMode(session, { userId, deviceId, memberId }, livekitTransport, effectiveMembershipMode, e2ee);
            await waitForJoinState(session, 20_000);
            await waitForJoinOutcome(session, userId, deviceId, 20_000);
        }
        if (e2ee) this.log(`rtc memberships at join: ${describeMemberships(session) || "none"}`);

        this.worker = new CallWorker({
            matrixClient: client,
            rtcSession: session,
            livekitServiceUrl,
            roomId,
            userId,
            deviceId,
            membershipMode: effectiveMembershipMode,
            keyBridge: this.keyBridge,
            log: this.log,
            emit: this.emit,
            audio: this.audio,
        });
        await this.worker.connectLivekit();
        if (this.closed) throw new Error("left while joining");
        this.emit({ event: "joined", mode: effectiveMembershipMode });
        this.joined = true;
        this.reportParticipants(userId);
    }

    // Other users in the call: session.memberships already drops expired ones.
    // The bot's own account doesn't count, whatever device.
    reportParticipants(ownUserId) {
        if (this.closed || !this.session) return;
        const users = [...new Set(this.session.memberships.map((m) => m.userId))].filter((u) => u && u !== ownUserId);
        if (this.lastParticipants === users.join(",")) return;
        this.lastParticipants = users.join(",");
        this.emit({ event: "participants", count: users.length, users });
    }

    // Leave the call (also after a failed join). Never throws.
    async leave(reason = "leave") {
        this.closed = true;
        this.log(`leave (${reason})`);
        try {
            if (this.worker) {
                await this.worker.shutdown();
            } else if (this.session) {
                await leaveRtcSession(this.session, 5_000);
            }
        } catch (err) {
            this.log(`leave failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        for (const off of this.listeners.splice(0)) off();
        this.worker = null;
    }

    async handle(command) {
        const type = command.type;
        if (type === "play") {
            const filePath = typeof command.file === "string" ? command.file : null;
            const streamUrl = typeof command.url === "string" ? command.url : null;
            if (!filePath && !streamUrl) throw new Error("Missing 'file' or 'url' in play command");
            const worker = this.requireWorker();
            const sourceValue = filePath || streamUrl;
            // play_failed, not error: the bot drops (or retries) the track only for
            // this, not for unrelated worker errors.
            const options = {
                start: command.start,
                paused: command.paused === true,
                guardProxy: typeof command.guard_proxy === "string" ? command.guard_proxy : null,
            };
            void worker.enqueuePlay(sourceValue, command.title ?? null, filePath ? "file" : "url", options).catch((error) => {
                worker.starting = false;
                this.emit({
                    event: "play_failed",
                    source: sourceValue,
                    message: error instanceof Error ? error.message : String(error),
                });
            });
            return;
        }
        if (type === "stop") {
            if (this.worker) await this.worker.stopPlayback();
            return;
        }
        if (type === "set_audio") {
            if (typeof command.normalize_audio === "boolean") this.audio.normalizeAudio = command.normalize_audio;
            if (Number.isFinite(command.fade_in_ms) && command.fade_in_ms >= 0) this.audio.fadeInMs = Math.trunc(command.fade_in_ms);
            if (Number.isFinite(command.volume_percent) && command.volume_percent >= 0) {
                if (this.worker) this.worker.setVolumePercent(command.volume_percent);
                else this.audio.volumePercent = normalizeVolumePercent(command.volume_percent);
            }
            this.emit({
                event: "audio_settings_updated",
                normalize_audio: this.audio.normalizeAudio,
                fade_in_ms: this.audio.fadeInMs,
                volume_percent: this.audio.volumePercent,
            });
            return;
        }
        if (type === "pause") {
            this.emit({ event: "paused", ok: this.worker ? this.worker.pausePlayback() : false });
            return;
        }
        if (type === "resume") {
            this.emit({ event: "resumed", ok: this.worker ? this.worker.resumePlayback() : false });
            return;
        }
        throw new Error(`Unknown command type: ${type}`);
    }

    requireWorker() {
        if (!this.worker) throw new Error(`Not in the call of ${this.roomId}`);
        return this.worker;
    }
}

async function main() {
    const args = parseArgs(process.argv);
    if (args.help) {
        console.log("Usage: node src/join_call.js [--room <room-id>]");
        console.log("Reads JSON commands on stdin (join/leave/play/... with room_id); --room joins one room at start.");
        return;
    }

    assertRequiredEnv();
    installSdkLogRouting();

    const homeserver = process.env.MATRIX_HOMESERVER;
    const userId = process.env.MATRIX_USER_ID;
    const membershipMode = parseMembershipModeEnv();

    const e2ee = E2EE_REQUESTED ? await loadE2eeSetup(homeserver, userId) : null;
    const accessToken = e2ee ? e2ee.accessToken : process.env.MATRIX_ACCESS_TOKEN;
    const whoami = await fetchWhoAmI(homeserver, accessToken);
    const deviceId = e2ee ? e2ee.deviceId : process.env.MATRIX_DEVICE_ID || whoami.device_id;
    if (!deviceId) {
        throw new Error("Could not determine MATRIX_DEVICE_ID (whoami returned no device_id)");
    }

    const livekitServiceUrl = await resolveLivekitServiceUrl({ homeserver, userId });
    const nodeMajor = Number(process.versions.node.split(".")[0] || 0);
    if (nodeMajor > 22) {
        logLine(`warning running on Node ${process.versions.node}; LiveKit is best-tested on Node 22 LTS`);
    }
    const audio = defaultAudioSettings();
    logLine(
        `audio defaults normalize=${audio.normalizeAudio} fade_in_ms=${audio.fadeInMs} volume_percent=${audio.volumePercent}`,
    );
    logLine(
        `worker start membership_mode=${membershipMode} device=${deviceId} e2ee=${e2ee ? "on" : "off"} ` +
            `set_key_index_workaround=${E2EE_SET_KEY_INDEX_WORKAROUND} skip_ghost_cleanup=${SKIP_GHOST_CLEANUP}`,
    );

    const client = createClient({
        baseUrl: homeserver,
        accessToken,
        userId,
        deviceId,
        store: new MemoryStore(),
    });
    const cryptoStore = e2ee ? e2ee.cryptoStore : null;
    if (e2ee) {
        await client.initRustCrypto({
            useIndexedDB: true,
            cryptoDatabasePrefix: "musicbot-worker",
            storageKey: e2ee.storeKey,
        });
        await cryptoStore.save(); // a new device's Olm account must not exist only in memory
        const ownKeys = await client.getCrypto().getOwnDeviceKeys();
        logLine(
            `e2ee rust crypto ready ed25519=${ownKeys.ed25519.slice(0, 8)}… ` +
                `store=${e2ee.restored ? "restored" : "new"}`,
        );
        installKeyTrafficLogging(client);
    }
    client.startClient({ initialSyncLimit: 1, lazyLoadMembers: true });
    await waitForPrepared(client, 45_000);
    if (e2ee && CROSS_SIGNING_KEYS_FILE) {
        try {
            await crossSignOwnDevice({ homeserver, accessToken, userId, deviceId, keysFile: CROSS_SIGNING_KEYS_FILE, logLine });
        } catch (err) {
            logLine(`cross-signing: FAILED ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    const sessionManager = new MatrixRTCSessionManager(rootLogger, client, {
        application: "m.call",
        id: "ROOM",
    });
    sessionManager.start();

    const host = { client, sessionManager, userId, deviceId, livekitServiceUrl, membershipMode, e2ee };
    /** @type {Map<string, RoomCall>} */
    const rooms = new Map();

    const joinRoom = (roomId) => {
        if (rooms.has(roomId)) {
            logLine(`[${shortRoom(roomId)}] join ignored: already in or joining this call`);
            return;
        }
        const call = new RoomCall(host, roomId);
        rooms.set(roomId, call);
        void call.run(async () => {
            try {
                await call.join();
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                call.log(`join FAILED: ${message}`);
                // Leave what was joined, so the bot doesn't linger in the call as a ghost.
                await call.leave("join failed");
                if (rooms.get(roomId) === call) rooms.delete(roomId);
                call.emit({ event: "join_failed", message });
            }
        });
    };

    const leaveRoom = async (roomId) => {
        const call = rooms.get(roomId);
        if (!call) {
            emit({ event: "left", room_id: roomId });
            return;
        }
        call.closed = true;
        // After whatever the room is doing (a join in progress ends first).
        await call.run(() => call.leave());
        if (rooms.get(roomId) === call) rooms.delete(roomId);
        call.emit({ event: "left" });
    };

    // Shut down from here on (startup failures are handled in the catch below main()).
    fatalCleanup = async () => {
        await Promise.all([...rooms.values()].map((call) => call.leave("shutdown")));
        sessionManager.stop();
        client.stopClient();
        if (cryptoStore) await cryptoStore.flush();
    };

    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    let shuttingDown = false;
    const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        rl.close();
        await Promise.all([...rooms.keys()].map((roomId) => leaveRoom(roomId)));
        sessionManager.stop();
        client.stopClient();
        if (cryptoStore) {
            await cryptoStore.flush().catch((err) => logLine(`crypto store: final snapshot FAILED ${err}`));
        }
        await dispose();
        emit({ event: "shutdown_complete" });
        await new Promise((resolve) => logStream.end(resolve));
    };

    if (e2ee) {
        process.removeListener("SIGTERM", e2ee.earlyExit);
        process.removeListener("SIGINT", e2ee.earlyExit);
    }
    process.once("SIGTERM", () => {
        void shutdown().finally(() => process.exit(0));
    });
    process.once("SIGINT", () => {
        void shutdown().finally(() => process.exit(0));
    });
    // A stray rejection in one room's code must not take every call down.
    process.on("unhandledRejection", (reason) => {
        const message = reason instanceof Error ? reason.stack || reason.message : String(reason);
        logLine(`unhandled rejection: ${message}`);
        emit({ event: "error", message: `Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}` });
    });

    emit({ event: "ready", device_id: deviceId, e2ee: Boolean(e2ee) });
    if (args.roomId) joinRoom(args.roomId);

    for await (const line of rl) {
        const text = line.trim();
        if (!text) continue;

        let command;
        try {
            command = JSON.parse(text);
        } catch {
            emit({ event: "error", message: "Invalid JSON command" });
            continue;
        }

        const roomId = typeof command.room_id === "string" ? command.room_id : null;
        try {
            if (command.type === "ping") {
                emit({ event: "pong", ts: Date.now(), rooms: rooms.size });
                continue;
            }
            if (command.type === "shutdown") {
                await shutdown();
                process.exit(0);
            }
            if (!roomId) throw new Error(`Command ${command.type} needs room_id`);
            if (command.type === "join") {
                joinRoom(roomId);
                continue;
            }
            if (command.type === "leave") {
                void leaveRoom(roomId);
                continue;
            }
            const call = rooms.get(roomId);
            if (!call) throw new Error(`Not in the call of ${roomId}`);
            void call.run(() => call.handle(command)).catch((error) => {
                call.emit({ event: "error", message: error instanceof Error ? error.message : String(error) });
            });
        } catch (error) {
            emit({
                event: "error",
                ...(roomId ? { room_id: roomId } : {}),
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }

    await shutdown();
}

// Set in main() once the MatrixRTC session manager exists.
let fatalCleanup = null;
// Set as soon as the crypto store is loaded, for a startup failure before that.
let activeCryptoStore = null;

main().catch(async (error) => {
    emit({ event: "error", message: error instanceof Error ? error.message : String(error) });
    logLine(`fatal ${error instanceof Error ? error.stack || error.message : String(error)}`);
    if (fatalCleanup) {
        try {
            await Promise.race([fatalCleanup(), new Promise((resolve) => setTimeout(resolve, 8_000))]);
        } catch (cleanupError) {
            logLine(`fatal cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
        }
    } else if (activeCryptoStore) {
        await activeCryptoStore.flush().catch((err) => logLine(`crypto store: final snapshot FAILED ${err}`));
    }
    // The Matrix client keeps the event loop alive, so exitCode alone would leave
    // a half-started worker running.
    logStream.end(() => process.exit(1));
});
