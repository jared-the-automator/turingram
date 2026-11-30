import { spawn, exec } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import type { AudioDevice } from '@turingyde/transcript-core';
import type { AudioCaptureSession, CaptureResult } from './index';
import { captureIsDead, captureFailureReason } from './index';
import { ffmpegPath } from '../ffmpegPath';
import { wavDurationSec } from './wavDuration';

const execAsync = promisify(exec);

const EC_SOURCE = 'turingram_ec_source';
const EC_SINK = 'turingram_ec_sink';

// Device and sink names that get interpolated into an execAsync command line
// must look like PulseAudio names and nothing else. They normally come from
// pactl itself, but the mic can arrive via settings.json — this keeps a
// hand-edited settings file (or a compromised renderer) from smuggling shell
// syntax into the echo-cancel setup.
const SAFE_PA_NAME = /^[A-Za-z0-9._-]+$/;

// Capture from PipeWire/PulseAudio:
//   mic  → echo-cancelled source (speaker bleed removed via WebRTC AEC) when
//          available, else the raw 'default' input source.
//   sys  → monitor of the sink audio is ACTUALLY playing through, found by
//          reading the live sink-inputs (the EC sink when the routing worked,
//          else e.g. a USB headset WirePlumber pinned the meeting to). This is
//          the remote-party audio.
// Both are captured as separate mono WAVs and joined into stereo on stop.
//
// Echo cancellation routes system audio through a virtual EC sink (which forwards
// to the real speakers), so the AEC has the playback as its reference. The
// default sink is restored and the module unloaded on stop.

// Both channels quiet for this long = the room and the call are both finished.
export const BILATERAL_SILENCE_MS = 120_000;
// The far end alone quiet for this long. The mic is the user's ROOM, not the
// meeting: measured over a real 77-minute call it produced 218 separate silent
// runs and only 3 of them reached two minutes, so requiring it to be quiet is
// requiring something that barely happens even long after everyone said goodbye.
// That call ended at 3676s and recording ran to 4600s because the mic kept
// twitching; the remote channel had gone silent at 3754s and stayed silent for
// 845 seconds straight. The far end going quiet IS the end of the meeting.
//
// Five minutes, against a longest mid-call remote silence of 85s in that same
// recording — 3.5x margin, so a long screen-share monologue cannot trip it.
// This matters in money as well as disk: Deepgram bills the file's LENGTH, not
// the speech in it, so every trailing minute is billed at $0.0043.
export const REMOTE_SILENCE_MS = 300_000;

// A silence run that BEGINS this many seconds into the stream proves audio came
// before it — silencedetect opens a run at t≈0 only when the channel was silent
// from the first sample. That distinction is load-bearing for the remote rule:
// on 2026-08-06 a USB headset took the meeting's playback and the sys capture
// recorded pure zeros, which the rule read as "the far end hung up" and cut a
// live meeting off at 302s. A channel that was never audible is a broken
// capture, not a finished call.
export const SYS_AUDIBLE_MIN_SEC = 3;

export interface SilenceState {
  micSilentSince: number | null;
  sysSilentSince: number | null;
  hasSys: boolean;
  // The sys channel has carried actual audio at some point. Gates the remote
  // rule — see SYS_AUDIBLE_MIN_SEC.
  sysEverAudible: boolean;
}

export interface SilenceEvent {
  kind: 'start' | 'end';
  // Stream time in seconds from the silencedetect line; NaN when the line was
  // split mid-write and the number is missing.
  at: number;
}

// ffmpeg logs one silencedetect event per line, and a single stderr read can
// carry several of them plus a progress line. Testing the whole chunk with one
// regex kept only the first KIND of event present: a chunk holding
// "silence_start … silence_end" left the channel marked silent for the rest of
// the recording. Split it and apply every event in order.
export function parseSilenceLines(text: string): SilenceEvent[] {
  const out: SilenceEvent[] = [];
  for (const line of text.split('\n')) {
    // silence_end lines also carry "silence_duration"; neither contains "start".
    const start = line.match(/silence_start:\s*(\S*)/);
    if (start) { out.push({ kind: 'start', at: Number.parseFloat(start[1]) }); continue; }
    const end = line.match(/silence_end:\s*(\S*)/);
    if (end) out.push({ kind: 'end', at: Number.parseFloat(end[1]) });
  }
  return out;
}

// The autostop decision, pure so the thresholds can be tested against a real
// recording's silence timeline without spawning ffmpeg.
export function shouldAutostop(s: SilenceState, now: number): boolean {
  // No sys capture (mic-only recording) → only the mic can gate autostop;
  // otherwise a mono recording could never auto-stop.
  if (!s.hasSys) {
    return s.micSilentSince !== null && now - s.micSilentSince >= BILATERAL_SILENCE_MS;
  }
  // The remote rule needs the far end to have SAID something before its silence
  // can mean goodbye; a dead capture keeps recording (mic-only) instead.
  if (s.sysEverAudible && s.sysSilentSince !== null && now - s.sysSilentSince >= REMOTE_SILENCE_MS) return true;
  if (s.micSilentSince === null || s.sysSilentSince === null) return false;
  return now - Math.max(s.micSilentSince, s.sysSilentSince) >= BILATERAL_SILENCE_MS;
}

