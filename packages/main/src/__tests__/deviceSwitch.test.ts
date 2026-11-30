import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { routeChanged, stitchTracks } from '../audio/linux';
import { wavDurationSec } from '../audio/wavDuration';
import { ffmpegPath } from '../ffmpegPath';

describe('routeChanged', () => {
  const laptop = { micDevice: 'alsa_input.laptop', sysSink: 'turingram_ec_sink' };

  it('follows a new default mic (headset switched on mid-call)', () => {
    expect(routeChanged(laptop, { micDevice: 'alsa_input.usb-headset', playbackSink: null })).toBe(true);
  });

  it('follows the call playback to another sink', () => {
    expect(routeChanged(laptop, { micDevice: 'alsa_input.laptop', playbackSink: 'alsa_output.usb-headset' })).toBe(true);
  });

  it('stays put when the devices are the ones being recorded', () => {
    expect(routeChanged(laptop, { micDevice: 'alsa_input.laptop', playbackSink: 'turingram_ec_sink' })).toBe(false);
  });

  it('treats an empty observation as no opinion', () => {
    // Nothing playing, or the default source is our own EC node.
    expect(routeChanged(laptop, { micDevice: '', playbackSink: null })).toBe(false);
  });
});

// Real ffmpeg: the filter graph is the part most likely to be wrong.
describe('stitchTracks', () => {
  let dir = '';
  const tone = (name: string, sec: number) => {
    const p = path.join(dir, name);
    const r = spawnSync(ffmpegPath(), ['-v', 'error', '-f', 'lavfi', '-i', `sine=f=440:d=${sec}`, '-ar', '16000', '-ac', '1', '-y', p]);
    if (r.status !== 0) throw new Error(String(r.stderr));
    return p;
  };
  const channels = (p: string) => Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=channels', '-of', 'csv=p=0', p]).stdout.toString().trim());

  beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turingram-stitch-')); });
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('concatenates both channels across a switch and keeps them aligned', async () => {
    const out = path.join(dir, 'a.wav');
    const r = await stitchTracks([
      { mic: tone('m0.wav', 3), sys: tone('s0.wav', 2) },
      { mic: tone('m1.wav', 4), sys: tone('s1.wav', 4) },
    ], out);
    expect(r.isStereo).toBe(true);
    expect(channels(out)).toBe(2);
    expect(wavDurationSec(out)).toBeCloseTo(7, 1);
  });

  it('pads a segment whose sys capture failed with silence', async () => {
    const out = path.join(dir, 'b.wav');
    const r = await stitchTracks([
      { mic: tone('m2.wav', 2), sys: null },
      { mic: tone('m3.wav', 3), sys: tone('s3.wav', 3) },
    ], out);
    expect(r.isStereo).toBe(true);
    expect(wavDurationSec(out)).toBeCloseTo(5, 1);
  });

  it('stays mono when no segment has system audio', async () => {
    const out = path.join(dir, 'c.wav');
    const r = await stitchTracks([
      { mic: tone('m4.wav', 2), sys: null },
      { mic: tone('m5.wav', 2), sys: null },
    ], out);
    expect(r.isStereo).toBe(false);
    expect(channels(out)).toBe(1);
    expect(wavDurationSec(out)).toBeCloseTo(4, 1);
  });
});