// Decides which sink's monitor the sys capture should record, from the raw text
// of `pactl list sink-inputs` and `pactl list sinks short`. Pure for testing.
//
// The EC setup herds playback streams onto the EC sink, but a stream can refuse
// to move — WirePlumber pins streams to a per-application saved route, and a
// freshly plugged USB headset takes new streams by profile priority — and a
// meeting playing to a sink we don't monitor records as zeros. So instead of
// trusting the herding, look at where playback actually IS: ignore our own
// audio and the EC module's internal loopback, and back the sink carrying the
// most remaining streams (a tie prefers the non-EC sink, the path that has
// already proven it can lose audio). Null when nothing is playing — the caller
// keeps its default choice.
export function pickPlaybackSink(
  sinkInputsText: string,
  sinksShortText: string,
  ownBinary: string,
  ecSink: string,
): string | null {
  const sinkNames = new Map<string, string>();
  for (const line of sinksShortText.split('\n')) {
    const [index, name] = line.split('\t');
    if (index?.trim() && name) sinkNames.set(index.trim(), name);
  }
  const votes = new Map<string, number>();
  for (const block of sinkInputsText.split(/^Sink Input #/m).slice(1)) {
    const sinkIndex = block.match(/^\s*Sink:\s*(\d+)\s*$/m)?.[1];
    if (!sinkIndex) continue;
    if (block.match(/application\.process\.binary = "([^"]*)"/)?.[1] === ownBinary) continue;
    if ((block.match(/media\.name = "([^"]*)"/)?.[1] ?? '').includes('Echo-Cancel')) continue;
    const name = sinkNames.get(sinkIndex);
    if (!name) continue;
    votes.set(name, (votes.get(name) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [name, count] of votes) {
    if (count > bestCount || (count === bestCount && best === ecSink && name !== ecSink)) {
      best = name;
      bestCount = count;
    }
  }
  return best;
}

// The effectful wrapper around pickPlaybackSink.
async function findPlaybackSink(): Promise<string | null> {
  const [inputs, sinks] = await Promise.all([
    execAsync('pactl list sink-inputs'),
    execAsync('pactl list sinks short'),
  ]);
  return pickPlaybackSink(inputs.stdout, sinks.stdout, path.basename(process.execPath), EC_SINK);
}

// What one capture segment is recording from.
export interface CaptureRoute {
  // The physical microphone: the EC module's master while echo cancellation
  // runs, else the source captured directly. '' when nothing resolved.
  micDevice: string;
  // The sink whose monitor the sys channel records. null when sys never opened.
  sysSink: string | null;
}

// Decides whether the live devices have moved away from what the current
// segment records. Pure for testing.
//
// A segment is pinned to devices chosen at record start. On 2026-11 the user
// put on a USB headset mid-call: the default source became the headset mic and
// the call's playback moved to the headset sink. The recording kept the laptop
// mic and the old sink's monitor, so the far end went silent, the remote-silence
// rule ended the meeting five minutes later, and the rest of the call was lost.
// An empty observation means "no opinion" (nothing playing, a default that is
// our own EC node) and never causes a switch.
export function routeChanged(
  current: CaptureRoute,
  observed: { micDevice: string; playbackSink: string | null },
): boolean {
  if (observed.micDevice && observed.micDevice !== current.micDevice) return true;
  if (observed.playbackSink && observed.playbackSink !== current.sysSink) return true;
  return false;
}

// One continuous pair of ffmpeg captures. A device switch closes the current
// segment and opens the next; stop() stitches them back into one recording.
interface Segment {
  mic: ReturnType<typeof spawn> | null;
  sys: ReturnType<typeof spawn> | null;
  micPath: string;
  sysPath: string;
  // The sys capture is running or ended cleanly. False after it died
  // mid-segment, so a truncated track is not joined.
  hasSys: boolean;
  route: CaptureRoute;
  openedAt: number;
  // Closed on purpose by a device switch, so its exit is not an error.
  retiring: boolean;
}

export class LinuxAudioCapture implements AudioCaptureSession {
  private segments: Segment[] = [];
  private ts = 0;
  private outputPath = '';
  private ecModuleId: string | null = null;
  private prevDefaultSink: string | null = null;
  private handlers = new Map<string, Array<(arg: unknown) => void>>();
  private micSilentSince: number | null = null;
  private sysSilentSince: number | null = null;
  private sysEverAudible = false;
  private stopping = false;
  // Tail of what ffmpeg printed. The silence parser was the only reader, so a
  // fatal complaint on line one ("Unknown input format: 'pulse'") was discarded
  // by the same handler that was looking for silencedetect events.
  private micStderr = '';
  private silenceCheckInterval: ReturnType<typeof setInterval> | null = null;
  private deviceWatchInterval: ReturnType<typeof setInterval> | null = null;
  // The device switch in progress, so stop() can wait for it and the watcher
  // does not start a second one.
  private switching: Promise<void> | null = null;
  // The changed route seen on the previous poll. A switch needs the same
  // change on two polls in a row: a USB headset enumerates several profiles in
  // the first second, and following each one would cut the audio each time.
  private pendingRoute: string | null = null;
  private lastAutostopEmit = 0;
  private readonly SILENCE_CHECK_INTERVAL_MS = 5_000;
  private readonly AUTOSTOP_RETRY_MS = 60_000;
  private readonly DEVICE_POLL_MS = 2_000;
  // A capture that exits sooner than this after it opened could not use its
  // device. Restarting it would loop, so report the error.
  private readonly MIN_SEGMENT_MS = 5_000;

  private get current(): Segment | undefined {
    return this.segments[this.segments.length - 1];
  }

  // deviceId is a PulseAudio source name chosen in Settings. It anchors the echo
  // canceller and, failing that, is captured directly. Empty/absent means "use
  // whatever PulseAudio calls default".
  constructor(private dataDir: string, private deviceId?: string) {}

  // Resolve the mic once so setup and the fallback path cannot disagree about
  // which device is being recorded.
  private async resolveMicSource(): Promise<string> {
    const chosen = (this.deviceId ?? '').trim();
    if (chosen) {
      // A device can vanish between sessions (headset unplugged). Fall back to
      // the default rather than failing the whole recording.
      try {
        const { stdout } = await execAsync('pactl list sources short');
        if (stdout.split('\n').some(l => l.split('\t')[1] === chosen)) return chosen;
      } catch { /* fall through to default */ }
    }
    try {
      const def = (await execAsync('pactl get-default-source')).stdout.trim();
      if (def && !def.endsWith('.monitor')) return def;
    } catch { /* fall through */ }
    return '';
  }

  async start(): Promise<void> {
    const dir = path.join(this.dataDir, 'recordings');
    fs.mkdirSync(dir, { recursive: true });
    this.ts = Date.now();
    this.outputPath = path.join(dir, `${this.ts}.wav`);

    // Clear any EC module left over from a crashed session, then try to set up
    // echo cancellation. ec is null when unavailable → fall back to direct capture.
    await cleanupStaleEchoCancel();
    const chosenMic = await this.resolveMicSource();
    const ec = await this.setupEchoCancel(chosenMic);

    // Mic: echo-cancelled source if available, else the selected input directly
    // ('default' only when nothing could be resolved at all).
    await this.openSegment(
      ec ? ec.micSource : (chosenMic || 'default'),
      chosenMic,
      ec?.sysMonitor ?? null,
    );
    this.startSilenceCheck();
    this.startDeviceWatch();
  }

  // Spawns one mic + sys capture pair and makes it the current segment.
  // fallbackMonitor is used when no playback stream exists yet.
  private async openSegment(micSource: string, micDevice: string, fallbackMonitor: string | null): Promise<Segment> {
    const n = this.segments.length;
    const dir = path.dirname(this.outputPath);
    const suffix = n === 0 ? '' : `_${n}`;
    const seg: Segment = {
      mic: null,
      sys: null,
      micPath: path.join(dir, `${this.ts}_mic${suffix}.wav`),
      sysPath: path.join(dir, `${this.ts}_sys${suffix}.wav`),
      hasSys: false,
      route: { micDevice, sysSink: null },
      openedAt: Date.now(),
      retiring: false,
    };
    this.segments.push(seg);
    this.micStderr = '';

    seg.mic = spawn(ffmpegPath(), [
      '-f', 'pulse', '-i', micSource,
      '-af', 'silencedetect=noise=-35dB:d=2',
      '-ar', '16000', '-ac', '1',
      '-y', seg.micPath,
    ], { stdio: ['pipe', 'ignore', 'pipe'] });
    seg.mic.on('error', (err) => this.emit('error', err));
    // ffmpeg dying mid-recording (device unplugged, PipeWire restart) must not
    // be silent — every second after it is audio the user thinks was captured.
    // A mic that ran for a while lost its device, so follow the devices to
    // wherever they are now. The error goes out only when that fails.
    seg.mic.on('close', (code) => {
      if (this.stopping || seg.retiring || code === 0) return;
      const err = new Error(`microphone capture stopped unexpectedly (ffmpeg exit ${code})`);
      if (Date.now() - seg.openedAt < this.MIN_SEGMENT_MS) { this.emit('error', err); return; }
      this.logRoute(`mic capture exited (code ${code}); re-resolving devices`);
      void this.switchRoute(null).catch(() => this.emit('error', err));
    });
    seg.mic.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      if (seg === this.current) this.micStderr = (this.micStderr + text).slice(-2000);
      if (seg === this.current) this.parseSilenceEvent(text, 'mic');
    });

    // System audio: monitor of whichever sink the audio ACTUALLY plays through,
    // read from the live sink-inputs — the EC herding can silently miss a
    // stream (see pickPlaybackSink), and monitoring a sink nothing plays to
    // records zeros for the whole meeting. Fall back to the EC/default sink
    // when nothing is playing yet. Resolve robustly (the default sink can be
    // momentarily unavailable at record start, which used to drop us to a mono
    // mic-only recording) and wait for the monitor source to actually exist
    // before capturing.
    try {
      const streamSink = await this.observedPlaybackSink();
      const monitor = streamSink
        ? `${streamSink}.monitor`
        : (fallbackMonitor ?? await resolveDefaultMonitor());
      if (monitor) {
        await waitForSource(monitor, 2000);
        seg.route.sysSink = monitor.replace(/\.monitor$/, '');
        seg.sys = spawn(ffmpegPath(), [
          '-f', 'pulse', '-i', monitor,
          '-af', 'silencedetect=noise=-35dB:d=2',
          '-ar', '16000', '-ac', '1',
          '-y', seg.sysPath,
        ], { stdio: ['pipe', 'ignore', 'pipe'] });
        seg.sys.on('error', () => { seg.hasSys = false; });
        seg.sys.on('close', (code) => {
          // System-audio capture died mid-recording: keep going mic-only, but
          // flag it so stop() doesn't try to join a truncated sys track.
          if (this.stopping || seg.retiring || code === 0) return;
          seg.hasSys = false;
          if (Date.now() - seg.openedAt >= this.MIN_SEGMENT_MS) {
            this.logRoute(`sys capture exited (code ${code}); re-resolving devices`);
            void this.switchRoute(null).catch(() => { /* stays mic-only */ });
          }
        });
        seg.sys.stderr?.on('data', (chunk: Buffer) => {
          if (seg === this.current) this.parseSilenceEvent(chunk.toString(), 'sys');
        });
        seg.hasSys = true;
      }
    } catch { /* system audio unavailable — mic only */ }
    this.logRoute(`segment ${n}: mic=${micSource}${micSource !== micDevice ? ` (master ${micDevice || 'default'})` : ''} sys=${seg.route.sysSink ?? 'none'}`);
    return seg;
  }

  // The sink the call is playing to, or null when there is no clear answer.
  private async observedPlaybackSink(): Promise<string | null> {
    const sink = await findPlaybackSink().catch(() => null);
    if (!sink || !SAFE_PA_NAME.test(sink)) return null;
    // A stream can report our EC sink for a moment after the module is gone.
    if (sink === EC_SINK && !this.ecModuleId) return null;
    return sink;
  }

  // The mic a fresh recording would choose now. '' when the answer is our own
  // EC node, so the watcher cannot chase itself.
  private async observedMic(): Promise<string> {
    const mic = await this.resolveMicSource();
    return mic === EC_SOURCE ? '' : mic;
  }

  private startDeviceWatch(): void {
    this.deviceWatchInterval = setInterval(() => {
      if (this.stopping || this.switching) return;
      void this.pollDevices().catch(() => { /* pactl hiccup; next poll retries */ });
    }, this.DEVICE_POLL_MS);
  }

  private async pollDevices(): Promise<void> {
    const seg = this.current;
    if (!seg) return;
    const observed = { micDevice: await this.observedMic(), playbackSink: await this.observedPlaybackSink() };
    if (this.stopping || this.switching || seg !== this.current) return;
    if (!routeChanged(seg.route, observed)) { this.pendingRoute = null; return; }
    const key = `${observed.micDevice}|${observed.playbackSink ?? ''}`;
    if (this.pendingRoute !== key) { this.pendingRoute = key; return; }
    this.pendingRoute = null;
    const moved = (from: string, to: string | null) => (to && to !== from ? `${from || 'default'} → ${to}` : `${from || 'default'} (same)`);
    this.logRoute(`devices changed: mic ${moved(seg.route.micDevice, observed.micDevice)}, playback ${moved(seg.route.sysSink ?? 'none', observed.playbackSink)}`);
    await this.switchRoute(observed.micDevice || null).catch((err: Error) => {
      this.logRoute(`switch failed: ${err.message}`);
    });
  }

  // Close the current segment and open one on the devices in use now.
  // micDevice null means "resolve it again".
  //
  // Echo cancellation is not rebuilt. A mid-call switch is a person putting on
  // headphones, and headphones have no speaker echo to cancel. Rebuilding it
  // would also herd the call's playback back onto the EC sink, which forwards
  // to the speakers the person just moved away from.
  private switchRoute(micDevice: string | null): Promise<void> {
    if (this.switching) return this.switching;
    const run = (async () => {
      const old = this.current;
      if (old) old.retiring = true;
      await this.teardownEchoCancel();
      await new Promise(r => setTimeout(r, 300)); // let moved streams settle
      const mic = micDevice ?? (await this.observedMic());
      if (this.stopping) return;
      const seg = await this.openSegment(mic || 'default', mic, null);
      this.micSilentSince = null;
      this.sysSilentSince = null;
      if (old) {
        await Promise.all([stopFfmpeg(old.mic), stopFfmpeg(old.sys)]);
        old.mic = null;
        old.sys = null;
      }
      // Wait out the short window in which a new capture can fail to open.
      await new Promise(r => setTimeout(r, 1500));
      if (seg.mic && (seg.mic.exitCode !== null || seg.mic.signalCode !== null) && !this.stopping) {
        throw new Error(`replacement microphone capture on ${mic || 'default'} exited`);
      }
    })();
    this.switching = run.finally(() => { this.switching = null; });
    return this.switching;
  }

  // One line per routing decision, beside the other logs in userData. Device
  // plug events are what separate a good recording from a bad one, and nothing
  // else records them.
  private logRoute(line: string): void {
    try {
      fs.appendFileSync(path.join(this.dataDir, 'capture-routing.log'), `[${new Date().toISOString()}] ${line}\n`);
    } catch { /* best effort */ }
  }

  captureFailure(): string | null {
    // stop() kills these deliberately, and a WAV finalized on the way out is
    // briefly indistinguishable from one that was never written.
    if (this.stopping || this.switching) return null;
    const seg = this.current;
    if (!seg) return null;
    const paths = this.segments.flatMap(s => [s.micPath, s.sysPath]);
    if (!captureIsDead([seg.mic, seg.sys], paths)) return null;
    return captureFailureReason(this.micStderr);
  }

  async stop(): Promise<CaptureResult> {
    this.stopping = true;
    if (this.silenceCheckInterval !== null) {
      clearInterval(this.silenceCheckInterval);
      this.silenceCheckInterval = null;
    }
    if (this.deviceWatchInterval !== null) {
      clearInterval(this.deviceWatchInterval);
      this.deviceWatchInterval = null;
    }
    await this.switching?.catch(() => { /* the segments on disk are what count */ });
    this.micSilentSince = null;
    this.sysSilentSince = null;
    for (const seg of this.segments) {
      await stopFfmpeg(seg.mic);
      seg.mic = null;
      await stopFfmpeg(seg.sys);
      seg.sys = null;
    }
    // Restore audio routing and unload the EC module before anything else.
    await this.teardownEchoCancel();

    if (this.segments.length > 1) return this.stitchSegments();
    const seg = this.segments[0];
    const micPath = seg?.micPath ?? '';
    const sysPath = seg?.sysPath ?? '';

    // A 44-byte file is a bare WAV header — ffmpeg started and captured nothing.
    const micUsable = usableWav(micPath);
    const sysUsable = !!seg?.hasSys && usableWav(sysPath);

    if (micUsable && sysUsable) {
      try {
        await joinStereo(micPath, sysPath, this.outputPath);
      } catch {
        // Join failed (truncated sys track etc.) — salvage the mic recording
        // rather than losing the whole meeting.
        fs.renameSync(micPath, this.outputPath);
        if (fs.existsSync(sysPath)) fs.unlinkSync(sysPath);
        return { audioPath: this.outputPath, isStereo: false };
      }
      fs.unlinkSync(micPath);
      fs.unlinkSync(sysPath);
      return { audioPath: this.outputPath, isStereo: true };
    }
    if (micUsable) {
      fs.renameSync(micPath, this.outputPath);
      if (fs.existsSync(sysPath)) fs.unlinkSync(sysPath);
      return { audioPath: this.outputPath, isStereo: false };
    }
    if (sysUsable) {
      // Mic ffmpeg never wrote anything (spawn failed, device vanished at
      // start). The far end alone is still the meeting — keep it.
      fs.renameSync(sysPath, this.outputPath);
      if (fs.existsSync(micPath)) fs.unlinkSync(micPath);
      return { audioPath: this.outputPath, isStereo: false };
    }
    // Nothing was captured. This used to be an unguarded renameSync that threw
    // ENOENT; throw something the pipeline can show and act on instead.
    for (const p of [micPath, sysPath]) {
      if (p && fs.existsSync(p)) { try { fs.unlinkSync(p); } catch { /* best effort */ } }
    }
    throw new Error('Recording produced no audio — the capture process never started.');
  }

  // Joins the segments of a recording that switched devices into one file.
  private async stitchSegments(): Promise<CaptureResult> {
    const parts = this.segments.map(s => ({
      mic: usableWav(s.micPath) ? s.micPath : null,
      sys: s.hasSys && usableWav(s.sysPath) ? s.sysPath : null,
    }));
    const all = this.segments.flatMap(s => [s.micPath, s.sysPath]);
    const cleanup = (keep: string) => {
      for (const p of all) {
        if (p !== keep && fs.existsSync(p)) { try { fs.unlinkSync(p); } catch { /* best effort */ } }
      }
    };
    if (!parts.some(p => p.mic || p.sys)) {
      cleanup('');
      throw new Error('Recording produced no audio — the capture process never started.');
    }
    try {
      const result = await stitchTracks(parts, this.outputPath);
      cleanup('');
      return result;
    } catch (err) {
      // Stitching failed. Keep the largest single file rather than nothing.
      this.logRoute(`stitch failed: ${(err as Error).message}`);
      const files = parts.flatMap(p => [p.mic, p.sys]).filter((p): p is string => !!p);
      const largest = files.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
      fs.renameSync(largest, this.outputPath);
      cleanup(largest);
      return { audioPath: this.outputPath, isStereo: false, warning: 'The recording switched audio devices and could not be joined back together; only the longest part was kept.' };
    }
  }

  // Loads module-echo-cancel and routes system audio through its sink so the AEC
  // has the playback as reference. Returns the cleaned mic source + EC sink
  // monitor, or null if echo cancellation can't be set up (→ direct capture).
  private async setupEchoCancel(chosenMic: string): Promise<{ micSource: string; sysMonitor: string } | null> {
    try {
      const mic = chosenMic;
      const sink = (await execAsync('pactl get-default-sink')).stdout.trim();
      // Need a real microphone (not a monitor) and a real sink to anchor the AEC.
      if (!mic || !sink || mic.endsWith('.monitor')) return null;
      if (!SAFE_PA_NAME.test(mic) || !SAFE_PA_NAME.test(sink)) return null;

      // aec_args: disable WebRTC auto-gain (it pumps/distorts the voice and hurts
      // transcription), keep noise suppression + a high-pass + extended filter for
      // clean echo cancellation without degrading speech.
      const load = (await execAsync(
        `pactl load-module module-echo-cancel aec_method=webrtc ` +
        `aec_args="webrtc.gain_control=0 webrtc.noise_suppression=1 webrtc.extended_filter=1 webrtc.high_pass_filter=1" ` +
        `source_master=${mic} sink_master=${sink} ` +
        `source_name=${EC_SOURCE} sink_name=${EC_SINK} use_master_format=1`
      )).stdout.trim();
      if (!/^\d+$/.test(load)) return null;
      this.ecModuleId = load;
      this.prevDefaultSink = sink;

      // Route system audio through the EC sink (it forwards to the real speakers).
      await execAsync(`pactl set-default-sink ${EC_SINK}`);
      // Move already-playing streams onto the EC sink so they're referenced too.
      try {
        const si = (await execAsync('pactl list sink-inputs short')).stdout.trim();
        for (const line of si.split('\n').filter(Boolean)) {
          const id = line.split('\t')[0];
          if (/^\d+$/.test(id)) {
            await execAsync(`pactl move-sink-input ${id} ${EC_SINK}`).catch(() => {});
          }
        }
      } catch { /* best effort */ }

      await new Promise(r => setTimeout(r, 400)); // let the module settle
      return { micSource: EC_SOURCE, sysMonitor: `${EC_SINK}.monitor` };
    } catch {
      await this.teardownEchoCancel();
      return null;
    }
  }

  private async teardownEchoCancel(): Promise<void> {
    if (this.prevDefaultSink && SAFE_PA_NAME.test(this.prevDefaultSink)) {
      await execAsync(`pactl set-default-sink ${this.prevDefaultSink}`).catch(() => {});
    }
    this.prevDefaultSink = null;
    if (this.ecModuleId) {
      await execAsync(`pactl unload-module ${this.ecModuleId}`).catch(() => {});
      this.ecModuleId = null;
    }
  }

  private parseSilenceEvent(text: string, channel: 'mic' | 'sys'): void {
    try {
      for (const event of parseSilenceLines(text)) {
        if (event.kind === 'start') {
          if (channel === 'mic') { this.micSilentSince = this.micSilentSince ?? Date.now(); }
          else {
            this.sysSilentSince = this.sysSilentSince ?? Date.now();
            // Silence beginning this deep into the stream means audio preceded
            // it (NaN from a mangled line stays not-audible).
            if (event.at >= SYS_AUDIBLE_MIN_SEC) this.sysEverAudible = true;
          }
        } else {
          if (channel === 'mic') this.micSilentSince = null;
          else {
            this.sysSilentSince = null;
            // A silence run ENDED — the channel is carrying audio right now.
            this.sysEverAudible = true;
          }
        }
      }
    } catch { /* ignore malformed output */ }
  }

  private startSilenceCheck(): void {
    this.silenceCheckInterval = setInterval(() => {
      const silence = {
        micSilentSince: this.micSilentSince,
        sysSilentSince: this.sysSilentSince,
        hasSys: this.current?.hasSys ?? false,
        sysEverAudible: this.sysEverAudible,
      };
      const now = Date.now();
      if (!shouldAutostop(silence, now)) return;
      // Deliberately does NOT clear the interval. It used to, which made
      // autostop one-shot — and the pipeline's handler only console.errors a
      // failed stop(), so a single failure disarmed the detector for the rest
      // of the recording and it ran until someone pressed stop by hand. A real
      // stop() clears this interval itself, so the only way we get here twice
      // is that the stop did not take; retry rather than give up.
      if (now - this.lastAutostopEmit < this.AUTOSTOP_RETRY_MS) return;
      this.lastAutostopEmit = now;
      this.emit('autostop');
    }, this.SILENCE_CHECK_INTERVAL_MS);
  }

  on(event: 'autostop', cb: () => void): this;
  on(event: 'error', cb: (err: Error) => void): this;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, cb: (arg: any) => void): this {
    if (!this.handlers.has(event)) this.handlers.set(event, []);
    this.handlers.get(event)!.push(cb);
    return this;
  }

  private emit(event: string, ...args: unknown[]): void {
    this.handlers.get(event)?.forEach(cb => (cb as (...a: unknown[]) => void)(...args));
  }
}

// Resolve the default sink's monitor, retrying — the default sink can be briefly
// unavailable right at record start, which previously caused a mono fallback.
async function resolveDefaultMonitor(): Promise<string | null> {
  for (let i = 0; i < 3; i++) {
    try {
      const sink = (await execAsync('pactl get-default-sink')).stdout.trim();
      if (sink) return `${sink}.monitor`;
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 200));
  }
  return null;
}

// Wait until a PulseAudio/PipeWire source exists, so we don't start capturing a
// monitor that isn't ready yet (e.g. a freshly created EC sink) and get silence.
async function waitForSource(name: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { stdout } = await execAsync('pactl list sources short');
      if (stdout.split('\n').some(l => l.split('\t')[1] === name)) return true;
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 150));
  }
  return false;
}

// Ask ffmpeg to finish gracefully ('q' lets it finalize the WAV header), and
// ALWAYS wait for the process to actually exit before resolving — resolving
// while ffmpeg is still flushing lets the caller read/join a half-written WAV.
// Escalate q → SIGTERM → SIGKILL if it drags its feet.
function stopFfmpeg(proc: ReturnType<typeof spawn> | null): Promise<void> {
  return new Promise(resolve => {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) { resolve(); return; }
    const timers: NodeJS.Timeout[] = [];
    proc.once('close', () => { timers.forEach(clearTimeout); resolve(); });
    try {
      proc.stdin?.write('q');
      proc.stdin?.end();
    } catch { /* stdin already closed — fall through to signals */ }
    timers.push(setTimeout(() => proc.kill('SIGTERM'), 3000));
    timers.push(setTimeout(() => proc.kill('SIGKILL'), 5000));
  });
}

async function joinStereo(micPath: string, sysPath: string, outPath: string): Promise<void> {
  // `join` ends at the SHORTEST input — verified directly: joining a 20-second
  // file with a 5-second one yields 5 seconds. So if either capture dies partway
  // through (device unplugged, PipeWire restart) the joined recording silently
  // discards everything after that moment on BOTH channels, and the meeting comes
  // back truncated with nothing to say it was. Pad both to the longer length so a
  // half-dead capture costs one channel, not the rest of the call.
  const dur = Math.max(wavDurationSec(micPath), wavDurationSec(sysPath));
  const pad = dur > 0 ? `,apad=whole_dur=${dur.toFixed(3)}` : '';
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath(), [
      '-i', micPath, '-i', sysPath,
      '-filter_complex',
      `[0:a]aformat=channel_layouts=mono${pad}[l];[1:a]aformat=channel_layouts=mono${pad}[r];` +
      '[l][r]join=inputs=2:channel_layout=stereo[out]',
      '-map', '[out]', '-ar', '16000', '-ac', '2', '-y', outPath,
    ]);
    proc.on('error', reject);
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg join failed: ${code}`)));
  });
}

// A 44-byte file is a bare WAV header — ffmpeg started and captured nothing.
function usableWav(p: string): boolean {
  return !!p && fs.existsSync(p) && fs.statSync(p).size > 44;
}

// Builds one recording from the segments of a capture that switched devices.
// Each channel is concatenated in segment order. A segment missing a channel,
// or with one channel shorter than the other, is padded with silence to that
// segment's length, so the two channels stay aligned in time across switches.
// Stereo when any segment has both a mic and a sys track; else mono from
// whichever channel exists.
//
// The bundled ffmpeg is built without the concat filter, so ffmpeg only
// normalises each part to raw 16 kHz mono s16 and Node appends the bytes.
export async function stitchTracks(
  parts: Array<{ mic: string | null; sys: string | null }>,
  outPath: string,
): Promise<CaptureResult> {
  const anyMic = parts.some(p => p.mic);
  const anySys = parts.some(p => p.sys);
  const durs = parts.map(p => Math.max(p.mic ? wavDurationSec(p.mic) : 0, p.sys ? wavDurationSec(p.sys) : 0));
  const channels: Array<'mic' | 'sys'> = anyMic && anySys ? ['mic', 'sys'] : anyMic ? ['mic'] : ['sys'];

  const tracks: string[] = [];
  const temps: string[] = [];
  try {
    for (const ch of channels) {
      const track = `${outPath}.${ch}.wav`;
      temps.push(track);
      const fd = fs.openSync(track, 'w');
      try {
        fs.writeSync(fd, Buffer.alloc(44)); // header written once the length is known
        let dataBytes = 0;
        for (let i = 0; i < parts.length; i++) {
          const bytes = Math.round(durs[i] * 16000) * 2;
          if (bytes <= 0) continue;
          const file = parts[i][ch];
          let pcm = Buffer.alloc(0);
          if (file) {
            const raw = `${track}.${i}.raw`;
            temps.push(raw);
            await runFfmpeg(['-i', file, '-af', 'aresample=16000', '-ac', '1', '-f', 's16le', '-acodec', 'pcm_s16le', '-y', raw]);
            pcm = fs.readFileSync(raw);
            fs.unlinkSync(raw);
          }
          // Pad or trim to the segment length so the channels stay aligned.
          const chunk = pcm.length >= bytes ? pcm.subarray(0, bytes) : Buffer.concat([pcm, Buffer.alloc(bytes - pcm.length)]);
          fs.writeSync(fd, chunk);
          dataBytes += chunk.length;
        }
        fs.writeSync(fd, wavHeader(dataBytes), 0, 44, 0);
      } finally {
        fs.closeSync(fd);
      }
      tracks.push(track);
    }
    if (tracks.length === 2) {
      await joinStereo(tracks[0], tracks[1], outPath);
    } else {
      fs.renameSync(tracks[0], outPath);
    }
    return { audioPath: outPath, isStereo: tracks.length === 2 };
  } finally {
    for (const t of temps) {
      if (t !== outPath && fs.existsSync(t)) { try { fs.unlinkSync(t); } catch { /* best effort */ } }
    }
  }
}

// Canonical 44-byte header for 16 kHz mono 16-bit PCM.
function wavHeader(dataBytes: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);      // PCM
  h.writeUInt16LE(1, 22);      // mono
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);  // byte rate
  h.writeUInt16LE(2, 32);      // block align
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath(), ['-v', 'error', ...args]);
    proc.on('error', reject);
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`)));
  });
}

// Unload any echo-cancel module left behind by a crashed session (identified by
// our EC source/sink names), restoring normal audio routing.
export async function cleanupStaleEchoCancel(): Promise<void> {
  try {
    const { stdout } = await execAsync('pactl list modules short');
    for (const line of stdout.split('\n')) {
      if (line.includes(EC_SOURCE) || line.includes(EC_SINK)) {
        const id = line.split('\t')[0];
        if (/^\d+$/.test(id)) await execAsync(`pactl unload-module ${id}`).catch(() => {});
      }
    }
  } catch { /* pactl unavailable */ }
}

// Lists MICROPHONES, not speakers. This used to list sinks, which was wrong twice
// over: the system-audio side is always the default sink's monitor (there is
// nothing to choose), and the thing a user actually needs to pick is which mic
// they are talking into — laptop array versus headset.
//
// `id` is the PulseAudio source NAME, not the index, because indices are
// reassigned across reboots and module loads while names are stable.
export async function listLinuxSources(): Promise<AudioDevice[]> {
  try {
    const [{ stdout }, verbose, def] = await Promise.all([
      execAsync('pactl list sources short'),
      execAsync('pactl list sources').then(r => r.stdout).catch(() => ''),
      execAsync('pactl get-default-source').then(r => r.stdout.trim()).catch(() => ''),
    ]);

    // "Built-in Audio Analog Stereo" is what a person recognises;
    // "alsa_input.pci-0000_00_1f.3.analog-stereo" is not. Pair each source Name
    // with the Description that follows it in the verbose listing.
    const descriptions = new Map<string, string>();
    let current = '';
    for (const line of verbose.split('\n')) {
      const name = line.match(/^\s*Name:\s*(.+)$/);
      if (name) { current = name[1].trim(); continue; }
      const desc = line.match(/^\s*Description:\s*(.+)$/);
      if (desc && current) { descriptions.set(current, desc[1].trim()); current = ''; }
    }

    return stdout.trim().split('\n')
      .filter(l => l.trim())
      .map(line => line.split('\t'))
      // Monitors are loopbacks of an output, not inputs — never a mic choice.
      // Our own echo-cancel source is transient and must not be offered either.
      .filter(parts => parts[1] && !parts[1].endsWith('.monitor') && parts[1] !== EC_SOURCE)
      .map((parts, i) => ({
        id: parts[1],
        name: descriptions.get(parts[1]) || parts[1],
        isDefault: def ? parts[1] === def : i === 0,
      }));
  } catch {
    return [];
  }
}
